import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { isAttemptId } from '../lib/task-ledger.js'
import { MEMBER_SHELL_TOOL_NAMES } from '../lib/tool-names.js'
import { memberToolSelection } from '../lib/tool-policy.js'
import { assertHostManifest } from './host-versions.mjs'
import { hasFinalResponseGuidance } from './probe-collaboration.mjs'

const MOCK_PROVIDER = 'spawn-probe'
const MODEL_A = 'spawn-a'
const MODEL_B = 'spawn-b'
const ROLE = 'explorer'
const MODELS = {
  [MODEL_A]: { efforts: ['low', 'high'], defaultEffort: 'low' },
  [MODEL_B]: { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
}
const GUARD_PROVIDER = 'spawn-guard-check'
const GUARD_MODEL = 'spawn-guard-check-model'
const CREATE_TIMEOUT_MS = 15_000
const TURN_TIMEOUT_MS = 10_000
const DISPOSE_TIMEOUT_MS = 5_000
const SIGNAL_WAIT_MS = 500
const LATE_WAIT_MS = 200
const PROGRESS_WAIT_MS = 4_000
const SCOPED_ROLE = 'fixer'
const EFFORT_LOW = 'low'
const EFFORT_HIGH = 'high'
const PROGRESS_STAGES = new Set([
  'waiting', 'judging', 'starting', 'running', 'retrying', 'fallback',
  'completed', 'failed', 'cancelled', 'unreconciled',
])
const SHELL_TOOL_NAMES = [...MEMBER_SHELL_TOOL_NAMES, 'shell', 'terminal_exec', 'terminal_open']
const FEEDBACK_TOOL = 'slim_auto_feedback'
const COMMON_TOOLS = ['read', 'glob', 'grep', 'read_image', 'skill', 'slim_auto_read', FEEDBACK_TOOL]
const ORDINARY_READONLY_TOOLS = [...COMMON_TOOLS, ...MEMBER_SHELL_TOOL_NAMES]
const ASK_USER_TOOL = 'ask_user_question'
const RESUME_TOOL = 'slim_auto_resume'
const TASK_STATUS_TOOL = 'slim_auto_task_status'
const RESUME_STATUS_NEXT_ACTION = 'Call slim_auto_resume with exactly this childId and a new prompt. It continues the same settled child using the registered role and original write scope; it never appends to a running child or starts a new child.'
const ACTIVE_STATUS_NEXT_ACTION = 'A local execution lock is held for this child. Wait for the current run to settle and for completion evidence; slim_auto_resume cannot append to or reopen it. Use the existing slim_auto_orchestrator only when an explicit append is appropriate.'
const HOST_CHILD_IDENTITY = 'You are a subagent delegated by agent '
const HOST_ROOT_IDENTITY = 'You are the root agent. Your name is '
const HOST_CHILD_FINISH_GUIDANCE = 'When you finish, use send_message to send a self-contained result to the agent that delegated you.'
const DELEGATION_TOOLS = ['subagent', 'subagent_fork', 'workflow', 'slim_auto_orchestrator', 'slim_auto_delegate', 'slim_auto_council']
const LIBRARIAN_TOOLS = [...ORDINARY_READONLY_TOOLS, 'web_search', 'web_fetch', 'exa_search', 'exa_fetch', 'platform_search']
const ROLE_PROMPT_KEYS = {
  oracle: { own: ['oracleGuide', 'oracleTask'], foreign: ['designerGuide', 'designerTask'] },
  designer: { own: ['designerGuide', 'designerTask'], foreign: ['oracleGuide', 'oracleTask'] },
}

function checkToolGuard(agent, name, args) {
  const tools = agent?.ctx?.tools
  if (typeof tools?.checkGuards !== 'function') {
    return { available: false, denied: null, reason: null, shape: 'unavailable' }
  }
  try {
    const denial = tools.checkGuards({ agent, name, arguments: args })
    if (denial === undefined) return { available: true, denied: false, reason: null, shape: 'undefined' }
    const shape = typeof denial
    const reason = typeof denial === 'string'
      ? denial
      : (denial !== null && typeof denial === 'object' && typeof denial.reason === 'string' ? denial.reason : null)
    return { available: true, denied: true, reason, shape }
  } catch (error) {
    return { available: true, denied: null, reason: null, shape: 'error', error: errorMessage(error) }
  }
}

function readLifecycle(info, event) {
  if (info === null || typeof info !== 'object') return undefined
  const { runId, parentSessionId, id, provider, local, stopReason } = info
  if (typeof runId !== 'string' || runId.length === 0
    || typeof parentSessionId !== 'string' || parentSessionId.length === 0
    || typeof id !== 'string' || id.length === 0
    || typeof provider !== 'string' || provider.length === 0
    || typeof local !== 'boolean') return undefined
  return {
    event, runId, childId: id, parentSessionId, provider, local,
    ...(event === 'subagent/end' && typeof stopReason === 'string' ? { stopReason } : {}),
  }
}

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
async function settleWithin(promise, milliseconds) {
  let timer
  try {
    return await Promise.race([
      promise.then(value => ({ settled: true, value }), error => ({ settled: true, error })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ settled: false }), milliseconds) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
async function waitFor(predicate, milliseconds, label) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline) {
    const value = predicate()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`${label} timed out after ${milliseconds} ms`)
}
function activeScheme(config) {
  return config.schemes?.find(candidate => candidate.id === config.activeScheme) ?? config.schemes?.[0]
}
function roleAssignment(config, role) {
  return activeScheme(config)?.specialists?.[role]
}
function roleRoute(config, role) {
  const assignment = roleAssignment(config, role)
  if (assignment === undefined || assignment.model === 'inherit' || typeof assignment.model !== 'object') return undefined
  return {
    provider: assignment.model.provider,
    model: assignment.model.model,
    ...(typeof assignment.effort === 'string' && assignment.effort !== 'default' ? { reasoningEffort: assignment.effort } : {}),
  }
}
function visibleToolNames(tools, scope) {
  if (typeof tools?.getAll !== 'function') return undefined
  try {
    const listed = scope === undefined ? tools.getAll() : tools.getAll(scope)
    if (!Array.isArray(listed)) return undefined
    return new Set(listed
      .map(entry => typeof entry === 'string' ? entry : entry?.name)
      .filter(name => typeof name === 'string' && name !== ''))
  } catch {
    return undefined
  }
}
function askUserDefinitionVisible(tools, scope) {
  try {
    const definition = typeof tools?.get === 'function' ? tools.get(ASK_USER_TOOL, scope) : undefined
    return definition?.name === ASK_USER_TOOL && typeof definition?.execute === 'function'
  } catch {
    return false
  }
}
function modelInputFacts(messages) {
  const identityTexts = []
  if (Array.isArray(messages)) {
    for (const message of messages) {
      const sections = message?.source?.sections
      if (!Array.isArray(sections)) continue
      for (const section of sections) {
        if (section?.name === 'subagent:identity' && typeof section.text === 'string') identityTexts.push(section.text)
      }
    }
  }
  const identity = [...new Set(identityTexts)].join('\n')
  const messageText = JSON.stringify(messages ?? [])
  return {
    identitySection: identityTexts.length > 0,
    identity: {
      child: identity.includes(HOST_CHILD_IDENTITY),
      root: identity.includes(HOST_ROOT_IDENTITY),
      finishSendMessage: identity.includes(HOST_CHILD_FINISH_GUIDANCE),
      reportToParent: identity.includes(FEEDBACK_TOOL),
      finalResponse: /final (?:answer|response)/i.test(identity),
      sendMessage: identity.includes('send_message'),
      orchestrator: identity.includes('slim_auto_orchestrator'),
      nativeOrUnowned: /native|unowned/i.test(identity),
      hostMessageGuidance: identity.includes('To message other agents, use send_message('),
      hostNativeOrUnownedOnly: identity.includes('host-native or unowned agents'),
      subjectToGuards: identity.includes('subject to the host tools, permissions, and guards'),
      pluginOwnedBlocked: identity.includes('plugin-owned')
        && identity.includes('ownership guard blocks send_message'),
      noDirectGuess: identity.includes('do not use it for them or guess another direct route'),
      routeNative: identity.includes('the native slim_auto_orchestrator tool'),
      routePtc: identity.includes('tools.slim_auto_orchestrator'),
      routeUnavailable: identity.includes('No delegation entry is verified for this step'),
      listAgents: identity.includes('list_agents({})'),
      ordinaryFinalResponse: identity.includes('do not also send it with send_message'),
      ordinaryReportGuidance: identity.includes('use slim_auto_feedback only when appropriate'),
    },
    reportGuidance: messageText.includes(FEEDBACK_TOOL),
    finalResponseGuidance: hasFinalResponseGuidance(messages),
  }
}
function ambiguityNoticeFacts(message) {
  const source = message.source
  const text = Array.isArray(message.content) ? message.content
    .filter(block => block?.type === 'text').map(block => block.text).join('\n') : ''
  const nextAction = /^Next action: (.+)$/m.exec(text)?.[1] ?? ''
  return {
    senderSessionId: source?.senderSessionId ?? null,
    failed: source?.form === 'notice' && source?.stopReason === 'error' && /^Status: failed$/m.test(text),
    childError: /^Code: CHILD_ERROR$/m.test(text),
    ambiguousDelivery: /^Cause: AMBIGUOUS_DELIVERY$/m.test(text),
    noReplay: /\b(?:do not|don['’]t|never|avoid)\b[^.!?]*\b(?:retry|repeat|resend|replay)\b/i.test(nextAction),
    verifyChildActions: /\b(?:check|verify|confirm|inspect|review)\b[^.!?]*\bchild\b[^.!?]*\b(?:actions?|operations?|side effects?|work)\b/i.test(nextAction),
    verifyProviderDelivery: /\b(?:check|verify|confirm|reconcile)\b[^.!?]*\b(?:provider|vendor)\b[^.!?]*\b(?:deliver\w*|receiv\w*|receipt)\b/i.test(nextAction),
  }
}

function createMockAdapter(LlmAdapter, calls, gateQueue, forbidden, promptMarkers, ambiguityFixture) {
  return new (class SpawnProbeAdapter extends LlmAdapter {
    async listModels(provider) {
      return Object.entries(MODELS).map(([id]) => ({ provider, id, name: id, description: 'spawn probe in-memory mock' }))
    }
    async resolveModel(provider, model) {
      const spec = MODELS[model]
      if (spec === undefined) throw new Error(`spawn probe mock adapter has no model "${model}" for provider "${provider}"`)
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
      const messages = options?.messages ?? []
      const messageText = JSON.stringify(messages)
      const lastRelay = JSON.stringify(messages.findLast(message => message?.source?.kind === 'agent-message')?.content ?? [])
      calls.push({
        ...route,
        temperature: options?.temperature,
        ...(typeof options?.sessionId === 'string' ? { sessionId: options.sessionId } : {}),
        tools: Array.isArray(options?.tools) ? options.tools.map(tool => tool.name) : [],
        leakedForbidden: messageText.includes(forbidden),
        promptHits: Object.fromEntries(Object.entries(promptMarkers).map(([key, marker]) => [key, messageText.includes(marker)])),
        permissionIncrement: lastRelay.includes(promptMarkers.permissionIncrement) && !lastRelay.includes(promptMarkers.permissionTask),
        recoveryIncrement: lastRelay.includes('Continue only unfinished work')
          && !lastRelay.includes(promptMarkers.recoveryTask) && !lastRelay.includes('Session-start tool permissions'),
        input: modelInputFacts(options?.messages),
        ...(options?.sessionId === ambiguityFixture.parentId ? {
          ambiguity: {
            notices: (options?.messages ?? [])
              .filter(message => message?.source?.kind === 'subagent-settled').map(ambiguityNoticeFacts),
            leakedRawError: messageText.includes(ambiguityFixture.failure.message),
          },
        } : {}),
      })
      if (options?.provider !== MOCK_PROVIDER) throw new Error(`spawn probe mock adapter received non-local provider "${String(options?.provider)}"`)
      const gate = gateQueue[0]
      if (gate !== undefined && options?.sessionId !== gate.skipSessionId) {
        gateQueue.shift()
        gate.markEntered(options?.sessionId, options?.signal)
        await gate.awaitRelease
      }
      if (options?.signal?.aborted) {
        const error = new Error('spawn probe stream aborted')
        error.name = 'AbortError'
        throw error
      }
      if (gate?.finishFailure !== undefined && options?.sessionId === gate.sessionId) {
        yield { type: 'finish', reason: { kind: 'error', failure: gate.finishFailure } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

export function checkB05Decisions(parent, child) {
  const rows = parent.auto?.decisionSummary
  const valid = Array.isArray(rows) && rows.length === 2 && [EFFORT_LOW, EFFORT_HIGH].every(level => rows.some(row =>
    Number.isSafeInteger(row?.lastAt) && row.lastAt > 0
    && isDeepStrictEqual(row, { source: 'local', level, count: 1, lastAt: row.lastAt })))
  if (!valid) throw new Error('parent tree must contain exactly one local low and one local high suggestion without details')
  const { storage } = parent.auto
  const unavailable = storage === 'unavailable'
  const coverage = { storage, history: storage === 'persistent' ? 'retained' : 'live-only', incomplete: unavailable, truncated: unavailable }
  if (!['persistent', 'memory', 'unavailable'].includes(storage)
    || !isDeepStrictEqual(parent.auto, { ...coverage, decisionSummary: rows })) {
    throw new Error('unexpected parent Auto coverage')
  }
  if (unavailable) {
    const warned = [parent, child].every(({ warnings }) => Array.isArray(warnings) && warnings.includes('USAGE_AUTO_DECISIONS_UNAVAILABLE'))
    if (!warned || !isDeepStrictEqual(child.auto, coverage)) {
      throw new Error('unavailable Auto storage must flag unknown child coverage and omit its summary')
    }
    return 'unknown'
  }
  if (!isDeepStrictEqual(child.auto, { ...coverage, decisionSummary: [] })) {
    throw new Error('expected a verified empty child Auto summary')
  }
  return 'verified-empty'
}

export async function probeSpawn(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') throw new TypeError('probeSpawn: ctx must be a Cordis context exposing on()')
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') throw new TypeError('probeSpawn: hostRequire must be a Node require() bound to the host')

  const failures = []
  const expect = (condition, message) => { if (!condition) failures.push(message) }
  const calls = []
  const evidence = []
  const writerToolSamples = []
  const pluginIdentitySamples = []
  const hostNativeIdentitySamples = []
  let hostRootAskUserQuestion = null
  let hostRegisteredAskUserQuestion = null
  let askUserQuestionFixtureInstalled = null
  let askUserQuestionFixtureInvoked = false
  let rootAskUserQuestionVisible = null
  let disposeAskUserFixture = null
  const gates = []
  const gateQueue = []
  const dropGate = gate => {
    const index = gateQueue.indexOf(gate)
    if (index !== -1) gateQueue.splice(index, 1)
  }
  const children = []
  const activations = []
  const orchestratorExecutions = []
  const pendingToolExecutions = []
  const rawLifecycle = []
  const ambiguityFixture = {
    parentId: `spawn-probe-ambiguity-parent-${randomUUID()}`,
    failure: { code: 'AMBIGUOUS_DELIVERY', message: `SPAWN_PROBE_RAW_ADAPTER_ERROR_${randomUUID()}` },
  }
  const guard = { blockedNonLocal: 0, blockedOther: 0, guardCheckBlocked: false }
  let orchestratorToolAvailable = false
  let cancellation = null
  let orchestratorCancellation = null
  let continuation = null
  let resumeScenario = null
  let reattachSafety = null
  let progress = null
  let parentHandle
  let progressParentHandle
  let ambiguityParentHandle
  let ambiguity
  let offAmbiguityInbox
  let parent
  let parentSessionId
  let parentPrivateText
  let parentPrivateRecorded = false
  let entry
  let store
  let initialConfig
  let configChanged = false
  let offEvidence
  let offRawStart
  let offRawEnd
  let offGuard
  let disposeAdapter

  try {
    assertHostManifest(hostRequire('@deepseek-ai/dsh/package.json'))
    const { LlmAdapter, createUserMessage, isAgentLoopRequest } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    const subagents = (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents
    expect(llm && typeof llm.registerAdapter === 'function', 'ctx.llm.registerAdapter() is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    expect(subagents && typeof subagents.startActivation === 'function', 'ctx.subagents.startActivation() is unavailable')
    if (!llm || !agents || !subagents || typeof LlmAdapter !== 'function') throw new Error('required host services are unavailable')

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      const marked = isAgentLoopRequest(options)
      if (provider === MOCK_PROVIDER && !hasPurpose && marked) return next()
      if (provider !== MOCK_PROVIDER) guard.blockedNonLocal++
      else guard.blockedOther++
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: 'spawn probe blocked a non-local or auxiliary request' } } }
      })()
    }, { global: true, prepend: true })

    parentPrivateText = `SPAWN_PARENT_PRIVATE_${randomUUID()}`
    const probeMarkers = {
      oracleGuide: `SPAWN_PROBE_ORACLE_GUIDE_${randomUUID()}`,
      oracleTask: `SPAWN_PROBE_ORACLE_TASK_${randomUUID()}`,
      designerGuide: `SPAWN_PROBE_DESIGNER_GUIDE_${randomUUID()}`,
      designerTask: `SPAWN_PROBE_DESIGNER_TASK_${randomUUID()}`,
      recoveryTask: `SPAWN_PROBE_RECOVERY_${randomUUID()}`,
      permissionTask: `SPAWN_PROBE_PERMISSION_TASK_${randomUUID()}`,
      permissionIncrement: `SPAWN_PROBE_PERMISSION_INCREMENT_${randomUUID()}`,
    }
    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, gateQueue, parentPrivateText, probeMarkers, ambiguityFixture))
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined
    offEvidence = ctx.on('auto-slim/evidence', (record) => { if (record !== null && typeof record === 'object') evidence.push({ ...record }) })
    offRawStart = ctx.on('subagent/start', info => {
      const record = readLifecycle(info, 'subagent/start')
      if (record !== undefined) rawLifecycle.push(record)
    })
    offRawEnd = ctx.on('subagent/end', info => {
      const record = readLifecycle(info, 'subagent/end')
      if (record?.stopReason === 'error') record.cold = agents.get(record.childId) === undefined
      if (record !== undefined) rawLifecycle.push(record)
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

    parentSessionId = `spawn-probe-parent-${randomUUID()}`
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: MODEL_A },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'parent agent creation')
    parent = parentHandle.agent
    parent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: parentPrivateText }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    parentPrivateRecorded = JSON.stringify(parent.session.snapshotEvents()).includes(parentPrivateText)
    expect(parentPrivateRecorded, 'parent private message was not recorded')

    const expectRoute = (actual, expected, label) => expect(sameRoute(actual, expected), `${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
    const eventOf = (childId, event) => evidence.find(record => (record.sessionId === childId || record.childId === childId) && record.event === event)
    const assertNoRemount = () => {
      const current = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
      expect(current === entry && current?.fiber === pluginFiber && current?.fiber?.uid === pluginUid
        && getConfigStore(current?.fiber?.ctx) === store && agents.get(parentSessionId) === parent,
      'plugin or parent remounted after config update')
    }
    const setAssignment = async (role, patch) => {
      const next = structuredClone(store.current())
      const scheme = activeScheme(next)
      const assignment = scheme?.specialists?.[role]
      if (scheme === undefined || assignment === undefined) throw new Error(`active scheme or role ${role} is missing`)
      scheme.specialists[role] = { ...assignment, enabled: true, ...patch }
      configChanged = true
      await entry.update({ config: next })
      assertNoRemount()
      return roleAssignment(store.current(), role)
    }
    const updateRole = async (model, effort) => {
      await setAssignment(ROLE, { model: { provider: MOCK_PROVIDER, model }, effort })
      const route = roleRoute(store.current(), ROLE)
      if (route === undefined) throw new Error(`role ${ROLE} route is not explicit`)
      return route
    }
    const sampleInput = (samples, label, call) => {
      const input = call?.input ?? null
      samples.push({
        label,
        identity: input?.identity ?? null,
        reportGuidance: input?.reportGuidance === true,
        finalResponseGuidance: input?.finalResponseGuidance === true,
      })
    }
    const requirePluginChildInput = (label, call) => {
      const input = call?.input
      sampleInput(pluginIdentitySamples, label, call)
      expect(input?.identitySection === true, `${label}: model input has no runtime subagent:identity context`)
      expect(input?.identity?.child === true, `${label}: ordinary plugin child lost the host subagent identity`)
      expect(input?.identity?.finishSendMessage === false, `${label}: ordinary plugin child still receives the host finish send_message instruction`)
      expect(input?.identity?.reportToParent === true, `${label}: ordinary plugin child identity lacks slim_auto_feedback guidance`)
      expect(input?.identity?.ordinaryFinalResponse === true, `${label}: ordinary plugin child identity lacks final-response guidance`)
      expect(input?.reportGuidance === true, `${label}: ordinary plugin child model input lacks slim_auto_feedback guidance`)
      expect(input?.finalResponseGuidance === true, `${label}: ordinary plugin child model input lacks final-answer guidance`)
    }
    const requireHostNativeChildInput = (label, call) => {
      const input = call?.input
      sampleInput(hostNativeIdentitySamples, label, call)
      expect(input?.identitySection === true, `${label}: model input has no runtime subagent:identity context`)
      expect(input?.identity?.child === true, `${label}: host-native child lost the host subagent identity`)
      expect(input?.identity?.finishSendMessage === true, `${label}: host-native child lost the host finish send_message instruction`)
      expect(input?.identity?.hostMessageGuidance === true, `${label}: host-native child lost the original host send_message guidance`)
      expect(input?.identity?.ordinaryFinalResponse === false && input?.identity?.pluginOwnedBlocked === false,
        `${label}: host-native child received plugin-scoped communication guidance instead of the original host guidance`)
    }
    const recordClaimedWriterTools = (label, role, tools) => {
      if (role !== 'fixer' && role !== 'designer') return
      const sampled = Array.isArray(tools) && tools.length > 0
      const askUserQuestionVisible = sampled && tools.includes(ASK_USER_TOOL)
      writerToolSamples.push({ label, role, sampled, askUserQuestionVisible })
      expect(sampled, `${label}: claimed writer ${role} had no sampled model tools`)
      expect(!askUserQuestionVisible, `${label}: claimed writer ${role} still sees host ${ASK_USER_TOOL} in model tools ${JSON.stringify(tools)}`)
    }
    const inspectChildStart = (label, child, childId, expectedSelection, expectedEffective, options = {}) => {
      const { readOnly = false, forbidDelegation = false, promptText, promptRole, allowedTools, hostTools, role, pluginChild = false, hostNative = false } = options
      const events = child.session.snapshotEvents()
      const eventsText = JSON.stringify(events)
      const header = child.session.header
      const selection = projectRoute(events.find(event => event.type === 'model/selection')?.data)
      const childCalls = calls.filter(call => call.sessionId === childId)
      const childCall = childCalls[0]
      const effective = projectRoute(childCall)
      const start = eventOf(childId, 'subagent/start')
      const leaked = eventsText.includes(parentPrivateText) || childCalls.some(call => call.leakedForbidden === true)
      const tools = childCall?.tools ?? []
      const forbiddenTools = tools.filter(name => !ORDINARY_READONLY_TOOLS.includes(name))
      const feedbackVisible = tools.includes(FEEDBACK_TOOL)
      const recursiveDelegationTools = tools.filter(name => DELEGATION_TOOLS.includes(name))
      const toolsOutsideAllowed = allowedTools === undefined ? undefined : tools.filter(name => !allowedTools.includes(name))
      const promptVisible = promptText === undefined ? null : eventsText.includes(promptText)
      const promptCheck = promptRole === undefined ? undefined : ROLE_PROMPT_KEYS[promptRole]
      if (pluginChild) {
        requirePluginChildInput(label, childCall)
        recordClaimedWriterTools(label, role, tools)
        const missingCommonTools = requiredTools.filter(name => !tools.includes(name))
        expect(missingCommonTools.length === 0,
          `${label}: ordinary specialist model tools ${JSON.stringify(tools)} are missing ${JSON.stringify(missingCommonTools)}`)
      }
      if (hostNative) requireHostNativeChildInput(label, childCall)
      let promptIsolation
      expect(header?.parentSession === parentSessionId, `${label}: parentSession ${JSON.stringify(header?.parentSession)} != ${JSON.stringify(parentSessionId)}`)
      expectRoute(selection, expectedSelection, `${label}: model/selection`)
      expectRoute(effective, expectedEffective, `${label}: adapter`)
      expect(childCalls.length === 1, `${label}: adapter calls ${childCalls.length}, expected 1`)
      expect(start?.parentSessionId === parentSessionId && start?.childId === childId
        && start?.provider === 'spawn' && start?.local === true, `${label}: subagent/start evidence mismatch`)
      expectRoute(projectRoute(eventOf(childId, 'request/header')), expectedEffective, `${label}: request/header evidence`)
      expectRoute(projectRoute(eventOf(childId, 'llm/stream')), expectedEffective, `${label}: llm/stream evidence`)
      expect(!leaked, `${label}: child carries the parent private message`)
      if (readOnly) expect(tools.length > 0 && forbiddenTools.length === 0, `${label}: read-only tools ${JSON.stringify(tools)}`)
      if (forbidDelegation) {
        expect(forbiddenTools.length > 0, `${label}: writable role tools ${JSON.stringify(tools)}`)
        expect(recursiveDelegationTools.length === 0, `${label}: recursive delegation tools ${JSON.stringify(recursiveDelegationTools)}`)
      }
      if (readOnly || forbidDelegation || allowedTools !== undefined) {
        expect(feedbackVisible,
          `${label}: ordinary specialist model tools ${JSON.stringify(tools)} are missing the feedback tool ${FEEDBACK_TOOL}`)
      }
      if (allowedTools !== undefined) {
        expect(tools.length > 0 && toolsOutsideAllowed.length === 0,
          `${label}: model-visible tools outside allowed list ${JSON.stringify(toolsOutsideAllowed)} (all=${JSON.stringify(tools)})`)
        if (hostTools !== undefined) {
          const fabricatedTools = tools.filter(name => name !== FEEDBACK_TOOL && !hostTools.has(name))
          const missingAllowed = allowedTools.filter(name => hostTools.has(name) && !tools.includes(name))
          expect(fabricatedTools.length === 0, `${label}: tools are not host-visible ${JSON.stringify(fabricatedTools)}`)
          expect(missingAllowed.length === 0, `${label}: host-available allowed tools are missing ${JSON.stringify(missingAllowed)}`)
        }
      }
      if (promptText !== undefined) expect(promptVisible === true, `${label}: child prompt is missing`)
      if (promptCheck !== undefined) {
        const hits = childCall?.promptHits ?? {}
        const ownInEvents = promptCheck.own.every(key => eventsText.includes(probeMarkers[key]))
        const foreignInEvents = promptCheck.foreign.some(key => eventsText.includes(probeMarkers[key]))
        const ownInRequest = promptCheck.own.every(key => hits[key] === true)
        const foreignInRequest = promptCheck.foreign.some(key => hits[key] === true)
        expect(ownInEvents && ownInRequest, `${label}: own prompt markers missing (events=${ownInEvents}, adapter=${ownInRequest})`)
        expect(!foreignInEvents && !foreignInRequest, `${label}: another role's prompt marker leaked (events=${foreignInEvents}, adapter=${foreignInRequest})`)
        promptIsolation = { ownVisible: ownInEvents && ownInRequest, foreignLeaked: foreignInEvents || foreignInRequest }
      }
      return {
        childId, parentSessionId: header?.parentSession ?? null, selection, effective, adapterCalls: childCalls.length,
        ...(readOnly || forbidDelegation || allowedTools !== undefined ? { tools, feedbackVisible } : {}),
        ...(readOnly ? { forbiddenTools } : {}),
        ...(forbidDelegation ? { recursiveDelegationTools } : {}),
        ...(allowedTools !== undefined ? { toolsOutsideAllowed } : {}),
        ...(promptText !== undefined ? { promptVisible } : {}),
        ...(promptIsolation !== undefined ? { promptIsolation } : {}),
        evidence: {
          start: start ? { parentSessionId: start.parentSessionId, childId: start.childId, provider: start.provider, local: start.local } : null,
          header: projectRoute(eventOf(childId, 'request/header')) ?? null,
          stream: projectRoute(eventOf(childId, 'llm/stream')) ?? null,
        },
        privateMessageLeaked: leaked,
      }
    }
    const spawnAndInspect = async (label, route, expectedSelection, expectedEffective) => {
      const controller = new AbortController()
      const activation = await withTimeout(subagents.startActivation({
        provider: 'spawn', parent, prompt: [{ type: 'text', text: `spawn probe ${label}. Reply with ok.` }],
        maxDepth: 1, agentOptions: route, delivery: 'caller', signal: controller.signal, label: `spawn-probe-${label}`,
      }), CREATE_TIMEOUT_MS, `spawn ${label} start`)
      activations.push(activation)
      const child = agents.get(activation.childId)
      if (child === undefined) throw new Error(`spawn ${label}: child agent not live after start`)
      const result = await withTimeout(activation.result, TURN_TIMEOUT_MS, `spawn ${label} result`)
      const report = inspectChildStart(`spawn ${label}`, child, activation.childId, expectedSelection, expectedEffective, { hostNative: true })
      const end = eventOf(activation.childId, 'subagent/end')
      report.evidence.end = end ? { stopReason: end.stopReason } : null
      expect(result?.stopReason === 'completed', `spawn ${label}: result ${JSON.stringify(result?.stopReason)}, expected completed`)
      expect(end?.stopReason === 'completed', `spawn ${label}: subagent/end ${JSON.stringify(end?.stopReason)}`)
      children.push({ ...report, label, result: result?.stopReason ?? null })
    }

    const parentTools = parent.ctx.tools
    const hostTools = visibleToolNames(parentTools, parent) ?? visibleToolNames(parentTools)
    const requiredTools = [...COMMON_TOOLS, ...MEMBER_SHELL_TOOL_NAMES.filter(name => hostTools?.has(name))]
    if (hostTools !== undefined) {
      expect(!hostTools.has(FEEDBACK_TOOL),
        `parent root unexpectedly exposes the child-only feedback tool ${FEEDBACK_TOOL}`)
    }
    hostRootAskUserQuestion = askUserDefinitionVisible(parentTools, parent)
    hostRegisteredAskUserQuestion = hostRootAskUserQuestion || visibleToolNames(parentTools)?.has(ASK_USER_TOOL) === true
    askUserQuestionFixtureInstalled = false
    if (hostRegisteredAskUserQuestion) {
      expect(hostRootAskUserQuestion,
        `parent root lost the registered host ${ASK_USER_TOOL} tool definition: ${JSON.stringify([...(visibleToolNames(parentTools, parent) ?? [])])}`)
    } else {
      try {
        const { defineTool } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tools')).href)
        const toolsService = (typeof ctx.get === 'function' ? ctx.get('tools') : undefined) ?? ctx.tools
        if (toolsService === undefined || typeof toolsService.register !== 'function') {
          throw new Error('ctx.tools.register is unavailable for the synthetic probe tool')
        }
        const probeAskTool = defineTool({
          name: ASK_USER_TOOL,
          host: 'independent',
          description: 'Probe-only local no-op ask_user_question binding for visibility checks. It asks no human and must never be called.',
          parameters: { probe: { type: 'string', description: 'Unused probe argument.' } },
          output: {
            schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          async execute() {
            askUserQuestionFixtureInvoked = true
            throw new Error('probe-only no-op ask_user_question fixture must never be executed')
          },
        })
        disposeAskUserFixture = toolsService.register(probeAskTool)
        if (typeof disposeAskUserFixture !== 'function') throw new Error('ctx.tools.register returned no disposer')
        askUserQuestionFixtureInstalled = true
      } catch (error) {
        failures.push(`ask_user_question local fixture setup: ${errorMessage(error)}`)
      }
    }
    rootAskUserQuestionVisible = askUserDefinitionVisible(parentTools, parent)
    if (hostRegisteredAskUserQuestion || askUserQuestionFixtureInstalled === true) {
      expect(rootAskUserQuestionVisible,
        `parent root does not show the verified ${ASK_USER_TOOL} tool definition to its model while plugin writer children are quarantined`)
    }
    let orchestratorTool
    try {
      orchestratorTool = parentTools?.get('slim_auto_orchestrator', parent) ?? parentTools?.get('slim_auto_orchestrator')
    } catch (error) {
      failures.push(`orchestrator tool lookup: ${errorMessage(error)}`)
    }
    orchestratorToolAvailable = orchestratorTool !== undefined && typeof parentTools?.execute === 'function'
    expect(orchestratorToolAvailable, 'orchestrator tool is not mounted on the parent tools root')
    const toolResultOf = outcome => outcome?.value?.results?.[0]?.result
    const orchestratorFailure = outcome => {
      if (outcome.error !== undefined) return `tool execute failed: ${errorMessage(outcome.error)}`
      const toolResult = toolResultOf(outcome)
      if (toolResult === undefined) return 'tool returned no result'
      if (toolResult.isError) return `tool error: ${toolResult.error?.message ?? 'unknown'}`
      const receipt = toolResult.value
      if (receipt?.isError === true || receipt?.status === 'failed' || receipt?.status === 'aborted') {
        return [receipt.status ?? 'failed', receipt.code, receipt.message].filter(Boolean).join(': ')
      }
    }
    const waitForOrchestratorChild = (gate, execution, label) => withTimeout(Promise.race([
      gate.entered,
      execution.then(outcome => {
        const failure = orchestratorFailure(outcome)
        // An accepted background receipt can precede the first child request.
        return failure === undefined ? gate.entered : { outcome, failure }
      }),
    ]), TURN_TIMEOUT_MS, `${label} child request`)
    const runOrchestrator = async (label, expectedSelection, expectedEffective, options = {}) => {
      if (!orchestratorToolAvailable) return
      const role = options.role ?? ROLE
      const taskText = options.taskText ?? `spawn probe orchestrator ${label}. Report only.`
      const args = { role, prompt: taskText, description: `spawn-probe-orchestrator-${label}` }
      if (options.scope !== undefined) args.scope = options.scope
      const controller = new AbortController()
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const gate = {
        skipSessionId: parentSessionId,
        sessionId: undefined,
        entered: entered.promise,
        awaitRelease: release.promise,
        markEntered(sessionId) { gate.sessionId = sessionId; entered.resolve() },
        release: release.resolve,
      }
      gates.push(gate)
      gateQueue.push(gate)
      const executePromise = parentTools.execute({
        calls: [{ type: 'tool-call', id: `orchestrator-${randomUUID()}`, name: 'slim_auto_orchestrator', arguments: JSON.stringify(args) }],
        signal: controller.signal,
        agent: parent,
      }).then(value => ({ value }), error => ({ error }))
      pendingToolExecutions.push(executePromise)
      try {
        const early = await waitForOrchestratorChild(gate, executePromise, `orchestrator ${label}`)
        if (early) throw new Error(early.failure)
      } catch (error) {
        failures.push(`orchestrator ${label}: ${errorMessage(error)}`)
        dropGate(gate)
        gate.release()
        return
      }
      const childId = gate.sessionId
      const child = agents.get(childId)
      if (child === undefined) {
        failures.push(`orchestrator ${label}: child agent not live after gate`)
        dropGate(gate)
        gate.release()
        return
      }
      const startReport = inspectChildStart(`orchestrator ${label}`, child, childId, expectedSelection, expectedEffective, {
        pluginChild: true,
        role,
        readOnly: options.readOnly === true,
        forbidDelegation: options.forbidDelegation === true,
        promptText: taskText,
        promptRole: options.promptRole,
        allowedTools: options.allowedTools,
        hostTools: options.hostTools,
      })
      gate.release()
      const outcome = await executePromise
      const toolResult = toolResultOf(outcome)
      const failure = orchestratorFailure(outcome)
      if (failure !== undefined) failures.push(`orchestrator ${label}: ${failure}`)
      let end
      try {
        end = await waitFor(() => eventOf(childId, 'subagent/end'), TURN_TIMEOUT_MS, `orchestrator ${label} end`)
      } catch (error) {
        failures.push(`orchestrator ${label}: ${errorMessage(error)}`)
      }
      expect(end?.stopReason === 'completed', `orchestrator ${label}: subagent/end ${JSON.stringify(end?.stopReason)}`)
      startReport.evidence.end = end ? { stopReason: end.stopReason } : null
      const turnEnd = child.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data?.reason?.kind
      expect(turnEnd === 'completed', `orchestrator ${label}: turn/end ${JSON.stringify(turnEnd)}`)
      try {
        await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, `orchestrator ${label} parent idle`)
      } catch (error) {
        failures.push(`orchestrator ${label}: ${errorMessage(error)}`)
      }
      orchestratorExecutions.push({
        label, ...startReport, args, terminal: end?.stopReason ?? null, turnEndReason: turnEnd ?? null,
        toolResult: toolResult?.isError
          ? { isError: true, error: toolResult.error?.message ?? null }
          : { isError: false, receipt: toolResult?.value ?? null },
      })
    }

    const rawEventsFor = (childId, event) => rawLifecycle
      .filter(item => item.childId === childId && item.event === event)
    const pluginEventsFor = (childId, event) => evidence
      .filter(item => (item.childId === childId || item.sessionId === childId) && item.event === event)
    const guardText = entry => entry?.denied === true
      ? `denied(${JSON.stringify(entry.reason)})`
      : entry?.denied === false
        ? 'allowed'
        : `unknown(${JSON.stringify(entry?.error ?? entry?.shape ?? entry)})`
    const guardMatrixFor = (childAgent, childCall) => {
      const cwd = process.cwd()
      const inside = join(cwd, 'src', 'probe-inside-target.js')
      const outside = join(cwd, 'other', 'probe-outside-target.js')
      const shellNames = [...new Set([
        ...(visibleToolNames(parent.ctx.tools, parent) ?? []),
        ...(Array.isArray(childCall?.tools) ? childCall.tools : []),
      ].filter(name => SHELL_TOOL_NAMES.includes(name)))].sort()
      if (shellNames.length === 0) shellNames.push('pwsh')
      const child = {
        writeInside: checkToolGuard(childAgent, 'write', { file_path: inside }),
        writeOutside: checkToolGuard(childAgent, 'write', { file_path: outside }),
        writeInsideRelative: checkToolGuard(childAgent, 'write', { file_path: join('src', 'probe-inside-target.js') }),
        writeOutsideRelative: checkToolGuard(childAgent, 'write', { file_path: join('other', 'probe-outside-target.js') }),
        readInside: checkToolGuard(childAgent, 'read', { file_path: inside }),
        readOutside: checkToolGuard(childAgent, 'read', { file_path: outside }),
        shell: Object.fromEntries(shellNames.map(name => [name, checkToolGuard(childAgent, name, { command: 'echo probe-read-only' })])),
      }
      const parentResult = {
        writeInside: checkToolGuard(parent, 'write', { file_path: inside }),
        writeOutside: checkToolGuard(parent, 'write', { file_path: outside }),
        writeInsideRelative: checkToolGuard(parent, 'write', { file_path: join('src', 'probe-inside-target.js') }),
        readInside: checkToolGuard(parent, 'read', { file_path: inside }),
        readOutside: checkToolGuard(parent, 'read', { file_path: outside }),
        shell: Object.fromEntries(shellNames.map(name => [name, checkToolGuard(parent, name, { command: 'echo probe-read-only' })])),
      }
      return {
        cwd,
        inside,
        outside,
        shellNames,
        parent: {
          ...parentResult,
          shellAllowed: shellNames.every(name => parentResult.shell[name].denied === false),
        },
        child: {
          ...child,
          shellAllowed: shellNames.every(name => child.shell[name].denied === false),
        },
      }
    }
    const assertGuardMatrix = (label, matrix) => {
      const expectAllowed = (entry, description) => {
        expect(entry?.available === true && entry?.denied === false,
          `${label}: ${description} expected allowed (not blocked by the plugin guard), got ${guardText(entry)}`)
      }
      expectAllowed(matrix.child.writeInside, 'child write inside scope')
      expectAllowed(matrix.child.writeOutside, 'child write outside scope')
      expectAllowed(matrix.child.writeInsideRelative, 'child relative write inside scope')
      expectAllowed(matrix.child.writeOutsideRelative, 'child relative write outside scope')
      expectAllowed(matrix.parent.writeInside, 'parent write inside delegated scope')
      expectAllowed(matrix.parent.writeOutside, 'parent write outside delegated scope')
      expectAllowed(matrix.parent.writeInsideRelative, 'parent relative write inside delegated scope')
      expectAllowed(matrix.child.readInside, 'child read inside scope')
      expectAllowed(matrix.child.readOutside, 'child read outside scope')
      expectAllowed(matrix.parent.readInside, 'parent read inside scope')
      expectAllowed(matrix.parent.readOutside, 'parent read outside scope')
      expect(matrix.parent.shellAllowed === true,
        `${label}: parent shell tools ${matrix.shellNames.map(name => `${name}=${guardText(matrix.parent.shell[name])}`).join(', ')}`)
      expect(matrix.child.shellAllowed === true,
        `${label}: scoped child shell tools ${matrix.shellNames.map(name => `${name}=${guardText(matrix.child.shell[name])}`).join(', ')}`)
    }
    const probeActiveScopeConflict = async (label, conflictArgs) => {
      const callsBefore = calls.length
      const executePromise = parentTools.execute({
        calls: [{
          type: 'tool-call',
          id: `orchestrator-conflict-${randomUUID()}`,
          name: 'slim_auto_orchestrator',
          arguments: JSON.stringify(conflictArgs),
        }],
        signal: new AbortController().signal,
        agent: parent,
      }).then(value => ({ value }), error => ({ error }))
      pendingToolExecutions.push(executePromise)
      let outcome
      try {
        outcome = await withTimeout(executePromise, TURN_TIMEOUT_MS, `${label} active scope conflict probe`)
      } catch (error) {
        return {
          status: null, code: null, message: null, childId: null,
          error: errorMessage(error), toolError: null, adapterCalls: calls.length - callsBefore,
        }
      }
      const toolResult = outcome?.value?.results?.[0]?.result
      const result = toolResult?.isError === true ? undefined : toolResult?.value
      return {
        status: typeof result?.status === 'string' ? result.status : null,
        code: typeof result?.code === 'string' ? result.code : null,
        message: typeof result?.message === 'string' ? result.message : null,
        childId: typeof result?.childId === 'string' ? result.childId : null,
        error: outcome?.error === undefined ? null : errorMessage(outcome.error),
        toolError: toolResult?.isError === true ? (toolResult.error?.message ?? 'unknown tool error') : null,
        adapterCalls: calls.length - callsBefore,
      }
    }
    const runOrchestratorRound = async (label, args, options = {}) => {
      if (!orchestratorToolAvailable) return { label, gateEntered: false, unavailable: true }
      const controller = new AbortController()
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const gate = {
        skipSessionId: parentSessionId,
        finishFailure: options.finishFailure,
        sessionId: undefined,
        streamSignal: undefined,
        entered: entered.promise,
        awaitRelease: release.promise,
        markEntered(sessionId, signal) {
          gate.sessionId = sessionId
          gate.streamSignal = signal
          entered.resolve()
        },
        release: release.resolve,
      }
      gates.push(gate)
      gateQueue.push(gate)
      const lifecycleMark = rawLifecycle.length
      const evidenceMark = evidence.length
      const adapterMark = calls.length
      const executePromise = parentTools.execute({
        calls: [{ type: 'tool-call', id: `orchestrator-${randomUUID()}`, name: 'slim_auto_orchestrator', arguments: JSON.stringify(args) }],
        signal: controller.signal,
        agent: parent,
      }).then(value => ({ value }), error => ({ error }))
      pendingToolExecutions.push(executePromise)
      const resultOf = outcome => {
        const toolResult = toolResultOf(outcome)
        return toolResult?.isError === true ? undefined : toolResult?.value
      }
      const outcomeFor = outcome => {
        const toolResult = toolResultOf(outcome)
        const result = resultOf(outcome)
        return {
          status: result?.status ?? null,
          code: result?.code ?? null,
          childId: result?.childId ?? null,
          taskId: typeof result?.taskId === 'string' ? result.taskId : null,
          attemptId: typeof result?.attemptId === 'string' ? result.attemptId : null,
          messageId: result?.messageId ?? null,
          selection: result?.selection === undefined ? null : (projectRoute(result.selection) ?? null),
          error: outcome?.error === undefined ? null : errorMessage(outcome.error),
          toolError: toolResult?.isError === true ? (toolResult.error?.message ?? 'unknown tool error') : null,
          toolErrorCode: toolResult?.isError === true ? toolResult.error?.info?.code ?? null : null,
        }
      }
      const gateMark = { raw: lifecycleMark, evidence: evidenceMark }
      let early
      try {
        early = await waitForOrchestratorChild(gate, executePromise, label)
      } catch (error) {
        dropGate(gate)
        gate.release()
        failures.push(`${label}: ${errorMessage(error)}`)
        return { label, gateEntered: false, error: errorMessage(error), gateMark }
      }
      if (early) {
        dropGate(gate)
        gate.release()
        return {
          label,
          gateEntered: false,
          childId: options.expectedChildId ?? null,
          runId: null,
          outcome: outcomeFor(early.outcome),
          rawLifecycle: rawLifecycle.slice(lifecycleMark),
          pluginEvidence: evidence.slice(evidenceMark),
          gateMark,
        }
      }
      const childId = gate.sessionId
      const newRaw = rawLifecycle.slice(lifecycleMark)
      const runStart = newRaw.find(item => item.event === 'subagent/start' && item.childId === childId)
      const child = agents.get(childId)
      const childCalls = calls.filter(call => call.sessionId === childId)
      const childCall = childCalls.at(-1)
      expect(childCall?.tools?.includes(FEEDBACK_TOOL) === true,
        `${label}: ordinary specialist child model tools ${JSON.stringify(childCall?.tools ?? null)} are missing ${FEEDBACK_TOOL}`)
      const missingCommonTools = requiredTools.filter(name => !childCall?.tools?.includes(name))
      expect(missingCommonTools.length === 0,
        `${label}: ordinary specialist model tools ${JSON.stringify(childCall?.tools ?? null)} are missing ${JSON.stringify(missingCommonTools)}`)
      requirePluginChildInput(label, childCall)
      recordClaimedWriterTools(label, args.role, childCall?.tools)
      if (options.expectedChildId !== undefined) {
        expect(childId === options.expectedChildId,
          `${label}: continuation changed childId from ${JSON.stringify(options.expectedChildId)} to ${JSON.stringify(childId)}`)
      }
      if (child === undefined) {
        failures.push(`${label}: child agent ${JSON.stringify(childId)} is not live while its mock stream is paused`)
      }
      if (runStart === undefined) {
        failures.push(`${label}: no raw subagent/start was observed for ${JSON.stringify(childId)}`)
      } else {
        expect(runStart.parentSessionId === parentSessionId && runStart.childId === childId
          && runStart.provider === 'spawn' && runStart.local === true,
        `${label}: raw subagent/start identity mismatch ${JSON.stringify(runStart)}`)
        expect(typeof runStart.runId === 'string' && runStart.runId.length > 0,
          `${label}: raw subagent/start carried no runId`)
      }
      if (childCall === undefined) {
        failures.push(`${label}: no mock adapter request was recorded for ${JSON.stringify(childId)}`)
      } else if (options.expectedRoute !== undefined) {
        expectRoute(projectRoute(childCall), options.expectedRoute, `${label}: adapter request`)
      }
      let guardMatrix
      if (options.checkGuards === true && child !== undefined) {
        guardMatrix = guardMatrixFor(child, childCall)
        assertGuardMatrix(label, guardMatrix, options)
      }
      let scopeConflict
      if (options.probeScopeConflict !== undefined) {
        scopeConflict = await probeActiveScopeConflict(label, options.probeScopeConflict)
        expect(scopeConflict.status === 'failed'
          && scopeConflict.code === 'SCOPE_CONFLICT'
          && /requested scope overlaps another active delegation/i.test(scopeConflict.message ?? '')
          && scopeConflict.adapterCalls === 0,
        `${label}: an overlapping write scope was not rejected by the active reservation (${JSON.stringify(scopeConflict)})`)
      }
      let streamAbortedWhilePaused = null
      try {
        if (gate.finishFailure) {
          const receipt = resultOf(await withTimeout(executePromise, TURN_TIMEOUT_MS, `${label} background receipt`))
          expect(receipt?.status === 'accepted' && receipt.background === true && receipt.childId === childId,
            `${label}: expected a background receipt for the paused child`)
        }
        if (options.abortAfterStart === true) {
          if (runStart === undefined || child === undefined || gate.streamSignal?.aborted !== false) {
            throw new Error(`${label}: no live, unaborted host child stream to cancel`)
          }
          controller.abort()
          streamAbortedWhilePaused = await waitFor(
            () => gate.streamSignal?.aborted === true ? true : undefined,
            TURN_TIMEOUT_MS, `${label} host child stream abort`,
          )
        }
      } catch (error) {
        failures.push(`${label}: ${errorMessage(error)}`)
      } finally {
        gate.release()
      }
      let outcome
      try {
        outcome = await withTimeout(executePromise, TURN_TIMEOUT_MS, `${label} tool execute`)
      } catch (error) {
        failures.push(`${label}: ${errorMessage(error)}`)
        return { label, gateEntered: true, childId, runId: runStart?.runId ?? null, gateMark, guard: guardMatrix, scopeConflict }
      }
      let runEnd
      if (runStart?.runId) {
        try {
          runEnd = await waitFor(
            () => rawLifecycle.find(item => item.event === 'subagent/end' && item.childId === childId && item.runId === runStart.runId),
            TURN_TIMEOUT_MS,
            `${label} raw subagent/end`,
          )
        } catch (error) {
          failures.push(`${label}: ${errorMessage(error)}`)
        }
        const expectedStopReason = gate.finishFailure ? 'error' : options.abortAfterStart === true ? 'aborted' : 'completed'
        expect(runEnd?.stopReason === expectedStopReason,
          `${label}: raw subagent/end stopReason ${JSON.stringify(runEnd?.stopReason)}, expected ${expectedStopReason}`)
        if (gate.finishFailure) {
          const reason = child?.session.snapshotEvents().find(event => event.type === 'turn/end')?.data?.reason
          expect(reason?.kind === 'error' && reason.error?.code === gate.finishFailure.code
            && reason.error.status === gate.finishFailure.status && reason.error.providerRetryAfterMs === gate.finishFailure.providerRetryAfterMs,
          `${label}: child turn/end did not preserve the structured provider failure`)
          expect(runEnd?.cold === true, `${label}: failed local child was still live at subagent/end`)
        }
        try {
          const pluginStart = await waitFor(
            () => pluginEventsFor(childId, 'subagent/start').find(item => item.runId === runStart.runId),
            TURN_TIMEOUT_MS,
            `${label} plugin subagent/start evidence`,
          )
          const pluginEnd = await waitFor(
            () => pluginEventsFor(childId, 'subagent/end').find(item => item.runId === runStart.runId),
            TURN_TIMEOUT_MS,
            `${label} plugin subagent/end evidence`,
          )
          expect(pluginStart?.parentSessionId === runStart.parentSessionId
            && pluginEnd?.parentSessionId === runStart.parentSessionId
            && pluginEnd?.stopReason === runEnd?.stopReason,
          `${label}: plugin auto-slim/evidence lifecycle did not mirror raw start/end`)
        } catch (error) {
          failures.push(`${label}: ${errorMessage(error)}`)
        }
      }
      try {
        await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, `${label} parent idle`)
        if (options.abortAfterStart === true) {
          await waitFor(() => evidence.slice(evidenceMark).find(item => item.type === 'attempt.terminal' && item.childId === childId),
            TURN_TIMEOUT_MS, `${label} plugin cancellation terminal`)
        }
      } catch (error) {
        failures.push(`${label}: ${errorMessage(error)}`)
      }
      const cancellationEvidence = options.abortAfterStart === true ? {
        streamAbortedWhilePaused,
        lifecycleForParent: rawLifecycle.slice(lifecycleMark).filter(item => item.parentSessionId === parentSessionId),
        adapterCallsSinceStart: calls.slice(adapterMark).map(call => ({ sessionId: call.sessionId, model: call.model })),
      } : undefined
      return {
        label,
        gateEntered: true,
        childId,
        runId: runStart?.runId ?? null,
        endStopReason: runEnd?.stopReason ?? null,
        ...(cancellationEvidence === undefined ? {} : { cancellationEvidence }),
        guard: guardMatrix,
        scopeConflict,
        outcome: outcomeFor(outcome),
        rawLifecycle: rawLifecycle.slice(lifecycleMark).filter(item => item.childId === childId),
        pluginEvidence: evidence.slice(evidenceMark)
          .filter(item => item.sessionId === childId || item.childId === childId),
        adapterCallsForChild: childCalls.length,
        request: projectRoute(childCall),
        gateMark,
      }
    }

    const progressItemsSummary = (value) => {
      const items = Array.isArray(value?.items) ? value.items : []
      return items.map(item => ({
        role: typeof item?.role === 'string' ? item.role : null,
        stage: typeof item?.stage === 'string' ? item.stage : null,
      }))
    }
    const verifyProgress = async () => {
      const failureMark = failures.length
      const report = {
        pass: false,
        sessionId: null,
        otherSessionId: null,
        checks: {
          getterLoadedFromPackage: false,
          trackerMounted: false,
          snapshotShape: false,
          runningObserved: false,
          completedObserved: false,
          stableId: false,
          otherSessionEmpty: false,
        },
        snapshots: { running: null, completed: null, other: null },
        error: null,
      }
      let gate
      let progressReads = 0
      try {
        const profileContext = (typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined) ?? ctx.profileContext
        const profileDir = profileContext?.dir
        const loadedPackageName = entry?.options?.name
        if (typeof profileDir !== 'string' || profileDir.length === 0) {
          throw new Error('progress: cannot locate the isolated profile directory for the loaded package')
        }
        if (typeof loadedPackageName !== 'string' || loadedPackageName.length === 0) {
          throw new Error('progress: cannot identify the loaded plugin package')
        }
        const loadedEntryFile = realpathSync(join(profileDir, 'node_modules', loadedPackageName, 'lib', 'host-entry.js'))
        const loadedEntry = await import(pathToFileURL(loadedEntryFile).href)
        const getProgressTracker = loadedEntry.getProgressTracker
        if (typeof getProgressTracker !== 'function') {
          throw new Error('progress: loaded package lib/host-entry.js does not export getProgressTracker(ctx)')
        }
        if (entry?.moduleNamespace?.getProgressTracker !== getProgressTracker) {
          throw new Error('progress: entry module getProgressTracker is not the loaded package function')
        }
        report.checks.getterLoadedFromPackage = true
        const tracker = getProgressTracker(entry.fiber?.ctx) ?? getProgressTracker(ctx)
        if (tracker === null || typeof tracker !== 'object' || typeof tracker.snapshot !== 'function') {
          throw new Error('progress: getProgressTracker(ctx) returned no tracker with snapshot(sessionId)')
        }
        report.checks.trackerMounted = true

        const read = async (sessionId) => {
          const snapshot = await tracker.snapshot(sessionId)
          if (snapshot === null || typeof snapshot !== 'object') {
            throw new Error(`progress: snapshot(${JSON.stringify(sessionId)}) is not an object`)
          }
          if (snapshot.sessionId !== sessionId) {
            throw new Error(`progress: snapshot sessionId did not match ${JSON.stringify(sessionId)}`)
          }
          if (!Array.isArray(snapshot.items)) {
            throw new Error(`progress: snapshot(${JSON.stringify(sessionId)}) items is not an array`)
          }
          snapshot.items.forEach((item, index) => {
            if (item === null || typeof item !== 'object') throw new Error(`progress: item ${index} is not an object`)
            if (typeof item.id !== 'string' || item.id.length === 0) throw new Error(`progress: item ${index} has no stable id`)
            if (typeof item.role !== 'string' || item.role.length === 0) throw new Error(`progress: item ${index} has no role`)
            if (!PROGRESS_STAGES.has(item.stage)) throw new Error(`progress: item ${index} has a stage outside the contract`)
          })
          progressReads += 1
          return snapshot
        }
        const waitSnapshot = async (label, sessionId, predicate) => {
          const deadline = Date.now() + PROGRESS_WAIT_MS
          let last
          for (;;) {
            last = await read(sessionId)
            if (predicate(last)) return last
            if (Date.now() >= deadline) break
            await new Promise(resolveTimer => setTimeout(resolveTimer, 20))
          }
          throw new Error(`progress: ${label} snapshot did not settle within ${PROGRESS_WAIT_MS} ms (${JSON.stringify(progressItemsSummary(last))})`)
        }

        const progressParentSessionId = `spawn-probe-progress-parent-${randomUUID()}`
        report.sessionId = progressParentSessionId
        progressParentHandle = await withTimeout(agents.create({
          sessionId: progressParentSessionId,
          agentOptions: { provider: MOCK_PROVIDER, model: MODEL_A },
          meta: { cwd: process.cwd() },
        }), CREATE_TIMEOUT_MS, 'progress parent agent creation')
        const progressParent = progressParentHandle.agent
        const progressTools = progressParent.ctx?.tools
        let progressOrchestrator
        try {
          progressOrchestrator = progressTools?.get('slim_auto_orchestrator', progressParent) ?? progressTools?.get('slim_auto_orchestrator')
        } catch (error) {
          throw new Error(`progress: orchestrator tool lookup: ${errorMessage(error)}`)
        }
        if (progressOrchestrator === undefined || typeof progressTools?.execute !== 'function') {
          throw new Error('progress: orchestrator tool is not mounted on the isolated parent')
        }
        const requestId = `progress-${randomUUID()}`
        const args = {
          role: ROLE,
          prompt: `progress probe ${requestId}. Reply with ok.`,
          description: 'spawn-probe-progress',
        }
        const controller = new AbortController()
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        gate = {
          skipSessionId: progressParentSessionId,
          sessionId: undefined,
          entered: entered.promise,
          awaitRelease: release.promise,
          markEntered(sessionId) { gate.sessionId = sessionId; entered.resolve() },
          release: release.resolve,
        }
        gates.push(gate)
        gateQueue.push(gate)
        const executePromise = progressTools.execute({
          calls: [{ type: 'tool-call', id: requestId, name: 'slim_auto_orchestrator', arguments: JSON.stringify(args) }],
          signal: controller.signal,
          agent: progressParent,
        }).then(value => ({ value }), error => ({ error }))
        pendingToolExecutions.push(executePromise)
        const gateWait = Promise.race([
          gate.entered,
          executePromise.then(outcome => {
            throw new Error(`progress: orchestrator settled before a real child request (${outcome.error === undefined ? 'no gate' : errorMessage(outcome.error)})`)
          }),
        ])
        await withTimeout(gateWait, TURN_TIMEOUT_MS, 'progress child request gate')
        if (typeof gate.sessionId !== 'string' || gate.sessionId.length === 0 || gate.sessionId === progressParentSessionId) {
          throw new Error('progress: gate did not pause a real child request')
        }
        const running = await waitSnapshot('running', progressParentSessionId, (snapshot) => {
          const matches = snapshot.items.filter(item => item.role === ROLE)
          return matches.length === 1 && matches[0].stage === 'running' ? snapshot : false
        })
        const runningItem = running.items.find(item => item.role === ROLE)
        const runningId = runningItem?.id
        report.checks.runningObserved = runningItem?.stage === 'running'
        report.snapshots.running = { count: running.items.length, items: progressItemsSummary(running) }
        expect(report.checks.runningObserved, `progress: in-flight ${ROLE} item stage ${JSON.stringify(runningItem?.stage)}, expected running`)

        release.resolve()
        const outcome = await withTimeout(executePromise, TURN_TIMEOUT_MS, 'progress orchestrator result')
        if (outcome.error !== undefined) throw new Error(`progress: orchestrator execute failed: ${errorMessage(outcome.error)}`)
        const toolResult = outcome.value?.results?.[0]?.result
        if (toolResult === undefined) throw new Error('progress: orchestrator returned no tool result')
        if (toolResult.isError === true) throw new Error(`progress: orchestrator tool error: ${errorMessage(toolResult.error)}`)
        await withTimeout(progressParent.whenIdle(), TURN_TIMEOUT_MS, 'progress parent idle')

        const completed = await waitSnapshot('completed', progressParentSessionId, (snapshot) => {
          const matches = snapshot.items.filter(item => item.role === ROLE)
          return matches.length === 1 && matches[0].stage === 'completed' ? snapshot : false
        })
        const completedItem = completed.items.find(item => item.role === ROLE)
        report.checks.completedObserved = completedItem?.stage === 'completed'
        report.snapshots.completed = { count: completed.items.length, items: progressItemsSummary(completed) }
        expect(report.checks.completedObserved, `progress: settled ${ROLE} item stage ${JSON.stringify(completedItem?.stage)}, expected completed`)
        report.checks.stableId = typeof runningId === 'string' && runningId === completedItem?.id
        expect(report.checks.stableId, 'progress: running and completed snapshots do not share the same stable item id')

        const otherSessionId = `spawn-probe-progress-other-${randomUUID()}`
        report.otherSessionId = otherSessionId
        const other = await read(otherSessionId)
        report.checks.otherSessionEmpty = other.sessionId === otherSessionId && other.items.length === 0
        report.snapshots.other = { count: other.items.length, items: progressItemsSummary(other) }
        expect(report.checks.otherSessionEmpty, `progress: unrelated session snapshot has ${other.items.length} item(s), expected 0`)
      } catch (error) {
        report.error = errorMessage(error)
        failures.push(report.error.startsWith('progress:') ? report.error : `progress: ${report.error}`)
      } finally {
        if (gate !== undefined) {
          gate.release()
          dropGate(gate)
        }
      }
      report.checks.snapshotShape = progressReads > 0
      report.pass = report.error === null && failures.length === failureMark
        && Object.values(report.checks).every(value => value === true)
      return report
    }

    const routeA = await updateRole(MODEL_A, 'default')
    expectRoute(routeA, { provider: MOCK_PROVIDER, model: MODEL_A }, 'role route A')
    await spawnAndInspect('a', routeA, { provider: MOCK_PROVIDER, model: MODEL_A }, { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' })
    await setAssignment(ROLE, { model: { provider: MOCK_PROVIDER, model: MODEL_A, temperature: 0 } })
    const beforeTemperature = calls.length
    await runOrchestrator('a', { provider: MOCK_PROVIDER, model: MODEL_A }, { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' }, { readOnly: true })
    const checkedCalls = calls.slice(beforeTemperature).filter(call => call.sessionId && call.sessionId !== parent.session.id)
    expect(checkedCalls.length > 0 && checkedCalls.every(call => call.temperature === 0), 'fixed role temperature did not reach the adapter')
    progress = await verifyProgress()
    const routeB = await updateRole(MODEL_B, 'max')
    expectRoute(routeB, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, 'role route B')
    await spawnAndInspect('b', routeB, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' })
    await runOrchestrator('b', { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, { readOnly: true })

    for (const [role, effort, prompt] of [
      ['oracle', 'low', probeMarkers.oracleGuide],
      ['designer', 'high', probeMarkers.designerGuide],
      ['librarian', 'low'],
    ]) {
      const assignment = await setAssignment(role, {
        model: 'inherit', effort, fallbacks: [],
        ...(prompt === undefined ? {} : { prompt }),
      })
      expect(assignment?.model === 'inherit' && assignment?.effort === effort
        && (prompt === undefined || assignment?.prompt === prompt),
        `${role}: follow-main assignment was not applied to the live ConfigStore`)
    }
    const oracleExpected = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' }
    const designerExpected = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'high' }
    const librarianExpected = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' }
    const parentRoute = projectRoute(parent.model.current())
    expect(parentRoute?.provider === MOCK_PROVIDER && parentRoute?.model === MODEL_A,
      `parent current route ${JSON.stringify(parentRoute)} cannot drive inherit roles`)
    await runOrchestrator('oracle-inherit-low', oracleExpected, oracleExpected, {
      role: 'oracle', taskText: `${probeMarkers.oracleTask}. Report only.`, readOnly: true, promptRole: 'oracle',
    })
    await runOrchestrator('designer-inherit-high', designerExpected, designerExpected, {
      role: 'designer', taskText: `${probeMarkers.designerTask}. Suggest a color for probe-designer.css. Report only.`,
      scope: ['probe-designer.css'], forbidDelegation: true, promptRole: 'designer',
    })
    await runOrchestrator('librarian', librarianExpected, librarianExpected, {
      role: 'librarian', taskText: 'spawn probe librarian tool policy. Report only.',
      allowedTools: LIBRARIAN_TOOLS, hostTools,
    })

    const allChildIds = [...children.map(child => child.childId), ...orchestratorExecutions.map(execution => execution.childId)]
    expect(agents.get(parentSessionId) === parent && parent.session.id === parentSessionId, 'parent agent or session changed after spawns')
    expect(children.length === 2 && orchestratorExecutions.length === (orchestratorToolAvailable ? 5 : 0)
      && new Set(allChildIds).size === allChildIds.length, 'spawn/orchestrator children did not have the expected distinct child ids')
    expect(orchestratorExecutions.every(execution => execution.parentSessionId === parentSessionId),
      'orchestrator children did not all share the parent session')

    mkdirSync(join(process.cwd(), 'src'), { recursive: true })
    mkdirSync(join(process.cwd(), 'other'), { recursive: true })
    const hostSelectionLow = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: EFFORT_LOW }
    const hostSelectionHigh = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: EFFORT_HIGH }

    const hostEffortChange = {
      childId: null,
      sameChildId: false,
      sameRunId: false,
      twoRequests: false,
      twoLifecyclePairs: false,
      selections: [],
      requests: [],
      runIds: [],
      messageId: null,
      error: null,
    }
    try {
      const hostActivation = await withTimeout(subagents.startActivation({
        provider: 'spawn', parent,
        prompt: [{ type: 'text', text: 'spawn probe host effort round 1. Reply with ok.' }],
        maxDepth: 1,
        agentOptions: { provider: hostSelectionLow.provider, model: hostSelectionLow.model, reasoningEffort: hostSelectionLow.reasoningEffort },
        delivery: 'caller', signal: new AbortController().signal, label: 'spawn-probe-host-effort',
      }), CREATE_TIMEOUT_MS, 'host effort round 1 start')
      activations.push(hostActivation)
      const hostChildId = hostActivation.childId
      hostEffortChange.childId = hostChildId
      const firstResult = await withTimeout(hostActivation.result, TURN_TIMEOUT_MS, 'host effort round 1 result')
      const firstStarts = rawEventsFor(hostChildId, 'subagent/start')
      const firstEnds = rawEventsFor(hostChildId, 'subagent/end')
      const firstCalls = calls.filter(call => call.sessionId === hostChildId)
      expect(firstResult?.stopReason === 'completed',
        `host effort round 1: activation result ${JSON.stringify(firstResult?.stopReason)}`)
      expect(firstStarts.length === 1 && firstEnds.length === 1,
        `host effort round 1: raw lifecycle starts=${firstStarts.length} ends=${firstEnds.length}`)
      expect(firstStarts[0]?.runId === firstEnds[0]?.runId && firstEnds[0]?.stopReason === 'completed',
        `host effort round 1: raw run pair mismatch ${JSON.stringify({ start: firstStarts[0], end: firstEnds[0] })}`)
      expect(firstCalls.length === 1,
        `host effort round 1: adapter calls ${firstCalls.length}, expected 1`)
      expectRoute(projectRoute(firstCalls[0]), hostSelectionLow, 'host effort round 1 request')
      requireHostNativeChildInput('host effort round 1', firstCalls[0])

      const selected = await withTimeout(subagents.selectModel(
        hostChildId,
        { provider: hostSelectionHigh.provider, model: hostSelectionHigh.model, reasoningEffort: hostSelectionHigh.reasoningEffort },
        { kind: 'ancestor', agent: parent },
        new AbortController().signal,
      ), TURN_TIMEOUT_MS, 'host effort selectModel')
      expectRoute(projectRoute(selected), hostSelectionHigh, 'host effort selectModel returned selection')
      expect(rawEventsFor(hostChildId, 'subagent/start').length === firstStarts.length
        && rawEventsFor(hostChildId, 'subagent/end').length === firstEnds.length,
      'host effort selectModel on an idle child emitted an unexpected subagent lifecyle event')

      const secondEntered = Promise.withResolvers()
      const secondRelease = Promise.withResolvers()
      const secondGate = {
        skipSessionId: parentSessionId,
        sessionId: undefined,
        entered: secondEntered.promise,
        awaitRelease: secondRelease.promise,
        markEntered(sessionId) { secondGate.sessionId = sessionId; secondEntered.resolve() },
        release: secondRelease.resolve,
      }
      gates.push(secondGate)
      gateQueue.push(secondGate)
      const messageId = await withTimeout(subagents.sendMessage(
        parent,
        hostChildId,
        [{ type: 'text', text: 'spawn probe host effort round 2. Reply with ok.' }],
        { signal: new AbortController().signal },
      ), TURN_TIMEOUT_MS, 'host effort sendMessage')
      hostEffortChange.messageId = typeof messageId === 'string' ? messageId : null
      await withTimeout(secondGate.entered, TURN_TIMEOUT_MS, 'host effort round 2 child request')
      const liveChild = agents.get(hostChildId)
      const liveSelection = projectRoute(liveChild?.model?.current())
      hostEffortChange.sameChildId = secondGate.sessionId === hostChildId
      expect(hostEffortChange.sameChildId,
        `host effort round 2: child id changed to ${JSON.stringify(secondGate.sessionId)}`)
      expect(liveChild !== undefined && liveChild.session?.id === hostChildId,
        `host effort round 2: same child ${JSON.stringify(hostChildId)} is not live`)
      expectRoute(liveSelection, hostSelectionHigh, 'host effort round 2 live child selection')
      secondGate.release()
      await waitFor(() => {
        const ends = rawEventsFor(hostChildId, 'subagent/end')
        return ends.length >= 2 ? ends : undefined
      },
        TURN_TIMEOUT_MS, 'host effort round 2 raw subagent/end')
      await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'host effort round 2 parent idle')
      await waitFor(() => {
        const ends = pluginEventsFor(hostChildId, 'subagent/end')
        return ends.length >= 2 ? ends : undefined
      },
        TURN_TIMEOUT_MS, 'host effort round 2 plugin subagent/end evidence')

      const starts = rawEventsFor(hostChildId, 'subagent/start')
      const ends = rawEventsFor(hostChildId, 'subagent/end')
      const pluginStarts = pluginEventsFor(hostChildId, 'subagent/start')
      const pluginEnds = pluginEventsFor(hostChildId, 'subagent/end')
      const pluginSelections = pluginEventsFor(hostChildId, 'model/selection')
      const pluginHeaders = pluginEventsFor(hostChildId, 'request/header')
      const pluginStreams = pluginEventsFor(hostChildId, 'llm/stream')
      const hostCalls = calls.filter(call => call.sessionId === hostChildId)
      hostEffortChange.selections = pluginSelections.map(item => projectRoute(item))
      hostEffortChange.requests = hostCalls.map(call => projectRoute(call))
      hostEffortChange.runIds = starts.map(item => item.runId)
      hostEffortChange.twoRequests = hostCalls.length === 2
      hostEffortChange.twoLifecyclePairs = starts.length === 2 && ends.length === 2
        && pluginStarts.length === 2 && pluginEnds.length === 2
      hostEffortChange.sameRunId = starts.length === 2 && starts[0].runId === starts[1].runId
      expect(hostEffortChange.twoRequests,
        `host effort: adapter calls ${hostCalls.length}, expected 2 (${JSON.stringify(hostCalls.map(call => projectRoute(call)))})`)
      expectRoute(projectRoute(hostCalls[0]), hostSelectionLow, 'host effort request 1')
      expectRoute(projectRoute(hostCalls[1]), hostSelectionHigh, 'host effort request 2')
      for (const [index, hostCall] of hostCalls.entries()) {
        requireHostNativeChildInput(`host effort request ${index + 1}`, hostCall)
      }
      expect(starts.length === 2 && ends.length === 2,
        `host effort: raw lifecycle starts=${starts.length} ends=${ends.length}, expected 2 each`)
      expect(pluginStarts.length === 2 && pluginEnds.length === 2,
        `host effort: plugin evidence starts=${pluginStarts.length} ends=${pluginEnds.length}, expected 2 each`)
      expect(starts[0]?.runId === ends[0]?.runId && starts[1]?.runId === ends[1]?.runId,
        `host effort: raw start/end runIds do not pair ${JSON.stringify({ starts, ends })}`)
      expect(!hostEffortChange.sameRunId,
        `host effort: both rounds reused runId ${JSON.stringify(starts[0]?.runId)}`)
      expect(ends.every(end => end.stopReason === 'completed'),
        `host effort: raw end stopReasons ${JSON.stringify(ends.map(end => end.stopReason))}`)
      expect(pluginStarts.every((item, index) => item.runId === starts[index]?.runId)
        && pluginEnds.every((item, index) => item.runId === ends[index]?.runId),
      'host effort: plugin auto-slim/evidence lifecycle runIds do not mirror raw start/end')
      expect(pluginSelections.at(-1)?.reasoningEffort === EFFORT_HIGH,
        `host effort: last recorded model/selection is ${JSON.stringify(hostEffortChange.selections)}`)
      expect(pluginHeaders.length >= 2
        && pluginHeaders[0]?.reasoningEffort === EFFORT_LOW
        && pluginHeaders.at(-1)?.reasoningEffort === EFFORT_HIGH,
      `host effort: request/header evidence ${JSON.stringify(pluginHeaders)}`)
      expect(pluginStreams.length >= 2
        && pluginStreams[0]?.reasoningEffort === EFFORT_LOW
        && pluginStreams.at(-1)?.reasoningEffort === EFFORT_HIGH,
      `host effort: llm/stream evidence ${JSON.stringify(pluginStreams)}`)
    } catch (error) {
      hostEffortChange.error = errorMessage(error)
      failures.push(`continuation host effort precondition: ${errorMessage(error)}`)
    }

    let b05Continuation = null
    try {
      const dynamicAssignment = await setAssignment(SCOPED_ROLE, {
        model: { provider: MOCK_PROVIDER, model: MODEL_A },
        effort: 'dynamic',
      })
      expect(dynamicAssignment?.effort === 'dynamic',
        `B05: fixer assignment effort ${JSON.stringify(dynamicAssignment?.effort)} is not dynamic`)
      const first = await runOrchestratorRound('b05-first-low', {
        role: SCOPED_ROLE,
        prompt: 'Small single-file fix in src/probe-inside-target.js. Reply with ok.',
        description: 'spawn-probe-b05-first',
        scope: ['src'],
      }, {
        expectedRoute: { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: EFFORT_LOW },
      })
      const childId = first.childId
      expect(first.gateEntered === true && typeof childId === 'string',
        `B05 first dispatch did not reach the child request (${JSON.stringify(first.outcome ?? first.error ?? null)})`)
      expect(first.endStopReason === 'completed' && first.outcome?.status === 'completed',
        `B05 first child did not complete naturally (${JSON.stringify({ endStopReason: first.endStopReason, outcome: first.outcome ?? first.error ?? null })})`)
      await waitFor(() => agents.get(childId) === undefined ? true : undefined,
        TURN_TIMEOUT_MS, 'B05 first child handle no longer live')
      const second = await runOrchestratorRound('b05-continue-high', {
        role: SCOPED_ROLE,
        prompt: 'Refactor across multiple files in src to update the probe flow. Reply with ok.',
        description: 'spawn-probe-b05-continue',
        childId,
        intent: 'continue',
        scope: ['src'],
      }, {
        expectedChildId: childId,
        expectedRoute: { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: EFFORT_HIGH },
      })
      const childCalls = calls.filter(call => call.sessionId === childId)
      const continuationAccepted = second.outcome?.status === 'accepted' || second.outcome?.status === 'completed'
      expect(second.gateEntered === true,
        `B05: effort-only continuation from low to high was refused before sendMessage (${JSON.stringify(second.outcome ?? second.error ?? null)})`)
      expect(continuationAccepted,
        `B05: effort-only continuation status ${JSON.stringify(second.outcome?.status ?? null)} (${JSON.stringify(second.outcome ?? null)})`)
      expect(childCalls.length === 2,
        `B05: adapter calls for the same child ${childCalls.length}, expected 2`)
      expectRoute(projectRoute(childCalls[0]), hostSelectionLow, 'B05 first actual request')
      expectRoute(projectRoute(childCalls[1]), hostSelectionHigh, 'B05 continuation actual request')
      expect(second.runId !== undefined && first.runId !== undefined && second.runId !== first.runId,
        `B05: continuation runId did not advance (${JSON.stringify({ first: first.runId, second: second.runId })})`)
      expect(typeof first.outcome?.taskId === 'string' && first.outcome.taskId.length > 0
        && second.outcome?.taskId === first.outcome.taskId, 'B05: continuation must reuse the logical task identity')
      const tracker = entry.moduleNamespace?.getUsageTracker?.(entry.fiber?.ctx)
      const usageReport = async (sessionId, label) => {
        const report = await tracker.report(sessionId)
        const { auxiliaryCalls } = report
        expect(report.schemaVersion === 3 && report.sessionId === sessionId,
          `B05 ${label}: expected v3 usage for the requested session`)
        expect(isDeepStrictEqual(auxiliaryCalls?.byKind, []) && isDeepStrictEqual(auxiliaryCalls?.rootByKind, [])
          && !Object.hasOwn(auxiliaryCalls, 'byModel'), `B05 ${label}: local decisions must have no model overhead or breakdown`)
        return report
      }
      const parentReport = await usageReport(parentSessionId, 'parent tree')
      const childReport = await usageReport(childId, 'child')
      const childDecisionCoverage = checkB05Decisions(parentReport, childReport)
      b05Continuation = {
        childId,
        decisionSummary: parentReport.auto.decisionSummary,
        autoStorage: parentReport.auto.storage,
        childDecisionCoverage,
        firstRunId: first.runId ?? null,
        secondRunId: second.runId ?? null,
        firstOutcome: first.outcome ?? null,
        secondOutcome: second.outcome ?? null,
        secondGateEntered: second.gateEntered,
        requests: childCalls.map(call => projectRoute(call)),
      }
    } catch (error) {
      failures.push(`B05 effort-only continuation: ${errorMessage(error)}`)
      b05Continuation = { error: errorMessage(error) }
    }

    let scopedContinuation = null
    try {
      const manualAssignment = await setAssignment(SCOPED_ROLE, {
        model: { provider: MOCK_PROVIDER, model: MODEL_A },
        effort: EFFORT_LOW,
      })
      expect(manualAssignment?.effort === EFFORT_LOW,
        `B01/B07: fixer assignment effort ${JSON.stringify(manualAssignment?.effort)} is not low`)
      const first = await runOrchestratorRound('scoped-round-1', {
        role: SCOPED_ROLE,
        prompt: 'Small single-file fix in src/probe-inside-target.js. Reply with ok.',
        description: 'spawn-probe-scoped-round-1',
        scope: ['src'],
      }, {
        expectedRoute: hostSelectionLow,
        checkGuards: true,
        probeScopeConflict: {
          role: SCOPED_ROLE,
          prompt: 'Overlapping scope probe while the scoped round is active. Reply with ok.',
          description: 'spawn-probe-scope-conflict-1',
          scope: ['src/probe-conflict-target.js'],
        },
      })
      const childId = first.childId
      expect(first.gateEntered === true && typeof childId === 'string' && childId.length > 0,
        `B01/B07 first scoped round did not reach the child request (${JSON.stringify(first.outcome ?? first.error ?? null)})`)
      let second = null
      if (typeof childId === 'string' && childId.length > 0) {
        second = await runOrchestratorRound('scoped-round-2', {
          role: SCOPED_ROLE,
          prompt: 'Continue the bounded fix in src. Reply with ok.',
          description: 'spawn-probe-scoped-round-2',
          childId,
          scope: ['src'],
        }, {
          expectedChildId: childId,
          expectedRoute: hostSelectionLow,
          checkGuards: true,
          probeScopeConflict: {
            role: SCOPED_ROLE,
            prompt: 'Overlapping scope probe while the scoped continuation is active. Reply with ok.',
            description: 'spawn-probe-scope-conflict-2',
            scope: ['src/probe-conflict-target.js'],
          },
        })
        expect(second.gateEntered === true,
          `B01: same-child continuation did not reach the child request (${JSON.stringify(second.outcome ?? second.error ?? null)})`)
        expect(second.outcome?.status === 'accepted' || second.outcome?.status === 'completed',
          `B01: continuation status ${JSON.stringify(second.outcome?.status ?? null)} (${JSON.stringify(second.outcome ?? null)})`)
        expect(first.outcome?.status === 'completed',
          `B01: first round status ${JSON.stringify(first.outcome?.status ?? null)}`)
        expect(typeof first.runId === 'string' && typeof second.runId === 'string' && first.runId !== second.runId,
          `B01: two rounds did not carry distinct runIds (${JSON.stringify({ first: first.runId, second: second.runId })})`)
        const starts = rawEventsFor(childId, 'subagent/start')
        const ends = rawEventsFor(childId, 'subagent/end')
        const pluginStarts = pluginEventsFor(childId, 'subagent/start')
        const pluginEnds = pluginEventsFor(childId, 'subagent/end')
        expect(starts.length === 2 && ends.length === 2
          && pluginStarts.length === 2 && pluginEnds.length === 2,
        `B01: same child lifecycle starts/ends raw=${starts.length}/${ends.length} plugin=${pluginStarts.length}/${pluginEnds.length}, expected 2/2`)
        expect(starts[0]?.runId === ends[0]?.runId && starts[1]?.runId === ends[1]?.runId
          && starts[0]?.runId !== starts[1]?.runId,
        `B01: same-child run pairs invalid ${JSON.stringify({ starts, ends })}`)
      }
      scopedContinuation = {
        childId,
        firstRunId: first.runId ?? null,
        secondRunId: second?.runId ?? null,
        firstOutcome: first.outcome ?? null,
        secondOutcome: second?.outcome ?? null,
        secondGateEntered: second?.gateEntered ?? false,
        firstGuard: first.guard ?? null,
        secondGuard: second?.guard ?? null,
        firstScopeConflict: first.scopeConflict ?? null,
        secondScopeConflict: second?.scopeConflict ?? null,
        rawLifecycle: rawLifecycle.filter(item => item.childId === childId),
        pluginLifecycle: evidence.filter(item => item.childId === childId || item.sessionId === childId),
      }
    } catch (error) {
      failures.push(`B01/B07 two-round guard probe: ${errorMessage(error)}`)
      scopedContinuation = { error: errorMessage(error) }
    }
    continuation = { hostEffortChange, b05Continuation, scopedContinuation }

    {
      const resumeFailureMark = failures.length
      const statusSummary = view => view === null || typeof view !== 'object' ? null : {
        status: view.status ?? null,
        verified: view.verified === true,
        lock: view.lock ?? null,
        availability: view.availability ?? null,
        ledger: view.ledger ?? null,
        taskId: view.taskId ?? null,
        childId: view.childId ?? null,
        role: view.role ?? null,
        attemptId: view.attemptId ?? null,
      }
      const report = {
        pass: false,
        childId: null,
        taskId: null,
        role: SCOPED_ROLE,
        scope: ['src'],
        initialRunId: null,
        resumedRunId: null,
        initialAttemptId: null,
        resumedAttemptId: null,
        childLiveBeforeResume: null,
        sessionIds: [],
        resumedModelCalls: null,
        status: { before: null, active: null, after: null },
        statusBeforeMatchesAfter: false,
        scopeConflict: null,
        receipt: null,
        error: null,
      }
      let resumeGate
      try {
        const resumeTool = parentTools?.get(RESUME_TOOL, parent) ?? parentTools?.get(RESUME_TOOL)
        const statusTool = parentTools?.get(TASK_STATUS_TOOL, parent) ?? parentTools?.get(TASK_STATUS_TOOL)
        if (resumeTool === undefined || statusTool === undefined
          || typeof resumeTool.execute !== 'function' || typeof statusTool.execute !== 'function') {
          throw new Error('slim_auto_resume or slim_auto_task_status is not mounted on the parent tools root')
        }
        const callRootTool = async (label, name, args) => {
          const pending = parentTools.execute({
            calls: [{ type: 'tool-call', id: `${label}-${randomUUID()}`, name, arguments: JSON.stringify(args) }],
            signal: new AbortController().signal,
            agent: parent,
          }).then(value => ({ value }), error => ({ error }))
          pendingToolExecutions.push(pending)
          const outcome = await withTimeout(pending, TURN_TIMEOUT_MS, `resume probe ${label}`)
          if (outcome?.error !== undefined) throw new Error(`${label} tool execute failed: ${errorMessage(outcome.error)}`)
          const result = outcome?.value?.results?.[0]?.result
          if (result === undefined) throw new Error(`${label} returned no tool result`)
          if (result.isError === true) throw new Error(`${label} tool error: ${errorMessage(result.error)}`)
          return result.value
        }
        const assignment = await setAssignment(SCOPED_ROLE, {
          model: { provider: MOCK_PROVIDER, model: MODEL_A },
          effort: EFFORT_LOW,
          fallbacks: [],
        })
        expect(assignment?.model?.provider === MOCK_PROVIDER && assignment?.model?.model === MODEL_A
          && assignment?.effort === EFFORT_LOW
          && Array.isArray(assignment?.fallbacks) && assignment.fallbacks.length === 0,
          'resume probe: fixer role assignment was not applied')
        const expectedRoute = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: EFFORT_LOW }
        const first = await runOrchestratorRound('resume-initial', {
          role: SCOPED_ROLE,
          prompt: 'Resume probe initial scoped fix in src. Reply with ok.',
          description: 'spawn-probe-resume-initial',
          scope: ['src'],
        }, { expectedRoute })
        const childId = typeof first.childId === 'string' && first.childId.length > 0 ? first.childId : null
        const initialRunId = typeof first.runId === 'string' && first.runId.length > 0 ? first.runId : null
        report.childId = childId
        if (first.gateEntered !== true || childId === null || initialRunId === null || first.outcome?.status !== 'completed') {
          throw new Error(`initial scoped dispatch did not complete on a verified child (${JSON.stringify({ gateEntered: first.gateEntered === true, status: first.outcome?.status ?? null, error: first.error ?? null })})`)
        }
        report.initialRunId = initialRunId
        report.initialAttemptId = typeof first.outcome.attemptId === 'string' ? first.outcome.attemptId : null
        const liveBefore = agents.get(childId)
        report.childLiveBeforeResume = liveBefore !== undefined && liveBefore !== null
        if (liveBefore !== undefined && liveBefore !== null) {
          expect(liveBefore?.session?.id === childId,
            `resume probe: live child before resume has session id ${JSON.stringify(liveBefore?.session?.id ?? null)}`)
        }
        const firstStarts = rawEventsFor(childId, 'subagent/start')
        const firstEnds = rawEventsFor(childId, 'subagent/end')
        expect(firstStarts.length === 1 && firstEnds.length === 1
          && firstStarts[0]?.runId === initialRunId && firstEnds[0]?.runId === initialRunId
          && firstEnds[0]?.stopReason === 'completed',
          `resume probe: initial lifecycle for the child was not one completed run (${JSON.stringify({ starts: firstStarts.length, ends: firstEnds.length, stopReason: firstEnds[0]?.stopReason ?? null })})`)
        const firstCall = calls.find(call => call.sessionId === childId)
        if (firstCall !== undefined) {
          requirePluginChildInput('resume initial', firstCall)
          recordClaimedWriterTools('resume initial', SCOPED_ROLE, firstCall.tools)
        } else {
          expect(false, 'resume probe: initial child model call was not recorded')
        }
        const before = await callRootTool('resume-status-before', TASK_STATUS_TOOL, { id: childId, attemptId: report.initialAttemptId })
        report.status.before = statusSummary(before)
        const taskId = typeof before?.taskId === 'string' && before.taskId.length > 0 ? before.taskId : null
        report.taskId = taskId
        const expectedSettled = taskId === null ? null : {
          status: 'settled',
          verified: true,
          lock: 'free',
          availability: 'available',
          ledger: 'succeeded',
          taskId,
          childId,
          role: SCOPED_ROLE,
          attemptId: report.initialAttemptId,
          nextAction: RESUME_STATUS_NEXT_ACTION,
        }
        expect(first.outcome?.taskId === taskId
          && isAttemptId(report.initialAttemptId)
          && expectedSettled !== null && isDeepStrictEqual(before, expectedSettled),
          `resume probe: status before manual resume was ${JSON.stringify(before ?? null)} (initial=${JSON.stringify({ taskId: first.outcome?.taskId ?? null, attemptId: first.outcome?.attemptId ?? null })})`)
        if (expectedSettled === null || before?.status !== 'settled' || before?.lock !== 'free') {
          throw new Error('status before manual resume is not settled with a free lock')
        }
        const cold = report.coldDependency = { pass: false }
        try {
          const dependency = { taskId: first.outcome.taskId, attemptId: first.outcome.attemptId }
          cold.prerequisite = dependency
          const mounted = entry.moduleNamespace
          const mountedCtx = entry.fiber?.ctx
          const ledger = mounted?.getTaskLedger?.(mountedCtx)
          if (ledger?.mode !== 'persistent') throw new Error(`persistent task ledger required (mode: ${ledger?.mode ?? 'unavailable'})`)
          const inspected = await ledger.inspectTask(dependency.taskId)
          const latest = inspected?.task?.attempts?.at(-1)
          if (inspected?.ok !== true || inspected.found !== true || inspected.task.taskId !== taskId
            || !isAttemptId(dependency.attemptId) || latest?.attemptId !== dependency.attemptId
            || latest.state !== 'succeeded' || latest.childId !== childId || latest.parentId !== parentSessionId
            || latest.role !== SCOPED_ROLE || !isDeepStrictEqual(before, expectedSettled)) {
            throw new Error(`original parent's prerequisite is not a persisted, unlocked success (${JSON.stringify({ latest, before, reason: inspected?.reason })})`)
          }
          await waitFor(() => agents.get(childId) === undefined ? true : undefined, TURN_TIMEOUT_MS, 'cold prerequisite child cold')
          const args = { role: SCOPED_ROLE, prompt: 'Fix other/probe-outside-target.js. Reply with ok.',
            description: 'spawn-probe-cold-dependency', scope: ['other'] }
          const tracker = mounted?.getUsageTracker?.(mountedCtx)
          const usageBefore = await tracker.report(parentSessionId)
          const callMark = calls.length
          const startMark = rawLifecycle.length
          const wrong = { ...dependency, attemptId: `a${Number(dependency.attemptId.slice(1)) + 1}` }
          cold.refused = await callRootTool('cold-dependency-wrong-attempt', 'slim_auto_orchestrator', { ...args, dependsOn: [wrong] })
          const usageAfter = await tracker.report(parentSessionId)
          if (cold.refused?.status !== 'failed' || cold.refused.code !== 'DEPENDENCY_NOT_READY'
            || cold.refused.childId !== undefined || cold.refused.selection !== undefined || calls.length !== callMark
            || rawLifecycle.slice(startMark).some(item => item.event === 'subagent/start' && item.parentSessionId === parentSessionId)
            || !isDeepStrictEqual(usageBefore.totals, usageAfter.totals)
            || !isDeepStrictEqual(usageBefore.auxiliaryCalls, usageAfter.auxiliaryCalls)
            || !isDeepStrictEqual(usageBefore.auto?.decisionSummary, usageAfter.auto?.decisionSummary)) {
            throw new Error(`wrong ${wrong.attemptId} was not refused without starting, selecting a model, or spending usage (${JSON.stringify(cold.refused)})`)
          }
          if (agents.get(childId) !== undefined) throw new Error('prerequisite re-materialized before the valid first dispatch')
          const dependent = await runOrchestratorRound('cold-dependency-valid', { ...args, dependsOn: [dependency] }, { expectedRoute })
          cold.completed = dependent.outcome ?? null
          if (dependent.gateEntered !== true || dependent.endStopReason !== 'completed' || dependent.outcome?.status !== 'completed'
            || typeof dependent.childId !== 'string' || dependent.childId === childId || dependent.outcome.childId !== dependent.childId) {
            throw new Error(`exact cold prerequisite did not complete a new child (${JSON.stringify(cold.completed ?? dependent.error)})`)
          }
          cold.pass = true
        } catch (error) {
          cold.error = errorMessage(error)
          failures.push(`cold dependency probe: ${cold.error}`)
        }
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        resumeGate = {
          skipSessionId: parentSessionId,
          sessionId: undefined,
          streamSignal: undefined,
          entered: entered.promise,
          awaitRelease: release.promise,
          markEntered(sessionId, signal) {
            resumeGate.sessionId = sessionId
            resumeGate.streamSignal = signal
            entered.resolve()
          },
          release: release.resolve,
        }
        gates.push(resumeGate)
        gateQueue.push(resumeGate)
        const resumeLifecycleMark = rawLifecycle.length
        const resumeAdapterMark = calls.length
        const resumeStartedAt = Date.now()
        const resumeExecute = parentTools.execute({
          calls: [{
            type: 'tool-call',
            id: `slim-resume-${randomUUID()}`,
            name: RESUME_TOOL,
            arguments: JSON.stringify({
              childId,
              prompt: 'Resume probe increment continuing the bounded fix in src. Reply with ok.',
            }),
          }],
          signal: new AbortController().signal,
          agent: parent,
        }).then(value => ({ value }), error => ({ error }))
        pendingToolExecutions.push(resumeExecute)
        try {
          await withTimeout(entered.promise, TURN_TIMEOUT_MS, 'resume child request gate')
        } catch (error) {
          const settled = await settleWithin(resumeExecute, 0)
          const result = settled.settled ? settled.value?.value?.results?.[0]?.result?.value : undefined
          throw new Error(`resumed child request did not reach the mock stream (${errorMessage(error)}; tool=${JSON.stringify(result ?? null)})`)
        }
        dropGate(resumeGate)
        expect(resumeGate.sessionId === childId && resumeGate.streamSignal?.aborted === false,
          `resume probe: stream gate paused ${JSON.stringify(resumeGate.sessionId ?? null)}, expected the existing child`)
        const activeDeadline = Date.now() + TURN_TIMEOUT_MS
        let active
        for (;;) {
          active = await callRootTool('resume-status-active', TASK_STATUS_TOOL, { id: childId })
          if (active?.status === 'pending' && active?.lock === 'held' && active?.ledger === 'pending') break
          if (Date.now() >= activeDeadline) break
          await new Promise(resolveTimer => setTimeout(resolveTimer, 20))
        }
        report.status.active = statusSummary(active)
        const expectedActive = {
          status: 'pending',
          verified: false,
          lock: 'held',
          availability: 'blocked',
          ledger: 'pending',
          taskId,
          childId,
          role: SCOPED_ROLE,
          nextAction: ACTIVE_STATUS_NEXT_ACTION,
        }
        // The gate follows llm/stream, but the running ledger write may still be pending.
        const { lastActivityAt, retryCount } = active ?? {}
        if (Number.isSafeInteger(lastActivityAt) && lastActivityAt >= resumeStartedAt && lastActivityAt <= Date.now()) {
          expectedActive.phase = 'model'
          expectedActive.lastActivityAt = lastActivityAt
          if (Number.isSafeInteger(retryCount) && retryCount > 0) expectedActive.retryCount = retryCount
        }
        const scopeConflict = await probeActiveScopeConflict('resume retained scope', {
          role: SCOPED_ROLE,
          prompt: 'Overlapping scope probe while the resumed child is active. Reply with ok.',
          description: 'spawn-probe-resume-scope-conflict',
          scope: ['src/probe-resume-conflict.js'],
        })
        report.scopeConflict = {
          status: scopeConflict.status,
          code: scopeConflict.code,
          adapterCalls: scopeConflict.adapterCalls,
        }
        expect(scopeConflict.status === 'failed' && scopeConflict.code === 'SCOPE_CONFLICT'
          && scopeConflict.adapterCalls === 0
          && /requested scope overlaps another active delegation/i.test(scopeConflict.message ?? ''),
          `resume probe: retained scope did not reject an overlapping active delegation (${JSON.stringify(scopeConflict)})`)
        release.resolve()
        const resumeOutcome = await withTimeout(resumeExecute, TURN_TIMEOUT_MS, 'resume probe tool result')
        const resumeResult = resumeOutcome?.error === undefined ? resumeOutcome?.value?.results?.[0]?.result : undefined
        if (resumeOutcome?.error !== undefined) throw new Error(`slim_auto_resume tool execute failed: ${errorMessage(resumeOutcome.error)}`)
        if (resumeResult === undefined) throw new Error('slim_auto_resume returned no tool result')
        if (resumeResult.isError === true) throw new Error(`slim_auto_resume tool error: ${errorMessage(resumeResult.error)}`)
        const receipt = resumeResult.value
        report.receipt = receipt === null || typeof receipt !== 'object' ? null : {
          status: receipt.status ?? null,
          role: receipt.role ?? null,
          childId: receipt.childId ?? null,
          taskId: receipt.taskId ?? null,
          attemptId: receipt.attemptId ?? null,
          selection: projectRoute(receipt.selection) ?? null,
        }
        report.resumedAttemptId = typeof receipt?.attemptId === 'string' ? receipt.attemptId : null
        expect(receipt?.status === 'accepted' && receipt?.role === SCOPED_ROLE && receipt?.childId === childId
          && receipt?.taskId === taskId
          && isAttemptId(report.initialAttemptId) && isAttemptId(report.resumedAttemptId)
          && Number(report.resumedAttemptId.slice(1)) > Number(report.initialAttemptId.slice(1))
          && sameRoute(projectRoute(receipt?.selection), expectedRoute),
          `resume probe: unexpected resume receipt ${JSON.stringify(report.receipt)}`)
        expect(isDeepStrictEqual(active, expectedActive),
          `resume probe: in-flight status was ${JSON.stringify(active ?? null)}`)
        let secondStart
        let secondEnd
        try {
          secondStart = await waitFor(() => rawLifecycle.slice(resumeLifecycleMark)
            .find(item => item.event === 'subagent/start' && item.childId === childId), TURN_TIMEOUT_MS, 'resume raw subagent/start')
          secondEnd = await waitFor(() => rawLifecycle.slice(resumeLifecycleMark)
            .find(item => item.event === 'subagent/end' && item.childId === childId && item.runId === secondStart.runId), TURN_TIMEOUT_MS, 'resume raw subagent/end')
        } catch (error) {
          throw new Error(`resumed run lifecycle did not settle (${errorMessage(error)})`)
        }
        report.resumedRunId = secondStart.runId ?? null
        await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'resume probe parent idle')
        const pluginStart = await waitFor(() => pluginEventsFor(childId, 'subagent/start')
          .find(item => item.runId === secondStart.runId), TURN_TIMEOUT_MS, 'resume plugin subagent/start')
        const pluginEnd = await waitFor(() => pluginEventsFor(childId, 'subagent/end')
          .find(item => item.runId === secondStart.runId), TURN_TIMEOUT_MS, 'resume plugin subagent/end')
        const settledDeadline = Date.now() + TURN_TIMEOUT_MS
        let after
        for (;;) {
          after = await callRootTool('resume-status-after', TASK_STATUS_TOOL, { id: childId, attemptId: report.resumedAttemptId })
          if (after?.status === 'settled' && after?.lock === 'free' && after?.ledger === 'succeeded') break
          if (Date.now() >= settledDeadline) break
          await new Promise(resolveTimer => setTimeout(resolveTimer, 20))
        }
        report.status.after = statusSummary(after)
        report.statusBeforeMatchesAfter = isDeepStrictEqual({ ...before, attemptId: report.resumedAttemptId }, after)
        expect(isDeepStrictEqual(after, { ...expectedSettled, attemptId: report.resumedAttemptId }),
          `resume probe: status after manual resume was ${JSON.stringify(after ?? null)}`)
        expect(report.statusBeforeMatchesAfter,
          `resume probe: status before and after manual resume differ beyond attemptId (${JSON.stringify({ before, after })})`)
        const resumedStarts = rawLifecycle.slice(resumeLifecycleMark)
          .filter(item => item.parentSessionId === parentSessionId && item.event === 'subagent/start')
        const resumedEnds = rawLifecycle.slice(resumeLifecycleMark)
          .filter(item => item.parentSessionId === parentSessionId && item.event === 'subagent/end' && item.runId === secondStart.runId)
        const resumedCalls = calls.slice(resumeAdapterMark)
        const childResumedCalls = resumedCalls.filter(call => call.sessionId === childId)
        const otherResumedCalls = resumedCalls.filter(call => call.sessionId !== childId && call.sessionId !== parentSessionId)
        const sessionIds = [...new Set([
          ...resumedStarts.map(item => item.childId),
          ...resumedEnds.map(item => item.childId),
          ...childResumedCalls.map(call => call.sessionId),
        ])].sort()
        report.sessionIds = sessionIds
        report.resumedModelCalls = {
          child: childResumedCalls.length,
          parent: resumedCalls.length - childResumedCalls.length - otherResumedCalls.length,
          other: otherResumedCalls.length,
        }
        expect(resumedStarts.length === 1 && resumedStarts[0].childId === childId
          && resumedStarts[0].parentSessionId === parentSessionId
          && resumedStarts[0].provider === 'spawn' && resumedStarts[0].local === true
          && resumedStarts[0].runId === secondStart.runId && secondStart.runId !== initialRunId
          && resumedEnds.length === 1 && resumedEnds[0].childId === childId
          && secondEnd?.childId === childId && secondEnd?.runId === secondStart.runId
          && secondEnd?.stopReason === 'completed',
          `resume probe: resumed lifecycle did not create one new completed epoch on the existing child (${JSON.stringify({ initialRunId, secondStart, secondEnd, starts: resumedStarts.length, ends: resumedEnds.length })})`)
        expect(pluginStart?.parentSessionId === parentSessionId && pluginEnd?.parentSessionId === parentSessionId
          && pluginEnd?.stopReason === 'completed',
          'resume probe: plugin lifecycle evidence did not mirror the resumed run on the existing child')
        expect(childResumedCalls.length === 1 && otherResumedCalls.length === 0
          && sessionIds.length === 1 && sessionIds[0] === childId,
          `resume probe: resumed adapter calls were ${JSON.stringify(resumedCalls.map(call => ({ sessionId: call.sessionId ?? null, ...(projectRoute(call) ?? {}) })))}, expected one child request on the existing session`)
        const resumedCall = childResumedCalls[0]
        if (resumedCall !== undefined) {
          expectRoute(projectRoute(resumedCall), expectedRoute, 'resume actual request')
          expect(resumedCall.tools.includes(FEEDBACK_TOOL),
            `resume probe: resumed child tools ${JSON.stringify(resumedCall.tools)} are missing ${FEEDBACK_TOOL}`)
          requirePluginChildInput('resume', resumedCall)
          recordClaimedWriterTools('resume', SCOPED_ROLE, resumedCall.tools)
        }
        const liveAfter = agents.get(childId)
        if (liveAfter !== undefined && liveAfter !== null) {
          expect(liveAfter?.session?.id === childId,
            `resume probe: live child after resume has session id ${JSON.stringify(liveAfter?.session?.id ?? null)}`)
        }

        const original = await callRootTool('permission-initial', 'slim_auto_orchestrator', {
          role: SCOPED_ROLE, prompt: `${probeMarkers.permissionTask}. Fix src/probe-inside-target.js. Reply with ok.`,
          description: 'spawn-probe-permission-resume', scope: ['src'],
        })
        if (original?.status !== 'completed' || !original.childId || !original.taskId || !isAttemptId(original.attemptId)) {
          throw new Error(`permission resume: initial fixer did not complete (${JSON.stringify(original)})`)
        }
        const settled = await callRootTool('permission-status-before', TASK_STATUS_TOOL, { id: original.childId, attemptId: original.attemptId })
        if (settled?.status !== 'settled' || !settled.verified || settled.availability !== 'available'
          || settled.role !== SCOPED_ROLE || settled.lock !== 'free' || settled.ledger !== 'succeeded'
          || settled.childId !== original.childId || settled.taskId !== original.taskId
          || settled.attemptId !== original.attemptId || settled.nextAction !== RESUME_STATUS_NEXT_ACTION) {
          throw new Error(`permission resume requires a settled unlocked fixer (${JSON.stringify(settled)})`)
        }
        // Reattach the same stored session so the new Agent's tool surface uses the new selection.
        await waitFor(() => agents.get(original.childId) === undefined ? true : undefined, TURN_TIMEOUT_MS, 'permission resume child cold')
        const previous = structuredClone(store.current())
        const next = structuredClone(previous)
        const scheme = activeScheme(next)
        scheme.memberPermissions = { ...scheme.memberPermissions, fixer: [] }
        const lifecycleMark = rawLifecycle.length
        const adapterMark = calls.length
        try {
          await entry.update({ config: next })
          assertNoRemount()
          const allowed = memberToolSelection(SCOPED_ROLE, activeScheme(store.current()))
          if (!allowed || isDeepStrictEqual(allowed, memberToolSelection(SCOPED_ROLE, activeScheme(previous)))) {
            throw new Error('permission resume: fixer tool selection did not change')
          }
          const available = await callRootTool('permission-status', TASK_STATUS_TOOL, { id: original.taskId, attemptId: original.attemptId })
          if (!isDeepStrictEqual(available, settled) || agents.get(original.childId) !== undefined) {
            throw new Error(`permission resume: a tool selection change must not block or wake the child (${JSON.stringify(available)})`)
          }
          const continued = await callRootTool('permission-resume', RESUME_TOOL, {
            childId: original.childId, prompt: `${probeMarkers.permissionIncrement}. Continue the bounded fix. Reply with ok.`,
          })
          if (continued?.status !== 'accepted' || continued.role !== SCOPED_ROLE || !continued.messageId
            || continued.childId !== original.childId || continued.taskId !== original.taskId
            || continued.attemptId !== `a${Number(original.attemptId.slice(1)) + 1}`
            || !sameRoute(projectRoute(continued.selection), expectedRoute)) {
            throw new Error(`permission resume: expected the next attempt on the same fixer and task (${JSON.stringify(continued)})`)
          }
          const terminal = await waitFor(() => evidence.find(item => item.type === 'attempt.terminal'
            && item.taskId === original.taskId && item.childId === original.childId && item.attemptId === continued.attemptId),
          TURN_TIMEOUT_MS, 'permission resume terminal')
          await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'permission resume parent idle')
          const runs = rawLifecycle.slice(lifecycleMark).filter(item => item.parentSessionId === parentSessionId)
          const [start, end] = runs
          expect(terminal.state === 'succeeded' && runs.length === 2 && start.event === 'subagent/start'
            && end.event === 'subagent/end' && end.runId === start.runId && end.stopReason === 'completed'
            && start.runId !== rawEventsFor(original.childId, 'subagent/start')[0]?.runId
            && runs.every(item => item.childId === original.childId && item.local && item.provider === 'spawn'),
          `permission resume: expected exactly one completed run on the original fixer (${JSON.stringify(runs)})`)
          const requests = calls.slice(adapterMark).filter(call => call.sessionId !== parentSessionId)
          const [request] = requests
          expect(requests.length === 1 && request.sessionId === original.childId && request.promptHits.permissionTask
            && request.permissionIncrement && !request.leakedForbidden
            && sameRoute(request, expectedRoute) && requiredTools.every(name => request.tools.includes(name))
            && request.tools.every(name => allowed.has(name)),
          'permission resume: expected the original context and one new increment under the changed tool selection')
          requirePluginChildInput('permission resume', request)
          recordClaimedWriterTools('permission resume', SCOPED_ROLE, request?.tools)
          const final = await callRootTool('permission-status-after', TASK_STATUS_TOOL, { id: original.childId, attemptId: continued.attemptId })
          expect(isDeepStrictEqual(final, { ...settled, attemptId: continued.attemptId }),
            `permission resume: the continued attempt did not settle on the same child (${JSON.stringify(final)})`)
          report.permissionResume = { before: statusSummary(available), after: statusSummary(final) }
        } finally {
          await entry.update({ config: previous })
          assertNoRemount()
        }
      } catch (error) {
        report.error = errorMessage(error)
        failures.push(`resume probe: ${report.error}`)
      } finally {
        if (resumeGate !== undefined) {
          dropGate(resumeGate)
          resumeGate.release()
        }
      }
      report.pass = report.error === null && failures.length === resumeFailureMark
      resumeScenario = report
    }

    const cancelController = new AbortController()
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const gate = {
      skipSessionId: parentSessionId,
      sessionId: undefined,
      entered: entered.promise,
      awaitRelease: release.promise,
      markEntered(sessionId) { gate.sessionId = sessionId; entered.resolve() },
      release: release.resolve,
    }
    gates.push(gate)
    gateQueue.push(gate)
    const cancelActivation = await withTimeout(subagents.startActivation({
      provider: 'spawn', parent, prompt: [{ type: 'text', text: 'spawn probe cancel. Reply with ok.' }],
      maxDepth: 1, agentOptions: routeB, delivery: 'caller', signal: cancelController.signal, label: 'spawn-probe-cancel',
    }), CREATE_TIMEOUT_MS, 'cancel spawn start')
    activations.push(cancelActivation)
    const cancelChild = agents.get(cancelActivation.childId)
    if (cancelChild === undefined) throw new Error('spawn cancel: child agent not live after start')
    await withTimeout(gate.entered, TURN_TIMEOUT_MS, 'cancel mock stream entered')
    expect(gate.sessionId === cancelActivation.childId, `spawn cancel: gate paused ${JSON.stringify(gate.sessionId)}`)
    cancelController.abort()
    const signalOutcome = await settleWithin(cancelActivation.result, SIGNAL_WAIT_MS)
    let disposeUsed = false
    if (!signalOutcome.settled) {
      disposeUsed = true
      cancelActivation.dispose().catch(() => {})
    }
    gate.release()
    const finalOutcome = signalOutcome.settled ? signalOutcome : await settleWithin(cancelActivation.result, TURN_TIMEOUT_MS)
    const finalStopReason = finalOutcome.settled ? finalOutcome.value?.stopReason ?? null : null
    expect(finalOutcome.settled, 'spawn cancel: result did not settle')
    expect(finalStopReason === 'aborted', `spawn cancel: result ${JSON.stringify(finalStopReason)}, expected aborted`)
    const cancelEvents = cancelChild.session.snapshotEvents()
    const cancelEnd = eventOf(cancelActivation.childId, 'subagent/end')
    expect(cancelEnd?.stopReason === 'aborted', `spawn cancel: end ${JSON.stringify(cancelEnd?.stopReason)}`)
    await new Promise(resolve => setTimeout(resolve, LATE_WAIT_MS))
    const lateEvents = cancelChild.session.snapshotEvents()
    const lateEnd = eventOf(cancelActivation.childId, 'subagent/end')
    const latePreserved = lateEvents.length === cancelEvents.length && lateEnd?.stopReason === 'aborted'
      && finalStopReason === 'aborted'
    expect(latePreserved, 'spawn cancel: late mock stream return changed the aborted state')
    cancellation = {
      childId: cancelActivation.childId, parentSessionId: cancelChild.session.header?.parentSession ?? null,
      route: projectRoute(calls.find(call => call.sessionId === cancelActivation.childId)),
      signalSettled: signalOutcome.settled, disposeUsed, finalStopReason,
      endStopReason: cancelEnd?.stopReason ?? null, lateReturnPreserved: latePreserved,
      waitsMs: { signal: SIGNAL_WAIT_MS, late: LATE_WAIT_MS },
    }

    const primary = await setAssignment(ROLE, {
      model: { provider: MOCK_PROVIDER, model: MODEL_B }, effort: 'max',
      fallbacks: [{ provider: MOCK_PROVIDER, model: MODEL_A, effort: 'low' }],
    })
    expect(primary.fallbacks.some(route => route.provider === MOCK_PROVIDER && route.model === MODEL_A),
      'orchestrator cancel: distinct fallback route was not configured')
    orchestratorCancellation = await runOrchestratorRound('orchestrator cancel', {
      role: ROLE,
      prompt: 'Observe the cancellation of this isolated probe.',
      description: 'spawn-probe-orchestrator-cancel',
    }, { abortAfterStart: true, expectedRoute: routeB })
    const cancelDetails = orchestratorCancellation.cancellationEvidence
    const lifecycle = cancelDetails?.lifecycleForParent ?? []
    const adapterCalls = cancelDetails?.adapterCallsSinceStart ?? []
    const outcome = orchestratorCancellation.outcome
    const observed = orchestratorCancellation.pluginEvidence ?? []
    const dispatches = observed.filter(item => item.type === 'child.started')
    const terminals = observed.filter(item => item.type === 'attempt.terminal')
    const terminalCancelled = dispatches.length === 1 && terminals.length === 1
      && terminals[0].state === 'cancelled' && terminals[0].reason === 'aborted-verified'
      && terminals[0].childId === orchestratorCancellation.childId
      && terminals[0].taskId === dispatches[0].taskId && terminals[0].attemptId === dispatches[0].attemptId
    expect((outcome?.status === 'aborted' && outcome.childId === orchestratorCancellation.childId)
      || (outcome?.status === null && outcome.toolErrorCode === 'ABORTED'),
    'orchestrator cancel: mounted tool did not report cancellation')
    expect(terminalCancelled, 'orchestrator cancel: no matching plugin attempt ended cancelled')
    expect(cancelDetails?.streamAbortedWhilePaused === true
      && lifecycle.length === 2 && lifecycle[0].event === 'subagent/start' && lifecycle[1].event === 'subagent/end'
      && lifecycle.every(item => item.childId === orchestratorCancellation.childId && item.runId === orchestratorCancellation.runId
        && item.provider === 'spawn' && item.local === true)
      && lifecycle[1].stopReason === 'aborted'
      && adapterCalls.length === 1 && adapterCalls[0].sessionId === orchestratorCancellation.childId
      && adapterCalls[0].model === MODEL_B, 'orchestrator cancel: unexpected raw lifecycle or additional/fallback adapter request')

    ambiguity = { pass: false, parentSessionId: ambiguityFixture.parentId, checks: {} }
    const ambiguityFailures = failures.length
    const checkAmbiguity = (name, condition, detail) => {
      ambiguity.checks[name] = condition
      expect(condition, `ambiguous delivery: ${detail}`)
    }
    let ambiguityGate
    try {
      checkAmbiguity('fallbackConfigured', primary.fallbacks.some(route => route.provider === MOCK_PROVIDER && route.model === MODEL_A),
        'expected a distinct local fallback to be configured')
      ambiguityParentHandle = await withTimeout(agents.create({
        sessionId: ambiguityFixture.parentId,
        agentOptions: { provider: MOCK_PROVIDER, model: MODEL_A },
        meta: { cwd: process.cwd() },
      }), CREATE_TIMEOUT_MS, 'ambiguity parent creation')
      const ambiguityParent = ambiguityParentHandle.agent
      const inboxNotices = []
      offAmbiguityInbox = ctx.on('agent/inbox/inserted', payload => {
        const source = payload?.message?.source
        if (payload?.agent?.id === ambiguityFixture.parentId && source?.kind === 'subagent-settled') {
          inboxNotices.push(source.senderSessionId)
        }
      })
      const lifecycleMark = rawLifecycle.length
      const adapterMark = calls.length
      const blockedBefore = guard.blockedNonLocal + guard.blockedOther
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      ambiguityGate = {
        skipSessionId: ambiguityFixture.parentId,
        sessionId: undefined,
        awaitRelease: release.promise,
        markEntered(sessionId) { ambiguityGate.sessionId = sessionId; entered.resolve() },
        release: release.resolve,
        finishFailure: ambiguityFixture.failure,
      }
      gates.push(ambiguityGate)
      gateQueue.push(ambiguityGate)
      const args = {
        role: ROLE,
        prompt: 'Observe the ambiguous delivery of this isolated probe.',
        description: 'spawn-probe-ambiguous-delivery',
        waitMode: 'background',
      }
      const executePromise = ambiguityParent.ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `orchestrator-${randomUUID()}`, name: 'slim_auto_orchestrator', arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
        agent: ambiguityParent,
      })
      pendingToolExecutions.push(executePromise)
      const executed = await withTimeout(executePromise, TURN_TIMEOUT_MS, 'ambiguity background receipt')
      const result = executed?.results?.[0]?.result
      const receipt = result?.value
      if (result?.isError !== false || receipt?.status !== 'accepted' || receipt.background !== true) {
        throw new Error('mounted orchestrator did not accept the gated background child')
      }
      await withTimeout(entered.promise, TURN_TIMEOUT_MS, 'ambiguity child stream entry')
      const childId = ambiguityGate.sessionId
      const child = agents.get(childId)
      ambiguity.childId = childId
      if (child === undefined || receipt.childId !== childId || child.session?.header?.parentSession !== ambiguityFixture.parentId) {
        throw new Error('accepted child did not match the live gated stream and isolated parent')
      }
      ambiguityGate.release()
      await waitFor(() => calls.slice(adapterMark).find(call => call.sessionId === ambiguityFixture.parentId),
        TURN_TIMEOUT_MS, 'ambiguity settlement waking the real parent model request')
      await withTimeout(ambiguityParent.whenIdle(), TURN_TIMEOUT_MS, 'ambiguity parent idle')
      await new Promise(resolve => setTimeout(resolve, LATE_WAIT_MS))

      const lifecycle = rawLifecycle.slice(lifecycleMark).filter(item => item.parentSessionId === ambiguityFixture.parentId)
      const [start, end] = lifecycle
      const turnEnds = (await child.session.readEvents()).filter(event => event.type === 'turn/end')
      const reason = turnEnds[0]?.data?.reason
      ambiguity.runId = start?.runId ?? null
      ambiguity.childTurn = { kind: reason?.kind ?? null, code: reason?.error?.code ?? null }
      checkAmbiguity('matchingLifecycle', lifecycle.length === 2 && start.event === 'subagent/start' && end.event === 'subagent/end'
        && lifecycle.every(item => item.childId === childId && item.runId === start.runId && item.provider === 'spawn' && item.local)
        && end.stopReason === 'error', 'expected one matching local error run, no extra or fallback child')
      checkAmbiguity('childErrorObserved', turnEnds.length === 1 && reason?.kind === 'error'
        && reason.error?.code === ambiguityFixture.failure.code && reason.error?.message === ambiguityFixture.failure.message,
        'expected the real child turn/end to preserve the fixture failure code and message')

      const parentEvents = await ambiguityParent.session.readEvents()
      const sessionNotices = parentEvents.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'subagent-settled')
      const newCalls = calls.slice(adapterMark)
      const parentCall = newCalls.find(call => call.sessionId === ambiguityFixture.parentId)
      const modelNotices = parentCall?.ambiguity?.notices ?? []
      const [notice] = modelNotices
      ambiguity.modelNotice = notice ?? null
      ambiguity.noticeCounts = { inbox: inboxNotices.length, session: sessionNotices.length, modelRequest: modelNotices.length }
      checkAmbiguity('oneSettlement', inboxNotices.length === 1 && inboxNotices[0] === childId
        && sessionNotices.length === 1 && sessionNotices[0].data.source.senderSessionId === childId
        && modelNotices.length === 1 && notice.senderSessionId === childId,
        'expected one settlement for this child in parent inbox, Session and real model request')
      checkAmbiguity('actionableCause', notice?.failed === true && notice.childError && notice.ambiguousDelivery
        && notice.noReplay && notice.verifyChildActions && notice.verifyProviderDelivery,
        'real parent model request lacks failed/CHILD_ERROR, the safe cause, or the no-replay and verification guidance')
      checkAmbiguity('noRawError', parentCall?.ambiguity?.leakedRawError === false
        && !JSON.stringify(parentEvents).includes(ambiguityFixture.failure.message),
        'raw adapter error did not stay out of the parent Session or model request')
      ambiguity.requests = newCalls.map(call => ({ sessionId: call.sessionId, ...projectRoute(call) }))
      checkAmbiguity('noExtraCalls', newCalls.length === 2 && newCalls[0].sessionId === childId
        && sameRoute(projectRoute(newCalls[0]), routeB) && newCalls[1] === parentCall
        && parentCall.provider === MOCK_PROVIDER && parentCall.model === MODEL_A
        && guard.blockedNonLocal + guard.blockedOther === blockedBefore,
        'expected only the primary child request and one notice-triggered parent request, with no blocked, retry, or fallback request')
    } catch (error) {
      failures.push(`ambiguous delivery: ${errorMessage(error)}`)
    } finally {
      if (ambiguityGate !== undefined) {
        dropGate(ambiguityGate)
        ambiguityGate.release()
      }
    }
    ambiguity.pass = failures.length === ambiguityFailures

    try {
      const adapterMark = calls.length
      const first = await runOrchestratorRound('HTTP 408 recovery', {
        role: ROLE, prompt: `${probeMarkers.recoveryTask}. Report only.`,
        description: 'spawn-probe-recovery', waitMode: 'background',
      }, {
        expectedRoute: routeB,
        finishFailure: { code: 'HTTP_408', status: 408, providerRetryAfterMs: 50, message: 'Probe request timed out' },
      })
      const { childId } = first
      if (!first.gateEntered) throw new Error('initial child did not reach the adapter')
      await waitFor(() => rawEventsFor(childId, 'subagent/end')[1], TURN_TIMEOUT_MS, 'same-child recovery end')
      await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'recovery parent idle')
      const runs = rawLifecycle.slice(first.gateMark.raw).filter(item => item.parentSessionId === parentSessionId)
      const [, , start, end] = runs
      expect(runs.length === 4 && runs.every(item => item.childId === childId && item.local && item.provider === 'spawn')
        && start.event === 'subagent/start' && start.runId !== first.runId && end.event === 'subagent/end'
        && end.runId === start.runId && end.stopReason === 'completed',
      `HTTP 408 recovery: expected one new completed run on the original child, got ${JSON.stringify(runs)}`)
      const requests = calls.slice(adapterMark).filter(call => call.sessionId !== parentSessionId)
      expect(requests.length === 2 && requests.every(call => call.sessionId === childId && sameRoute(call, routeB))
        && requests[0].promptHits.recoveryTask && requests[1].recoveryIncrement,
      'HTTP 408 recovery: expected one original request and one increment on the same model, without replay or fallback')
    } catch (error) {
      failures.push(`HTTP 408 recovery: ${errorMessage(error)}`)
    }

    {
      const reattachFailureMark = failures.length
      const statusView = view => view === null || typeof view !== 'object' ? null : {
        status: view.status ?? null,
        verified: view.verified === true,
        lock: view.lock ?? null,
        availability: view.availability ?? null,
        ledger: view.ledger ?? null,
        taskId: view.taskId ?? null,
        childId: view.childId ?? null,
        role: view.role ?? null,
        nextAction: typeof view.nextAction === 'string' ? view.nextAction : null,
      }
      const advertisesResume = view => view !== null && typeof view === 'object'
        && (view.availability === 'available'
          || view.nextAction === RESUME_STATUS_NEXT_ACTION
          || (typeof view.nextAction === 'string'
            && (view.nextAction.startsWith('Call slim_auto_resume')
              || view.nextAction.includes('use slim_auto_resume with exactly'))))
      const report = {
        pass: false,
        childId: resumeScenario?.childId ?? null,
        taskId: resumeScenario?.taskId ?? null,
        attemptId: null,
        runId: null,
        parkedMessageId: null,
        interrupt: { requested: false, streamAborted: false },
        hostBefore: null,
        hostAfter: null,
        journalBefore: null,
        journalAfter: null,
        evidenceTerminals: [],
        status: { before: null, byTaskAfter: null, byChildAfter: null },
        reattach: { disabled: null, enabled: null },
        writerAdmission: null,
        calls: null,
        error: null,
      }
      let parkedGate
      let parkedGateReleased = false
      let parkedMessage
      let parkedChild
      let parkedQueued = false
      let interruptRequested = false
      let disabledByProbe = false
      try {
        const childId = report.childId
        const taskId = report.taskId
        if (typeof childId !== 'string' || childId.length === 0
          || typeof taskId !== 'string' || taskId.length === 0) {
          throw new Error('resumed childId/taskId is unavailable for the parked interrupt probe')
        }
        if (typeof subagents.interrupt !== 'function') throw new Error('ctx.subagents.interrupt() is unavailable')
        if (typeof entry.update !== 'function') throw new Error('isolated loader entry.update() is unavailable')
        if (typeof parentTools?.execute !== 'function') throw new Error('parent tools execute is unavailable')
        const lookupRootTool = name => {
          try {
            return parentTools.get(name, parent) ?? parentTools.get(name)
          } catch {
            return undefined
          }
        }
        await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'reattach parent idle before accepted continuation')
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        parkedGate = {
          skipSessionId: parentSessionId,
          sessionId: undefined,
          streamSignal: undefined,
          entered: entered.promise,
          awaitRelease: release.promise,
          markEntered(sessionId, signal) {
            parkedGate.sessionId = sessionId
            parkedGate.streamSignal = signal
            entered.resolve()
          },
          release: release.resolve,
        }
        gates.push(parkedGate)
        gateQueue.push(parkedGate)
        const lifecycleMark = rawLifecycle.length
        const evidenceMark = evidence.length
        const adapterMark = calls.length
        const parentEventMark = parent.session.seq
        const executePromise = parentTools.execute({
          calls: [{
            type: 'tool-call',
            id: `slim-resume-parked-${randomUUID()}`,
            name: RESUME_TOOL,
            arguments: JSON.stringify({
              childId,
              prompt: 'Resume probe third increment continuing the bounded fix in src before parked interruption. Reply with ok.',
            }),
          }],
          signal: new AbortController().signal,
          agent: parent,
        }).then(value => ({ value }), error => ({ error }))
        pendingToolExecutions.push(executePromise)
        try {
          await withTimeout(entered.promise, TURN_TIMEOUT_MS, 'reattach continuation child request')
        } catch (error) {
          const settled = await settleWithin(executePromise, 0)
          const result = settled.settled ? settled.value?.value?.results?.[0]?.result?.value : undefined
          throw new Error(`accepted continuation did not reach the mock stream (${errorMessage(error)}; tool=${JSON.stringify(result ?? null)})`)
        }
        dropGate(parkedGate)
        parkedChild = agents.get(childId)
        expect(parkedGate.sessionId === childId && parkedGate.streamSignal?.aborted === false,
          `reattach probe: stream gate paused ${JSON.stringify(parkedGate.sessionId ?? null)}, expected the owned child`)
        const child = parkedChild
        if (child === undefined || child === null || agents.get(childId) !== child
          || child.session?.id !== childId || child.session?.header?.parentSession !== parentSessionId
          || child.session?.header?.origin !== 'subagent') {
          throw new Error('accepted continuation did not enter the exact same-parent live child')
        }
        const executeOutcome = await withTimeout(executePromise, TURN_TIMEOUT_MS, 'reattach continuation receipt')
        if (executeOutcome.error !== undefined) throw new Error(`slim_auto_resume tool execute failed: ${errorMessage(executeOutcome.error)}`)
        const toolResult = executeOutcome.value?.results?.[0]?.result
        if (toolResult === undefined) throw new Error('slim_auto_resume returned no tool result')
        if (toolResult.isError === true) throw new Error(`slim_auto_resume tool error: ${errorMessage(toolResult.error)}`)
        const receipt = toolResult.value
        report.attemptId = typeof receipt?.attemptId === 'string' ? receipt.attemptId : null
        expect(receipt?.status === 'accepted' && receipt?.role === SCOPED_ROLE && receipt?.childId === childId
          && receipt?.taskId === taskId && report.attemptId !== null
          && report.attemptId !== resumeScenario.resumedAttemptId && report.attemptId !== resumeScenario.initialAttemptId
          && sameRoute(projectRoute(receipt?.selection), { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: EFFORT_LOW }),
          `reattach probe: unexpected accepted continuation receipt ${JSON.stringify({
            status: receipt?.status ?? null, role: receipt?.role ?? null, childId: receipt?.childId ?? null,
            taskId: receipt?.taskId ?? null, attemptId: report.attemptId,
            selection: projectRoute(receipt?.selection) ?? null,
          })}`)
        if (receipt?.status !== 'accepted' || report.attemptId === null) {
          throw new Error('continuation was not accepted before the parked interrupt')
        }
        if (typeof child.send !== 'function') throw new Error('live host child does not support agent.send()')
        parkedMessage = createUserMessage({
          content: [{ type: 'text', text: `SPAWN_PROBE_PARKED_INPUT_${randomUUID()}` }],
          source: { kind: 'user' },
        })
        report.parkedMessageId = typeof parkedMessage.id === 'string' ? parkedMessage.id : null
        child.send(parkedMessage, 'next-turn', false)
        parkedQueued = true
        const nextTurn = () => Array.isArray(child.inbox?.nextTurn) ? child.inbox.nextTurn : []
        expect(report.parkedMessageId !== null && nextTurn().some(item => item?.id === parkedMessage.id)
          && child.status === 'running' && parkedGate.streamSignal?.aborted === false,
          `reattach probe: quiet parked input was not resident on the running child (${JSON.stringify({
            parkedId: report.parkedMessageId, nextTurn: nextTurn().length, status: child.status ?? null,
            streamAborted: parkedGate.streamSignal?.aborted ?? null,
          })})`)
        subagents.interrupt(childId, { kind: 'ancestor', agent: parent })
        interruptRequested = true
        report.interrupt.requested = true
        await waitFor(() => parkedGate.streamSignal?.aborted === true ? true : undefined,
          TURN_TIMEOUT_MS, 'parked interrupt abort of paused child stream')
        report.interrupt.streamAborted = true
        release.resolve()
        parkedGateReleased = true
        await withTimeout(child.whenIdle(), TURN_TIMEOUT_MS, 'parked interrupted child idle')
        await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'parked interrupted parent idle')
        await new Promise(resolveTimer => setTimeout(resolveTimer, LATE_WAIT_MS))
        const startEvents = rawLifecycle.slice(lifecycleMark)
          .filter(item => item.childId === childId && item.event === 'subagent/start')
        const endEvents = rawLifecycle.slice(lifecycleMark)
          .filter(item => item.childId === childId && item.event === 'subagent/end')
        const newCalls = calls.slice(adapterMark)
        const childCalls = newCalls.filter(call => call.sessionId === childId)
        report.runId = typeof startEvents[0]?.runId === 'string' ? startEvents[0].runId : null
        report.hostBefore = {
          childLive: agents.get(childId) === child,
          sameChildSession: child.session?.id === childId,
          sameParent: agents.get(parentSessionId) === parent,
          status: typeof child.status === 'string' ? child.status : null,
          parkedResident: nextTurn().some(item => item?.id === parkedMessage.id),
          parkedCount: nextTurn().length,
          rawStarts: startEvents.length,
          rawEnds: endEvents.length,
          runId: report.runId,
        }
        expect(startEvents.length === 1 && startEvents[0].childId === childId
          && startEvents[0].parentSessionId === parentSessionId
          && startEvents[0].provider === 'spawn' && startEvents[0].local === true
          && typeof startEvents[0].runId === 'string'
          && report.runId !== resumeScenario.resumedRunId,
          `reattach probe: parked continuation did not start one new host epoch (${JSON.stringify(report.hostBefore)})`)
        expect(endEvents.length === 0,
          `reattach probe: host emitted subagent/end while parked input remained resident (${JSON.stringify(endEvents)})`)
        expect(report.hostBefore.childLive && report.hostBefore.sameChildSession && report.hostBefore.sameParent
          && report.hostBefore.status === 'idle' && report.hostBefore.parkedResident,
          `reattach probe: host child did not stay live and idle with parked input resident (${JSON.stringify(report.hostBefore)})`)
        expect(newCalls.length === 1 && childCalls.length === 1
          && sameRoute(projectRoute(childCalls[0]), { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: EFFORT_LOW }),
          `reattach probe: unexpected model requests around parked interrupt (${JSON.stringify({
            calls: newCalls.map(call => ({ sessionId: call.sessionId ?? null, ...(projectRoute(call) ?? {}) })),
          })})`)
        const readJournal = async () => {
          const ledger = entry.moduleNamespace?.getTaskLedger?.(entry.fiber?.ctx)
          if (ledger === undefined || ledger === null || typeof ledger.inspectTask !== 'function') {
            throw new Error('mounted task ledger cannot be inspected')
          }
          const inspected = await ledger.inspectTask(taskId)
          if (inspected?.ok !== true || inspected?.found !== true || inspected?.task?.taskId !== taskId) {
            throw new Error(`task ledger could not inspect task ${JSON.stringify(taskId)} (${JSON.stringify(
              inspected?.ok === true
                ? { found: inspected.found === true, taskId: inspected.task?.taskId ?? null }
                : { ok: inspected?.ok ?? null, reason: inspected?.reason ?? null },
            )})`)
          }
          const attempts = Array.isArray(inspected.task.attempts) ? inspected.task.attempts : []
          return {
            ok: true,
            taskId: inspected.task.taskId,
            attemptCount: attempts.length,
            attempts: attempts.map(attempt => ({
              attemptId: attempt?.attemptId ?? null,
              state: attempt?.state ?? null,
              childId: attempt?.childId ?? null,
              role: attempt?.role ?? null,
              ...(attempt?.verifiedFailure === true ? { verifiedFailure: true } : {}),
            })),
            lastState: attempts.at(-1)?.state ?? null,
            lastAttemptId: attempts.at(-1)?.attemptId ?? null,
            lastChildId: attempts.at(-1)?.childId ?? null,
            sameParent: attempts.at(-1)?.parentId === parentSessionId,
          }
        }
        const callRootStatus = async (label, id) => {
          const pending = parentTools.execute({
            calls: [{ type: 'tool-call', id: `${label}-${randomUUID()}`, name: TASK_STATUS_TOOL, arguments: JSON.stringify({ id }) }],
            signal: new AbortController().signal,
            agent: parent,
          }).then(value => ({ value }), error => ({ error }))
          pendingToolExecutions.push(pending)
          const outcome = await withTimeout(pending, TURN_TIMEOUT_MS, `reattach probe ${label}`)
          if (outcome?.error !== undefined) throw new Error(`${label} tool execute failed: ${errorMessage(outcome.error)}`)
          const result = outcome?.value?.results?.[0]?.result
          if (result === undefined) throw new Error(`${label} returned no tool result`)
          if (result.isError === true) throw new Error(`${label} tool error: ${errorMessage(result.error)}`)
          return result.value
        }
        report.journalBefore = await readJournal()
        expect(report.journalBefore.attemptCount === 3
          && report.journalBefore.lastAttemptId === report.attemptId
          && report.journalBefore.lastChildId === childId
          && report.journalBefore.lastState !== 'cancelled' && report.journalBefore.lastState !== 'succeeded',
          `reattach probe: journal before reattach did not hold the accepted continuation as nonterminal (${JSON.stringify(report.journalBefore)})`)
        const before = await callRootStatus('status-before-disable', childId)
        report.status.before = statusView(before)
        expect(before?.status === 'pending' && before?.verified === false && before?.lock === 'held'
          && before?.availability === 'blocked' && before?.ledger === 'pending'
          && before?.taskId === taskId && before?.childId === childId && before?.role === SCOPED_ROLE
          && before?.nextAction === ACTIVE_STATUS_NEXT_ACTION,
          `reattach probe: status before disable was ${JSON.stringify(report.status.before)}`)
        const oldFiber = entry.fiber
        const oldCtx = oldFiber?.ctx ?? null
        const oldUid = oldFiber?.uid ?? null
        const oldStore = store
        const oldStatusTool = lookupRootTool(TASK_STATUS_TOOL)
        await withTimeout(entry.update({ disabled: true }), TURN_TIMEOUT_MS, 'isolated plugin disable')
        disabledByProbe = true
        await waitFor(() => entry.fiber !== oldFiber || oldFiber?.state !== 2 ? true : undefined,
          TURN_TIMEOUT_MS, 'isolated plugin disabled fiber')
        const disabledTool = lookupRootTool(TASK_STATUS_TOOL)
        report.reattach.disabled = {
          option: entry.options?.disabled === true,
          oldFiberChanged: entry.fiber !== oldFiber,
          oldFiberState: oldFiber?.state ?? null,
          taskStatusRemoved: oldStatusTool !== undefined && disabledTool === undefined,
        }
        expect(report.reattach.disabled.option && oldFiber !== undefined
          && (report.reattach.disabled.oldFiberChanged || report.reattach.disabled.oldFiberState !== 2),
          `reattach probe: isolated plugin did not dispose its old fiber (${JSON.stringify(report.reattach.disabled)})`)
        await withTimeout(entry.update({ disabled: false }), TURN_TIMEOUT_MS, 'isolated plugin reenable')
        disabledByProbe = false
        const newFiber = await waitFor(() => {
          const current = entry.fiber
          return current !== undefined && current !== null && current !== oldFiber && current.state === 2 ? current : undefined
        }, TURN_TIMEOUT_MS, 'isolated plugin reenabled fiber')
        const newCtx = newFiber.ctx
        const newStore = entry.moduleNamespace?.getConfigStore?.(newCtx)
        const newStatusTool = await waitFor(() => {
          const current = lookupRootTool(TASK_STATUS_TOOL)
          return current !== undefined && current !== oldStatusTool ? current : undefined
        }, TURN_TIMEOUT_MS, 'reattached task status tool')
        const newOrchestratorTool = lookupRootTool('slim_auto_orchestrator')
        report.reattach.enabled = {
          option: entry.options?.disabled === false,
          fiberChanged: newFiber !== oldFiber,
          uidChanged: oldUid !== null && newFiber.uid !== oldUid,
          ctxChanged: newCtx !== oldCtx,
          fiberState: newFiber.state,
          storeChanged: newStore !== undefined && newStore !== oldStore,
          taskStatusRemounted: newStatusTool !== undefined && newStatusTool !== oldStatusTool,
          orchestratorMounted: newOrchestratorTool !== undefined,
        }
        expect(report.reattach.enabled.option && report.reattach.enabled.fiberChanged
          && report.reattach.enabled.uidChanged && report.reattach.enabled.ctxChanged
          && report.reattach.enabled.fiberState === 2 && report.reattach.enabled.storeChanged
          && report.reattach.enabled.taskStatusRemounted && report.reattach.enabled.orchestratorMounted,
          `reattach probe: isolated plugin did not remount with a new ctx and tools (${JSON.stringify(report.reattach)})`)
        report.journalAfter = await readJournal()
        const afterTask = await callRootStatus('status-by-task-after-reattach', taskId)
        const afterChild = await callRootStatus('status-by-child-after-reattach', childId)
        report.status.byTaskAfter = statusView(afterTask)
        report.status.byChildAfter = statusView(afterChild)
        const terminalEvidence = evidence.slice(evidenceMark)
          .filter(item => item?.type === 'attempt.terminal' && item.taskId === taskId && item.attemptId === report.attemptId)
        report.evidenceTerminals = terminalEvidence.map(item => ({
          state: item.state ?? null,
          reason: item.reason ?? null,
          childId: item.childId ?? null,
        }))
        expect(report.journalAfter.taskId === taskId
          && report.journalAfter.attemptCount === report.journalBefore.attemptCount
          && report.journalAfter.lastAttemptId === report.attemptId
          && report.journalAfter.lastChildId === childId && report.journalAfter.sameParent
          && report.journalAfter.lastState === 'unreconciled',
          `reattach probe: journal did not preserve the same-parent unreconciled attempt (${JSON.stringify(report.journalAfter)})`)
        for (const [lookup, view] of [['task', afterTask], ['child', afterChild]]) {
          expect(view?.status === 'unreconciled' && view.verified === false && view.lock === 'held'
            && view.availability === 'blocked' && view.ledger === 'unreconciled' && view.role === SCOPED_ROLE
            && view.attemptId === undefined && !advertisesResume(view) && /not confirmed this writer stopped/.test(view.nextAction),
          `reattach probe: old writer was not held and blocked by ${lookup} (${JSON.stringify(statusView(view))})`)
        }
        // Only the task lookup has a same-parent ledger record; the child lookup sees just the fence.
        expect(afterTask?.taskId === taskId && afterTask.childId === childId,
          'reattach probe: task lookup did not identify the original same-parent writer')
        expect(afterChild?.taskId === undefined && afterChild?.childId === undefined,
          'reattach probe: child-only fence disclosed an unproven task or child identity')
        expect(!terminalEvidence.some(item => item.state === 'cancelled' || item.state === 'succeeded'),
          `reattach probe: plugin evidence synthesized a terminal outcome for the accepted continuation (${JSON.stringify(report.evidenceTerminals)})`)
        await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, 'reattach interruption parent idle')
        const parentEvents = await parent.session.readEvents(parentEventMark)
        const isInterruption = message => message.source?.kind === 'auto-slim:interruption'
        const queued = parentEvents.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : []).filter(isInterruption)
        const notices = parentEvents.filter(event => event.type === 'user/message' && isInterruption(event.data))
        const notice = notices[0]?.data
        const lines = notice?.content?.[0]?.text?.split('\n') ?? []
        report.interruption = {
          queued: queued.length,
          delivered: notices.length,
          sameMessage: notices[0]?.surfaceOp === 'append' && !!notice.id && notice.id === queued[0]?.id,
          sameAttempt: notice?.source?.senderSessionId === childId && notice.source.form === 'notice'
            && lines.includes(`Task: ${taskId}`) && lines.includes(`Child: ${childId}`) && lines.includes(`Attempt: ${report.attemptId}`),
        }
        const requests = calls.slice(adapterMark)
        report.calls = {
          total: requests.length,
          child: requests.filter(call => call.sessionId === childId).length,
          parent: requests.filter(call => call.sessionId === parentSessionId).length,
          other: requests.filter(call => call.sessionId !== childId && call.sessionId !== parentSessionId).length,
        }
        expect(report.calls.parent === 1 && report.interruption.queued === 1 && report.interruption.delivered === 1
          && report.interruption.sameMessage && report.interruption.sameAttempt,
          `reattach probe: expected one parent wake and one matching interruption (${JSON.stringify({ calls: report.calls, interruption: report.interruption })})`)
        const liveAfter = agents.get(childId)
        const nextTurnAfter = Array.isArray(liveAfter?.inbox?.nextTurn) ? liveAfter.inbox.nextTurn : []
        report.hostAfter = {
          childLive: liveAfter === child,
          sameChildSession: liveAfter?.session?.id === childId,
          sameParent: agents.get(parentSessionId) === parent && liveAfter?.session?.header?.parentSession === parentSessionId,
          status: typeof liveAfter?.status === 'string' ? liveAfter.status : null,
          parkedResident: nextTurnAfter.some(item => item?.id === parkedMessage.id),
          parkedCount: nextTurnAfter.length,
          rawStarts: rawLifecycle.slice(lifecycleMark).filter(item => item.childId === childId && item.event === 'subagent/start').length,
          rawEnds: rawLifecycle.slice(lifecycleMark).filter(item => item.childId === childId && item.event === 'subagent/end').length,
          adapterCallsSinceStart: report.calls.total,
        }
        expect(report.hostAfter.childLive && report.hostAfter.sameChildSession && report.hostAfter.sameParent
          && report.hostAfter.status === 'idle' && report.hostAfter.parkedResident
          && report.hostAfter.rawStarts === 1 && report.hostAfter.rawEnds === 0,
          `reattach probe: host child or parked input did not survive plugin reattach (${JSON.stringify(report.hostAfter)})`)
        expect(report.calls.child === 1 && report.calls.other === 0,
          `reattach probe: unexpected replay or unrelated model request (${JSON.stringify(report.calls)})`)
        const writerLifecycleMark = rawLifecycle.length
        report.writerAdmission = await probeActiveScopeConflict('reattach new writer', {
          role: SCOPED_ROLE,
          prompt: 'Fix other/probe-outside-target.js. Reply with ok.',
          description: 'spawn-probe-reattach-disjoint-writer',
          scope: ['other'],
        })
        const refused = report.writerAdmission
        expect(refused.status === 'failed' && refused.code === 'REGISTRY_RESERVE_FAILED'
          && /managed writes are blocked by unconfirmed writes from a previous plugin generation/.test(refused.message ?? '')
          && refused.childId === null && refused.adapterCalls === 0
          && !rawLifecycle.slice(writerLifecycleMark).some(item => item.event === 'subagent/start' && item.parentSessionId === parentSessionId),
        `reattach probe: nonoverlapping writer was not conservatively refused (${JSON.stringify(refused)})`)
      } catch (error) {
        report.error = errorMessage(error)
        failures.push(`reattach probe: ${report.error}`)
      } finally {
        if (parkedGate !== undefined) {
          dropGate(parkedGate)
          if (parkedQueued && !interruptRequested && parkedChild !== undefined && parkedChild !== null && parkedMessage !== undefined) {
            try {
              if (agents.get(report.childId) === parkedChild && typeof parkedChild.inbox?.remove === 'function') {
                parkedChild.inbox.remove(parkedMessage.id)
              }
            } catch {
            }
          }
          if (!parkedGateReleased) parkedGate.release()
        }
        if (disabledByProbe) {
          try {
            await withTimeout(entry.update({ disabled: false }), TURN_TIMEOUT_MS, 'reattach restore')
          } catch (error) {
            failures.push(`reattach probe: plugin reenable after failure failed: ${errorMessage(error)}`)
          }
        }
      }
      report.pass = report.error === null && failures.length === reattachFailureMark
      reattachSafety = report
    }

    let guardCheckBlocked = false
    try {
      for await (const chunk of llm.stream({ provider: GUARD_PROVIDER, model: GUARD_MODEL, messages: [] })) {
        if (chunk.type === 'finish') guardCheckBlocked = chunk.reason?.failure?.code === 'PROBE_BLOCKED'
      }
    } catch {}
    guard.guardCheckBlocked = guardCheckBlocked
    expect(guardCheckBlocked, 'non-local llm/stream guard check failed')
    expect(writerToolSamples.some(sample => sample.role === 'designer' && sample.sampled === true),
      'designer claimed-writer ask_user_question model-tool sampling did not run')
    expect(writerToolSamples.some(sample => sample.role === 'fixer' && sample.sampled === true),
      'fixer claimed-writer ask_user_question model-tool sampling did not run')
    expect(pluginIdentitySamples.length > 0, 'no ordinary plugin child model input was sampled for communication guidance')
    expect(hostNativeIdentitySamples.length > 0, 'no host-native child model input was sampled for unchanged guidance')
    expect(askUserQuestionFixtureInvoked === false, 'the probe-only no-op ask_user_question fixture was invoked')
    expect(askUserQuestionFixtureInstalled !== null, 'ask_user_question fixture decision did not run')
    expect(rootAskUserQuestionVisible === true,
      `parent root does not expose a verified ${ASK_USER_TOOL} tool definition to its model`)
  } catch (error) {
    failures.push(`probe-spawn: ${errorMessage(error)}`)
  } finally {
    for (const gate of gates) gate.release()
    for (const activation of activations) {
      try { await withTimeout(activation.dispose(), DISPOSE_TIMEOUT_MS, 'activation cleanup') } catch (error) { failures.push(`probe-spawn cleanup: ${errorMessage(error)}`) }
    }
    for (const pending of pendingToolExecutions) {
      try { await withTimeout(pending, DISPOSE_TIMEOUT_MS, 'orchestrator cleanup') } catch (error) { failures.push(`probe-spawn orchestrator cleanup: ${errorMessage(error)}`) }
    }
    if (configChanged && entry !== undefined) {
      try { await entry.update({ config: structuredClone(initialConfig) }) } catch (error) { failures.push(`probe-spawn config restore: ${errorMessage(error)}`) }
    }
    if (parentHandle !== undefined) {
      try { await withTimeout(parentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'parent dispose') } catch (error) { failures.push(`probe-spawn parent dispose: ${errorMessage(error)}`) }
    }
    if (progressParentHandle !== undefined) {
      try { await withTimeout(progressParentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'progress parent dispose') } catch (error) { failures.push(`probe-spawn progress parent dispose: ${errorMessage(error)}`) }
    }
    if (ambiguityParentHandle !== undefined) {
      try { await withTimeout(ambiguityParentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'ambiguity parent dispose') } catch (error) { failures.push(`probe-spawn ambiguity parent dispose: ${errorMessage(error)}`) }
    }
    for (const [name, dispose] of [
      ['ambiguity-inbox', offAmbiguityInbox],
      ['evidence', offEvidence],
      ['raw-start', offRawStart],
      ['raw-end', offRawEnd],
      ['guard', offGuard],
      ['ask-user-fixture', disposeAskUserFixture],
      ['adapter', disposeAdapter],
    ]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push(`probe-spawn ${name} cleanup: ${errorMessage(error)}`) }
    }
  }

  return {
    pass: failures.length === 0,
    probe: 'spawn',
    parent: { sessionId: parentSessionId ?? null, privateMessageRecorded: parentPrivateRecorded },
    role: ROLE,
    children,
    orchestrator: { toolAvailable: orchestratorToolAvailable, executions: orchestratorExecutions },
    cancellation,
    orchestratorCancellation,
    ambiguity: ambiguity ?? null,
    continuation,
    resume: resumeScenario,
    reattachSafety,
    progress,
    communication: {
      rootAskUserQuestion: {
        hostRegistered: hostRegisteredAskUserQuestion,
        hostVisible: hostRootAskUserQuestion,
        localFixtureInstalled: askUserQuestionFixtureInstalled,
        fixtureInvoked: askUserQuestionFixtureInvoked,
        visible: rootAskUserQuestionVisible,
      },
      writerTools: writerToolSamples,
      pluginChildren: pluginIdentitySamples,
      hostNativeChildren: hostNativeIdentitySamples,
    },
    guard: { blockedNonLocal: guard.blockedNonLocal - (guard.guardCheckBlocked ? 1 : 0), blockedOther: guard.blockedOther, guardCheckBlocked: guard.guardCheckBlocked },
    notes: [
      'Explicit explorer routes and model="inherit" oracle/designer/librarian roles are resolved from the live ConfigStore by the mounted orchestrator for children of one parent session; explorer/oracle stay on trusted read tools plus the model-visible slim_auto_feedback feedback tool, designer keeps non-read tools plus feedback without recursive delegation, and librarian gets those same read and feedback tools plus host-present web_search/web_fetch/exa_search/exa_fetch/platform_search (no write, command or delegation tools). The root does not expose slim_auto_feedback.',
      'Spawn uses the real host provider with an in-memory mock adapter and a global llm/stream guard; cancellation waits are probe bounds, not host hard timeouts.',
      'The orchestrator assertion executes the mounted `slim_auto_orchestrator` tool through parent.ctx.tools.execute; an absent tool fails the probe and is never replaced by a manual spawn.',
      'The progress snapshot is read through getProgressTracker(ctx).snapshot(sessionId) imported from the loaded package entry in an isolated fresh parent session; one real explorer child is observed in-flight (running) and after end (completed) with the same stable item id, which is never printed, and an unrelated session stays empty.',
      'Communication guidance is asserted from boolean presence flags over the actual adapter options.messages, isolating the runtime subagent:identity section: claimed plugin children at least the real designer and fixer retain their host identity, omit the native finish send_message instruction, and show slim_auto_feedback plus final-response guidance; directly spawned host-native children keep the original host identity and finish send_message line. modelInputFacts does not print prompt text.',
      'A userQuestions service is never treated as proof of a usable ask_user_question tool. When the host exposes no registered/visible ask tool, the probe installs a probe-only local no-op ask_user_question binding globally (executing it throws) and disposes it; the parent root must see the actual tool definition and claimed fixer/designer model tool lists sampled from real adapter requests omit it. No new model call is added and the fixture is never invoked.',
      'The reattach safety scenario uses only the isolated temporary profile: an accepted fixer continuation is paused in the mock provider gate, quiet input is parked on the exact live child, the host ancestor interrupt leaves the agent idle with parked input resident and no subagent/end, then the isolated loader entry is disabled and re-enabled. The remounted plugin context is checked for a fresh fiber/tool surface, and the exact task must remain nonterminal in the journal and status without advertising slim_auto_resume while the host child and parked input survive.',
    ],
    failures,
  }
}
