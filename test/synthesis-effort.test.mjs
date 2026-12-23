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
    // rc.4 still exposes these deprecated synchronous readers; the module must
    // not depend on them. Count calls so tests can prove they stay unused.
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

async function apply(env, {
  mainEffort = 'high',
  baseline = captureMainSelectionBaseline(env.parent),
  snapshot = { auto: { mode: 'local' } },
  taskText = 'Synthesize the council answer.',
  signal = undefined,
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
  })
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

  // No active override survived the abandoned apply: a new attempt still works.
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
