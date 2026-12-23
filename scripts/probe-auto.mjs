/**
 * Real rc.4 main Auto-effort probe: fixed execution model, judge A -> B, and
 * manual takeover. Runs in the isolated smoke child.
 */
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'auto-probe'
const EXEC_MODEL = 'auto-exec'
const JUDGE_A = 'judge-a'
const JUDGE_B = 'judge-b'
const MODELS = {
  [EXEC_MODEL]: { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
  [JUDGE_A]: { efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
  [JUDGE_B]: { efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
}
const GUARD_PROVIDER = 'auto-guard-check'
const GUARD_MODEL = 'auto-guard-check-model'
const CREATE_TIMEOUT_MS = 15_000
const TURN_TIMEOUT_MS = 10_000
const DISPOSE_TIMEOUT_MS = 5_000
const MANUAL_SETTLE_MS = 50

function errorMessage(error) {
  if (error === null || typeof error !== 'object') return String(error)
  return typeof error.message === 'string' ? error.message : String(error)
}
function projectRoute(source) {
  if (source === null || typeof source !== 'object') return undefined
  const { provider, model, reasoningEffort } = source
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model, ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}) }
}
function sameRoute(actual, expected) {
  return actual !== undefined && expected !== undefined && actual.provider === expected.provider
    && actual.model === expected.model && actual.reasoningEffort === expected.reasoningEffort
}
async function withTimeout(promise, milliseconds, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds} ms`)), milliseconds) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
function blockedStream(reason) {
  return (async function* blocked() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: `auto probe blocked ${reason}` } } }
  })()
}
function createMockAdapter(LlmAdapter, calls, gateQueue) {
  return new (class AutoProbeAdapter extends LlmAdapter {
    async listModels(provider) {
      return Object.entries(MODELS).map(([id]) => ({ provider, id, name: id, description: 'auto probe in-memory mock' }))
    }
    async resolveModel(provider, model) {
      const spec = MODELS[model]
      if (spec === undefined) throw new Error(`auto probe mock adapter has no model "${model}" for provider "${provider}"`)
      return {
        provider, id: model, name: model, context: { contextWindow: 131072 },
        reasoning: { efforts: spec.efforts.map(effort => ({ id: effort, name: effort })), defaultEffort: spec.defaultEffort },
      }
    }
    async *stream(options) {
      const route = projectRoute(options) ?? {
        provider: typeof options?.provider === 'string' ? options.provider : 'unknown',
        model: typeof options?.model === 'string' ? options.model : 'unknown',
      }
      const judge = typeof options?.sessionId !== 'string' || options.sessionId.length === 0
      calls.push({
        ...route,
        ...(judge ? { judge: true } : { sessionId: options.sessionId }),
        ...(typeof options?.purpose === 'string' ? { purpose: options.purpose } : {}),
      })
      if (options?.provider !== MOCK_PROVIDER) throw new Error(`auto probe mock adapter received non-local provider "${String(options?.provider)}"`)
      if (judge) {
        const text = options?.model === JUDGE_A ? 'low' : options?.model === JUDGE_B ? 'high' : undefined
        if (text === undefined) throw new Error(`auto probe judge model ${JSON.stringify(options?.model)} is not A or B`)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const gate = gateQueue.shift()
      if (gate !== undefined) {
        gate.markEntered(options.sessionId)
        await gate.awaitRelease
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

export async function probeAuto(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') throw new TypeError('probeAuto: ctx must be a Cordis context exposing on()')
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') throw new TypeError('probeAuto: hostRequire must be a Node require() bound to the host')

  const failures = []
  const expect = (condition, message) => { if (!condition) failures.push(message) }
  const calls = []
  const evidence = []
  const gates = []
  const gateQueue = []
  const turns = []
  const guard = { blockedNonLocal: 0, blockedOther: 0, guardCheckBlocked: false, auxiliaryBlocked: false }
  let parentHandle
  let parent
  let parentSessionId
  let entry
  let store
  let initialConfig
  let configChanged = false
  let offEvidence
  let offGuard
  let disposeAdapter

  try {
    expect(hostRequire('@deepseek-ai/dsh/package.json').version === HOST_VERSION, 'host version mismatch')
    const { LlmAdapter, createUserMessage, isAgentLoopRequest } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    expect(llm && typeof llm.registerAdapter === 'function', 'ctx.llm.registerAdapter() is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    if (!llm || !agents || typeof LlmAdapter !== 'function') throw new Error('required host services are unavailable')

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const noSession = typeof options?.sessionId !== 'string' || options.sessionId.length === 0
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      const marked = isAgentLoopRequest(options)
      if (provider === MOCK_PROVIDER && (noSession || (marked && !hasPurpose))) return next()
      if (provider !== MOCK_PROVIDER) guard.blockedNonLocal++
      else guard.blockedOther++
      return blockedStream(provider !== MOCK_PROVIDER ? 'non-local provider' : hasPurpose ? 'auxiliary purpose' : 'unmarked session request')
    }, { global: true, prepend: true })

    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, gateQueue))
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined
    offEvidence = ctx.on('auto-slim/evidence', (record) => {
      if (record !== null && typeof record === 'object') evidence.push({ ...record })
    })

    entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
    expect(entry !== undefined, 'entry auto-slim not found')
    const getConfigStore = entry?.moduleNamespace?.getConfigStore
    expect(typeof getConfigStore === 'function', 'entry module does not export getConfigStore')
    store = typeof getConfigStore === 'function' ? getConfigStore(entry.fiber?.ctx) : undefined
    expect(store !== undefined, 'getConfigStore(entry.fiber.ctx) returned no store')
    if (entry === undefined || store === undefined) throw new Error('plugin config store is unavailable')
    const pluginFiber = entry.fiber
    const pluginUid = pluginFiber.uid
    initialConfig = store.current()

    parentSessionId = `auto-probe-parent-${randomUUID()}`
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'parent agent creation')
    parent = parentHandle.agent

    const expectRoute = (actual, expected, label) => expect(sameRoute(actual, expected),
      `${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
    const assertNoRemount = () => {
      const current = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
      expect(current === entry && current?.fiber === pluginFiber && current?.fiber?.uid === pluginUid,
        'plugin remounted after Auto config update')
      expect(getConfigStore(current?.fiber?.ctx) === store, 'config store replaced after Auto config update')
      expect(agents.get(parentSessionId) === parent && parent.session.id === parentSessionId,
        'parent agent or session changed after Auto config update')
    }
    const setAuto = async (judgeModel) => {
      const before = calls.length
      await entry.update({
        config: {
          ...store.current(),
          mainEffort: 'dynamic',
          auto: {
            mode: 'model',
            judgeModel: { provider: MOCK_PROVIDER, model: judgeModel },
            timeoutMs: 5000,
            failure: 'local',
          },
        },
      })
      expect(calls.length === before, 'Auto config update triggered an LLM call')
      assertNoRemount()
      const snapshot = store.current()
      expect(snapshot.mainEffort === 'dynamic', `store mainEffort ${JSON.stringify(snapshot.mainEffort)}, expected dynamic`)
      expect(snapshot.auto?.mode === 'model' && snapshot.auto?.judgeModel?.provider === MOCK_PROVIDER
        && snapshot.auto?.judgeModel?.model === judgeModel, 'store auto config mismatch')
      configChanged = true
    }
    const runTurn = async (label, judgeModel, expectedEffort, manual = false) => {
      const beforeCalls = calls.length
      const beforeEvents = parent.session.snapshotEvents().length
      const beforeEvidence = evidence.length
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const gate = {
        sessionId: undefined,
        entered: entered.promise,
        awaitRelease: release.promise,
        markEntered(sessionId) { gate.sessionId = sessionId; entered.resolve() },
        release: release.resolve,
      }
      gates.push(gate)
      gateQueue.push(gate)
      parent.followup(createUserMessage({ content: [{ type: 'text', text: `auto probe ${label}` }], source: { kind: 'user' } }))
      await withTimeout(gate.entered, TURN_TIMEOUT_MS, `auto ${label} main request`)
      expect(gate.sessionId === parentSessionId, `auto ${label}: gate paused ${JSON.stringify(gate.sessionId)}`)
      const newCalls = calls.slice(beforeCalls)
      const judgeCalls = newCalls.filter(call => call.judge === true)
      const mainCalls = newCalls.filter(call => call.sessionId === parentSessionId)
      const mainCall = mainCalls[0]
      const expectedRoute = { provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: expectedEffort }
      expect(mainCalls.length === 1, `auto ${label}: main calls ${mainCalls.length}, expected 1`)
      expectRoute(projectRoute(mainCall), expectedRoute, `auto ${label}: adapter`)
      expect(mainCall?.purpose === undefined, `auto ${label}: main call purpose ${JSON.stringify(mainCall?.purpose)}`)
      if (manual) {
        expect(judgeCalls.length === 0, `auto ${label}: manual takeover still made ${judgeCalls.length} judge call(s)`)
      } else {
        expect(judgeCalls.length === 1, `auto ${label}: judge calls ${judgeCalls.length}, expected 1`)
        expect(judgeCalls[0]?.model === judgeModel, `auto ${label}: judge model ${judgeCalls[0]?.model}, expected ${judgeModel}`)
        expect(judgeCalls[0]?.sessionId === undefined, `auto ${label}: judge call carried a sessionId`)
        expect(newCalls.indexOf(judgeCalls[0]) < newCalls.indexOf(mainCall), `auto ${label}: judge call did not precede the main call`)
      }
      gate.release()
      await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, `auto ${label} idle`)
      const events = parent.session.snapshotEvents().slice(beforeEvents)
      const headerEvent = events.find(event => event.type === 'request/header')
      const headerRoute = projectRoute(headerEvent?.data?.header?.config)
      const turnEvidence = evidence.slice(beforeEvidence).filter(record => record.sessionId === parentSessionId)
      const headerEvidence = turnEvidence.find(record => record.event === 'request/header')
      const streamEvidence = turnEvidence.find(record => record.event === 'llm/stream')
      const current = projectRoute(parent.model.current())
      expectRoute(headerRoute, expectedRoute, `auto ${label}: header`)
      expectRoute(projectRoute(headerEvidence), expectedRoute, `auto ${label}: header evidence`)
      expectRoute(projectRoute(streamEvidence), expectedRoute, `auto ${label}: stream evidence`)
      expect(current?.model === EXEC_MODEL, `auto ${label}: current model ${JSON.stringify(current?.model)}, expected ${EXEC_MODEL}`)
      const afterCalls = calls.slice(beforeCalls)
      expect(afterCalls.filter(call => call.judge === true).length === (manual ? 0 : 1),
        `auto ${label}: extra judge call after the main request`)
      expect(afterCalls.filter(call => call.sessionId === parentSessionId).length === 1,
        `auto ${label}: extra main call after idle`)
      turns.push({
        label, manualTakeover: manual, expectedEffort, judgeModel: manual ? null : judgeModel,
        judgeCalls: judgeCalls.map(call => ({ provider: call.provider, model: call.model, sessionId: call.sessionId ?? null, purpose: call.purpose ?? null })),
        mainCalls: mainCalls.map(call => ({ provider: call.provider, model: call.model, reasoningEffort: call.reasoningEffort ?? null })),
        header: headerRoute ?? null, stream: projectRoute(streamEvidence) ?? null, current: current ?? null,
      })
    }

    await setAuto(JUDGE_A)
    await runTurn('auto-a', JUDGE_A, 'low')
    await setAuto(JUDGE_B)
    await runTurn('auto-b', JUDGE_B, 'high')

    const beforeManual = calls.length
    parent.model.select({ provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'max' })
    await new Promise(resolve => setTimeout(resolve, MANUAL_SETTLE_MS))
    expect(calls.length === beforeManual, 'manual takeover selection triggered an LLM call')
    await runTurn('manual', null, 'max', true)

    let guardCheckBlocked = false
    try {
      for await (const chunk of llm.stream({ provider: GUARD_PROVIDER, model: GUARD_MODEL, messages: [] })) {
        if (chunk.type === 'finish') guardCheckBlocked = chunk.reason?.failure?.code === 'PROBE_BLOCKED'
      }
    } catch {}
    guard.guardCheckBlocked = guardCheckBlocked
    expect(guardCheckBlocked, 'non-local llm/stream guard check failed')
    let auxiliaryBlocked = false
    try {
      for await (const chunk of llm.stream({
        provider: MOCK_PROVIDER, model: EXEC_MODEL, sessionId: parentSessionId, purpose: 'probe-aux', messages: [],
      })) {
        if (chunk.type === 'finish') auxiliaryBlocked = chunk.reason?.failure?.code === 'PROBE_BLOCKED'
      }
    } catch {}
    guard.auxiliaryBlocked = auxiliaryBlocked
    expect(auxiliaryBlocked, 'auxiliary session-scoped mock request was not blocked')
  } catch (error) {
    failures.push(`probe-auto: ${errorMessage(error)}`)
  } finally {
    for (const gate of gates) gate.release()
    if (configChanged && entry !== undefined) {
      try { await entry.update({ config: structuredClone(initialConfig) }) } catch (error) { failures.push(`probe-auto config restore: ${errorMessage(error)}`) }
    }
    if (parentHandle !== undefined) {
      try { await withTimeout(parentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'parent dispose') } catch (error) { failures.push(`probe-auto parent dispose: ${errorMessage(error)}`) }
    }
    for (const [name, dispose] of [['evidence', offEvidence], ['guard', offGuard], ['adapter', disposeAdapter]]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push(`probe-auto ${name} cleanup: ${errorMessage(error)}`) }
    }
  }

  return {
    pass: failures.length === 0,
    probe: 'main-auto',
    parent: { sessionId: parentSessionId ?? null, executionModel: EXEC_MODEL },
    turns,
    guard: {
      blockedNonLocal: guard.blockedNonLocal - (guard.guardCheckBlocked ? 1 : 0),
      blockedOther: guard.blockedOther - (guard.auxiliaryBlocked ? 1 : 0),
      guardCheckBlocked: guard.guardCheckBlocked,
      auxiliaryBlocked: guard.auxiliaryBlocked,
    },
    notes: [
      'Auto judge calls are independent no-sessionId calls; main execution calls are marked agent-loop requests for the parent session.',
      'The probe waits for the actual main request at the mock adapter, then releases it and waits for idle; it does not rely on whenIdle() alone.',
      'No external provider or network; the mock adapter and global llm/stream guard keep all calls local.',
    ],
    failures,
  }
}
