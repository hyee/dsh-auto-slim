// Unit tests for lib/synthesis-effort.js.
//
// These tests drive the controller with a fake host event bus and fake main
// Agent/session; real lifecycle timing (turn-stopping vs turn/end) is modeled
// directly. No DSH host, network, or real session store is used.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyMainSynthesisEffort,
  captureMainSelectionBaseline,
  isInternalSelection,
} from '../lib/synthesis-effort.js'
import { isInternalSelection as exportedInternalSelection } from '../lib/council.js'

function createBus() {
  const listeners = new Map()
  return {
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    total() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
}

function sameSelection(left, right) {
  return left !== undefined && right !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null)
}

function createFakeAgent(bus, {
  selection = { provider: 'p', model: 'parent-model', reasoningEffort: 'low' },
  status = 'running',
  id = 'main-1',
  publishingGuard = false,
} = {}) {
  const initial = { ...selection }
  let current = { ...selection }
  let publishing = false
  const events = []
  const selectCalls = []
  const session = {
    id,
    seq: 0,
    snapshotEvents(fromSeq = 0) {
      return events.slice(Number(fromSeq))
    },
  }
  const agent = {
    status,
    session,
    model: {
      current: () => ({ ...current }),
      select(candidate) {
        if (publishingGuard && publishing) {
          const error = new Error('session append cannot reenter while another append is being published')
          error.code = 'REENTRANT_APPEND'
          throw error
        }
        selectCalls.push({ ...candidate })
        if (candidate.provider !== initial.provider || candidate.model !== initial.model) {
          throw new Error('model.select must never change the provider/model')
        }
        if (sameSelection(current, candidate)) return
        current = { ...candidate }
        const event = { type: 'model/selection', seq: session.seq, data: { ...candidate } }
        events.push(event)
        session.seq += 1
        bus.emit('session/event', session, event)
      },
    },
  }
  return {
    agent,
    session,
    events,
    selectCalls,
    get current() {
      return { ...current }
    },
    userSelect(next) {
      agent.model.select(next)
    },
    emitSelectionFromOtherSession(next) {
      bus.emit('session/event', { id: 'other-session' }, {
        type: 'model/selection',
        seq: 999,
        data: { ...next },
      })
    },
    turnStopping(otherAgent = false) {
      bus.emit('agent/turn-stopping', {
        agent: otherAgent ? {} : agent,
        turn: 1,
        signal: new AbortController().signal,
      })
    },
    turnEndDeferred(reason = 'aborted') {
      const event = { type: 'turn/end', seq: session.seq, data: { reason: { kind: reason } } }
      events.push(event)
      session.seq += 1
      publishing = true
      try {
        bus.emit('session/event', session, event)
      } finally {
        publishing = false
      }
    },
  }
}

function createLlm(options = {}) {
  const calls = { catalog: [], resolve: [] }
  return {
    calls,
    async isModelInCatalog(provider, model) {
      calls.catalog.push({ provider, model })
      return true
    },
    async resolveCallConfig(config) {
      calls.resolve.push({ ...config })
      if (typeof options.resolve === 'function') return options.resolve(config)
      return { ...config }
    },
  }
}

function makeEnv(agentOptions = {}) {
  const bus = createBus()
  const fake = createFakeAgent(bus, agentOptions)
  const llm = createLlm(agentOptions.llm)
  const ctx = { on: (name, listener) => bus.on(name, listener), llm }
  return { bus, fake, llm, ctx, parent: fake.agent }
}

async function apply(env, {
  mainEffort = 'high',
  baseline = captureMainSelectionBaseline(env.parent),
  snapshot = { auto: { mode: 'local' } },
  taskText = 'Synthesize the council answer.',
} = {}) {
  return applyMainSynthesisEffort({
    ctx: env.ctx,
    parent: env.parent,
    signal: undefined,
    snapshot,
    llm: env.llm,
    mainEffort,
    baseline,
    taskText,
  })
}

test('council.js re-exports the exact isInternalSelection function', () => {
  assert.equal(exportedInternalSelection, isInternalSelection)
  assert.equal(isInternalSelection(undefined), false)
  assert.equal(isInternalSelection({}), false)
})

test('internal selection covers apply and restore, but never a user selection', async () => {
  const env = makeEnv()
  const flags = []
  const off = env.bus.on('session/event', (session, event) => {
    if (session === env.fake.session && event.type === 'model/selection') {
      flags.push(isInternalSelection(env.parent))
    }
  })

  const result = await apply(env, { mainEffort: 'high' })
  assert.equal(result.aborted, false)
  assert.equal(result.applied, true)
  assert.deepEqual(env.fake.current, { provider: 'p', model: 'parent-model', reasoningEffort: 'high' })
  assert.equal(isInternalSelection(env.parent), true)
  assert.deepEqual(flags, [true])

  env.fake.turnStopping()
  assert.deepEqual(env.fake.current, { provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
  assert.deepEqual(env.fake.selectCalls.map(call => call.reasoningEffort), ['high', 'low'])
  assert.deepEqual(flags, [true, true])
  assert.equal(isInternalSelection(env.parent), true)
  off()
  assert.equal(env.bus.total(), 0)
  env.fake.turnStopping()
  assert.equal(env.fake.selectCalls.length, 2)
})

test('default omits reasoningEffort and restores the exact previous selection', async () => {
  const env = makeEnv()
  const result = await apply(env, { mainEffort: 'default' })

  assert.equal(result.applied, true)
  assert.deepEqual(env.fake.current, { provider: 'p', model: 'parent-model' })
  assert.equal(Object.hasOwn(env.fake.current, 'reasoningEffort'), false)
  assert.deepEqual(env.fake.selectCalls, [{ provider: 'p', model: 'parent-model' }])
  assert.deepEqual(result.info.selection, { provider: 'p', model: 'parent-model' })
  assert.deepEqual(result.info.previous, { provider: 'p', model: 'parent-model', reasoningEffort: 'low' })

  env.fake.turnStopping()
  assert.deepEqual(env.fake.current, { provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
  assert.equal(env.bus.total(), 0)
})

test('inherit is a no-op without reading lifecycle or selecting', async () => {
  const env = makeEnv({ status: 'idle' })
  const result = await apply(env, { mainEffort: 'inherit' })
  assert.deepEqual(result, {
    aborted: false,
    applied: false,
    info: { requested: 'inherit', applied: false, status: 'inherited' },
    warnings: [],
  })
  assert.equal(env.fake.selectCalls.length, 0)
  assert.equal(env.bus.total(), 0)
})

test('unchanged selection is reported without an internal selection event', async () => {
  const env = makeEnv({
    selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
  })
  const result = await apply(env, { mainEffort: 'high' })
  assert.equal(result.applied, false)
  assert.deepEqual(result.info, {
    requested: 'high',
    applied: false,
    status: 'unchanged',
    selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
  })
  assert.equal(env.fake.selectCalls.length, 0)
  assert.equal(isInternalSelection(env.parent), false)
  assert.equal(env.bus.total(), 0)
})

test('not running, external switches (including ABA), and unsupported efforts skip with warnings', async () => {
  {
    const env = makeEnv({ status: 'idle' })
    const result = await apply(env)
    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'PARENT_NOT_RUNNING')
    assert.match(result.warnings[0], /^synthesis effort:/)
    assert.match(result.warnings[0], /not running/i)
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
  for (const variant of ['changed', 'aba']) {
    const env = makeEnv()
    const baseline = captureMainSelectionBaseline(env.parent)
    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
    if (variant === 'aba') env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
    const before = env.fake.selectCalls.length
    const result = await apply(env, { baseline })
    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'EXTERNAL_SELECTION_CHANGED')
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0], /selection changed/)
    assert.equal(env.fake.selectCalls.length, before)
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({
      llm: {
        resolve(config) {
          if (config.reasoningEffort === 'high') {
            const error = new Error('effort high is not supported by this model')
            error.code = 'UNSUPPORTED_REASONING_EFFORT'
            throw error
          }
          return { ...config }
        },
      },
    })
    const result = await apply(env)
    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'UNSUPPORTED_REASONING_EFFORT')
    assert.match(result.warnings[0], /effort high is not supported/)
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
})

test('user selection during synthesis wins including ABA, and other sessions/agents do not interfere', async () => {
  for (const sequence of [['medium'], ['medium', 'high'], ['medium', 'low']]) {
    const env = makeEnv()
    const result = await apply(env)
    assert.equal(result.applied, true)
    env.fake.turnStopping(true)
    env.fake.emitSelectionFromOtherSession({ provider: 'p', model: 'parent-model', reasoningEffort: 'max' })
    assert.equal(env.fake.current.reasoningEffort, 'high')
    for (const effort of sequence) {
      env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: effort })
    }
    env.fake.turnStopping()
    assert.equal(env.fake.current.reasoningEffort, sequence[sequence.length - 1])
    assert.deepEqual(
      env.fake.selectCalls.map(call => call.reasoningEffort),
      ['high', ...sequence],
    )
    assert.equal(isInternalSelection(env.parent), false)
    assert.equal(env.bus.total(), 0)
  }
})

test('abnormal turn/end restores in a microtask and never appends reentrantly during publication', async () => {
  const env = makeEnv({ publishingGuard: true })
  const result = await apply(env)
  assert.equal(result.applied, true)
  assert.equal(env.fake.current.reasoningEffort, 'high')

  env.fake.turnEndDeferred('aborted')
  assert.equal(env.fake.current.reasoningEffort, 'high')
  assert.equal(env.fake.selectCalls.length, 1)
  await Promise.resolve()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(env.fake.selectCalls.length, 2)
  assert.equal(isInternalSelection(env.parent), true)
  assert.equal(env.bus.total(), 0)
})

test('a second override on the same agent is refused until the active one restores', async () => {
  const env = makeEnv()
  const first = await apply(env)
  assert.equal(first.applied, true)
  const second = await apply(env, { mainEffort: 'medium' })
  assert.equal(second.applied, false)
  assert.equal(second.info.code, 'EFFORT_ALREADY_ACTIVE')
  assert.equal(env.fake.selectCalls.length, 1)
  env.fake.turnStopping()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  const third = await apply(env, { mainEffort: 'medium' })
  assert.equal(third.applied, true)
  env.fake.turnStopping()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(env.bus.total(), 0)
})
