// Unit tests for lib/select-route.js.
//
// These use fake Agent/LLM surfaces only. They cover copying the selection,
// the catalog -> resolveCallConfig -> select order, strict rejection without
// select, cancellation, concurrent latest-wins validation, external selection
// staleness, session notifications (including ABA and self-commit), in-flight
// catalog sharing, and the pre-preparation request contract.
import assert from 'node:assert/strict'
import test from 'node:test'
import { notifyModelSelection, selectRoute } from '../lib/select-route.js'

function createAgent() {
  const selected = []
  const agent = {
    model: {
      select(selection) {
        selected.push(selection)
      },
    },
  }
  return { agent, selected }
}

function createLlm(handlers = {}) {
  const catalogCalls = []
  const resolveCalls = []
  const llm = {
    async isModelInCatalog(provider, model) {
      catalogCalls.push({ provider, model })
      return handlers.catalog === undefined ? true : handlers.catalog(provider, model)
    },
    async resolveCallConfig(config, signal) {
      resolveCalls.push({ config, signal })
      return handlers.resolve === undefined ? { ...config } : handlers.resolve(config, signal)
    },
  }
  return { llm, catalogCalls, resolveCalls }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createLiveAgent({ sessionId, current, notifyOnSelect = false } = {}) {
  const selected = []
  let selection = current === undefined ? undefined : { ...current }
  const agent = {
    model: {
      current() {
        return selection === undefined ? undefined : { ...selection }
      },
      select(next) {
        selected.push(next)
        selection = { ...next }
        if (notifyOnSelect) notifyModelSelection(sessionId)
      },
    },
  }
  if (sessionId !== undefined) agent.session = { id: sessionId }
  return {
    agent,
    selected,
    get current() {
      return selection === undefined ? undefined : { ...selection }
    },
  }
}

/** Let queued promise reactions run until a condition holds, then assert it. */
async function until(predicate, message) {
  for (let turn = 0; turn < 100 && !predicate(); turn++) await Promise.resolve()
  assert.equal(predicate(), true, message)
}

test('selects a catalogued explicit effort after config validation', async () => {
  const order = []
  const selection = Object.freeze({
    provider: 'probe-provider',
    model: 'probe-model',
    reasoningEffort: 'max',
    maxTokens: 123,
    extra: { secret: true },
  })
  const selected = []
  const agent = {
    model: {
      select(route) {
        order.push('select')
        selected.push(route)
      },
    },
  }
  const catalogCalls = []
  const resolveCalls = []
  const llm = {
    async isModelInCatalog(provider, model) {
      order.push('catalog')
      catalogCalls.push({ provider, model })
      return true
    },
    async resolveCallConfig(config, signal) {
      order.push('resolve')
      resolveCalls.push({ config, signal })
      return { ...config, maxTokens: 999 }
    },
  }

  const applied = await selectRoute({ agent, llm, selection })

  assert.deepEqual(order, ['catalog', 'resolve', 'select'])
  assert.deepEqual(catalogCalls, [{ provider: 'probe-provider', model: 'probe-model' }])
  assert.deepEqual(resolveCalls[0].config, {
    provider: 'probe-provider',
    model: 'probe-model',
    reasoningEffort: 'max',
  })
  assert.equal(Object.hasOwn(resolveCalls[0].config, 'maxTokens'), false)
  assert.equal(Object.hasOwn(resolveCalls[0].config, 'extra'), false)
  assert.deepEqual(selected, [{
    provider: 'probe-provider',
    model: 'probe-model',
    reasoningEffort: 'max',
  }])
  assert.equal(applied, selected[0])
  assert.notEqual(applied, selection)
  assert.equal(Object.hasOwn(selected[0], 'maxTokens'), false)
})

test('beforeCommit runs immediately before synchronous select and throwing prevents commit', async () => {
  const order = []
  const live = createLiveAgent({ current: { provider: 'probe-provider', model: 'probe-model' } })
  const originalSelect = live.agent.model.select
  live.agent.model.select = function select(next) {
    order.push('select')
    return originalSelect.call(this, next)
  }
  const llm = {
    async isModelInCatalog() {
      order.push('catalog')
      return true
    },
    async resolveCallConfig(config) {
      order.push('resolve')
      return { ...config }
    },
  }
  const selection = { provider: 'probe-provider', model: 'probe-model', reasoningEffort: 'high' }
  const seen = []
  const applied = await selectRoute({
    agent: live.agent,
    llm,
    selection,
    beforeCommit(route) {
      order.push('beforeCommit')
      seen.push(route)
    },
  })
  assert.deepEqual(order, ['catalog', 'resolve', 'beforeCommit', 'select'])
  assert.deepEqual(seen, [selection])
  assert.deepEqual(applied, selection)

  await assert.rejects(
    selectRoute({
      agent: live.agent,
      llm,
      selection: { provider: 'probe-provider', model: 'probe-model', reasoningEffort: 'max' },
      beforeCommit() {
        throw new Error('commit refused')
      },
    }),
    /commit refused/,
  )
  assert.equal(live.current.reasoningEffort, 'high', 'a throw in beforeCommit must not reach model.select')

  await assert.rejects(
    selectRoute({ agent: live.agent, llm, selection, beforeCommit: 'not-a-function' }),
    /beforeCommit/,
  )
})

test('keeps an omitted effort omitted and never pins an adapter default', async () => {
  const selection = Object.freeze({ provider: 'probe-provider', model: 'probe-model', maxTokens: 50 })
  const { agent, selected } = createAgent()
  const { llm, resolveCalls } = createLlm({
    resolve: config => ({ ...config, reasoningEffort: 'medium', maxTokens: 77 }),
  })

  const applied = await selectRoute({ agent, llm, selection })

  assert.deepEqual(resolveCalls[0].config, { provider: 'probe-provider', model: 'probe-model' })
  assert.equal(Object.hasOwn(resolveCalls[0].config, 'reasoningEffort'), false)
  assert.deepEqual(selected, [{ provider: 'probe-provider', model: 'probe-model' }])
  assert.equal(Object.hasOwn(selected[0], 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(applied, 'reasoningEffort'), false)
})

test('rejects an uncatalogued or non-confirming model without resolving or selecting', async () => {
  const uncatalogued = createAgent()
  const first = createLlm({ catalog: () => false })
  await assert.rejects(
    selectRoute({ agent: uncatalogued.agent, llm: first.llm, selection: { provider: 'p', model: 'missing' } }),
    (error) => {
      assert.equal(error.code, 'SELECTION_NOT_IN_CATALOG')
      return true
    },
  )
  assert.deepEqual(first.catalogCalls, [{ provider: 'p', model: 'missing' }])
  assert.equal(first.resolveCalls.length, 0)
  assert.equal(uncatalogued.selected.length, 0)

  const notConfirmed = createAgent()
  const second = createLlm({ catalog: () => 1 })
  await assert.rejects(
    selectRoute({ agent: notConfirmed.agent, llm: second.llm, selection: { provider: 'p', model: 'm' } }),
    (error) => {
      assert.equal(error.code, 'SELECTION_NOT_IN_CATALOG')
      return true
    },
  )
  assert.equal(second.resolveCalls.length, 0)
  assert.equal(notConfirmed.selected.length, 0)
})

test('propagates a catalog failure without resolving or selecting', async () => {
  const failure = Object.assign(new Error('catalog unavailable'), { code: 'CATALOG_DOWN' })
  const { agent, selected } = createAgent()
  const llm = {
    async isModelInCatalog() {
      throw failure
    },
    async resolveCallConfig() {
      throw new Error('must not be called')
    },
  }

  await assert.rejects(
    selectRoute({ agent, llm, selection: { provider: 'p', model: 'm' } }),
    (error) => {
      assert.equal(error, failure)
      return true
    },
  )
  assert.equal(selected.length, 0)
})

test('rejects an unsupported explicit effort without downgrading or selecting', async () => {
  const unsupported = Object.assign(
    new Error('provider "p" model "m" does not support reasoning effort "max"'),
    { code: 'UNSUPPORTED_REASONING_EFFORT' },
  )
  const { agent, selected } = createAgent()
  const { llm, resolveCalls } = createLlm({
    resolve() {
      throw unsupported
    },
  })

  await assert.rejects(
    selectRoute({ agent, llm, selection: { provider: 'p', model: 'm', reasoningEffort: 'max' } }),
    (error) => {
      assert.equal(error, unsupported)
      return true
    },
  )
  assert.deepEqual(resolveCalls[0].config, {
    provider: 'p',
    model: 'm',
    reasoningEffort: 'max',
  })
  assert.equal(resolveCalls.length, 1)
  assert.equal(selected.length, 0)
})

test('rejects a call config that changes the route or downgrades an explicit effort', async () => {
  const effortAgent = createAgent()
  const effort = createLlm({
    resolve: config => ({ ...config, reasoningEffort: 'high' }),
  })
  await assert.rejects(
    selectRoute({
      agent: effortAgent.agent,
      llm: effort.llm,
      selection: { provider: 'p', model: 'm', reasoningEffort: 'max' },
    }),
    (error) => {
      assert.equal(error.code, 'SELECTION_EFFORT_NOT_APPLIED')
      return true
    },
  )
  assert.equal(effortAgent.selected.length, 0)

  const routeAgent = createAgent()
  const route = createLlm({
    resolve: config => ({ ...config, provider: 'other' }),
  })
  await assert.rejects(
    selectRoute({
      agent: routeAgent.agent,
      llm: route.llm,
      selection: { provider: 'p', model: 'm', reasoningEffort: 'max' },
    }),
    (error) => {
      assert.equal(error.code, 'SELECTION_ROUTE_CHANGED')
      return true
    },
  )
  assert.equal(routeAgent.selected.length, 0)
})

test('cancels during catalog validation without resolving or selecting', async () => {
  const controller = new AbortController()
  const reason = new Error('caller cancelled catalog')
  const catalogStarted = deferred()
  const catalog = deferred()
  let resolveCalls = 0
  const llm = {
    isModelInCatalog() {
      catalogStarted.resolve()
      return catalog.promise
    },
    resolveCallConfig() {
      resolveCalls++
      throw new Error('must not be called')
    },
  }
  const { agent, selected } = createAgent()

  const pending = selectRoute({
    agent,
    llm,
    selection: { provider: 'p', model: 'm' },
    signal: controller.signal,
  })
  await catalogStarted.promise
  controller.abort(reason)

  await assert.rejects(pending, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(resolveCalls, 0)
  assert.equal(selected.length, 0)
  catalog.resolve(true)
  await Promise.resolve()
})

test('forwards cancellation to resolveCallConfig and never selects', async () => {
  const controller = new AbortController()
  const reason = new Error('caller cancelled resolve')
  const resolveStarted = deferred()
  const pendingConfig = deferred()
  let passedSignal
  const { agent, selected } = createAgent()
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config, signal) {
      passedSignal = signal
      resolveStarted.resolve()
      return pendingConfig.promise
    },
  }

  const pending = selectRoute({
    agent,
    llm,
    selection: { provider: 'p', model: 'm', reasoningEffort: 'max' },
    signal: controller.signal,
  })
  await resolveStarted.promise
  assert.equal(passedSignal.aborted, false)
  controller.abort(reason)
  assert.equal(passedSignal.aborted, true)

  await assert.rejects(pending, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(selected.length, 0)
  pendingConfig.resolve({ provider: 'p', model: 'm', reasoningEffort: 'max' })
  await Promise.resolve()
})

test('rejects an already-aborted signal before validation starts', async () => {
  const controller = new AbortController()
  const reason = new Error('already cancelled')
  controller.abort(reason)
  let catalogCalls = 0
  let resolveCalls = 0
  const llm = {
    isModelInCatalog() {
      catalogCalls++
      return true
    },
    resolveCallConfig() {
      resolveCalls++
      return {}
    },
  }
  const { agent, selected } = createAgent()

  await assert.rejects(
    selectRoute({
      agent,
      llm,
      selection: { provider: 'p', model: 'm' },
      signal: controller.signal,
    }),
    (error) => {
      assert.equal(error, reason)
      return true
    },
  )
  assert.equal(catalogCalls, 0)
  assert.equal(resolveCalls, 0)
  assert.equal(selected.length, 0)
})

test('an older validation cannot overwrite a newer selection', async () => {
  const lowStarted = deferred()
  const lowConfig = deferred()
  const highStarted = deferred()
  const highConfig = deferred()
  let lowSignal
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config, signal) {
      if (config.reasoningEffort === 'low') {
        lowSignal = signal
        lowStarted.resolve()
        return lowConfig.promise
      }
      highStarted.resolve()
      return highConfig.promise
    },
  }
  const { agent, selected } = createAgent()

  const lowPromise = selectRoute({
    agent,
    llm,
    selection: { provider: 'p', model: 'm', reasoningEffort: 'low' },
  })
  lowPromise.catch(() => {})
  await lowStarted.promise
  const highPromise = selectRoute({
    agent,
    llm,
    selection: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  })
  await highStarted.promise
  assert.equal(lowSignal.aborted, true)

  highConfig.resolve({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(await highPromise, { provider: 'p', model: 'm', reasoningEffort: 'high' })

  lowConfig.resolve({ provider: 'p', model: 'm', reasoningEffort: 'low' })
  await assert.rejects(lowPromise, (error) => {
    assert.equal(error.code, 'SELECTION_SUPERSEDED')
    return true
  })
  assert.deepEqual(selected, [{ provider: 'p', model: 'm', reasoningEffort: 'high' }])
})

test('a failed newer validation still supersedes an older one', async () => {
  const lowStarted = deferred()
  const lowConfig = deferred()
  const highStarted = deferred()
  const highConfig = deferred()
  const unsupported = Object.assign(new Error('unsupported max'), {
    code: 'UNSUPPORTED_REASONING_EFFORT',
  })
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config) {
      if (config.reasoningEffort === 'low') {
        lowStarted.resolve()
        return lowConfig.promise
      }
      highStarted.resolve()
      return highConfig.promise
    },
  }
  const { agent, selected } = createAgent()

  const lowPromise = selectRoute({
    agent,
    llm,
    selection: { provider: 'p', model: 'm', reasoningEffort: 'low' },
  })
  lowPromise.catch(() => {})
  await lowStarted.promise
  const highPromise = selectRoute({
    agent,
    llm,
    selection: { provider: 'p', model: 'm', reasoningEffort: 'max' },
  })
  await highStarted.promise

  highConfig.reject(unsupported)
  await assert.rejects(highPromise, (error) => {
    assert.equal(error, unsupported)
    return true
  })
  lowConfig.resolve({ provider: 'p', model: 'm', reasoningEffort: 'low' })
  await assert.rejects(lowPromise, (error) => {
    assert.equal(error.code, 'SELECTION_SUPERSEDED')
    return true
  })
  assert.equal(selected.length, 0)
})

test('rejects SELECTION_STALE instead of overwriting an effort-only external selection', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  const candidate = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const external = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const live = createLiveAgent({ sessionId: 'session-stale', current: initial })
  const started = deferred()
  const pendingConfig = deferred()
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config) {
      started.resolve()
      return pendingConfig.promise
    },
  }

  const pending = selectRoute({ agent: live.agent, llm, selection: candidate })
  pending.catch(() => {})
  await started.promise
  live.agent.model.select(external)
  pendingConfig.resolve({ ...candidate })

  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'SELECTION_STALE')
    return true
  })
  assert.deepEqual(live.selected, [external])
  assert.deepEqual(live.agent.model.current(), external)
})

test('a model/selection notification aborts validation across ABA changes and leaves the external state', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const candidate = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const external = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  const live = createLiveAgent({
    sessionId: 'session-aba',
    current: initial,
    notifyOnSelect: true,
  })
  const started = deferred()
  const pendingConfig = deferred()
  let validationSignal
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config, signal) {
      validationSignal = signal
      started.resolve()
      return pendingConfig.promise
    },
  }

  const pending = selectRoute({ agent: live.agent, llm, selection: candidate })
  pending.catch(() => {})
  await started.promise
  live.agent.model.select(external)
  assert.equal(validationSignal.aborted, true)
  live.agent.model.select(initial)
  pendingConfig.resolve({ ...candidate })

  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'SELECTION_STALE')
    return true
  })
  assert.deepEqual(live.selected, [external, initial])
  assert.deepEqual(live.agent.model.current(), initial)
  assert.equal(validationSignal.aborted, true)
})

test('a notification caused by the route own committing selection does not cancel it', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const candidate = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const next = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  const live = createLiveAgent({
    sessionId: 'session-self',
    current: initial,
    notifyOnSelect: true,
  })
  const llm = {
    async isModelInCatalog() {
      return true
    },
    async resolveCallConfig(config) {
      return { ...config }
    },
  }

  assert.deepEqual(await selectRoute({ agent: live.agent, llm, selection: candidate }), candidate)
  assert.deepEqual(live.selected, [candidate])
  assert.deepEqual(live.agent.model.current(), candidate)

  // Settled tasks leave no notification state behind.
  notifyModelSelection('missing-session')
  notifyModelSelection(undefined)
  notifyModelSelection('session-self')
  assert.deepEqual(await selectRoute({ agent: live.agent, llm, selection: next }), next)
  assert.deepEqual(live.selected, [candidate, next])
  assert.deepEqual(live.agent.model.current(), next)
})

test('a notification for one session does not cancel another session in-flight validation', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const candidateA = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const candidateB = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  const startedHigh = deferred()
  const startedMax = deferred()
  const configHigh = deferred()
  const configMax = deferred()
  const liveA = createLiveAgent({ sessionId: 'session-a', current: initial })
  const liveB = createLiveAgent({ sessionId: 'session-b', current: initial })
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config) {
      if (config.reasoningEffort === 'high') {
        startedHigh.resolve()
        return configHigh.promise
      }
      startedMax.resolve()
      return configMax.promise
    },
  }

  const pendingA = selectRoute({ agent: liveA.agent, llm, selection: candidateA })
  const pendingB = selectRoute({ agent: liveB.agent, llm, selection: candidateB })
  pendingA.catch(() => {})
  pendingB.catch(() => {})
  await Promise.all([startedHigh.promise, startedMax.promise])

  notifyModelSelection('session-a')
  await assert.rejects(pendingA, (error) => {
    assert.equal(error.code, 'SELECTION_STALE')
    return true
  })
  configMax.resolve({ ...candidateB })
  assert.deepEqual(await pendingB, candidateB)
  configHigh.resolve({ ...candidateA })
  assert.deepEqual(liveB.selected, [candidateB])
  assert.equal(liveA.selected.length, 0)
})

test('shares an in-flight catalog check across agents, validates capability per agent, and never reuses a completed check', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const candidate = { provider: 'p', model: 'm', reasoningEffort: 'high' }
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
  const liveA = createLiveAgent({ current: initial })
  const liveB = createLiveAgent({ current: initial })

  const pendingA = selectRoute({ agent: liveA.agent, llm, selection: candidate })
  const pendingB = selectRoute({ agent: liveB.agent, llm, selection: candidate })
  await until(() => gates.length === 1, 'concurrent agents should share one in-flight catalog check')
  assert.equal(catalogCalls.length, 1)
  gates[0].resolve(true)
  assert.deepEqual(await pendingA, candidate)
  assert.deepEqual(await pendingB, candidate)
  assert.equal(catalogCalls.length, 1)
  assert.equal(resolveCalls.length, 2)
  assert.deepEqual(liveA.selected, [candidate])
  assert.deepEqual(liveB.selected, [candidate])

  const liveC = createLiveAgent({ current: initial })
  const pendingC = selectRoute({ agent: liveC.agent, llm, selection: candidate })
  await until(() => gates.length === 2, 'a later call must issue a fresh catalog check')
  gates[1].resolve(true)
  assert.deepEqual(await pendingC, candidate)
  assert.equal(catalogCalls.length, 2)
  assert.equal(resolveCalls.length, 3)
})

test('cancelling the only catalog waiter drops the pending check for the next call', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const candidate = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const gates = []
  const resolveCalls = []
  const llm = {
    isModelInCatalog() {
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    },
    async resolveCallConfig(config) {
      resolveCalls.push({ ...config })
      return { ...config }
    },
  }
  const liveA = createLiveAgent({ current: initial })
  const controller = new AbortController()
  const reason = new Error('caller cancelled the only catalog waiter')
  const pendingA = selectRoute({
    agent: liveA.agent,
    llm,
    selection: candidate,
    signal: controller.signal,
  })
  pendingA.catch(() => {})
  await until(() => gates.length === 1, 'the first catalog check should start')
  controller.abort(reason)
  await assert.rejects(pendingA, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(resolveCalls.length, 0)

  const liveB = createLiveAgent({ current: initial })
  const pendingB = selectRoute({ agent: liveB.agent, llm, selection: candidate })
  await until(() => gates.length === 2, 'the next call must not join the abandoned pending check')
  gates[1].resolve(true)
  assert.deepEqual(await pendingB, candidate)
  assert.equal(resolveCalls.length, 1)
  assert.deepEqual(liveB.selected, [candidate])

  // The abandoned query settling later must not affect the completed new call.
  gates[0].resolve(true)
  await Promise.resolve()
  assert.deepEqual(liveA.selected, [])
  assert.deepEqual(liveB.selected, [candidate])
  assert.equal(resolveCalls.length, 1)
})

test('cancelling one of two catalog waiters leaves the shared check for the other', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const candidate = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const gates = []
  const catalogCalls = []
  const resolveCalls = []
  const llm = {
    isModelInCatalog() {
      catalogCalls.push(1)
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    },
    async resolveCallConfig(config) {
      resolveCalls.push({ ...config })
      return { ...config }
    },
  }
  const liveA = createLiveAgent({ current: initial })
  const liveB = createLiveAgent({ current: initial })
  const controller = new AbortController()
  const reason = new Error('one waiter cancelled')
  const pendingA = selectRoute({
    agent: liveA.agent,
    llm,
    selection: candidate,
    signal: controller.signal,
  })
  const pendingB = selectRoute({ agent: liveB.agent, llm, selection: candidate })
  pendingA.catch(() => {})
  await until(() => gates.length === 1, 'both agents should share the first catalog check')
  controller.abort(reason)
  await assert.rejects(pendingA, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(gates.length, 1)
  assert.equal(resolveCalls.length, 0)
  gates[0].resolve(true)
  assert.deepEqual(await pendingB, candidate)
  assert.equal(catalogCalls.length, 1)
  assert.equal(gates.length, 1)
  assert.equal(resolveCalls.length, 1)
  assert.deepEqual(liveB.selected, [candidate])
  assert.deepEqual(liveA.selected, [])
})

test('a rejected shared catalog check is dropped and a later call retries', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const candidate = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const failure = Object.assign(new Error('catalog unavailable'), { code: 'CATALOG_DOWN' })
  let catalogCalls = 0
  const resolveCalls = []
  const llm = {
    isModelInCatalog() {
      catalogCalls += 1
      return catalogCalls === 1 ? Promise.reject(failure) : Promise.resolve(true)
    },
    async resolveCallConfig(config) {
      resolveCalls.push({ ...config })
      return { ...config }
    },
  }
  const liveA = createLiveAgent({ current: initial })
  const liveB = createLiveAgent({ current: initial })
  const pendingA = selectRoute({ agent: liveA.agent, llm, selection: candidate })
  const pendingB = selectRoute({ agent: liveB.agent, llm, selection: candidate })
  pendingA.catch(() => {})
  pendingB.catch(() => {})
  await assert.rejects(pendingA, (error) => {
    assert.equal(error, failure)
    return true
  })
  await assert.rejects(pendingB, (error) => {
    assert.equal(error, failure)
    return true
  })
  assert.equal(catalogCalls, 1)
  assert.equal(resolveCalls.length, 0)

  const liveC = createLiveAgent({ current: initial })
  assert.deepEqual(await selectRoute({ agent: liveC.agent, llm, selection: candidate }), candidate)
  assert.equal(catalogCalls, 2)
  assert.equal(resolveCalls.length, 1)
  assert.deepEqual(liveC.selected, [candidate])
})

test('affects only the next request preparation, never a prepared request or request hooks', async () => {
  const initial = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const next = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const applied = []
  let selection = { ...initial }
  const prepareNext = () => ({ ...selection })
  const preparedBeforeCall = Object.freeze(prepareNext())
  const touched = []
  const agent = new Proxy({
    session: { id: 'session-prepared' },
    model: {
      current: () => ({ ...selection }),
      select(route) {
        applied.push(route)
        selection = { ...route }
      },
    },
  }, {
    get(target, property, receiver) {
      if (property === 'on' || property === 'request' || property === 'ctx') {
        touched.push(property)
        throw new Error(`selectRoute must not touch agent.${String(property)}`)
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const llm = {
    async isModelInCatalog() {
      return true
    },
    async resolveCallConfig(config) {
      return { ...config }
    },
  }

  await selectRoute({ agent, llm, selection: next })
  const preparedAfterCall = prepareNext()

  assert.deepEqual(preparedBeforeCall, initial)
  assert.equal(preparedBeforeCall.reasoningEffort, 'low')
  assert.deepEqual(preparedAfterCall, next)
  assert.deepEqual(applied, [next])
  assert.deepEqual(touched, [])
})
