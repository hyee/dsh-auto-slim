// Unit tests for lib/main-effort.js.
//
// These tests use independent fake host/agent/llm/config-store surfaces. They
// do not touch a real DSH runtime or the network. resolveEffort is injected so
// these tests stay stable while lib/effort.js grows stage-2 dynamic judgment.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mountMainEffort } from '../lib/main-effort.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(predicate, message = 'condition was not reached', turns = 400) {
  for (let turn = 0; turn < turns; turn++) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(predicate(), true, message)
}

async function waitFor(predicate, message = 'condition was not reached', timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message)
    await sleep(5)
  }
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

function createHost() {
  const listeners = new Map()
  const ctx = {
    llm: undefined,
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => {
        const current = listeners.get(name)
        if (current === undefined) return
        current.delete(listener)
        if (current.size === 0) listeners.delete(name)
      }
    },
  }
  return {
    ctx,
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
    names() {
      return [...listeners.keys()].sort()
    },
  }
}

function createStore(initial = {}, { revisions = true } = {}) {
  let config = { ...initial }
  let revision = 0
  const store = {
    current() {
      return config
    },
    set(patch) {
      config = { ...config, ...patch }
      revision += 1
    },
    get() {
      return config
    },
  }
  if (revisions) store.revision = () => revision
  return store
}

function createLlm(handlers = {}) {
  const calls = []
  return {
    calls,
    async isModelInCatalog(provider, model) {
      calls.push({ op: 'catalog', provider, model })
      if (handlers.catalog === undefined) return true
      return await handlers.catalog(provider, model)
    },
    async resolveCallConfig(config, signal) {
      calls.push({ op: 'resolve-config', config, signal })
      if (handlers.resolveConfig === undefined) return { ...config }
      return await handlers.resolveConfig(config, signal)
    },
  }
}

let messageSequence = 0

function userMessage(text = 'do the task', { content, source, ...rest } = {}) {
  return {
    id: `msg-${++messageSequence}`,
    role: 'user',
    content: content ?? [{ type: 'text', text }],
    source: source ?? { kind: 'user' },
    ...rest,
  }
}

function createAgent(host, options = {}) {
  const {
    sessionId = 'session-main',
    origin,
    depth,
    status = 'idle',
    current = { provider: 'provider-a', model: 'model-a' },
    lifetime = new AbortController(),
    withSession = true,
    withModel = true,
    markRunning = false,
    returnValue,
    onDeliver,
  } = options

  let selection = current === undefined ? undefined : { ...current }
  let currentStatus = status
  const delivered = []
  const selections = []
  const order = []

  const whenIdle = async function whenIdle() {}
  const agent = {
    id: sessionId,
    lifetimeSignal: lifetime.signal,
    get status() {
      return currentStatus
    },
    setStatus(next) {
      currentStatus = next
      host.emit('agent/status', { agent, status: next })
    },
    whenIdle,
  }

  const record = (kind, message) => {
    delivered.push({ kind, message })
    order.push(kind)
    if (typeof onDeliver === 'function') onDeliver(kind, message)
    if (markRunning) agent.setStatus('running')
    return returnValue
  }
  agent.followup = function followup(message) {
    return record('followup', message)
  }
  agent.steer = function steer(message) {
    return record('steer', message)
  }

  if (withSession) {
    const header = { id: sessionId }
    if (origin !== undefined) header.origin = origin
    if (depth !== undefined) header.delegationDepth = depth
    agent.session = { id: sessionId, header }
  }

  if (withModel) {
    agent.model = {
      current() {
        return selection === undefined ? undefined : { ...selection }
      },
      select(next) {
        const recorded = { ...next }
        selections.push(recorded)
        order.push('select')
        selection = recorded
        host.emit('session/event', agent.session, { type: 'model/selection', data: recorded })
      },
    }
  }

  return { agent, delivered, selections, order, lifetime, whenIdle, get selection() { return selection === undefined ? undefined : { ...selection } } }
}

function createResolver(handler) {
  const calls = []
  const resolve = (options) => {
    calls.push(options)
    return handler(options)
  }
  resolve.calls = calls
  return resolve
}

function selectionFromRoute(options, reasoningEffort) {
  return {
    selection: {
      provider: options.route.provider,
      model: options.route.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
  }
}

function mount(host, store, options = {}) {
  return mountMainEffort(host.ctx, store, options)
}

test('default/mainEffort follow is a fully synchronous pass-through', () => {
  const host = createHost()
  const llm = createLlm()
  host.ctx.llm = llm
  const store = createStore({})
  const fixture = createAgent(host, { returnValue: 'host-result' })
  const resolver = createResolver(() => {
    throw new Error('resolveEffort must not run in follow mode')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const first = userMessage('first task')
  assert.equal(fixture.agent.followup(first), 'host-result')
  assert.equal(fixture.delivered.length, 1)
  assert.equal(fixture.delivered[0].message, first)

  const second = userMessage('steer task')
  assert.equal(fixture.agent.steer(second), 'host-result')
  assert.equal(fixture.delivered.length, 2)
  assert.equal(resolver.calls.length, 0)
  assert.equal(fixture.selections.length, 0)
  dispose()
})

test('an explicit follow or enabled=false leaves every call untouched', () => {
  for (const config of [
    { mainEffort: 'follow' },
    { mainEffort: 'max', enabled: false },
    { mainEffort: 'dynamic', enabled: false },
  ]) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore(config)
    const fixture = createAgent(host, { returnValue: 'sync' })
    const resolver = createResolver(() => {
      throw new Error('resolveEffort must not run while disabled/follow')
    })
    const dispose = mount(host, store, { resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    assert.equal(fixture.agent.followup(userMessage('task')), 'sync')
    assert.equal(resolver.calls.length, 0)
    assert.equal(fixture.selections.length, 0)
    assert.equal(fixture.delivered.length, 1)
    dispose()
  }
})

test('only genuine user text tasks are judged', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const skipped = [
    userMessage('tool output', { source: { kind: 'tool', callId: 'call-1' } }),
    userMessage('continue the goal', { source: { kind: 'goal' } }),
    userMessage('model changed', { source: { kind: 'model-selection', form: 'notice' } }),
    userMessage('a notice', { source: { kind: 'user', form: 'notice' } }),
    userMessage('a snapshot', { source: { kind: 'user', form: 'snapshot' } }),
    userMessage('a retry', { source: { kind: 'retry' } }),
    userMessage('assistant text', { role: 'assistant' }),
    userMessage('', { content: [{ type: 'image', source: 'attachment' }] }),
    userMessage('   ', { content: [{ type: 'text', text: '   ' }] }),
  ]
  for (const message of skipped) {
    const before = fixture.delivered.length
    assert.equal(fixture.agent.followup(message), undefined)
    assert.equal(fixture.delivered.length, before + 1, 'non-task messages pass through synchronously')
    assert.equal(fixture.delivered.at(-1).message, message)
  }
  assert.equal(resolver.calls.length, 0)
  assert.equal(fixture.selections.length, 0)

  const task = userMessage('', {
    content: [
      { type: 'text', text: 'first line' },
      { type: 'image', source: 'attachment' },
      { type: 'text', text: 'second line' },
    ],
  })
  fixture.agent.followup(task)
  await until(() => fixture.delivered.length === skipped.length + 1, 'user task was not delivered')
  assert.equal(resolver.calls.length, 1)
  assert.equal(resolver.calls[0].task, 'first line\nsecond line')
  assert.equal(fixture.selections.length, 1)
  dispose()
})

test('child, side, rewind and delegated sessions are never wrapped', () => {
  const cases = [
    { origin: 'subagent' },
    { origin: 'side' },
    { origin: 'rewind' },
    { depth: 1 },
    { origin: 'subagent', depth: 3 },
  ]
  for (const options of cases) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort: 'max' })
    const fixture = createAgent(host, options)
    const followup = fixture.agent.followup
    const steer = fixture.agent.steer
    const resolver = createResolver(optionsIn => selectionFromRoute(optionsIn, 'max'))
    const dispose = mount(host, store, { resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    assert.equal(fixture.agent.followup, followup, 'followup must stay untouched for non-main sessions')
    assert.equal(fixture.agent.steer, steer, 'steer must stay untouched for non-main sessions')
    fixture.agent.followup(userMessage('child task'))
    fixture.agent.steer(userMessage('child steer'))
    assert.equal(fixture.delivered.length, 2)
    assert.equal(resolver.calls.length, 0)
    assert.equal(fixture.selections.length, 0)
    dispose()
  }
})

test('a main session is wrapped and no agent/request listener is installed', () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'follow' })
  const fixture = createAgent(host, { depth: 0 })
  const originalFollowup = fixture.agent.followup
  const originalSteer = fixture.agent.steer
  const originalSelect = fixture.agent.model.select
  const originalWhenIdle = fixture.agent.whenIdle
  const dispose = mount(host, store, { resolveEffort: createResolver(() => ({ selection: {} })) })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  assert.notEqual(fixture.agent.followup, originalFollowup)
  assert.notEqual(fixture.agent.steer, originalSteer)
  assert.equal(fixture.agent.model.select, originalSelect, 'the plugin must not wrap model.select')
  assert.equal(fixture.agent.whenIdle, originalWhenIdle, 'whenIdle semantics must not be wrapped')
  assert.equal(host.count('agent/request'), 0)
  assert.deepEqual(host.names(), ['agent/created', 'agent/disposed', 'agent/status', 'session/event'])
  dispose()
})

test('active mode resolves, selects, then calls the original in order with complete arguments', async () => {
  const host = createHost()
  const order = []
  const llm = createLlm({
    catalog: async () => {
      order.push('catalog')
      return true
    },
    resolveConfig: async config => {
      order.push('resolve-config')
      return { ...config }
    },
  })
  host.ctx.llm = llm
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, {
    markRunning: false,
    onDeliver: kind => order.push(kind),
  })
  const originalSelect = fixture.agent.model.select
  fixture.agent.model.select = function select(next) {
    order.push('select')
    return originalSelect.call(fixture.agent.model, next)
  }
  const onJudge = () => {}
  const resolver = createResolver(options => {
    order.push('resolve-effort')
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver, onJudge })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('plain task text', {
    content: [{ type: 'text', text: 'plain task text' }, { type: 'image', source: 'attachment' }],
  })
  const returned = fixture.agent.followup(message)
  assert.equal(returned, undefined)
  assert.equal(fixture.delivered.length, 0, 'the host method must not be called synchronously')
  assert.equal(resolver.calls.length, 0, 'no judgement may run inside the caller stack')

  await until(() => fixture.delivered.length === 1, 'active message was not delivered')
  assert.deepEqual(order, ['resolve-effort', 'catalog', 'resolve-config', 'select', 'followup'])
  assert.deepEqual(fixture.delivered[0].message, message)

  const options = resolver.calls[0]
  assert.equal(options.llm, llm)
  assert.deepEqual(options.route, { provider: 'provider-a', model: 'model-a', effort: 'max' })
  assert.equal(options.parent, fixture.agent)
  assert.equal(options.task, 'plain task text')
  assert.equal(options.config, store.get())
  assert.ok(options.signal instanceof AbortSignal)
  assert.ok(typeof options.taskId === 'string' && options.taskId.length > 0)
  assert.equal(options.onJudge, onJudge)
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  }])
  dispose()
})

test('model default clears the effort and dynamic uses the configured effort', async () => {
  for (const [mode, chosen, expected] of [
    ['default', undefined, { provider: 'provider-a', model: 'model-a' }],
    ['dynamic', 'high', { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }],
    ['auto', 'auto', { provider: 'provider-a', model: 'model-a', reasoningEffort: 'auto' }],
  ]) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort: mode, auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const resolver = createResolver(options => selectionFromRoute(options, chosen))
    const dispose = mount(host, store, { resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    fixture.agent.followup(userMessage('task'))
    await until(() => fixture.delivered.length === 1, `${mode} message was not delivered`)
    assert.equal(resolver.calls[0].route.effort, mode)
    assert.deepEqual(fixture.selections, [expected])
    dispose()
  }
})

test('judgement may choose effort only and never replace the task route', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'high', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(() => ({
    selection: { provider: 'other-provider', model: 'other-model', reasoningEffort: 'high' },
  }))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('task'))
  await until(() => fixture.delivered.length === 1, 'message was lost when the route replacement was refused')
  assert.equal(fixture.selections.length, 0)
  dispose()
})

test('a failed judgement or rejected selection still delivers the message once', async () => {
  for (const variant of ['throw', 'reject', 'catalog-false', 'selection-invalid']) {
    const host = createHost()
    const llm = createLlm({
      catalog: async () => variant !== 'catalog-false',
    })
    host.ctx.llm = llm
    const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const resolver = createResolver(options => {
      if (variant === 'throw') throw new Error('unsupported effort')
      if (variant === 'reject') return Promise.reject(new Error('judge failed'))
      if (variant === 'selection-invalid') return { selection: { provider: 'provider-a' } }
      return selectionFromRoute(options, 'max')
    })
    const dispose = mount(host, store, { resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    fixture.agent.followup(userMessage('task'))
    await until(() => fixture.delivered.length === 1, `${variant} message was lost`)
    assert.equal(fixture.selections.length, 0)
    await sleep(10)
    assert.equal(fixture.delivered.length, 1, 'a failed message must not be sent twice')
    dispose()
  }
})

test('queued judgements are serialized, ordered and delivered exactly once', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const first = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'one') return first.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const m1 = userMessage('one')
  const m2 = userMessage('two')
  fixture.agent.followup(m1)
  fixture.agent.followup(m2)
  await until(() => resolver.calls.length === 1, 'the first judgement did not start')
  assert.equal(resolver.calls[0].task, 'one')
  assert.equal(fixture.delivered.length, 0)

  first.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await until(() => fixture.delivered.length === 2, 'queued messages were not delivered')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [m1, m2])
  assert.deepEqual(resolver.calls.map(entry => entry.task), ['one', 'two'])
  assert.notEqual(resolver.calls[0].taskId, resolver.calls[1].taskId)
  await sleep(10)
  assert.equal(fixture.delivered.length, 2)
  assert.equal(fixture.selections.length, 2)
  dispose()
})

test('non-task and later messages never overtake a pending judged message', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { returnValue: 'host-result' })
  const first = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'one') return first.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const one = userMessage('one')
  fixture.agent.followup(one)
  await until(() => resolver.calls.length === 1, 'first judgement did not start')
  const notice = userMessage('notice', { source: { kind: 'user', form: 'notice' } })
  const two = userMessage('two')
  assert.equal(fixture.agent.followup(notice), undefined, 'a message behind pending work must queue')
  assert.equal(fixture.agent.followup(two), undefined)
  assert.equal(fixture.delivered.length, 0, 'nothing may overtake the pending judged message')

  first.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await until(() => fixture.delivered.length === 3, 'ordered messages were not delivered')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [one, notice, two])
  assert.deepEqual(resolver.calls.map(entry => entry.task), ['one', 'two'])
  assert.equal(fixture.selections.length, 2)

  const syncNotice = fixture.agent.followup(userMessage('later notice', { source: { kind: 'user', form: 'notice' } }))
  assert.equal(syncNotice, 'host-result', 'with no pending work a non-task message stays synchronous')
  dispose()
})

test('a message arriving while judging stays behind it even after auto is turned off', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { returnValue: 'host-result' })
  const first = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'one') return first.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const one = userMessage('one')
  fixture.agent.followup(one)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  store.set({ mainEffort: 'follow' })
  const two = userMessage('two')
  assert.equal(fixture.agent.followup(two), undefined, 'a message behind pending work must queue')
  assert.equal(fixture.delivered.length, 0)

  first.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await until(() => fixture.delivered.length === 2, 'started and following messages were not delivered')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [one, two])
  assert.equal(resolver.calls.length, 1, 'the following message must use the new follow configuration')

  const three = userMessage('three')
  assert.equal(fixture.agent.followup(three), 'host-result', 'with no pending work follow is synchronous')
  dispose()
})

test('busy follow-up waits for idle while busy steer passes straight through', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { status: 'running' })
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const steer = userMessage('steer now')
  assert.equal(fixture.agent.steer(steer), undefined)
  assert.deepEqual(fixture.delivered.map(entry => entry.kind), ['steer'], 'busy steer must be synchronous')
  assert.equal(resolver.calls.length, 0)

  const followup = userMessage('after the turn')
  fixture.agent.followup(followup)
  assert.equal(fixture.delivered.length, 1, 'a busy follow-up must not overtake the running turn')
  assert.equal(resolver.calls.length, 0)

  fixture.agent.setStatus('idle')
  await until(() => fixture.delivered.length === 2, 'held follow-up was not delivered after idle')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [steer, followup])
  assert.deepEqual(resolver.calls.map(entry => entry.task), ['after the turn'])
  assert.equal(fixture.selections.length, 1)
  dispose()
})

test('a cancelled turn drops held follow-ups and never resurrects them', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { status: 'running' })
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('queued before stop'))
  assert.equal(fixture.delivered.length, 0)
  host.emit('session/event', fixture.agent.session, {
    type: 'turn/end',
    data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
  })
  fixture.agent.setStatus('idle')
  await sleep(20)
  assert.equal(fixture.delivered.length, 0, 'a discarded held message must not come back')
  assert.equal(resolver.calls.length, 0)
  assert.equal(fixture.selections.length, 0)
  dispose()
})

test('a cancelled turn keeps held follow-ups when the host kept its inbox', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { status: 'running' })
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
  // Simulate keepInbox: the host inbox still holds pending input after the stop.
  fixture.agent.inbox = { nextTurn: [userMessage('kept in host')], nextStep: [] }

  fixture.agent.followup(userMessage('held follow-up'))
  host.emit('session/event', fixture.agent.session, {
    type: 'turn/end',
    data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
  })
  fixture.agent.setStatus('idle')
  await until(() => fixture.delivered.length === 1, 'held follow-up was dropped although the host kept its inbox')
  assert.equal(resolver.calls.length, 1)
  dispose()
})

test('judgement delay is bounded and times out to an unchanged message', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'high', auto: { timeoutMs: 25 } })
  const fixture = createAgent(host)
  const resolver = createResolver(() => new Promise(() => {}))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('slow judgement')
  fixture.agent.followup(message)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  const signal = resolver.calls[0].signal
  assert.equal(signal.aborted, false)
  await waitFor(() => fixture.delivered.length === 1, 'timed-out message was not delivered', 1000)
  assert.equal(signal.aborted, true)
  assert.equal(signal.reason?.kind, 'timeout')
  assert.equal(fixture.delivered[0].message, message)
  assert.equal(fixture.selections.length, 0)
  dispose()
})

test('dynamic Auto is not cut off before its own timeout fallback can settle', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 100 } })
  const fixture = createAgent(host)
  // The effort module may resolve a configured fallback slightly after its
  // internal timeout; this controller's safety bound must not pre-empt it.
  const resolver = createResolver(options => new Promise((resolve) => {
    setTimeout(() => resolve(selectionFromRoute(options, 'high')), 125)
  }))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('slow judgement'))
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  await waitFor(() => fixture.delivered.length === 1, 'the effort fallback was not delivered')
  assert.equal(resolver.calls[0].signal.aborted, false)
  assert.equal(fixture.delivered.length, 1, 'the effort fallback was delivered')
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  }])
  dispose()
})

test('manual model selection aborts the judge and stops auto until reconfigured', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const first = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'first') return first.promise
    return selectionFromRoute(options, store.get().mainEffort)
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const m1 = userMessage('first')
  fixture.agent.followup(m1)
  await until(() => resolver.calls.length === 1, 'first judgement did not start')
  const signal = resolver.calls[0].signal
  assert.equal(signal.aborted, false)

  const manual = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }
  fixture.agent.model.select(manual)
  assert.equal(signal.aborted, true, 'manual selection must cancel the running judgement immediately')
  assert.equal(signal.reason?.kind, 'manual')

  await until(() => fixture.delivered.length === 1, 'the message was lost after manual takeover')
  assert.equal(fixture.delivered[0].message, m1)
  assert.deepEqual(fixture.selections, [manual], 'the plugin must not overwrite the manual selection')
  assert.deepEqual(fixture.agent.model.current(), manual)

  const before = resolver.calls.length
  const m2 = userMessage('second while stopped')
  assert.equal(fixture.agent.followup(m2), undefined)
  assert.equal(fixture.delivered.length, 2, 'stopped auto passes messages through synchronously')
  assert.equal(resolver.calls.length, before, 'auto must stay stopped for later messages')
  assert.deepEqual(fixture.selections, [manual])

  store.set({ mainEffort: 'high' })
  const m3 = userMessage('after reconfiguration')
  fixture.agent.followup(m3)
  await until(() => fixture.delivered.length === 3, 'auto did not resume after reconfiguration')
  assert.equal(resolver.calls.length, before + 1)
  assert.equal(resolver.calls.at(-1).route.effort, 'high')
  assert.deepEqual(fixture.selections.at(-1), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  })
  dispose()
})

test('a message sent right after manual takeover stays behind the aborting message', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const first = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'one') return first.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const one = userMessage('one')
  fixture.agent.followup(one)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })
  const two = userMessage('two')
  fixture.agent.followup(two)
  assert.equal(fixture.delivered.length, 0, 'the later message must not overtake the aborting one')

  await until(() => fixture.delivered.length === 2, 'messages were not delivered in order')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [one, two])
  assert.equal(resolver.calls.length, 1, 'both messages must not start another judgement')
  assert.equal(fixture.selections.length, 1, 'only the manual selection may be recorded')
  dispose()
})

test('the plugin own selection is not mistaken for manual takeover', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('first'))
  await until(() => fixture.delivered.length === 1, 'first message was not delivered')
  fixture.agent.followup(userMessage('second'))
  await until(() => fixture.delivered.length === 2, 'auto stopped after the plugin own selection')
  assert.equal(resolver.calls.length, 2)
  assert.equal(fixture.selections.length, 2)
  dispose()
})

test('a matching manual selection during validation is recognized after the stale rejection', async () => {
  const host = createHost()
  const gate = deferred()
  const llm = createLlm({ catalog: () => gate.promise })
  host.ctx.llm = llm
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('first'))
  await until(() => llm.calls.some(entry => entry.op === 'catalog'), 'selection validation did not start')
  const signal = resolver.calls[0].signal
  const manual = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'max' }
  fixture.agent.model.select(manual)
  assert.equal(signal.aborted, false, 'a matching event may be this plugin own commit')

  gate.resolve(true)
  await until(() => fixture.delivered.length === 1, 'message was lost after a stale selection')
  assert.deepEqual(fixture.selections, [manual])
  assert.equal(fixture.agent.model.current().reasoningEffort, 'max')

  const before = resolver.calls.length
  fixture.agent.followup(userMessage('second'))
  assert.equal(fixture.delivered.length, 2, 'the manual selection must stop auto')
  assert.equal(resolver.calls.length, before)
  dispose()
})

test('a config change during judgement keeps the started request and applies next time', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const first = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'first') return first.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const m1 = userMessage('first')
  fixture.agent.followup(m1)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  const signal = resolver.calls[0].signal

  store.set({ mainEffort: 'follow' })
  assert.equal(signal.aborted, false, 'a configuration save must not abort the started judgement')
  first.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await until(() => fixture.delivered.length === 1, 'started request was not delivered')
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  }])

  const m2 = userMessage('second')
  fixture.agent.followup(m2)
  assert.equal(fixture.delivered.length, 2, 'the new follow configuration must apply to the next message')
  assert.equal(resolver.calls.length, 1)
  dispose()
})

test('a save before manual takeover does not count as a post-takeover reconfiguration', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const first = deferred()
  const resolver = createResolver(options => selectionFromRoute(options, store.get().mainEffort))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('first'))
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  store.set({ mainEffort: 'high' })
  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })
  await until(() => fixture.delivered.length === 1, 'message was lost after manual takeover')

  const before = resolver.calls.length
  fixture.agent.followup(userMessage('second'))
  assert.equal(fixture.delivered.length, 2)
  assert.equal(resolver.calls.length, before, 'a save before takeover must not re-enable auto')

  store.set({ mainEffort: 'low' })
  fixture.agent.followup(userMessage('third'))
  await until(() => fixture.delivered.length === 3, 'auto did not resume after a later save')
  assert.equal(resolver.calls.length, before + 1)
  assert.equal(resolver.calls.at(-1).route.effort, 'low')
  dispose()
})

test('mount disposal aborts pending work, restores methods and removes listeners', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const originalFollowup = fixture.agent.followup
  const originalSteer = fixture.agent.steer
  const pending = deferred()
  const resolver = createResolver(() => pending.promise)
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('pending'))
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  const signal = resolver.calls[0].signal

  dispose()
  dispose()
  assert.equal(signal.aborted, true)
  assert.equal(fixture.agent.followup, originalFollowup)
  assert.equal(fixture.agent.steer, originalSteer)
  assert.deepEqual(host.names(), [])
  assert.equal(fixture.delivered.length, 0)

  pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await sleep(20)
  assert.equal(fixture.delivered.length, 0, 'a late judgement must not deliver after disposal')
  assert.equal(fixture.selections.length, 0)

  fixture.agent.followup(userMessage('after disposal'))
  assert.equal(fixture.delivered.length, 1, 'the restored host method must still work')
  assert.equal(resolver.calls.length, 1)
})

test('agent disposal or an aborted lifetime drops held work and never delivers late', async () => {
  for (const variant of ['agent-disposed', 'lifetime-aborted']) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const pending = deferred()
    const resolver = createResolver(() => pending.promise)
    const dispose = mount(host, store, { resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    fixture.agent.followup(userMessage('pending'))
    await until(() => resolver.calls.length === 1, `${variant}: judgement did not start`)
    if (variant === 'agent-disposed') host.emit('agent/disposed', { agent: fixture.agent })
    else fixture.lifetime.abort()
    pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
    await sleep(20)
    assert.equal(fixture.delivered.length, 0, `${variant}: late judgement resurrected a message`)
    assert.equal(fixture.selections.length, 0)
    dispose()
  }
})

test('a throwing host method is called once, not twice', () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'follow' })
  const fixture = createAgent(host)
  let calls = 0
  const boom = new Error('queue write failed')
  fixture.agent.followup = function followup() {
    calls += 1
    throw boom
  }
  const dispose = mount(host, store, { resolveEffort: createResolver(() => ({ selection: {} })) })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
  assert.throws(() => fixture.agent.followup(userMessage('task')), error => error === boom)
  assert.equal(calls, 1)
  dispose()
})

test('mount validates its inputs', () => {
  const host = createHost()
  const store = createStore({})
  assert.throws(() => mountMainEffort(null, store), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, null), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, { onJudge: 'x' }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, { resolveEffort: 'x' }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, null), TypeError)
})
