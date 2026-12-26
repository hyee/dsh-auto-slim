import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyMainSynthesisEffort,
  captureMainSelectionBaseline,
  isInternalSelection,
} from '../lib/synthesis-effort.js'
import { isInternalSelection as exportedInternalSelection } from '../lib/council.js'
import { createAutoDecisionTracker } from '../lib/auto-decision-tracker.js'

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
  exposeDeprecatedReads = true,
} = {}) {
  const initial = { ...selection }
  let current = { ...selection }
  let publishing = false
  const events = []
  const selectCalls = []
  const deprecatedReads = { snapshotEvents: 0, eventAt: 0, ownEvents: 0 }
  const session = {
    id,
    seq: 0,
    currentBatchPublication: undefined,
    async readEvents(fromSeq = 0, toSeqExclusive = session.seq) {
      return events.slice(Number(fromSeq), Number(toSeqExclusive))
    },
  }
  if (exposeDeprecatedReads) {
    session.snapshotEvents = (fromSeq = 0) => {
      deprecatedReads.snapshotEvents += 1
      return events.slice(Number(fromSeq))
    }
    session.eventAt = (seq) => {
      deprecatedReads.eventAt += 1
      return events[Number(seq)]
    }
    session.ownEvents = () => {
      deprecatedReads.ownEvents += 1
      return events.slice()
    }
  }
  const publish = (event) => {
    session.currentBatchPublication = event
    try {
      bus.emit('session/event', session, event)
    } finally {
      session.currentBatchPublication = undefined
    }
  }
  const append = (type, data) => {
    const event = { type, seq: session.seq, data }
    events.push(event)
    session.seq += 1
    return event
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
        publish(append('model/selection', { ...candidate }))
      },
    },
  }
  return {
    agent,
    session,
    events,
    selectCalls,
    deprecatedReads,
    get current() {
      return { ...current }
    },
    userSelect(next) {
      agent.model.select(next)
    },
    appendEvent(type, data = {}) {
      const event = append(type, data)
      publish(event)
      return event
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
      const event = append('turn/end', { reason: { kind: reason } })
      publishing = true
      try {
        publish(event)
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

test('real Auto tracker records the synthesis request without counting a second main task', async t => {
  const env = makeEnv()
  const tracker = createAutoDecisionTracker(env.ctx)
  t.after(tracker.dispose)
  const task = { scope: 'main', sessionId: env.parent.session.id, taskId: 'existing-task', reason: 'local' }
  const baseline = env.parent.model.current()
  tracker.noteDecision({ ...task, selection: baseline })
  const release = tracker.bindSession(task.sessionId, { ...task, selection: baseline, agent: env.parent })
  t.after(release)
  env.parent.session.requestHeader = () => ({ config: env.parent.model.current() })
  const fire = (attemptId, agent = env.parent) => env.bus.emit('agent/assistant-stream', {
    agent, frame: { type: 'start', attemptId, turn: 1, step: 1 },
  })
  fire('main')
  const result = await apply(env, { mainEffort: 'dynamic', mainTasks: new WeakMap([[env.parent, task.taskId]]),
    autoUsage: tracker, resolveEffort: async () => ({ selection: { ...baseline, reasoningEffort: 'high' }, reasonCode: 'local' }) })
  assert.equal(result.applied, true)
  fire('stale-instance', { session: env.parent.session })
  fire('synthesis')
  env.fake.turnStopping()
  fire('restored')
  const auto = tracker.report(task.sessionId)
  assert.equal(auto.logicalTasks, 1)
  assert.equal(auto.matchedRequests, 3)
  assert.deepEqual(auto.byDecisionEffort.map(row => row.effort), ['low'])
  assert.deepEqual(auto.bySynthesisEffort.map(row => row.effort), ['high'])
  assert.deepEqual(auto.recentRequests.map(row => row.phase), [undefined, 'synthesis', undefined])
})

async function apply(env, {
  mainEffort = 'high',
  baseline = captureMainSelectionBaseline(env.parent),
  snapshot = { auto: { mode: 'local' } },
  taskText = 'Synthesize the council answer.',
  signal = undefined,
  mainTasks = undefined,
  autoUsage = undefined,
  resolveEffort = undefined,
} = {}) {
  return applyMainSynthesisEffort({
    ctx: env.ctx,
    parent: env.parent,
    signal,
    snapshot,
    llm: env.llm,
    mainEffort,
    baseline,
    taskText,
    ...(mainTasks === undefined ? {} : { mainTasks }),
    ...(autoUsage === undefined ? {} : { autoUsage }),
    ...(resolveEffort === undefined ? {} : { resolveEffort }),
  })
}

function createAutoUsageStub() {
  const calls = { trigger: [], noteDecision: [], bindSession: [], markIncomplete: [] }
  const bindings = new Map()
  const snapshot = binding => binding === undefined
    ? undefined
    : {
        sessionId: binding.sessionId,
        taskId: binding.taskId,
        scope: binding.scope,
        phase: binding.phase,
        reason: binding.reason,
        selection: binding.selection,
      }
  return {
    calls,
    trigger(info) {
      calls.trigger.push({ ...info })
    },
    noteDecision(info) {
      calls.noteDecision.push({ ...info })
    },
    bindSession(requestSessionId, info) {
      calls.bindSession.push({ requestSessionId, ...info })
      const binding = { ...info, released: false, previous: bindings.get(requestSessionId) }
      bindings.set(requestSessionId, binding)
      return () => {
        binding.released = true
        if (bindings.get(requestSessionId) !== binding) return
        let previous = binding.previous
        while (previous?.released) previous = previous.previous
        if (previous === undefined) bindings.delete(requestSessionId)
        else bindings.set(requestSessionId, previous)
      }
    },
    markIncomplete(sessionId) {
      calls.markIncomplete.push(sessionId)
    },
    active(requestSessionId) {
      return snapshot(bindings.get(requestSessionId))
    },
  }
}

function withMainTask(env, id = 'main-task-1') {
  const mainTasks = new WeakMap()
  mainTasks.set(env.parent, id)
  return mainTasks
}

function resolveEffortWith(calls, effect, { reasonCode = 'judge', effort = 'high' } = {}) {
  return async (options) => {
    calls.push(options)
    if (typeof effect === 'function') await effect(options)
    return {
      selection: {
        provider: options.route.provider,
        model: options.route.model,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      },
      ...(reasonCode === undefined ? {} : { reasonCode }),
    }
  }
}

const NO_DEPRECATED_READS = { snapshotEvents: 0, eventAt: 0, ownEvents: 0 }

test('council.js re-exports the exact isInternalSelection function', () => {
  assert.equal(exportedInternalSelection, isInternalSelection)
  assert.equal(isInternalSelection(undefined), false)
  assert.equal(isInternalSelection({}), false)
})

test('internal selection covers apply and restore, but never a user selection', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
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
    const env = makeEnv({ exposeDeprecatedReads: false })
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
    const env = makeEnv({ exposeDeprecatedReads: false })
    const result = await apply(env)
    assert.equal(result.applied, true)
    assert.equal(isInternalSelection(env.parent), true)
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
  const env = makeEnv({ publishingGuard: true, exposeDeprecatedReads: false })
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
  const env = makeEnv({ exposeDeprecatedReads: false })
  const first = await apply(env)
  assert.equal(first.applied, true)
  assert.equal(isInternalSelection(env.parent), true)
  const second = await apply(env, { mainEffort: 'medium' })
  assert.equal(second.applied, false)
  assert.equal(second.info.code, 'EFFORT_ALREADY_ACTIVE')
  assert.equal(env.fake.selectCalls.length, 1)
  env.fake.turnStopping()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(isInternalSelection(env.parent), true)
  const third = await apply(env, { mainEffort: 'medium' })
  assert.equal(third.applied, true)
  assert.equal(isInternalSelection(env.parent), true)
  env.fake.turnStopping()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(env.bus.total(), 0)
})

test('deprecated session reads stay unused across apply, restore, and external selections', async () => {
  const env = makeEnv()
  const baseline = captureMainSelectionBaseline(env.parent)
  const result = await apply(env, { baseline })
  assert.equal(result.applied, true)
  assert.equal(isInternalSelection(env.parent), true)
  env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
  assert.equal(isInternalSelection(env.parent), false)
  env.fake.turnStopping()
  assert.equal(isInternalSelection(env.parent), false)
  assert.deepEqual(env.fake.deprecatedReads, NO_DEPRECATED_READS)
  assert.equal(env.bus.total(), 0)
})

test('public selection history drives the baseline check: unrelated events are ignored while ABA is detected', async () => {
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const baseline = captureMainSelectionBaseline(env.parent)
    env.fake.appendEvent('turn/start', { reason: 'unrelated' })
    const result = await apply(env, { baseline })
    assert.equal(result.applied, true)
    assert.deepEqual(env.fake.selectCalls.map(call => call.reasoningEffort), ['high'])
    assert.equal(isInternalSelection(env.parent), true)
    env.fake.turnStopping()
    assert.equal(env.fake.current.reasoningEffort, 'low')
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const baseline = captureMainSelectionBaseline(env.parent)
    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
    const result = await apply(env, { baseline })
    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'EXTERNAL_SELECTION_CHANGED')
    assert.equal(env.fake.selectCalls.length, 2)
    assert.equal(isInternalSelection(env.parent), false)
    assert.equal(env.bus.total(), 0)
  }
})

test('external selection while synthesis effort is resolving wins, including ABA back to the baseline', async () => {
  let startedResolve
  const started = new Promise(resolve => { startedResolve = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const env = makeEnv({
    exposeDeprecatedReads: false,
    llm: {
      async resolve(config) {
        startedResolve()
        await gate
        return { ...config }
      },
    },
  })
  const pending = apply(env)
  await started
  env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
  env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
  release()
  const result = await pending
  assert.equal(result.applied, false)
  assert.equal(result.info.code, 'EXTERNAL_SELECTION_CHANGED')
  assert.equal(env.fake.selectCalls.length, 2)
  assert.equal(isInternalSelection(env.parent), false)
  assert.equal(env.bus.total(), 0)
})

test('an aborted signal during public history reads stops before selecting and leaks no listeners', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const env = makeEnv({ exposeDeprecatedReads: false })
  let readCalls = 0
  const readEvents = env.fake.session.readEvents
  env.fake.session.readEvents = async (fromSeq, toSeqExclusive) => {
    readCalls += 1
    await gate
    return readEvents(fromSeq, toSeqExclusive)
  }
  const controller = new AbortController()
  const pending = apply(env, { signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  release()
  const result = await pending
  assert.equal(result.aborted, true)
  assert.equal(result.applied, false)
  assert.equal(readCalls, 1)
  assert.equal(env.fake.selectCalls.length, 0)
  assert.equal(isInternalSelection(env.parent), false)
  assert.equal(env.bus.total(), 0)
})

test('cancellation during the listener-backed verification read removes listeners before commit', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const env = makeEnv({ exposeDeprecatedReads: false })
  let readCalls = 0
  const readEvents = env.fake.session.readEvents
  env.fake.session.readEvents = async (fromSeq, toSeqExclusive) => {
    readCalls += 1
    if (readCalls === 2) await gate
    return readEvents(fromSeq, toSeqExclusive)
  }
  const controller = new AbortController()
  const pending = apply(env, { signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readCalls, 2)
  assert.equal(env.bus.total(), 3)
  controller.abort()
  release()
  const result = await pending
  assert.equal(result.aborted, true)
  assert.equal(result.applied, false)
  assert.equal(env.fake.selectCalls.length, 0)
  assert.equal(isInternalSelection(env.parent), false)
  assert.equal(env.bus.total(), 0)
})

test('turn-stopping during the final history read cancels the apply and leaves no override', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const env = makeEnv({ exposeDeprecatedReads: false })
  let readCalls = 0
  const readEvents = env.fake.session.readEvents
  env.fake.session.readEvents = async (fromSeq, toSeqExclusive) => {
    readCalls += 1
    if (readCalls === 2) await gate
    return readEvents(fromSeq, toSeqExclusive)
  }
  const pending = apply(env)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readCalls, 2)
  assert.equal(env.bus.total(), 3)
  env.fake.turnStopping()
  assert.equal(env.bus.total(), 0)
  release()
  const result = await pending
  assert.equal(result.applied, false)
  assert.equal(result.aborted, false)
  assert.equal(result.info.code, 'TURN_ENDED')
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(env.fake.selectCalls.length, 0)
  assert.equal(isInternalSelection(env.parent), false)
  assert.equal(env.bus.total(), 0)

  env.fake.session.readEvents = readEvents
  const retry = await apply(env)
  assert.equal(retry.applied, true)
  env.fake.turnStopping()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(env.bus.total(), 0)
})

test('failed history reads fail closed on ABA via the event cursor; rejected selects release all listeners', async () => {
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    env.fake.session.readEvents = async () => {
      const error = new Error('session history is unavailable')
      error.code = 'HISTORY_UNAVAILABLE'
      throw error
    }
    const baseline = captureMainSelectionBaseline(env.parent)
    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
    const result = await apply(env, { baseline })
    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'EXTERNAL_SELECTION_CHANGED')
    assert.equal(isInternalSelection(env.parent), false)
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const select = env.parent.model.select
    env.parent.model.select = (candidate) => {
      if (candidate.reasoningEffort === 'high') {
        const error = new Error('host rejected the temporary selection')
        error.code = 'SELECT_REJECTED'
        throw error
      }
      return select(candidate)
    }
    const result = await apply(env)
    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'EFFORT_APPLY_FAILED')
    assert.match(result.info.message, /host rejected the temporary selection/)
    assert.equal(isInternalSelection(env.parent), false)
    assert.equal(env.bus.total(), 0)
  }
})

test('isInternalSelection classifies published selections regardless of listener order', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
  const flags = []
  const off = env.bus.on('session/event', (session, event) => {
    if (session === env.fake.session && event.type === 'model/selection') {
      flags.push(isInternalSelection(env.parent))
    }
  })
  const result = await apply(env)
  assert.equal(result.applied, true)
  env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
  env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'high' })
  env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
  env.fake.turnStopping()
  assert.deepEqual(flags, [true, false, false, false])
  assert.deepEqual(
    env.fake.selectCalls.map(call => call.reasoningEffort),
    ['high', 'medium', 'high', 'low'],
  )
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(isInternalSelection(env.parent), false)
  off()
  assert.equal(env.bus.total(), 0)
})

test('main synthesis reuses the main task id and forwards ledger, recordEvent and revision', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
  const snapshot = { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 1000 } }
  const ledger = { name: 'synthesis-ledger' }
  const events = []
  const recordEvent = event => events.push(event)
  const mainTasks = new WeakMap()
  mainTasks.set(env.parent, 'main-task-1')
  const calls = []
  const resolveEffort = async (options) => {
    calls.push(options)
    return {
      selection: {
        provider: options.route.provider,
        model: options.route.model,
        reasoningEffort: 'high',
      },
    }
  }

  const result = await applyMainSynthesisEffort({
    ctx: env.ctx,
    parent: env.parent,
    snapshot,
    llm: env.llm,
    mainEffort: 'dynamic',
    baseline: captureMainSelectionBaseline(env.parent),
    taskText: 'choose a synthesis tier',
    mainTasks,
    ledger,
    recordEvent,
    revision: 7,
    resolveEffort,
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].taskId, 'main-task-1')
  assert.equal(calls[0].ledger, ledger)
  assert.equal(calls[0].recordEvent, recordEvent)
  assert.equal(calls[0].revision, 7)
  assert.equal(calls[0].config, snapshot, 'an available main task id keeps the frozen snapshot unchanged')
  assert.equal(result.applied, true)
  assert.deepEqual(env.fake.current, {
    provider: 'p',
    model: 'parent-model',
    reasoningEffort: 'high',
  })
  env.fake.turnStopping()
  assert.deepEqual(env.fake.current, {
    provider: 'p',
    model: 'parent-model',
    reasoningEffort: 'low',
  })
  assert.equal(events.length, 0, 'the synthesis effort resolver owns event recording')
  assert.equal(env.bus.total(), 0)
})

test('main synthesis without a verified main task id resolves locally and opens no judge budget', async () => {
  for (const mainTasks of [undefined, new WeakMap()]) {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const snapshot = { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 1000 } }
    const calls = []
    const resolveEffort = async (options) => {
      calls.push(options)
      return {
        selection: {
          provider: options.route.provider,
          model: options.route.model,
          reasoningEffort: 'high',
        },
      }
    }

    const result = await applyMainSynthesisEffort({
      ctx: env.ctx,
      parent: env.parent,
      snapshot,
      llm: env.llm,
      mainEffort: 'dynamic',
      baseline: captureMainSelectionBaseline(env.parent),
      taskText: 'choose a synthesis tier',
      mainTasks,
      resolveEffort,
    })

    assert.equal(calls.length, 1)
    assert.equal(calls[0].taskId, undefined)
    assert.notEqual(calls[0].config, snapshot, 'the local-only decision must use a copy')
    assert.equal(calls[0].config.auto.mode, 'local')
    assert.equal(calls[0].config.auto.judgeModel, 'model')
    assert.equal(snapshot.auto.mode, 'model', 'the frozen snapshot must not be mutated')
    assert.equal(result.applied, true)
    env.fake.turnStopping()
  }
})

test('dynamic main synthesis without a main task id never calls the judge model', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
  let prepareCalls = 0
  env.llm.resolveModelInfo = async (provider, model) => ({
    provider,
    id: model,
    name: model,
    reasoning: { efforts: ['low', 'high', 'max'].map(id => ({ id, name: id })) },
  })
  env.llm.prepareCall = async () => {
    prepareCalls += 1
    throw new Error('the judge must not be called without a verified main task id')
  }
  const snapshot = { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 1000 } }

  const result = await applyMainSynthesisEffort({
    ctx: env.ctx,
    parent: env.parent,
    snapshot,
    llm: env.llm,
    mainEffort: 'dynamic',
    baseline: captureMainSelectionBaseline(env.parent),
    taskText: 'Redesign the architecture and root cause the failure',
    mainTasks: new WeakMap(),
  })

  assert.equal(prepareCalls, 0, 'no new judgement budget may be opened for main synthesis')
  assert.equal(result.aborted, false)
  assert.equal(result.applied, true, 'the local rule should choose the supported max tier')
  assert.deepEqual(env.fake.current, {
    provider: 'p',
    model: 'parent-model',
    reasoningEffort: 'max',
  })
  env.fake.turnStopping()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.equal(env.bus.total(), 0)
})

test('dynamic synthesis registers on the verified main task and overlays the main Auto binding', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
  const auto = createAutoUsageStub()
  const mainTasks = withMainTask(env)
  const info = { sessionId: 'main-1', taskId: 'main-task-1', scope: 'main', phase: 'synthesis' }
  const stopMain = auto.bindSession('main-1', {
    sessionId: 'main-1',
    taskId: 'main-task-1',
    scope: 'main',
    reason: 'judge',
    selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'low' },
  })
  auto.calls.bindSession.length = 0
  const calls = []
  const result = await apply(env, {
    mainEffort: 'dynamic',
    snapshot: { auto: { mode: 'model', judgeModel: 'judge-model', timeoutMs: 1000 } },
    mainTasks,
    autoUsage: auto,
    resolveEffort: resolveEffortWith(calls),
  })

  assert.equal(result.applied, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].taskId, 'main-task-1')
  assert.equal(calls[0].includeDecisionCode, true)
  assert.deepEqual(auto.calls.trigger, [info])
  assert.deepEqual(auto.calls.noteDecision, [{
    ...info,
    reason: 'judge',
    selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
  }])
  assert.deepEqual(auto.calls.bindSession, [{
    requestSessionId: 'main-1',
    ...info,
    agent: env.parent,
    reason: 'judge',
    selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
  }])
  assert.deepEqual(auto.active('main-1'), {
    ...info,
    reason: 'judge',
    selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
  })
  const logicalIds = new Set([
    ...auto.calls.trigger.map(entry => entry.taskId),
    ...auto.calls.noteDecision.map(entry => entry.taskId),
    ...auto.calls.bindSession.map(entry => entry.taskId),
  ])
  assert.deepEqual([...logicalIds], ['main-task-1'])

  env.fake.turnStopping()
  assert.deepEqual(auto.active('main-1'), {
    sessionId: 'main-1',
    taskId: 'main-task-1',
    scope: 'main',
    phase: undefined,
    reason: 'judge',
    selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'low' },
  })
  stopMain()
  assert.equal(auto.active('main-1'), undefined)
  assert.equal(env.bus.total(), 0)
})

test('dynamic synthesis without an earlier main Auto binding still binds and releases cleanly', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
  const auto = createAutoUsageStub()
  const calls = []
  const result = await apply(env, {
    mainEffort: 'dynamic',
    mainTasks: withMainTask(env),
    autoUsage: auto,
    resolveEffort: resolveEffortWith(calls),
  })

  assert.equal(result.applied, true)
  assert.equal(auto.calls.bindSession.length, 1)
  assert.equal(auto.calls.bindSession[0].phase, 'synthesis')
  assert.equal(auto.calls.bindSession[0].scope, 'main')
  assert.equal(auto.calls.bindSession[0].taskId, 'main-task-1')
  assert.equal(auto.active('main-1').phase, 'synthesis')
  assert.deepEqual(
    [...new Set(auto.calls.trigger.map(entry => entry.taskId))],
    ['main-task-1'],
    'no synthetic logical task id may be invented',
  )
  assert.equal(auto.calls.markIncomplete.length, 0)

  env.fake.turnStopping()
  assert.equal(auto.active('main-1'), undefined)
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.deepEqual(env.fake.selectCalls.map(call => call.reasoningEffort), ['high', 'low'])
  assert.equal(env.bus.total(), 0)
})

test('non-dynamic synthesis does not touch Auto telemetry or request a decision code', async () => {
  for (const mainEffort of ['high', 'default', 'inherit']) {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const result = await apply(env, {
      mainEffort,
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls, undefined, {
        effort: mainEffort === 'default' ? undefined : 'high',
        reasonCode: undefined,
      }),
    })
    assert.equal(auto.calls.trigger.length, 0, mainEffort)
    assert.equal(auto.calls.noteDecision.length, 0, mainEffort)
    assert.equal(auto.calls.bindSession.length, 0, mainEffort)
    assert.equal(auto.calls.markIncomplete.length, 0, mainEffort)
    if (mainEffort === 'inherit') {
      assert.equal(result.applied, false)
      assert.equal(calls.length, 0)
    } else {
      assert.equal(result.applied, true, mainEffort)
      assert.equal(calls.length, 1)
      assert.equal(Object.hasOwn(calls[0], 'includeDecisionCode'), false)
    }
    env.fake.turnStopping()
  }
})

test('dynamic synthesis without a verified main task id reports incomplete and registers nothing', async () => {
  for (const mainTasks of [undefined, new WeakMap()]) {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const snapshot = { auto: { mode: 'model', judgeModel: 'judge-model', timeoutMs: 1000 } }
    const result = await apply(env, {
      mainEffort: 'dynamic',
      snapshot,
      ...(mainTasks === undefined ? {} : { mainTasks }),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls),
    })

    assert.deepEqual(auto.calls.markIncomplete, ['main-1'])
    assert.equal(auto.calls.trigger.length, 0)
    assert.equal(auto.calls.noteDecision.length, 0)
    assert.equal(auto.calls.bindSession.length, 0)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].taskId, undefined)
    assert.equal(calls[0].config.auto.mode, 'local')
    assert.equal(Object.hasOwn(calls[0], 'includeDecisionCode'), false)
    assert.equal(result.applied, true)
    assert.equal(auto.active('main-1'), undefined)
    env.fake.turnStopping()
  }
})

test('pre-resolution skips never register synthesis Auto telemetry', async () => {
  {
    const env = makeEnv({ status: 'idle', exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls),
    })
    assert.equal(result.info.code, 'PARENT_NOT_RUNNING')
    assert.equal(calls.length, 0)
    assert.equal(auto.calls.trigger.length, 0)
    assert.equal(auto.calls.noteDecision.length, 0)
    assert.equal(auto.calls.bindSession.length, 0)
    assert.equal(auto.calls.markIncomplete.length, 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const baseline = captureMainSelectionBaseline(env.parent)
    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
    const result = await apply(env, {
      mainEffort: 'dynamic',
      baseline,
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls),
    })
    assert.equal(result.info.code, 'EXTERNAL_SELECTION_CHANGED')
    assert.equal(calls.length, 0)
    assert.equal(auto.calls.trigger.length, 0)
    assert.equal(auto.calls.noteDecision.length, 0)
    assert.equal(auto.calls.bindSession.length, 0)
    assert.equal(auto.calls.markIncomplete.length, 0)
  }
})

test('synthesis resolution errors and post-resolve skips are recorded without a binding', async () => {
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: async (options) => {
        calls.push(options)
        const error = new Error('judge unavailable')
        error.code = 'JUDGE_UNAVAILABLE'
        throw error
      },
    })
    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'JUDGE_UNAVAILABLE')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].includeDecisionCode, true)
    assert.equal(auto.calls.trigger.length, 1)
    assert.deepEqual(auto.calls.noteDecision, [{
      sessionId: 'main-1',
      taskId: 'main-task-1',
      scope: 'main',
      phase: 'synthesis',
      reason: 'decision-failed',
    }])
    assert.equal(auto.calls.bindSession.length, 0)
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls, () => {
        env.parent.status = 'idle'
      }),
    })
    assert.equal(result.info.code, 'PARENT_NOT_RUNNING')
    assert.deepEqual(auto.calls.noteDecision.map(entry => entry.reason), ['judge', 'selection-failed'])
    assert.equal(auto.calls.noteDecision[1].selection.reasoningEffort, 'high')
    assert.equal(auto.calls.noteDecision[1].phase, 'synthesis')
    assert.equal(auto.calls.bindSession.length, 0)
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls, () => {
        env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
      }),
    })
    assert.equal(result.info.code, 'EXTERNAL_SELECTION_CHANGED')
    assert.deepEqual(auto.calls.noteDecision.map(entry => entry.reason), ['judge', 'selection-failed'])
    assert.equal(auto.calls.bindSession.length, 0)
    assert.equal(env.fake.current.reasoningEffort, 'medium')
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const calls = []
    const select = env.parent.model.select
    env.parent.model.select = (candidate) => {
      if (candidate.reasoningEffort === 'high') {
        const error = new Error('host rejected the temporary selection')
        error.code = 'SELECT_REJECTED'
        throw error
      }
      return select(candidate)
    }
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls),
    })
    assert.equal(result.info.code, 'EFFORT_APPLY_FAILED')
    assert.deepEqual(auto.calls.noteDecision.map(entry => entry.reason), ['judge', 'selection-failed'])
    assert.equal(auto.calls.bindSession.length, 0)
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
})

test('verified unchanged dynamic synthesis binds the expected selection and cleans up without selecting', async () => {
  {
    const env = makeEnv({
      exposeDeprecatedReads: false,
      selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
    })
    const auto = createAutoUsageStub()
    const calls = []
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith(calls, undefined, { reasonCode: 'local' }),
    })
    assert.equal(result.applied, false)
    assert.equal(result.info.status, 'unchanged')
    assert.equal(typeof result.restore, 'function')
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(isInternalSelection(env.parent), false)
    assert.equal(auto.calls.bindSession.length, 1)
    assert.equal(auto.calls.bindSession[0].reason, 'local')
    assert.equal(auto.calls.bindSession[0].phase, 'synthesis')
    assert.deepEqual(auto.calls.bindSession[0].selection, {
      provider: 'p',
      model: 'parent-model',
      reasoningEffort: 'high',
    })
    assert.notEqual(auto.active('main-1'), undefined)
    env.fake.turnStopping()
    assert.equal(auto.active('main-1'), undefined)
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({
      exposeDeprecatedReads: false,
      selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
    })
    const auto = createAutoUsageStub()
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith([], undefined, { reasonCode: 'local' }),
    })
    assert.equal(result.info.status, 'unchanged')
    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
    assert.equal(auto.active('main-1'), undefined)
    env.fake.turnStopping()
    assert.equal(env.fake.current.reasoningEffort, 'medium')
    assert.deepEqual(env.fake.selectCalls.map(call => call.reasoningEffort), ['medium'])
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({
      exposeDeprecatedReads: false,
      selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
    })
    const auto = createAutoUsageStub()
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith([], undefined, { reasonCode: 'local' }),
    })
    assert.equal(result.info.status, 'unchanged')
    assert.equal(auto.active('main-1').phase, 'synthesis')
    result.restore()
    assert.equal(auto.active('main-1'), undefined)
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({
      exposeDeprecatedReads: false,
      selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
    })
    const auto = createAutoUsageStub()
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith([], undefined, { reasonCode: 'local' }),
    })
    assert.equal(result.info.status, 'unchanged')
    env.fake.turnEndDeferred('aborted')
    assert.equal(auto.active('main-1'), undefined)
    await Promise.resolve()
    assert.equal(env.fake.selectCalls.length, 0)
    assert.equal(env.bus.total(), 0)
  }
})

test('external takeover releases the synthesis overlay and cancelled prior bindings stay released', async () => {
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const stopMain = auto.bindSession('main-1', {
      sessionId: 'main-1',
      taskId: 'main-task-1',
      scope: 'main',
      reason: 'judge',
      selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'low' },
    })
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith([]),
    })
    assert.equal(result.applied, true)
    assert.equal(auto.active('main-1').phase, 'synthesis')

    env.fake.userSelect({ provider: 'p', model: 'parent-model', reasoningEffort: 'medium' })
    assert.equal(auto.active('main-1').phase, undefined)
    assert.equal(auto.active('main-1').selection.reasoningEffort, 'low')
    env.fake.turnStopping()
    assert.equal(env.fake.current.reasoningEffort, 'medium')
    assert.deepEqual(env.fake.selectCalls.map(call => call.reasoningEffort), ['high', 'medium'])
    assert.equal(auto.active('main-1').phase, undefined)
    stopMain()
    assert.equal(auto.active('main-1'), undefined)
    assert.equal(env.bus.total(), 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const stopMain = auto.bindSession('main-1', {
      sessionId: 'main-1',
      taskId: 'main-task-1',
      scope: 'main',
      reason: 'judge',
      selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'low' },
    })
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith([]),
    })
    assert.equal(result.applied, true)
    stopMain()
    assert.equal(auto.active('main-1').phase, 'synthesis')
    env.fake.turnStopping()
    assert.equal(auto.active('main-1'), undefined)
    assert.equal(env.fake.current.reasoningEffort, 'low')
    assert.equal(env.bus.total(), 0)
  }
})

test('agent disposal and abnormal turn end release the synthesis binding without waiting', async () => {
  for (const ending of ['disposed', 'turn-end']) {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: resolveEffortWith([]),
    })
    assert.equal(result.applied, true)
    assert.notEqual(auto.active('main-1'), undefined)
    if (ending === 'disposed') env.bus.emit('agent/disposed', { agent: env.parent })
    else env.fake.turnEndDeferred('aborted')
    assert.equal(auto.active('main-1'), undefined, ending)
    await Promise.resolve()
    assert.equal(env.fake.current.reasoningEffort, 'low', ending)
    assert.equal(env.bus.total(), 0, ending)
  }
})

test('Auto telemetry failures never change synthesis resolution, selection, or session events', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
  const auto = {
    trigger() { throw new Error('tracker unavailable') },
    noteDecision() { throw new Error('tracker unavailable') },
    bindSession() { throw new Error('tracker unavailable') },
    markIncomplete() { throw new Error('tracker unavailable') },
  }
  const calls = []
  const result = await apply(env, {
    mainEffort: 'dynamic',
    mainTasks: withMainTask(env),
    autoUsage: auto,
    resolveEffort: resolveEffortWith(calls),
  })
  assert.equal(result.applied, true)
  assert.equal(result.info.selection.reasoningEffort, 'high')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].includeDecisionCode, true)
  assert.equal(env.fake.selectCalls.length, 1)
  env.fake.turnStopping()
  assert.equal(env.fake.current.reasoningEffort, 'low')
  assert.deepEqual(env.fake.selectCalls.map(call => call.reasoningEffort), ['high', 'low'])
  assert.equal(env.bus.total(), 0)
  assert.equal(env.fake.deprecatedReads.snapshotEvents, 0)
  assert.equal(env.fake.deprecatedReads.eventAt, 0)
  assert.equal(env.fake.deprecatedReads.ownEvents, 0)
})

test('dynamic synthesis forwards the exact decisionStats object only on the completed decision note', async () => {
  const env = makeEnv({ exposeDeprecatedReads: false })
  const auto = createAutoUsageStub()
  const stats = { source: 'model', level: 'high', durationMs: 11, at: 1790000000130 }
  const calls = []
  const result = await apply(env, {
    mainEffort: 'dynamic',
    snapshot: { auto: { mode: 'model', judgeModel: 'judge-model', timeoutMs: 1000 } },
    mainTasks: withMainTask(env),
    autoUsage: auto,
    resolveEffort: async (options) => {
      calls.push(options)
      return {
        selection: { provider: options.route.provider, model: options.route.model, reasoningEffort: 'high' },
        reasonCode: 'judge',
        decisionStats: stats,
      }
    },
  })

  assert.equal(result.applied, true)
  assert.equal(calls[0].includeDecisionCode, true)
  assert.equal(auto.calls.noteDecision.length, 1)
  assert.equal(auto.calls.noteDecision[0].reason, 'judge')
  assert.equal(auto.calls.noteDecision[0].decisionStats, stats)
  assert.equal(auto.calls.bindSession.length, 1)
  assert.equal(Object.hasOwn(auto.calls.bindSession[0], 'decisionStats'), false)
  assert.equal(Object.hasOwn(auto.active('main-1'), 'decisionStats'), false)
  env.fake.turnStopping()
  assert.equal(env.bus.total(), 0)
})

test('synthesis skips and failure callbacks never carry decisionStats', async () => {
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const stats = { source: 'local', level: 'low', durationMs: 2, at: 1790000000131 }
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: async (options) => {
        env.parent.status = 'idle'
        return {
          selection: { provider: options.route.provider, model: options.route.model, reasoningEffort: 'high' },
          reasonCode: 'local',
          decisionStats: stats,
        }
      },
    })

    assert.equal(result.info.code, 'PARENT_NOT_RUNNING')
    assert.deepEqual(auto.calls.noteDecision.map(entry => entry.reason), ['local', 'selection-failed'])
    assert.equal(auto.calls.noteDecision[0].decisionStats, stats)
    assert.equal(Object.hasOwn(auto.calls.noteDecision[1], 'decisionStats'), false)
    assert.equal(auto.calls.bindSession.length, 0)
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const stats = { source: 'local', level: 'low', durationMs: 2, at: 1790000000132 }
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: async () => ({ reasonCode: 'local', decisionStats: stats }),
    })

    assert.equal(result.applied, false)
    assert.equal(result.info.code, 'EFFORT_RESULT_INVALID')
    assert.deepEqual(auto.calls.noteDecision.map(entry => entry.reason), ['local', 'selection-failed'])
    for (const entry of auto.calls.noteDecision) {
      assert.equal(Object.hasOwn(entry, 'decisionStats'), false)
    }
  }
  {
    const env = makeEnv({ exposeDeprecatedReads: false })
    const auto = createAutoUsageStub()
    const result = await apply(env, {
      mainEffort: 'dynamic',
      mainTasks: withMainTask(env),
      autoUsage: auto,
      resolveEffort: async () => { throw new Error('judge unavailable') },
    })

    assert.equal(result.applied, false)
    assert.equal(auto.calls.noteDecision.length, 1)
    assert.equal(auto.calls.noteDecision[0].reason, 'decision-failed')
    assert.equal(Object.hasOwn(auto.calls.noteDecision[0], 'decisionStats'), false)
  }
})
