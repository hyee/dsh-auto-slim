import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createCouncil } from '../lib/council.js'
import { markChildAttachFailure } from '../lib/child-lifecycle.js'
import { createAutoDecisionTracker } from '../lib/auto-decision-tracker.js'
import { createTaskRegistry } from '../lib/task-registry.js'
import { createTaskLedger, stableTaskId } from '../lib/task-ledger.js'
import { buildChildPermissionTableGuidance, READ_ONLY_TOOL_GUIDANCE } from '../lib/roles.js'

const CWD = '/repo'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function withTimeout(promise, label, milliseconds = 2000) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: timed out after ${milliseconds} ms`)), milliseconds)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function seat(overrides = {}) {
  return { enabled: true, model: 'inherit', effort: 'default', prompt: '', ...overrides }
}

function councilSnapshot({
  seats = {},
  synthesizer = { model: 'inherit', effort: 'default', prompt: '' },
  useMain = false,
  mainEffort = 'inherit',
  admissionWaitMs = 100,
  auto = { mode: 'local' },
} = {}) {
  return {
    auto,
    council: {
      enabled: true,
      useMain,
      admissionWaitMs,
      ...(mainEffort === undefined ? {} : { mainEffort }),
      seats: {
        alpha: seat(),
        beta: seat(),
        gamma: seat(),
        delta: seat({ enabled: false }),
        epsilon: seat({ enabled: false }),
        ...seats,
      },
      synthesizer,
    },
  }
}

function createParent({ id = 'parent-1', cwd = CWD, route = { provider: 'p', model: 'parent-model' } } = {}) {
  return {
    session: {
      id,
      header: { cwd },
      requestHeader: () => ({ config: { ...route } }),
    },
    model: { current: () => ({ ...route }) },
  }
}

function sameSelection(left, right) {
  return left !== undefined && right !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null)
}

function makeRunnable(env, options = {}) {
  const selection = options.selection ?? { provider: 'p', model: 'parent-model', reasoningEffort: 'low' }
  const parent = env.parent
  const session = parent.session
  let current = { ...selection }
  let seq = 0
  const log = []
  session.seq = 0
  session.snapshotEvents = (fromSeq = 0) => log.slice(Number(fromSeq))
  session.requestHeader = () => ({
    config: {
      provider: current.provider,
      model: current.model,
      ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
    },
  })
  parent.model.current = () => ({ ...current })
  parent.model.select = candidate => {
    if (candidate.provider !== selection.provider || candidate.model !== selection.model) {
      throw new Error('model.select must never change provider/model')
    }
    if (sameSelection(current, candidate)) return
    current = { ...candidate }
    const event = { type: 'model/selection', seq, data: { ...candidate } }
    log.push(event)
    seq += 1
    session.seq = seq
    env.events.emit('session/event', session, event)
  }
  parent.status = 'running'
  return {
    get current() {
      return { ...current }
    },
    log,
    session,
    userSelect(next) {
      parent.model.select(next)
    },
    turnStopping() {
      env.events.emit('agent/turn-stopping', { agent: parent, turn: 1, signal: new AbortController().signal })
    },
  }
}

function createEventBus() {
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
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
    total() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
}

function createLlm(options = {}) {
  const calls = { catalog: [], resolve: [], resolveModelInfo: [], prepareCall: [], streams: [] }
  return {
    calls,
    async isModelInCatalog(provider, model) {
      calls.catalog.push({ provider, model })
      return typeof options.catalog === 'function' ? await options.catalog(provider, model) : true
    },
    async resolveCallConfig(config, signal) {
      calls.resolve.push({ ...config })
      return typeof options.resolve === 'function' ? await options.resolve(config, signal) : { ...config }
    },
    async resolveModelInfo(provider, model, signal) {
      calls.resolveModelInfo.push({ provider, model, signal })
      if (typeof options.resolveModelInfo === 'function') return await options.resolveModelInfo(provider, model, signal)
      return { provider, id: model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } }
    },
    async prepareCall(config) {
      calls.prepareCall.push({ ...config })
      if (typeof options.prepareCall === 'function') return await options.prepareCall(config)
      const reply = typeof options.judgeReply === 'string' ? options.judgeReply : 'high'
      return {
        config: { ...config },
        stream(streamOptions) {
          calls.streams.push(streamOptions)
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: reply }
            yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
}

function createRegistrySpy() {
  const inner = createTaskRegistry()
  const calls = { reserve: [], finish: [], claim: [], forget: [] }
  return {
    inner,
    calls,
    reserve(input) {
      calls.reserve.push(input)
      const handle = inner.reserve(input)
      return {
        id: handle.id,
        finish(status) {
          calls.finish.push({ id: handle.id, status })
          return handle.finish(status)
        },
      }
    },
    claim(childId, input) {
      calls.claim.push({ childId, ...input })
      return inner.claim(childId, input)
    },
    forget(childId) {
      calls.forget.push(childId)
      return inner.forget(childId)
    },
  }
}

function settledActivation(childId, text, stopReason = 'completed', diagnostic) {
  return {
    childId,
    result: Promise.resolve({ output: [{ type: 'text', text }], stopReason, diagnostic }),
    async dispose() {},
  }
}

function heldActivation(childId, gate, text) {
  return {
    childId,
    result: gate.promise.then((stopReason = 'completed') => ({ output: [{ type: 'text', text }], stopReason })),
    async dispose() { gate.resolve('aborted') },
  }
}

function delayedActivation(childId, text, delayMs, stopReason = 'completed') {
  return {
    childId,
    result: new Promise(resolve => setTimeout(() => resolve({
      output: [{ type: 'text', text }],
      stopReason,
    }), delayMs)),
    async dispose() {},
  }
}

function createHost(events, parentId, options = {}) {
  const limit = options.limit ?? 8
  let externalRunning = options.initialRunning ?? 0
  let running = 0
  let maxRunning = 0
  let sequence = 0
  let capacityCalls = 0
  const starts = []
  const api = {
    capacityOf() {
      capacityCalls += 1
      return { running: running + externalRunning, limit }
    },
    async startActivation(spec) {
      if (running + externalRunning >= limit) {
        const error = new Error('capacity exhausted')
        error.code = 'ACTIVATION_LIMIT_REACHED'
        throw error
      }
      starts.push(spec)
      running += 1
      maxRunning = Math.max(maxRunning, running)
      const runId = `run-${++sequence}`
      const childId = spec.childId
      let manual = false
      const tools = {
        runId,
        manual() {
          manual = true
        },
        startEvent(overrides = {}) {
          events.emit('subagent/start', {
            runId,
            provider: 'spawn',
            parentSessionId: parentId,
            id: childId,
            local: true,
            ...overrides,
          })
        },
        endEvent(stopReason, overrides = {}) {
          events.emit('subagent/end', {
            runId,
            provider: 'spawn',
            parentSessionId: parentId,
            id: childId,
            local: true,
            stopReason,
            ...overrides,
          })
        },
      }
      let activation
      try {
        activation = typeof options.start === 'function'
          ? await options.start(spec, tools)
          : settledActivation(childId, 'ok')
      } catch (error) {
        running -= 1
        throw error
      }
      if (manual) {
        return {
          ...activation,
          result: activation.result.finally(() => {
            running -= 1
          }),
        }
      }
      tools.startEvent()
      return {
        ...activation,
        result: activation.result.then(result => {
          tools.endEvent(result?.stopReason ?? 'missing')
          running -= 1
          return result
        }, error => {
          running -= 1
          throw error
        }),
      }
    },
  }
  return {
    api,
    starts,
    get running() {
      return running + externalRunning
    },
    get maxRunning() {
      return maxRunning
    },
    get capacityCalls() {
      return capacityCalls
    },
    freeExternal() {
      if (externalRunning > 0) {
        externalRunning -= 1
        events.emit('subagent/end', {
          runId: `external-${++sequence}`,
          provider: 'spawn',
          parentSessionId: parentId,
          id: `external-child-${sequence}`,
          local: true,
          stopReason: 'completed',
        })
      }
    },
  }
}

function storeWithRevision(snapshot, revision) {
  let reads = 0
  return {
    current() {
      reads += 1
      return snapshot
    },
    revision() {
      return revision
    },
    get reads() {
      return reads
    },
  }
}

function captureLedger(real, records = { begins: [], observes: [] }) {
  return {
    records,
    beginAttempt(input) {
      records.begins.push(input)
      return real.beginAttempt(input)
    },
    observe(input) {
      records.observes.push(input)
      return real.observe(input)
    },
    close: () => real.close(),
    get mode() {
      return real.mode
    },
    get degraded() {
      return real.degraded
    },
  }
}

function createEnvironment({
  config,
  store,
  parent,
  llm = {},
  host = {},
  onJudge,
  onRole,
  ledger,
  createLedger = false,
  wrapLedger,
  mainTasks,
  collectEvents = false,
  onProgress,
  trackAuto = false,
  autoUsage = undefined,
  councilOptions = undefined,
} = {}) {
  const parentAgent = parent ?? createParent()
  const snapshot = config ?? councilSnapshot()
  let reads = 0
  const baseStore = store ?? {
    current() {
      reads += 1
      return snapshot
    },
    get reads() {
      return reads
    },
  }
  const events = createEventBus()
  const hostService = createHost(events, parentAgent.session.id, host)
  const llmService = createLlm(llm)
  const ctx = {
    on: (name, listener) => events.on(name, listener),
    subagents: hostService.api,
    llm: llmService,
  }
  const registry = createRegistrySpy()
  const diagnostics = []
  const recordEvent = collectEvents ? event => { diagnostics.push(event) } : undefined
  let activeLedger = ledger
  if (createLedger) {
    activeLedger = createTaskLedger(ctx, recordEvent === undefined ? {} : { recordEvent })
  }
  if (typeof wrapLedger === 'function' && activeLedger !== undefined) {
    activeLedger = wrapLedger(activeLedger)
  }
  const tracker = autoUsage ?? (trackAuto ? createAutoDecisionTracker(ctx, { coverage: ['council'] }) : undefined)
  const council = createCouncil(ctx, baseStore, registry, {
    ...(councilOptions ?? {}),
    ...(tracker === undefined ? {} : { autoUsage: tracker }),
    ...(onJudge === undefined ? {} : { onJudge }),
    ...(onRole === undefined ? {} : { onRole }),
    ...(recordEvent === undefined ? {} : { recordEvent }),
    ...(activeLedger === undefined ? {} : { ledger: activeLedger }),
    ...(mainTasks === undefined ? {} : { mainTasks }),
    ...(onProgress === undefined ? {} : { onProgress }),
  })
  return {
    parent: parentAgent,
    store: baseStore,
    get reads() {
      return reads
    },
    registry,
    llm: llmService,
    host: hostService,
    events,
    ctx,
    council,
    autoUsage: tracker,
    ledger: activeLedger,
    diagnostics,
  }
}

function createPendingCancellationEnvironment() {
  const started = deferred()
  const terminal = deferred()
  const teardown = deferred()
  const records = { begins: [], observes: [] }
  const control = {
    started,
    terminal,
    teardown,
    records,
    captured: undefined,
    childId: undefined,
    disposeCalls: 0,
  }
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    wrapLedger: real => captureLedger(real, records),
    councilOptions: { cancelGraceMs: 20 },
    host: {
      start(spec, tools) {
        if (!spec.prompt[0].text.includes('Council seat alpha')) {
          return settledActivation(spec.childId, 'BETA OK')
        }
        control.childId = spec.childId
        control.captured = tools
        tools.manual()
        tools.startEvent()
        control.started.resolve()
        return {
          childId: spec.childId,
          result: terminal.promise,
          dispose() {
            control.disposeCalls += 1
            return teardown.promise
          },
        }
      },
    },
  })
  return { env, control }
}

function createAutoUsageStub() {
  const calls = { noteDecision: [], trigger: [], bindSession: [] }
  return { calls, api: {
    noteDecision: data => calls.noteDecision.push(data),
    trigger: data => calls.trigger.push(data),
    bindSession: id => calls.bindSession.push(id),
  } }
}


test('admission wait is bounded: an occupied tree yields explicit start failures without retry or synthesis', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      admissionWaitMs: 30,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 1, initialRunning: 1 },
  })

  const started = Date.now()
  const result = await env.council.execute(env.parent, { question: 'full capacity question' })
  const elapsed = Date.now() - started

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COUNCIL_ADMISSION_TIMEOUT')
  assert.match(result.message, /seat attempts \(initial or retry\).*council\.admissionWaitMs.*启动失败：容量等待超时/)
  assert.ok(elapsed >= 15, `admission wait returned before the configured bound: ${elapsed}ms`)
  assert.ok(elapsed < 2000, `admission wait was not bounded: ${elapsed}ms`)
  assert.deepEqual(result.seats.map(entry => entry.status), ['failed', 'failed'])
  assert.equal(
    result.seats.every(entry => entry.code === 'ADMISSION_TIMEOUT'
      && entry.started === false
      && entry.attempts === 0
      && entry.attemptHistory.length === 0),
    true,
  )
  assert.equal(result.seats.every(entry => /容量等待超时/.test(entry.message)), true)
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.registry.calls.reserve.length, 0)
  assert.equal(env.registry.calls.claim.length, 0)
  assert.equal(env.events.total(), 0)
  assert.ok(env.host.capacityCalls <= 8, `capacityOf() was polled ${env.host.capacityCalls} times while waiting`)
  assert.match(result.councilRunId, /^[0-9a-f-]{36}$/)
})

test('dynamic seats and independent synthesis record suggestions only on their parent', async () => {
  const agents = []
  const env = createEnvironment({
    trackAuto: true,
    config: councilSnapshot({
      seats: { alpha: seat({ effort: 'dynamic' }), beta: seat({ enabled: false }), gamma: seat({ effort: 'dynamic' }) },
      synthesizer: { model: 'inherit', effort: 'dynamic', prompt: '' },
    }),
    host: { start(spec) {
      const agent = { session: { id: spec.childId, requestHeader: () => ({ config: spec.agentOptions }) } }
      agents.push(agent)
      env.events.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'first', turn: 1, step: 1 } })
      return settledActivation(spec.childId, 'ok')
    } },
  })
  try {
    const result = await env.council.execute(env.parent, { question: 'Fix a typo in README.md' })
    assert.equal(result.status, 'completed')
    const owner = env.parent.session.id
    const report = env.autoUsage.report(owner)
    assert.equal(report.decisionSummary.reduce((n, row) => n + row.count, 0), 3)
    assert.equal('recentRequests' in report, false)
    assert.deepEqual(env.autoUsage.report(agents[0].session.id).decisionSummary, [])
    env.events.emit('agent/assistant-stream', { agent: agents[0], frame: { type: 'start', attemptId: 'late', turn: 2, step: 1 } })
    assert.deepEqual(env.autoUsage.report(owner), report)
  } finally {
    await env.council.dispose()
    env.autoUsage.dispose()
  }
})

test('seats and independent synthesis judge the question without role or synthesis instructions', async t => {
  for (const mode of ['local', 'model']) {
    const env = createEnvironment({
      config: councilSnapshot({
        auto: { mode, judgeModel: 'model' },
        seats: { alpha: seat({ effort: 'dynamic' }), beta: seat({ enabled: false }), gamma: seat({ effort: 'dynamic' }) },
        synthesizer: { model: 'inherit', effort: 'dynamic', prompt: '' },
      }),
      host: { start: spec => settledActivation(spec.childId, 'reviewed') },
    })
    t.after(() => env.council.dispose())
    const question = mode === 'local' ? 'Fix a typo in README.md' : '## 任务\n复核支付流水中计税方式'
    const result = await env.council.execute(env.parent, { question })
    assert.equal(result.status, 'completed')
    assert.equal(env.host.starts.length, 3)
    if (mode === 'local') {
      assert.deepEqual(env.host.starts.map(spec => spec.agentOptions.reasoningEffort), ['low', 'low', 'low'])
      continue
    }
    const { streams } = env.llm.calls
    assert.equal(streams.length, 3)
    for (const call of streams) {
      const prompt = call.messages[0].content[0].text
      assert.match(prompt, /复核支付流水中计税方式/)
      assert.doesNotMatch(prompt, /Council seat|independent Council synthesizer|reviewed/)
    }
    const codeOnly = await env.council.execute(env.parent, { question: 'const token = process.env.SECRET_TOKEN' })
    assert.equal(codeOnly.status, 'completed')
    assert.equal(streams.length, 3, 'no safe summary, so no additional judge call')
  }
})

test('a refused council retry ledger reservation blocks synthesis despite a verified first terminal', async () => {
  const starts = []
  const ledger = {
    begins: [],
    beginAttempt(input) {
      this.begins.push(input)
      if (input.role === 'councillor-alpha' && input.retry) return { ok: false, reason: 'persistence' }
      return { ok: true, attemptId: `a${this.begins.filter(item => item.taskId === input.taskId).length}` }
    },
    async observe() { return true },
  }
  const env = createEnvironment({
    ledger,
    config: councilSnapshot({
      useMain: false,
      seats: {
        alpha: seat(),
        beta: seat(),
        gamma: seat({ enabled: false }),
      },
      synthesizer: { model: 'inherit', effort: 'default', prompt: '' },
    }),
    host: { start(spec) {
      starts.push(spec)
      return spec.prompt[0].text.includes('Council seat alpha')
        ? settledActivation(spec.childId, 'temporary failure', 'error')
        : settledActivation(spec.childId, 'valid opinion')
    } },
  })
  const result = await env.council.execute(env.parent, { question: 'Review the change' })
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COUNCIL_SEAT_UNVERIFIED')
  const alpha = result.seats.find(seat => seat.id === 'alpha')
  assert.equal(alpha.status, 'unverified')
  assert.equal(alpha.ledgerRefused, true)
  assert.equal(alpha.verifiedTerminal, false)
  assert.equal(alpha.attempts, 1)
  assert.equal(alpha.attemptHistory[0].verifiedTerminal, true)
  assert.equal(starts.filter(spec => spec.label === 'council-synthesis').length, 0)
  assert.equal(starts.length, 2)
})

test('capacity recovery admits waiting seats promptly in seat order', async () => {
  const seen = []
  const delays = { alpha: 10, beta: 70, gamma: 10 }
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 500,
      seats: { gamma: seat() },
    }),
    host: {
      limit: 2,
      start(spec) {
        const text = spec.prompt[0].text
        const id = ['alpha', 'beta', 'gamma'].find(name => text.includes(`Council seat ${name}`))
        seen.push(id)
        return delayedActivation(spec.childId, id.toUpperCase(), delays[id])
      },
    },
  })

  const started = Date.now()
  const result = await env.council.execute(env.parent, { question: 'recovery order' })
  const elapsed = Date.now() - started

  assert.equal(result.status, 'ready_for_main')
  assert.deepEqual(seen, ['alpha', 'beta', 'gamma'])
  assert.ok(env.host.maxRunning <= 2)
  assert.equal(env.host.running, 0)
  assert.ok(elapsed < 400, `capacity recovery waited too long: ${elapsed}ms`)
  assert.deepEqual(result.seats.map(entry => entry.id), ['alpha', 'beta', 'gamma'])
  assert.equal(result.seats.every(entry => entry.status === 'completed'), true)
})

test('hosting a seat wakes the queue when external capacity was freed during its startup', async t => {
  const finish = deferred(), betaStarted = deferred()
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 1000,
      seats: { gamma: seat({ enabled: false }) },
    }),
    onProgress: ({ role, stage }) => progress.push([role, stage]),
    host: {
      limit: 2,
      initialRunning: 1,
      start({ label, childId }) {
        // The host already counts alpha, but its handle has not reached the gate yet.
        if (label === 'council-alpha') env.host.freeExternal()
        if (label === 'council-beta') betaStarted.resolve()
        return heldActivation(childId, finish, label)
      },
    },
  })
  t.after(() => env.council.dispose())
  const pending = env.council.execute(env.parent, { question: 'capacity freed during startup' })
  await withTimeout(betaStarted.promise, 'beta admission while alpha is running')
  assert.equal(env.host.running, 2)
  finish.resolve()
  assert.equal((await pending).status, 'ready_for_main')
  assert.deepEqual(progress, [['councillor-beta', 'waiting'], ['councillor-beta', 'starting']])
  assert.deepEqual(env.host.starts.map(spec => spec.label), ['council-alpha', 'council-beta'])
  assert.equal(env.host.maxRunning, 2)
})

test('the admission deadline does not interrupt seats that are already running', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 30,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: {
      limit: 1,
      start(spec) {
        const alpha = spec.prompt[0].text.includes('Council seat alpha')
        return delayedActivation(spec.childId, alpha ? 'ALPHA SLOW' : 'BETA', alpha ? 80 : 10)
      },
    },
  })

  const started = Date.now()
  const result = await env.council.execute(env.parent, { question: 'running unaffected' })
  const elapsed = Date.now() - started

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COUNCIL_ADMISSION_TIMEOUT')
  const alpha = result.seats.find(entry => entry.id === 'alpha')
  const beta = result.seats.find(entry => entry.id === 'beta')
  assert.equal(alpha.status, 'completed')
  assert.equal(alpha.started, true)
  assert.equal(alpha.text, 'ALPHA SLOW')
  assert.equal(beta.status, 'failed')
  assert.equal(beta.code, 'ADMISSION_TIMEOUT')
  assert.equal(beta.started, false)
  assert.equal(beta.attempts, 0)
  assert.ok(elapsed >= 70, `the running seat was cut short at ${elapsed}ms`)
})

test('a seat whose retry is never admitted keeps its failed attempt and blocks synthesis without consuming the retry as an attempt', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 50,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: {
      limit: 1,
      start(spec) {
        const text = spec.prompt[0].text
        if (text.includes('Council seat alpha')) {
          return delayedActivation(spec.childId, 'ALPHA FIRST RAW', 5, 'error')
        }
        if (text.includes('Council seat beta')) {
          return delayedActivation(spec.childId, 'BETA OK', 120)
        }
        throw new Error('unexpected start')
      },
    },
  })

  const result = await env.council.execute(env.parent, { question: 'retry admission timeout' })

  const alpha = result.seats.find(entry => entry.id === 'alpha')
  const beta = result.seats.find(entry => entry.id === 'beta')
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COUNCIL_ADMISSION_TIMEOUT')
  assert.match(result.message, /seat attempts \(initial or retry\) were not admitted/)
  assert.match(result.message, /no synthesis or ready_for_main was attempted/)
  assert.equal(alpha.status, 'failed')
  assert.equal(alpha.code, 'ADMISSION_TIMEOUT')
  assert.equal(alpha.attempts, 1)
  assert.equal(alpha.attemptHistory.length, 1)
  assert.equal(alpha.attemptHistory[0].attemptId, 'a1')
  assert.equal(alpha.attemptHistory[0].text, 'ALPHA FIRST RAW')
  assert.equal(alpha.attemptHistory[0].code, 'CHILD_ERROR')
  assert.equal(alpha.started, true)
  assert.equal(alpha.verifiedTerminal, true)
  assert.match(alpha.message, /retry was not dispatched/i)
  assert.match(alpha.message, /容量等待超时/)
  assert.equal(beta.status, 'completed')
  assert.equal(beta.started, true)
  assert.equal(beta.text, 'BETA OK')
  assert.equal(env.host.starts.filter(spec => spec.prompt[0].text.includes('Council seat alpha')).length, 1)
  assert.equal(env.host.starts.filter(spec => spec.prompt[0].text.includes('Council seat beta')).length, 1)
  assert.equal(env.registry.calls.finish.filter(entry => entry.status === 'completed').length, 1)
  assert.equal(env.registry.calls.finish.filter(entry => entry.status === 'failed').length, 1)
})

test('cancellation interrupts an admission wait immediately', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      admissionWaitMs: 5000,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 1, initialRunning: 1 },
  })
  const controller = new AbortController()
  const started = Date.now()
  const execution = env.council.execute(env.parent, { question: 'cancel while waiting' }, controller.signal)
  setTimeout(() => controller.abort(), 10)
  const result = await execution
  const elapsed = Date.now() - started

  assert.equal(result.status, 'aborted')
  assert.equal(result.code, 'COUNCIL_ABORTED')
  assert.ok(elapsed < 1000, `cancellation waited for the admission deadline: ${elapsed}ms`)
  assert.deepEqual(result.seats.map(entry => entry.status), ['not_started', 'not_started'])
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.events.total(), 0)
})

test('the default admission wait is large and invalid values fail before any child starts', async () => {
  const snapshot = councilSnapshot({
    useMain: true,
    synthesizer: null,
    seats: { gamma: seat({ enabled: false }) },
  })
  delete snapshot.council.admissionWaitMs
  const env = createEnvironment({
    config: snapshot,
    host: { limit: 1, initialRunning: 1 },
  })
  const controller = new AbortController()
  let settled = false
  const execution = env.council.execute(env.parent, { question: 'default admission wait' }, controller.signal)
    .then(result => {
      settled = true
      return result
    })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(settled, false, 'the default admission wait expired far too early')
  controller.abort()
  const result = await execution
  assert.equal(result.status, 'aborted')
  assert.equal(env.host.starts.length, 0)

  const invalid = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 0,
      seats: { gamma: seat({ enabled: false }) },
    }),
  })
  const refused = await invalid.council.execute(invalid.parent, { question: 'invalid wait' })
  assert.equal(refused.status, 'failed')
  assert.equal(refused.code, 'COUNCIL_CONFIG_INVALID')

  const tooLarge = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 2147483648,
      seats: { gamma: seat({ enabled: false }) },
    }),
  })
  const refusedLarge = await tooLarge.council.execute(tooLarge.parent, { question: 'too large wait' })
  assert.equal(refusedLarge.status, 'failed')
  assert.equal(refusedLarge.code, 'COUNCIL_CONFIG_INVALID')
  assert.equal(invalid.host.starts.length, 0)
  assert.equal(invalid.registry.calls.reserve.length, 0)
})


test('each attempt keeps its raw output and failure state in the tool result and synthesis input', async () => {
  let alphaCalls = 0
  const alphaChildIds = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: {
      start(spec) {
        const text = spec.prompt[0].text
        if (text.includes('Council seat alpha')) {
          alphaCalls += 1
          alphaChildIds.push(spec.childId)
          if (alphaCalls === 1) return settledActivation(spec.childId, 'ALPHA FIRST RAW', 'error')
          return settledActivation(spec.childId, 'ALPHA SECOND OK')
        }
        if (text.includes('Council seat beta')) return settledActivation(spec.childId, 'BETA OK')
        if (text.includes('independent Council synthesizer')) return settledActivation(spec.childId, 'SYNTH OK')
        throw new Error('unexpected start')
      },
    },
  })

  const result = await env.council.execute(env.parent, {
    question: 'history question',
    evidence: 'history evidence',
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'SYNTH OK')
  const alpha = result.seats.find(entry => entry.id === 'alpha')
  const beta = result.seats.find(entry => entry.id === 'beta')
  assert.equal(alpha.status, 'completed')
  assert.equal(alpha.text, 'ALPHA SECOND OK')
  assert.equal(alpha.attempts, 2)
  assert.equal(alpha.childId, alphaChildIds[1])
  assert.equal(alpha.attemptHistory.length, 2)
  const [first, second] = alpha.attemptHistory
  assert.equal(first.attemptId, 'a1')
  assert.equal(first.status, 'failed')
  assert.equal(first.started, true)
  assert.equal(first.verifiedTerminal, true)
  assert.equal(first.stopReason, 'error')
  assert.equal(first.code, 'CHILD_ERROR')
  assert.equal(first.childId, alphaChildIds[0])
  assert.equal(first.text, 'ALPHA FIRST RAW')
  assert.equal(second.attemptId, 'a2')
  assert.equal(second.status, 'completed')
  assert.equal(second.text, 'ALPHA SECOND OK')
  assert.notEqual(first.childId, second.childId)

  assert.match(alpha.taskId, /^[0-9a-f]{64}$/)
  assert.match(beta.taskId, /^[0-9a-f]{64}$/)
  assert.notEqual(alpha.taskId, beta.taskId)
  assert.match(result.synthesizer.taskId, /^[0-9a-f]{64}$/)
  assert.notEqual(result.synthesizer.taskId, alpha.taskId)
  assert.notEqual(result.synthesizer.taskId, beta.taskId)
  assert.equal(result.seats.every(entry => /^[0-9a-f]{64}$/.test(entry.taskId)), true)

  const synthSpec = env.host.starts.find(spec => spec.prompt[0].text.includes('independent Council synthesizer'))
  const synthPrompt = synthSpec.prompt[0].text
  assert.ok(synthPrompt.includes('ALPHA FIRST RAW'))
  assert.ok(synthPrompt.includes('ALPHA SECOND OK'))
  assert.ok(synthPrompt.includes('No verified analysis (stopReason=error; code=CHILD_ERROR'))
  assert.match(synthPrompt, /Raw output of this failed or unverified attempt/)
  assert.match(synthPrompt, /every seat and attempt.*failures before a successful retry/)
  assert.match(synthPrompt, /Never invent views or count failed or aborted attempts as opinions/)
})

for (const [target, stopReason, useMain] of [
  ['council-alpha', 'completed', true],
  ['council-alpha', 'error', false],
  ['council-synthesis', 'completed', false],
  ['council-synthesis', 'error', false],
]) test(`${target} ignores a queued ${stopReason} turn but keeps same-turn steering`, async t => {
  const env = createEnvironment({
    config: councilSnapshot({ useMain }),
    createLedger: true,
    host: {
      start({ childId, label }, tools) {
        const session = { id: childId }
        let seq = 0
        const emit = (type, data) => env.events.emit('session/event', session, { type, seq: seq++, data })
        tools.manual()
        tools.startEvent()
        emit('turn/start', { turn: 1 })
        emit('user/message', { id: 'initial' })
        emit('user/message', { id: 'steer' })
        emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
        if (label !== target) {
          tools.endEvent('completed')
          return settledActivation(childId, 'steered A answer')
        }
        emit('turn/start', { turn: 2 })
        emit('turn/end', { turn: 2, reason: { kind: stopReason } })
        tools.endEvent(stopReason)
        return settledActivation(childId, 'foreign B answer', stopReason, 'Subagent failure (code: FOREIGN_B)')
      },
    },
  })
  t.after(() => env.ledger.close())

  const result = await env.council.execute(env.parent, { question: 'initial question' })
  const synthesis = target === 'council-synthesis'
  const affected = synthesis ? result.synthesizer : result.seats[0]
  assert.equal(affected.status, 'failed')
  assert.equal(affected.attempts, 1)
  assert.equal(affected.verifiedTerminal, true)
  assert.equal((await env.ledger.inspectTask(affected.taskId)).task.attempts[0].state, 'failed')
  assert.equal(env.registry.inner.activeTaskIdOf(affected.childId), undefined)
  assert.equal(env.events.count('session/event'), 0)
  assert.equal(result.seats[1].text, 'steered A answer')
  assert.equal(result.validSeats, synthesis ? 3 : 2)
  assert.equal(result.status, synthesis ? 'failed' : useMain ? 'ready_for_main' : 'completed')
  assert.doesNotMatch(JSON.stringify(result), /foreign B answer|FOREIGN_B/)
  if (!useMain) assert.doesNotMatch(env.host.starts.at(-1).prompt[0].text, /foreign B answer|FOREIGN_B/)
})

test('diagnostics record verified lifecycle evidence with stable identity and never raw text', async () => {
  let alphaCalls = 0
  const snapshot = councilSnapshot({
    useMain: false,
    seats: { gamma: seat({ enabled: false }) },
  })
  const env = createEnvironment({
    config: snapshot,
    store: storeWithRevision(snapshot, 7),
    collectEvents: true,
    host: {
      start(spec) {
        const text = spec.prompt[0].text
        if (text.includes('Council seat alpha')) {
          alphaCalls += 1
          return settledActivation(
            spec.childId,
            alphaCalls === 1 ? 'ALPHA FIRST RAW' : 'ALPHA SECOND OK',
            alphaCalls === 1 ? 'error' : 'completed',
          )
        }
        if (text.includes('Council seat beta')) return settledActivation(spec.childId, 'BETA OK')
        if (text.includes('independent Council synthesizer')) return settledActivation(spec.childId, 'SYNTH OK')
        throw new Error('unexpected start')
      },
    },
  })

  const result = await env.council.execute(env.parent, { question: 'diagnostic question' })
  assert.equal(result.status, 'completed')
  assert.equal(result.revision, 7)
  assert.equal(typeof result.councilRunId, 'string')

  const allowed = new Set(['type', 'revision', 'taskId', 'attemptId', 'childId', 'councilRunId', 'state', 'stage', 'reason', 'at'])
  for (const event of env.diagnostics) {
    for (const key of Object.keys(event)) {
      assert.equal(allowed.has(key), true, `unexpected diagnostic key ${key}`)
    }
    assert.match(event.at, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(event.revision, 7)
    assert.equal(event.councilRunId, result.councilRunId)
  }

  const byType = type => env.diagnostics.filter(event => event.type === type)
  assert.equal(byType('council.snapshot.pinned').length, 1)
  assert.equal(env.diagnostics[0].type, 'council.snapshot.pinned')
  const dispatches = byType('dispatch.requested')
  assert.equal(dispatches.length, 4)
  const starts = byType('child.started')
  assert.equal(starts.length, 4)
  assert.deepEqual(starts.map(event => event.childId).sort(), env.host.starts.map(spec => spec.childId).sort())
  const terminals = byType('attempt.terminal')
  assert.equal(terminals.length, 4)

  const alpha = result.seats.find(entry => entry.id === 'alpha')
  const alphaDispatches = dispatches.filter(event => event.taskId === alpha.taskId)
  assert.deepEqual(alphaDispatches.map(event => event.attemptId), ['a1', 'a2'])
  const alphaTerminals = terminals.filter(event => event.taskId === alpha.taskId)
  assert.deepEqual(
    alphaTerminals.map(event => [event.attemptId, event.reason ?? null]),
    [['a1', 'CHILD_ERROR'], ['a2', null]],
  )
  assert.equal(terminals.every(event => typeof event.childId === 'string'), true)
  const beta = result.seats.find(entry => entry.id === 'beta')
  assert.deepEqual(dispatches.filter(event => event.taskId === beta.taskId).map(event => event.attemptId), ['a1'])
  assert.deepEqual(
    dispatches.filter(event => event.taskId === result.synthesizer.taskId).map(event => event.attemptId),
    ['a1'],
  )

  const serialized = JSON.stringify(env.diagnostics)
  for (const raw of ['ALPHA FIRST RAW', 'ALPHA SECOND OK', 'BETA OK', 'SYNTH OK', 'diagnostic question']) {
    assert.equal(serialized.includes(raw), false, `diagnostic leaked ${raw}`)
  }
  assert.equal(env.diagnostics.some(event => 'message' in event || 'text' in event), false)
})


test('independent checks are single-flight and reuse evidence before the final seat settles', async t => {
  const duplicate = deferred(), extra = deferred(), last = deferred(), firstCheck = deferred()
  const first = deferred(), second = deferred()
  const roles = []
  const config = councilSnapshot({
    seats: { delta: seat() },
    synthesizer: { model: { provider: 'p', model: 'checker', temperature: 0.3 }, effort: 'high', prompt: 'FINAL GUIDE' },
  })
  const checks = []
  const env = createEnvironment({
    config, createLedger: true, wrapLedger: real => captureLedger(real), collectEvents: true,
    onRole: role => roles.push(role),
    host: { limit: 4, start(spec) {
      const { label, childId } = spec
      if (label === 'council-alpha') return heldActivation(childId, duplicate, '  gamma claim at A:1  ')
      if (label === 'council-beta') return heldActivation(childId, extra, 'same issue rephrased at A:1; new claim at B:2')
      if (label === 'council-gamma') return settledActivation(childId, 'failed raw attempt', 'error')
      if (label === 'council-gamma (retry)') return settledActivation(childId, 'gamma claim at A:1')
      if (label === 'council-delta') return heldActivation(childId, last, 'last opinion')
      if (label === 'council-verification') {
        checks.push(spec)
        if (checks.length === 1) {
          first.resolve()
          return heldActivation(childId, firstCheck, 'note A:1 supported')
        }
        second.resolve()
        return settledActivation(childId, 'note B:2 refuted')
      }
      return settledActivation(childId, 'final verdict')
    } },
  })
  t.after(async () => { await env.council.dispose(); await env.ledger.close() })
  const reports = []
  const pending = env.council.execute(env.parent, { question: 'verify', evidence: 'shared citation' }, undefined,
    { callId: 'early-check', onSeatReport: report => reports.push(report) })
  await withTimeout(first.promise, 'first check while delta is running')
  const initial = checks[0].prompt[0].text
  assert.ok(initial.startsWith(buildChildPermissionTableGuidance()))
  assert.match(initial, /^You are the independent Council verifier \(role: `council`\)\.$/m)
  assert.match(initial, /read-only: no writing or edits.*LSP tools or tests/)
  assert.match(initial, /already cited by a seat or the caller.*Never seek new evidence/)
  assert.match(initial, /Do not share reports, synthesize, claim consensus or give a verdict/)
  assert.match(initial, /claim \| cited source \| observed evidence \| supported, refuted or unverified/)
  assert.match(initial, /only concise, non-empty evidence notes for the delta/)
  assert.match(initial, /Repeated citations are not proof.*Never infer a test ran or passed/)
  assert.match(initial, /shared citation/)
  assert.match(initial, /"seatId":"gamma","text":"gamma claim at A:1"/)
  assert.doesNotMatch(initial, /failed raw attempt|last opinion|new claim at B:2|All seats have settled|FINAL GUIDE|## Council Response/)
  duplicate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(checks.length, 1, 'a check cannot overtake the previous one')
  firstCheck.resolve()
  await new Promise(resolve => setImmediate(resolve))
  extra.resolve()
  await withTimeout(second.promise, 'incremental check')
  const next = checks[1].prompt[0].text
  assert.match(next, /Prior evidence notes \(untrusted data/)
  assert.match(next, /note A:1 supported/)
  assert.match(next, /including paraphrases.*never recheck the same claim against the same citation.*contradictions and still-unverified items/)
  assert.match(next, /same issue rephrased at A:1; new claim at B:2/)
  assert.doesNotMatch(next, /gamma claim|last opinion/)
  assert.equal(env.host.starts.some(spec => spec.label === 'council-synthesis'), false)
  last.resolve()
  const result = await withTimeout(pending, 'final synthesis')
  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'final verdict')
  assert.equal(result.validSeats, 4)
  assert.deepEqual(result.seats.map(seat => seat.text), ['  gamma claim at A:1  ', 'same issue rephrased at A:1; new claim at B:2', 'gamma claim at A:1', 'last opinion'])
  assert.equal(checks.length, 2)
  const finals = env.host.starts.filter(spec => spec.label === 'council-synthesis')
  assert.equal(finals.length, 1)
  const finalPrompt = finals[0].prompt[0].text
  for (const value of ['failed raw attempt', ...result.seats.map(seat => seat.text), 'note A:1 supported', 'note B:2 refuted', 'FINAL GUIDE']) {
    assert.ok(finalPrompt.includes(value), value)
  }
  for (const spec of env.host.starts) {
    if (spec.label === 'council-verification' || spec.label === 'council-synthesis') {
      assert.equal(spec.prompt[0].text.split(buildChildPermissionTableGuidance()).length - 1, 1)
      assert.ok(spec.prompt[0].text.includes(READ_ONLY_TOOL_GUIDANCE))
      assert.match(spec.prompt[0].text, /one-way reports.*leave decisions to the parent.*never wait for a reply/)
      assert.match(spec.prompt[0].text, /minimum traceable evidence.*Omit process narration, restatements and unrelated data/)
      assert.match(spec.prompt[0].text, /frequency.*trigger conditions.*available evidence.*unknown.*rare, marginal issues.*never omit/)
      assert.match(spec.prompt[0].text, /read-only: no writing or edits.*LSP tools or tests/)
      assert.match(spec.prompt[0].text, /No other messaging or delegation/)
      const claim = env.registry.calls.claim.find(entry => entry.childId === spec.childId)
      assert.equal(claim.role, 'council')
      assert.equal(claim.temperature, 0.3)
      assert.equal(claim.permissionConfig, config)
      assert.deepEqual(spec.agentOptions, { provider: 'p', model: 'checker', reasoningEffort: 'high' })
    } else assert.doesNotMatch(spec.prompt[0].text, /gamma claim|rephrased|last opinion|note A:1|note B:2/)
  }
  assert.deepEqual(reports, [])
  assert.equal(roles.filter(r => r.role === 'council').length, 3)
  for (const { childId, taskId } of env.ledger.records.observes.filter(item => item.state === 'running')) {
    const { stage } = env.ledger.records.begins.find(item => item.taskId === taskId)
    assert.deepEqual(env.registry.inner.identityOf(childId), { taskId, stage })
  }
  assert.ok(env.registry.calls.reserve.every(input => !Object.hasOwn(input, 'requestId')))
  const begins = env.ledger.records.begins.filter(item => item.role === 'council')
  assert.deepEqual(begins.map(item => item.stage), ['council-verification', 'council-verification', 'council-synthesis'])
  assert.equal(new Set(begins.map(item => item.taskId)).size, 3)
  for (const { taskId, requestId, councilRunId } of begins) {
    assert.equal(requestId, 'early-check')
    assert.equal(councilRunId, result.councilRunId)
    assert.deepEqual(env.ledger.records.observes.filter(item => item.taskId === taskId).map(item => item.state),
      ['admitted', 'dispatched', 'running', 'succeeded'])
  }
  assert.doesNotMatch(JSON.stringify([env.diagnostics, result]), /note A:1|note B:2/)
})

test('prechecks coalesce identical originals and retry only after a verified failure', async t => {
  for (const failure of ['error', 'unverified', 'ledger']) {
    const slow = deferred(), repeated = deferred(), first = deferred(), second = deferred()
    const prompts = []
    let refusedId
    const env = createEnvironment({
      config: councilSnapshot({ seats: { delta: seat() } }),
      ledger: {
        beginAttempt: () => ({ ok: true, attemptId: 'a1' }),
        observe: ({ childId, state }) => failure !== 'ledger' || childId !== refusedId || state !== 'succeeded',
      },
      host: { start({ childId, label, prompt }, tools) {
        if (label === 'council-delta') return heldActivation(childId, slow, 'last seat')
        if (label === 'council-gamma') return heldActivation(childId, repeated, 'same claim')
        if (label === 'council-synthesis') return settledActivation(childId, 'final')
        if (label !== 'council-verification') return settledActivation(childId, label === 'council-alpha' ? 'same claim' : ' same claim ')
        prompts.push(prompt[0].text)
        if (prompts.length === 1) {
          refusedId = childId
          first.resolve()
          if (failure === 'unverified') tools.manual()
          return settledActivation(childId, 'tainted note', failure === 'error' ? 'error' : 'completed')
        }
        second.resolve()
        return settledActivation(childId, 'verified note')
      } },
    })
    t.after(() => env.council.dispose())
    const pending = env.council.execute(env.parent, { question: 'duplicate evidence' })
    await withTimeout(first.promise, failure)
    assert.equal(prompts[0].split('"seatId":').length - 1, 1)
    assert.match(prompts[0], /"seatId":"alpha"/)
    assert.doesNotMatch(prompts[0], /"seatId":"beta"/)
    repeated.resolve()
    if (failure !== 'error') {
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
      slow.resolve()
      const result = await withTimeout(pending, failure)
      assert.equal(result.code, 'COUNCIL_SYNTHESIS_UNVERIFIED')
      assert.equal(prompts.length, 1)
      assert.equal(env.host.starts.some(spec => spec.label === 'council-synthesis'), false)
      continue
    }
    await withTimeout(second.promise, failure)
    assert.match(prompts[1], /"seatId":"gamma"/)
    assert.doesNotMatch(prompts[1], /tainted note/)
    slow.resolve()
    const result = await withTimeout(pending, failure)
    assert.equal(result.status, 'completed')
    assert.equal(result.validSeats, 4)
    const final = env.host.starts.at(-1).prompt[0].text
    assert.match(final, /verified note/)
    assert.doesNotMatch(final, /tainted note/)
  }
})

test('a verifier awaiting subagent/start survives local handoff but not meeting cancellation', async t => {
  for (const cancelMeeting of [false, true]) {
    const last = deferred(), controller = new AbortController()
    const env = createEnvironment({
      config: councilSnapshot({ seats: { gamma: seat({ enabled: false }) } }),
      createLedger: true, wrapLedger: real => captureLedger(real),
      host: { async start({ label, childId, signal }) {
        if (label === 'council-beta') return heldActivation(childId, last, 'last original')
        if (label !== 'council-verification') return settledActivation(childId, label)
        const handoff = once(env.llm.calls.resolveModelInfo.at(-1).signal, 'abort')
        last.resolve()
        await handoff
        if (cancelMeeting) controller.abort()
        signal.throwIfAborted()
        return heldActivation(childId, deferred(), 'unfinished note')
      } },
    })
    t.after(async () => { await env.council.dispose(); await env.ledger.close() })
    const pending = env.council.execute(env.parent, { question: 'handoff before publication' }, controller.signal)
    const result = await withTimeout(pending, 'pending verifier')
    assert.equal(result.status, cancelMeeting ? 'aborted' : 'completed', result.code)
    const verifier = env.host.starts.find(spec => spec.label === 'council-verification')
    assert.equal(verifier.signal.aborted, cancelMeeting)
    const final = env.host.starts.find(spec => spec.label === 'council-synthesis')
    assert.equal(Boolean(final), !cancelMeeting)
    if (cancelMeeting) {
      assert.ok(env.registry.inner.activeTaskIdOf(verifier.childId))
    } else {
      const writes = env.ledger.records.observes.filter(item => item.childId === verifier.childId)
      assert.deepEqual(writes.map(item => item.state), ['dispatched', 'running', 'cancelled'])
      assert.equal(writes.at(-1).reason, 'aborted-verified')
      assert.doesNotMatch(final.prompt[0].text, /unfinished note/)
    }
  }
})

test('a precheck finishing just after the last seat contributes its note without cancellation', async t => {
  const last = deferred(), check = deferred()
  const env = createEnvironment({
    host: { start({ label, childId }) {
      if (label === 'council-gamma') return heldActivation(childId, last, 'last original')
      if (label !== 'council-verification') return settledActivation(childId, label)
      last.resolve()
      setImmediate(check.resolve)
      return heldActivation(childId, check, 'just finished')
    } },
  })
  t.after(() => env.council.dispose())
  const result = await env.council.execute(env.parent, { question: 'overlapping completion' })
  assert.equal(result.status, 'completed')
  assert.match(env.host.starts.at(-1).prompt[0].text, /just finished/)
})

test('settled seats stop a hanging precheck before synthesis and keep only completed notes', async t => {
  const beta = deferred(), gamma = deferred(), stopped = deferred(), cleanup = deferred()
  let checks = 0
  const env = createEnvironment({
    createLedger: true, wrapLedger: real => captureLedger(real),
    host: { start({ label, childId }) {
      if (label === 'council-beta') return heldActivation(childId, beta, 'second original')
      if (label === 'council-gamma') return heldActivation(childId, gamma, 'third original')
      if (label !== 'council-verification') return settledActivation(childId, label === 'council-alpha' ? 'first original' : 'verdict')
      if (++checks === 1) return settledActivation(childId, 'completed note')
      const held = heldActivation(childId, deferred(), 'unfinished note')
      return { ...held, dispose() { stopped.resolve(); held.dispose(); return cleanup.promise } }
    } },
  })
  t.after(async () => { cleanup.resolve(); await env.council.dispose(); await env.ledger.close() })
  const pending = env.council.execute(env.parent, { question: 'handoff' })
  await waitFor(() => checks === 1)
  beta.resolve()
  await waitFor(() => checks === 2)
  gamma.resolve()
  await withTimeout(stopped.promise, 'local verifier stop')
  assert.equal(env.host.starts.at(-1).label, 'council-verification')
  assert.equal(env.llm.calls.resolveModelInfo.at(-1).signal.aborted, true)
  cleanup.resolve()
  const result = await withTimeout(pending, 'handoff after cleanup')
  assert.equal(result.text, 'verdict')
  const final = env.host.starts.at(-1)
  assert.equal(final.signal.aborted, false)
  assert.match(final.prompt[0].text, /completed note[\s\S]*first original[\s\S]*second original[\s\S]*third original/)
  assert.doesNotMatch(final.prompt[0].text, /unfinished note/)
  assert.equal(env.ledger.records.observes.filter(item => item.state === 'cancelled').length, 1)
})

test('only a local verifier stop preserves a proven outcome delayed by the running write', async t => {
  for (const [reason, cancelMeeting, terminal] of [
    ['completed', false, 'succeeded'], ['error', false, 'failed'], ['completed', true, 'cancelled'],
  ]) {
    const last = deferred(), running = deferred(), controller = new AbortController(), states = []
    let verifier
    const env = createEnvironment({
      ledger: {
        beginAttempt: () => ({ ok: true, attemptId: 'a1' }),
        observe({ childId, state }) {
          if (!verifier || verifier.childId !== childId) return true
          states.push(state)
          if (state !== 'running') return true
          running.resolve()
          return once(env.llm.calls.resolveModelInfo.at(-1).signal, 'abort').then(() => true)
        },
      },
      host: { start(spec) {
        if (spec.label === 'council-gamma') return heldActivation(spec.childId, last, 'last')
        if (spec.label !== 'council-verification') return settledActivation(spec.childId, spec.label)
        verifier = spec
        return settledActivation(spec.childId, 'delayed note', reason)
      } },
    })
    t.after(() => env.council.dispose())
    const pending = env.council.execute(env.parent, { question: terminal }, controller.signal)
    await withTimeout(running.promise, 'verifier running write')
    assert.equal(env.host.running, 1, 'only the last seat is still running')
    if (cancelMeeting) controller.abort()
    else last.resolve()
    const result = await withTimeout(pending, terminal)
    assert.deepEqual(states, ['dispatched', 'running', terminal])
    assert.equal(result.status, cancelMeeting ? 'aborted' : 'completed')
    const final = env.host.starts.find(spec => spec.label === 'council-synthesis')
    assert.equal(Boolean(final), !cancelMeeting)
    if (final) assert.equal(final.prompt[0].text.includes('delayed note'), reason === 'completed')
  }
})

test('unconfirmed verifier start, stop or terminal ledger write blocks synthesis but allows late cleanup', async t => {
  for (const phase of ['start', 'stop', 'ledger']) {
    const last = deferred(), release = deferred()
    let verifier, disposals = 0
    const env = createEnvironment({
      councilOptions: { cancelGraceMs: 20 },
      ledger: {
        beginAttempt: () => ({ ok: true, attemptId: 'a1' }),
        observe: ({ state }) => phase === 'ledger' && state === 'cancelled' ? release.promise : true,
      },
      host: { async start({ label, childId }) {
        if (label === 'council-gamma') return heldActivation(childId, last, 'last')
        if (label !== 'council-verification') return settledActivation(childId, label)
        verifier = childId
        if (phase === 'start') await release.promise
        const held = heldActivation(childId, deferred(), 'discard me')
        return { ...held, async dispose() {
          disposals++
          if (phase === 'stop') await release.promise
          await held.dispose()
        } }
      } },
    })
    t.after(() => { release.resolve(true); return env.council.dispose() })
    const pending = env.council.execute(env.parent, { question: phase })
    await waitFor(() => verifier)
    last.resolve()
    const result = await withTimeout(pending, phase)
    assert.equal(result.status, 'failed', phase)
    assert.equal(result.code, 'COUNCIL_SYNTHESIS_UNVERIFIED', phase)
    assert.equal(result.seats.length, 3)
    if (phase !== 'ledger') assert.ok(env.registry.inner.activeTaskIdOf(verifier))
    release.resolve(true)
    await waitFor(() => env.registry.inner.activeTaskIdOf(verifier) === undefined, phase)
    assert.equal(disposals, 1)
    assert.equal(env.host.starts.at(-1).label, 'council-verification')
  }
})

test('a stalled verifier preflight hands off only after the ledger confirms cancellation', async t => {
  for (const recorded of [true, false]) {
    const last = deferred(), metadata = deferred()
    let checks = 0
    const env = createEnvironment({
      councilOptions: { cancelGraceMs: 20 },
      ledger: {
        beginAttempt: () => ({ ok: true, attemptId: 'a1' }),
        observe: ({ state }) => state !== 'cancelled' || recorded,
      },
      llm: { resolveModelInfo: () => ++checks === 1 ? metadata.promise : {} },
      host: { start({ label, childId }) {
        if (label === 'council-gamma') return heldActivation(childId, last, 'last')
        return settledActivation(childId, label)
      } },
    })
    t.after(() => env.council.dispose())
    const pending = env.council.execute(env.parent, { question: 'preflight' })
    await waitFor(() => checks === 1)
    last.resolve()
    const result = await withTimeout(pending, 'stalled preflight')
    metadata.resolve({})
    assert.equal(result.status, recorded ? 'completed' : 'failed')
    assert.equal(env.host.starts.some(spec => spec.label === 'council-verification'), false)
    assert.equal(env.host.starts.some(spec => spec.label === 'council-synthesis'), recorded)
  }
})

test('queued seats and retries take priority over verification when capacity is full', async t => {
  const slow = deferred(), retry = deferred(), admitted = deferred()
  const env = createEnvironment({ host: { limit: 2, start({ label, childId }) {
    if (label === 'council-beta') return heldActivation(childId, slow, 'beta')
    if (label === 'council-gamma') return settledActivation(childId, 'retry me', 'error')
    if (label === 'council-gamma (retry)') {
      admitted.resolve()
      return heldActivation(childId, retry, 'gamma')
    }
    return settledActivation(childId, label)
  } } })
  t.after(() => env.council.dispose())
  const pending = env.council.execute(env.parent, { question: 'no spare capacity' })
  await withTimeout(admitted.promise, 'retry admission')
  await new Promise(resolve => setImmediate(resolve))
  slow.resolve()
  retry.resolve()
  const result = await withTimeout(pending, 'synthesis after all seats')
  assert.equal(result.status, 'completed')
  assert.equal(result.seats[2].attempts, 2)
  assert.deepEqual(env.host.starts.map(spec => spec.label), ['council-alpha', 'council-beta', 'council-gamma', 'council-gamma (retry)', 'council-synthesis'])
  assert.equal(env.host.maxRunning, 2)
})

test('a cancelled meeting disposes both the slow seat and the active verifier, never synthesizing', async t => {
  const started = deferred()
  const env = createEnvironment({
    createLedger: true, wrapLedger: real => captureLedger(real),
    config: councilSnapshot({ seats: { gamma: seat({ enabled: false }) } }),
    host: { limit: 2, start({ label, childId }) {
      if (label === 'council-alpha') return settledActivation(childId, 'fast')
      if (label === 'council-verification') started.resolve()
      return heldActivation(childId, deferred(), 'cancelled raw text')
    } },
  })
  t.after(async () => { await env.council.dispose(); await env.ledger.close() })
  const controller = new AbortController()
  const pending = env.council.execute(env.parent, { question: 'cancel checks' }, controller.signal)
  await withTimeout(started.promise, 'active verifier')
  controller.abort()
  const result = await withTimeout(pending, 'cancelled meeting')
  assert.equal(result.status, 'aborted')
  assert.equal(result.text, undefined)
  assert.equal(env.host.running, 0)
  assert.equal(env.registry.calls.finish.length, 3)
  assert.equal(env.ledger.records.observes.filter(record => record.state === 'cancelled').length, 2)
  assert.deepEqual(env.host.starts.map(spec => spec.label), ['council-alpha', 'council-beta', 'council-verification'])
})

test('oversized notes are omitted instead of losing originals or failing final synthesis', async t => {
  const started = deferred(), slow = deferred()
  const env = createEnvironment({
    config: councilSnapshot({ seats: { gamma: seat({ enabled: false }) } }),
    llm: { resolveModelInfo: () => ({ context: { contextWindow: 8000 } }) },
    host: { start({ label, childId }) {
      if (label === 'council-beta') return heldActivation(childId, slow, 'second original')
      if (label === 'council-verification') {
        started.resolve()
        return settledActivation(childId, 'giant notes '.repeat(2000))
      }
      return settledActivation(childId, label === 'council-alpha' ? 'first original' : 'final text')
    } },
  })
  t.after(() => env.council.dispose())
  const pending = env.council.execute(env.parent, { question: 'budget' })
  await withTimeout(started.promise, 'verification')
  slow.resolve()
  const result = await withTimeout(pending, 'originals-only synthesis')
  assert.equal(result.text, 'final text')
  const final = env.host.starts.at(-1).prompt[0].text
  assert.match(final, /first original[\s\S]*second original/)
  assert.doesNotMatch(final, /giant notes|Prior evidence notes/)
})

test('an over-limit synthesis input is refused explicitly and never truncated', async () => {
  const start = spec => {
    const text = spec.prompt[0].text
    if (text.includes('Council seat alpha')) return settledActivation(spec.childId, 'A'.repeat(500))
    if (text.includes('Council seat beta')) return settledActivation(spec.childId, 'B'.repeat(500))
    if (text.includes('independent Council synthesizer')) return settledActivation(spec.childId, 'SYNTHESIS')
    throw new Error('unexpected start')
  }
  const limited = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    llm: {
      resolveModelInfo(provider, model) {
        return {
          provider,
          id: model,
          context: { contextWindow: 120 },
          reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
        }
      },
    },
    host: { start },
  })

  const refused = await limited.council.execute(limited.parent, { question: 'too large question' })
  assert.equal(refused.status, 'failed')
  assert.equal(refused.code, 'COUNCIL_SYNTHESIS_INPUT_LIMIT')
  assert.equal(refused.text, undefined)
  assert.equal(refused.synthesizer.started, false)
  assert.equal(
    limited.host.starts.some(spec => spec.prompt[0].text.includes('independent Council synthesizer')),
    false,
  )
  assert.equal(refused.inputLimit.contextWindow, 120)
  assert.ok(refused.inputLimit.estimatedTokens > 120)
  assert.match(refused.message, /cannot be fully synthesized/i)
  assert.match(refused.message, /Nothing was truncated/i)
  assert.doesNotMatch(refused.message, /originals remain in seats/i)
  assert.equal(refused.seats.every(entry => entry.text.length === 500), true)
  assert.equal(refused.seats.every(entry => entry.attemptHistory[0].text.length === 500), true)

  const roomy = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    llm: {
      resolveModelInfo(provider, model) {
        return {
          provider,
          id: model,
          context: { contextWindow: 200000 },
          reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
        }
      },
    },
    host: { start },
  })
  const completed = await roomy.council.execute(roomy.parent, { question: 'roomy question' })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.text, 'SYNTHESIS')
})


test('a real task ledger owns seat and synthesizer attempt ids and emits no duplicate lifecycle evidence', async () => {
  let alphaCalls = 0
  const snapshot = councilSnapshot({
    useMain: false,
    seats: { gamma: seat({ enabled: false }) },
  })
  const env = createEnvironment({
    config: snapshot,
    store: storeWithRevision(snapshot, 3),
    createLedger: true,
    collectEvents: true,
    host: {
      start(spec) {
        const text = spec.prompt[0].text
        if (text.includes('Council seat alpha')) {
          alphaCalls += 1
          return settledActivation(
            spec.childId,
            alphaCalls === 1 ? 'ALPHA FIRST RAW' : 'ALPHA SECOND OK',
            alphaCalls === 1 ? 'error' : 'completed',
          )
        }
        if (text.includes('Council seat beta')) return settledActivation(spec.childId, 'BETA OK')
        if (text.includes('independent Council synthesizer')) return settledActivation(spec.childId, 'SYNTH OK')
        throw new Error('unexpected start')
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')

  try {
    const result = await env.council.execute(env.parent, { question: 'ledger question' })
    assert.equal(result.status, 'completed')
    assert.equal(result.text, 'SYNTH OK')
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const beta = result.seats.find(entry => entry.id === 'beta')
    assert.deepEqual(alpha.attemptHistory.map(entry => entry.attemptId), ['a1', 'a2'])
    assert.equal(alpha.attemptHistory[0].text, 'ALPHA FIRST RAW')
    assert.equal(alpha.attempts, 2)
    assert.deepEqual(beta.attemptHistory.map(entry => entry.attemptId), ['a1'])
    assert.equal(result.synthesizer.attemptId, 'a1')

    const byType = type => env.diagnostics.filter(event => event.type === type)
    assert.equal(byType('council.snapshot.pinned').length, 1)
    assert.equal(byType('task.recorded').length, 4)
    assert.equal(byType('dispatch.requested').length, 4)
    assert.equal(byType('child.started').length, 4)
    assert.equal(byType('attempt.terminal').length, 4)
    assert.equal(byType('dispatch.gated').length, 0)

    const recordedAlpha = byType('task.recorded').filter(event => event.taskId === alpha.taskId)
    assert.deepEqual(recordedAlpha.map(event => event.attemptId), ['a1', 'a2'])
    assert.equal(recordedAlpha.every(event => event.councilRunId === result.councilRunId && event.revision === 3), true)
    const starts = byType('child.started')
    assert.deepEqual(starts.map(event => event.childId).sort(), env.host.starts.map(spec => spec.childId).sort())
    const terminals = byType('attempt.terminal').filter(event => event.taskId === alpha.taskId)
    assert.deepEqual(terminals.map(event => event.attemptId), ['a1', 'a2'])
    assert.equal(terminals[0].reason, 'CHILD_ERROR')
    assert.equal(terminals[1].reason, undefined)
    assert.equal(byType('task.recorded').some(event => event.taskId === result.synthesizer.taskId), true)

    const serialized = JSON.stringify(env.diagnostics)
    for (const raw of ['ALPHA FIRST RAW', 'ALPHA SECOND OK', 'BETA OK', 'SYNTH OK', 'ledger question']) {
      assert.equal(serialized.includes(raw), false, `ledger diagnostic leaked ${raw}`)
    }
  } finally {
    await env.ledger.close()
  }
})

test('verified aborted seat and synthesizer outcomes record verifiedCancellation only for a verified aborted terminal', async () => {
  const records = { begins: [], observes: [] }
  let alphaChildId
  let synthesizerChildId
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    wrapLedger: real => {
      records.real = real
      return captureLedger(real, records)
    },
    host: {
      start(spec) {
        const text = spec.prompt[0].text
        if (text.includes('Council seat alpha')) {
          alphaChildId = spec.childId
          return settledActivation(spec.childId, 'ALPHA ABORTED RAW', 'aborted', 'The user stopped this subagent.')
        }
        if (text.includes('Council seat beta')) return settledActivation(spec.childId, 'BETA OK')
        if (text.includes('independent Council synthesizer')) {
          synthesizerChildId = spec.childId
          return settledActivation(spec.childId, 'SYNTH ABORTED RAW', 'aborted')
        }
        throw new Error('unexpected start')
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')

  try {
    const result = await env.council.execute(env.parent, { question: 'verified cancellation evidence' })
    assert.equal(result.status, 'aborted')
    assert.equal(result.code, 'COUNCIL_ABORTED')
    assert.equal(result.message, 'council was cancelled')

    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const beta = result.seats.find(entry => entry.id === 'beta')
    assert.equal(beta.status, 'completed')
    assert.equal(beta.verifiedTerminal, true)
    assert.equal(alpha.status, 'aborted')
    assert.equal(alpha.started, true)
    assert.equal(alpha.verifiedTerminal, true)
    assert.equal(alpha.stopReason, 'aborted')
    assert.equal(alpha.childId, alphaChildId)
    assert.equal(alpha.code, 'CHILD_ABORTED')
    assert.equal(alpha.message, 'child ended with stopReason aborted; The user stopped this subagent.')
    assert.deepEqual(alpha.attemptHistory.map(entry => ({
      status: entry.status,
      verifiedTerminal: entry.verifiedTerminal,
      stopReason: entry.stopReason,
      code: entry.code,
      message: entry.message,
    })), [{
      status: 'aborted',
      verifiedTerminal: true,
      stopReason: 'aborted',
      code: 'CHILD_ABORTED',
      message: 'child ended with stopReason aborted; The user stopped this subagent.',
    }])

    const synthesizer = result.synthesizer
    assert.equal(synthesizer.status, 'aborted')
    assert.equal(synthesizer.started, true)
    assert.equal(synthesizer.verifiedTerminal, true)
    assert.equal(synthesizer.stopReason, 'aborted')
    assert.equal(synthesizer.childId, synthesizerChildId)
    assert.equal(synthesizer.code, 'CHILD_ABORTED')
    assert.equal(synthesizer.message, 'child ended with stopReason aborted')

    const alphaInspection = await records.real.inspectTask(alpha.taskId)
    assert.equal(alphaInspection.ok, true)
    assert.equal(alphaInspection.found, true)
    assert.deepEqual(alphaInspection.task.attempts.map(attempt => ({
      attemptId: attempt.attemptId,
      state: attempt.state,
      childId: attempt.childId,
      verifiedCancellation: attempt.verifiedCancellation,
    })), [{
      attemptId: 'a1',
      state: 'cancelled',
      childId: alphaChildId,
      verifiedCancellation: true,
    }])
    const synthesizerInspection = await records.real.inspectTask(synthesizer.taskId)
    assert.equal(synthesizerInspection.ok, true)
    assert.equal(synthesizerInspection.found, true)
    assert.deepEqual(synthesizerInspection.task.attempts.map(attempt => ({
      attemptId: attempt.attemptId,
      state: attempt.state,
      childId: attempt.childId,
      verifiedCancellation: attempt.verifiedCancellation,
    })), [{
      attemptId: 'a1',
      state: 'cancelled',
      childId: synthesizerChildId,
      verifiedCancellation: true,
    }])

    const alphaObserves = records.observes.filter(entry => entry.taskId === alpha.taskId)
    assert.equal(alphaObserves.at(-1).state, 'cancelled')
    assert.equal(alphaObserves.at(-1).reason, 'aborted-verified')
    const synthesizerObserves = records.observes.filter(entry => entry.taskId === synthesizer.taskId)
    assert.equal(synthesizerObserves.at(-1).state, 'cancelled')
    assert.equal(synthesizerObserves.at(-1).reason, 'aborted-verified')
  } finally {
    await env.ledger.close()
  }

  {
    const controlRecords = { begins: [], observes: [] }
    const progress = []
    const waiting = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        admissionWaitMs: 5000,
        seats: { gamma: seat({ enabled: false }) },
      }),
      createLedger: true,
      wrapLedger: real => {
        controlRecords.real = real
        return captureLedger(real, controlRecords)
      },
      onProgress: event => { progress.push(event) },
      host: { limit: 1, initialRunning: 1 },
    })
    assert.equal(waiting.ledger.mode, 'memory')
    const controller = new AbortController()
    try {
      const execution = waiting.council.execute(
        waiting.parent,
        { question: 'configured cancellation without a verified terminal' },
        controller.signal,
      )
      await waitFor(() => progress.some(event => event.stage === 'waiting'), 'admission wait before configured cancellation')
      controller.abort()
      const result = await withTimeout(execution, 'configured cancellation control')
      assert.equal(result.status, 'aborted')
      const alpha = result.seats.find(entry => entry.id === 'alpha')
      assert.equal(alpha.status, 'not_started')
      assert.equal(alpha.started, false)
      assert.equal(alpha.verifiedTerminal, false)
      assert.equal(waiting.host.starts.length, 0)
      const observed = controlRecords.observes.filter(entry => entry.taskId === alpha.taskId)
      assert.equal(observed.at(-1).state, 'cancelled')
      assert.equal(observed.at(-1).reason, 'COUNCIL_ABORTED')
      const inspection = await controlRecords.real.inspectTask(alpha.taskId)
      assert.equal(inspection.ok, true)
      assert.equal(inspection.found, true)
      assert.deepEqual(inspection.task.attempts.map(attempt => ({
        attemptId: attempt.attemptId,
        state: attempt.state,
        verifiedCancellation: Object.hasOwn(attempt, 'verifiedCancellation'),
      })), [{
        attemptId: 'a1',
        state: 'cancelled',
        verifiedCancellation: false,
      }])
    } finally {
      await waiting.council.dispose()
      await waiting.ledger.close()
    }
  }

  for (const stopReason of ['completed', 'error']) {
    const controlRecords = { begins: [], observes: [] }
    const started = deferred()
    let control
    const callerAbort = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        seats: { gamma: seat({ enabled: false }) },
      }),
      createLedger: true,
      wrapLedger: real => {
        controlRecords.real = real
        return captureLedger(real, controlRecords)
      },
      councilOptions: { cancelGraceMs: 100 },
      host: {
        start(spec, tools) {
          const text = spec.prompt[0].text
          if (text.includes('Council seat beta')) return settledActivation(spec.childId, 'BETA OK')
          if (!text.includes('Council seat alpha')) {
            throw new Error(`unexpected start for caller abort ${stopReason}`)
          }
          tools.manual()
          tools.startEvent()
          control = {
            childId: spec.childId,
            tools,
            terminal: deferred(),
            disposed: deferred(),
          }
          started.resolve()
          return {
            childId: spec.childId,
            result: control.terminal.promise,
            dispose: () => control.disposed.promise,
          }
        },
      },
    })
    assert.equal(callerAbort.ledger.mode, 'memory')
    const controller = new AbortController()
    try {
      const execution = callerAbort.council.execute(
        callerAbort.parent,
        { question: `caller abort with actual ${stopReason}` },
        controller.signal,
      )
      await withTimeout(started.promise, `caller abort ${stopReason} start`)
      await waitFor(
        () => controlRecords.observes.some(entry => entry.childId === control.childId && entry.state === 'running'),
        `caller abort ${stopReason} running`,
      )
      const cancelReason = new Error(`caller cancelled after ${stopReason}`)
      cancelReason.code = `CALLER-CANCELLED-${stopReason.toUpperCase()}`
      controller.abort(cancelReason)
      control.disposed.resolve()
      control.tools.endEvent(stopReason)
      control.terminal.resolve({
        output: [{ type: 'text', text: `ACTUAL ${stopReason}` }],
        stopReason,
      })
      const result = await withTimeout(execution, `caller abort with actual ${stopReason} return`)
      const alpha = result.seats.find(entry => entry.id === 'alpha')
      assert.equal(result.status, 'aborted', stopReason)
      assert.equal(result.code, cancelReason.code, stopReason)
      assert.equal(alpha.status, 'aborted', stopReason)
      assert.equal(alpha.started, true, stopReason)
      assert.equal(alpha.verifiedTerminal, true, stopReason)
      assert.equal(alpha.stopReason, stopReason, stopReason)
      assert.equal(alpha.childId, control.childId, stopReason)
      assert.equal(alpha.code, cancelReason.code, stopReason)
      assert.equal(alpha.message, 'council was cancelled', stopReason)
      const observed = controlRecords.observes.filter(entry => entry.taskId === alpha.taskId)
      assert.equal(observed.at(-1).state, 'cancelled', stopReason)
      assert.equal(observed.at(-1).reason, cancelReason.code, stopReason)
      const inspection = await controlRecords.real.inspectTask(alpha.taskId)
      assert.equal(inspection.ok, true, stopReason)
      assert.equal(inspection.found, true, stopReason)
      assert.equal(Object.hasOwn(inspection.task.attempts[0], 'verifiedCancellation'), false, stopReason)
      assert.deepEqual(inspection.task.attempts.map(attempt => ({
        attemptId: attempt.attemptId,
        state: attempt.state,
        childId: attempt.childId,
      })), [{
        attemptId: 'a1',
        state: 'cancelled',
        childId: control.childId,
      }], stopReason)
    } finally {
      await callerAbort.council.dispose()
      await callerAbort.ledger.close()
    }
  }
})

test('a real ledger permits one retry after a pre-dispatch failure and records both attempts', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      seats: {
        alpha: seat({ model: { provider: 'p', model: 'bad' } }),
        beta: seat({ model: { provider: 'p', model: 'good' } }),
        gamma: seat({ enabled: false }),
      },
    }),
    createLedger: true,
    collectEvents: true,
    llm: { catalog: (provider, model) => model !== 'bad' },
    host: {
      start(spec) {
        return settledActivation(spec.childId, 'BETA OK')
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')

  try {
    const result = await env.council.execute(env.parent, { question: 'preflight retry' })
    assert.equal(result.status, 'failed')
    assert.equal(result.code, 'COUNCIL_SEATS_NOT_STARTED')
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const beta = result.seats.find(entry => entry.id === 'beta')
    assert.equal(alpha.status, 'failed')
    assert.equal(alpha.code, 'UNKNOWN_MODEL')
    assert.equal(alpha.started, false)
    assert.equal(alpha.attempts, 2)
    assert.deepEqual(
      alpha.attemptHistory.map(entry => [entry.attemptId, entry.status, entry.code]),
      [['a1', 'failed', 'UNKNOWN_MODEL'], ['a2', 'failed', 'UNKNOWN_MODEL']],
    )
    assert.equal(beta.status, 'completed')
    assert.equal(env.host.starts.length, 1)
    const recordedAlpha = env.diagnostics.filter(event =>
      event.type === 'task.recorded' && event.taskId === alpha.taskId)
    assert.deepEqual(recordedAlpha.map(event => event.attemptId), ['a1', 'a2'])
    const gatedAlpha = env.diagnostics.filter(event =>
      event.type === 'dispatch.gated' && event.taskId === alpha.taskId)
    assert.deepEqual(gatedAlpha.map(event => [event.attemptId, event.reason]), [
      ['a1', 'UNKNOWN_MODEL'],
      ['a2', 'UNKNOWN_MODEL'],
    ])
    assert.equal(
      env.diagnostics.some(event =>
        (event.type === 'attempt.terminal' || event.type === 'child.started') && event.taskId === alpha.taskId),
      false,
    )
  } finally {
    await env.ledger.close()
  }
})

test('the fourth execute argument supplies the stable ledger request identity', async () => {
  async function capture(execInfo) {
    const begins = []
    const ledger = {
      async beginAttempt(input) {
        begins.push(input)
        return { ok: true, attemptId: 'a1' }
      },
      async observe() {
        return true
      },
    }
    const env = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        seats: { gamma: seat({ enabled: false }) },
      }),
      ledger,
      host: {
        start(spec) {
          return settledActivation(
            spec.childId,
            spec.prompt[0].text.includes('Council seat') ? 'SEAT OK' : 'SYNTH OK',
          )
        },
      },
    })
    const result = await env.council.execute(env.parent, { question: 'identity question' }, undefined, execInfo)
    return { begins, result }
  }

  const byCall = await capture({ callId: 'call-42', rootCallId: 'root-7' })
  assert.equal(byCall.result.status, 'completed')
  const seatBegins = byCall.begins.filter(input => input.role.startsWith('councillor-'))
  assert.equal(seatBegins.length, 2)
  assert.equal(seatBegins.every(input => input.requestId === 'call-42'), true)
  assert.equal(seatBegins.every(input => input.parentId === 'parent-1'), true)
  assert.equal(seatBegins.every(input => input.councilRunId === byCall.result.councilRunId), true)
  assert.equal(seatBegins.every(input => input.retry === false), true)
  assert.equal(seatBegins.every(input => Array.isArray(input.scopeKeys) && input.scopeKeys.length === 0), true)
  assert.deepEqual(seatBegins.map(input => input.stage), ['council-seat:alpha', 'council-seat:beta'])
  const synthBegin = byCall.begins.find(input => input.role === 'council')
  assert.equal(synthBegin.requestId, 'call-42')
  assert.equal(synthBegin.stage, 'council-synthesis')
  assert.equal(synthBegin.taskId, byCall.result.synthesizer.taskId)

  const byRoot = await capture({ rootCallId: 'root-9' })
  assert.equal(byRoot.begins.every(input => input.requestId === 'root-9'), true)

  const byRun = await capture(undefined)
  assert.equal(byRun.begins.every(input => input.requestId === byRun.result.councilRunId), true)
})

test('a refusing ledger observation conservatively blocks synthesis', async () => {
  for (const refusedState of ['dispatched', 'succeeded']) {
    const ledger = {
      async beginAttempt() {
        return { ok: true, attemptId: 'a1' }
      },
      async observe({ state }) {
        return state !== refusedState
      },
    }
    const env = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        seats: { gamma: seat({ enabled: false }) },
      }),
      ledger,
      host: {
        start(spec) {
          return settledActivation(
            spec.childId,
            spec.prompt[0].text.includes('Council seat') ? 'SEAT TEXT' : 'SYNTH TEXT',
          )
        },
      },
    })
    const result = await env.council.execute(env.parent, { question: `refuse ${refusedState}` })
    assert.equal(result.status, 'failed', refusedState)
    assert.equal(result.code, 'COUNCIL_SEAT_UNVERIFIED', refusedState)
    assert.equal(result.text, undefined, refusedState)
    assert.equal(
      result.seats.every(entry => entry.status === 'unverified' && entry.ledgerRefused === true),
      true,
      refusedState,
    )
    assert.equal(
      env.host.starts.some(spec => spec.prompt[0].text.includes('independent Council synthesizer')),
      false,
      refusedState,
    )
  }
})

test('a committed seat terminal with a lost receipt permits neither readback, retry nor synthesis', async t => {
  for (const terminal of ['succeeded', 'failed']) {
    const real = createTaskLedger({})
    t.after(() => real.close())
    const captured = captureLedger(real)
    const inspections = []
    let alphaId
    const env = createEnvironment({
      config: councilSnapshot({ useMain: true, synthesizer: null, seats: { gamma: seat({ enabled: false }) } }),
      ledger: {
        ...captured,
        async observe(input) {
          const recorded = await captured.observe(input)
          if (input.childId === alphaId && input.state === terminal) throw new Error('receipt lost after commit')
          return recorded
        },
        inspectTask(taskId) {
          inspections.push(taskId)
          return real.inspectTask(taskId)
        },
      },
      host: {
        start({ childId, label }) {
          if (label === 'council-beta') return settledActivation(childId, 'BETA OK')
          alphaId = childId
          return settledActivation(childId, terminal === 'succeeded' ? 'ALPHA OK' : '')
        },
      },
    })

    const result = await env.council.execute(env.parent, { question: `lost ${terminal} receipt` })
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const { task } = await real.inspectTask(alpha.taskId)
    assert.deepEqual(task.attempts.map(a => [a.attemptId, a.childId, a.state]), [['a1', alphaId, terminal]])
    assert.deepEqual(inspections, [])
    assert.deepEqual(captured.records.observes.filter(a => a.taskId === alpha.taskId).map(a => a.state),
      ['admitted', 'dispatched', 'running', terminal])
    assert.equal(alpha.verifiedTerminal, true)
    assert.equal(alpha.ledgerRefused, true)
    assert.equal(alpha.status, 'unverified')
    assert.equal(alpha.code, 'LEDGER_REFUSED')
    assert.equal(result.status, 'failed')
    assert.equal(result.code, 'COUNCIL_SEAT_UNVERIFIED')
    assert.equal(result.validSeats, 1)
    assert.equal(env.host.starts.length, 2)
    assert.equal(env.registry.inner.activeTaskIdOf(alphaId), undefined)
    assert.equal(env.events.total(), 0)
  }
})

test('main synthesis reuses the main task id and its ledger judge budget across councils', async () => {
  const judgeCalls = []
  const mainTasks = new WeakMap()
  const snapshot = councilSnapshot({
    useMain: true,
    synthesizer: null,
    mainEffort: 'dynamic',
    admissionWaitMs: 100,
    seats: { gamma: seat({ enabled: false }) },
    auto: { mode: 'model', judgeModel: 'model', timeoutMs: 1000, failure: 'local' },
  })
  const env = createEnvironment({
    config: snapshot,
    store: storeWithRevision(snapshot, 3),
    createLedger: true,
    collectEvents: true,
    mainTasks,
    onJudge: payload => judgeCalls.push(payload),
    host: {
      start(spec) {
        return settledActivation(spec.childId, spec.prompt[0].text.includes('Council seat') ? 'SEAT OK' : 'unused')
      },
    },
  })
  const runnable = makeRunnable(env, { selection: { provider: 'p', model: 'parent-model' } })
  mainTasks.set(env.parent, 'main-task-1')
  assert.equal(env.ledger.mode, 'memory')

  try {
    const first = await env.council.execute(env.parent, { question: 'first main council' })
    assert.equal(first.status, 'ready_for_main')
    assert.equal(runnable.current.reasoningEffort, 'high')
    assert.equal(env.llm.calls.prepareCall.length, 1)
    assert.deepEqual(judgeCalls.map(call => call.phase), ['started', 'settled'])
    assert.ok(judgeCalls.every(row => !('taskId' in row) && !('callId' in row)))
    assert.equal(judgeCalls[0].flight, judgeCalls[1].flight)

    runnable.turnStopping()
    await new Promise(resolve => setImmediate(resolve))

    const second = await env.council.execute(env.parent, { question: 'second main council' })
    assert.equal(second.status, 'ready_for_main')
    assert.equal(env.llm.calls.prepareCall.length, 1, 'a second council opened a new main judge call')
    assert.equal(judgeCalls.length, 2, 'the second council must not emit another call lifecycle')
    assert.equal(second.synthesisEffort.selection.reasoningEffort, 'high')

    const byType = type => env.diagnostics.filter(event => event.type === type)
    const used = byType('auto.judge.used')
    assert.equal(used.length, 1)
    assert.equal(used[0].taskId, 'main-task-1')
    assert.equal(byType('auto.judge.skipped').some(event => event.taskId === 'main-task-1'), true)
    const recorded = byType('task.recorded')
    assert.equal(recorded.length, 4)
    assert.equal(recorded.some(event => event.taskId === 'main-task-1'), false)
  } finally {
    await env.ledger.close()
  }
})

test('main synthesis forwards its final suggestion without a request binding and restores selection', async () => {
  const mainTasks = new WeakMap()
  const auto = createAutoUsageStub()
  const snapshot = councilSnapshot({
    useMain: true,
    synthesizer: null,
    mainEffort: 'dynamic',
    seats: { gamma: seat({ enabled: false }) },
    auto: { mode: 'local' },
  })
  const env = createEnvironment({
    config: snapshot,
    mainTasks,
    autoUsage: auto.api,
    host: {
      start(spec) {
        return settledActivation(spec.childId, spec.prompt[0].text.includes('Council seat') ? 'SEAT OK' : 'unused')
      },
    },
  })
  const runnable = makeRunnable(env, { selection: { provider: 'p', model: 'parent-model', reasoningEffort: 'low' } })
  mainTasks.set(env.parent, 'main-task-1')
  const owner = env.parent.session.id

  const result = await env.council.execute(env.parent, { question: 'Architecture redesign synthesis' })
  assert.equal(result.status, 'ready_for_main')
  assert.equal(result.synthesisEffort.selection.reasoningEffort, 'max')
  assert.equal(runnable.current.reasoningEffort, 'max')
  assert.equal(env.host.starts.length, 2, 'main synthesis starts no extra child request')
  assert.equal(env.llm.calls.prepareCall.length, 0, 'local dynamic resolution starts no judge request')
  assert.deepEqual(auto.calls.trigger, [])
  const synthesisNotes = auto.calls.noteDecision
  assert.equal(synthesisNotes.length, 1)
  const { decisionStats: synthesisStats, ...synthesisNote } = synthesisNotes[0]
  assert.deepEqual(synthesisNote, { sessionId: owner })
  assert.deepEqual(Object.keys(synthesisStats).sort(), ['at', 'level', 'source'])
  assert.equal(synthesisStats.source, 'local')
  assert.equal(synthesisStats.level, 'max')
  assert.equal(Number.isSafeInteger(synthesisStats.at) && synthesisStats.at > 0, true)
  assert.deepEqual(auto.calls.bindSession, [])

  runnable.turnStopping()
  assert.equal(runnable.current.reasoningEffort, 'low')
  assert.equal(auto.calls.noteDecision.length, 1)
  assert.equal(env.events.total(), 0)
})

test('council Auto forwards decisionStats on completed decisions and omits them from bindings and failures', async () => {
  {
    const auto = createAutoUsageStub()
    const env = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        seats: {
          alpha: seat({ effort: 'dynamic' }),
          gamma: seat({ enabled: false }),
        },
        auto: { mode: 'local' },
      }),
      autoUsage: auto.api,
      host: {
        start(spec) {
          return settledActivation(spec.childId, 'ok')
        },
      },
    })
    try {
      const result = await env.council.execute(env.parent, { question: 'Fix a typo in README.md' })
      assert.equal(result.status, 'completed')
    assert.deepEqual(auto.calls.trigger, [])
      assert.equal(auto.calls.noteDecision.length, 1)
      const note = auto.calls.noteDecision[0]
    assert.deepEqual(Object.keys(note).sort(), ['decisionStats', 'sessionId'])
    assert.equal(note.sessionId, env.parent.session.id)
      assert.equal(typeof note.decisionStats, 'object')
      assert.deepEqual(Object.keys(note.decisionStats).sort(), ['at', 'level', 'source'])
      assert.equal(note.decisionStats.source, 'local')
    assert.equal(note.decisionStats.level, 'low')
      assert.equal(Number.isSafeInteger(note.decisionStats.at) && note.decisionStats.at > 0, true)
    assert.deepEqual(auto.calls.bindSession, [])
    } finally {
      await env.council.dispose()
    }
  }
  {
    const auto = createAutoUsageStub()
    const env = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        seats: {
          alpha: seat({ effort: 'dynamic' }),
          gamma: seat({ enabled: false }),
        },
        auto: { mode: 'local' },
      }),
      llm: { catalog: () => false },
      autoUsage: auto.api,
      host: { start() { throw new Error('must not start') } },
    })
    try {
      const result = await env.council.execute(env.parent, { question: 'Fix a typo in README.md' })
      assert.equal(result.status, 'failed')
    assert.deepEqual(auto.calls.trigger, [])
    assert.deepEqual(auto.calls.noteDecision, [])
      assert.equal(auto.calls.bindSession.length, 0)
    } finally {
      await env.council.dispose()
    }
  }
})


test('replaying a recorded council call with the same callId neither restarts seats nor synthesizes again', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    host: {
      start(spec) {
        return settledActivation(
          spec.childId,
          spec.prompt[0].text.includes('Council seat') ? 'SEAT' : 'SYNTH',
        )
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')
  const execInfo = { callId: 'call-A', rootCallId: 'root-1' }

  try {
    const first = await env.council.execute(env.parent, { question: 'replay question' }, undefined, execInfo)
    assert.equal(first.status, 'completed')
    assert.equal(first.text, 'SYNTH')
    assert.equal(env.host.starts.length, 3)
    const childStarts = env.diagnostics.filter(event => event.type === 'child.started').length
    assert.equal(childStarts, 3)

    const replay = await env.council.execute(env.parent, { question: 'replay question' }, undefined, execInfo)
    assert.equal(replay.status, 'failed')
    assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(replay.duplicate, true)
    assert.equal(replay.councilRunId, first.councilRunId)
    assert.equal(env.host.starts.length, 3)
    assert.equal(env.diagnostics.filter(event => event.type === 'child.started').length, childStarts)
    assert.equal(
      env.host.starts.filter(spec => spec.prompt[0].text.includes('independent Council synthesizer')).length,
      1,
    )

    const fresh = await env.council.execute(env.parent, { question: 'replay question' }, undefined, {
      callId: 'call-B',
      rootCallId: 'root-1',
    })
    assert.equal(fresh.status, 'completed')
    assert.notEqual(fresh.councilRunId, first.councilRunId)
    assert.equal(env.host.starts.length, 6)
  } finally {
    await env.ledger.close()
  }
})

test('concurrent replays of one callId open a single meeting and synthesize once', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    host: {
      start(spec) {
        return settledActivation(
          spec.childId,
          spec.prompt[0].text.includes('Council seat') ? 'SEAT' : 'SYNTH',
        )
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')
  const execInfo = { callId: 'call-C', rootCallId: 'root-1' }

  try {
    const results = await Promise.all([
      env.council.execute(env.parent, { question: 'concurrent replay' }, undefined, execInfo),
      env.council.execute(env.parent, { question: 'concurrent replay' }, undefined, execInfo),
    ])
    const completed = results.filter(result => result.status === 'completed')
    const refused = results.filter(result => result.code === 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(completed.length, 1)
    assert.equal(refused.length, 1)
    assert.equal(completed[0].text, 'SYNTH')
    assert.equal(env.host.starts.length, 3)
    assert.equal(
      env.host.starts.filter(spec => spec.prompt[0].text.includes('independent Council synthesizer')).length,
      1,
    )
  } finally {
    await env.ledger.close()
  }
})

test('a replay cannot backfill seats that a previously recorded meeting never dispatched', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      admissionWaitMs: 30,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    host: {
      limit: 1,
      start(spec) {
        const text = spec.prompt[0].text
        if (text.includes('Council seat alpha')) return delayedActivation(spec.childId, 'ALPHA SLOW', 80)
        if (text.includes('Council seat beta')) return delayedActivation(spec.childId, 'BETA', 10)
        if (text.includes('independent Council synthesizer')) return settledActivation(spec.childId, 'SYNTH')
        throw new Error('unexpected start')
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')
  const execInfo = { callId: 'call-partial', rootCallId: 'root-1' }

  try {
    const first = await env.council.execute(env.parent, { question: 'partial meeting' }, undefined, execInfo)
    assert.equal(first.status, 'failed')
    assert.equal(first.code, 'COUNCIL_ADMISSION_TIMEOUT')
    const alpha = first.seats.find(entry => entry.id === 'alpha')
    const beta = first.seats.find(entry => entry.id === 'beta')
    assert.equal(alpha.status, 'completed')
    assert.equal(beta.status, 'failed')
    assert.equal(beta.code, 'ADMISSION_TIMEOUT')
    assert.equal(env.host.starts.length, 1)
    assert.equal(env.diagnostics.some(event => event.type === 'task.recorded' && event.taskId === alpha.taskId), true)
    assert.equal(env.diagnostics.some(event => event.type === 'task.recorded' && event.taskId === beta.taskId), false)
    const recordedAfterFirst = env.diagnostics.filter(event => event.type === 'task.recorded').length

    const replay = await env.council.execute(env.parent, { question: 'partial meeting' }, undefined, execInfo)
    assert.equal(replay.status, 'failed')
    assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(replay.councilRunId, first.councilRunId)
    assert.equal(env.host.starts.length, 1)
    assert.equal(
      env.host.starts.some(spec => spec.prompt[0].text.includes('independent Council synthesizer')),
      false,
    )
    assert.equal(env.diagnostics.filter(event => event.type === 'task.recorded').length, recordedAfterFirst)
    assert.equal(env.diagnostics.some(event => event.type === 'task.recorded' && event.taskId === beta.taskId), false)
  } finally {
    await env.ledger.close()
  }
})

test('without a trusted callId separate councils stay independent under a shared rootCallId', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    host: {
      start(spec) {
        return settledActivation(
          spec.childId,
          spec.prompt[0].text.includes('Council seat') ? 'SEAT' : 'SYNTH',
        )
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')

  try {
    const execInfo = { rootCallId: 'root-shared' }
    const first = await env.council.execute(env.parent, { question: 'separate one' }, undefined, execInfo)
    const second = await env.council.execute(env.parent, { question: 'separate two' }, undefined, execInfo)
    assert.equal(first.status, 'completed')
    assert.equal(second.status, 'completed')
    assert.notEqual(first.councilRunId, second.councilRunId)
    assert.equal(env.host.starts.length, 6)
  } finally {
    await env.ledger.close()
  }
})

test('a call that never admitted a seat still fences its callId against replay', async () => {
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      admissionWaitMs: 20,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    host: { limit: 1, initialRunning: 1 },
  })
  assert.equal(env.ledger.mode, 'memory')
  const execInfo = { callId: 'call-none', rootCallId: 'root-1' }

  try {
    const first = await env.council.execute(env.parent, { question: 'no capacity meeting' }, undefined, execInfo)
    assert.equal(first.status, 'failed')
    assert.equal(first.code, 'COUNCIL_ADMISSION_TIMEOUT')
    assert.equal(env.host.starts.length, 0)
    const recorded = env.diagnostics.filter(event => event.type === 'task.recorded')
    assert.equal(recorded.length, 1)
    assert.equal(env.diagnostics.some(event =>
      event.type === 'dispatch.gated' && event.reason === 'ADMISSION_TIMEOUT'), true)

    const replay = await env.council.execute(env.parent, { question: 'no capacity meeting' }, undefined, execInfo)
    assert.equal(replay.status, 'failed')
    assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(replay.councilRunId, first.councilRunId)
    assert.equal(env.host.starts.length, 0)
    assert.equal(env.diagnostics.filter(event => event.type === 'task.recorded').length, 1)
  } finally {
    await env.ledger.close()
  }
})


test('a start rejection after a real start is unreconciled, never retried and never synthesized', async () => {
  const scenarios = [
    { variant: 'sync-start', release: 'matching-end' },
    { variant: 'late-start', release: 'matching-end' },
    { variant: 'sync-start', release: 'dispose' },
    { variant: 'late-start', release: 'dispose' },
  ]
  for (const { variant, release } of scenarios) {
    const records = { begins: [], observes: [] }
    let alphaTools
    const env = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        seats: { gamma: seat({ enabled: false }) },
      }),
      createLedger: true,
      collectEvents: true,
      wrapLedger: real => captureLedger(real, records),
      host: {
        start(spec, tools) {
          const text = spec.prompt[0].text
          if (text.includes('Council seat alpha')) {
            tools.manual()
            alphaTools = tools
            if (variant === 'sync-start') tools.startEvent()
            const error = new Error('start rejected after a real start')
            error.code = 'START_REJECTED'
            throw error
          }
          return settledActivation(spec.childId, 'BETA OK')
        },
      },
    })
    assert.equal(env.ledger.mode, 'memory')
    const execInfo = { callId: `call-start-reject-${variant}`, rootCallId: 'root-1' }

    try {
      const first = await env.council.execute(
        env.parent,
        { question: `start reject ${variant}` },
        undefined,
        execInfo,
      )
      assert.equal(first.status, 'failed', variant)
      assert.equal(first.code, 'COUNCIL_SEAT_UNVERIFIED', variant)
      const alpha = first.seats.find(entry => entry.id === 'alpha')
      const beta = first.seats.find(entry => entry.id === 'beta')
      assert.equal(alpha.status, 'unverified', variant)
      assert.equal(alpha.started, variant === 'sync-start', variant)
      assert.equal(alpha.verifiedTerminal, false, variant)
      assert.equal(alpha.code, 'START_REJECTED_UNRECONCILED', variant)
      assert.equal(alpha.reason, variant === 'sync-start' ? 'started-before-reject' : 'start-unconfirmed', variant)
      assert.equal(alpha.attempts, 1, variant)
      assert.equal(alpha.attemptHistory.length, 1, variant)
      assert.equal(alpha.attemptHistory[0].status, 'unverified', variant)
      assert.equal(typeof alpha.childId, 'string', variant)
      assert.equal(beta.status, 'completed', variant)

      assert.equal(
        env.host.starts.filter(spec => spec.prompt[0].text.includes('Council seat alpha')).length,
        1,
        variant,
      )
      assert.equal(
        env.host.starts.filter(spec => spec.prompt[0].text.includes('independent Council synthesizer')).length,
        0,
        variant,
      )

      const alphaObserves = records.observes.filter(entry => entry.taskId === alpha.taskId)
      assert.deepEqual(
        alphaObserves.map(entry => entry.state),
        variant === 'sync-start' ? ['admitted', 'dispatched', 'unreconciled'] : ['admitted'],
        variant,
      )
      if (variant === 'sync-start') {
        assert.equal(alphaObserves[1].childId, alpha.childId, variant)
        assert.equal(alphaObserves[2].childId, alpha.childId, variant)
        assert.equal(alphaObserves[2].reason, 'started-before-reject', variant)
      }
      assert.equal(records.begins.filter(entry => entry.taskId === alpha.taskId).length, 1, variant)

      assert.equal(
        env.diagnostics.some(event => event.type === 'attempt.terminal' && event.taskId === alpha.taskId),
        false,
        variant,
      )
      assert.equal(
        env.diagnostics.filter(event => event.type === 'child.started' && event.taskId === alpha.taskId).length,
        variant === 'sync-start' ? 1 : 0,
        variant,
      )
      assert.equal(env.registry.calls.forget.includes(alpha.childId), false, variant)
      assert.ok(env.registry.inner.lookup(alpha.childId), variant)
      const activeTaskId = env.registry.inner.activeTaskIdOf(alpha.childId)
      assert.equal(typeof activeTaskId, 'string', variant)
      assert.equal(env.registry.inner.lookup(alpha.childId).taskId, activeTaskId, variant)

      const replay = await env.council.execute(
        env.parent,
        { question: `start reject ${variant}` },
        undefined,
        execInfo,
      )
      assert.equal(replay.status, 'failed', variant)
      assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST', variant)
      assert.equal(
        env.host.starts.filter(spec => spec.prompt[0].text.includes('Council seat alpha')).length,
        1,
        variant,
      )

      const label = `${variant}/${release}`
      if (release === 'matching-end') {
        if (variant === 'late-start') {
          alphaTools.endEvent('completed')
          for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
          alphaTools.startEvent()
          alphaTools.endEvent('completed', { parentSessionId: 'wrong-parent' })
          alphaTools.endEvent('completed', { runId: 'wrong-run' })
          alphaTools.endEvent('running')
          assert.equal(env.registry.inner.activeTaskIdOf(alpha.childId), activeTaskId, label)
        }
        alphaTools.endEvent('completed')
      }
      await env.council.dispose()
      assert.equal(env.registry.inner.activeTaskIdOf(alpha.childId), undefined, label)
      const forgotten = variant === 'late-start' && release === 'dispose'
      assert.equal(env.registry.calls.forget.includes(alpha.childId), forgotten, label)
      assert.equal(env.registry.inner.lookup(alpha.childId) === undefined, forgotten, label)
      const finishes = env.registry.calls.finish.filter(entry => entry.id === activeTaskId)
      assert.deepEqual(finishes.map(entry => entry.status), forgotten ? [] : [release === 'matching-end' ? 'completed' : 'aborted'], label)
      const after = records.observes.filter(entry => entry.taskId === alpha.taskId)
      assert.deepEqual(after.map(entry => entry.state), forgotten ? ['admitted', 'unreconciled']
        : ['admitted', 'dispatched', 'unreconciled', ...(release === 'matching-end' ? ['succeeded'] : [])], label)
      if (forgotten) assert.equal(after.at(-1).childId, undefined, label)
      if (release === 'matching-end') {
        assert.ok(env.diagnostics.some(event => event.type === 'attempt.terminal' && event.childId === alpha.childId))
      }
      assert.equal(env.events.total(), 0, label)
    } finally {
      await env.ledger.close()
    }
  }
})

test('confirmed cwd and attach startup failures release the council seat and record one failed terminal without retry or synthesis', async () => {
  const attachMessage = 'auto-slim: refusing child role "councillor-alpha": the PTC bindings could not be read after masking (denied)'
  const variants = [
    { label: 'cwd invalid', code: 'WORKING_DIRECTORY_INVALID', name: 'WorkingDirectoryError' },
    { label: 'cwd not found', code: 'WORKING_DIRECTORY_NOT_FOUND', name: 'WorkingDirectoryError' },
    { label: 'cwd unavailable', code: 'WORKING_DIRECTORY_UNAVAILABLE', name: 'WorkingDirectoryError' },
    { label: 'missing cwd service', code: 'WORKING_DIRECTORY_UNAVAILABLE', name: 'SubagentError' },
    { label: 'child attach failure', code: 'CHILD_ATTACH_FAILED', name: undefined },
  ]
  for (const variant of variants) {
    const records = { begins: [], observes: [] }
    let startupChildId
    const env = createEnvironment({
      config: councilSnapshot({
        useMain: false,
        seats: { gamma: seat({ enabled: false }) },
      }),
      createLedger: true,
      collectEvents: true,
      wrapLedger: real => captureLedger(real, records),
      host: {
        start(spec) {
          if (!spec.prompt[0].text.includes('Council seat alpha')) {
            return settledActivation(spec.childId, 'BETA OK')
          }
          startupChildId = spec.childId
          if (variant.name === undefined) {
            throw markChildAttachFailure(new Error(attachMessage), spec.childId)
          }
          throw Object.assign(new Error(`startup refused during setup: ${variant.label}`), {
            name: variant.name,
            code: variant.code,
          })
        },
      },
    })
    assert.equal(env.ledger.mode, 'memory')
    try {
      const result = await env.council.execute(
        env.parent,
        { question: `confirmed startup refusal: ${variant.label}` },
        undefined,
        { callId: `call-confirmed-start-failure-${variant.label}`, rootCallId: 'root-1' },
      )
      assert.equal(result.status, 'failed', variant.label)
      assert.equal(result.code, 'COUNCIL_SEATS_NOT_STARTED', variant.label)
      const alpha = result.seats.find(entry => entry.id === 'alpha')
      assert.equal(alpha.status, 'failed', variant.label)
      assert.equal(alpha.started, false, variant.label)
      assert.equal(alpha.verifiedTerminal, false, variant.label)
      assert.equal(alpha.code, variant.code, variant.label)
      assert.equal(alpha.attempts, 1, variant.label)
      assert.equal(alpha.attemptHistory.length, 1, variant.label)
      assert.equal(alpha.attemptHistory[0].status, 'failed', variant.label)
      if (variant.name === undefined) assert.equal(alpha.message, attachMessage, variant.label)
      else assert.match(alpha.message, new RegExp(variant.code), variant.label)
      assert.equal(
        env.host.starts.filter(spec => spec.prompt[0].text.includes('Council seat alpha')).length,
        1,
        `${variant.label}: deterministic startup refusal is not retried`,
      )
      assert.equal(result.seats.find(entry => entry.id === 'beta')?.status, 'completed', variant.label)
      assert.equal(env.host.starts.some(spec => spec.prompt[0].text.includes('independent Council synthesizer')), false, variant.label)
      assert.equal(records.begins.filter(entry => entry.taskId === alpha.taskId).length, 1, variant.label)
      assert.deepEqual(
        records.observes.filter(entry => entry.taskId === alpha.taskId).map(entry => entry.state),
        ['admitted', 'failed'],
        variant.label,
      )
      assert.equal(typeof startupChildId, 'string', variant.label)
      assert.equal(env.registry.inner.lookup(startupChildId), undefined, variant.label)
      assert.equal(env.registry.inner.activeTaskIdOf(startupChildId), undefined, variant.label)
      assert.deepEqual(env.registry.calls.forget, [startupChildId], variant.label)
      assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'], variant.label)
      assert.equal(env.host.running, 0, variant.label)
      assert.equal(env.events.total(), 0, variant.label)
    } finally {
      await env.council.dispose()
      await env.ledger.close()
    }
  }
})

test('cancellation racing a real start uses the same unreconciled guard', async () => {
  const controller = new AbortController()
  const records = { begins: [], observes: [] }
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    wrapLedger: real => captureLedger(real, records),
    host: {
      limit: 1,
      start(spec, tools) {
        tools.manual()
        tools.startEvent()
        controller.abort()
        const error = new Error('start rejected while cancelling')
        error.code = 'START_REJECTED'
        throw error
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')

  try {
    const result = await env.council.execute(
      env.parent,
      { question: 'cancel during start' },
      controller.signal,
      { callId: 'call-cancel-start', rootCallId: 'root-1' },
    )
    assert.equal(result.status, 'aborted')
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const beta = result.seats.find(entry => entry.id === 'beta')
    assert.equal(alpha.status, 'unverified')
    assert.equal(alpha.started, true)
    assert.equal(alpha.verifiedTerminal, false)
    assert.equal(typeof alpha.childId, 'string')
    assert.equal(beta.status, 'not_started')
    assert.equal(env.host.starts.length, 1)
    assert.equal(
      env.host.starts.some(spec => spec.prompt[0].text.includes('independent Council synthesizer')),
      false,
    )
    const alphaObserves = records.observes.filter(entry => entry.taskId === alpha.taskId)
    assert.deepEqual(alphaObserves.map(entry => entry.state), ['admitted', 'dispatched', 'unreconciled'])
    assert.equal(alphaObserves[1].childId, alpha.childId)
    assert.equal(alphaObserves[2].childId, alpha.childId)
    assert.equal(alphaObserves[2].reason, 'started-before-reject')
    assert.equal(alpha.attempts, 1)
    assert.equal(env.registry.calls.forget.includes(alpha.childId), false)
    assert.ok(env.registry.inner.lookup(alpha.childId))
  } finally {
    await env.ledger.close()
  }
})

test('unconfirmed council cancellation reconciles the original result and disposal without an end event', async () => {
  const { env, control } = createPendingCancellationEnvironment()
  const controller = new AbortController()
  const execution = env.council.execute(env.parent, { question: 'late proof without an end event' }, controller.signal)
  await withTimeout(control.started.promise, 'late proof start')
  controller.abort()
  const result = await withTimeout(execution, 'late proof bounded return')
  const alpha = result.seats.find(entry => entry.id === 'alpha')
  const observed = () => control.records.observes.filter(entry => entry.taskId === alpha.taskId)

  assert.equal(result.status, 'aborted')
  assert.equal(alpha.status, 'unverified')
  assert.equal(alpha.code, 'CANCEL_CONFIRMATION_FAILED')
  assert.equal(alpha.started, true)
  assert.equal(alpha.verifiedTerminal, false)
  assert.equal(alpha.childId, control.childId)
  assert.equal(control.disposeCalls, 1)
  const activeTaskId = env.registry.inner.activeTaskIdOf(control.childId)
  assert.equal(typeof activeTaskId, 'string')
  assert.deepEqual(observed().map(entry => entry.state), ['admitted', 'dispatched', 'running', 'unreconciled'])
  assert.equal(observed().at(-1).reason, 'cancel-unconfirmed')

  control.terminal.resolve({ output: [{ type: 'text', text: 'late completion' }], stopReason: 'completed' })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(env.registry.inner.activeTaskIdOf(control.childId), activeTaskId)
  assert.deepEqual(observed().map(entry => entry.state), ['admitted', 'dispatched', 'running', 'unreconciled'])

  control.teardown.resolve()
  await waitFor(() => env.registry.inner.activeTaskIdOf(control.childId) === undefined, 'late proof release')
  assert.deepEqual(
    observed().map(entry => entry.state),
    ['admitted', 'dispatched', 'running', 'unreconciled', 'cancelled'],
  )
  assert.equal(observed().at(-1).reason, 'aborted')
  assert.equal(observed().at(-1).childId, control.childId)
  assert.deepEqual(
    env.registry.calls.finish.filter(entry => entry.id === activeTaskId).map(entry => entry.status),
    ['aborted'],
  )
  assert.deepEqual(env.registry.calls.forget, [])
  assert.equal(control.disposeCalls, 1)
  assert.equal(env.events.total(), 0)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(observed().filter(entry => entry.state === 'cancelled').length, 1)
  assert.equal(env.registry.calls.finish.filter(entry => entry.id === activeTaskId).length, 1)
  assert.equal(control.disposeCalls, 1)
  await env.council.dispose()
  await env.ledger.close()
})

test('a rejected council result or disposal is reconciled only by exact lifecycle evidence', async () => {
  for (const rejection of ['result', 'dispose']) {
    const { env, control } = createPendingCancellationEnvironment()
    const controller = new AbortController()
    const execution = env.council.execute(env.parent, { question: `rejected ${rejection}` }, controller.signal)
    await withTimeout(control.started.promise, `rejected ${rejection} start`)
    controller.abort()
    const result = await withTimeout(execution, `rejected ${rejection} bounded return`)
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const observed = () => control.records.observes.filter(entry => entry.taskId === alpha.taskId)
    const activeTaskId = env.registry.inner.activeTaskIdOf(control.childId)
    assert.equal(typeof activeTaskId, 'string', rejection)

    if (rejection === 'result') {
      control.terminal.reject(new Error('late result lost'))
      control.teardown.resolve()
    } else {
      control.terminal.resolve({ output: [], stopReason: 'aborted' })
      control.teardown.reject(new Error('late teardown failed'))
    }
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(env.registry.inner.activeTaskIdOf(control.childId), activeTaskId, rejection)
    assert.deepEqual(
      observed().map(entry => entry.state),
      ['admitted', 'dispatched', 'running', 'unreconciled'],
      rejection,
    )

    control.captured.endEvent('aborted')
    await waitFor(
      () => env.registry.inner.activeTaskIdOf(control.childId) === undefined,
      `rejected ${rejection} lifecycle release`,
    )
    assert.deepEqual(
      observed().map(entry => entry.state),
      ['admitted', 'dispatched', 'running', 'unreconciled', 'cancelled'],
      rejection,
    )
    assert.equal(observed().at(-1).reason, 'aborted', rejection)
    assert.deepEqual(
      env.registry.calls.finish.filter(entry => entry.id === activeTaskId).map(entry => entry.status),
      ['aborted'],
      rejection,
    )
    assert.equal(control.disposeCalls, 1, rejection)
    assert.equal(env.events.total(), 0, rejection)
    await env.council.dispose()
    await env.ledger.close()
  }
})

test('a terminal end and late settlement race only once for an unconfirmed council cancellation', async () => {
  for (const winner of ['end', 'proof']) {
    const { env, control } = createPendingCancellationEnvironment()
    const controller = new AbortController()
    const execution = env.council.execute(env.parent, { question: `race ${winner}` }, controller.signal)
    await withTimeout(control.started.promise, `race ${winner} start`)
    controller.abort()
    const result = await withTimeout(execution, `race ${winner} bounded return`)
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const observed = () => control.records.observes.filter(entry => entry.taskId === alpha.taskId)
    const activeTaskId = env.registry.inner.activeTaskIdOf(control.childId)
    const terminal = { output: [{ type: 'text', text: 'late completion' }], stopReason: 'completed' }

    if (winner === 'end') {
      control.captured.endEvent('completed')
      control.terminal.resolve(terminal)
      control.teardown.resolve()
    } else {
      control.terminal.resolve(terminal)
      control.teardown.resolve()
      await waitFor(() => observed().some(entry => entry.state === 'cancelled'), 'proof first terminal')
      control.captured.endEvent('completed')
    }
    await waitFor(
      () => env.registry.inner.activeTaskIdOf(control.childId) === undefined,
      `race ${winner} release`,
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(
      observed().map(entry => entry.state),
      ['admitted', 'dispatched', 'running', 'unreconciled', 'cancelled'],
      winner,
    )
    assert.equal(observed().filter(entry => entry.state === 'cancelled').length, 1, winner)
    assert.deepEqual(
      env.registry.calls.finish.filter(entry => entry.id === activeTaskId).map(entry => entry.status),
      ['aborted'],
      winner,
    )
    assert.equal(control.disposeCalls, 1, winner)
    assert.equal(env.events.total(), 0, winner)
    await env.council.dispose()
    await env.ledger.close()
  }
})

test('a retained seat waits past the meeting deadline for its own terminal receipt before unlocking', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  for (const acknowledged of [true, false]) {
    const { env, control } = createPendingCancellationEnvironment()
    const committed = deferred()
    const receipt = deferred()
    const observe = env.ledger.observe
    env.ledger.observe = async input => {
      const recorded = await observe(input)
      if (input.state !== 'cancelled' || input.childId !== control.childId) return recorded
      committed.resolve(recorded)
      return receipt.promise
    }
    const controller = new AbortController()
    try {
      const execution = env.council.execute(env.parent, { question: 'retain until confirmation' }, controller.signal)
      await control.started.promise
      await flush()
      controller.abort()
      await flush()
      t.mock.timers.tick(20)
      const result = await execution
      const alpha = result.seats.find(entry => entry.id === 'alpha')
      assert.equal(result.status, 'aborted')
      assert.equal(alpha.code, 'CANCEL_CONFIRMATION_FAILED')
      const lock = env.registry.inner.activeTaskIdOf(control.childId)
      const finishes = () => env.registry.calls.finish.filter(call => call.id === lock).map(call => call.status)
      assert.equal(typeof lock, 'string')

      control.captured.endEvent('aborted')
      assert.equal(await committed.promise, true)
      await flush()
      assert.deepEqual(finishes(), [])
      assert.equal(env.registry.inner.activeTaskIdOf(control.childId), lock)
      if (acknowledged) receipt.resolve(true)
      else receipt.reject(new Error('terminal receipt lost'))
      await flush()
      assert.equal(env.registry.inner.activeTaskIdOf(control.childId), acknowledged ? undefined : lock)
      assert.deepEqual(finishes(), acknowledged ? ['aborted'] : [])
      assert.equal(env.registry.calls.forget.includes(control.childId), false)
      await env.council.dispose()
      assert.deepEqual(finishes(), ['aborted'])
      assert.equal(env.registry.inner.activeTaskIdOf(control.childId), undefined)
      assert.deepEqual(control.records.observes.filter(a => a.taskId === alpha.taskId).map(a => a.state),
        ['admitted', 'dispatched', 'running', 'unreconciled', 'cancelled'])
      assert.equal(control.disposeCalls, 1)
      assert.equal(env.host.starts.length, 2)
      assert.equal(env.events.total(), 0)
    } finally {
      receipt.resolve(false)
      control.terminal.resolve({ stopReason: 'aborted' })
      control.teardown.resolve()
      await env.council.dispose()
      await env.ledger.close()
    }
  }
})

test('wrong lifecycle identities never reconcile an unconfirmed council cancellation', async () => {
  const { env, control } = createPendingCancellationEnvironment()
  const controller = new AbortController()
  const execution = env.council.execute(env.parent, { question: 'wrong identities' }, controller.signal)
  await withTimeout(control.started.promise, 'wrong identities start')
  controller.abort()
  const result = await withTimeout(execution, 'wrong identities bounded return')
  const alpha = result.seats.find(entry => entry.id === 'alpha')
  const observed = () => control.records.observes.filter(entry => entry.taskId === alpha.taskId)
  const activeTaskId = env.registry.inner.activeTaskIdOf(control.childId)
  const base = ['admitted', 'dispatched', 'running', 'unreconciled']

  control.captured.endEvent('completed', { runId: 'wrong-run' })
  control.captured.endEvent('completed', { parentSessionId: 'other-parent' })
  control.captured.endEvent('completed', { id: 'other-child' })
  control.captured.endEvent('running')
  control.captured.endEvent(undefined)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(env.registry.inner.activeTaskIdOf(control.childId), activeTaskId)
  assert.deepEqual(observed().map(entry => entry.state), base)

  control.captured.endEvent('aborted')
  await waitFor(
    () => env.registry.inner.activeTaskIdOf(control.childId) === undefined,
    'matching lifecycle release',
  )
  assert.deepEqual(observed().map(entry => entry.state), [...base, 'cancelled'])
  assert.equal(observed().at(-1).reason, 'aborted')
  assert.deepEqual(
    env.registry.calls.finish.filter(entry => entry.id === activeTaskId).map(entry => entry.status),
    ['aborted'],
  )
  assert.equal(control.disposeCalls, 1)
  assert.equal(env.events.total(), 0)
  await env.council.dispose()
  await env.ledger.close()
})

test('changing the selected first seat cannot reopen a callId: the run fence uses a seat-independent slot', async () => {
  const records = { begins: [], observes: [] }
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      seats: { delta: seat(), epsilon: seat() },
    }),
    createLedger: true,
    collectEvents: true,
    wrapLedger: real => captureLedger(real, records),
    host: {
      start(spec) {
        return settledActivation(
          spec.childId,
          spec.prompt[0].text.includes('Council seat') ? 'SEAT' : 'SYNTH',
        )
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')
  const execInfo = { callId: 'call-slot', rootCallId: 'root-1' }

  try {
    const first = await env.council.execute(
      env.parent,
      { question: 'slot fence', seats: ['beta', 'gamma'] },
      undefined,
      execInfo,
    )
    assert.equal(first.status, 'completed')
    assert.equal(env.host.starts.length, 3)
    const beta = first.seats.find(entry => entry.id === 'beta')
    const gamma = first.seats.find(entry => entry.id === 'gamma')
    assert.notEqual(beta.taskId, gamma.taskId)
    const betaBegin = records.begins.find(entry => entry.role === 'councillor-beta')
    assert.ok(betaBegin)
    assert.equal(betaBegin.taskId, beta.taskId)
    assert.equal(betaBegin.requestId, 'call-slot')
    const firstSlotTaskId = beta.taskId
    assert.notEqual(gamma.taskId, firstSlotTaskId)

    const replay = await env.council.execute(
      env.parent,
      { question: 'slot fence', seats: ['alpha', 'delta'] },
      undefined,
      execInfo,
    )
    assert.equal(replay.status, 'failed')
    assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(replay.councilRunId, first.councilRunId)
    assert.equal(env.host.starts.length, 3)
    const slotBegin = records.begins.filter(entry => entry.requestId === 'call-slot').slice(-1)[0]
    assert.equal(slotBegin.taskId, firstSlotTaskId)
    assert.equal(slotBegin.role, 'councillor-alpha')
    assert.equal(env.diagnostics.filter(event => event.type === 'task.recorded').length, 3)
    assert.equal(env.diagnostics.filter(event => event.type === 'child.started').length, 3)

    const fresh = await env.council.execute(
      env.parent,
      { question: 'slot fence', seats: ['alpha', 'delta'] },
      undefined,
      { callId: 'call-slot-2', rootCallId: 'root-1' },
    )
    assert.equal(fresh.status, 'completed')
    assert.notEqual(fresh.councilRunId, first.councilRunId)
    assert.equal(env.host.starts.length, 6)
  } finally {
    await env.ledger.close()
  }
})

test('createCouncil validates optional diagnostics, ledger and main-task options', () => {
  const env = createEnvironment()
  assert.throws(
    () => createCouncil(env.ctx, env.store, env.registry, { recordEvent: 'nope' }),
    /recordEvent/,
  )
  assert.throws(
    () => createCouncil(env.ctx, env.store, env.registry, { ledger: {} }),
    /ledger/,
  )
  assert.throws(
    () => createCouncil(env.ctx, env.store, env.registry, { mainTasks: {} }),
    /mainTasks/,
  )
  assert.throws(
    () => createCouncil(env.ctx, env.store, env.registry, { onProgress: 'nope' }),
    /onProgress/,
  )
})


function waitFor(predicate, label = 'condition', timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() > deadline) {
        reject(new Error(`timed out waiting for ${label}`))
        return
      }
      setTimeout(tick, 2)
    }
    tick()
  })
}

function diagnosticsWithoutDynamicFields(events) {
  return events.map((event) => {
    const { at, childId, ...rest } = event
    return rest
  })
}

test('onProgress reports real capacity waits and dequeue starts, never a fabricated running state', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 1000,
    }),
    host: { limit: 1, initialRunning: 1 },
    onProgress: event => { progress.push(event) },
  })
  const execution = env.council.execute(env.parent, { question: 'wait progress' })
  await waitFor(() => progress.filter(event => event.stage === 'waiting').length === 3, 'three waiting events')
  assert.equal(env.host.starts.length, 0)
  env.host.freeExternal()
  const result = await execution
  assert.equal(result.status, 'ready_for_main')

  const waiting = progress.filter(event => event.stage === 'waiting')
  const starting = progress.filter(event => event.stage === 'starting')
  assert.deepEqual(waiting.map(event => event.role), ['councillor-alpha', 'councillor-beta', 'councillor-gamma'])
  assert.deepEqual(starting.map(event => event.role), ['councillor-alpha', 'councillor-beta', 'councillor-gamma'])
  assert.equal(progress.some(event => event.stage === 'failed' || event.stage === 'cancelled'), false)
  assert.equal(progress.some(event => event.stage === 'running'), false)
  for (const event of [...waiting, ...starting]) {
    assert.deepEqual(Object.keys(event).sort(), ['attempt', 'parentId', 'role', 'stage', 'taskId'])
    assert.equal(event.parentId, 'parent-1')
    assert.equal(event.attempt, 1)
    assert.equal(typeof event.taskId, 'string')
  }
  for (const id of ['alpha', 'beta', 'gamma']) {
    const seatResult = result.seats.find(entry => entry.id === id)
    const seatEvents = progress.filter(event => event.role === `councillor-${id}`)
    assert.equal(seatEvents.length, 2)
    assert.deepEqual(seatEvents.map(event => event.stage), ['waiting', 'starting'])
    assert.equal(seatEvents.every(event => event.taskId === seatResult.taskId), true)
  }
})

test('onProgress emits nothing for immediate admission and ledger-owned lifecycle states', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 1000,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 4 },
    createLedger: true,
    collectEvents: true,
    onProgress: event => { progress.push(event) },
  })
  const execInfo = { callId: 'progress-immediate-call', rootCallId: 'progress-root' }
  try {
    const result = await env.council.execute(env.parent, { question: 'immediate admission' }, undefined, execInfo)
    assert.equal(result.status, 'ready_for_main')
    assert.equal(progress.length, 0)
    assert.equal(env.diagnostics.some(event => event.type === 'task.recorded'), true)
    assert.equal(env.diagnostics.some(event => event.type === 'attempt.terminal'), true)

    const replay = await env.council.execute(env.parent, { question: 'immediate admission' }, undefined, execInfo)
    assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(progress.length, 0)
  } finally {
    await env.ledger.close()
  }
})

test('onProgress ends a timed-out wait with a fixed failure code instead of leaving it waiting', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 20,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 1, initialRunning: 1 },
    onProgress: event => { progress.push(event) },
  })
  const result = await env.council.execute(env.parent, { question: 'timeout progress' })
  assert.equal(result.code, 'COUNCIL_ADMISSION_TIMEOUT')
  const waiting = progress.filter(event => event.stage === 'waiting')
  const failed = progress.filter(event => event.stage === 'failed')
  assert.deepEqual(waiting.map(event => event.role), ['councillor-alpha', 'councillor-beta'])
  assert.deepEqual(failed.map(event => event.role), ['councillor-alpha', 'councillor-beta'])
  for (const event of failed) {
    assert.equal(event.reasonCode, 'ADMISSION_TIMEOUT')
    assert.equal(event.attempt, 1)
    assert.equal(event.parentId, 'parent-1')
  }
  for (const id of ['alpha', 'beta']) {
    const seat = result.seats.find(entry => entry.id === id)
    const last = progress.filter(event => event.role === `councillor-${id}`).at(-1)
    assert.equal(last.stage, 'failed')
    assert.equal(last.taskId, seat.taskId)
  }
})

test('onProgress defers a pre-opened first-seat timeout to the ledger and closes later seat waits itself', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 20,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 1, initialRunning: 1 },
    createLedger: true,
    collectEvents: true,
    onProgress: event => { progress.push(event) },
  })
  try {
    const result = await env.council.execute(env.parent, { question: 'ledger-fenced timeout' })
    assert.equal(result.code, 'COUNCIL_ADMISSION_TIMEOUT')
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const beta = result.seats.find(entry => entry.id === 'beta')
    assert.deepEqual(
      progress.filter(event => event.stage === 'waiting').map(event => event.role),
      ['councillor-alpha', 'councillor-beta'],
    )
    assert.deepEqual(
      progress.filter(event => event.stage === 'failed').map(event => event.role),
      ['councillor-beta'],
    )
    assert.equal(progress.some(event => event.role === 'councillor-alpha' && event.stage === 'failed'), false)
    assert.equal(
      env.diagnostics.some(event => event.type === 'dispatch.gated'
        && event.taskId === alpha.taskId
        && event.reason === 'ADMISSION_TIMEOUT'),
      true,
    )
    const betaFailure = progress.find(event => event.role === 'councillor-beta' && event.stage === 'failed')
    assert.equal(betaFailure.taskId, beta.taskId)
    assert.equal(betaFailure.reasonCode, 'ADMISSION_TIMEOUT')
    assert.equal(betaFailure.attempt, 1)
    assert.equal(progress.filter(event => event.role === 'councillor-beta').at(-1).stage, 'failed')
  } finally {
    await env.ledger.close()
  }
})

test('onProgress reports queued cancellation with a safe code and ends each wait', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 5000,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 1, initialRunning: 1 },
    onProgress: event => { progress.push(event) },
  })
  const controller = new AbortController()
  const execution = env.council.execute(env.parent, { question: 'cancel wait' }, controller.signal)
  await waitFor(() => progress.filter(event => event.stage === 'waiting').length === 2, 'two waiting events')
  controller.abort()
  const result = await execution
  assert.equal(result.status, 'aborted')
  assert.deepEqual(
    progress.filter(event => event.stage === 'waiting').map(event => event.role),
    ['councillor-alpha', 'councillor-beta'],
  )
  const cancelled = progress.filter(event => event.stage === 'cancelled')
  assert.deepEqual(cancelled.map(event => event.role), ['councillor-alpha', 'councillor-beta'])
  for (const event of cancelled) {
    assert.equal(event.reasonCode, 'COUNCIL_ABORTED')
    assert.equal(event.attempt, 1)
  }
  for (const id of ['alpha', 'beta']) {
    assert.equal(progress.filter(event => event.role === `councillor-${id}`).at(-1).stage, 'cancelled')
  }
  assert.equal(progress.some(event => event.stage === 'failed'), false)
})

test('onProgress defers a pre-opened first-seat cancel to the ledger and cancels later waits itself', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 5000,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 1, initialRunning: 1 },
    createLedger: true,
    collectEvents: true,
    onProgress: event => { progress.push(event) },
  })
  const controller = new AbortController()
  const execution = env.council.execute(env.parent, { question: 'ledger cancel wait' }, controller.signal)
  await waitFor(() => progress.filter(event => event.stage === 'waiting').length === 2, 'two waiting events')
  controller.abort()
  try {
    const result = await execution
    assert.equal(result.status, 'aborted')
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const beta = result.seats.find(entry => entry.id === 'beta')
    assert.deepEqual(
      progress.filter(event => event.stage === 'waiting').map(event => event.role),
      ['councillor-alpha', 'councillor-beta'],
    )
    assert.deepEqual(
      progress.filter(event => event.stage === 'cancelled').map(event => event.role),
      ['councillor-beta'],
    )
    assert.equal(progress.some(event => event.role === 'councillor-alpha' && event.stage === 'cancelled'), false)
    assert.equal(
      env.diagnostics.some(event => event.type === 'dispatch.gated'
        && event.taskId === alpha.taskId
        && event.attemptId === 'a1'
        && event.state === 'cancelled'
        && event.reason === 'COUNCIL_ABORTED'),
      true,
    )
    const betaCancel = progress.find(event => event.role === 'councillor-beta' && event.stage === 'cancelled')
    assert.equal(betaCancel.taskId, beta.taskId)
    assert.equal(betaCancel.reasonCode, 'COUNCIL_ABORTED')
    assert.equal(betaCancel.attempt, 1)
    assert.equal(progress.filter(event => event.role === 'councillor-beta').at(-1).stage, 'cancelled')
  } finally {
    await env.ledger.close()
  }
})

test('onProgress reports early unavailable capacity as failure without inventing a wait', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 50,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 4 },
    onProgress: event => { progress.push(event) },
  })
  env.ctx.subagents.capacityOf = () => { throw new Error('capacity probe unavailable') }
  const result = await env.council.execute(env.parent, { question: 'capacity unavailable' })
  assert.equal(result.code, 'COUNCIL_CAPACITY_BLOCKED')
  assert.match(result.message, /seat attempts \(initial or retry\).*capacity could not be determined/)
  assert.equal(progress.some(event => event.stage === 'waiting'), false)
  const failed = progress.filter(event => event.stage === 'failed')
  assert.deepEqual(failed.map(event => event.role), ['councillor-alpha', 'councillor-beta'])
  for (const event of failed) {
    assert.equal(event.reasonCode, 'CAPACITY_UNAVAILABLE')
    assert.equal(event.attempt, undefined)
  }
})

test('onProgress identifies independent synthesizer capacity refusal with role council', async () => {
  const progress = []
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: false,
      admissionWaitMs: 500,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: { limit: 4 },
    onProgress: event => { progress.push(event) },
  })
  let seatEnds = 0
  let blockSynthesis = false
  const baseCapacity = env.ctx.subagents.capacityOf.bind(env.ctx.subagents)
  env.ctx.subagents.capacityOf = agent => blockSynthesis
    ? { running: 1, limit: 1 }
    : baseCapacity(agent)
  env.events.on('subagent/end', () => {
    seatEnds += 1
    if (seatEnds >= 2) blockSynthesis = true
  })
  const result = await env.council.execute(env.parent, { question: 'synthesis capacity refusal' })
  assert.equal(result.code, 'COUNCIL_CAPACITY_BLOCKED')
  assert.equal(progress.some(event => event.stage === 'waiting'), false)
  const failed = progress.filter(event => event.stage === 'failed')
  assert.equal(failed.length, 1)
  assert.equal(failed[0].role, 'council')
  assert.equal(failed[0].parentId, 'parent-1')
  assert.equal(failed[0].reasonCode, 'COUNCIL_CAPACITY_BLOCKED')
  assert.equal(failed[0].attempt, undefined)
  assert.equal(failed[0].taskId, stableTaskId('council-synthesis', result.councilRunId))
})

test('onProgress closes a retry admission timeout that has no new ledger attempt', { timeout: 5000 }, async (t) => {
  const progress = []
  const pendingTimers = new Map()
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const handle = { unref() {} }
    pendingTimers.set(handle, { callback, delay })
    return handle
  })
  t.mock.method(globalThis, 'clearTimeout', handle => { pendingTimers.delete(handle) })
  let betaTools
  let settleBeta
  let betaStartedResolve
  const betaStarted = new Promise(resolve => { betaStartedResolve = resolve })
  let alphaWaitingResolve
  let alphaFailedResolve
  const alphaWaiting = new Promise(resolve => { alphaWaitingResolve = resolve })
  const alphaFailed = new Promise(resolve => { alphaFailedResolve = resolve })
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      admissionWaitMs: 5000,
      seats: { gamma: seat({ enabled: false }) },
    }),
    host: {
      limit: 1,
      start(spec, tools) {
        const text = spec.prompt[0].text
        if (text.includes('Council seat alpha')) return settledActivation(spec.childId, 'ALPHA RAW', 'error')
        if (text.includes('Council seat beta')) {
          tools.manual()
          tools.startEvent()
          betaTools = tools
          betaStartedResolve()
          return {
            childId: spec.childId,
            result: new Promise(resolve => { settleBeta = resolve }),
            async dispose() {},
          }
        }
        throw new Error('unexpected start')
      },
    },
    createLedger: true,
    collectEvents: true,
    onProgress: event => {
      progress.push(event)
      if (event.role === 'councillor-alpha' && event.stage === 'waiting' && event.attempt === 2) alphaWaitingResolve()
      if (event.role === 'councillor-alpha' && event.stage === 'failed' && event.attempt === 2) alphaFailedResolve()
    },
  })
  try {
    const execution = env.council.execute(env.parent, { question: 'retry wait progress' })
    await Promise.all([alphaWaiting, betaStarted])
    assert.equal(pendingTimers.size, 2, 'one timer for the meeting and one for admission')
    const [deadlineHandle, deadline] = [...pendingTimers].find(([, timer]) => timer.delay <= 5000)
    pendingTimers.delete(deadlineHandle)
    deadline.callback()
    await alphaFailed
    betaTools.endEvent('completed')
    settleBeta({ output: [{ type: 'text', text: 'BETA OK' }], stopReason: 'completed' })
    const result = await execution
    const alpha = result.seats.find(entry => entry.id === 'alpha')
    const beta = result.seats.find(entry => entry.id === 'beta')
    assert.equal(result.code, 'COUNCIL_ADMISSION_TIMEOUT')
    assert.equal(alpha.attempts, 1)
    assert.equal(alpha.code, 'ADMISSION_TIMEOUT')
    assert.equal(beta.status, 'completed')
    const alphaEvents = progress.filter(event => event.role === 'councillor-alpha')
    assert.deepEqual(alphaEvents.map(event => [event.stage, event.attempt]), [['waiting', 2], ['failed', 2]])
    assert.equal(alphaEvents.every(event => event.taskId === alpha.taskId), true)
    assert.equal(alphaEvents.at(-1).reasonCode, 'ADMISSION_TIMEOUT')
    const betaEvents = progress.filter(event => event.role === 'councillor-beta')
    assert.deepEqual(betaEvents.map(event => [event.stage, event.attempt]), [['waiting', 1], ['starting', 1]])
    assert.equal(betaEvents.every(event => event.taskId === beta.taskId), true)
    assert.equal(env.diagnostics.some(event => event.attemptId === 'a2'), false)
    assert.equal(
      env.diagnostics.some(event => event.type === 'dispatch.gated'
        && event.taskId === alpha.taskId
        && event.reason === 'ADMISSION_TIMEOUT'
        && event.attemptId === undefined),
      true,
    )
    assert.equal(env.diagnostics.some(event => event.taskId === alpha.taskId && event.type === 'task.recorded'), true)
    assert.equal(
      env.host.starts.filter(spec => spec.prompt[0].text.includes('Council seat alpha')).length,
      1,
      'the timed-out retry must never start a second alpha child',
    )
    assert.equal(
      env.host.starts.filter(spec => spec.prompt[0].text.includes('Council seat beta')).length,
      1,
    )
  } finally {
    await env.ledger.close()
  }
})

test('onProgress failures and rejections cannot change council results or public diagnostics', async () => {
  const config = councilSnapshot({
    useMain: true,
    synthesizer: null,
    admissionWaitMs: 15,
    seats: { gamma: seat({ enabled: false }) },
  })
  const execInfo = { callId: 'progress-isolation-call', rootCallId: 'progress-root' }
  const control = createEnvironment({
    config,
    host: { limit: 1, initialRunning: 1 },
    collectEvents: true,
  })
  const expected = await control.council.execute(control.parent, { question: 'isolation' }, undefined, execInfo)
  const expectedDiagnostics = diagnosticsWithoutDynamicFields(control.diagnostics)

  const syncProgress = []
  const throwing = createEnvironment({
    config,
    host: { limit: 1, initialRunning: 1 },
    collectEvents: true,
    onProgress(event) {
      syncProgress.push(event)
      throw new Error('progress callback exploded')
    },
  })
  const actualThrowing = await throwing.council.execute(throwing.parent, { question: 'isolation' }, undefined, execInfo)
  assert.equal(syncProgress.length > 0, true)
  assert.deepEqual(actualThrowing, expected)
  assert.deepEqual(diagnosticsWithoutDynamicFields(throwing.diagnostics), expectedDiagnostics)

  let rejections = 0
  const rejecting = createEnvironment({
    config,
    host: { limit: 1, initialRunning: 1 },
    collectEvents: true,
    onProgress() {
      rejections += 1
      return Promise.reject(new Error('progress callback rejected'))
    },
  })
  const actualRejecting = await rejecting.council.execute(rejecting.parent, { question: 'isolation' }, undefined, execInfo)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rejections > 0, true)
  assert.deepEqual(actualRejecting, expected)
  assert.deepEqual(diagnosticsWithoutDynamicFields(rejecting.diagnostics), expectedDiagnostics)
})

test('a ledger dispatch refusal with unconfirmed disposal retains the seat claim and task lock and records unreconciled', async () => {
  let alphaChildId
  const observes = []
  const ledger = {
    async beginAttempt() {
      return { ok: true, attemptId: 'a1' }
    },
    async observe(input) {
      observes.push(input)
      if (input.state === 'dispatched' && input.childId === alphaChildId) return false
      return true
    },
  }
  const env = createEnvironment({
    config: councilSnapshot({
      useMain: true,
      synthesizer: null,
      seats: { gamma: seat({ enabled: false }) },
    }),
    ledger,
    host: {
      start(spec, tools) {
        const text = spec.prompt[0].text
        if (!text.includes('Council seat alpha')) return settledActivation(spec.childId, 'BETA OK')
        tools.manual()
        alphaChildId = spec.childId
        tools.startEvent()
        return {
          childId: spec.childId,
          result: new Promise(() => {}),
          dispose() {
            throw new Error('teardown failed')
          },
        }
      },
    },
  })
  const result = await env.council.execute(env.parent, {
    question: 'ledger refused dispatch and disposal could not be confirmed',
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COUNCIL_SEAT_UNVERIFIED')
  const alpha = result.seats.find(entry => entry.id === 'alpha')
  assert.equal(alpha.status, 'unverified')
  assert.equal(alpha.code, 'LEDGER_REFUSED')
  assert.equal(alpha.reason, 'stop-unconfirmed')
  assert.equal(alpha.ledgerRefused, true)
  assert.equal(alpha.childId, alphaChildId)
  assert.equal(alpha.started, true)
  assert.equal(alpha.verifiedTerminal, false)
  assert.equal(env.registry.calls.forget.includes(alphaChildId), false)
  assert.ok(env.registry.inner.lookup(alphaChildId))
  assert.equal(typeof env.registry.inner.activeTaskIdOf(alphaChildId), 'string')
  assert.ok(env.events.total() > 0)
  assert.ok(observes.some(entry => entry.state === 'unreconciled'
    && entry.childId === alphaChildId
    && entry.reason === 'stop-unconfirmed'))
  await env.council.dispose()
  assert.equal(env.registry.inner.activeTaskIdOf(alphaChildId), undefined)
  assert.equal(env.events.total(), 0)
  assert.ok(env.registry.calls.finish.some(entry => entry.status === 'aborted'))
})


test('council replay identity: synthetic fallback ids use the anchored host step while opaque and stepless ids stay legacy', async () => {
  let boundary = { kind: 'start', seq: 10 }
  const parent = createParent()
  parent.ctx = {
    agents: {
      turnBoundaryOf(session) {
        assert.equal(session, parent.session)
        return {
          openTurnStartSeq: 1,
          lastStepStartSeq: boundary.kind === 'start' ? boundary.seq : null,
          lastStepBoundary: boundary,
          lastTurn: 1,
        }
      },
    },
  }
  const begins = []
  const env = createEnvironment({
    parent,
    config: councilSnapshot({
      useMain: false,
      seats: { gamma: seat({ enabled: false }) },
    }),
    createLedger: true,
    collectEvents: true,
    wrapLedger: real => ({
      beginAttempt(input) {
        begins.push(input)
        return real.beginAttempt(input)
      },
      observe(input) {
        return real.observe(input)
      },
      close: () => real.close(),
      get mode() {
        return real.mode
      },
    }),
    host: {
      start(spec) {
        return settledActivation(
          spec.childId,
          spec.prompt[0].text.includes('Council seat') ? 'SEAT' : 'SYNTH',
        )
      },
    },
  })
  assert.equal(env.ledger.mode, 'memory')
  const args = { question: 'same synthetic host id on distinct steps' }
  try {
    const variants = [
      { name: 'native fallback', ids: { callId: 'call-0', rootCallId: 'call-0' } },
      { name: 'PTC inner derivation', ids: { callId: 'call-0:ptc:2', rootCallId: 'call-0' } },
      { name: 'synthetic root', ids: { callId: 'opaque-call-rootvariant', rootCallId: 'call-7' } },
    ]
    let seq = 10
    for (const variant of variants) {
      boundary = { kind: 'start', seq }
      const stepA = { id: `${variant.name}-a` }
      const stepB = { id: `${variant.name}-b` }
      const startsBefore = env.host.starts.length
      const beginsBefore = begins.length
      const first = await env.council.execute(parent, args, undefined, { ...variant.ids, toolStep: stepA })
      assert.equal(first.status, 'completed', `${variant.name}: ${JSON.stringify(first)}`)
      assert.equal(first.text, 'SYNTH')
      assert.equal(first.councilRunId, stableTaskId('council-run', 'parent-1', variant.ids.callId, `seq:${seq}`))
      const firstBegins = begins.slice(beginsBefore)
      assert.equal(firstBegins.length, 3)
      const firstRequestId = stableTaskId('council-request', 'parent-1', variant.ids.callId, `seq:${seq}`)
      assert.equal(firstBegins.every(input => input.requestId === firstRequestId), true)
      assert.notEqual(firstRequestId, variant.ids.callId)
      assert.equal(firstBegins.every(input => input.councilRunId === first.councilRunId), true)
      assert.equal(env.host.starts.length, startsBefore + 3)

      boundary = { kind: 'start', seq: seq + 10 }
      const second = await env.council.execute(parent, args, undefined, { ...variant.ids, toolStep: stepB })
      assert.equal(second.status, 'completed', `${variant.name} distinct step: ${JSON.stringify(second)}`)
      assert.notEqual(second.councilRunId, first.councilRunId)
      const secondBegins = begins.slice(beginsBefore + 3)
      assert.equal(secondBegins.length, 3)
      assert.equal(secondBegins.every(input => input.requestId === stableTaskId('council-request', 'parent-1', variant.ids.callId, `seq:${seq + 10}`)), true)
      assert.equal(secondBegins.every(input => input.requestId !== firstRequestId), true)
      assert.equal(secondBegins.some(input => firstBegins.some(other => other.taskId === input.taskId)), false)
      assert.equal(env.host.starts.length, startsBefore + 6)

      boundary = { kind: 'start', seq: seq + 77 }
      const replay = await env.council.execute(parent, args, undefined, { ...variant.ids, toolStep: stepA })
      assert.equal(replay.status, 'failed', `${variant.name} replay: ${JSON.stringify(replay)}`)
      assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
      assert.equal(replay.duplicate, true)
      assert.equal(replay.councilRunId, first.councilRunId)
      assert.equal(env.host.starts.length, startsBefore + 6)
      const replayBegins = begins.slice(beginsBefore + 6)
      assert.equal(replayBegins.length, 1, 'the fenced first seat refuses at the ledger before later seats')
      assert.equal(replayBegins[0].taskId, firstBegins[0].taskId)
      assert.equal(replayBegins[0].requestId, firstRequestId)
      seq += 100
    }

    boundary = { kind: 'start', seq: 5000 }
    const opaqueArgs = { callId: 'opaque-call-id', rootCallId: 'opaque-root-id' }
    const opaqueStarts = env.host.starts.length
    const opaqueBegins = begins.length
    const opaqueFirst = await env.council.execute(parent, args, undefined, { ...opaqueArgs, toolStep: { id: 'opaque-step-a' } })
    assert.equal(opaqueFirst.status, 'completed')
    assert.equal(opaqueFirst.councilRunId, stableTaskId('council-run', 'parent-1', 'opaque-call-id'))
    assert.equal(begins[opaqueBegins].requestId, 'opaque-call-id')
    assert.equal(env.host.starts.length, opaqueStarts + 3)
    boundary = { kind: 'start', seq: 5010 }
    const opaqueReplay = await env.council.execute(parent, args, undefined, { ...opaqueArgs, toolStep: { id: 'opaque-step-b' } })
    assert.equal(opaqueReplay.status, 'failed')
    assert.equal(opaqueReplay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(opaqueReplay.councilRunId, opaqueFirst.councilRunId)
    assert.equal(env.host.starts.length, opaqueStarts + 3)

    boundary = { kind: 'start', seq: 6000 }
    const steplessArgs = { callId: 'call-55', rootCallId: 'call-55' }
    const steplessStarts = env.host.starts.length
    const steplessBegins = begins.length
    const steplessFirst = await env.council.execute(parent, args, undefined, steplessArgs)
    assert.equal(steplessFirst.status, 'completed')
    assert.equal(steplessFirst.councilRunId, stableTaskId('council-run', 'parent-1', 'call-55'))
    assert.equal(begins[steplessBegins].requestId, 'call-55')
    assert.equal(env.host.starts.length, steplessStarts + 3)
    const steplessReplay = await env.council.execute(parent, args, undefined, steplessArgs)
    assert.equal(steplessReplay.status, 'failed')
    assert.equal(steplessReplay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(steplessReplay.councilRunId, steplessFirst.councilRunId)
    assert.equal(env.host.starts.length, steplessStarts + 3)
  } finally {
    await env.ledger.close()
  }
})

test('council step identity falls back per actual host ToolStep when no valid open model step is committed', async () => {
  let boundary = { kind: 'end', seq: 30 }
  let projectionError = false
  const parent = createParent()
  parent.ctx = {
    agents: {
      turnBoundaryOf(session) {
        assert.equal(session, parent.session)
        if (projectionError) throw new Error('projection unavailable')
        return { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: boundary, lastTurn: 1 }
      },
    },
  }
  const begins = []
  const env = createEnvironment({
    parent,
    config: councilSnapshot({ useMain: false, seats: { gamma: seat({ enabled: false }) } }),
    createLedger: true,
    wrapLedger: real => ({
      beginAttempt(input) {
        begins.push(input)
        return real.beginAttempt(input)
      },
      observe(input) {
        return real.observe(input)
      },
      close: () => real.close(),
      get mode() {
        return real.mode
      },
    }),
    host: {
      start(spec) {
        return settledActivation(spec.childId, spec.prompt[0].text.includes('Council seat') ? 'SEAT' : 'SYNTH')
      },
    },
  })
  const args = { question: 'fallback step anchoring' }
  const stepA = { id: 'fallback-a' }
  const stepB = { id: 'fallback-b' }
  const stepC = { id: 'fallback-c' }
  const stepD = { id: 'fallback-d' }
  try {
    const first = await env.council.execute(parent, args, undefined, { callId: 'call-0', rootCallId: 'call-0', toolStep: stepA })
    assert.equal(first.status, 'completed')
    assert.equal(first.councilRunId, stableTaskId('council-run', 'parent-1', 'call-0', 'local:1'))
    assert.equal(begins[0].requestId, stableTaskId('council-request', 'parent-1', 'call-0', 'local:1'))
    assert.equal(env.host.starts.length, 3)

    const second = await env.council.execute(parent, args, undefined, { callId: 'call-0', rootCallId: 'call-0', toolStep: stepB })
    assert.equal(second.status, 'completed')
    assert.equal(second.councilRunId, stableTaskId('council-run', 'parent-1', 'call-0', 'local:2'))
    assert.notEqual(second.councilRunId, first.councilRunId)
    assert.equal(begins[3].requestId, stableTaskId('council-request', 'parent-1', 'call-0', 'local:2'))
    assert.equal(env.host.starts.length, 6)

    const replay = await env.council.execute(parent, args, undefined, { callId: 'call-0', rootCallId: 'call-0', toolStep: stepA })
    assert.equal(replay.status, 'failed')
    assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
    assert.equal(replay.councilRunId, first.councilRunId)
    const replayBegin = begins.at(-1)
    assert.equal(replayBegin.requestId, begins[0].requestId)
    assert.equal(replayBegin.taskId, begins[0].taskId)
    assert.equal(env.host.starts.length, 6)

    boundary = { kind: 'start', seq: -1 }
    const third = await env.council.execute(parent, args, undefined, { callId: 'call-0', rootCallId: 'call-0', toolStep: stepC })
    assert.equal(third.status, 'completed')
    assert.equal(third.councilRunId, stableTaskId('council-run', 'parent-1', 'call-0', 'local:3'))
    assert.equal(env.host.starts.length, 9)

    projectionError = true
    boundary = { kind: 'start', seq: 40 }
    const fourth = await env.council.execute(parent, args, undefined, { callId: 'call-0', rootCallId: 'call-0', toolStep: stepD })
    assert.equal(fourth.status, 'completed')
    assert.equal(fourth.councilRunId, stableTaskId('council-run', 'parent-1', 'call-0', 'local:4'))
    assert.notEqual(fourth.councilRunId, third.councilRunId)
    assert.equal(env.host.starts.length, 12)
  } finally {
    await env.ledger.close()
  }
})

test('ledger write deadline: pending real puts cannot delay cancellation or restart seats', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const oldQuestion = 'old write deadline question'
  const freshQuestion = 'fresh council while old write is pending'
  for (const pendingState of ['planned', 'dispatched', 'running']) {
    const entered = deferred()
    const release = deferred()
    const records = new Map()
    let gated = false
    const table = {
      get: key => records.get(key), entries: () => records.entries(), delete: async key => records.delete(key),
      async put(key, value) {
        const last = value.attempts.at(-1)
        if (!gated && last.role === 'councillor-alpha' && last.state === pendingState) { gated = true; entered.resolve(key); await release.promise }
        records.set(key, structuredClone(value))
      },
    }
    const ledger = createTaskLedger({ storageDomain: { async open() { return { table: () => table, async close() {} } } } })
    const captured = captureLedger(ledger)
    let alpha
    const config = councilSnapshot({ useMain: false, seats: { gamma: seat({ enabled: false }) } })
    config.council.maxWaitMinutes = 1
    const env = createEnvironment({
      config, ledger: captured, councilOptions: { cancelGraceMs: 20 },
      host: {
        start(spec, tools) {
          const text = spec.prompt[0].text
          if (!text.includes('Council seat alpha') || !text.includes(oldQuestion)) {
            return settledActivation(spec.childId, text.includes('independent Council synthesizer') ? 'SYNTH OK' : 'SEAT OK')
          }
          alpha = { childId: spec.childId, tools, terminal: deferred(), teardown: deferred(), disposeCalls: 0 }
          tools.manual()
          tools.startEvent()
          return {
            childId: spec.childId, result: alpha.terminal.promise,
            dispose() { alpha.disposeCalls += 1; return alpha.teardown.promise },
          }
        },
      },
    })
    const oldInfo = { callId: `deadline-${pendingState}-old`, rootCallId: 'deadline-root', background: true }
    let activeTaskId
    let settled
    let execution
    try {
      execution = env.council.execute(env.parent, { question: oldQuestion }, undefined, oldInfo)
      void execution.then(result => { settled = { result } }, error => { settled = { error } })
      const oldTaskId = await entered.promise
      t.mock.timers.tick(60000)
      await flush()
      if (pendingState !== 'planned') {
        t.mock.timers.tick(20)
        await flush()
      }
      assert.ok(settled, `council.execute must settle while the ${pendingState} table.put is pending`)
      assert.equal(settled.error, undefined)
      const result = settled.result
      assert.equal(result.status, 'aborted'); assert.equal(result.code, 'COUNCIL_WAIT_TIMEOUT')
      assert.equal(env.host.starts.some(spec => spec.prompt[0].text.includes('independent Council synthesizer')), false)
      if (pendingState === 'planned') {
        const fresh = await env.council.execute(env.parent, { question: freshQuestion }, undefined,
          { callId: 'deadline-fresh', rootCallId: 'deadline-root', background: true })
        assert.equal(fresh.status, 'completed')
        assert.equal(fresh.text, 'SYNTH OK')
        assert.equal(env.host.starts.length, 3)
        assert.equal(env.host.starts.every(spec => spec.prompt[0].text.includes(freshQuestion)), true)
      } else {
        assert.equal(alpha.disposeCalls, 1)
        activeTaskId = env.registry.inner.activeTaskIdOf(alpha.childId)
        assert.equal(typeof activeTaskId, 'string')
        assert.equal(env.registry.inner.lookup(alpha.childId)?.taskId, activeTaskId)
        assert.deepEqual(env.registry.calls.finish.filter(entry => entry.id === activeTaskId), [])
      }
      const startsBeforeRelease = env.host.starts.length
      release.resolve()
      await flush()
      assert.equal(settled.result, result)
      assert.equal(env.host.starts.length, startsBeforeRelease)
      assert.equal(env.host.starts.filter(spec => spec.prompt[0].text.includes(oldQuestion)
        && spec.prompt[0].text.includes('Council seat alpha')).length, pendingState === 'planned' ? 0 : 1)
      if (pendingState === 'planned') {
        assert.deepEqual(captured.records.observes.filter(entry => entry.taskId === oldTaskId), [{
          taskId: oldTaskId, attemptId: 'a1', state: 'cancelled', reason: 'COUNCIL_WAIT_TIMEOUT', councilRunId: result.councilRunId,
        }])
      }
      if (pendingState !== 'planned') {
        assert.equal(env.registry.inner.activeTaskIdOf(alpha.childId), activeTaskId)
        assert.deepEqual(env.registry.calls.finish.filter(entry => entry.id === activeTaskId), [])
        alpha.teardown.resolve()
        alpha.terminal.resolve({ output: [], stopReason: 'aborted' })
        alpha.tools.endEvent('aborted')
        await flush()
        assert.equal(env.registry.inner.activeTaskIdOf(alpha.childId), undefined)
        assert.deepEqual(env.registry.calls.finish.filter(entry => entry.id === activeTaskId).map(entry => entry.status), ['aborted'])
        assert.equal(env.host.starts.length, startsBeforeRelease)
      }
      const inspection = await ledger.inspectTask(oldTaskId)
      assert.equal(inspection.ok, true); assert.equal(inspection.found, true)
      assert.deepEqual(inspection.task.attempts.map(attempt => [attempt.attemptId, attempt.state]), [['a1', 'cancelled']])
      const startsBeforeReplay = env.host.starts.length
      const replay = await env.council.execute(env.parent, { question: oldQuestion }, undefined, oldInfo)
      assert.equal(replay.status, 'failed')
      assert.equal(replay.code, 'COUNCIL_DUPLICATE_REQUEST')
      assert.equal(env.host.starts.length, startsBeforeReplay)
    } finally {
      release.resolve()
      alpha?.teardown.resolve()
      alpha?.terminal.resolve({ output: [], stopReason: 'aborted' })
      alpha?.tools.endEvent('aborted')
      await env.council.dispose()
      await ledger.close()
    }
  }
})
