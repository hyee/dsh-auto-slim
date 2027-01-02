import assert from 'node:assert/strict'
import test from 'node:test'
import { mountMainEffort } from '../lib/main-effort.js'
import { createAutoDecisionTracker } from '../lib/auto-decision-tracker.js'
import { resolveEffort } from '../lib/effort.js'
import { createSessionSettings } from '../lib/session-settings.js'
import { applyMainSynthesisEffort, isInternalSelection } from '../lib/synthesis-effort.js'
import { createTaskLedger, stableTaskId } from '../lib/task-ledger.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const route = { provider: 'provider-a', model: 'model-a' }
const selection = reasoningEffort => reasoningEffort === undefined ? { ...route } : { ...route, reasoningEffort }
const advice = effort => ({ selection: selection(effort) })
const task = 'Fix the login retry bug and add regression tests.'
const cardConfig = { mainEffort: 'dynamic', auto: { mode: 'model', taskCard: true } }
let messageSequence = 0

function userMessage(text = task, overrides = {}) {
  return {
    id: `msg-${++messageSequence}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
    ...overrides,
  }
}

function createHost(llm = createLlm()) {
  const listeners = new Map()
  const ctx = {
    llm,
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => {
        set.delete(listener)
        if (!set.size) listeners.delete(name)
      }
    },
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
  }
  return {
    ctx,
    emit: ctx.emit,
    names: () => [...listeners.keys()].sort(),
    preStep(payload, next) {
      const [listener] = listeners.get('agent/pre-step')
      return listener(payload, next)
    },
  }
}

function createStore(initial = {}) {
  let config = initial
  let revision = 0
  return {
    current: () => config,
    revision: () => revision,
    set(patch) {
      config = { ...config, ...patch }
      revision++
    },
  }
}

function createLlm(handlers = {}) {
  return {
    async isModelInCatalog() { return true },
    async resolveCallConfig(config) { return { ...config } },
    async resolveModelInfo() {
      return { reasoning: { efforts: ['low', 'high', 'max'].map(id => ({ id })) } }
    },
    ...handlers,
  }
}

function createAgent(host, { id = 'session-main', header = {}, current = selection('low') } = {}) {
  const lifetime = new AbortController()
  const delivered = [], selections = []
  const agent = {
    id,
    status: 'running',
    session: { id, header: { id, ...header } },
    lifetimeSignal: lifetime.signal,
    followup(message) { delivered.push({ kind: 'followup', message }); return 'queued-turn' },
    steer(message) { delivered.push({ kind: 'steer', message }); return 'queued-step' },
    async whenIdle() {},
    model: {
      current() { return current && { ...current } },
      select(next) {
        current = { ...next }
        selections.push(current)
        host.emit('session/event', agent.session, { type: 'model/selection', data: current })
      },
    },
  }
  const controller = new AbortController()
  const event = (type, turn, step, data = {}) => host.emit('session/event', agent.session, {
    type, data: { turn, step, ...data },
  })
  const tool = (step, name = 'read', isError = false, turn = 1) => {
    event('tool/call', turn, step, { name, arguments: 'PRIVATE-ARGS' })
    event('tool/result', turn, step, { message: { isError, content: 'PRIVATE-RESULT' } })
  }
  // AgentLoop captures the selection before the waterfall and uses it unchanged for all attempts.
  async function step(turn, step, messages = [], options = {}) {
    const modelSelection = options.captured ?? Object.freeze(agent.model.current())
    const signal = options.signal ?? controller.signal
    const decision = Object.freeze(options.reject ? { kind: 'reject' } : {
      kind: 'enter', messages: options.accepted ?? messages, startsRequestSeries: true,
    })
    let calls = 0
    const result = await host.preStep({ agent, turn, step, messages, signal, modelSelection }, async () => {
      calls++
      await options.beforeAdmission?.()
      return decision
    })
    assert.equal(calls, 1)
    assert.equal(result, decision)
    if (result.kind === 'enter' && !signal.aborted && (step > 1 || result.messages.length)) {
      event('step/start', turn, step)
    }
    return modelSelection
  }
  function start(turn = 1, message = userMessage(), options) {
    agent.followup(message)
    return step(turn, 1, [message], options)
  }
  function stop(turn = 1) {
    host.emit('agent/turn-stopping', { agent, turn, signal: controller.signal })
  }
  function end(turn = 1, kind = 'completed') {
    if (kind === 'completed') stop(turn)
    event('turn/end', turn, undefined, { reason: { kind } })
  }
  function assistant(text, turn = 1, step = 1) {
    event('assistant/message', turn, step, { message: { role: 'assistant', content: [{ type: 'text', text }] } })
  }
  return { agent, delivered, selections, lifetime, controller, step, event, tool, start, stop, end, assistant }
}

function setup(t, {
  config = { mainEffort: 'dynamic' }, base = createStore(config), store = createSessionSettings(base),
  host = createHost(), agentOptions, resolve = () => advice('high'), mainTasks = new WeakMap(), ...options
} = {}) {
  const fixture = createAgent(host, agentOptions)
  const calls = []
  const dispose = mountMainEffort(host.ctx, store, {
    mainTasks,
    resolveEffort(input) { calls.push(input); return resolve(input) },
    ...options,
  })
  t.after(dispose)
  host.emit('agent/created', { agent: fixture.agent })
  return { ...fixture, calls, mainTasks, host, store, base, dispose }
}

test('main methods stay untouched before admission, while judging and after teardown', async t => {
  const host = createHost()
  const { agent, delivered, step, selections } = createAgent(host)
  const { followup, steer, whenIdle } = agent
  const { select } = agent.model
  const entered = Promise.withResolvers(), verdict = Promise.withResolvers()
  const mainTasks = new WeakMap()
  const dispose = mountMainEffort(host.ctx, createStore({ mainEffort: 'dynamic' }), {
    mainTasks, resolveEffort(input) { entered.resolve(input); return verdict.promise },
  })
  t.after(dispose)
  host.emit('agent/created', { agent })
  function unchanged() {
    assert.equal(agent.followup, followup)
    assert.equal(agent.steer, steer)
    assert.equal(agent.whenIdle, whenIdle)
    assert.equal(agent.model.select, select)
  }
  unchanged()
  assert.deepEqual(host.names(), [
    'agent/created', 'agent/disposed', 'agent/pre-step', 'agent/turn-stopping',
    'loader/volatile-update', 'session/event',
  ])
  const first = userMessage(), second = userMessage('next turn'), steerNow = userMessage('urgent')
  assert.equal(agent.followup(first), 'queued-turn')
  assert.equal(mainTasks.has(agent), false)
  assert.deepEqual(delivered, [{ kind: 'followup', message: first }])
  const running = step(7, 1, [first])
  const call = await entered.promise
  unchanged()
  assert.equal(call.taskId, mainTasks.get(agent))
  assert.equal(agent.steer(steerNow), 'queued-step')
  assert.equal(agent.followup(second), 'queued-turn')
  assert.deepEqual(delivered.map(d => d.message), [first, steerNow, second])
  assert.equal(call.taskId, mainTasks.get(agent))
  dispose()
  dispose()
  assert.ok(call.signal.aborted)
  verdict.resolve(advice('max'))
  assert.deepEqual(await running, selection('low'))
  unchanged()
  assert.deepEqual(host.names(), [])
  assert.deepEqual(selections, [])
  assert.equal(delivered.length, 3)
})

test('the host owns inbox exceptions and return values even with dynamic effort enabled', async t => {
  const host = createHost()
  const { agent } = createAgent(host)
  const error = new Error('host inbox write failed')
  const result = Promise.resolve('queued')
  agent.followup = () => { throw error }
  agent.steer = () => result
  Object.freeze(agent)
  t.after(mountMainEffort(host.ctx, createStore({ mainEffort: 'dynamic' })))
  host.emit('agent/created', { agent })
  assert.throws(() => agent.followup(userMessage()), e => e === error)
  assert.equal(agent.steer(userMessage()), result)
})

test('only admitted genuine user text is judged, never proposed or historical text', async t => {
  const { agent, calls, step, mainTasks, controller, end } = setup(t)
  const history = userMessage('PRIVATE-HISTORY')
  agent.session.deriveMessages = () => [history]
  agent.session.events = [{ type: 'user/message', data: { message: history } }]
  const skipped = [
    ...['tool', 'goal', 'system', 'runtime-context', 'model-selection', 'retry', 'subagent', 'agent', 'side']
      .map(kind => userMessage('PRIVATE', { source: { kind } })),
    userMessage('PRIVATE', { source: { kind: 'user', form: 'notice' } }),
    userMessage('PRIVATE', { source: { kind: 'user', form: 'snapshot' } }),
    userMessage('PRIVATE', { source: { kind: 'user', form: 'relay' } }),
    userMessage('PRIVATE', { source: { kind: 'user', form: 'recall' } }),
    userMessage('PRIVATE', { role: 'assistant' }),
    userMessage('PRIVATE', { role: 'tool' }),
    userMessage('PRIVATE', { role: 'system' }),
  ]
  await step(1, 1, [history], { reject: true })
  await step(1, 1, [history], { accepted: [] })
  await step(1, 1, [history], { accepted: skipped })
  await step(1, 1, [history], { signal: AbortSignal.abort() })
  assert.equal(mainTasks.has(agent), false)
  assert.deepEqual(calls, [])
  const accepted = userMessage('', { content: [
    { type: 'text', text: 'first line' }, { type: 'image', source: 'attachment' },
    { type: 'text', text: '  ' }, { type: 'text', text: 'second line' },
  ] })
  await step(2, 1, [history], { accepted: [accepted, ...skipped] })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].task, 'first line\nsecond line')
  assert.equal(calls[0].taskId, stableTaskId('main', agent.id, 'message', accepted.id))
  end(2)
  await step(3, 1, [userMessage('  ')])
  await step(4, 1, [userMessage('', { content: [{ type: 'image', source: 'attachment' }] })])
  controller.abort()
  await step(5, 1, [userMessage()])
  assert.equal(calls.length, 1)
})

for (const atEntry of [true, false]) {
  test(`trailing attachments do not hide the last user text at ${atEntry ? 'entry' : 'steer'}`, async t => {
    const { agent, start, step, end, calls, mainTasks } = setup(t, {
      config: { mainEffort: 'dynamic', auto: { trigger: 'adaptive' } },
    })
    if (!atEntry) await start()
    const original = mainTasks.get(agent)
    const image = userMessage('', { content: [{ type: 'image', source: 'attachment' }] })
    await step(1, atEntry ? 1 : 2, [
      userMessage('earlier text'), userMessage('Investigate the crash'), image,
      userMessage('PRIVATE', { source: { kind: 'subagent' } }),
    ])
    assert.equal(calls.at(-1)?.task, 'Investigate the crash')
    const id = atEntry ? stableTaskId('main', agent.id, 'message', image.id) : original
    assert.equal(mainTasks.get(agent), id)
    assert.equal(calls[0].taskId, id)
    end()
    const nextImage = userMessage('', { content: image.content })
    const count = calls.length
    await start(2, nextImage)
    assert.equal(calls.length, count)
    assert.equal(mainTasks.get(agent), stableTaskId('main', agent.id, 'message', nextImage.id))
  })
}

test('rejections from downstream admission belong to the host, not the selector', async t => {
  const { agent, host, calls } = setup(t)
  const failure = new Error('downstream failed')
  await assert.rejects(host.preStep({ agent }, async () => { throw failure }), e => e === failure)
  assert.deepEqual(calls, [])
})

test('subagent, side, rewind and delegated agents stay outside the main controller', async t => {
  const { host, calls, mainTasks } = setup(t)
  for (const header of [{ origin: 'subagent' }, { origin: 'side' }, { origin: 'rewind' }, { delegationDepth: 1 }]) {
    const child = createAgent(host, { id: 'child', header })
    host.emit('agent/created', { agent: child.agent })
    await child.start()
    assert.equal(mainTasks.has(child.agent), false)
    assert.deepEqual(child.selections, [])
  }
  assert.deepEqual(calls, [])
})

test('live agents attach on remount without replacing methods, disposed agents stay detached', async t => {
  const host = createHost()
  const main = createAgent(host)
  const child = createAgent(host, { id: 'child', header: { delegationDepth: 1 } })
  const original = main.agent.followup
  host.ctx.get = name => name === 'agents' ? { list: () => [main.agent, child.agent] } : undefined
  const store = createStore({ mainEffort: 'high' })
  const first = mountMainEffort(host.ctx, store)
  host.emit('agent/created', { agent: main.agent })
  assert.equal(main.agent.followup, original)
  first()
  t.after(mountMainEffort(host.ctx, store))
  assert.equal(main.agent.followup, original)
  await main.start()
  await child.start()
  assert.deepEqual(main.selections, [selection('high')])
  assert.deepEqual(child.selections, [])
  host.emit('agent/disposed', { agent: main.agent })
  assert.deepEqual(main.selections, [selection('high'), selection('low')])
  await main.start(2)
  assert.equal(main.selections.length, 2)
})

test('task identity is stable across RPC redelivery and changes on a new real turn, not steer or retry', async t => {
  const { agent, mainTasks, calls, start, step, end, host } = setup(t)
  const rpc = id => userMessage(task, { source: { kind: 'user', rpcId: id } })
  await start(5, rpc('one'))
  const first = mainTasks.get(agent)
  assert.equal(first, stableTaskId('main', agent.id, 'rpc', 'one'))
  assert.equal(calls[0].taskId, first)
  const steer = rpc('steer')
  agent.steer(steer)
  await step(5, 2, [steer])
  assert.equal(mainTasks.get(agent), first)
  end(5)
  await start(6, userMessage('', { source: { kind: 'retry' }, content: [] }))
  assert.equal(mainTasks.get(agent), first)
  end(6)
  assert.equal(calls.length, 1)
  await start(7, rpc('one'))
  assert.equal(mainTasks.get(agent), first)
  end(7)
  await start(8, rpc('two'))
  assert.notEqual(mainTasks.get(agent), first)
  assert.equal(calls.at(-1).taskId, mainTasks.get(agent))
  end(8)
  const other = createAgent(host, { id: 'other' })
  host.emit('agent/created', { agent: other.agent })
  await other.start(1, rpc('one'))
  assert.notEqual(mainTasks.get(other.agent), first)
  await start(9, userMessage(task, { id: undefined }))
  const unique = mainTasks.get(agent)
  end(9)
  await start(10, userMessage(task, { id: undefined }))
  assert.notEqual(mainTasks.get(agent), unique)
})

test('follow, disabled and manual sessions still publish the main task for synthesis', async t => {
  for (const config of [{}, { mainEffort: 'follow' }, { mainEffort: 'max', enabled: false }]) {
    const { agent, start, calls, mainTasks, selections } = setup(t, { store: createStore(config) })
    const message = userMessage()
    await start(1, message)
    assert.equal(mainTasks.get(agent), stableTaskId('main', agent.id, 'message', message.id))
    assert.deepEqual(calls, [])
    assert.deepEqual(selections, [])
  }
  const { agent, start, calls, mainTasks } = setup(t)
  agent.model.select(selection('max'))
  await start()
  assert.ok(mainTasks.has(agent))
  assert.deepEqual(calls, [])
})

test('judgement uses the selected route, session, current revision, ledger and event sinks', async t => {
  const ledger = {}, recordEvent = () => {}, onJudge = () => {}
  const store = createStore({ mainEffort: 'max' })
  const { agent, start, calls, mainTasks, host, end } = setup(t, { store, ledger, recordEvent, onJudge, resolve: () => advice('max') })
  await start()
  const [input] = calls
  assert.equal(input.llm, host.ctx.llm)
  assert.equal(input.parent, agent)
  assert.equal(input.sessionId, agent.id)
  assert.equal(input.config, store.current())
  assert.deepEqual(input.route, { ...route, effort: 'max' })
  assert.equal(input.task, task)
  assert.ok(input.signal instanceof AbortSignal)
  assert.equal(input.taskId, mainTasks.get(agent))
  assert.equal(input.ledger, ledger)
  assert.equal(input.onJudge, onJudge)
  assert.equal(input.recordEvent, recordEvent)
  assert.equal(input.revision, 0)
  end()
  store.set({ mainEffort: 'high' })
  await start(2)
  assert.equal(calls[1].revision, 1)
  assert.notEqual(calls[1].taskId, input.taskId)
})

for (const [mode, effort] of [['dynamic', 'high'], ['default', undefined], ['max', 'max'], ['auto', 'auto']]) {
  test(`${mode} decides once at entry for later steps; single-step advice cannot leak`, async t => {
    const { agent, selections, store, calls, start, step, tool, end } = setup(t, {
      config: { mainEffort: mode, auto: { trigger: mode === 'dynamic' ? 'turn' : 'step' } },
      resolve: () => advice(effort),
    })
    const message = userMessage()
    assert.deepEqual(await start(1, message), selection('low'))
    assert.deepEqual(agent.model.current(), selection(effort))
    await step(1, 1, [message])
    await step(1, 2, [])
    end()
    assert.deepEqual(selections, [selection(effort), selection('low')])
    assert.equal(calls.length, 1)
    assert.deepEqual(await start(2), selection('low'))
    tool(1, 'edit', true, 2)
    assert.deepEqual(await step(2, 2), selection(effort))
    await step(2, 3, [userMessage('steer')])
    end(2)
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => call.route.effort === mode))
    assert.deepEqual(agent.model.current(), selection(effort))
    assert.equal(store.getSession(agent.id).mainEffort, mode)
  })
}

test('step uses one main budget, then one per admitted continuation, never retry, rejected or empty wakes', async t => {
  const prompts = [], keys = [], notes = []
  const llm = createLlm({ async prepareCall(config) {
    return { config, async *stream(request) {
      prompts.push(JSON.stringify([request.messages, request.system]))
      yield { type: 'text-delta', index: 0, text: ['high', 'max', 'low'][prompts.length - 1] }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  const ledger = { judgeOnce(key, run) { keys.push(key); return run() } }
  const { agent, mainTasks, step, tool, event, start, end, selections } = setup(t, {
    config: { mainEffort: 'dynamic', auto: { mode: 'model', trigger: 'step' } },
    host: createHost(llm), ledger, resolve: resolveEffort, autoUsage: { noteDecision: note => notes.push(note) },
  })
  const first = userMessage('Fix a typo')
  assert.deepEqual(await start(7, first), selection('low'))
  const id = mainTasks.get(agent)
  await step(7, 1, [userMessage('PRIVATE-DUPLICATE')])
  await step(7, 2)
  await step(7, 2, [userMessage('PRIVATE-REJECTED')], { reject: true })
  assert.deepEqual(keys.map(k => k.taskId), [id])
  tool(1, 'read', true, 7)
  tool(1, 'read', false, 7)
  assert.deepEqual(await step(7, 2), selection('high'))
  await step(7, 2, [userMessage('PRIVATE-RETRY')])
  event('tool/result', 7, 2, { message: { isError: false } })
  assert.deepEqual(await step(7, 3), selection('max'))
  end(7)
  assert.deepEqual(keys.map(k => k.taskId), [id, stableTaskId('main-step', id, 7, 2), stableTaskId('main-step', id, 7, 3)])
  assert.ok(keys.every(k => k.sessionId === agent.id))
  assert.equal(mainTasks.get(agent), id)
  assert.doesNotMatch(prompts.join(''), /PRIVATE/)
  assert.doesNotMatch(prompts[0], /Current step:/)
  assert.match(prompts[1], /Fix a typo/)
  assert.match(prompts[1], /Current step: 2; phase: tool-failure.*next step \(3\)/)
  assert.match(prompts[2], /Current step: 3; phase: working/)
  assert.deepEqual(notes.map(n => n.decisionStats.level), ['high', 'max', 'low'])
  assert.deepEqual(selections.map(s => s.reasoningEffort), ['high', 'max', 'low', 'high'])
})

test('adaptive checks real phase changes and steering, not repeated tools or unrelated receipts', async t => {
  const { agent, start, step, tool, event, calls, mainTasks, end } = setup(t, {
    config: { mainEffort: 'dynamic', auto: { trigger: 'adaptive' } },
  })
  await start()
  const id = mainTasks.get(agent)
  for (const [index, name] of ['read', 'edit', 'write', 'pwsh', 'pwsh'].entries()) {
    tool(index + 1, name)
    event('tool/result', 2, index + 1, { message: { isError: true } })
    event('tool/result', 1, index, { message: { isError: true } })
    await step(1, index + 2)
  }
  const steer = userMessage('Investigate the crash')
  agent.steer(steer)
  await step(1, 7, [steer, userMessage('ignored', { source: { kind: 'subagent' } })])
  await step(1, 8, [userMessage('Investigate the crash')])
  tool(8, 'pwsh', true)
  await step(1, 9)
  tool(9, 'pwsh')
  await step(1, 10)
  end()
  assert.deepEqual(calls.map(o => o.autoContext?.step), [undefined, 3, 5, 7, 9, 10])
  assert.deepEqual(calls.slice(1).map(o => o.autoContext.phase), ['editing', 'executing', 'executing', 'tool-failure', 'executing'])
  assert.equal(calls.at(-1).task, 'Investigate the crash')
  assert.equal(mainTasks.get(agent), id)
  assert.deepEqual(agent.model.current(), selection('high'))
})

test('real local Auto uses no external budget and restores a temporary phase effort', async t => {
  const notes = [], budgets = []
  const { agent, start, step, tool, end } = setup(t, {
    agentOptions: { current: selection('high') }, config: { mainEffort: 'dynamic', auto: { mode: 'local', trigger: 'adaptive' } },
    resolve: resolveEffort, ledger: { judgeOnce(key) { budgets.push(key) } },
    autoUsage: { noteDecision: note => notes.push(note) },
  })
  assert.deepEqual(await start(1, userMessage('Fix a typo')), selection('high'))
  tool(1, 'read', true)
  assert.deepEqual(await step(1, 2), selection('low'))
  assert.deepEqual(agent.model.current(), selection('high'))
  end()
  assert.deepEqual(agent.model.current(), selection('low'))
  assert.deepEqual(budgets, [])
  assert.deepEqual(notes.map(n => n.decisionStats.level), ['low', 'high'])
})

test('real main synthesis reuses the first judgement budget; its temporary effort and restore are internal', async t => {
  const prompts = []
  const host = createHost(createLlm({ async prepareCall(config) {
    return { config, async *stream(request) {
      prompts.push(request)
      yield { type: 'text-delta', index: 0, text: 'high' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }))
  const config = { mainEffort: 'dynamic', auto: { mode: 'model', trigger: 'turn' } }
  const ledger = createTaskLedger(host.ctx)
  t.after(() => ledger.close())
  const { start, step, tool, end, agent, mainTasks, store } = setup(t, { host, config, ledger, resolve: resolveEffort, isInternalSelection })
  await start()
  const mainId = mainTasks.get(agent)
  const options = { parent: agent, ctx: host.ctx, snapshot: config, mainTasks, ledger, taskText: 'synthesis' }
  const reuse = await applyMainSynthesisEffort({ ...options, mainEffort: 'dynamic' })
  assert.equal(reuse.info.status, 'unchanged')
  assert.equal(prompts.length, 1)
  tool(1)
  assert.deepEqual(await step(1, 2), selection('high'))
  const override = await applyMainSynthesisEffort({ ...options, mainEffort: 'max' })
  assert.equal(override.applied, true)
  assert.deepEqual(agent.model.current(), selection('max'))
  end()
  assert.deepEqual(agent.model.current(), selection('high'))
  assert.equal(mainTasks.get(agent), mainId)
  assert.equal(store.getSession(agent.id).mainEffort, 'dynamic')
  await start(2)
  assert.equal(prompts.length, 2)
  assert.notEqual(mainTasks.get(agent), mainId)
})

for (const reason of ['completed', 'aborted']) {
  test(`${reason} synthesis override does not make the pending task choice permanent`, async t => {
    const { host, start, step, tool, end, agent, mainTasks, store } = setup(t, { isInternalSelection })
    await start()
    const override = await applyMainSynthesisEffort({
      parent: agent, ctx: host.ctx, mainTasks, snapshot: store.effectiveConfig(agent.id), mainEffort: 'max',
    })
    assert.equal(override.applied, true)
    tool(1)
    assert.deepEqual(await step(1, 2), selection('max'))
    end(1, reason)
    await tick()
    assert.deepEqual(agent.model.current(), selection('low'))
    assert.equal(store.getSession(agent.id).mainEffort, 'dynamic')
  })
}

for (const reason of ['aborted', 'blocked', 'error', 'completed']) {
  test(`${reason} turn/end without stopping restores only unconsumed advice outside the append`, async t => {
    const { agent, start, step, event, store } = setup(t)
    await start()
    await step(1, 2, [userMessage('rejected')], { reject: true })
    event('turn/end', 1, 1, { reason: { kind: reason } })
    assert.deepEqual(agent.model.current(), selection('high'))
    await Promise.resolve()
    assert.deepEqual(agent.model.current(), selection('low'))
    assert.equal(store.getSession(agent.id).mainEffort, 'dynamic')
  })
}

for (const started of [false, true]) {
  test(`cancel ${started ? 'after step 2 starts' : 'during step 2 judging'} keeps only a consumed task choice`, async t => {
    const waiting = Promise.withResolvers(), verdict = Promise.withResolvers()
    const { host, agent, start, step, tool, end, controller, selections } = setup(t, {
      config: { mainEffort: 'dynamic', auto: { mode: 'model', trigger: 'step' } },
      resolve(input) {
        if (input.autoContext?.step !== 2) return advice('high')
        waiting.resolve(input.signal)
        return verdict.promise
      },
    })
    const starts = []
    t.after(host.ctx.on('session/event', (_, event) => {
      if (event.type === 'step/start') starts.push(event.data.step)
    }))
    assert.deepEqual(await start(), selection('low'))
    tool(1)
    const second = step(1, 2)
    const signal = await waiting.promise
    assert.deepEqual(starts, [1])
    if (!started) controller.abort()
    verdict.resolve(advice('max'))
    assert.deepEqual(await second, selection('high'))
    assert.deepEqual(starts, started ? [1, 2] : [1])
    if (started) controller.abort()
    assert.equal(signal.aborted, true)
    end(1, 'aborted')
    await tick()
    assert.deepEqual(agent.model.current(), selection(started ? 'high' : 'low'))
    assert.deepEqual(selections.map(s => s.reasoningEffort), started ? ['high', 'max', 'high'] : ['high', 'low'])
  })
}

for (const action of ['manual', 'session', 'preset', 'disable', 'abort', 'stop', 'disposed', 'lifetime', 'unmount']) {
  test(`pending task and later step decisions cannot override ${action}`, async t => {
    for (const pendingStep of [1, 3]) {
      const entered = Promise.withResolvers(), verdict = Promise.withResolvers()
      const { agent, start, step, tool, event, stop, store, base, host, controller, lifetime, dispose } = setup(t, {
        config: { mainEffort: 'dynamic', auto: { mode: 'model', trigger: 'step' } },
        resolve(input) {
          const index = input.autoContext?.step ?? 1
          if (index === pendingStep) { entered.resolve(input); return verdict.promise }
          return advice(index === 1 ? 'high' : 'max')
        },
      })
      let running = start()
      if (pendingStep === 3) {
        await running
        tool(1)
        await step(1, 2)
        tool(2)
        assert.deepEqual(agent.model.current(), selection('max'))
        running = step(1, 3)
      }
      const { signal } = await entered.promise
      const manual = { provider: 'other', model: 'new', reasoningEffort: 'max' }
      if (action === 'manual') agent.model.select(manual)
      if (action === 'session') store.setSession(agent.id, { mainEffort: 'max' })
      if (action === 'preset' || action === 'disable') {
        base.set(action === 'preset' ? { auto: { mode: 'local', trigger: 'adaptive' } } : { enabled: false })
        host.emit('loader/volatile-update')
      }
      if (action === 'abort') {
        controller.abort()
        event('turn/end', 1, pendingStep, { reason: { kind: 'aborted' } })
      }
      if (action === 'stop') stop()
      if (action === 'disposed') host.emit('agent/disposed', { agent })
      if (action === 'lifetime') lifetime.abort()
      if (action === 'unmount') dispose()
      assert.equal(signal.aborted, true)
      verdict.resolve(advice('max'))
      await running
      stop()
      assert.deepEqual(agent.model.current(), action === 'manual' ? manual : selection(pendingStep === 1 ? 'low' : 'high'))
      assert.equal(store.getSession(agent.id).mainEffort === 'follow', action === 'manual')
    }
  })
}

test('a manual selection matching the target during validation still takes over, including ABA', async t => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers()
  const host = createHost(createLlm({ async resolveCallConfig(config, signal) {
    entered.resolve(signal)
    await gate.promise
    return config
  } }))
  const { agent, start, calls, selections, store, end } = setup(t, { host })
  const pending = start()
  const validating = await entered.promise
  agent.model.select(selection('high'))
  assert.equal(validating.aborted, true)
  assert.equal(validating.reason.kind, 'manual')
  agent.model.select(selection('low'))
  gate.resolve()
  await pending
  end()
  await start(2)
  assert.equal(store.getSession(agent.id).mainEffort, 'follow')
  assert.equal(calls.length, 1)
  assert.deepEqual(selections, [selection('high'), selection('low')])
})

test('a user selection during downstream admission beats auto; internal choices and initial allocation do not stop it', async t => {
  let internal = false
  const { agent, start, calls, store, end } = setup(t, { agentOptions: { current: null }, isInternalSelection: () => internal })
  agent.model.select(selection('low'))
  agent.model.select(selection('low'))
  internal = true
  agent.model.select(selection('max'))
  agent.model.select(selection('low'))
  internal = false
  await start()
  assert.equal(calls.length, 1)
  end()
  const current = await start(2, userMessage(), { beforeAdmission: () => agent.model.select(selection('max')) })
  assert.deepEqual(current, selection('low'))
  assert.deepEqual(agent.model.current(), selection('max'))
  assert.equal(store.getSession(agent.id).mainEffort, 'follow')
  assert.equal(calls.length, 1)
})

test('manual selection after a temporary effort survives stopping, even when restored to the same target', async t => {
  const { agent, start, step, tool, end, store, selections } = setup(t, {
    config: { mainEffort: 'dynamic', auto: { trigger: 'step' } },
    resolve: ({ autoContext }) => advice(autoContext?.step ? 'max' : 'high'),
  })
  await start()
  tool(1)
  await step(1, 2)
  agent.model.select(selection('low'))
  agent.model.select(selection('max'))
  end()
  assert.deepEqual(selections.map(s => s.reasoningEffort), ['high', 'max', 'low', 'max'])
  assert.equal(store.getSession(agent.id).mainEffort, 'follow')
})

for (const consume of [true, false]) {
  test(`switching the menu during entry judging applies max for the next step (${consume ? 'consumed' : 'unused'})`, async t => {
    const entered = Promise.withResolvers(), verdict = Promise.withResolvers()
    const { agent, start, step, store, calls, tool, end, mainTasks, selections } = setup(t, {
      resolve(input) {
        if (input.route.effort === 'dynamic') { entered.resolve(input); return verdict.promise }
        return resolveEffort(input)
      },
    })
    const running = start()
    const old = await entered.promise
    store.setSession(agent.id, { mainEffort: 'max' })
    assert.equal(old.signal.aborted, true)
    const captured = await running
    assert.deepEqual(captured, selection('low'))
    verdict.resolve(advice('high'))
    assert.deepEqual(await step(1, 1, [userMessage('retry')], { captured }), selection('low'))
    assert.deepEqual(calls.map(c => c.route.effort), ['dynamic', 'max'])
    assert.ok(calls.every(call => call.taskId === mainTasks.get(agent)))
    assert.deepEqual(agent.model.current(), selection('max'))
    if (consume) {
      tool(1)
      assert.deepEqual(await step(1, 2), selection('max'))
    }
    end()
    assert.deepEqual(selections.map(s => s.reasoningEffort), consume ? ['max'] : ['max', 'low'])
    assert.equal(store.getSession(agent.id).mainEffort, 'max')
  })
}

test('a host manual choice during replacement menu validation wins over both pending choices', async t => {
  const entered = Promise.withResolvers(), validating = Promise.withResolvers(), gate = Promise.withResolvers()
  const host = createHost(createLlm({ async resolveCallConfig(config, signal) {
    validating.resolve(signal)
    await gate.promise
    return config
  } }))
  const { agent, start, store, end, selections } = setup(t, { host, resolve(input) {
    if (input.route.effort === 'dynamic') { entered.resolve(); return gate.promise }
    return advice('max')
  } })
  const running = start()
  await entered.promise
  store.setSession(agent.id, { mainEffort: 'max' })
  const signal = await validating.promise
  agent.model.select(selection('high'))
  assert.equal(signal.aborted, true)
  gate.resolve(advice('max'))
  assert.deepEqual(await running, selection('low'))
  end()
  assert.deepEqual(selections, [selection('high')])
  assert.equal(store.getSession(agent.id).mainEffort, 'follow')
})

test('session menu changes invalidate pending validation and ABA never revives an old decision', async t => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers()
  const host = createHost(createLlm({ async resolveCallConfig(config, signal) {
    entered.resolve(signal)
    await gate.promise
    return config
  } }))
  const { start, step, end, agent, store, selections, calls } = setup(t, { host })
  const pending = start()
  const signal = await entered.promise
  store.setSession(agent.id, { mainEffort: 'max' })
  store.setSession(agent.id, { mainEffort: 'dynamic' })
  assert.equal(signal.aborted, true)
  assert.equal(signal.reason.kind, 'superseded')
  gate.resolve()
  await pending
  await step(1, 1, [userMessage('retry')])
  end()
  assert.deepEqual(selections, [])
  await start(2)
  assert.deepEqual(selections, [selection('high')])
  assert.equal(calls.length, 2)
})

test('volatile updates ignore unrelated saves but never apply stale fixed or turn choices', async t => {
  for (const mainEffort of ['dynamic', 'max']) {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers()
    const { host, base, start, selections } = setup(t, {
      config: { mainEffort, auto: { trigger: 'turn' } },
      resolve(input) { entered.resolve(input.signal); return gate.promise },
    })
    const pending = start()
    const signal = await entered.promise
    base.set({ council: { enabled: true }, specialistsFirst: false })
    host.emit('loader/volatile-update')
    assert.equal(signal.aborted, false)
    base.set(mainEffort === 'max' ? { mainEffort: 'low' } : { auto: { trigger: 'turn', judgeModel: 'other' } })
    host.emit('loader/volatile-update')
    assert.equal(signal.aborted, true)
    gate.resolve(advice('max'))
    await pending
    assert.deepEqual(selections, [])
  }
})

test('a session change cancels only its own judgment, then re-enabling uses the new intent', async t => {
  const entered = [], gate = Promise.withResolvers()
  const a = setup(t, { resolve(input) { entered.push(input); return gate.promise } })
  const b = createAgent(a.host, { id: 'other' })
  a.host.emit('agent/created', { agent: b.agent })
  const running = Promise.all([a.start(), b.start()])
  await tick()
  assert.equal(entered.length, 2)
  a.store.setSession(a.agent.id, { enabled: false })
  assert.equal(entered[0].signal.aborted, true)
  assert.equal(entered[1].signal.aborted, false)
  gate.resolve(advice('high'))
  await running
  assert.deepEqual(a.selections, [])
  assert.deepEqual(b.selections, [selection('high')])
  a.end()
  a.store.setSession(a.agent.id, { enabled: true })
  await a.start(2)
  assert.equal(entered.length, 3)
  assert.equal(entered[2].route.effort, 'dynamic')
})

test('manual stops survive global tuning and toggles until the session explicitly selects effort', async t => {
  const a = setup(t, { resolve: input => advice(input.route.effort === 'dynamic' ? 'high' : input.route.effort) })
  const b = createAgent(a.host, { id: 'other' })
  a.host.emit('agent/created', { agent: b.agent })
  for (const { agent } of [a, b]) agent.model.select(selection('max'))
  a.base.set({ enabled: false, mainEffort: 'high', auto: { mode: 'local' } })
  a.host.emit('loader/volatile-update')
  a.store.setSession(a.agent.id, { mainEffort: 'high' })
  await a.start()
  assert.equal(a.calls.length, 0)
  a.end()
  a.base.set({ enabled: true })
  a.host.emit('loader/volatile-update')
  await a.start(2)
  await b.start()
  assert.deepEqual(a.calls.map(c => [c.sessionId, c.route.effort]), [[a.agent.id, 'high']])
  assert.equal(a.store.getSession(b.agent.id).mainEffort, 'follow')
  b.end()
  a.store.setSession(b.agent.id, { enabled: false })
  a.store.setSession(b.agent.id, { enabled: true })
  await b.start(2)
  assert.equal(a.calls.length, 1)
  assert.deepEqual(b.selections, [selection('max')])
  b.end(2)
  a.store.setSession(b.agent.id, { mainEffort: 'dynamic' })
  await b.start(3)
  assert.equal(a.calls.at(-1).sessionId, b.agent.id)
  assert.equal(a.calls.at(-1).route.effort, 'dynamic')
})

test('global-only stores resume manual stops only after an enable or effort change', async t => {
  const store = createStore({ mainEffort: 'dynamic' })
  const { agent, start, calls, end } = setup(t, { store })
  store.set({ mainEffort: 'max' })
  agent.model.select(selection('high'))
  store.set({ auto: { timeoutMs: 500 }, council: { enabled: true } })
  await start()
  assert.equal(calls.length, 0)
  end()
  store.set({ mainEffort: 'low' })
  await start(2)
  assert.equal(calls.at(-1).route.effort, 'low')
})

test('session-only settings follow by default, allow explicit Auto and tear down idempotently', async t => {
  let subscriber, unsubscribed = 0
  const config = { enabled: true }
  const store = {
    effectiveConfig: () => config,
    subscribeSession(fn) { subscriber = fn; return () => { unsubscribed++ } },
  }
  const { agent, start, calls, selections, end, dispose } = setup(t, { store })
  await start()
  end()
  assert.deepEqual(calls, [])
  assert.deepEqual(selections, [])
  config.mainEffort = 'dynamic'
  subscriber(agent.id, config, { mainEffort: 'dynamic' })
  await start(2)
  end(2)
  assert.equal(calls[0].route.effort, 'dynamic')
  config.mainEffort = 'follow'
  subscriber(agent.id, config, { mainEffort: 'follow' })
  await start(3)
  assert.equal(calls.length, 1)
  dispose()
  dispose()
  assert.equal(unsubscribed, 1)
})

test('menu validation uses the current model, adapter-specific effort ids and active agent lifetime', async t => {
  const host = createHost(createLlm({ async resolveCallConfig(config) {
    if (config.reasoningEffort === 'medium') throw new Error('unavailable')
    if (config.reasoningEffort === 'auto') throw Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
    return config
  } }))
  const store = createSessionSettings(createStore({ mainEffort: 'dynamic' }))
  const dispose = mountMainEffort(host.ctx, store)
  t.after(dispose)
  const { agent } = createAgent(host)
  assert.equal(await store.validateMainEffort(agent.id, 'high'), 'pending')
  host.emit('agent/created', { agent })
  for (const value of ['high', 'ultra-native', 'dynamic', 'follow', 'default']) {
    assert.equal(await store.validateMainEffort(agent.id, value), 'supported')
  }
  assert.equal(await store.validateMainEffort(agent.id, 'auto'), 'unsupported')
  assert.equal(await store.validateMainEffort(agent.id, 'medium'), 'unavailable')
  dispose()
  assert.equal(await store.validateMainEffort(agent.id, 'high'), 'unavailable')
})

test('failed or invalid judgments and failed commits never affect host admission or choose fallback', async t => {
  for (const variant of ['throw', 'reject', 'catalog', 'invalid', 'route', 'validate', 'commit']) {
    const host = createHost(createLlm({
      async isModelInCatalog() { return variant !== 'catalog' },
      async resolveCallConfig(config) { if (variant === 'validate') throw new Error('failed'); return config },
    }))
    const { agent, store, start, end, selections, delivered } = setup(t, { host, resolve() {
      if (variant === 'throw') throw new Error('judge failed')
      if (variant === 'reject') return Promise.reject(new Error('judge failed'))
      if (variant === 'invalid') return { selection: {} }
      if (variant === 'route') return { selection: { ...selection('max'), model: 'different' } }
      return advice('max')
    } })
    if (variant === 'commit') agent.model.select = () => { throw new Error('cannot append') }
    store.setSession(agent.id, { mainEffort: 'max' })
    store.reportEffortStatus(agent.id, 'max', 'pending')
    const message = userMessage()
    assert.deepEqual(await start(1, message), selection('low'))
    end()
    assert.deepEqual(delivered, [{ kind: 'followup', message }])
    assert.deepEqual(selections, [])
    assert.equal(store.effortStatusOf(agent.id), 'failed', variant)
    store.setSession(agent.id, { mainEffort: 'dynamic' })
    assert.equal(store.effortStatusOf(agent.id), undefined)
  }
})

test('fixed effort revalidates even when unchanged and successful validation clears pending status', async t => {
  const { agent, store, start, end, calls, selections } = setup(t, { config: { mainEffort: 'low' }, resolve: () => advice('low') })
  store.reportEffortStatus(agent.id, 'low', 'pending')
  assert.equal(store.effortStatusOf(agent.id), 'pending')
  await start()
  assert.equal(store.effortStatusOf(agent.id), undefined)
  end()
  await start(2)
  assert.equal(calls.length, 2)
  assert.deepEqual(selections, [])
})

test('timeout releases an uncooperative resolver and does not cut off dynamic fallback grace', async t => {
  const stalled = setup(t, {
    config: { mainEffort: 'max', auto: { timeoutMs: 25 } }, resolve: () => new Promise(() => {}),
  })
  assert.deepEqual(await stalled.start(), selection('low'))
  assert.equal(stalled.calls[0].signal.reason.kind, 'timeout')
  assert.equal(stalled.store.effortStatusOf(stalled.agent.id), 'failed')
  assert.deepEqual(stalled.selections, [])
  const fallback = setup(t, {
    config: { mainEffort: 'dynamic', auto: { timeoutMs: 100 } },
    resolve: () => new Promise(resolve => setTimeout(() => resolve(advice('high')), 125)),
  })
  await fallback.start()
  assert.equal(fallback.calls[0].signal.aborted, false)
  assert.deepEqual(fallback.selections, [selection('high')])
})

test('short follow-ups remember the successful advice and summary, not the entry request or an independent small question', async t => {
  const { start, calls, end, agent } = setup(t, { resolve: input => advice(input.task === '顺便问几点了' ? 'low' : 'high') })
  await start()
  assert.equal(calls[0].autoContext, undefined)
  end()
  assert.deepEqual(agent.model.current(), selection('low'))
  await start(2, userMessage('继续'))
  end(2)
  await start(3, userMessage('顺便问几点了'))
  end(3)
  await start(4, userMessage('继续'))
  for (const call of calls.slice(1)) assert.deepEqual(call.autoContext, { previousEffort: 'high', previousSummary: task })
})

test('a model-default decision clears the previous task effort without losing its sanitized summary', async t => {
  const { start, end, calls } = setup(t, { resolve: input => advice(input.task === task ? 'high' : undefined) })
  await start()
  end()
  const password = 'hunter2-very-secret', token = 'sk-abcdefghijklmnop123456'
  await start(2, userMessage(`Use token=${password} and api_key=${token} to fix the login retry bug.`))
  end(2)
  await start(3, userMessage('继续'))
  const context = calls[2].autoContext
  assert.equal(context.previousEffort, undefined)
  assert.match(context.previousSummary, /fix the login retry bug/)
  assert.ok(!JSON.stringify(context).includes(password))
  assert.ok(!JSON.stringify(context).includes(token))
})

test('model task card captures bounded assistant text and the original task budget once per eligible turn', async t => {
  const cards = [], recordEvent = () => {}, onJudge = () => {}
  const { agent, start, step, tool, assistant, calls, event, end, host, mainTasks } = setup(t, {
    config: { ...cardConfig, auto: { ...cardConfig.auto, trigger: 'step' } }, recordEvent, onJudge,
    updateTaskCard(input) { cards.push(input); return 'card-v1' },
  })
  await start()
  assistant('Part one.')
  tool(1)
  await step(1, 2)
  assistant('X'.repeat(750), 1, 2)
  assert.deepEqual(cards, [])
  end()
  event('turn/end', 1, 2, { reason: { kind: 'completed' } })
  await tick()
  assert.equal(cards.length, 1)
  const [card] = cards
  assert.equal(card.llm, host.ctx.llm)
  assert.deepEqual(card.route, route)
  assert.equal(card.config, calls[0].config)
  assert.equal(card.task, task)
  assert.equal(card.taskId, mainTasks.get(agent))
  assert.equal(card.sessionId, agent.id)
  assert.equal(card.revision, calls[0].revision)
  assert.equal(card.assistant, 'Part one.\n' + 'X'.repeat(590))
  assert.equal(card.onJudge, onJudge)
  assert.equal(card.recordEvent, recordEvent)
  assert.equal(card.previousCard, undefined)
  assert.ok(card.signal instanceof AbortSignal)
  await start(2, userMessage('顺便问几点了'))
  end(2)
  await start(3, userMessage('继续'))
  end(3)
  await tick()
  assert.deepEqual(cards.map(c => c.task), [task, '继续'])
  assert.equal(cards[1].previousCard, 'card-v1')
  assert.deepEqual(calls.at(-1).autoContext, { previousEffort: 'high', previousSummary: task, taskCard: 'card-v1' })
})

test('the default task card updater records the short follow-up skip without starting a model call', async t => {
  const events = [], requests = []
  const { start, end } = setup(t, {
    config: cardConfig, recordEvent: event => events.push(event),
    host: createHost(createLlm({ prepareCall(config) { requests.push(config) } })),
  })
  await start(1, userMessage('继续'))
  end()
  await tick()
  assert.deepEqual(events.map(e => [e.type, e.reason]), [['auto.card.skipped', 'follow-up']])
  assert.deepEqual(requests, [])
})

test('task cards stay off by default, outside dynamic model mode, on abort and disable', async t => {
  const cards = []
  for (const config of [
    { mainEffort: 'dynamic', auto: { mode: 'model' } },
    { mainEffort: 'dynamic', auto: { mode: 'local', taskCard: true } },
    { ...cardConfig, mainEffort: 'max' },
  ]) {
    const { start, end } = setup(t, { config, updateTaskCard: input => cards.push(input) })
    await start()
    end()
  }
  const { start, end, base, host } = setup(t, { config: cardConfig, updateTaskCard: input => cards.push(input) })
  await start()
  end(1, 'aborted')
  await start(2)
  base.set({ enabled: false })
  host.emit('loader/volatile-update')
  end(2)
  await tick()
  assert.deepEqual(cards, [])
})

test('failed or empty card updates preserve a bounded previous card; other sessions have independent context', async t => {
  const cards = []
  const a = setup(t, { config: cardConfig, updateTaskCard(input) {
    cards.push(input)
    if (cards.length === 1) return 'X'.repeat(200)
    if (cards.length === 2) throw new Error('failed')
    if (cards.length === 3) return '  '
    return 'other'
  } })
  const b = createAgent(a.host, { id: 'other' })
  a.host.emit('agent/created', { agent: b.agent })
  for (let turn = 1; turn <= 3; turn++) {
    await a.start(turn)
    a.end(turn)
    await tick()
  }
  await b.start()
  assert.equal(a.calls.at(-1).autoContext, undefined)
  b.end()
  await tick()
  const bounded = 'X'.repeat(119) + '…'
  assert.deepEqual(cards.map(c => c.previousCard), [undefined, bounded, bounded, undefined])
  await a.start(4)
  assert.equal(a.calls.at(-1).autoContext.taskCard, bounded)
  await b.start(2)
  assert.equal(a.calls.at(-1).autoContext.taskCard, 'other')
})

for (const action of ['new task', 'manual', 'disable', 'preset', 'abort', 'lifetime', 'dispose']) {
  test(`a stale task card cannot complete after ${action}`, async t => {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    const { start, end, event, agent, store, calls, lifetime, dispose, base, host } = setup(t, {
      config: cardConfig, updateTaskCard(input) { entered.resolve(input.signal); return gate.promise },
    })
    await start()
    end()
    const signal = await entered.promise
    if (action === 'new task') await start(2)
    if (action === 'manual') agent.model.select(selection('max'))
    if (action === 'disable') store.setSession(agent.id, { enabled: false })
    if (action === 'preset') {
      base.set({ auto: { ...cardConfig.auto, judgeModel: 'another' } })
      host.emit('loader/volatile-update')
    }
    if (action === 'abort') event('turn/end', 2, 1, { reason: { kind: 'aborted' } })
    if (action === 'lifetime') lifetime.abort()
    if (action === 'dispose') dispose()
    assert.equal(signal.aborted, true)
    gate.resolve('late card')
    await tick()
    if (action === 'dispose' || action === 'lifetime') return
    store.setSession(agent.id, { enabled: true })
    store.setSession(agent.id, { mainEffort: 'dynamic' })
    await start(3, userMessage('继续'))
    const context = calls.at(-1).autoContext
    assert.equal(context?.taskCard, undefined)
    assert.equal(context?.previousSummary, task)
    if (['manual', 'disable', 'abort'].includes(action)) assert.equal(context?.previousEffort, undefined)
  })
}

test('suggestion statistics count completed dynamic advice once, including unchanged choices, never retry or stream traffic', async t => {
  const host = createHost()
  const tracker = createAutoDecisionTracker(host.ctx)
  t.after(tracker.dispose)
  const stats = { source: 'local', level: 'low', at: 123 }
  const notes = []
  const { start, step, agent, end, calls } = setup(t, {
    host, resolve: () => ({ ...advice('low'), decisionStats: stats }),
    autoUsage: { noteDecision(note) { notes.push(note); tracker.noteDecision(note) } },
  })
  await start()
  await step(1, 1, [userMessage()])
  end()
  host.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1, step: 1 } })
  await start(2, userMessage('', { source: { kind: 'retry' } }))
  end(2)
  agent.model.select(selection('high'))
  await start(3)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].includeDecisionCode, true)
  assert.deepEqual(notes, [{ sessionId: agent.id, decisionStats: stats }])
  assert.equal(notes[0].decisionStats, stats)
  assert.deepEqual(tracker.report(agent.id).decisionSummary, [{ source: 'local', level: 'low', count: 1, lastAt: 123 }])
})

test('a valid dynamic suggestion counts even if validation fails; missing stats, invalid and failed decisions do not', async t => {
  const notes = []
  const stats = { source: 'model', level: 'high', at: 123 }
  const host = createHost(createLlm({ async resolveCallConfig() { throw new Error('adapter failed') } }))
  const results = [{ ...advice('high'), decisionStats: stats }, advice('high'), { selection: {}, decisionStats: stats }]
  const { start, end, agent, selections } = setup(t, {
    host, autoUsage: { noteDecision: info => notes.push(info) },
    resolve() { if (!results.length) throw new Error('failed'); return results.shift() },
  })
  for (let turn = 1; turn <= 4; turn++) {
    await start(turn)
    end(turn)
  }
  assert.deepEqual(notes, [{ sessionId: agent.id, decisionStats: stats }])
  assert.deepEqual(selections, [])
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
