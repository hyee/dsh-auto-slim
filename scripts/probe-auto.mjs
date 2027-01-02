import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { withActiveSettings } from './probe-config.mjs'
import { createModelCheckHandler, MODEL_CHECK_PATH } from '../lib/model-check.js'
import { assertHostManifest } from './host-versions.mjs'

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
const P05_MESSAGE = '帮我查一下'
const CREATE_TIMEOUT_MS = 15_000
const TURN_TIMEOUT_MS = 10_000
const DISPOSE_TIMEOUT_MS = 5_000
const MANUAL_SETTLE_MS = 50
const TOOL_SYNC_TIMEOUT_MS = 3_000
const PLUGIN_TOOLS = ['slim_auto_orchestrator', 'slim_auto_council', 'slim_auto_read']
const DECISION_SUMMARY_ROW_KEYS = ['count', 'lastAt', 'level', 'source']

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
function decisionSummaryRowKeys(summary) {
  return Array.isArray(summary) && summary.every(row => row !== null && typeof row === 'object' && !Array.isArray(row)
    && isDeepStrictEqual(Object.keys(row).sort(), DECISION_SUMMARY_ROW_KEYS))
}
function decisionSummaryRowsValid(summary) {
  return decisionSummaryRowKeys(summary) && summary.every(row =>
    (row.source === 'local' || row.source === 'model')
    && (row.level === null || (typeof row.level === 'string' && row.level.length > 0))
    && Number.isSafeInteger(row.count) && row.count > 0
    && Number.isSafeInteger(row.lastAt) && row.lastAt > 0)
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
async function waitFor(predicate, milliseconds, label) {
  const deadline = Date.now() + milliseconds
  let last
  while (Date.now() < deadline) {
    try {
      const value = predicate()
      if (value === true) return true
      last = value
    } catch (error) {
      last = error
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`${label} timed out after ${milliseconds} ms${last === undefined ? '' : ` (last ${String(last)})`}`)
}
function visibleToolNames(tools, scope) {
  if (typeof tools?.getAll !== 'function') return undefined
  try {
    const listed = scope === undefined ? tools.getAll() : tools.getAll(scope)
    if (!Array.isArray(listed)) return undefined
    return new Set(listed
      .map(entry => (typeof entry === 'string' ? entry : entry?.name))
      .filter(name => typeof name === 'string' && name !== ''))
  } catch {
    return undefined
  }
}
function blockedStream(reason) {
  return (async function* blocked() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: `auto probe blocked ${reason}` } } }
  })()
}
function createMockAdapter(LlmAdapter, calls, gateQueue, judgeGateQueue) {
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
        temperature: options?.temperature,
        ...(judge ? { judge: true } : { sessionId: options.sessionId }),
        ...(typeof options?.purpose === 'string' ? { purpose: options.purpose } : {}),
      })
      if (options?.provider !== MOCK_PROVIDER) throw new Error(`auto probe mock adapter received non-local provider "${String(options?.provider)}"`)
      if (judge) {
        const judgeGate = judgeGateQueue.shift()
        if (judgeGate !== undefined) {
          judgeGate.model = options?.model
          judgeGate.markEntered(options?.sessionId)
          await judgeGate.awaitRelease
        }
        const syntheticProbe = options.messages?.[0]?.content?.[0]?.text === 'Reply with the word OK.' && !options.system
        const text = syntheticProbe ? 'OK' : options?.model === JUDGE_A ? 'low' : options?.model === JUDGE_B ? 'high' : undefined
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
  const judgeGateQueue = []
  const turns = []
  const guard = { blockedNonLocal: 0, blockedOther: 0, guardCheckBlocked: false, auxiliaryBlocked: false }
  let parentHandle
  let parent
  let parentSessionId
  let peerHandle
  let peer
  let peerSessionId
  let entry
  let store
  let initialConfig
  let sessionSettings
  let sessionSettingsAvailable = false
  let sessionSettingsReport = null
  let configChanged = false
  let offEvidence
  let offGuard
  let disposeAdapter
  let menuDuringJudge = null
  let manualAfterTimeoutTune = null
  let usageEvidence = null
  const toolVisibility = { pluginTools: [...PLUGIN_TOOLS], aInitial: null, aOff: null, aOn: null, bOn: null, bAfter: null }
  const hostPreStepGate = { plain: null, rejected: null }

  try {
    assertHostManifest(hostRequire('@deepseek-ai/dsh/package.json'))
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

    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, gateQueue, judgeGateQueue))
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined
    const check = createModelCheckHandler(ctx)
    try {
      const route = model => ({ provider: MOCK_PROVIDER, model })
      const before = calls.length
      const response = await check.handle(new Request(`http://localhost${MODEL_CHECK_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targets: [{ id: 'main', route: { ...route(EXEC_MODEL), temperature: 0 }, effort: 'dynamic' }],
          auto: { judgeModel: { ...route(JUDGE_A), temperature: 0.4 }, timeoutMs: 5000 } }),
      }))
      const report = await response.json()
      expect(response.ok && report.rows?.[0]?.modelCheck.status === 'passed', 'model check must receive real adapter text')
      expect(report.rows?.[0]?.judge.status === 'passed' && report.rows[0].judge.effort === 'low', 'model check must run and validate the real judge')
      expect(report.rows?.[0]?.modelCheck.latencySamples === 2 && Number.isSafeInteger(report.rows?.[0]?.modelCheck.averageLatencyMs),
        'model check must report both ordinary latency samples')
      expect(calls.length === before + 3 && calls.slice(before).every(call => call.provider === MOCK_PROVIDER && call.judge),
        'model check must send three local session-free requests')
      expect(calls[before]?.temperature === 0 && calls[before + 1]?.temperature === 0 && calls[before + 2]?.temperature === 0.4,
        'model check must apply both sampling settings')
    } finally { check.dispose() }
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
    const tracker = entry.moduleNamespace?.getUsageTracker?.(pluginFiber.ctx)
    expect(typeof tracker?.report === 'function', 'the usage tracker is not mounted')
    const pluginUid = pluginFiber.uid
    initialConfig = store.current()
    expect(initialConfig.mainEffort === 'follow',
      `initial store mainEffort ${JSON.stringify(initialConfig.mainEffort)}, expected default follow`)
    const getSessionSettings = entry.moduleNamespace?.getSessionSettings
    expect(typeof getSessionSettings === 'function', 'entry module does not export getSessionSettings')
    const rawSessionSettings = typeof getSessionSettings === 'function' ? getSessionSettings(entry.fiber.ctx) : undefined
    sessionSettings = rawSessionSettings && typeof rawSessionSettings.setSession === 'function' && typeof rawSessionSettings.getSession === 'function'
      ? rawSessionSettings
      : rawSessionSettings?.sessions
    sessionSettingsAvailable = sessionSettings !== undefined
      && typeof sessionSettings.setSession === 'function'
      && typeof sessionSettings.getSession === 'function'
    expect(sessionSettingsAvailable, 'session settings API is unavailable')

    const setSession = async (label, id, patch) => {
      const before = calls.length
      await withTimeout(Promise.resolve().then(() => sessionSettings.setSession(id, patch)), TURN_TIMEOUT_MS, `${label} setSession`)
      expect(calls.length === before, `${label}: setSession triggered an LLM call`)
    }

    parentSessionId = `auto-probe-parent-${randomUUID()}`
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'parent agent creation')
    parent = parentHandle.agent

    const expectRoute = (actual, expected, label) => expect(sameRoute(actual, expected),
      `${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
    const tools = parent.ctx?.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
    const checkTools = async (label, scope, present) => {
      try {
        await waitFor(() => {
          const names = visibleToolNames(tools, scope)
          return names !== undefined && PLUGIN_TOOLS.every(name => names.has(name) === present)
        }, TOOL_SYNC_TIMEOUT_MS, label)
      } catch (error) {
        failures.push(`${label}: ${errorMessage(error)}`)
      }
      const names = visibleToolNames(tools, scope)
      return names === undefined ? [] : PLUGIN_TOOLS.filter(name => names.has(name))
    }
    toolVisibility.aInitial = await checkTools('A initial plugin tools', parent, true)

    {
      const plainSessionId = `auto-probe-plain-${randomUUID()}`
      const rejectSessionId = `auto-probe-reject-${randomUUID()}`
      const rejectedPayloads = []
      let plainHandle
      let rejectHandle
      let offReject
      const rejectEntered = Promise.withResolvers()
      try {
        plainHandle = await withTimeout(agents.create({
          sessionId: plainSessionId,
          agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
          meta: { cwd: process.cwd() },
        }), CREATE_TIMEOUT_MS, 'P0-05 plain agent creation')
        const plain = plainHandle.agent
        rejectHandle = await withTimeout(agents.create({
          sessionId: rejectSessionId,
          agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
          meta: { cwd: process.cwd() },
        }), CREATE_TIMEOUT_MS, 'P0-05 reject agent creation')
        const reject = rejectHandle.agent
        await setSession('P0-05 plain', plainSessionId, { mainEffort: 'dynamic' })
        await setSession('P0-05 reject', rejectSessionId, { mainEffort: 'dynamic' })

        offReject = reject.ctx.on('agent/pre-step', async (payload) => {
          rejectedPayloads.push({
            agentId: payload?.agent?.id ?? null,
            sessionId: payload?.agent?.session?.id ?? null,
            turn: payload?.turn ?? null,
            step: payload?.step ?? null,
          })
          rejectEntered.resolve()
          return { kind: 'reject' }
        }, { prepend: true })

        const plainBeforeCalls = calls.length
        const plainBeforeEvents = plain.session.seq
        plain.followup(createUserMessage({
          content: [{ type: 'text', text: P05_MESSAGE }],
          source: { kind: 'user' },
        }))
        await waitFor(() => calls.some(call => call.sessionId === plainSessionId),
          TURN_TIMEOUT_MS, 'P0-05 plain natural-language adapter call')
        await withTimeout(plain.whenIdle(), TURN_TIMEOUT_MS, 'P0-05 plain natural-language turn')
        const plainCalls = calls.slice(plainBeforeCalls).filter(call => call.sessionId === plainSessionId)
        const plainEvents = await plain.session.readEvents(plainBeforeEvents)
        const plainHeader = plainEvents.find(event => event.type === 'request/header')
        const plainRoute = projectRoute(plainCalls[0])
        hostPreStepGate.plain = {
          sessionId: plainSessionId,
          message: P05_MESSAGE,
          adapterMainCalls: plainCalls.length,
          adapterRoute: plainRoute ?? null,
          headerRoute: projectRoute(plainHeader?.data?.header?.config) ?? null,
        }
        expect(plainCalls.length === 1,
          `P0-05 plain natural-language adapter main calls ${plainCalls.length}, expected 1`)
        expect(plainRoute?.provider === MOCK_PROVIDER && plainRoute?.model === EXEC_MODEL,
          `P0-05 plain natural-language adapter route ${JSON.stringify(plainRoute)}, expected ${MOCK_PROVIDER}/${EXEC_MODEL}`)
        expect(rejectedPayloads.length === 0, 'P0-05 reject listener ran for the plain agent')
        const plainReport = await withTimeout(Promise.resolve().then(() => tracker?.report(plainSessionId)),
          TURN_TIMEOUT_MS, 'P0-05 plain Auto report')
        const plainSummary = plainReport?.auto?.decisionSummary
        const plainLocal = Array.isArray(plainSummary) ? plainSummary.filter(row => row?.source === 'local') : []
        expect(decisionSummaryRowsValid(plainSummary) && plainSummary.length === 1 && plainLocal.length === 1
          && plainLocal[0].count === 1 && plainLocal[0].level === 'low',
          `P0-05 plain local Auto must record one low local decision, saw ${JSON.stringify(plainSummary)}`)
        hostPreStepGate.plain.decisionSummary = plainSummary

        const rejectBeforeCalls = calls.length
        const rejectBeforeEvents = reject.session.seq
        reject.followup(createUserMessage({
          content: [{ type: 'text', text: P05_MESSAGE }],
          source: { kind: 'user' },
        }))
        await withTimeout(rejectEntered.promise, TURN_TIMEOUT_MS, 'P0-05 reject listener')
        await withTimeout(reject.whenIdle(), TURN_TIMEOUT_MS, 'P0-05 rejected agent turn')
        const rejectCalls = calls.slice(rejectBeforeCalls)
        const rejectEvents = await reject.session.readEvents(rejectBeforeEvents)
        const blocked = rejectEvents.some(event => event.type === 'turn/end'
          && event.data?.reason?.kind === 'blocked')
        const stepStarted = rejectEvents.some(event => event.type === 'step/start')
        const requestHeaders = rejectEvents.filter(event => event.type === 'request/header').length
        hostPreStepGate.rejected = {
          sessionId: rejectSessionId,
          message: P05_MESSAGE,
          rejectedPayloads,
          adapterCalls: rejectCalls.length,
          turnBlocked: blocked,
          stepStarted,
          requestHeaders,
        }
        expect(rejectedPayloads.length === 1,
          `P0-05 reject listener calls ${rejectedPayloads.length}, expected 1`)
        expect(rejectedPayloads.every(payload => payload.agentId === rejectSessionId
          && payload.sessionId === rejectSessionId), 'P0-05 reject listener saw another agent')
        expect(rejectCalls.length === 0,
          `P0-05 rejected agent adapter calls ${rejectCalls.length}, expected 0`)
        expect(blocked, 'P0-05 rejected agent turn did not end blocked')
        expect(!stepStarted && requestHeaders === 0,
          'P0-05 rejected agent reached a model step or request header')
      } catch (error) {
        failures.push(`probe-auto P0-05 host gate control: ${errorMessage(error)}`)
      } finally {
        try {
          offReject?.()
        } catch (error) {
          failures.push(`P0-05 reject listener cleanup: ${errorMessage(error)}`)
        }
        for (const [label, handle] of [['plain', plainHandle], ['reject', rejectHandle]]) {
          if (handle === undefined) continue
          try {
            await withTimeout(handle.dispose(), DISPOSE_TIMEOUT_MS, `P0-05 ${label} dispose`)
          } catch (error) {
            failures.push(`P0-05 ${label} dispose: ${errorMessage(error)}`)
          }
        }
      }
    }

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
        config: withActiveSettings(store.current(), {
          auto: {
            mode: 'model',
            judgeModel: { provider: MOCK_PROVIDER, model: judgeModel },
            timeoutMs: 5000,
            failure: 'local',
          },
        }),
      })
      expect(calls.length === before, 'Auto config update triggered an LLM call')
      assertNoRemount()
      const snapshot = store.current()
      expect(snapshot.mainEffort === 'follow', `store mainEffort ${JSON.stringify(snapshot.mainEffort)}, expected follow`)
      expect(snapshot.auto?.mode === 'model' && snapshot.auto?.judgeModel?.provider === MOCK_PROVIDER
        && snapshot.auto?.judgeModel?.model === judgeModel, 'store auto config mismatch')
      configChanged = true
    }
    const runTurn = async (label, actor, sessionId, taskEffort, judgeModel, options = {}) => {
      const noJudge = judgeModel === null
      const manualTakeover = options.manualTakeover === true
      const actorName = options.actor ?? (actor === parent ? 'A' : 'B')
      const sessionMode = options.sessionMode ?? (noJudge ? 'manual' : 'dynamic')
      // A missing entry effort stays implicit on the Agent, but the adapter resolves it in the request.
      const entryRoute = projectRoute({ provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: noJudge ? taskEffort : options.entryEffort })
      const expectedEffort = entryRoute.reasoningEffort ?? MODELS[EXEC_MODEL].defaultEffort
      const expectedRoute = { ...entryRoute, reasoningEffort: expectedEffort }
      const taskRoute = { ...entryRoute, reasoningEffort: taskEffort }
      expectRoute(projectRoute(actor.model.current()), entryRoute, `auto ${label}: entry selection`)
      const beforeCalls = calls.length
      const beforeEvents = actor.session.seq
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
      actor.followup(createUserMessage({ content: [{ type: 'text', text: `auto probe ${label}` }], source: { kind: 'user' } }))
      await withTimeout(gate.entered, TURN_TIMEOUT_MS, `auto ${label} main request`)
      expect(gate.sessionId === sessionId, `auto ${label}: gate paused ${JSON.stringify(gate.sessionId)}, expected ${JSON.stringify(sessionId)}`)
      const newCalls = calls.slice(beforeCalls)
      const judgeCalls = newCalls.filter(call => call.judge === true)
      const mainCalls = newCalls.filter(call => call.sessionId === sessionId)
      const mainCall = mainCalls[0]
      expect(mainCalls.length === 1, `auto ${label}: main calls ${mainCalls.length}, expected 1`)
      expectRoute(projectRoute(mainCall), expectedRoute, `auto ${label}: adapter`)
      expectRoute(projectRoute(actor.model.current()), taskRoute, `auto ${label}: next-step selection`)
      expect(mainCall?.purpose === undefined, `auto ${label}: main call purpose ${JSON.stringify(mainCall?.purpose)}`)
      if (noJudge) {
        expect(judgeCalls.length === 0, `auto ${label}: no-judge turn made ${judgeCalls.length} judge call(s)`)
      } else {
        expect(judgeCalls.length === 1, `auto ${label}: judge calls ${judgeCalls.length}, expected 1`)
        expect(judgeCalls[0]?.model === judgeModel, `auto ${label}: judge model ${judgeCalls[0]?.model}, expected ${judgeModel}`)
        expect(judgeCalls[0]?.sessionId === undefined, `auto ${label}: judge call carried a sessionId`)
        expect(newCalls.indexOf(judgeCalls[0]) < newCalls.indexOf(mainCall), `auto ${label}: judge call did not precede the main call`)
      }
      gate.release()
      await withTimeout(actor.whenIdle(), TURN_TIMEOUT_MS, `auto ${label} idle`)
      const events = await actor.session.readEvents(beforeEvents)
      const headerEvent = events.find(event => event.type === 'request/header')
      const headerRoute = projectRoute(headerEvent?.data?.header?.config)
      const turnEvidence = evidence.slice(beforeEvidence).filter(record => record.sessionId === sessionId)
      const headerEvidence = turnEvidence.find(record => record.event === 'request/header')
      const streamEvidence = turnEvidence.find(record => record.event === 'llm/stream')
      const selections = events.filter(event => event.type === 'model/selection').map(event => projectRoute(event.data))
      const selectionEvidence = turnEvidence.filter(record => record.event === 'model/selection').map(projectRoute)
      const expectedSelections = sameRoute(taskRoute, entryRoute) ? [] : [taskRoute, entryRoute]
      expect(isDeepStrictEqual(selections, expectedSelections),
        `auto ${label}: selections ${JSON.stringify(selections)}, expected ${JSON.stringify(expectedSelections)}`)
      expect(isDeepStrictEqual(selectionEvidence, expectedSelections), `auto ${label}: selection evidence ${JSON.stringify(selectionEvidence)}`)
      const current = projectRoute(actor.model.current())
      if (options.expectHeaderReuse) {
        expect(headerEvent === undefined && headerEvidence === undefined, `auto ${label}: expected the preceding identical request header to be reused`)
        expectRoute(projectRoute(actor.session.requestHeader()?.config), expectedRoute, `auto ${label}: reused header`)
      } else {
        expectRoute(headerRoute, expectedRoute, `auto ${label}: header`)
        expectRoute(projectRoute(headerEvidence), expectedRoute, `auto ${label}: header evidence`)
      }
      expectRoute(projectRoute(streamEvidence), expectedRoute, `auto ${label}: stream evidence`)
      expectRoute(current, entryRoute, `auto ${label}: selection after a single step`)
      const afterCalls = calls.slice(beforeCalls)
      expect(afterCalls.filter(call => call.judge === true).length === (noJudge ? 0 : 1),
        `auto ${label}: extra judge call after the main request`)
      expect(afterCalls.filter(call => call.sessionId === sessionId).length === 1,
        `auto ${label}: extra main call after idle`)
      turns.push({
        label, actor: actorName, sessionId, sessionMode, manualTakeover,
        expectedEffort, taskEffort, selections, judgeModel: noJudge ? null : judgeModel,
        judgeCalls: judgeCalls.map(call => ({ provider: call.provider, model: call.model, sessionId: call.sessionId ?? null, purpose: call.purpose ?? null })),
        mainCalls: mainCalls.map(call => ({ provider: call.provider, model: call.model, reasoningEffort: call.reasoningEffort ?? null })),
        header: headerRoute ?? null, stream: projectRoute(streamEvidence) ?? null, current: current ?? null,
      })
    }

    await setAuto(JUDGE_A)
    await setSession('A dynamic', parentSessionId, { mainEffort: 'dynamic' })
    await runTurn('auto-a', parent, parentSessionId, 'low', JUDGE_A)
    await setAuto(JUDGE_B)
    await runTurn('auto-b', parent, parentSessionId, 'high', JUDGE_B, { expectHeaderReuse: true })
    await runTurn('auto-b-same-route', parent, parentSessionId, 'high', JUDGE_B, { expectHeaderReuse: true })
    const report = await tracker?.report(parentSessionId)
    const stats = report?.auto
    const judge = report?.auxiliaryCalls?.byKind?.find(row => row.kind === 'auto-judge')
    expect(report?.schemaVersion === 3 && isDeepStrictEqual(Object.keys(stats ?? {}).sort(),
      ['decisionSummary', 'history', 'incomplete', 'storage', 'truncated']), 'expected an aggregate-only v3 report')
    expect(stats?.storage === 'persistent' && stats.history === 'retained', 'isolated DSH must open the Auto statistics domain')
    expect(judge?.timedCalls === 3 && judge.totalDurationMs >= 0 && judge.pending === 0, 'all mock judge streams must settle once')
    expect(!('byModel' in report.auxiliaryCalls) && isDeepStrictEqual(report.auxiliaryCalls.rootByKind, report.auxiliaryCalls.byKind),
      'only the root agent ran judge streams')
    expect(judge?.calls === 3 && judge.totalTokens === 6, 'three independent judge calls should account for six tokens')
    expect(report?.rootTotals?.totalTokens === 6, 'the root total must not include judge overhead')
    const decisionSummary = stats?.decisionSummary
    expect(decisionSummaryRowKeys(decisionSummary),
      `dynamic Auto decisionSummary rows must contain only source, level, count and lastAt, saw ${JSON.stringify(decisionSummary)}`)
    expect(decisionSummaryRowsValid(decisionSummary),
      `dynamic Auto decisionSummary rows need valid count and positive epoch lastAt, saw ${JSON.stringify(decisionSummary)}`)
    const decisionRows = Array.isArray(decisionSummary) ? decisionSummary : []
    const decisionLow = decisionRows.find(row => row?.source === 'model' && row?.level === 'low')
    const decisionHigh = decisionRows.find(row => row?.source === 'model' && row?.level === 'high')
    const decisionTotal = decisionRows.reduce((total, row) => total + (Number.isSafeInteger(row?.count) ? row.count : NaN), 0)
    expect(decisionSummaryRowsValid(decisionSummary) && decisionSummary.length === 2
      && decisionRows.every(row => row?.source === 'model') && decisionTotal === 3
      && decisionLow?.count === 1 && decisionHigh?.count === 2,
      `three true mock judge turns must aggregate as model low 1 and model high 2, saw ${JSON.stringify(decisionSummary)}`)
    const decisionSummaryBeforeManual = structuredClone(decisionSummary)
    usageEvidence = { storage: stats?.storage, timedCalls: judge?.timedCalls,
      judgeCalls: judge?.calls, judgeTokens: judge?.totalTokens, rootTokens: report?.rootTotals?.totalTokens,
      decisionSummary: decisionSummaryBeforeManual }

    const beforeManual = calls.length
    parent.model.select({ provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'max' })
    await new Promise(resolve => setTimeout(resolve, MANUAL_SETTLE_MS))
    expect(calls.length === beforeManual, 'manual takeover selection triggered an LLM call')
    await runTurn('manual', parent, parentSessionId, 'max', null, { actor: 'A', manualTakeover: true, sessionMode: 'manual' })
    const afterManualReport = await tracker?.report(parentSessionId)
    expect(isDeepStrictEqual(afterManualReport?.auxiliaryCalls, report.auxiliaryCalls), 'manual takeover must not add judge calls')
    expect(isDeepStrictEqual(afterManualReport?.auto?.decisionSummary, decisionSummaryBeforeManual),
      `manual takeover must not change the Auto decision summary, saw ${JSON.stringify(afterManualReport?.auto?.decisionSummary)}`)

    if (sessionSettingsAvailable) {
      peerSessionId = `auto-probe-peer-${randomUUID()}`
      const beforePeer = calls.length
      peerHandle = await withTimeout(agents.create({
        sessionId: peerSessionId,
        agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
        meta: { cwd: process.cwd() },
      }), CREATE_TIMEOUT_MS, 'peer agent creation')
      peer = peerHandle.agent
      expect(calls.length === beforePeer, 'peer agent creation triggered an LLM call')

      const globalBeforeSession = structuredClone(store.current())
      const globalRevisionBeforeSession = store.revision()
      const sessionSummary = value => (value !== null && typeof value === 'object'
        ? { enabled: value.enabled ?? null, mainEffort: value.mainEffort ?? null }
        : (value ?? null))
      const globalSummary = () => ({
        mainEffort: store.current().mainEffort ?? null,
        autoJudgeModel: store.current().auto?.judgeModel?.model ?? null,
        revision: store.revision(),
      })
      const readSession = async (label, id) => {
        const result = await withTimeout(Promise.resolve().then(() => sessionSettings.getSession(id)), TURN_TIMEOUT_MS, `${label} getSession`)
        return sessionSummary(result)
      }
      const sessionReport = {
        available: true,
        initialMainEffort: initialConfig.mainEffort ?? null,
        globalBefore: globalSummary(),
        globalAfter: null,
        globalUnchanged: false,
        globalRevisionUnchanged: false,
        aBefore: null,
        aDisabled: null,
        bEnabled: null,
        aEnabled: null,
        aManual: null,
        aAuto: null,
        bAfter: null,
      }
      sessionSettingsReport = sessionReport

      sessionReport.aBefore = await readSession('A before session settings', parentSessionId)
      await setSession('A disable', parentSessionId, { enabled: false })
      sessionReport.aDisabled = await readSession('A disabled', parentSessionId)
      expect(sessionReport.aDisabled?.enabled === false,
        `A session after disable: ${JSON.stringify(sessionReport.aDisabled)}, expected enabled false`)

      await setSession('B enable', peerSessionId, { enabled: true })
      sessionReport.bEnabled = await readSession('B enabled', peerSessionId)
      expect(sessionReport.bEnabled?.enabled === true && sessionReport.bEnabled?.mainEffort === 'follow',
        `B session after enable: ${JSON.stringify(sessionReport.bEnabled)}, expected enabled follow`)
      toolVisibility.aOff = await checkTools('A plugin tools disabled (B enabled)', parent, false)
      toolVisibility.bOn = await checkTools('B plugin tools enabled', peer, true)

      await runTurn('a-disabled', parent, parentSessionId, 'max', null, { actor: 'A', sessionMode: 'disabled' })
      await setSession('B dynamic', peerSessionId, { mainEffort: 'dynamic' })
      await runTurn('b-dynamic', peer, peerSessionId, 'high', JUDGE_B, { actor: 'B', sessionMode: 'dynamic' })

      await setSession('A enable', parentSessionId, { enabled: true })
      sessionReport.aEnabled = await readSession('A enabled', parentSessionId)
      expect(sessionReport.aEnabled?.enabled === true && sessionReport.aEnabled?.mainEffort === 'follow',
        `A session after enable: ${JSON.stringify(sessionReport.aEnabled)}, expected enabled follow`)
      toolVisibility.aOn = await checkTools('A plugin tools re-enabled', parent, true)
      await runTurn('a-follow', parent, parentSessionId, 'max', null, { actor: 'A', sessionMode: 'follow' })
      await setSession('A explicit Auto', parentSessionId, { mainEffort: 'dynamic' })
      await runTurn('a-explicit-dynamic', parent, parentSessionId, 'high', JUDGE_B, { actor: 'A', sessionMode: 'dynamic', entryEffort: 'max', expectHeaderReuse: true })

      await setSession('A manual max', parentSessionId, { mainEffort: 'max' })
      sessionReport.aManual = await readSession('A manual', parentSessionId)
      expect(sessionReport.aManual?.enabled === true && sessionReport.aManual?.mainEffort === 'max',
        `A session after manual: ${JSON.stringify(sessionReport.aManual)}, expected enabled max`)
      await runTurn('a-session-manual', parent, parentSessionId, 'max', null, { actor: 'A', manualTakeover: true, sessionMode: 'manual', expectHeaderReuse: true })

      await setSession('A back to dynamic', parentSessionId, { mainEffort: 'dynamic' })
      sessionReport.aAuto = await readSession('A back to dynamic', parentSessionId)
      expect(sessionReport.aAuto?.enabled === true && sessionReport.aAuto?.mainEffort === 'dynamic',
        `A session after dynamic: ${JSON.stringify(sessionReport.aAuto)}, expected enabled dynamic`)
      await runTurn('a-session-dynamic', parent, parentSessionId, 'high', JUDGE_B, { actor: 'A', sessionMode: 'dynamic', entryEffort: 'max', expectHeaderReuse: true })

      sessionReport.bAfter = await readSession('B after A toggles', peerSessionId)
      expect(sessionReport.bAfter?.enabled === true && sessionReport.bAfter?.mainEffort === 'dynamic',
        `B session after A toggles: ${JSON.stringify(sessionReport.bAfter)}, expected enabled dynamic`)
      toolVisibility.bAfter = await checkTools('B plugin tools after A toggles', peer, true)

      sessionReport.globalAfter = globalSummary()
      sessionReport.globalUnchanged = isDeepStrictEqual(store.current(), globalBeforeSession)
      sessionReport.globalRevisionUnchanged = store.revision() === globalRevisionBeforeSession
      expect(sessionReport.globalUnchanged, 'session settings wrote the global config store')
      expect(sessionReport.globalRevisionUnchanged, 'session settings bumped the global config revision')
      expect(store.current().mainEffort === 'follow', `global mainEffort after session settings ${JSON.stringify(store.current().mainEffort)}, expected follow`)
      const currentEntry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
      expect(currentEntry === entry && currentEntry?.fiber === pluginFiber && currentEntry?.fiber?.uid === pluginUid,
        'plugin remounted after session settings')
      expect(getConfigStore(currentEntry?.fiber?.ctx) === store, 'config store replaced after session settings')
      expect(agents.get(parentSessionId) === parent && agents.get(peerSessionId) === peer,
        'agents changed after session settings')

      await setAuto(JUDGE_A)
      const b03BeforeFailures = failures.length
      // Distinguish the frozen entry, the stale low judge and the new max menu preference.
      const b03Entry = { provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'medium' }
      const b03Expected = { ...b03Entry, reasoningEffort: 'max' }
      parent.model.select(b03Entry)
      await setSession('B03 enable dynamic after setting entry', parentSessionId, { mainEffort: 'dynamic' })
      expectRoute(projectRoute(parent.model.current()), b03Entry, 'B03 entry selection')
      const b03BeforeCalls = calls.length
      const b03BeforeEvents = parent.session.seq
      const b03BeforeEvidence = evidence.length
      const b03MenuBefore = await readSession('B03 before menu change', parentSessionId)
      expect(b03MenuBefore?.enabled === true && b03MenuBefore?.mainEffort === 'dynamic',
        `B03 menu before change: ${JSON.stringify(b03MenuBefore)}, expected enabled dynamic`)
      const b03JudgeEntered = Promise.withResolvers()
      const b03JudgeRelease = Promise.withResolvers()
      const b03JudgeGate = {
        sessionId: undefined,
        model: undefined,
        entered: b03JudgeEntered.promise,
        awaitRelease: b03JudgeRelease.promise,
        markEntered(sessionId) { b03JudgeGate.sessionId = sessionId; b03JudgeEntered.resolve() },
        release: b03JudgeRelease.resolve,
      }
      const b03MainEntered = Promise.withResolvers()
      const b03MainRelease = Promise.withResolvers()
      const b03MainGate = {
        sessionId: undefined,
        entered: b03MainEntered.promise,
        awaitRelease: b03MainRelease.promise,
        markEntered(sessionId) { b03MainGate.sessionId = sessionId; b03MainEntered.resolve() },
        release: b03MainRelease.resolve,
      }
      gates.push(b03JudgeGate, b03MainGate)
      judgeGateQueue.push(b03JudgeGate)
      gateQueue.push(b03MainGate)
      parent.followup(createUserMessage({
        content: [{ type: 'text', text: 'auto probe b03 menu change during judge' }],
        source: { kind: 'user' },
      }))
      await withTimeout(b03JudgeGate.entered, TURN_TIMEOUT_MS, 'B03 judge call')
      expect(b03JudgeGate.sessionId === undefined, `B03 judge call carried sessionId ${JSON.stringify(b03JudgeGate.sessionId)}`)
      expect(b03JudgeGate.model === JUDGE_A, `B03 judge model ${JSON.stringify(b03JudgeGate.model)}, expected ${JUDGE_A}`)
      await setSession('B03 menu max during judge', parentSessionId, { mainEffort: 'max' })
      const b03MenuAfter = await readSession('B03 after menu max', parentSessionId)
      expect(b03MenuAfter?.enabled === true && b03MenuAfter?.mainEffort === 'max',
        `B03 menu after change: ${JSON.stringify(b03MenuAfter)}, expected enabled max`)
      b03JudgeGate.release()
      await withTimeout(b03MainEntered.promise, TURN_TIMEOUT_MS, 'B03 main request after menu max')
      expect(b03MainGate.sessionId === parentSessionId,
        `B03 main request paused for ${JSON.stringify(b03MainGate.sessionId)}, expected ${JSON.stringify(parentSessionId)}`)
      const b03Pending = projectRoute(parent.model.current())
      expectRoute(b03Pending, b03Expected, 'B03 next-step selection during the frozen request')
      b03MainGate.release()
      await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'B03 idle after main request')
      const b03MenuAtIdle = await readSession('B03 menu after idle', parentSessionId)
      expect(isDeepStrictEqual(b03MenuAtIdle, b03MenuAfter),
        `B03 menu after idle: ${JSON.stringify(b03MenuAtIdle)}, expected enabled max`)

      const b03Calls = calls.slice(b03BeforeCalls)
      const b03JudgeCalls = b03Calls.filter(call => call.judge === true)
      const b03MainCalls = b03Calls.filter(call => call.sessionId === parentSessionId)
      const b03Events = await parent.session.readEvents(b03BeforeEvents)
      const b03UserMessages = b03Events.filter(event => event.type === 'user/message')
      const b03SelectionEvents = b03Events
        .filter(event => event.type === 'model/selection').map(event => projectRoute(event.data))
      const b03HeaderEvents = b03Events
        .filter(event => event.type === 'request/header').map(event => projectRoute(event.data?.header?.config))
      const b03Evidence = evidence.slice(b03BeforeEvidence).filter(record => record.sessionId === parentSessionId)
      const b03EvidenceSelections = b03Evidence.filter(record => record.event === 'model/selection').map(projectRoute)
      const b03EvidenceHeaders = b03Evidence.filter(record => record.event === 'request/header').map(projectRoute)
      const b03EvidenceStreams = b03Evidence.filter(record => record.event === 'llm/stream').map(projectRoute)
      const b03ExpectedSelections = [b03Expected, b03Entry]
      const b03Current = projectRoute(parent.model.current())
      expect(b03JudgeCalls.length === 1, `B03 judge calls ${b03JudgeCalls.length}, expected 1`)
      expect(b03JudgeCalls[0]?.model === JUDGE_A, `B03 judge call model ${JSON.stringify(b03JudgeCalls[0]?.model)}, expected ${JUDGE_A}`)
      expect(b03MainCalls.length === 1, `B03 adapter main calls ${b03MainCalls.length}, expected 1`)
      expectRoute(projectRoute(b03MainCalls[0]), b03Entry, 'B03 adapter')
      expect(b03UserMessages.length === 1, `B03 user messages delivered ${b03UserMessages.length}, expected 1`)
      expect(isDeepStrictEqual(b03SelectionEvents, b03ExpectedSelections),
        `B03 session model/selection ${JSON.stringify(b03SelectionEvents)}, expected max then medium`)
      expect(b03HeaderEvents.length === 1, `B03 session request/header events ${b03HeaderEvents.length}, expected 1`)
      expectRoute(b03HeaderEvents[0], b03Entry, 'B03 session request/header')
      expect(isDeepStrictEqual(b03EvidenceSelections, b03ExpectedSelections),
        `B03 evidence model/selection ${JSON.stringify(b03EvidenceSelections)}, expected max then medium`)
      expect(b03EvidenceHeaders.length === 1, `B03 evidence request/header records ${b03EvidenceHeaders.length}, expected 1`)
      expectRoute(b03EvidenceHeaders[0], b03Entry, 'B03 evidence request/header')
      expect(b03EvidenceStreams.length === 1, `B03 evidence llm/stream records ${b03EvidenceStreams.length}, expected 1`)
      expectRoute(b03EvidenceStreams[0], b03Entry, 'B03 evidence llm/stream')
      expectRoute(b03Current, b03Entry, 'B03 restore the unused choice after a single step')
      menuDuringJudge = {
        pass: failures.length === b03BeforeFailures,
        sessionId: parentSessionId,
        menuBefore: b03MenuBefore,
        menuAfter: b03MenuAfter,
        menuAtIdle: b03MenuAtIdle,
        entry: b03Entry,
        expected: b03Expected,
        pending: b03Pending,
        judgeCalls: b03JudgeCalls.map(call => ({ provider: call.provider, model: call.model, sessionId: call.sessionId ?? null })),
        adapterMainCalls: b03MainCalls.map(call => projectRoute(call) ?? null),
        userMessages: b03UserMessages.length,
        sessionModelSelections: b03SelectionEvents,
        sessionRequestHeaders: b03HeaderEvents,
        evidenceModelSelections: b03EvidenceSelections,
        evidenceRequestHeaders: b03EvidenceHeaders,
        evidenceStreams: b03EvidenceStreams,
        current: b03Current,
        ...(failures.length > b03BeforeFailures ? { failures: failures.slice(b03BeforeFailures) } : {}),
      }

      await setSession('B04 reset A to dynamic', parentSessionId, { mainEffort: 'dynamic' })
      const b04BeforeFailures = failures.length
      const b04MenuBefore = await readSession('B04 before host manual selection', parentSessionId)
      expect(b04MenuBefore?.enabled === true && b04MenuBefore?.mainEffort === 'dynamic',
        `B04 menu before manual selection: ${JSON.stringify(b04MenuBefore)}, expected enabled dynamic`)
      const b04BeforeCalls = calls.length
      const b04BeforeEvents = parent.session.seq
      const b04BeforeEvidence = evidence.length
      expectRoute(projectRoute(parent.model.current()), b03Entry, 'B04 selection before host takeover')
      parent.model.select({ provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'high' })
      await new Promise(resolve => setTimeout(resolve, MANUAL_SETTLE_MS))
      expect(calls.length === b04BeforeCalls, 'B04 host manual selection triggered an LLM call')
      const b04MenuManual = await readSession('B04 after host manual selection', parentSessionId)
      expect(b04MenuManual?.enabled === true && b04MenuManual?.mainEffort === 'follow',
        `B04 menu after host manual selection: ${JSON.stringify(b04MenuManual)}, expected enabled follow`)
      const b04ConfigBeforeTune = structuredClone(store.current())
      const b04CallsBeforeTune = calls.length
      await withTimeout(Promise.resolve().then(() => entry.update({
        config: withActiveSettings(b04ConfigBeforeTune, {
          auto: { ...b04ConfigBeforeTune.auto, timeoutMs: 7000 },
        }),
      })), TURN_TIMEOUT_MS, 'B04 Auto timeout update')
      expect(calls.length === b04CallsBeforeTune, 'B04 Auto timeout update triggered an LLM call')
      assertNoRemount()
      const b04ConfigAfterTune = store.current()
      expect(b04ConfigBeforeTune.auto?.timeoutMs === 5000,
        `B04 Auto timeout before tune ${JSON.stringify(b04ConfigBeforeTune.auto?.timeoutMs)}, expected 5000`)
      expect(b04ConfigAfterTune.auto?.timeoutMs === 7000,
        `B04 Auto timeout after tune ${JSON.stringify(b04ConfigAfterTune.auto?.timeoutMs)}, expected 7000`)
      expect(b04ConfigAfterTune.enabled === b04ConfigBeforeTune.enabled,
        'B04 timeout tune changed enabled')
      expect(b04ConfigAfterTune.mainEffort === b04ConfigBeforeTune.mainEffort,
        'B04 timeout tune changed mainEffort')
      const b04MenuTuned = await readSession('B04 after Auto timeout tune', parentSessionId)
      expect(b04MenuTuned?.enabled === true && b04MenuTuned?.mainEffort === 'follow',
        `B04 menu after timeout tune: ${JSON.stringify(b04MenuTuned)}, expected enabled follow`)

      const b04Entered = Promise.withResolvers()
      const b04Release = Promise.withResolvers()
      const b04Gate = {
        sessionId: undefined,
        entered: b04Entered.promise,
        awaitRelease: b04Release.promise,
        markEntered(sessionId) { b04Gate.sessionId = sessionId; b04Entered.resolve() },
        release: b04Release.resolve,
      }
      gates.push(b04Gate)
      gateQueue.push(b04Gate)
      parent.followup(createUserMessage({
        content: [{ type: 'text', text: 'auto probe b04 timeout tune keeps manual selection' }],
        source: { kind: 'user' },
      }))
      await withTimeout(b04Gate.entered, TURN_TIMEOUT_MS, 'B04 main request after timeout tune')
      expect(b04Gate.sessionId === parentSessionId,
        `B04 main request paused for ${JSON.stringify(b04Gate.sessionId)}, expected ${JSON.stringify(parentSessionId)}`)
      b04Gate.release()
      await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'B04 idle after main request')

      const b04Calls = calls.slice(b04BeforeCalls)
      const b04JudgeCalls = b04Calls.filter(call => call.judge === true)
      const b04MainCalls = b04Calls.filter(call => call.sessionId === parentSessionId)
      const b04Events = await parent.session.readEvents(b04BeforeEvents)
      const b04UserMessages = b04Events.filter(event => event.type === 'user/message')
      const b04SelectionEvents = b04Events
        .filter(event => event.type === 'model/selection').map(event => projectRoute(event.data))
      const b04HeaderEvents = b04Events
        .filter(event => event.type === 'request/header').map(event => projectRoute(event.data?.header?.config))
      const b04Evidence = evidence.slice(b04BeforeEvidence).filter(record => record.sessionId === parentSessionId)
      const b04EvidenceSelections = b04Evidence.filter(record => record.event === 'model/selection').map(projectRoute)
      const b04EvidenceHeaders = b04Evidence.filter(record => record.event === 'request/header').map(projectRoute)
      const b04EvidenceStreams = b04Evidence.filter(record => record.event === 'llm/stream').map(projectRoute)
      const b04Expected = { provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'high' }
      const b04Current = projectRoute(parent.model.current())
      expect(b04JudgeCalls.length === 0, `B04 judge calls ${b04JudgeCalls.length}, expected 0`)
      expect(b04MainCalls.length === 1, `B04 adapter main calls ${b04MainCalls.length}, expected 1`)
      expectRoute(projectRoute(b04MainCalls[0]), b04Expected, 'B04 adapter')
      expect(b04UserMessages.length === 1, `B04 user messages delivered ${b04UserMessages.length}, expected 1`)
      expect(b04SelectionEvents.length === 1, `B04 session model/selection events ${b04SelectionEvents.length}, expected 1`)
      expectRoute(b04SelectionEvents[0], b04Expected, 'B04 session model/selection')
      expect(b04HeaderEvents.length === 1, `B04 session request/header events ${b04HeaderEvents.length}, expected 1`)
      expectRoute(b04HeaderEvents[0], b04Expected, 'B04 session request/header')
      expect(b04EvidenceSelections.length === 1, `B04 evidence model/selection records ${b04EvidenceSelections.length}, expected 1`)
      expectRoute(b04EvidenceSelections[0], b04Expected, 'B04 evidence model/selection')
      expect(b04EvidenceHeaders.length === 1, `B04 evidence request/header records ${b04EvidenceHeaders.length}, expected 1`)
      expectRoute(b04EvidenceHeaders[0], b04Expected, 'B04 evidence request/header')
      expect(b04EvidenceStreams.length === 1, `B04 evidence llm/stream records ${b04EvidenceStreams.length}, expected 1`)
      expectRoute(b04EvidenceStreams[0], b04Expected, 'B04 evidence llm/stream')
      expectRoute(b04Current, b04Expected, 'B04 current selection')
      manualAfterTimeoutTune = {
        pass: failures.length === b04BeforeFailures,
        sessionId: parentSessionId,
        menuBefore: b04MenuBefore,
        menuAfterManual: b04MenuManual,
        menuAfterTune: b04MenuTuned,
        timeoutBefore: b04ConfigBeforeTune.auto?.timeoutMs ?? null,
        timeoutAfter: b04ConfigAfterTune.auto?.timeoutMs ?? null,
        enabledUnchanged: b04ConfigAfterTune.enabled === b04ConfigBeforeTune.enabled,
        mainEffortUnchanged: b04ConfigAfterTune.mainEffort === b04ConfigBeforeTune.mainEffort,
        expected: b04Expected,
        judgeCalls: b04JudgeCalls.map(call => ({ provider: call.provider, model: call.model, sessionId: call.sessionId ?? null })),
        adapterMainCalls: b04MainCalls.map(call => projectRoute(call) ?? null),
        userMessages: b04UserMessages.length,
        sessionModelSelections: b04SelectionEvents,
        sessionRequestHeaders: b04HeaderEvents,
        evidenceModelSelections: b04EvidenceSelections,
        evidenceRequestHeaders: b04EvidenceHeaders,
        evidenceStreams: b04EvidenceStreams,
        current: b04Current,
        ...(failures.length > b04BeforeFailures ? { failures: failures.slice(b04BeforeFailures) } : {}),
      }
    }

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
    if (peerHandle !== undefined) {
      try { await withTimeout(peerHandle.dispose(), DISPOSE_TIMEOUT_MS, 'peer dispose') } catch (error) { failures.push(`probe-auto peer dispose: ${errorMessage(error)}`) }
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
    peer: { sessionId: peerSessionId ?? null, executionModel: EXEC_MODEL },
    sessionSettings: sessionSettingsReport,
    hostPreStepGate,
    menuDuringJudge,
    manualAfterTimeoutTune,
    usageEvidence,
    toolVisibility,
    turns,
    guard: {
      blockedNonLocal: guard.blockedNonLocal - (guard.guardCheckBlocked ? 1 : 0),
      blockedOther: guard.blockedOther - (guard.auxiliaryBlocked ? 1 : 0),
      guardCheckBlocked: guard.guardCheckBlocked,
      auxiliaryBlocked: guard.auxiliaryBlocked,
    },
    notes: [
      'Auto judge calls are independent no-sessionId calls; main execution calls are marked agent-loop requests for the selected session.',
      'The probe waits for the actual main request at the mock adapter, then releases it and waits for idle; it does not rely on whenIdle() alone.',
      'B03 changes the menu to max while the low judge is paused. The single request, header and stream stay medium; the unused max selection rolls back to medium at idle without reverting the menu.',
      'B04 selects high through the host Agent, changes only auto.timeoutMs from 5000 to 7000 through the entry config, then checks the menu still reports follow and the next request stays high with no judge call and a single delivery.',
      'P0-05 control only: with no ownership record, a plain user message 帮我查一下 reaches the local main adapter; an explicit agent/pre-step reject registered on a separate test agent\'s own scoped ctx blocks that agent\'s first step with no step/start, request/header, or adapter call. Automatic natural-language ownership inference and a deterministic ownership gate are not implemented or claimed.',
      'The P0-05 plain agent is a fresh session; its auxiliary session-title request is blocked by the same llm/stream guard as other auxiliary calls, so the control counts only the main adapter request and makes no external call.',
      'Session-scoped settings come from getSessionSettings(entry.fiber.ctx); A off/B on is checked at the actual tools surface, and the global ConfigStore is verified unchanged.',
      'No external provider or network; the mock adapter and global llm/stream guard keep all calls local.',
    ],
    failures,
  }
}
