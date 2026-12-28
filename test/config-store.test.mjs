import assert from 'node:assert/strict'
import test from 'node:test'
import { createConfigStore, getConfigStore } from '../lib/config-snapshot.js'
import { normalizeConfig as normalizeSlimConfig } from '../lib/normalize-config.js'
import { createSessionSettings } from '../lib/session-settings.js'
import { createDelegationGate } from '../lib/delegation-gate.js'
import { roleRoutes, routingPrompt } from '../lib/roles.js'
import { normalizeConfig } from '../upstream/config.js'

function volatile(initial, onGet = () => {}) {
  let value = initial
  return {
    ref: Object.freeze({
      get() {
        onGet()
        return value
      },
    }),
    set(next) {
      value = next
    },
  }
}

function createCtx() {
  const listeners = new Map()
  const forbidden = []
  const removed = []
  return {
    forbidden,
    removed,
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => {
        if (set.delete(listener)) removed.push(event)
      }
    },
    fire(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
    count(event) {
      return listeners.get(event)?.size ?? 0
    },
    settings: {
      describe() {
        forbidden.push('settings.describe')
        throw new Error('settings.describe called')
      },
    },
    configEditor: {
      load() {
        forbidden.push('configEditor.load')
        throw new Error('configEditor.load called')
      },
    },
  }
}

test('reads a plugin-shaped volatile config once per revision for 10 roles', () => {
  let reads = 0
  let normalizes = 0
  const rawScheme = {
    id: 'default',
    name: 'Default',
    specialists: Object.fromEntries(Array.from({ length: 10 }, (_, index) => [
      `role-${index}`,
      { enabled: true, model: { provider: 'mock', model: `model-${index}` } },
    ])),
  }
  const raw = {
    enabled: true,
    specialistsFirst: true,
    delegationStrategy: 'balanced',
    activeScheme: 'default',
    schemes: [rawScheme],
    externalToolPolicies: {},
  }
  const refs = Object.fromEntries(Object.entries(raw).map(([key, value]) => [
    key,
    volatile(value, () => { reads += 1 }).ref,
  ]))
  const ctx = createCtx()
  const store = createConfigStore(ctx, refs, {
    normalize(value) {
      normalizes += 1
      return value
    },
  })
  assert.equal(reads, 0)
  assert.equal(normalizes, 0)
  assert.equal(store.revision(), 0)
  assert.equal(getConfigStore(ctx), store)
  assert.equal(ctx.count('loader/volatile-update'), 1)

  const snapshots = Array.from({ length: 10 }, () =>
    Array.from({ length: 25 }, () => store.current()))
  const snapshot = snapshots[0][0]
  assert.equal(snapshots.flat().every(value => value === snapshot), true)
  assert.equal(reads, 6)
  assert.equal(normalizes, 1)
  assert.equal(store.revision(), 1)
  assert.equal(snapshot.enabled, true)
  assert.equal(Object.keys(snapshot.schemes[0].specialists).length, 10)
  assert.equal(snapshot.schemes[0].specialists['role-9'].model.model, 'model-9')
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.schemes[0].specialists['role-0'].model), true)
  assert.equal(Object.isFrozen(raw.schemes), false)
  assert.equal(Object.isFrozen(rawScheme.specialists), false)
  assert.deepEqual(ctx.forbidden, [])
  store.dispose()
})

test('loader/volatile-update invalidates lazily; the next read refreshes once and old snapshots stay unchanged', () => {
  let reads = 0
  let normalizes = 0
  const enabled = volatile(true, () => { reads += 1 })
  const schemes = volatile([
    { id: 'default', name: '', specialists: { role: { model: 'old' } } },
  ], () => { reads += 1 })
  const ctx = createCtx()
  const store = createConfigStore(ctx, { enabled: enabled.ref, schemes: schemes.ref }, {
    normalize(value) {
      normalizes += 1
      return value
    },
  })
  const notices = []
  const unsubscribe = store.subscribe((snapshot, revision) => notices.push({ snapshot, revision }))

  const first = store.current()
  assert.equal(reads, 2)
  assert.equal(normalizes, 1)
  assert.equal(store.revision(), 1)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].snapshot, first)
  assert.equal(notices[0].revision, 1)

  enabled.set(false)
  schemes.set([{ id: 'default', name: '', specialists: { role: { model: 'new' } } }])
  ctx.fire('loader/volatile-update', [['enabled']])
  ctx.fire('loader/volatile-update', [['schemes']])
  store.invalidate()
  assert.equal(reads, 2)
  assert.equal(normalizes, 1)
  assert.equal(store.revision(), 1)
  assert.equal(notices.length, 1)

  const second = store.current()
  assert.equal(reads, 4)
  assert.equal(normalizes, 2)
  assert.equal(store.revision(), 2)
  assert.equal(notices.length, 2)
  assert.equal(notices[1].snapshot, second)
  assert.equal(notices[1].revision, 2)
  assert.notEqual(second, first)
  assert.equal(second.enabled, false)
  assert.equal(second.schemes[0].specialists.role.model, 'new')
  assert.equal(first.enabled, true)
  assert.equal(first.schemes[0].specialists.role.model, 'old')
  assert.equal(Object.isFrozen(second.schemes[0].specialists.role), true)

  unsubscribe()
  enabled.set(true)
  store.invalidate()
  const third = store.current()
  assert.equal(store.revision(), 3)
  assert.equal(notices.length, 2)
  assert.equal(third.enabled, true)
  store.dispose()
})

test('failed reads, normalization, or JSON validation keep the committed snapshot and revision', () => {
  let value = { enabled: true }
  let readFails = false
  let normalizeFails = false
  let invalidNormalize = false
  let normalizes = 0
  const source = Object.freeze({
    get() {
      if (readFails) throw new Error('read failed')
      return value
    },
  })
  const ctx = createCtx()
  const store = createConfigStore(ctx, source, {
    normalize(raw) {
      normalizes += 1
      if (normalizeFails) throw new Error('normalize failed')
      if (invalidNormalize) return { bad: 1n }
      return { ...raw, normalized: true }
    },
  })
  const notices = []
  store.subscribe((snapshot, revision) => notices.push({ snapshot, revision }))

  const first = store.current()
  assert.equal(store.revision(), 1)
  assert.equal(notices.length, 1)
  assert.equal(normalizes, 1)

  store.invalidate()
  normalizeFails = true
  assert.throws(() => store.current(), /normalize failed/)
  assert.equal(store.revision(), 1)
  assert.equal(notices.length, 1)
  assert.equal(normalizes, 2)
  assert.deepEqual(first, { enabled: true, normalized: true })

  normalizeFails = false
  value = { enabled: false }
  const second = store.current()
  assert.equal(store.revision(), 2)
  assert.equal(notices.length, 2)
  assert.equal(normalizes, 3)
  assert.equal(second.enabled, false)
  assert.equal(first.enabled, true)

  store.invalidate()
  readFails = true
  assert.throws(() => store.current(), /read failed/)
  assert.equal(store.revision(), 2)
  assert.equal(notices.length, 2)
  assert.equal(normalizes, 3)

  readFails = false
  value = { enabled: 'third' }
  const third = store.current()
  assert.equal(store.revision(), 3)
  assert.equal(notices.length, 3)
  assert.equal(third.enabled, 'third')
  assert.equal(second.enabled, false)

  store.invalidate()
  invalidNormalize = true
  assert.throws(() => store.current(), TypeError)
  assert.equal(store.revision(), 3)
  assert.equal(notices.length, 3)

  invalidNormalize = false
  value = { enabled: 'fourth' }
  const fourth = store.current()
  assert.equal(store.revision(), 4)
  assert.equal(notices.length, 4)
  assert.equal(fourth.enabled, 'fourth')
  assert.equal(third.enabled, 'third')
  store.dispose()
})

test('switching only the ID updates routing, gates and defaults without disturbing session overrides or old work', async t => {
  const ctx = createCtx()
  const active = volatile('a')
  const schemes = [
    { id: 'a', specialists: { fixer: { model: { provider: 'p', model: 'first' } } } },
    {
      id: 'b', specialistsFirst: false, delegationStrategy: 'aggressive', specialists: { fixer: { enabled: false } },
      mainEffort: 'high', auto: { mode: 'local' }, slimAutoRead: false, council: { enabled: false },
    },
  ]
  const store = createConfigStore(ctx, {
    activeScheme: active.ref, schemes, auto: { mode: 'model' }, slimAutoReadMaxRequests: 7,
    mainEffort: 'default', externalToolPolicies: { docs: 'read-only' },
  }, normalizeSlimConfig)
  const settings = createSessionSettings(store)
  await settings.ready()
  t.after(async () => { await settings.disposeSessions(); store.dispose() })
  settings.setManual('manual')
  settings.setSession('off', { enabled: false })
  settings.setSession('low', { mainEffort: 'low' })
  const session = { id: 'root' }
  const gate = createDelegationGate({
    effectiveConfigFor: settings.effectiveConfig, routingPrompt, surfaceOf: () => ({ toolRegistered: true }),
  })
  const exec = { agent: { session }, name: 'bash' }
  const first = settings.effectiveConfig(session.id)
  gate.observeUserMessage(session, 'fix the problem')
  assert.equal(gate.check(exec), undefined)
  assert.equal(first.auto.mode, 'model')
  assert.equal(first.mainEffort, 'default')
  assert.equal(first.slimAutoReadMaxRequests, 7)
  assert.equal(first.slimAutoRead, true)
  assert.equal(first.council.enabled, true)
  assert.equal(Object.isFrozen(first.council.seats.alpha), true)
  assert.equal(Object.hasOwn(schemes[0], 'auto'), false)

  active.set('b')
  ctx.fire('loader/volatile-update', [['activeScheme']])
  const second = settings.effectiveConfig(session.id)
  assert.equal(second.specialistsFirst, false)
  assert.equal(second.auto.mode, 'local')
  assert.equal(second.mainEffort, 'high')
  assert.equal(second.slimAutoReadMaxRequests, 7)
  assert.equal(second.slimAutoRead, false)
  assert.equal(second.council.enabled, false)
  assert.deepEqual(second.externalToolPolicies, first.externalToolPolicies)
  assert.match(routingPrompt(second), /Delegation strategy: aggressive/)
  gate.observeUserMessage(session, 'fix the problem')
  assert.match(gate.check(exec), /user turn has no completed/)
  assert.throws(() => roleRoutes(second, 'fixer'), /disabled/)
  assert.equal(roleRoutes(first, 'fixer')[0].model, 'first')
  assert.equal(first.council.enabled, true)
  assert.equal(settings.effectiveConfig('manual').mainEffort, 'follow')
  assert.equal(settings.effectiveConfig('low').mainEffort, 'low')
  assert.equal(settings.effectiveConfig('off').enabled, false)
  assert.equal(store.revision(), 2)
})

test('bad active budgets keep the previous revision; inactive values never replace the active budget', () => {
  const active = volatile('default')
  const other = { id: 'bad', slimAutoReadMaxRequests: 9 }
  const store = createConfigStore(createCtx(), {
    activeScheme: active.ref, schemes: [{ id: 'default', slimAutoRead: false }, other],
  }, normalizeSlimConfig)
  const first = store.current()
  active.set(other.id)
  store.invalidate()
  assert.throws(() => store.current(), /slimAutoReadMaxRequests/)
  assert.equal(store.revision(), 1)
  assert.equal(first.slimAutoRead, false)
  other.slimAutoReadMaxRequests = 8
  assert.equal(store.current().slimAutoReadMaxRequests, 8)
  assert.equal(store.revision(), 2)
  store.dispose()
})

test('an invalid council admission wait keeps the committed snapshot and its valid settings', () => {
  const makeConfig = overrides => ({
    enabled: true,
    delegationStrategy: 'balanced',
    schemes: [{ id: 'default', name: '', specialists: { fixer: { enabled: true } } }],
    council: {
      enabled: true,
      useMain: false,
      mainEffort: 'inherit',
      seats: {
        alpha: { enabled: true, model: { provider: 'p', model: 'm' }, effort: 'high', prompt: 'alpha' },
      },
      synthesizer: { model: 'inherit', effort: 'inherit', prompt: 'synth' },
      ...overrides,
    },
    token: { keep: true },
  })
  let value = makeConfig({ admissionWaitMs: 45000 })
  const store = createConfigStore(createCtx(), Object.freeze({ get: () => value }), {
    normalize: normalizeSlimConfig,
  })
  const notices = []
  store.subscribe((snapshot, revision) => notices.push({ snapshot, revision }))

  const first = store.current()
  assert.equal(first.council.admissionWaitMs, 45000)
  assert.equal(first.token.keep, true)
  assert.equal(store.revision(), 1)
  assert.equal(Object.isFrozen(first.council), true)
  assert.equal(notices.length, 1)

  store.invalidate()
  value = makeConfig({ admissionWaitMs: 0 })
  assert.throws(() => store.current(), /admissionWaitMs/)
  assert.equal(store.revision(), 1)
  assert.equal(notices.length, 1)
  assert.equal(first.council.admissionWaitMs, 45000)
  assert.equal(first.council.seats.alpha.prompt, 'alpha')
  assert.equal(first.token.keep, true)

  store.invalidate()
  value = makeConfig({})
  const second = store.current()
  assert.equal(store.revision(), 2)
  assert.equal(second.council.admissionWaitMs, 30000)
  assert.equal(second.council.seats.alpha.prompt, 'alpha')
  assert.equal(second.token.keep, true)
  assert.equal(first.council.admissionWaitMs, 45000)
  assert.equal(notices.length, 2)
  store.dispose()
})

test('rejects invalid JSON and cycles, omits undefined object fields, and keeps dangerous keys as data', () => {
  let value
  const source = Object.freeze({ get: () => value })
  const ctx = createCtx()
  const store = createConfigStore(ctx, source)

  const raw = JSON.parse('{"__proto__":{"polluted":true},"constructor":"ctor","nested":{"ok":1}}')
  raw.optional = undefined
  value = raw
  const first = store.current()
  assert.equal(Object.getPrototypeOf(first), Object.prototype)
  assert.equal(Object.hasOwn(first, '__proto__'), true)
  assert.deepEqual(first['__proto__'], { polluted: true })
  assert.equal(first.constructor, 'ctor')
  assert.equal(Object.hasOwn(first, 'optional'), false)
  assert.equal(first.polluted, undefined)
  assert.equal({}.polluted, undefined)
  assert.equal(Object.isFrozen(first), true)
  assert.equal(Object.isFrozen(raw), false)
  assert.equal(Object.isFrozen(raw.nested), false)

  const cycle = { name: 'cycle' }
  cycle.self = cycle
  const invalid = [
    ['top-level undefined', undefined],
    ['bigint', { bad: 1n }],
    ['function', { bad: () => {} }],
    ['symbol', { bad: Symbol('x') }],
    ['non-finite number', { bad: Number.NaN }],
    ['date', { bad: new Date() }],
    ['map', { bad: new Map([['k', 'v']]) }],
    ['sparse array', { bad: [1, , 3] }],
    ['undefined array item', { bad: [1, undefined] }],
    ['cycle', { bad: cycle }],
  ]
  for (const [label, bad] of invalid) {
    value = bad
    store.invalidate()
    assert.throws(() => store.current(), TypeError, label)
    assert.equal(store.revision(), 1, label)
    assert.equal(first.nested.ok, 1, label)
  }

  value = { ok: true }
  const next = store.current()
  assert.equal(store.revision(), 2)
  assert.deepEqual(next, { ok: true })
  store.dispose()
})

test('a throwing subscriber cannot roll back a committed revision or stop later subscribers', () => {
  const marker = volatile(1)
  const store = createConfigStore(createCtx(), { marker: marker.ref })
  const notices = []
  store.subscribe(() => { throw new Error('subscriber failed') })
  const unsubscribe = store.subscribe((snapshot, revision) => notices.push({ snapshot, revision }))

  const first = store.current()
  assert.equal(store.revision(), 1)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].snapshot, first)

  marker.set(2)
  store.invalidate()
  const second = store.current()
  assert.equal(store.revision(), 2)
  assert.equal(second.marker, 2)
  assert.equal(notices.length, 2)
  unsubscribe()
  store.dispose()
})

test('an async rejected subscriber cannot block later subscribers or the commit', async () => {
  const marker = volatile(1)
  const store = createConfigStore(createCtx(), { marker: marker.ref })
  const notices = []
  store.subscribe(async () => {
    throw new Error('async subscriber failed')
  })
  store.subscribe((snapshot, revision) => notices.push({ snapshot, revision }))

  const first = store.current()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.revision(), 1)
  assert.equal(first.marker, 1)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].snapshot, first)
  assert.equal(notices[0].revision, 1)

  marker.set(2)
  store.invalidate()
  const second = store.current()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.revision(), 2)
  assert.equal(second.marker, 2)
  assert.equal(notices.length, 2)
  assert.equal(notices[1].snapshot, second)
  assert.equal(notices[1].revision, 2)
  store.dispose()
})

test('deep-freezes nested normalizer output even when the root is already frozen', () => {
  const store = createConfigStore(createCtx(), { value: volatile(1).ref }, {
    normalize: () => Object.freeze({ nested: { mutable: true } }),
  })
  const snapshot = store.current()
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.nested), true)
  assert.throws(() => { snapshot.nested.mutable = false }, TypeError)
  store.dispose()
})

test('isolates stores by context, rejects duplicates, and releases state on dispose', () => {
  const ctxA = createCtx()
  const ctxB = createCtx()
  const storeA = createConfigStore(ctxA, { value: volatile('A').ref })
  const storeB = createConfigStore(ctxB, { value: volatile('B').ref })
  assert.equal(getConfigStore(ctxA), storeA)
  assert.equal(getConfigStore(ctxB), storeB)
  assert.notEqual(storeA, storeB)
  assert.equal(storeA.current().value, 'A')
  assert.equal(storeB.current().value, 'B')
  assert.throws(() => createConfigStore(ctxA, {}), /already exists/)
  assert.equal(ctxA.count('loader/volatile-update'), 1)
  assert.equal(ctxB.count('loader/volatile-update'), 1)

  const unsubscribe = storeA.subscribe(() => {})
  storeA.dispose()
  assert.equal(getConfigStore(ctxA), undefined)
  assert.equal(ctxA.count('loader/volatile-update'), 0)
  assert.equal(ctxA.removed.filter(event => event === 'loader/volatile-update').length, 1)
  assert.throws(() => storeA.current(), /disposed/)
  assert.throws(() => storeA.subscribe(() => {}), /disposed/)
  unsubscribe()
  storeA.invalidate()
  storeA.dispose()
  assert.equal(ctxA.removed.filter(event => event === 'loader/volatile-update').length, 1)

  assert.equal(storeB.current().value, 'B')
  assert.equal(storeB.revision(), 1)
  assert.equal(getConfigStore(ctxB), storeB)

  const storeA2 = createConfigStore(ctxA, { value: volatile('A2').ref })
  assert.notEqual(storeA2, storeA)
  assert.equal(getConfigStore(ctxA), storeA2)
  assert.equal(storeA2.current().value, 'A2')
  storeA2.dispose()
  storeB.dispose()
  assert.equal(getConfigStore(ctxB), undefined)
  assert.deepEqual(ctxA.forbidden, [])
  assert.deepEqual(ctxB.forbidden, [])
  assert.throws(() => createConfigStore({}, {}), TypeError)
})

test('works with the upstream pure normalizeConfig on unwrapped plain data', () => {
  let reads = 0
  const raw = {
    enabled: true,
    specialistsFirst: true,
    delegationStrategy: 'balanced',
    activeScheme: 'custom',
    schemes: [{
      id: 'custom',
      name: 'Custom',
      specialists: {
        explorer: {
          enabled: false,
          model: { provider: 'mock', model: 'mock-1' },
          effort: 'default',
          fallbacks: [],
          externalTools: 'all',
        },
      },
    }],
    externalToolPolicies: {},
  }
  const config = Object.fromEntries(Object.entries(raw).map(([key, value]) => [
    key,
    volatile(value, () => { reads += 1 }).ref,
  ]))
  const expected = normalizeConfig(JSON.parse(JSON.stringify(raw)))
  const store = createConfigStore(createCtx(), config, normalizeConfig)
  const actual = store.current()
  assert.deepEqual(actual, expected)
  assert.equal(reads, 6)
  assert.equal(store.current(), actual)
  assert.equal(reads, 6)
  assert.equal(Object.isFrozen(actual), true)
  assert.equal(actual.activeScheme, 'custom')
  assert.equal(actual.schemes.find(scheme => scheme.id === 'custom').specialists.explorer.enabled, false)
  assert.equal(actual.schemes.find(scheme => scheme.id === 'custom').specialists.oracle.enabled, true)
  store.dispose()
})
