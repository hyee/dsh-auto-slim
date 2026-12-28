import assert from 'node:assert/strict'
import test from 'node:test'
import { mountMainEffort } from '../lib/main-effort.js'
import { createAutoDecisionTracker } from '../lib/auto-decision-tracker.js'
import { createSessionSettings } from '../lib/session-settings.js'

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
    preStep(payload, next) {
      const [listener] = listeners.get('agent/pre-step')
      return listener(payload, next)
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
  let reads = 0
  const store = {
    current() {
      reads += 1
      return config
    },
    set(patch) {
      config = { ...config, ...patch }
      revision += 1
    },
    get() {
      return config
    },
    currentReads() {
      return reads
    },
    resetCurrentReads() {
      reads = 0
    },
  }
  if (revisions) store.revision = () => revision
  return store
}

function createSessionStore(initial = {}, { manualFollow = true } = {}) {
  let config = { ...initial }
  const overrides = new Map()
  const subscribers = new Set()
  const manual = []
  const manualSessions = new Set()
  let offCalls = 0
  const store = {
    current() {
      return config
    },
    effectiveConfig(sessionId) {
      const override = overrides.get(sessionId)
      const effective = override === undefined ? { ...config } : { ...config, ...override }
      if (manualFollow && manualSessions.has(sessionId)) effective.mainEffort = 'follow'
      return effective
    },
    subscribeSession(fn) {
      if (typeof fn !== 'function') throw new TypeError('subscribeSession requires a function')
      subscribers.add(fn)
      return () => {
        if (subscribers.delete(fn)) offCalls += 1
      }
    },
    setManual(sessionId) {
      manual.push(sessionId)
      manualSessions.add(sessionId)
    },
    write(sessionId, patch) {
      const next = { ...(overrides.get(sessionId) ?? {}), ...patch }
      if (patch.enabled === true && patch.mainEffort === undefined) next.mainEffort = 'dynamic'
      overrides.set(sessionId, next)
      if (patch.mainEffort !== undefined || patch.enabled === true) manualSessions.delete(sessionId)
      const effective = store.effectiveConfig(sessionId)
      for (const fn of [...subscribers]) {
        fn(sessionId, { enabled: effective.enabled, mainEffort: effective.mainEffort }, { ...patch })
      }
    },
    setGlobal(patch) {
      config = { ...config, ...patch }
    },
    manualCalls() {
      return manual.slice()
    },
    subscriberCount() {
      return subscribers.size
    },
    offCalls() {
      return offCalls
    },
  }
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
    noCurrent = false,
    lifetime = new AbortController(),
    withSession = true,
    withModel = true,
    markRunning = false,
    returnValue,
    onDeliver,
  } = options

  let selection = noCurrent || current === undefined ? undefined : { ...current }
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
  assert.deepEqual(host.names(), [
    'agent/created',
    'agent/disposed',
    'agent/pre-step',
    'agent/status',
    'agent/turn-stopping',
    'loader/volatile-update',
    'session/event',
  ])
  dispose()
})

async function startStepTurn(t, { trigger = 'step', llm = createLlm(), ...options } = {}) {
  const host = createHost()
  host.ctx.llm = llm
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { mode: 'model', trigger } })
  const fixture = createAgent(host, { markRunning: true })
  const { agent } = fixture
  const controller = new AbortController()
  const dispose = mount(host, store, options)
  t.after(dispose)
  host.emit('agent/created', { agent })
  const message = userMessage('Fix a typo')
  agent.followup(message)
  await until(() => fixture.delivered.length === 1)
  const event = (type, step, data = {}) => host.emit('session/event', agent.session, { type, data: { turn: 7, step, ...data } })
  async function step(number, messages = [], kind = 'enter') {
    const decision = Object.freeze(kind === 'reject' ? { kind } : { kind, messages, startsRequestSeries: true })
    let calls = 0
    const result = await host.preStep({ agent, turn: 7, step: number, messages, signal: controller.signal,
      modelSelection: Object.freeze(agent.model.current()) }, async () => { calls++; return decision })
    assert.equal(calls, 1)
    assert.equal(result, decision)
  }
  await step(1, [message, userMessage('PRIVATE-SYSTEM', { source: { kind: 'system' } })])
  return { ...fixture, host, store, controller, dispose, step, event }
}

test('step budgets follow accepted steps, not retries, empty wakes or the main task id', async t => {
  const llm = createLlm()
  llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } })
  const prompts = [], keys = [], mainTasks = new WeakMap()
  llm.prepareCall = async config => ({ config, async *stream(request) {
    prompts.push(JSON.stringify([request.messages, request.system]))
    yield { type: 'text-delta', index: 0, text: prompts.length === 2 ? 'high' : 'low' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } })
  const ledger = { judgeOnce(key, run) { keys.push(key); return run() } }
  const { step, event, agent, selections, store } = await startStepTurn(t, { llm, ledger, mainTasks })
  await step(1, [userMessage('duplicate')])
  await step(2)
  await step(2, [userMessage('disallowed')], 'reject')
  assert.equal(keys.length, 2)
  assert.equal(agent.model.current().reasoningEffort, 'high')
  event('tool/call', 1, { name: 'read', arguments: 'PRIVATE-ARGS' })
  event('tool/result', 1, { message: { isError: true, content: 'PRIVATE-RESULT' }, error: { reason: 'PRIVATE-ERROR' } })
  event('tool/result', 1, { message: { isError: false } })
  await step(2)
  await step(2, [userMessage('duplicate')])
  event('tool/result', 2, { message: { isError: false } })
  await step(3)
  assert.equal(keys.length, 4)
  assert.equal(new Set(keys.map(key => key.taskId)).size, 4)
  assert.equal(keys[0].taskId, mainTasks.get(agent))
  assert.ok(keys.every(key => key.sessionId === agent.id))
  assert.doesNotMatch(prompts.join(''), /PRIVATE|duplicate|disallowed/)
  assert.match(prompts[1], /Fix a typo/)
  assert.doesNotMatch(prompts[0], /Current step:/)
  assert.match(prompts[1], /Current step: 1; phase: working.*next step \(2\)/)
  assert.match(prompts[2], /Current step: 2; phase: tool-failure/)
  assert.match(prompts[3], /Current step: 3; phase: working/)
  assert.deepEqual(selections.map(s => s.reasoningEffort), ['low', 'high', 'low'])
  assert.deepEqual(store.manualCalls(), [])
})

test('adaptive follows phase changes and user steering, not repeated tools or step numbers', async t => {
  const resolveEffort = createResolver(o => selectionFromRoute(o, 'low'))
  const { step, event } = await startStepTurn(t, { trigger: 'adaptive', resolveEffort })
  for (const [i, name] of ['read', 'edit', 'write', 'pwsh', 'pwsh'].entries()) {
    event('tool/call', i + 1, { name })
    event('tool/result', i + 1, { message: { isError: false } })
    await step(i + 2)
  }
  await step(7, [userMessage('Investigate the crash')])
  await step(8, [userMessage('Investigate the crash')])
  assert.deepEqual(resolveEffort.calls.map(o => o.autoContext?.step), [undefined, 3, 5, 7])
  assert.deepEqual(resolveEffort.calls.slice(1).map(o => o.autoContext.phase), ['editing', 'executing', 'executing'])
  assert.equal(resolveEffort.calls.at(-1).task, 'Investigate the crash')
})

for (const action of ['manual', 'session', 'preset', 'disable', 'abort', 'unmount']) {
  test(`late step judgement cannot override ${action}`, async t => {
    const pending = deferred()
    const resolveEffort = createResolver(o => o.autoContext?.step === 3 ? pending.promise : selectionFromRoute(o, o.autoContext ? 'high' : 'low'))
    const { agent, step, event, store, host, selections, controller, dispose } = await startStepTurn(t, { resolveEffort })
    event('tool/result', 1, { message: { isError: true } })
    await step(2)
    assert.equal(agent.model.current().reasoningEffort, 'high')
    event('tool/result', 2, { message: { isError: false } })
    const running = step(3)
    await until(() => resolveEffort.calls.length === 4)
    const last = resolveEffort.calls.at(-1)
    if (action === 'manual') agent.model.select({ provider: 'p2', model: 'm2', reasoningEffort: 'max' })
    if (action === 'session') store.write(agent.id, { mainEffort: 'max' })
    if (action === 'preset' || action === 'disable') {
      store.setGlobal(action === 'preset' ? { auto: { mode: 'local', trigger: 'adaptive' } } : { enabled: false })
      host.emit('loader/volatile-update')
    }
    if (action === 'abort') {
      controller.abort()
      event('turn/end', 3, { reason: { kind: 'aborted' } })
      assert.equal(agent.model.current().reasoningEffort, 'high', 'no synchronous append from session/event')
    }
    if (action === 'unmount') dispose()
    assert.equal(last.signal.aborted, true)
    pending.resolve(selectionFromRoute(last, 'max'))
    await running
    host.emit('agent/turn-stopping', { agent, turn: 7 })
    const manual = action === 'manual'
    assert.deepEqual(selections.map(s => s.reasoningEffort), ['low', 'high', manual ? 'max' : 'low'])
    assert.equal(agent.model.current().model, manual ? 'm2' : 'model-a')
    assert.deepEqual(store.manualCalls(), manual ? [agent.id] : [])
  })
}

test('step effort validation cannot overwrite a manual choice matching its pending target', async t => {
  const gate = deferred()
  const llm = createLlm({ resolveConfig: config => config.reasoningEffort === 'high' ? gate.promise : config })
  const resolveEffort = createResolver(o => selectionFromRoute(o, o.autoContext?.step === 2 ? 'high' : 'low'))
  const { step, event, agent, store, selections } = await startStepTurn(t, { llm, resolveEffort })
  event('tool/result', 1, { message: { isError: true } })
  const running = step(2)
  await until(() => llm.calls.some(c => c.config?.reasoningEffort === 'high'))
  agent.model.select({ ...agent.model.current(), reasoningEffort: 'high' })
  gate.resolve(agent.model.current())
  await running
  event('turn/end', 2, { reason: { kind: 'completed' } })
  await Promise.resolve()
  assert.deepEqual(store.manualCalls(), [agent.id])
  assert.deepEqual(selections.map(s => s.reasoningEffort), ['low', 'high'])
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
  assert.equal(resolver.calls[0].taskId, resolver.calls[1].taskId,
    'a supplement accepted while the first message is held shares its main task id')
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

test('a repeated current selection during validation does not take over Auto', async t => {
  const host = createHost()
  const gate = deferred()
  host.ctx.emit = host.emit
  host.ctx.llm = createLlm({ catalog: () => gate.promise })
  const { apply } = await import('../index.js')
  t.after(apply(host.ctx))
  const store = createSessionSettings(createStore({ enabled: true, mainEffort: 'dynamic' }))
  const fixture = createAgent(host, { current: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  t.after(mount(host, store, { resolveEffort: resolver }))
  const { agent } = fixture
  host.emit('agent/created', { agent })

  agent.followup(userMessage('first'))
  await until(() => host.ctx.llm.calls.some(call => call.op === 'catalog'))
  agent.model.select(agent.model.current())
  gate.resolve(true)
  await until(() => fixture.delivered.length === 1)
  assert.equal(store.getSession(agent.id).mainEffort, 'dynamic')
  agent.followup(userMessage('second'))
  await until(() => fixture.delivered.length === 2)
  assert.equal(resolver.calls.length, 2)
  agent.model.select({ ...agent.model.current(), reasoningEffort: 'low' })
  assert.equal(store.getSession(agent.id).mainEffort, 'follow')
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

test('a session-menu effort change during judging supersedes the stale result and delivers once', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const a = createAgent(host, { sessionId: 'session-a' })
  const b = createAgent(host, { sessionId: 'session-b' })
  const stale = deferred()
  const peer = deferred()
  const resolver = createResolver((options) => {
    if (options.task === 'A1' && options.route.effort === 'dynamic') return stale.promise
    if (options.task === 'B1') return peer.promise
    return selectionFromRoute(options, options.route.effort === 'dynamic' ? 'high' : options.route.effort)
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: a.agent, source: 'startup' })
  host.emit('agent/created', { agent: b.agent, source: 'startup' })

  const aMessage = userMessage('A1')
  const bMessage = userMessage('B1')
  a.agent.followup(aMessage)
  b.agent.followup(bMessage)
  await until(() => resolver.calls.length === 2, 'both judgements did not start')
  const aCall = resolver.calls.find(call => call.task === 'A1')
  const bCall = resolver.calls.find(call => call.task === 'B1')
  assert.equal(aCall.route.effort, 'dynamic')
  assert.equal(bCall.route.effort, 'dynamic')

  store.write('session-a', { mainEffort: 'max' })
  assert.equal(aCall.signal.aborted, true, 'the stale judgement must be cancelled')
  assert.equal(aCall.signal.reason?.kind, 'superseded')
  assert.equal(bCall.signal.aborted, false, 'session B must keep judging')
  stale.resolve(selectionFromRoute(aCall, 'low'))

  await until(() => resolver.calls.some(call => call.task === 'A1' && call.route.effort === 'max'),
    'the latest max selection was not evaluated')
  await until(() => a.delivered.length === 1, 'A message was not delivered')
  await sleep(20)
  assert.deepEqual(a.delivered.map(entry => entry.message), [aMessage])
  assert.deepEqual(a.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  }], 'the stale low result must not be committed after the menu change')
  assert.deepEqual(store.manualCalls(), [])

  peer.resolve(selectionFromRoute(bCall, 'high'))
  await until(() => b.delivered.length === 1, 'B was not delivered')
  assert.deepEqual(b.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  }])
  dispose()
})

test('an A→B→A session-menu reselection does not revive the original intent', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const original = deferred()
  const middle = deferred()
  let dynamicCalls = 0
  const resolver = createResolver((options) => {
    if (options.route.effort === 'dynamic') {
      dynamicCalls += 1
      return dynamicCalls === 1 ? original.promise : selectionFromRoute(options, 'high')
    }
    if (options.route.effort === 'max') return middle.promise
    return selectionFromRoute(options, options.route.effort)
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('aba')
  fixture.agent.followup(message)
  await until(() => resolver.calls.length === 1, 'the original Auto judgement did not start')
  const firstSignal = resolver.calls[0].signal

  store.write('session-a', { mainEffort: 'max' })
  assert.equal(firstSignal.aborted, true)
  await until(() => resolver.calls.length === 2, 'the max selection was not evaluated')
  const middleSignal = resolver.calls[1].signal
  assert.equal(resolver.calls[1].route.effort, 'max')

  store.write('session-a', { mainEffort: 'dynamic' })
  assert.equal(middleSignal.aborted, true, 'the middle selection must not outlive the reselection')
  await until(() => resolver.calls.length === 3, 'the reselected Auto intent was not evaluated')
  assert.equal(resolver.calls[2].route.effort, 'dynamic')
  original.resolve(selectionFromRoute(resolver.calls[0], 'low'))
  middle.resolve(selectionFromRoute(resolver.calls[1], 'max'))

  await until(() => fixture.delivered.length === 1, 'the message was not delivered')
  await sleep(20)
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [message])
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  }], 'only the latest Auto intent result may be committed')
  dispose()
})

test('a session-menu change while a judged selection waits for idle re-evaluates without a second delivery', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const pending = deferred()
  const resolver = createResolver((options) => {
    if (options.task === 'wait' && options.route.effort === 'dynamic') return pending.promise
    return selectionFromRoute(options, options.route.effort === 'dynamic' ? 'high' : options.route.effort)
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('wait')
  fixture.agent.followup(message)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  fixture.agent.setStatus('running')
  pending.resolve(selectionFromRoute(resolver.calls[0], 'low'))
  await sleep(10)

  store.write('session-a', { mainEffort: 'max' })
  fixture.agent.setStatus('idle')

  await until(() => fixture.delivered.length === 1, 'the message was not delivered')
  await sleep(20)
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [message])
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  }], 'a menu change before preparation must use the latest selection')
  dispose()
})

test('a session-menu change during catalog validation cancels the old Auto judgement', async () => {
  const host = createHost()
  const gate = deferred()
  let catalogCalls = 0
  const llm = createLlm({
    catalog: () => {
      catalogCalls += 1
      return catalogCalls === 1 ? gate.promise : true
    },
  })
  llm.resolveModelInfo = async () => ({
    reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
  })
  host.ctx.llm = llm
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000, mode: 'local' } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const dispose = mount(host, store)
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('fix a typo'))
  await until(() => catalogCalls === 1, 'catalog validation did not start')
  store.write('session-a', { mainEffort: 'max' })
  gate.resolve(true)

  await until(() => fixture.delivered.length === 1, 'the message was not delivered')
  await sleep(20)
  assert.equal(fixture.delivered.length, 1)
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  }], 'catalog validation for the old Auto intent must not commit its low result')
  dispose()
})

test('a running turn during selection validation defers commit and delivery until idle', async t => {
  const host = createHost()
  const gate = deferred()
  host.ctx.llm = createLlm({ resolveConfig: async config => { await gate.promise; return config } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  t.after(mount(host, createStore({ mainEffort: 'dynamic' }), { resolveEffort: resolver }))
  const { agent } = fixture
  host.emit('agent/created', { agent })

  agent.followup(userMessage('wait for the running turn'))
  await until(() => host.ctx.llm.calls.some(call => call.op === 'resolve-config'))
  agent.setStatus('running')
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(fixture.order, [])
  agent.setStatus('idle')
  await until(() => fixture.delivered.length === 1)
  assert.deepEqual(fixture.order, ['select', 'followup'])
  assert.equal(resolver.calls.length, 1)
})

test('a session-menu change during selection validation invalidates the old selection before commit', async () => {
  const host = createHost()
  let selectedConfigSignal
  let validationStarted = false
  const gate = deferred()
  const llm = createLlm({
    resolveConfig: async (config, signal) => {
      if (!validationStarted) {
        validationStarted = true
        selectedConfigSignal = signal
        await gate.promise
      }
      return { ...config }
    },
  })
  host.ctx.llm = llm
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const resolver = createResolver(options => selectionFromRoute(options, options.route.effort === 'dynamic' ? 'high' : options.route.effort))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('validating')
  fixture.agent.followup(message)
  await waitFor(() => validationStarted, 'selection validation did not start')
  store.write('session-a', { mainEffort: 'low' })
  assert.equal(selectedConfigSignal.aborted, true, 'the pre-commit validation must be cancelled')
  assert.equal(selectedConfigSignal.reason?.kind, 'superseded')
  gate.resolve()

  await until(() => fixture.delivered.length === 1, 'the message was not delivered')
  await sleep(20)
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [message])
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'low',
  }], 'only the latest menu intent may be selected after pre-commit validation')
  dispose()
})

test('a session-menu change during the synchronous model.select commit is not rewritten', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const originalSelect = fixture.agent.model.select
  fixture.agent.model.select = function selectAtBoundary(next) {
    const result = originalSelect.call(this, next)
    store.write('session-a', { mainEffort: 'low' })
    return result
  }
  const resolver = createResolver(options => selectionFromRoute(options, options.route.effort === 'dynamic' ? 'high' : options.route.effort))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('committed'))
  await until(() => fixture.delivered.length === 1, 'the committed message was not delivered')
  await sleep(20)
  assert.equal(fixture.delivered.length, 1)
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  }], 'a selection already passed to model.select must not be rewritten or re-judged')
  assert.deepEqual(store.manualCalls(), [], 'our own commit is not an external takeover')

  fixture.agent.followup(userMessage('next'))
  await until(() => fixture.delivered.length === 2, 'the next message was not delivered')
  assert.deepEqual(fixture.selections.at(-1), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'low',
  }, 'the next request uses the latest menu selection')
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

test('role, council and other unrelated configuration saves do not lift manual takeover', () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const manual = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }
  fixture.agent.model.select(manual)

  store.set({
    specialistsFirst: false,
    delegationStrategy: 'aggressive',
    activeScheme: 'custom',
    schemes: [{
      id: 'custom',
      name: 'prompt changed',
      specialists: {
        fixer: {
          enabled: true,
          model: 'inherit',
          effort: 'default',
          prompt: 'new role prompt',
          fallbacks: [],
          externalTools: 'all',
        },
      },
    }],
    council: {
      enabled: true,
      useMain: false,
      seats: { alpha: { enabled: true, model: 'inherit', effort: 'inherit', prompt: 'new seat prompt' } },
      synthesizer: { model: 'inherit', effort: 'inherit', prompt: 'new synthesizer prompt' },
    },
    externalToolPolicies: { someService: 'read-only' },
  })

  const before = resolver.calls.length
  const message = userMessage('still manual')
  assert.equal(fixture.agent.followup(message), undefined)
  assert.equal(fixture.delivered.length, 1, 'manual messages still pass through synchronously')
  assert.equal(resolver.calls.length, before, 'unrelated settings must not re-enable automatic selection')
  assert.deepEqual(fixture.selections, [manual])
  dispose()
})

test('auto parameter tuning does not lift manual takeover; a global enable change still does for legacy stores', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max' })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const manual = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }
  fixture.agent.model.select(manual)
  const before = resolver.calls.length
  for (const auto of [
    { mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local' },
    { mode: 'local', judgeModel: 'model', timeoutMs: 7000, failure: 'local' },
    { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' },
    { mode: 'model', judgeModel: { provider: 'p', model: 'judge' }, timeoutMs: 9000, failure: 'local' },
  ]) {
    store.set({ auto })
    fixture.agent.followup(userMessage('after auto tuning'))
  }
  assert.equal(fixture.delivered.length, 4)
  assert.equal(resolver.calls.length, before, 'auto tuning must not resume automatic selection')
  assert.deepEqual(fixture.selections, [manual])

  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })
  store.set({ enabled: false })
  fixture.agent.followup(userMessage('while disabled'))
  assert.equal(fixture.delivered.length, 5)
  assert.equal(resolver.calls.length, before, 'disabled configuration passes through')

  store.set({ enabled: true })
  fixture.agent.followup(userMessage('after enable'))
  await until(() => fixture.delivered.length === 6, 'the enabled change did not resume auto')
  assert.equal(resolver.calls.length, before + 1)
  dispose()
})

test('session manual takeover survives tuning and global defaults until this session reselects', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const resolver = createResolver(options => selectionFromRoute(options, options.route.effort === 'dynamic' ? 'high' : options.route.effort))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const manual = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }
  fixture.agent.model.select(manual)
  assert.deepEqual(store.manualCalls(), ['session-a'])

  store.setGlobal({ auto: { mode: 'model', judgeModel: 'model', timeoutMs: 7000, failure: 'default' } })
  store.setGlobal({ enabled: false, mainEffort: 'max' })
  store.setGlobal({ enabled: true, mainEffort: 'dynamic' })
  const before = resolver.calls.length
  fixture.agent.followup(userMessage('still manual'))
  assert.equal(fixture.delivered.length, 1)
  assert.equal(resolver.calls.length, before, 'global tuning must not restore automatic selection')
  assert.deepEqual(fixture.selections, [manual])
  assert.deepEqual(store.manualCalls(), ['session-a'])

  store.write('session-a', { mainEffort: 'max' })
  fixture.agent.followup(userMessage('explicit max'))
  await until(() => fixture.delivered.length === 2, 'explicit session max was not applied')
  assert.equal(resolver.calls.at(-1).route.effort, 'max')
  assert.deepEqual(fixture.selections.at(-1), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  })

  fixture.agent.model.select(manual)
  assert.equal(store.manualCalls().length, 2)
  store.write('session-a', { enabled: false })
  store.write('session-a', { enabled: true })
  fixture.agent.followup(userMessage('after session toggle'))
  await until(() => fixture.delivered.length === 3, 'this session toggle did not restore Auto')
  assert.equal(resolver.calls.at(-1).route.effort, 'dynamic')
  dispose()
})

test('an effort picked while globally disabled resumes only that manually stopped session', async (t) => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const base = createStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const a = createAgent(host, { sessionId: 'session-a' })
  const b = createAgent(host, { sessionId: 'session-b' })
  const resolver = createResolver(options => selectionFromRoute(options, options.route.effort))
  t.after(mount(host, settings, { resolveEffort: resolver }))

  const manual = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }
  for (const { agent } of [a, b]) {
    host.emit('agent/created', { agent, source: 'startup' })
    agent.model.select(manual)
    assert.deepEqual(settings.getSession(agent.id), { enabled: true, mainEffort: 'follow' })
  }

  base.set({ enabled: false })
  host.emit('loader/volatile-update', [['enabled']])
  const beforeChoice = userMessage('disabled before choice')
  a.agent.followup(beforeChoice)
  assert.deepEqual(settings.setSession(a.agent.id, { mainEffort: 'max' }), { enabled: false, mainEffort: 'max' })
  const afterChoice = userMessage('disabled after choice')
  a.agent.followup(afterChoice)
  assert.deepEqual(a.delivered.map(event => event.message), [beforeChoice, afterChoice])
  assert.equal(resolver.calls.length, 0)
  assert.deepEqual(a.selections, [manual])

  base.set({ enabled: true })
  host.emit('loader/volatile-update', [['enabled']])
  assert.deepEqual(settings.getSession(a.agent.id), { enabled: true, mainEffort: 'max' })
  assert.deepEqual(settings.getSession(b.agent.id), { enabled: true, mainEffort: 'follow' })
  const resumed = userMessage('use the chosen effort')
  const stillManual = userMessage('keep the other session manual')
  a.agent.followup(resumed)
  b.agent.followup(stillManual)
  await until(() => a.delivered.length === 3 && b.delivered.length === 1)
  assert.deepEqual(resolver.calls.map(call => [call.sessionId, call.route.effort]), [['session-a', 'max']])
  assert.deepEqual(a.selections, [manual, { ...manual, reasoningEffort: 'max' }])
  assert.deepEqual(a.delivered.map(event => event.message), [beforeChoice, afterChoice, resumed])
  assert.deepEqual(b.selections, [manual])
  assert.equal(b.delivered[0].message, stillManual)
})

test('loader/volatile-update without held work does not read configuration', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  store.resetCurrentReads()
  store.set({ enabled: false })
  host.emit('loader/volatile-update', [['enabled']])
  assert.equal(store.currentReads(), 0, 'an idle controller must not normalize on every update')
  assert.equal(fixture.delivered.length, 0)
  assert.equal(resolver.calls.length, 0)

  const disabledMessage = userMessage('while disabled')
  assert.equal(fixture.agent.followup(disabledMessage), undefined)
  assert.equal(fixture.delivered.length, 1)
  assert.equal(fixture.delivered[0].message, disabledMessage)
  assert.equal(resolver.calls.length, 0)

  store.set({ enabled: true })
  const readsBeforeEnable = store.currentReads()
  host.emit('loader/volatile-update', [['enabled']])
  assert.equal(store.currentReads(), readsBeforeEnable, 're-enable without held work is equally lazy')

  fixture.agent.followup(userMessage('after enable'))
  await until(() => fixture.delivered.length === 2, 'auto did not recover after re-enable')
  assert.equal(resolver.calls.length, 1)
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  }])
  dispose()
})

test('a volatile enabled=false notification drains held messages, aborts the judge and recovers after re-enable', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const originalFollowup = fixture.agent.followup
  const first = deferred()
  const second = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'one') return first.promise
    if (options.task === 'four') return second.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const one = userMessage('one')
  const two = userMessage('two')
  fixture.agent.followup(one)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  fixture.agent.followup(two)
  assert.equal(fixture.delivered.length, 0)
  const firstSignal = resolver.calls[0].signal

  store.set({ enabled: false })
  host.emit('loader/volatile-update', [['enabled']])
  assert.equal(firstSignal.aborted, true)
  assert.equal(firstSignal.reason?.kind, 'disabled')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [one, two])
  assert.equal(fixture.selections.length, 0)
  assert.notEqual(fixture.agent.followup, originalFollowup, 'the plugin switch must not unmount the mount')
  assert.equal(host.count('loader/volatile-update'), 1)
  assert.equal(host.count('agent/created'), 1)

  first.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await sleep(20)
  assert.equal(fixture.selections.length, 0, 'a late judgement must not commit after disable')
  assert.equal(fixture.delivered.length, 2, 'a disabled judgement must not send the message twice')

  store.set({ enabled: true })
  host.emit('loader/volatile-update', [['enabled']])
  fixture.agent.followup(userMessage('three'))
  await until(() => fixture.delivered.length === 3, 'auto did not recover after the first re-enable')
  assert.equal(resolver.calls.length, 2)
  assert.equal(resolver.calls.at(-1).task, 'three')
  assert.deepEqual(fixture.selections.at(-1), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  })

  const four = userMessage('four')
  fixture.agent.followup(four)
  await until(() => resolver.calls.length === 3, 'the second judgement did not start')
  const secondSignal = resolver.calls.at(-1).signal
  store.set({ enabled: false })
  host.emit('loader/volatile-update', [['enabled']])
  assert.equal(secondSignal.aborted, true)
  assert.equal(fixture.delivered.length, 4)
  assert.equal(fixture.delivered.at(-1).message, four)
  assert.equal(fixture.selections.length, 1)

  second.resolve(selectionFromRoute(resolver.calls.at(-1), 'max'))
  await sleep(20)
  assert.equal(fixture.selections.length, 1, 'the second disabled judgement must not commit')
  store.set({ enabled: true })
  host.emit('loader/volatile-update', [['enabled']])
  fixture.agent.followup(userMessage('five'))
  await until(() => fixture.delivered.length === 5, 'auto did not recover after the second re-enable')
  assert.equal(resolver.calls.length, 4)
  assert.equal(resolver.calls.at(-1).task, 'five')
  assert.equal(fixture.selections.length, 2)
  assert.deepEqual(fixture.delivered.map(entry => entry.message.text ?? entry.message.content[0].text), [
    'one', 'two', 'three', 'four', 'five',
  ])
  dispose()
})

test('an unrelated volatile update with held work leaves the judgement running', async () => {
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
  const signal = resolver.calls[0].signal
  store.set({
    specialistsFirst: false,
    schemes: [{
      id: 'custom',
      name: 'changed',
      specialists: { fixer: { prompt: 'changed role prompt' } },
    }],
    council: { enabled: true, useMain: false },
  })
  host.emit('loader/volatile-update', [
    ['specialistsFirst'],
    ['schemes', '0', 'specialists', 'fixer', 'prompt'],
    ['council', 'seats', 'alpha', 'prompt'],
  ])

  assert.equal(signal.aborted, false)
  assert.equal(fixture.delivered.length, 0)
  first.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await until(() => fixture.delivered.length === 1, 'the pending judgement did not finish')
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  }])
  dispose()
})

test('a volatile enabled=false during selection validation delivers the message without committing', async () => {
  const host = createHost()
  const gate = deferred()
  const llm = createLlm({ catalog: () => gate.promise })
  host.ctx.llm = llm
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('one')
  fixture.agent.followup(message)
  await until(() => llm.calls.some(entry => entry.op === 'catalog'), 'selection validation did not start')

  store.set({ enabled: false })
  host.emit('loader/volatile-update', [['enabled']])
  assert.equal(fixture.delivered.length, 1, 'the held message must be handed to the host')
  assert.equal(fixture.delivered[0].message, message)
  assert.equal(fixture.selections.length, 0)

  gate.resolve(true)
  await sleep(20)
  assert.equal(fixture.selections.length, 0, 'a validation cancelled by disable must not commit')
  assert.equal(fixture.delivered.length, 1, 'no duplicate delivery')
  dispose()
})

test('one session switch drains only that Agent while the other keeps judging, and re-enable recovers', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const a = createAgent(host, { sessionId: 'session-a' })
  const b = createAgent(host, { sessionId: 'session-b' })
  const pendingA = deferred()
  const pendingB = deferred()
  const resolver = createResolver((options) => {
    if (options.task === 'A1') return pendingA.promise
    if (options.task === 'B1') return pendingB.promise
    return selectionFromRoute(options, 'high')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: a.agent, source: 'startup' })
  host.emit('agent/created', { agent: b.agent, source: 'startup' })

  const aMessage = userMessage('A1')
  const bMessage = userMessage('B1')
  a.agent.followup(aMessage)
  b.agent.followup(bMessage)
  await until(() => resolver.calls.length === 2, 'both judgements did not start')
  const aCall = resolver.calls.find(call => call.task === 'A1')
  const bCall = resolver.calls.find(call => call.task === 'B1')
  assert.equal(aCall.route.effort, 'dynamic')
  assert.equal(bCall.route.effort, 'dynamic')

  store.write('session-a', { enabled: false, mainEffort: 'dynamic' })
  assert.equal(aCall.signal.aborted, true)
  assert.equal(aCall.signal.reason?.kind, 'disabled')
  assert.deepEqual(a.delivered.map(entry => entry.message), [aMessage])
  assert.equal(bCall.signal.aborted, false, 'B must keep its pending judgement')
  assert.equal(b.delivered.length, 0)
  assert.deepEqual(store.manualCalls(), [])

  pendingA.resolve(selectionFromRoute(aCall, 'high'))
  pendingB.resolve(selectionFromRoute(bCall, 'high'))
  await until(() => b.delivered.length === 1, 'B was not delivered after A was disabled')
  await sleep(20)
  assert.equal(a.selections.length, 0, 'A must not commit the old automatic selection')
  assert.equal(a.delivered.length, 1, 'A must not be sent twice')
  assert.deepEqual(b.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  }])

  store.write('session-a', { enabled: true, mainEffort: 'dynamic' })
  a.agent.followup(userMessage('A2'))
  await until(() => a.delivered.length === 2, 're-enabled A did not run Auto')
  assert.equal(resolver.calls.length, 3)
  assert.equal(resolver.calls.at(-1).task, 'A2')
  assert.equal(resolver.calls.at(-1).route.effort, 'dynamic')
  assert.equal(a.selections.length, 1)
  assert.equal(b.selections.length, 1)
  assert.equal(b.delivered.length, 1)

  dispose()
  assert.equal(store.subscriberCount(), 0)
  assert.equal(store.offCalls(), 1)
})

test('a per-session mainEffort choice changes only that Agent mode', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const a = createAgent(host, { sessionId: 'session-a' })
  const b = createAgent(host, { sessionId: 'session-b' })
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: a.agent, source: 'startup' })
  host.emit('agent/created', { agent: b.agent, source: 'startup' })

  store.write('session-a', { mainEffort: 'high' })
  a.agent.followup(userMessage('A'))
  b.agent.followup(userMessage('B'))
  await until(() => a.delivered.length === 1 && b.delivered.length === 1, 'both session messages were not delivered')
  const aCall = resolver.calls.find(call => call.task === 'A')
  const bCall = resolver.calls.find(call => call.task === 'B')
  assert.equal(aCall.route.effort, 'high')
  assert.equal(bCall.route.effort, 'dynamic', 'B must keep the global dynamic default')
  assert.deepEqual(store.manualCalls(), [])
  dispose()
})

test('an external host selection stops only that Agent and re-enabling clears its manual stop', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const a = createAgent(host, { sessionId: 'session-a' })
  const b = createAgent(host, { sessionId: 'session-b' })
  const pendingA = deferred()
  const pendingB = deferred()
  const resolver = createResolver((options) => {
    if (options.task === 'A1') return pendingA.promise
    if (options.task === 'B1') return pendingB.promise
    return selectionFromRoute(options, 'high')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: a.agent, source: 'startup' })
  host.emit('agent/created', { agent: b.agent, source: 'startup' })

  a.agent.followup(userMessage('A1'))
  b.agent.followup(userMessage('B1'))
  await until(() => resolver.calls.length === 2, 'judgements did not start')
  const aCall = resolver.calls.find(call => call.task === 'A1')
  const bCall = resolver.calls.find(call => call.task === 'B1')

  const manual = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }
  a.agent.model.select(manual)
  assert.equal(aCall.signal.aborted, true)
  assert.equal(aCall.signal.reason?.kind, 'manual')
  assert.equal(bCall.signal.aborted, false, 'B must not be affected by A manual takeover')
  assert.deepEqual(store.manualCalls(), ['session-a'])
  await until(() => a.delivered.length === 1, 'A message was lost after manual takeover')

  pendingA.resolve(selectionFromRoute(aCall, 'high'))
  await sleep(20)
  assert.deepEqual(a.selections, [manual], 'only the external manual selection may be recorded')
  assert.equal(a.delivered.length, 1)

  const callsBefore = resolver.calls.length
  a.agent.followup(userMessage('A2'))
  assert.equal(a.delivered.length, 2, 'manually stopped A must pass messages through')
  assert.equal(resolver.calls.length, callsBefore)
  assert.deepEqual(a.selections, [manual])

  pendingB.resolve(selectionFromRoute(bCall, 'high'))
  await until(() => b.delivered.length === 1, 'B was affected by A manual takeover')
  assert.deepEqual(b.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  }])

  store.write('session-a', { enabled: false })
  store.write('session-a', { enabled: true })
  a.agent.followup(userMessage('A3'))
  await until(() => a.delivered.length === 3, 're-enable did not resume A')
  assert.equal(resolver.calls.length, callsBefore + 1)
  assert.equal(resolver.calls.at(-1).task, 'A3')
  assert.equal(resolver.calls.at(-1).route.effort, 'dynamic')
  assert.deepEqual(a.selections.at(-1), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  })
  assert.deepEqual(store.manualCalls(), ['session-a'], 'menu writes are not external manual changes')
  dispose()
})

test('explicit Auto clears manual takeover even when the effective mode was already Auto', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore(
    { enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } },
    { manualFollow: false },
  )
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })
  assert.deepEqual(store.manualCalls(), ['session-a'])
  fixture.agent.followup(userMessage('stopped'))
  assert.equal(fixture.delivered.length, 1)
  assert.equal(resolver.calls.length, 0)

  store.write('session-a', { mainEffort: 'dynamic' })
  fixture.agent.followup(userMessage('resumed'))
  await until(() => fixture.delivered.length === 2, 'explicit Auto did not clear the manual stop')
  assert.equal(resolver.calls.length, 1)
  assert.equal(resolver.calls[0].route.effort, 'dynamic')
  dispose()
})

test('council temporary selections and restores are not external manual takeovers', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const first = deferred()
  const second = deferred()
  const resolver = createResolver((options) => {
    if (options.task === 'one') return first.promise
    if (options.task === 'two') return second.promise
    return selectionFromRoute(options, 'high')
  })
  let internal = false
  const seenAgents = []
  const dispose = mount(host, store, {
    resolveEffort: resolver,
    isInternalSelection(agent) {
      seenAgents.push(agent)
      return internal
    },
  })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('one'))
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  const firstSignal = resolver.calls[0].signal

  internal = true
  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })
  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a' })
  internal = false
  assert.equal(firstSignal.aborted, false, 'an internal council selection must not cancel the judge')
  assert.deepEqual(store.manualCalls(), [])
  assert.equal(fixture.delivered.length, 0)
  assert.deepEqual(fixture.agent.model.current(), { provider: 'provider-a', model: 'model-a' })

  first.resolve(selectionFromRoute(resolver.calls[0], 'high'))
  await until(() => fixture.delivered.length === 1, 'judgement did not finish after internal selections')
  assert.deepEqual(fixture.selections.at(-1), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  })
  assert.equal(seenAgents.length > 0, true)
  assert.equal(seenAgents.every(agent => agent === fixture.agent), true)

  fixture.agent.followup(userMessage('two'))
  await until(() => resolver.calls.length === 2, 'second judgement did not start')
  const secondSignal = resolver.calls[1].signal
  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'max' })
  assert.equal(secondSignal.aborted, true, 'a real external selection must still take over')
  assert.deepEqual(store.manualCalls(), ['session-a'])
  await until(() => fixture.delivered.length === 2, 'manual message was lost')
  dispose()
})

test('the initial host model allocation and a repeated route do not stop Auto', async () => {
  for (const variant of ['no-current', 'same-current', 'pre-attach']) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host, {
      sessionId: 'session-a',
      ...(variant === 'no-current' ? { noCurrent: true } : {}),
    })
    const resolver = createResolver(options => selectionFromRoute(options, 'high'))
    const dispose = mount(host, store, { resolveEffort: resolver })

    const initial = { provider: 'provider-a', model: 'model-a' }
    if (variant === 'pre-attach') fixture.agent.model.select(initial)
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
    if (variant !== 'pre-attach') fixture.agent.model.select(initial)
    assert.deepEqual(store.manualCalls(), [], `${variant}: initial assignment must not be manual`)

    fixture.agent.followup(userMessage('task'))
    await until(() => fixture.delivered.length === 1, `${variant}: Auto was stopped by initial assignment`)
    assert.equal(resolver.calls.length, 1, variant)
    assert.equal(resolver.calls[0].route.effort, 'dynamic', variant)
    dispose()
  }
})

test('a session-scoped store defaults an enabled config to dynamic and preserves explicit follow', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('default dynamic'))
  await until(() => fixture.delivered.length === 1, 'the default dynamic session was not judged')
  assert.equal(resolver.calls.length, 1)
  assert.equal(resolver.calls[0].route.effort, 'dynamic')
  assert.deepEqual(store.manualCalls(), [], 'the plugin own selection is not an external takeover')

  store.write('session-a', { enabled: true, mainEffort: 'follow' })
  const callsBefore = resolver.calls.length
  fixture.agent.followup(userMessage('explicit follow'))
  assert.equal(fixture.delivered.length, 2, 'explicit follow must pass through synchronously')
  assert.equal(resolver.calls.length, callsBefore)
  assert.equal(fixture.selections.length, 1)
  assert.deepEqual(store.manualCalls(), [])
  dispose()
})

test('the session-menu subscription is released on mount disposal', () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({ enabled: true, mainEffort: 'dynamic' })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const dispose = mount(host, store, { resolveEffort: createResolver(() => ({ selection: {} })) })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
  assert.equal(store.subscriberCount(), 1)

  dispose()
  dispose()
  assert.equal(store.subscriberCount(), 0)
  assert.equal(store.offCalls(), 1)
})

test('the mounted controller validates session efforts through the active Agent and llm', async () => {
  const host = createHost()
  const llm = createLlm({
    resolveConfig: async (config) => {
      const effort = config.reasoningEffort
      if (effort === 'medium') throw new Error('catalog unavailable')
      if (effort !== undefined && !['low', 'high', 'ultra-native'].includes(effort)) {
        const error = new Error(`unsupported ${effort}`)
        error.code = 'UNSUPPORTED_REASONING_EFFORT'
        throw error
      }
      return { ...config }
    },
  })
  host.ctx.llm = llm
  const base = createStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const settings = createSessionSettings(base)
  const dispose = mount(host, settings)
  const fixture = createAgent(host, { sessionId: 'session-a' })

  assert.equal(await settings.validateMainEffort('session-a', 'high'), 'pending')
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
  assert.equal(await settings.validateMainEffort('session-a', 'high'), 'supported')
  assert.equal(await settings.validateMainEffort('session-a', 'ultra-native'), 'supported',
    'adapter-supported levels are not limited to a hardcoded list')
  assert.equal(await settings.validateMainEffort('session-a', 'auto'), 'unsupported',
    'native auto is an adapter level, not a plugin policy')
  assert.equal(await settings.validateMainEffort('session-a', 'medium'), 'unavailable')
  assert.equal(await settings.validateMainEffort('session-a', 'dynamic'), 'supported')
  assert.equal(await settings.validateMainEffort('session-a', 'follow'), 'supported')
  dispose()
  assert.equal(await settings.validateMainEffort('session-a', 'high'), 'unavailable')
})

test('request-time effort revalidation marks failures visible and never selects a fallback', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const base = createStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const settings = createSessionSettings(base)
  const fixture = createAgent(host, { sessionId: 'session-a' })
  let unsupported = false
  const resolver = createResolver((options) => {
    if (options.route.effort === 'auto' && unsupported) {
      const error = new Error('auto is not supported by the new model')
      error.code = 'UNSUPPORTED_REASONING_EFFORT'
      throw error
    }
    return selectionFromRoute(options, options.route.effort === 'dynamic' ? 'high' : options.route.effort)
  })
  const dispose = mount(host, settings, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  settings.setSession('session-a', { mainEffort: 'auto' })
  settings.reportEffortStatus('session-a', 'auto', 'pending')
  assert.equal(settings.effortStatusOf('session-a'), 'pending')
  fixture.agent.followup(userMessage('first'))
  await until(() => fixture.delivered.length === 1, 'the first auto message was not delivered')
  await sleep(20)
  assert.equal(settings.effortStatusOf('session-a'), undefined, 'a successful application clears pending')
  assert.deepEqual(fixture.selections, [{
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'auto',
  }])

  unsupported = true
  fixture.agent.followup(userMessage('after model switch'))
  await until(() => fixture.delivered.length === 2, 'the failed message was not delivered')
  await sleep(20)
  assert.equal(fixture.delivered.length, 2)
  assert.equal(fixture.selections.length, 1, 'a failed revalidation must not select a fallback')
  assert.equal(settings.effortStatusOf('session-a'), 'failed')

  settings.setSession('session-a', { mainEffort: 'dynamic' })
  assert.equal(settings.effortStatusOf('session-a'), undefined, 'a new session selection clears the old failure')
  dispose()
})

test('a session settings store without current() is supported through effectiveConfig', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const backing = createSessionStore({ enabled: true, mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const store = {
    effectiveConfig: sessionId => backing.effectiveConfig(sessionId),
    subscribeSession: fn => backing.subscribeSession(fn),
    setManual: sessionId => backing.setManual(sessionId),
  }
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('task'))
  await until(() => fixture.delivered.length === 1, 'the session-only store did not judge its message')
  assert.equal(resolver.calls.length, 1)
  assert.equal(resolver.calls[0].route.effort, 'dynamic')
  dispose()
})

test('mount disposal hands held messages to the host, aborts pending selection, restores methods and removes listeners', async () => {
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
  assert.equal(fixture.delivered.length, 1, 'an accepted message must still reach the host on close')
  assert.equal(fixture.delivered[0].kind, 'followup')

  pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await sleep(20)
  assert.equal(fixture.delivered.length, 1, 'a late judgement must not deliver twice after disposal')
  assert.equal(fixture.selections.length, 0)

  fixture.agent.followup(userMessage('after disposal'))
  assert.equal(fixture.delivered.length, 2, 'the restored host method must still work')
  assert.equal(resolver.calls.length, 1)
})

test('plugin close delivers accepted messages in order without committing a pending automatic selection', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const pending = deferred()
  const resolver = createResolver(options => {
    if (options.task === 'one') return pending.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const one = userMessage('one')
  const two = userMessage('two')
  fixture.agent.followup(one)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  fixture.agent.followup(two)
  assert.equal(fixture.delivered.length, 0)

  dispose()
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [one, two], 'accepted messages must be handed to the host in order')
  assert.equal(fixture.selections.length, 0)
  assert.equal(resolver.calls[0].signal.aborted, true)

  pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await sleep(20)
  assert.equal(fixture.selections.length, 0, 'a late judgement must not commit after close')
  assert.equal(fixture.delivered.length, 2, 'closing must not deliver a message twice')
  assert.equal(resolver.calls.length, 1, 'a queued message must not be judged after close')
})

test('plugin close during selection validation delivers the message without committing the stale selection', async () => {
  const host = createHost()
  const gate = deferred()
  const llm = createLlm({ catalog: () => gate.promise })
  host.ctx.llm = llm
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('one')
  fixture.agent.followup(message)
  await until(() => llm.calls.some(entry => entry.op === 'catalog'), 'selection validation did not start')
  dispose()
  assert.equal(fixture.delivered.length, 1, 'the accepted message must still be delivered')
  assert.equal(fixture.delivered[0].message, message)
  assert.equal(fixture.selections.length, 0)

  gate.resolve(true)
  await sleep(20)
  assert.equal(fixture.selections.length, 0, 'a pending selection must not commit after close')
  assert.equal(fixture.delivered.length, 1, 'no duplicate delivery')
})

test('plugin close while a computed selection waits for idle never commits it', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const pending = deferred()
  const resolver = createResolver(() => pending.promise)
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const message = userMessage('one')
  fixture.agent.followup(message)
  await until(() => resolver.calls.length === 1, 'judgement did not start')
  fixture.agent.setStatus('running')
  pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fixture.selections.length, 0, 'selection must wait for the running turn')

  dispose()
  assert.equal(fixture.delivered.length, 1, 'the held message must still be delivered on close')
  assert.equal(fixture.delivered[0].message, message)
  assert.equal(fixture.selections.length, 0)
  fixture.agent.setStatus('idle')
  await sleep(20)
  assert.equal(fixture.selections.length, 0, 'a computed selection waiting for idle must not commit after close')
  assert.equal(fixture.delivered.length, 1)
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
  assert.throws(() => mountMainEffort(host.ctx, store, { isInternalSelection: 'x' }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, { resolveEffort: 'x' }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, { ledger: null }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, { ledger: 'x' }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, { recordEvent: 'x' }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, { mainTasks: {} }), TypeError)
  assert.throws(() => mountMainEffort(host.ctx, store, null), TypeError)
})

test('main task ids are reserved synchronously from session+rpcId and stay stable', async () => {
  async function reserve({ sessionId, rpcId, messageId }) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host, { sessionId })
    const mainTasks = new WeakMap()
    const pending = deferred()
    const resolver = createResolver(() => pending.promise)
    const dispose = mount(host, store, { resolveEffort: resolver, mainTasks })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    fixture.agent.followup(userMessage('task', {
      id: messageId,
      source: { kind: 'user', rpcId },
    }))
    const reserved = mainTasks.get(fixture.agent)
    assert.ok(typeof reserved === 'string' && reserved.length > 0,
      'the main task id must be reserved synchronously when the request is accepted')
    await until(() => resolver.calls.length === 1, 'judgement did not start')
    assert.equal(resolver.calls[0].taskId, reserved)
    pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
    await until(() => fixture.delivered.length === 1, 'message was not delivered')
    dispose()
    return reserved
  }

  const baseline = await reserve({ sessionId: 'session-a', rpcId: 'rpc-1', messageId: 'message-a' })
  const sameRpc = await reserve({ sessionId: 'session-a', rpcId: 'rpc-1', messageId: 'message-b' })
  const otherRpc = await reserve({ sessionId: 'session-a', rpcId: 'rpc-2', messageId: 'message-a' })
  const otherSession = await reserve({ sessionId: 'session-b', rpcId: 'rpc-1', messageId: 'message-a' })
  assert.equal(sameRpc, baseline, 'session+rpcId identifies the logical request, not the message object')
  assert.notEqual(otherRpc, baseline)
  assert.notEqual(otherSession, baseline)
})

test('main task ids fall back to message.id and then to a unique id', async () => {
  async function reserve({ sessionId, messageId, rpcId }) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host, { sessionId })
    const mainTasks = new WeakMap()
    const resolver = createResolver(options => selectionFromRoute(options, 'max'))
    const dispose = mount(host, store, { resolveEffort: resolver, mainTasks })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    const message = userMessage('task', { source: { kind: 'user', ...(rpcId === undefined ? {} : { rpcId }) } })
    message.id = messageId
    fixture.agent.followup(message)
    const reserved = mainTasks.get(fixture.agent)
    assert.ok(typeof reserved === 'string' && reserved.length > 0)
    await until(() => resolver.calls.length === 1, 'judgement did not start')
    assert.equal(resolver.calls[0].taskId, reserved)
    await until(() => fixture.delivered.length === 1, 'message was not delivered')
    dispose()
    return reserved
  }

  const stableA = await reserve({ sessionId: 'session-a', messageId: 'host-message-1' })
  const stableB = await reserve({ sessionId: 'session-a', messageId: 'host-message-1' })
  assert.equal(stableB, stableA, 'a host message id is a stable fallback identity')
  const uniqueA = await reserve({ sessionId: 'session-a' })
  const uniqueB = await reserve({ sessionId: 'session-a' })
  assert.notEqual(uniqueA, uniqueB, 'without a host identity the task id must stay unique')
})

test('one rpcId on distinct messages is delivered once while the first is held', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const mainTasks = new WeakMap()
  const pending = deferred()
  let calls = 0
  const resolver = createResolver((options) => {
    calls += 1
    return calls === 1 ? pending.promise : selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver, mainTasks })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const first = userMessage('first', { id: 'message-a', source: { kind: 'user', rpcId: 'same-rpc' } })
  fixture.agent.followup(first)
  await until(() => resolver.calls.length === 1, 'the first judgement did not start')
  const reserved = mainTasks.get(fixture.agent)

  const duplicate = userMessage('duplicate', { id: 'message-b', source: { kind: 'user', rpcId: 'same-rpc' } })
  assert.equal(fixture.agent.followup(duplicate), undefined)
  fixture.agent.setStatus('running')
  const steeringDuplicate = userMessage('duplicate steer', {
    id: 'message-c',
    source: { kind: 'user', rpcId: 'same-rpc' },
  })
  assert.equal(fixture.agent.steer(steeringDuplicate), undefined)
  assert.equal(fixture.delivered.length, 0, 'a duplicate must not bypass a held original')
  assert.equal(mainTasks.get(fixture.agent), reserved)

  fixture.agent.setStatus('idle')
  pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await until(() => fixture.delivered.length === 1, 'the accepted message was not delivered')
  await sleep(20)
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [first])
  assert.equal(resolver.calls.length, 1)
  assert.equal(fixture.selections.length, 1)
  dispose()
})

test('held supplements and empty retries share the current main task id; idle starts a new one', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const mainTasks = new WeakMap()
  const pending = deferred()
  const resolver = createResolver((options) => {
    if (options.task === 'first') return pending.promise
    return selectionFromRoute(options, 'max')
  })
  const dispose = mount(host, store, { resolveEffort: resolver, mainTasks })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const first = userMessage('first', { id: 'message-a', source: { kind: 'user', rpcId: 'task-1' } })
  fixture.agent.followup(first)
  await until(() => resolver.calls.length === 1, 'the first judgement did not start')
  const firstId = resolver.calls[0].taskId
  assert.equal(mainTasks.get(fixture.agent), firstId)

  const supplement = userMessage('supplement', {
    id: 'message-b',
    source: { kind: 'user', rpcId: 'task-1-supplement' },
  })
  fixture.agent.followup(supplement)
  assert.equal(mainTasks.get(fixture.agent), firstId, 'a held supplement shares the current task')

  const retry = userMessage('', { content: [], source: { kind: 'retry', rpcId: 'task-1-retry' } })
  fixture.agent.followup(retry)
  assert.equal(mainTasks.get(fixture.agent), firstId, 'an empty retry shares the current task')
  assert.equal(fixture.delivered.length, 0)

  pending.resolve(selectionFromRoute(resolver.calls[0], 'max'))
  await until(() => fixture.delivered.length === 3, 'held messages were not delivered in order')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [first, supplement, retry])
  assert.equal(resolver.calls.length, 2)
  assert.equal(resolver.calls[0].taskId, firstId)
  assert.equal(resolver.calls[1].taskId, firstId, 'the held supplement must reuse the task budget')

  const idleRetry = userMessage('', { content: [], source: { kind: 'retry', rpcId: 'task-1-idle-retry' } })
  fixture.agent.followup(idleRetry)
  assert.equal(fixture.delivered.length, 4)
  assert.equal(mainTasks.get(fixture.agent), firstId, 'an idle retry does not start a new task')
  assert.equal(resolver.calls.length, 2)

  const next = userMessage('next task', {
    id: 'message-c',
    source: { kind: 'user', rpcId: 'task-2' },
  })
  fixture.agent.followup(next)
  const nextId = mainTasks.get(fixture.agent)
  assert.notEqual(nextId, firstId, 'an idle top-level request starts a new task budget')
  await until(() => resolver.calls.length === 3, 'the next top-level task was not judged')
  assert.equal(resolver.calls[2].taskId, nextId)
  await until(() => fixture.delivered.length === 5, 'the next top-level task was not delivered')
  dispose()
})

test('running supplements and busy steers share the current main task id without delaying steer', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { status: 'running' })
  const mainTasks = new WeakMap()
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver, mainTasks })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const first = userMessage('first', { id: 'message-a', source: { kind: 'user', rpcId: 'run-1' } })
  fixture.agent.followup(first)
  const firstId = mainTasks.get(fixture.agent)
  assert.ok(typeof firstId === 'string' && firstId.length > 0)

  const steer = userMessage('steer now', { id: 'message-b', source: { kind: 'user', rpcId: 'run-steer' } })
  assert.equal(fixture.agent.steer(steer), undefined)
  assert.deepEqual(fixture.delivered.map(entry => entry.kind), ['steer'])
  assert.equal(mainTasks.get(fixture.agent), firstId, 'a busy steer shares the running task')
  assert.equal(resolver.calls.length, 0, 'a busy steer must pass through synchronously')

  const supplement = userMessage('more work', {
    id: 'message-c',
    source: { kind: 'user', rpcId: 'run-2' },
  })
  fixture.agent.followup(supplement)
  assert.equal(mainTasks.get(fixture.agent), firstId)
  assert.equal(fixture.delivered.length, 1, 'the busy follow-up must wait for idle')

  fixture.agent.setStatus('idle')
  await until(() => fixture.delivered.length === 3, 'held follow-ups were not delivered')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [steer, first, supplement])
  assert.equal(resolver.calls.length, 2)
  assert.deepEqual(resolver.calls.map(call => call.taskId), [firstId, firstId])

  const next = userMessage('next', { id: 'message-d', source: { kind: 'user', rpcId: 'run-3' } })
  fixture.agent.followup(next)
  assert.notEqual(mainTasks.get(fixture.agent), firstId)
  await until(() => resolver.calls.length === 3, 'the new top-level task was not judged')
  await until(() => fixture.delivered.length === 4, 'the new top-level task was not delivered')
  dispose()
})

test('main judgements receive the ledger, event sink, revision snapshot and reserved task id', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const ledger = { name: 'test-ledger' }
  const recordEvent = () => {}
  const mainTasks = new WeakMap()
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const dispose = mount(host, store, { resolveEffort: resolver, ledger, recordEvent, mainTasks })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('first', { source: { kind: 'user', rpcId: 'ledger-1' } }))
  await until(() => resolver.calls.length === 1, 'the first judgement did not start')
  const first = resolver.calls[0]
  assert.equal(first.ledger, ledger)
  assert.equal(first.recordEvent, recordEvent)
  assert.equal(first.revision, store.revision())
  assert.equal(first.taskId, mainTasks.get(fixture.agent))
  await until(() => fixture.delivered.length === 1, 'the first message was not delivered')

  store.set({ auto: { timeoutMs: 2000 } })
  const nextRevision = store.revision()
  assert.notEqual(nextRevision, first.revision)
  fixture.agent.followup(userMessage('second', { source: { kind: 'user', rpcId: 'ledger-2' } }))
  await until(() => resolver.calls.length === 2, 'the second judgement did not start')
  assert.equal(resolver.calls[1].ledger, ledger)
  assert.equal(resolver.calls[1].recordEvent, recordEvent)
  assert.equal(resolver.calls[1].revision, nextRevision)
  assert.notEqual(resolver.calls[1].taskId, first.taskId)
  await until(() => fixture.delivered.length === 2, 'the second message was not delivered')
  dispose()
})

test('main task ids are tracked even when automatic selection is off', () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'follow' })
  const fixture = createAgent(host)
  const mainTasks = new WeakMap()
  const resolver = createResolver(() => {
    throw new Error('resolveEffort must not run in follow mode')
  })
  const dispose = mount(host, store, { resolveEffort: resolver, mainTasks })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('task', { source: { kind: 'user', rpcId: 'follow-1' } }))
  const reserved = mainTasks.get(fixture.agent)
  assert.ok(typeof reserved === 'string' && reserved.length > 0)
  assert.equal(fixture.delivered.length, 1)
  assert.equal(resolver.calls.length, 0)
  dispose()
})

test('dynamic Auto passes the previous effort and sanitized task summary into the next judgement', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const task = 'Fix the login retry bug and add regression tests.'
  fixture.agent.followup(userMessage(task))
  await until(() => fixture.delivered.length === 1, 'the first dynamic turn was not delivered')
  assert.equal(resolver.calls[0].autoContext, undefined, 'the first turn has no previous context')

  fixture.agent.followup(userMessage('继续'))
  await until(() => fixture.delivered.length === 2, 'the continuation turn was not delivered')
  assert.deepEqual(resolver.calls[1].autoContext, {
    previousEffort: 'high',
    previousSummary: task,
  }, 'the continuation receives the committed effort and the previous task summary')

  fixture.agent.followup(userMessage('Also add the migration notes.'))
  await until(() => fixture.delivered.length === 3, 'the third turn was not delivered')
  assert.deepEqual(resolver.calls[2].autoContext, {
    previousEffort: 'high',
    previousSummary: task,
  }, 'a continuation must not overwrite the remembered task summary')
  dispose()
})

test('a dynamic model-default task clears the previous task effort for a continuation', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const taskA = 'Fix the login retry bug and add regression tests.'
  const taskB = 'Refactor the billing report exporter.'
  const resolver = createResolver((options) => {
    if (options.task === taskA) return selectionFromRoute(options, 'high')
    if (options.task === taskB) return selectionFromRoute(options)
    return selectionFromRoute(options, 'low')
  })
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage(taskA))
  await until(() => fixture.delivered.length === 1, 'task A was not delivered')
  assert.equal(fixture.selections[0].reasoningEffort, 'high')

  fixture.agent.followup(userMessage(taskB))
  await until(() => fixture.delivered.length === 2, 'task B was not delivered')
  assert.deepEqual(fixture.selections[1], {
    provider: 'provider-a',
    model: 'model-a',
  }, 'task B commits the model default without reasoningEffort')

  fixture.agent.followup(userMessage('继续'))
  await until(() => resolver.calls.length === 3, 'the continuation was not judged')
  assert.equal(resolver.calls[2].autoContext?.previousEffort, undefined,
    'a model-default task must not leave the earlier task effort in Auto context')
  assert.equal(resolver.calls[2].autoContext?.previousSummary, taskB,
    'the new task summary is kept even though the effort was cleared')
  await until(() => fixture.delivered.length === 3, 'the continuation was not delivered')
  dispose()
})

test('a standalone small question preserves the remembered Auto context', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000, mode: 'local' } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(
    options,
    options.task === '顺便问几点了' ? 'low' : 'high',
  ))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const task = 'Refactor the session store and keep the public API stable.'
  fixture.agent.followup(userMessage(task))
  await until(() => fixture.delivered.length === 1, 'the first turn was not delivered')

  fixture.agent.followup(userMessage('顺便问几点了'))
  await until(() => fixture.delivered.length === 2, 'the small question was not delivered')

  fixture.agent.followup(userMessage('继续'))
  await until(() => fixture.delivered.length === 3, 'the continuation was not delivered')
  assert.equal(resolver.calls[2].autoContext?.previousEffort, 'high', 'a small question must not replace the remembered effort')
  assert.equal(resolver.calls[2].autoContext?.previousSummary, task, 'a small question must not replace the remembered task summary')
  dispose()
})

test('a standalone small question preserves the remembered task card', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({
    mainEffort: 'dynamic',
    auto: { timeoutMs: 1000, mode: 'model', taskCard: true },
  })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(
    options,
    options.task === '顺便问几点了' ? 'low' : 'high',
  ))
  const cards = []
  const updateTaskCard = async (options) => {
    cards.push(options)
    if (options.task === '顺便问几点了' || options.task === '继续') return options.previousCard
    return 'card-v1'
  }
  const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const task = 'Refactor the session store and keep the public API stable.'
  fixture.agent.followup(userMessage(task))
  await until(() => fixture.delivered.length === 1, 'the first turn was not delivered')
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 1, 'the first task card did not start')
  await sleep(20)

  fixture.agent.followup(userMessage('顺便问几点了'))
  await until(() => fixture.delivered.length === 2, 'the small question was not delivered')
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await sleep(20)

  fixture.agent.followup(userMessage('继续'))
  await until(() => fixture.delivered.length === 3, 'the continuation was not delivered')
  assert.deepEqual(resolver.calls[2].autoContext, {
    previousEffort: 'high',
    previousSummary: task,
    taskCard: 'card-v1',
  }, 'a small question must not replace the remembered card')
  dispose()
})

test('task-card updates run once at a completed turn end only with model mode and taskCard enabled', async () => {
  const host = createHost()
  const llm = createLlm()
  host.ctx.llm = llm
  const store = createStore({
    mainEffort: 'dynamic',
    auto: { timeoutMs: 1000, mode: 'model', taskCard: true, judgeModel: 'judge-provider/judge-model' },
  })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const onJudge = () => {}
  const recordEvent = () => {}
  const cards = []
  const updateTaskCard = async (options) => {
    cards.push(options)
    return 'card-v1'
  }
  const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard, onJudge, recordEvent })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const task = 'Fix the login retry bug and add regression tests.'
  fixture.agent.followup(userMessage(task))
  await until(() => fixture.delivered.length === 1, 'the turn was not delivered')
  assert.equal(cards.length, 0, 'no task card is generated before the turn ends')

  host.emit('session/event', fixture.agent.session, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'I fixed the retry path.' }] } },
  })
  host.emit('session/event', fixture.agent.session, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'One more detail.' }] } },
  })
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 1, 'the task-card update was not started')
  const call = cards[0]
  assert.equal(call.llm, llm)
  assert.deepEqual(call.route, { provider: 'provider-a', model: 'model-a' })
  assert.equal(call.config, store.get())
  assert.equal(call.previousCard, undefined)
  assert.equal(call.task, task)
  assert.equal(call.assistant, 'I fixed the retry path.\nOne more detail.')
  assert.equal(call.sessionId, 'session-main')
  assert.ok(call.signal instanceof AbortSignal)
  assert.equal(call.onJudge, onJudge)
  assert.equal(call.recordEvent, recordEvent)
  assert.equal(call.revision, store.revision())
  assert.ok(typeof call.taskId === 'string' && call.taskId.length > 0)
  await sleep(20)

  host.emit('session/event', fixture.agent.session, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } },
  })
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  await sleep(20)
  assert.equal(cards.length, 1, 'an aborted turn must not start a task-card update')

  fixture.agent.followup(userMessage('Continue with the tests.'))
  await until(() => fixture.delivered.length === 2, 'the second turn was not delivered')
  host.emit('session/event', fixture.agent.session, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Tests added.' }] } },
  })
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 2, 'the second task-card update was not started')
  assert.equal(cards[1].previousCard, 'card-v1', 'a later task card starts from the remembered card')
  dispose()
})

test('task-card updates stay off by default, in local Auto and outside dynamic Auto', async () => {
  const cases = [
    ['dynamic', { timeoutMs: 1000, mode: 'model' }],
    ['dynamic', { timeoutMs: 1000, mode: 'local', taskCard: true }],
    ['max', { timeoutMs: 1000, mode: 'model', taskCard: true }],
  ]
  for (const [mainEffort, auto] of cases) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort, auto })
    const fixture = createAgent(host)
    const resolver = createResolver(options => selectionFromRoute(options, 'high'))
    const cards = []
    const updateTaskCard = async (options) => {
      cards.push(options)
      return 'card'
    }
    const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    fixture.agent.followup(userMessage('Fix the login retry bug.'))
    await until(() => fixture.delivered.length === 1, `the turn was not delivered for ${JSON.stringify([mainEffort, auto])}`)
    host.emit('session/event', fixture.agent.session, {
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
    })
    host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await sleep(20)
    assert.equal(cards.length, 0, `unexpected task-card update for ${JSON.stringify([mainEffort, auto])}`)
    dispose()
  }
})

test('a failed or empty task-card update keeps the previous card and never delays later turns', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({
    mainEffort: 'dynamic',
    auto: { timeoutMs: 1000, mode: 'model', taskCard: true },
  })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const outcomes = ['card-v1', 'reject', 'empty']
  const cards = []
  const updateTaskCard = (options) => {
    cards.push(options)
    const outcome = outcomes[cards.length - 1]
    if (outcome === 'reject') return Promise.reject(new Error('card failed'))
    return outcome === 'empty' ? undefined : outcome
  }
  const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  for (const [index, task] of ['First task.', 'Second task.', 'Third task.'].entries()) {
    fixture.agent.followup(userMessage(task))
    await until(() => fixture.delivered.length === index + 1, `turn ${index + 1} was not delivered`)
    host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await waitFor(() => cards.length === index + 1, `task-card update ${index + 1} did not start`)
    await sleep(20)
  }
  assert.equal(cards[0].previousCard, undefined)
  assert.equal(cards[1].previousCard, 'card-v1')
  assert.equal(cards[2].previousCard, 'card-v1', 'a failed card update keeps the previous card')

  fixture.agent.followup(userMessage('Fourth task.'))
  await until(() => resolver.calls.length === 4, 'the fourth turn was not judged')
  assert.equal(resolver.calls[3].autoContext?.taskCard, 'card-v1', 'a failed or empty card update keeps the remembered card')
  dispose()
})

test('a manual takeover aborts the in-flight task card and keeps its late result out of Auto context', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({
    enabled: true,
    mainEffort: 'dynamic',
    auto: { timeoutMs: 1000, mode: 'model', taskCard: true },
  })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const gate = deferred()
  const cards = []
  const updateTaskCard = (options) => {
    cards.push(options)
    return gate.promise
  }
  const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const task = 'Fix the login retry bug and add regression tests.'
  fixture.agent.followup(userMessage(task))
  await until(() => fixture.delivered.length === 1, 'the turn was not delivered')
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 1, 'the task-card update did not start')
  const signal = cards[0].signal

  fixture.agent.model.select({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' })
  assert.equal(signal.aborted, true, 'a manual takeover aborts the in-flight task card')

  gate.resolve('late-card')
  await sleep(20)
  store.write('session-a', { enabled: false })
  store.write('session-a', { enabled: true })
  fixture.agent.followup(userMessage('继续'))
  await until(() => resolver.calls.length === 2, 'the resumed judgement did not start')
  const context = resolver.calls[1].autoContext
  assert.equal(context?.previousEffort, undefined, 'manual takeover cleared the stale automatic effort')
  assert.equal(context?.taskCard, undefined, 'a late card must not overwrite the cleared state')
  assert.equal(context?.previousSummary, task)
  dispose()
})

test('a global disable between delivery and turn end suppresses the pending task card', async t => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const base = createStore({ enabled: true, mainEffort: 'dynamic', auto: { mode: 'model', taskCard: true } })
  const fixture = createAgent(host)
  const { agent } = fixture
  const cards = []
  t.after(mount(host, createSessionSettings(base), {
    resolveEffort: options => selectionFromRoute(options, 'high'),
    updateTaskCard: ({ task }) => cards.push(task),
  }))
  host.emit('agent/created', { agent })

  agent.followup(userMessage('first'))
  await until(() => fixture.delivered.length === 1)
  base.set({ enabled: false })
  host.emit('loader/volatile-update', [['enabled']])
  host.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cards, [])

  base.set({ enabled: true })
  host.emit('loader/volatile-update', [['enabled']])
  agent.followup(userMessage('second'))
  await until(() => fixture.delivered.length === 2)
  host.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 2 } })
  await until(() => cards.length === 1)
  assert.deepEqual(cards, ['second'])
})

test('disabling the session aborts an in-flight task card and rejects its late result', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({
    enabled: true,
    mainEffort: 'dynamic',
    auto: { timeoutMs: 1000, mode: 'model', taskCard: true },
  })
  const fixture = createAgent(host, { sessionId: 'session-a' })
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const gate = deferred()
  const cards = []
  const updateTaskCard = (options) => {
    cards.push(options)
    return gate.promise
  }
  const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const task = 'Fix the login retry bug and add regression tests.'
  fixture.agent.followup(userMessage(task))
  await until(() => fixture.delivered.length === 1, 'the turn was not delivered')
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 1, 'the task-card update did not start')

  store.write('session-a', { enabled: false })
  assert.equal(cards[0].signal.aborted, true, 'disabling the session aborts the in-flight task card')
  gate.resolve('late-card')
  await sleep(20)
  store.write('session-a', { enabled: true })
  fixture.agent.followup(userMessage('Restart the task.'))
  await until(() => resolver.calls.length === 2, 'the re-enabled judgement did not start')
  const context = resolver.calls[1].autoContext
  assert.equal(context?.previousEffort, undefined, 'disabling cleared the stale automatic effort')
  assert.equal(context?.taskCard, undefined, 'a late card must not overwrite the cleared state')
  assert.equal(context?.previousSummary, task)
  dispose()
})

test('an aborted turn end aborts the in-flight task card and clears the remembered automatic effort', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({
    mainEffort: 'dynamic',
    auto: { timeoutMs: 1000, mode: 'model', taskCard: true },
  })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const gate = deferred()
  const cards = []
  const updateTaskCard = (options) => {
    cards.push(options)
    return gate.promise
  }
  const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const task = 'Fix the login retry bug and add regression tests.'
  fixture.agent.followup(userMessage(task))
  await until(() => fixture.delivered.length === 1, 'the turn was not delivered')
  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 1, 'the task-card update did not start')

  host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  assert.equal(cards[0].signal.aborted, true, 'an aborted turn aborts the in-flight task card')
  gate.resolve('late-card')
  await sleep(20)

  fixture.agent.followup(userMessage('Next real task.'))
  await until(() => resolver.calls.length === 2, 'the next judgement did not start')
  const context = resolver.calls[1].autoContext
  assert.equal(context?.previousEffort, undefined, 'an aborted turn clears the remembered automatic effort')
  assert.equal(context?.taskCard, undefined, 'a late card must not overwrite the cleared state')
  assert.equal(context?.previousSummary, task)
  dispose()
})

test('agent disposal and plugin close abort an in-flight task card', async () => {
  for (const variant of ['lifetime-aborted', 'disposed']) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const lifetime = new AbortController()
    const store = createStore({
      mainEffort: 'dynamic',
      auto: { timeoutMs: 1000, mode: 'model', taskCard: true },
    })
    const fixture = createAgent(host, { lifetime })
    const resolver = createResolver(options => selectionFromRoute(options, 'high'))
    const gate = deferred()
    const cards = []
    const updateTaskCard = (options) => {
      cards.push(options)
      return gate.promise
    }
    const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

    fixture.agent.followup(userMessage('Fix the login retry bug.'))
    await until(() => fixture.delivered.length === 1, `${variant}: the turn was not delivered`)
    host.emit('session/event', fixture.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await waitFor(() => cards.length === 1, `${variant}: the task-card update did not start`)

    if (variant === 'lifetime-aborted') lifetime.abort()
    else dispose()
    assert.equal(cards[0].signal.aborted, true, `${variant}: the in-flight task card must be aborted`)
    gate.resolve('late-card')
    await sleep(20)
  }
})

test('Auto context and task cards are isolated per session', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createSessionStore({
    enabled: true,
    mainEffort: 'dynamic',
    auto: { timeoutMs: 1000, mode: 'model', taskCard: true },
  })
  const a = createAgent(host, { sessionId: 'session-a' })
  const b = createAgent(host, { sessionId: 'session-b' })
  const resolver = createResolver(options => selectionFromRoute(
    options,
    options.task.startsWith('Alpha') ? 'high' : 'low',
  ))
  let cardSequence = 0
  const cards = []
  const updateTaskCard = async (options) => {
    cards.push(options)
    cardSequence += 1
    return `card-${cardSequence}`
  }
  const dispose = mount(host, store, { resolveEffort: resolver, updateTaskCard })
  host.emit('agent/created', { agent: a.agent, source: 'startup' })
  host.emit('agent/created', { agent: b.agent, source: 'startup' })

  const alphaTask = 'Alpha task: rebuild the login flow.'
  const betaTask = 'Beta task: tidy the billing page.'
  a.agent.followup(userMessage(alphaTask))
  await until(() => a.delivered.length === 1, 'A was not delivered')
  b.agent.followup(userMessage(betaTask))
  await until(() => b.delivered.length === 1, 'B was not delivered')
  const aCall = resolver.calls.find(call => call.task === alphaTask)
  const bCall = resolver.calls.find(call => call.task === betaTask)
  assert.equal(aCall.autoContext, undefined)
  assert.equal(bCall.autoContext, undefined, 'B must not see A context')

  host.emit('session/event', a.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 1, 'A task-card update did not start')
  await sleep(20)
  host.emit('session/event', b.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitFor(() => cards.length === 2, 'B task-card update did not start')
  assert.equal(cards[1].previousCard, undefined, 'B must not inherit A task card')
  await sleep(20)

  a.agent.followup(userMessage('继续'))
  await until(() => resolver.calls.length === 3, 'A continuation was not judged')
  assert.deepEqual(resolver.calls[2].autoContext, {
    previousEffort: 'high',
    previousSummary: alphaTask,
    taskCard: 'card-1',
  })

  b.agent.followup(userMessage('Also tidy the invoices page.'))
  await until(() => resolver.calls.length === 4, 'B follow-up was not judged')
  assert.deepEqual(resolver.calls[3].autoContext, {
    previousEffort: 'low',
    previousSummary: betaTask,
    taskCard: 'card-2',
  })
  dispose()
})

test('sanitized task summaries and Auto context never carry raw secrets', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000, mode: 'local' } })
  const fixture = createAgent(host)
  const resolver = createResolver(options => selectionFromRoute(options, 'high'))
  const dispose = mount(host, store, { resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const secretToken = 'sk-abcdefghijklmnop123456'
  const secretPassword = 'hunter2-very-secret'
  fixture.agent.followup(userMessage(
    `Use token=${secretPassword} and api_key=${secretToken} to fix the login retry bug.`,
  ))
  await until(() => fixture.delivered.length === 1, 'the secret-bearing turn was not delivered')
  fixture.agent.followup(userMessage('继续'))
  await until(() => fixture.delivered.length === 2, 'the continuation was not delivered')

  const context = resolver.calls[1].autoContext
  assert.ok(context !== undefined, 'the continuation must receive a sanitized summary')
  const serialized = JSON.stringify(context)
  assert.ok(!serialized.includes(secretToken), 'the token must not reach Auto context')
  assert.ok(!serialized.includes(secretPassword), 'the password must not reach Auto context')
  assert.ok(
    typeof context.previousSummary === 'string' && context.previousSummary.includes('fix the login retry bug'),
    'the safe part of the task remains available',
  )
  dispose()
})


test('HMR-style remount attaches pre-existing live main agents and skips children', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host, { returnValue: 'host-result' })
  const child = createAgent(host, { depth: 1 })
  const originalFollowup = fixture.agent.followup
  const originalSteer = fixture.agent.steer
  const originalChildFollowup = child.agent.followup
  const live = [fixture.agent, child.agent]
  host.ctx.get = name => name === 'agents' ? { list: () => live } : undefined

  const first = mount(host, store, { resolveEffort: createResolver(options => selectionFromRoute(options, 'low')) })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
  assert.notEqual(fixture.agent.followup, originalFollowup)
  first()
  assert.equal(fixture.agent.followup, originalFollowup, 'dispose must restore the original methods')
  assert.equal(fixture.agent.steer, originalSteer)

  const resolver = createResolver(options => selectionFromRoute(options, 'max'))
  const second = mount(host, store, { resolveEffort: resolver })
  assert.notEqual(fixture.agent.followup, originalFollowup, 'existing live main Agent must be re-wrapped without agent/created')
  assert.notEqual(fixture.agent.steer, originalSteer)
  assert.equal(child.agent.followup, originalChildFollowup, 'a live delegated child is never wrapped')

  fixture.agent.followup(userMessage('after reload task'))
  await until(() => fixture.delivered.length === 1, 'the re-attached main Agent did not deliver')
  assert.equal(resolver.calls.length, 1)
  assert.deepEqual(fixture.selections.at(-1), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'max',
  })
  second()
})

test("main Auto records only the suggestion and ignores retry, manual and stream traffic", async t => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: "dynamic" })
  const fixture = createAgent(host)
  const { agent } = fixture
  const tracker = createAutoDecisionTracker(host.ctx)
  t.after(tracker.dispose)
  t.after(mount(host, store, {
    autoUsage: tracker,
    resolveEffort: createResolver(options => ({ ...selectionFromRoute(options, "high"), decisionStats: { source: 'local', level: 'high', at: 123 } })),
  }))
  host.emit("agent/created", { agent })
  agent.session.requestHeader = () => ({ config: agent.model.current() })
  const start = (attemptId, turn) => host.emit("agent/assistant-stream", {
    agent, frame: { type: "start", turn, step: 1, attemptId },
  })
  const end = turn => host.emit("session/event", agent.session, { type: "turn/end", data: { turn } })

  agent.followup(userMessage("Analyze the slow application"))
  await until(() => fixture.delivered.length === 1)
  const first = tracker.report(agent.session.id)
  assert.deepEqual(first.decisionSummary, [{ source: 'local', level: 'high', count: 1, lastAt: 123 }])
  start("actual", 1)
  end(1)
  start("unrelated", 2)
  agent.followup(userMessage("", { source: { kind: "retry" } }))
  start("retry", 3)
  end(3)
  const report = tracker.report(agent.session.id)
  assert.deepEqual(report, first)
  assert.equal('recentRequests' in report, false)

  store.set({ mainEffort: "follow" })
  agent.followup(userMessage("new manual request"))
  start("manual", 4)
  assert.deepEqual(tracker.report(agent.session.id), report)
})

test('main Auto ignores a start from a different Agent object with the same session id', async t => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic' })
  const fixture = createAgent(host, { sessionId: 'session-shared' })
  const { agent } = fixture
  const tracker = createAutoDecisionTracker(host.ctx)
  t.after(tracker.dispose)
  t.after(mount(host, store, {
    autoUsage: tracker,
    resolveEffort: createResolver(options => ({ ...selectionFromRoute(options, 'high'), decisionStats: { source: 'local', level: 'high', at: 123 } })),
  }))
  host.emit('agent/created', { agent })
  const requestHeader = () => ({ config: agent.model.current() })
  agent.session.requestHeader = requestHeader
  const start = (target, attemptId, turn) => host.emit('agent/assistant-stream', {
    agent: target, frame: { type: 'start', turn, step: 1, attemptId },
  })

  agent.followup(userMessage('Analyze the slow application'))
  await until(() => fixture.delivered.length === 1)
  start(agent, 'actual', 1)
  const bound = tracker.report(agent.session.id)
  assert.equal(bound.decisionSummary[0].count, 1)

  const other = { id: 'session-shared', session: { id: 'session-shared', requestHeader } }
  start(other, 'other-agent', 2)
  assert.deepEqual(tracker.report(agent.session.id), bound,
    'a different Agent object sharing the session id must not contribute a suggestion')

  start(agent, 'actual-again', 2)
  const report = tracker.report(agent.session.id)
  assert.deepEqual(report, bound)
})

test('main Auto forwards the exact decisionStats object only on completed-decision notes', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const stats = { source: 'model', level: 'high', at: 1790000000123 }
  const notes = []
  const bindings = []
  const autoUsage = {
    trigger() {},
    noteDecision(info) { notes.push(info) },
    bindSession(sessionId, info) { bindings.push({ sessionId, info }); return () => {} },
    markIncomplete() {},
  }
  const resolver = createResolver(options => ({
    ...selectionFromRoute(options, 'high'),
    reasonCode: 'judge',
    decisionStats: stats,
  }))
  const dispose = mount(host, store, { autoUsage, resolveEffort: resolver })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  fixture.agent.followup(userMessage('Fix the login retry bug and add regression tests.'))
  await until(() => fixture.delivered.length === 1, 'dynamic decision was not delivered')

  assert.equal(resolver.calls.length, 1)
  assert.equal(resolver.calls[0].includeDecisionCode, true)
  assert.deepEqual(notes, [{ sessionId: fixture.agent.session.id, decisionStats: stats }])
  assert.equal(notes[0].decisionStats, stats)
  assert.equal(bindings.length, 0)
  dispose()
})

test('main Auto omits decisionStats on failure callbacks and when resolvers omit stats', async () => {
  for (const variant of ['throw', 'invalid']) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const stats = { source: 'local', level: 'low', at: 1790000000124 }
    const notes = []
    const autoUsage = {
      trigger() {},
      noteDecision(info) { notes.push(info) },
      bindSession() { return () => {} },
      markIncomplete() {},
    }
    const resolver = createResolver(options => {
      if (variant === 'throw') throw new Error('no decision')
      return {
        selection: { provider: options.route.provider },
        reasonCode: 'local',
        decisionStats: stats,
      }
    })
    const dispose = mount(host, store, { autoUsage, resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
    fixture.agent.followup(userMessage('Fix the login retry bug.'))
    await until(() => fixture.delivered.length === 1, `${variant} message was not delivered`)
    assert.deepEqual(notes, [])
    dispose()
  }

  {
    const host = createHost()
    host.ctx.llm = createLlm({
      resolveConfig: async () => { throw new Error('host validation failed') },
    })
    const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const stats = { source: 'model', level: 'high', at: 1790000000125 }
    const notes = []
    const bindings = []
    const autoUsage = {
      trigger() {},
      noteDecision(info) { notes.push(info) },
      bindSession(sessionId, info) { bindings.push(info); return () => {} },
      markIncomplete() {},
    }
    const resolver = createResolver(options => ({
      ...selectionFromRoute(options, 'high'),
      reasonCode: 'judge',
      decisionStats: stats,
    }))
    const dispose = mount(host, store, { autoUsage, resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
    fixture.agent.followup(userMessage('Fix the login retry bug and add regression tests.'))
    await until(() => fixture.delivered.length === 1, 'failed selection was not delivered')
    assert.deepEqual(notes, [{ sessionId: fixture.agent.session.id, decisionStats: stats }])
    assert.equal(bindings.length, 0)
    dispose()
  }

  {
    const host = createHost()
    host.ctx.llm = createLlm()
    const store = createStore({ mainEffort: 'dynamic', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const notes = []
    const bindings = []
    const autoUsage = {
      trigger() {},
      noteDecision(info) { notes.push(info) },
      bindSession(sessionId, info) { bindings.push(info); return () => {} },
      markIncomplete() {},
    }
    const resolver = createResolver(options => ({
      ...selectionFromRoute(options, 'high'),
      reasonCode: 'local',
    }))
    const dispose = mount(host, store, { autoUsage, resolveEffort: resolver })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
    fixture.agent.followup(userMessage('Fix the login retry bug and add regression tests.'))
    await until(() => fixture.delivered.length === 1, 'decision without stats was not delivered')
    assert.deepEqual(notes, [])
    assert.equal(bindings.length, 0)
    dispose()
  }
})

test('a synchronously throwing delivery is attempted once, reported without prompt or exception text, and later messages continue', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const warnings = []
  host.ctx.logger = { warn(message) { warnings.push(message) } }
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const recordFollowup = fixture.agent.followup
  const secretPrompt = 'PRIVATE-PROMPT-sync-throw'
  const secretError = 'PRIVATE-EXCEPTION-sync-throw'
  const attempts = []
  let wrappedFollowup
  fixture.agent.followup = function followup(message) {
    attempts.push(message.id)
    if (message.content?.[0]?.text === secretPrompt) {
      wrappedFollowup(userMessage('PRIVATE-DUPLICATE-prompt', {
        id: 'duplicate-during-delivery',
        source: { kind: 'user', rpcId: 'delivery-sync' },
      }))
      throw new Error(secretError)
    }
    return recordFollowup.call(this, message)
  }
  const events = []
  const dispose = mount(host, store, {
    resolveEffort: createResolver(options => selectionFromRoute(options, 'max')),
    recordEvent: event => { events.push(event) },
  })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
  wrappedFollowup = fixture.agent.followup

  const poisoned = userMessage(secretPrompt, { id: 'poisoned', source: { kind: 'user', rpcId: 'delivery-sync' } })
  const next = userMessage('next message after the failed delivery')
  fixture.agent.followup(poisoned)
  fixture.agent.followup(next)
  await until(() => fixture.delivered.length === 1, 'the later message was not delivered')
  await sleep(20)

  assert.deepEqual(attempts, [poisoned.id, next.id], 'the failed delivery is attempted once and the queue continues')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [next])
  assert.equal(events.length, 1, 'one diagnostic per unconfirmed delivery')
  assert.equal(events[0].type, 'main.delivery.unconfirmed')
  assert.equal(events[0].state, 'unconfirmed')
  assert.equal(events[0].sessionId, 'session-main')
  assert.ok(typeof events[0].taskId === 'string' && events[0].taskId.length > 0)
  assert.equal(warnings.length, 1, 'one logger warning per unconfirmed delivery')
  assert.match(warnings[0], /unconfirmed/i)
  const exposed = `${JSON.stringify(events)}\n${warnings.join('\n')}`
  for (const secret of [secretPrompt, secretError, 'PRIVATE-DUPLICATE-prompt']) {
    assert.equal(exposed.includes(secret), false, 'delivery diagnostics must not expose prompts or raw exceptions')
  }
  dispose()
})

test('rejected delivery thenables are consumed and reported once while later messages continue', async () => {
  for (const variant of ['promise-reject', 'thenable-reject']) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const warnings = []
    host.ctx.logger = { warn(message) { warnings.push(message) } }
    const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const recordFollowup = fixture.agent.followup
    const secretPrompt = `PRIVATE-PROMPT-${variant}`
    const secretError = `PRIVATE-REJECTION-${variant}`
    const attempts = []
    let thenReads = 0
    fixture.agent.followup = function followup(message) {
      attempts.push(message.id)
      if (message.content?.[0]?.text === secretPrompt) {
        const failure = new Error(secretError)
        if (variant === 'promise-reject') return Promise.reject(failure)
        return {
          get then() {
            thenReads += 1
            if (thenReads !== 1) return undefined
            return function then(_onFulfilled, onRejected) { onRejected(failure) }
          },
        }
      }
      return recordFollowup.call(this, message)
    }
    const unhandled = []
    const onUnhandled = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    const events = []
    const dispose = mount(host, store, {
      resolveEffort: createResolver(options => selectionFromRoute(options, 'max')),
      recordEvent: event => { events.push(event) },
    })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
    try {
      const rejected = userMessage(secretPrompt)
      const next = userMessage('next message after the rejected delivery')
      fixture.agent.followup(rejected)
      fixture.agent.followup(next)
      await until(() => fixture.delivered.length === 1 && warnings.length === 1,
        `${variant}: the later message or the unconfirmed warning did not arrive`)
      await sleep(20)
      assert.deepEqual(attempts, [rejected.id, next.id], `${variant}: each message is attempted once`)
      assert.deepEqual(fixture.delivered.map(entry => entry.message), [next])
      assert.equal(events.length, 1, `${variant}: one diagnostic per failed delivery`)
      assert.equal(events[0].type, 'main.delivery.unconfirmed')
      assert.equal(events[0].state, 'unconfirmed')
      assert.equal(warnings.length, 1, `${variant}: one warning per failed delivery`)
      assert.match(warnings[0], /unconfirmed/i)
      const exposed = `${JSON.stringify(events)}\n${warnings.join('\n')}`
      assert.equal(exposed.includes(secretPrompt), false)
      assert.equal(exposed.includes(secretError), false)
      assert.deepEqual(unhandled, [], `${variant}: the rejection must be consumed`)
      if (variant === 'thenable-reject') {
        assert.equal(thenReads, 1, `${variant}: the then getter must be read only once`)
      }
    } finally {
      process.off('unhandledRejection', onUnhandled)
      dispose()
    }
  }
})

test('a fulfilled delivery thenable is treated as confirmed and never reported', async () => {
  const host = createHost()
  host.ctx.llm = createLlm()
  const warnings = []
  host.ctx.logger = { warn(message) { warnings.push(message) } }
  const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
  const fixture = createAgent(host)
  const recordFollowup = fixture.agent.followup
  const gate = deferred()
  let firstAttempted = false
  fixture.agent.followup = function followup(message) {
    if (message.content?.[0]?.text === 'thenable success') {
      firstAttempted = true
      return gate.promise
    }
    return recordFollowup.call(this, message)
  }
  const events = []
  const dispose = mount(host, store, {
    resolveEffort: createResolver(options => selectionFromRoute(options, 'max')),
    recordEvent: event => { events.push(event) },
  })
  host.emit('agent/created', { agent: fixture.agent, source: 'startup' })

  const first = userMessage('thenable success')
  const second = userMessage('next after a pending thenable')
  fixture.agent.followup(first)
  fixture.agent.followup(second)
  await until(() => firstAttempted && fixture.delivered.length === 1,
    'the queue must continue while a delivery thenable is pending')
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [second])
  assert.equal(warnings.length, 0, 'a pending thenable is not a failure')
  assert.equal(events.length, 0)
  await sleep(20)
  assert.equal(warnings.length, 0)
  gate.resolve()
  await sleep(20)
  assert.equal(warnings.length, 0)
  assert.equal(events.length, 0)
  assert.deepEqual(fixture.delivered.map(entry => entry.message), [second], 'a pending thenable must not be replayed')
  dispose()
})

test('dispose and disable drains never redispatch a delivery already in flight', async () => {
  for (const [variant, outcome] of [
    ['dispose-throw', 'throw'],
    ['disable-throw', 'throw'],
    ['dispose-reject', 'reject'],
    ['disable-reject', 'reject'],
  ]) {
    const host = createHost()
    host.ctx.llm = createLlm()
    const warnings = []
    host.ctx.logger = { warn(message) { warnings.push(message) } }
    const store = createStore({ mainEffort: 'max', auto: { timeoutMs: 1000 } })
    const fixture = createAgent(host)
    const recordFollowup = fixture.agent.followup
    const secretPrompt = `PRIVATE-PROMPT-${variant}`
    const secretError = `PRIVATE-EXCEPTION-${variant}`
    const attempts = []
    let dispose
    let first
    fixture.agent.followup = function followup(message) {
      attempts.push(message.id)
      if (message === first) {
        if (variant.startsWith('dispose')) dispose()
        else {
          store.set({ enabled: false })
          host.emit('loader/volatile-update', [['enabled']])
        }
        if (outcome === 'throw') throw new Error(secretError)
        return Promise.reject(new Error(secretError))
      }
      return recordFollowup.call(this, message)
    }
    const events = []
    dispose = mount(host, store, {
      resolveEffort: createResolver(options => selectionFromRoute(options, 'max')),
      recordEvent: event => { events.push(event) },
    })
    host.emit('agent/created', { agent: fixture.agent, source: 'startup' })
    const unhandled = []
    const onUnhandled = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      first = userMessage(secretPrompt)
      const second = userMessage('next during drain')
      fixture.agent.followup(first)
      fixture.agent.followup(second)
      await until(() => attempts.length >= 2 && warnings.length === 1,
        `${variant}: the drain did not attempt both messages or report the failure`)
      await sleep(20)
      assert.deepEqual(attempts, [first.id, second.id], `${variant}: each message is attempted exactly once`)
      assert.deepEqual(fixture.delivered.map(entry => entry.message), [second])
      assert.equal(events.length, 1, `${variant}: one unconfirmed diagnostic`)
      assert.equal(events[0].type, 'main.delivery.unconfirmed')
      assert.equal(warnings.length, 1, `${variant}: one unconfirmed warning`)
      assert.match(warnings[0], /unconfirmed/i)
      const exposed = `${JSON.stringify(events)}\n${warnings.join('\n')}`
      assert.equal(exposed.includes(secretPrompt), false)
      assert.equal(exposed.includes(secretError), false)
      assert.deepEqual(unhandled, [], `${variant}: a rejected delivery must be consumed`)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      dispose()
    }
  }
})
