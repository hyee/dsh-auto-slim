// Unit tests for lib/effort.js.
//
// These use fake LLM and parent surfaces only. They cover default (omitted
// effort, no default pinning), inherit (resolved parent effort, route intent
// agreement, missing/unsupported fallback with reason, no maxTokens), manual
// effort (including native 'auto'), error distinctions, dynamic rejection,
// cancellation, and in-flight catalog sharing.
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveEffort } from '../lib/effort.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function until(predicate, message) {
  for (let turn = 0; turn < 100 && !predicate(); turn++) await Promise.resolve()
  assert.equal(predicate(), true, message)
}

function createLlm(options = {}) {
  const catalogCalls = []
  const resolveCalls = []
  const llm = {
    async isModelInCatalog(provider, model) {
      catalogCalls.push({ provider, model })
      return typeof options.catalog === 'function' ? options.catalog(provider, model) : options.catalog ?? true
    },
    async resolveCallConfig(config, signal) {
      resolveCalls.push({ config, signal })
      return typeof options.resolve === 'function' ? options.resolve(config, signal) : { ...config }
    },
  }
  return { llm, catalogCalls, resolveCalls }
}

function createParent({ header, current } = {}) {
  const reads = { header: 0, current: 0, select: 0 }
  const parent = {
    session: {
      requestHeader() {
        reads.header += 1
        return header === undefined ? undefined : { config: header }
      },
    },
    model: {
      current() {
        reads.current += 1
        return current === undefined ? undefined : { ...current }
      },
      select() {
        reads.select += 1
        throw new Error('resolveEffort must not select on the parent agent')
      },
    },
  }
  return { parent, reads }
}

/** Any access to this parent is a bug for modes that must not read it. */
const untouchedParent = new Proxy({}, {
  get(_target, property) {
    throw new Error(`resolveEffort must not read parent.${String(property)}`)
  },
})

const P = 'probe-provider'
const M = 'probe-model'
const N = 'probe-other-model'

function routeOf(model, effort) {
  return { provider: P, model, ...(effort === undefined ? {} : { effort }) }
}

function parentRoute(overrides = {}) {
  return { provider: P, model: M, reasoningEffort: 'high', ...overrides }
}

test('default mode validates the route but never pins a resolved adapter default', async () => {
  const { llm, catalogCalls, resolveCalls } = createLlm({
    resolve: config => ({ ...config, reasoningEffort: 'medium', maxTokens: 99 }),
  })

  const result = await resolveEffort({
    llm,
    route: routeOf(M, 'default'),
    parent: untouchedParent,
  })

  assert.deepEqual(result, { selection: { provider: P, model: M } })
  assert.equal(Object.hasOwn(result.selection, 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(result.selection, 'maxTokens'), false)
  assert.equal(Object.hasOwn(result, 'reason'), false)
  assert.deepEqual(catalogCalls, [{ provider: P, model: M }])
  assert.deepEqual(resolveCalls.map(call => call.config), [{ provider: P, model: M }])
  assert.equal(resolveCalls[0].signal, undefined)
})

test('omitted and empty effort mean model default', async () => {
  const { llm, resolveCalls } = createLlm()

  const omitted = await resolveEffort({ llm, route: { provider: P, model: M } })
  const empty = await resolveEffort({ llm, route: { provider: P, model: M, effort: '' } })

  assert.deepEqual(omitted.selection, { provider: P, model: M })
  assert.deepEqual(empty.selection, { provider: P, model: M })
  assert.equal(resolveCalls.length, 2)
  for (const call of resolveCalls) {
    assert.equal(Object.hasOwn(call.config, 'reasoningEffort'), false)
  }
})

test('manual effort includes native auto and is forwarded exactly', async () => {
  const { llm, resolveCalls } = createLlm()

  const high = await resolveEffort({ llm, route: routeOf(M, 'high'), parent: untouchedParent })
  const auto = await resolveEffort({ llm, route: routeOf(M, 'auto'), parent: untouchedParent })

  assert.deepEqual(high.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual(auto.selection, { provider: P, model: M, reasoningEffort: 'auto' })
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: M, reasoningEffort: 'high' },
    { provider: P, model: M, reasoningEffort: 'auto' },
  ])
  assert.equal(Object.hasOwn(high.selection, 'maxTokens'), false)
})

test('manual unknown or unsupported effort rejects without fallback', async () => {
  const unsupported = Object.assign(
    new Error('provider "p" model "m" does not support reasoning effort "ultra"'),
    { code: 'UNSUPPORTED_REASONING_EFFORT' },
  )
  const { llm, resolveCalls } = createLlm({
    resolve() {
      throw unsupported
    },
  })

  await assert.rejects(
    resolveEffort({ llm, route: routeOf(M, 'ultra'), parent: untouchedParent }),
    (error) => {
      assert.equal(error, unsupported)
      return true
    },
  )
  assert.equal(resolveCalls.length, 1)
  assert.deepEqual(resolveCalls[0].config, { provider: P, model: M, reasoningEffort: 'ultra' })
})

test('separates missing model from unknown capability', async () => {
  const missing = createLlm({ catalog: false })
  await assert.rejects(
    resolveEffort({ llm: missing.llm, route: routeOf('missing', 'high') }),
    (error) => {
      assert.equal(error.code, 'UNKNOWN_MODEL')
      return true
    },
  )
  assert.equal(missing.resolveCalls.length, 0)

  const catalogFailure = Object.assign(new Error('catalog listing failed'), { code: 'INVALID_CATALOG' })
  const brokenCatalog = createLlm({
    catalog() {
      throw catalogFailure
    },
  })
  await assert.rejects(
    resolveEffort({ llm: brokenCatalog.llm, route: routeOf(M, 'high') }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      assert.equal(error.cause, catalogFailure)
      return true
    },
  )
  assert.equal(brokenCatalog.resolveCalls.length, 0)

  const metadataFailure = Object.assign(new Error('invalid reasoning metadata'), {
    code: 'INVALID_MODEL_REASONING',
  })
  const brokenMetadata = createLlm({
    resolve() {
      throw metadataFailure
    },
  })
  await assert.rejects(
    resolveEffort({ llm: brokenMetadata.llm, route: routeOf(M, 'high') }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      assert.equal(error.cause, metadataFailure)
      return true
    },
  )
  assert.equal(brokenMetadata.catalogCalls.length, 1)
})

test('an explicit effort changed by resolveCallConfig is rejected', async () => {
  const { llm } = createLlm({
    resolve: config => ({ ...config, reasoningEffort: 'low' }),
  })

  await assert.rejects(
    resolveEffort({ llm, route: routeOf(M, 'max') }),
    (error) => {
      assert.equal(error.code, 'EFFORT_NOT_APPLIED')
      return true
    },
  )
})

test('inherit copies the parent resolved header effort, not its intent label or maxTokens', async () => {
  const header = Object.freeze({
    ...parentRoute(),
    maxTokens: 4096,
    adapterDefaults: { maxTokens: true },
  })
  const current = Object.freeze({ provider: P, model: M, reasoningEffort: 'auto' })
  const { parent, reads } = createParent({ header, current })
  const { llm, resolveCalls } = createLlm()

  const result = await resolveEffort({ llm, route: routeOf(M, 'inherit'), parent })

  assert.deepEqual(result, {
    selection: { provider: P, model: M, reasoningEffort: 'high' },
  })
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: M, reasoningEffort: 'high' },
  ])
  assert.equal(Object.hasOwn(result.selection, 'maxTokens'), false)
  assert.equal(Object.hasOwn(resolveCalls[0].config, 'maxTokens'), false)
  assert.equal(reads.select, 0)

  // A new call reads the parent's header again instead of caching an answer.
  const next = createParent({
    header: { provider: P, model: M, reasoningEffort: 'max' },
    current: { provider: P, model: M },
  })
  const second = await resolveEffort({ llm, route: routeOf(M, 'inherit'), parent: next.parent })
  assert.deepEqual(second.selection, { provider: P, model: M, reasoningEffort: 'max' })
})

test('a fixed child model can inherit the parent resolved effort when it supports it', async () => {
  const { parent, reads } = createParent({ header: parentRoute(), current: { provider: P, model: M } })
  const { llm, resolveCalls } = createLlm()

  const result = await resolveEffort({ llm, route: routeOf(N, 'inherit'), parent })

  assert.deepEqual(result, {
    selection: { provider: P, model: N, reasoningEffort: 'high' },
  })
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: N, reasoningEffort: 'high' },
  ])
  assert.equal(reads.select, 0)
})

test('inherit falls back to the child model default when the child model lacks the effort', async () => {
  const { parent, reads } = createParent({
    header: { ...parentRoute(), maxTokens: 2048 },
    current: { provider: P, model: M },
  })
  const unsupported = Object.assign(
    new Error('provider "probe-provider" model "probe-other-model" does not support reasoning effort "high"'),
    { code: 'UNSUPPORTED_REASONING_EFFORT' },
  )
  const { llm, resolveCalls } = createLlm({
    resolve(config) {
      if (config.reasoningEffort === 'high') throw unsupported
      return { ...config }
    },
  })

  const result = await resolveEffort({ llm, route: routeOf(N, 'inherit'), parent })

  assert.deepEqual(result.selection, { provider: P, model: N })
  assert.equal(Object.hasOwn(result.selection, 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(result.selection, 'maxTokens'), false)
  assert.match(result.reason, /high/)
  assert.match(result.reason, /default/)
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: N, reasoningEffort: 'high' },
    { provider: P, model: N },
  ])
  assert.equal(reads.select, 0)
})

test('inherit falls back with a reason when parent resolved information is missing', async () => {
  const scenarios = [
    { name: 'no parent', parent: undefined },
    { name: 'no request header', parent: createParent({ current: { provider: P, model: M } }).parent },
    {
      name: 'header without effort',
      parent: createParent({
        header: { provider: P, model: M },
        current: { provider: P, model: M },
      }).parent,
    },
    {
      name: 'missing current selection',
      parent: createParent({
        header: parentRoute(),
      }).parent,
    },
    {
      name: 'parent current route changed',
      parent: createParent({
        header: parentRoute(),
        current: { provider: P, model: N, reasoningEffort: 'high' },
      }).parent,
    },
  ]

  for (const scenario of scenarios) {
    const { llm, resolveCalls } = createLlm()
    const result = await resolveEffort({
      llm,
      route: routeOf(N, 'inherit'),
      parent: scenario.parent,
    })

    assert.deepEqual(result.selection, { provider: P, model: N }, scenario.name)
    assert.equal(Object.hasOwn(result.selection, 'reasoningEffort'), false, scenario.name)
    assert.equal(typeof result.reason, 'string', scenario.name)
    assert.match(result.reason, /parent/, scenario.name)
    assert.match(result.reason, /default/, scenario.name)
    assert.deepEqual(resolveCalls.map(call => call.config), [{ provider: P, model: N }], scenario.name)
  }
})

test('inherit does not silently fall back on missing-model or capability-unknown errors', async () => {
  const { parent } = createParent({ header: parentRoute(), current: { provider: P, model: M } })

  const missing = createLlm({ catalog: false })
  await assert.rejects(
    resolveEffort({ llm: missing.llm, route: routeOf('missing', 'inherit'), parent }),
    (error) => {
      assert.equal(error.code, 'UNKNOWN_MODEL')
      return true
    },
  )
  assert.equal(missing.resolveCalls.length, 0)

  const metadataFailure = Object.assign(new Error('invalid reasoning metadata'), {
    code: 'INVALID_MODEL_REASONING',
  })
  const broken = createLlm({
    resolve() {
      throw metadataFailure
    },
  })
  await assert.rejects(
    resolveEffort({ llm: broken.llm, route: routeOf(N, 'inherit'), parent }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      return true
    },
  )
  assert.equal(broken.resolveCalls.length, 1)
  assert.equal(broken.resolveCalls[0].config.reasoningEffort, 'high')
})

test('inherit propagates a failure of the fallback child default', async () => {
  const { parent } = createParent({ header: parentRoute(), current: { provider: P, model: M } })
  const unsupported = Object.assign(new Error('inherited effort unsupported'), {
    code: 'UNSUPPORTED_REASONING_EFFORT',
  })
  const fallbackFailure = Object.assign(new Error('default route metadata failed'), {
    code: 'INVALID_MODEL_REASONING',
  })
  const { llm, resolveCalls } = createLlm({
    resolve(config) {
      if (config.reasoningEffort === 'high') throw unsupported
      throw fallbackFailure
    },
  })

  await assert.rejects(
    resolveEffort({ llm, route: routeOf(N, 'inherit'), parent }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      assert.equal(error.cause, fallbackFailure)
      return true
    },
  )
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: N, reasoningEffort: 'high' },
    { provider: P, model: N },
  ])
})

test('dynamic effort is rejected before any LLM or parent access', async () => {
  const { llm, catalogCalls, resolveCalls } = createLlm()

  await assert.rejects(
    resolveEffort({
      llm,
      route: routeOf(M, 'dynamic'),
      parent: untouchedParent,
      task: 'do something',
      config: { dynamic: true },
      taskId: 'task-1',
    }),
    (error) => {
      assert.equal(error.code, 'EFFORT_DYNAMIC_NOT_ENABLED')
      return true
    },
  )
  assert.equal(catalogCalls.length, 0)
  assert.equal(resolveCalls.length, 0)
})

test('a caller signal cancels catalog validation and already-aborted calls', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel catalog')
  const started = deferred()
  const gate = deferred()
  const resolveCalls = []
  const llm = {
    isModelInCatalog() {
      started.resolve()
      return gate.promise
    },
    async resolveCallConfig(config) {
      resolveCalls.push(config)
      return { ...config }
    },
  }

  const pending = resolveEffort({
    llm,
    route: routeOf(M, 'high'),
    signal: controller.signal,
  })
  pending.catch(() => {})
  await started.promise
  controller.abort(reason)

  await assert.rejects(pending, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(resolveCalls.length, 0)
  gate.resolve(true)
  await Promise.resolve()

  const preAborted = new AbortController()
  const preReason = new Error('already aborted')
  preAborted.abort(preReason)
  let calls = 0
  const idle = {
    isModelInCatalog() {
      calls += 1
      return true
    },
    resolveCallConfig() {
      calls += 1
      return {}
    },
  }
  await assert.rejects(
    resolveEffort({ llm: idle, route: routeOf(M), signal: preAborted.signal }),
    (error) => {
      assert.equal(error, preReason)
      return true
    },
  )
  assert.equal(calls, 0)
})

test('a caller signal cancels resolveCallConfig and is forwarded to the host', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel config')
  const started = deferred()
  const gate = deferred()
  let passedSignal
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config, signal) {
      passedSignal = signal
      started.resolve()
      return gate.promise
    },
  }

  const pending = resolveEffort({
    llm,
    route: routeOf(M, 'high'),
    signal: controller.signal,
  })
  pending.catch(() => {})
  await started.promise
  assert.equal(passedSignal.aborted, false)
  controller.abort(reason)
  assert.equal(passedSignal.aborted, true)
  await assert.rejects(pending, (error) => {
    assert.equal(error, reason)
    return true
  })
  gate.reject(reason)
  await Promise.resolve()
})

test('concurrent effort resolutions share only the in-flight catalog query and never reuse it', async () => {
  const gates = []
  const catalogCalls = []
  const resolveCalls = []
  const llm = {
    isModelInCatalog(provider, model) {
      catalogCalls.push({ provider, model })
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    },
    async resolveCallConfig(config) {
      resolveCalls.push({ ...config })
      return { ...config }
    },
  }

  const first = resolveEffort({ llm, route: routeOf(M, 'high') })
  const second = resolveEffort({ llm, route: routeOf(M, 'max') })
  await until(() => gates.length === 1, 'concurrent calls should share one in-flight catalog check')
  gates[0].resolve(true)
  assert.deepEqual((await first).selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual((await second).selection, { provider: P, model: M, reasoningEffort: 'max' })
  assert.equal(catalogCalls.length, 1)
  assert.equal(resolveCalls.length, 2)

  const third = resolveEffort({ llm, route: routeOf(M) })
  await until(() => gates.length === 2, 'a later call must issue a fresh catalog check')
  gates[1].resolve(true)
  assert.deepEqual((await third).selection, { provider: P, model: M })
  assert.equal(catalogCalls.length, 2)
  assert.equal(resolveCalls.length, 3)
})

test('invalid routes are rejected before any LLM call', async () => {
  let calls = 0
  const llm = {
    isModelInCatalog() {
      calls += 1
      return true
    },
    resolveCallConfig() {
      calls += 1
      return {}
    },
  }

  await assert.rejects(
    resolveEffort({ llm, route: { provider: '', model: M, effort: 'high' } }),
    TypeError,
  )
  await assert.rejects(
    resolveEffort({ llm, route: { provider: P, model: M, effort: 42 } }),
    TypeError,
  )
  assert.equal(calls, 0)
})
