/**
 * Real rc.4 collaboration probe. Runs in the isolated smoke child.
 *
 * One real root Agent and one real scoped read-only explorer child are driven
 * through the mounted orchestrator and an in-memory LlmAdapter (no network or
 * external model). The initial ordinary spawn is legacy omitted-intent with
 * explicit waitMode='background' and may return accepted only after the host
 * has verified the child start. The child calls report_to_parent(kind='blocker')
 * while its first turn is still running. When the parent model sees the host
 * agent-message with the child's sender id, it issues a running-child
 * orchestrator steer with explicit `intent: 'append'`. The child is held on an
 * in-memory gate until the parent has acted and the parent receives the queued
 * steer receipt. The real installed progress tracker then records that receipt
 * as queued and verified delivered for the same child and task item while the
 * task is still running; a settled snapshot keeps the completed task and
 * delivered message independent. Receipt evidence is metadata-only and adds
 * neither a parent inbox message nor a parent model wake. The child observes
 * the queued plan update, performs one real read-only read, and finishes; one
 * terminal subagent-settled notice wakes the parent for its final answer.
 *
 * Existing auto-slim/evidence dispatch.requested plus dispatch.phase preflight,
 * start-confirmed and returned records are checked in order for the same
 * task/attempt/child. Metadata is also correlated to the actual parent
 * session and native ToolExecution callId/rootCallId captured from real
 * tools/result events, while an allowlist rejects any other payload fields.
 * Their timestamps describe two observed intervals (startup and return) for
 * this controlled fixture, not performance claims. All scenario transitions
 * use promise gates, host events and watchdog timeouts, never timed sleeps.
 *
 * The real adapter request messages are also sampled for the runtime
 * `subagent:identity` context: the plugin root (all five parent calls) is not
 * advised to send_message to its plugin-owned child, reserves send_message for
 * host-native/unowned agents and retains orchestrator delegation guidance
 * without the shadow alone claiming a route; the
 * ordinary explorer child keeps its identity without the native finish
 * send_message instruction, with final-response and report_to_parent guidance.
 * The root model tools retain a verified ask_user_question definition (the
 * host's registered tool or a probe-only local no-op named fixture) and the
 * read-only plugin child still does not see it.
 */
import { randomUUID } from 'node:crypto'
import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'collaboration-probe'
const MODEL = 'collaboration-probe-model'
const ROLE = 'explorer'
const REPORT_TOOL = 'report_to_parent'
const ASK_USER_TOOL = 'ask_user_question'
const FORBIDDEN_CHILD_TOOLS = ['write', 'edit', 'bash', 'shell', 'orchestrator', 'slim_auto_delegate', 'slim_council', 'run_code']
// Stable host rc.4 source fragments (dsh-tool-subagent-control) used to tell
// the original host identity guidance from the plugin-scoped replacement.
const HOST_CHILD_IDENTITY = 'You are a subagent delegated by agent '
const HOST_ROOT_IDENTITY = 'You are the root agent. Your name is '
const HOST_CHILD_FINISH_GUIDANCE = 'When you finish, use send_message to send a self-contained result to the agent that delegated you.'
const PLUGIN_FINAL_RESPONSE_GUIDANCE = 'Your ordinary result is your final answer in this turn'
const CREATE_TIMEOUT_MS = 15_000
const FLOW_TIMEOUT_MS = 40_000
const DISPOSE_TIMEOUT_MS = 5_000

function errorMessage(error) {
  return error !== null && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : String(error)
}

async function withTimeout(promise, milliseconds, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds} ms`)), milliseconds)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => block !== null && typeof block === 'object' && typeof block.text === 'string' ? block.text : '').join('\n')
}

function eventText(event) {
  if (event === null || typeof event !== 'object') return ''
  if (typeof event.data === 'string') return event.data
  const data = event.data ?? {}
  if (data.message !== undefined) {
    const fromMessage = contentText(data.message?.content)
    if (fromMessage !== '') return fromMessage
  }
  if (data.content !== undefined) return contentText(data.content)
  return ''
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
      reportToParent: identity.includes(REPORT_TOOL),
      finalResponse: /final (?:answer|response)/i.test(identity),
      sendMessage: identity.includes('send_message'),
      orchestrator: identity.includes('orchestrator'),
      nativeOrUnowned: /native|unowned/i.test(identity),
      hostMessageGuidance: identity.includes('To message other agents, use send_message('),
      hostNativeOrUnownedOnly: identity.includes('host-native or unowned agents'),
      subjectToGuards: identity.includes('subject to the host tools, permissions, and guards'),
      pluginOwnedBlocked: identity.includes('plugin-owned')
        && identity.includes('ownership guard blocks send_message'),
      noDirectGuess: identity.includes('do not use it for them or guess another direct route'),
      routeNative: identity.includes('the native orchestrator tool'),
      routePtc: identity.includes('tools.orchestrator'),
      routeUnavailable: identity.includes('No delegation entry is verified for this step'),
      listAgents: identity.includes('list_agents({})'),
      ordinaryFinalResponse: identity.includes('do not also send it with send_message'),
      ordinaryReportGuidance: identity.includes('use report_to_parent only when appropriate'),
    },
    reportGuidance: messageText.includes(REPORT_TOOL),
    finalResponseGuidance: messageText.includes(PLUGIN_FINAL_RESPONSE_GUIDANCE),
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

function eventsOf(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.()
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

function matchingResult(events, callId) {
  return events.find(event => event.type === 'tool/result'
    && (event.data?.message?.toolCallId === callId || event.data?.callId === callId))
}

function parseReportReceipt(text) {
  if (typeof text !== 'string') return null
  const lines = text.split(/\r?\n/)
  const field = name => {
    const line = lines.find(candidate => candidate.startsWith(`${name}: `))
    return line === undefined ? null : line.slice(name.length + 2).trim()
  }
  const headline = lines[0] ?? ''
  const kind = headline.match(/^Parent report accepted \(([^)]+)\)\.$/)?.[1] ?? null
  return {
    accepted: headline.startsWith('Parent report accepted'),
    kind,
    messageId: field('Message'),
    delivery: field('Inbox method'),
    notCompletion: /not a completion result/i.test(text),
  }
}
function parseOrchestratorReceipt(text) {
  if (typeof text !== 'string') return null
  const lines = text.split(/\r?\n/)
  const field = name => {
    const line = lines.find(candidate => candidate.startsWith(`${name}: `))
    return line === undefined ? null : line.slice(name.length + 2).trim()
  }
  let extras = null
  // renderResult uses JSON.stringify(value, null, 2); parse the final pretty block
  // (or a compact tail) rather than assuming one line.
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim().startsWith('{')) continue
    try {
      const value = JSON.parse(lines.slice(index).join('\n').trim())
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) { extras = value; break }
    } catch {
      // Not every diagnostic line is JSON.
    }
  }
  const deliveryStateLine = field('Delivery state')
  const deliveryState = typeof extras?.deliveryState === 'string'
    ? extras.deliveryState
    : deliveryStateLine === null ? null : deliveryStateLine.split(/\s+/)[0]
  const messageId = typeof extras?.messageId === 'string' && extras.messageId !== ''
    ? extras.messageId
    : field('messageId')
  const attemptId = typeof extras?.attemptId === 'string' && extras.attemptId !== ''
    ? extras.attemptId
    : null
  return {
    headline: lines[0] ?? '',
    accepted: /accepted/i.test(lines[0] ?? ''),
    role: field('Role'),
    childId: field('Child'),
    taskId: field('Task'),
    attemptId,
    delivery: extras?.delivery ?? null,
    deliveryState,
    background: extras?.background === true,
    messageId: messageId === '' ? null : messageId,
    extraKeys: extras === null ? [] : Object.keys(extras),
  }
}

export async function probeCollaboration(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('probeCollaboration: ctx must be a Cordis context exposing on()')
  }
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') {
    throw new TypeError('probeCollaboration: hostRequire must be a Node require() bound to the host')
  }

  const failures = []
  const expect = (condition, message) => { if (!condition) failures.push(message) }
  let hostRootAskUserQuestion = null
  let hostRegisteredAskUserQuestion = null
  let askUserQuestionFixtureInstalled = null
  let askUserQuestionFixtureInvoked = false
  let rootAskUserQuestionVisible = null
  let disposeAskUserFixture = null
  const id = randomUUID()
  const markers = {
    parentTask: `COLLAB_PARENT_TASK_${id}`,
    initial: `COLLAB_INITIAL_${id}`,
    blocker: `COLLAB_BLOCKER_${id}`,
    plan: `COLLAB_PLAN_UPDATE_${id}`,
    read: `COLLAB_READ_${id}`,
    childFinal: `COLLAB_CHILD_FINAL_${id}`,
    parentFinal: `COLLAB_PARENT_FINAL_${id}`,
    parentInterim: `COLLAB_PARENT_WAITING_${id}`,
  }
  const targetFile = join(process.cwd(), 'collaboration-probe-target.txt')
  const initialPrompt = `Read collaboration-probe-target.txt once. Before finishing, use report_to_parent with kind blocker and the blocker marker. Wait for the parent's plan update before completing. ${markers.initial}`
  const planPrompt = `Plan update: after reporting the blocker, perform one read of collaboration-probe-target.txt and then reply with the completion marker. ${markers.plan}`

  const planGate = Promise.withResolvers()
  const abortGate = Promise.withResolvers()
  const finalSignal = Promise.withResolvers()
  const failureSignal = Promise.withResolvers()
  const state = {
    parentSessionId: undefined,
    childId: undefined,
    childAgent: undefined,
    childHeader: null,
    childTools: [],
    parentCalls: 0,
    childCalls: 0,
    modelCalls: [],
    parentInitialIssued: false,
    parentInitialCallId: null,
    parentSteerIssued: false,
    parentSteerCallId: null,
    parentSteerArgs: null,
    parentModelSawReport: false,
    parentPostSteerSeen: false,
    parentCompletionRequestSeen: false,
    parentFinalIssued: false,
    childInitialSeen: false,
    childReportCallId: null,
    childPostReportRequestSeen: false,
    childStatusWhileHeld: null,
    childReadCallIssued: false,
    childReadCallId: null,
    childObservedPlanUpdate: false,
    childSawReadMarker: false,
    childFinalIssued: false,
    planGateReleased: false,
    aborted: false,
    progress: { empty: null, queued: null, delivered: null, terminal: null, reads: 0 },
    partial: {},
  }
  function failFlow(message) {
    if (!failureSignal.settled) {
      failureSignal.settled = true
      failureSignal.reject(new Error(message))
    }
  }

  const hostVersion = hostRequire('@deepseek-ai/dsh/package.json').version
  expect(hostVersion === HOST_VERSION, `host version ${JSON.stringify(hostVersion)}, expected ${HOST_VERSION}`)
  let LlmAdapter
  let createUserMessage
  let isAgentLoopRequest
  let llm
  let agents
  let parentHandle
  let parent
  let parentSessionId
  let offGuard
  let progressTracker
  let disposeAdapter
  let offCreated
  let offStart
  let offEnd
  let offInbox
  let offSession
  let offEvidence
  let offToolsResult
  let sessionEvents = []
  const allSubagentStarts = []
  const pluginEvidence = []
  const nativeOrchestratorCalls = []
  const observationTimeline = []
  let observationSequence = 0
  const allSubagentEnds = []
  const parentInboxInserted = []
  const parentInboxAll = []
  const childInboxInserted = []
  const childCreated = []
  const guard = { blockedNonLocal: 0, blockedOther: 0, allowed: 0 }

  function observe(kind, detail = {}) {
    observationSequence += 1
    observationTimeline.push({ order: observationSequence, kind, ...detail })
  }

  async function captureProgress(label) {
    try {
      const snapshot = await progressTracker.snapshot(state.parentSessionId)
      state.progress.reads += 1
      state.progress[label] = snapshot
      return snapshot
    } catch (error) {
      failures.push(`collaboration probe progress ${label}: ${errorMessage(error)}`)
      failFlow(`collaboration probe progress ${label} failed: ${errorMessage(error)}`)
      return null
    }
  }

  function recordSessionEvent(session, event) {
    if (session?.id === state.parentSessionId && event?.type === 'user/message') {
      const source = event.data?.source
      const text = contentText(event.data?.content)
      if (source?.kind === 'agent-message' && source?.senderSessionId === state.childId && text.includes(markers.blocker)) {
        state.partial.parentReportEvent = { seq: event.seq, messageId: event.data?.id ?? null, source, text }
      }
      if (source?.kind === 'subagent-settled' && source?.senderSessionId === state.childId && text.includes(markers.childFinal)) {
        const settlement = { seq: event.seq, source, text }
        state.partial.parentSettlementEvent = settlement
        if (!Array.isArray(state.partial.parentSettlementEvents)) state.partial.parentSettlementEvents = []
        state.partial.parentSettlementEvents.push(settlement)
      }
      if (source?.kind === 'subagent-steer' && source?.senderSessionId === state.childId) {
        if (!Array.isArray(state.partial.parentSteerNotices)) state.partial.parentSteerNotices = []
        state.partial.parentSteerNotices.push({ seq: event.seq, source, text })
      }
    }
    if (session?.id === state.parentSessionId && event?.type === 'tool/result'
      && (event.data?.message?.toolCallId === state.parentInitialCallId || event.data?.callId === state.parentInitialCallId)) {
      const text = eventText(event)
      observe('parent-initial-result', { accepted: /accepted/i.test(text), planGatePending: !state.planGateReleased, text: text.slice(0, 500) })
    }
    if (session?.id === state.childId && event?.type === 'user/message') {
      const source = event.data?.source
      const text = contentText(event.data?.content)
      if (source?.kind === 'agent-message' && source?.senderSessionId === state.parentSessionId && text.includes(markers.plan)) {
        state.partial.childPlanEvent = { seq: event.seq, messageId: event.data?.id ?? null, source, text }
      }
    }
  }

  const adapterState = state
  let report = null

  try {
    const llmModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    LlmAdapter = llmModule.LlmAdapter
    createUserMessage = llmModule.createUserMessage
    isAgentLoopRequest = llmModule.isAgentLoopRequest
    expect(typeof LlmAdapter === 'function' && typeof createUserMessage === 'function' && typeof isAgentLoopRequest === 'function',
      'host probe modules are unavailable')
    llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    expect(llm && typeof llm.registerAdapter === 'function', 'ctx.llm.registerAdapter() is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    if (!llm || !agents || typeof LlmAdapter !== 'function' || typeof createUserMessage !== 'function'
      || typeof isAgentLoopRequest !== 'function') throw new Error('required host services are unavailable')

    // Read the progress projection from the real package installed in this
    // isolated profile, using the same loaded-entry access as probe-spawn.
    const profileContext = (typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined) ?? ctx.profileContext
    const profileDir = profileContext?.dir
    const pluginEntry = [...ctx.loader.entries()].find(candidate => candidate?.options?.id === 'auto-slim')
    const loadedPackageName = pluginEntry?.options?.name
    if (typeof profileDir !== 'string' || profileDir.length === 0) {
      throw new Error('collaboration probe progress: cannot locate the isolated profile directory')
    }
    if (typeof loadedPackageName !== 'string' || loadedPackageName.length === 0) {
      throw new Error('collaboration probe progress: cannot identify the loaded plugin package')
    }
    if (pluginEntry === undefined) throw new Error('collaboration probe progress: loaded auto-slim entry was not found')
    const loadedEntryFile = realpathSync(join(profileDir, 'node_modules', loadedPackageName, 'lib', 'host-entry.js'))
    const loadedEntry = await import(pathToFileURL(loadedEntryFile).href)
    const getProgressTracker = loadedEntry.getProgressTracker
    if (typeof getProgressTracker !== 'function') {
      throw new Error('collaboration probe progress: loaded package host-entry does not export getProgressTracker(ctx)')
    }
    if (pluginEntry?.moduleNamespace?.getProgressTracker !== getProgressTracker) {
      throw new Error('collaboration probe progress: entry module getProgressTracker is not the loaded package function')
    }
    progressTracker = getProgressTracker(pluginEntry.fiber?.ctx) ?? getProgressTracker(ctx)
    if (progressTracker === null || typeof progressTracker !== 'object' || typeof progressTracker.snapshot !== 'function') {
      throw new Error('collaboration probe progress: getProgressTracker(ctx) returned no tracker with snapshot(sessionId)')
    }

    writeFileSync(targetFile, `${markers.read}\n`)

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      if (provider === MOCK_PROVIDER && !hasPurpose && isAgentLoopRequest(options)) {
        guard.allowed += 1
        return next()
      }
      if (provider !== MOCK_PROVIDER) guard.blockedNonLocal += 1
      else guard.blockedOther += 1
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: 'collaboration probe blocked a non-local or auxiliary request' } } }
      })()
    }, { global: true, prepend: true })

    const adapter = new (class CollaborationProbeAdapter extends LlmAdapter {
      async listModels(provider) {
        return [{ provider, id: MODEL, name: MODEL, description: 'collaboration probe in-memory mock' }]
      }
      async resolveModel(provider, model) {
        if (model !== MODEL) throw new Error(`collaboration probe mock has no model ${JSON.stringify(model)} for ${JSON.stringify(provider)}`)
        return {
          provider, id: model, name: model, context: { contextWindow: 131072 },
          reasoning: { efforts: [{ id: 'low', name: 'low' }], defaultEffort: 'low' },
        }
      }
      async *stream(options) {
        if (options?.provider !== MOCK_PROVIDER) throw new Error(`collaboration probe mock received non-local provider ${JSON.stringify(options?.provider)}`)
        const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : null
        const messagesText = JSON.stringify(options?.messages ?? [])
        const tools = Array.isArray(options?.tools)
          ? options.tools.map(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' ? tool.name : '').filter(Boolean)
          : []
        const isParent = sessionId !== null && sessionId === adapterState.parentSessionId
        const isChild = sessionId !== null && sessionId === adapterState.childId
        const callIndex = adapterState.modelCalls.length
        const call = {
          index: callIndex, participant: isParent ? 'parent' : isChild ? 'child' : 'unexpected',
          sessionId, tools, toolsCount: tools.length,
          // Presence flags sampled from the real adapter request messages only.
          input: modelInputFacts(options?.messages),
        }
        adapterState.modelCalls.push(call)
        if (!isParent && !isChild) {
          failFlow('collaboration probe received a model request without a host session id')
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_UNEXPECTED_SESSION', message: 'collaboration probe requires a real session id' } } }
          return
        }
        const yieldText = async function* (text) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
        const blocked = async function* (code, message) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
        }

        if (isParent) {
          adapterState.parentCalls += 1
          call.parentCall = adapterState.parentCalls
          call.hasParentTask = messagesText.includes(markers.parentTask)
          call.hasBlocker = messagesText.includes(markers.blocker)
          call.hasPlan = messagesText.includes(markers.plan)
          call.hasChildFinal = messagesText.includes(markers.childFinal)
          call.hasSteerDeliveryNotice = messagesText.includes('Running-child steer delivery state:')

          if (!adapterState.parentInitialIssued) {
            adapterState.parentInitialIssued = true
            if (!tools.includes('orchestrator') || !messagesText.includes(markers.parentTask)) {
              failFlow(`parent initial request lacks orchestrator or parent marker (orchestrator=${tools.includes('orchestrator')}, marker=${messagesText.includes(markers.parentTask)})`)
              yield* blocked('PROBE_PARENT_SURFACE', 'parent initial request lacks orchestrator or task marker')
              return
            }
            const args = { role: ROLE, prompt: initialPrompt, description: 'collaboration-probe', waitMode: 'background' }
            const callId = `collab-initial-${randomUUID()}`
            adapterState.parentInitialCallId = callId
            call.toolCallId = callId
            call.toolCall = 'orchestrator:initial'
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id: callId, name: 'orchestrator', argumentsDelta: JSON.stringify(args) }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'orchestrator', arguments: JSON.stringify(args) } }
            yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }

          if (!adapterState.parentSteerIssued && messagesText.includes(markers.blocker)) {
            adapterState.parentModelSawReport = true
            call.parentSawReport = true
            if (typeof adapterState.childId !== 'string' || adapterState.childId === '' || !messagesText.includes(adapterState.childId)) {
              failFlow('parent request saw the report marker without the real child id')
              yield* blocked('PROBE_PARENT_CHILD_ID', 'parent request lacked the real child id')
              return
            }
            if (!tools.includes('orchestrator')) {
              failFlow('orchestrator is not visible to the parent at the steer step')
              yield* blocked('PROBE_STEER_SURFACE', 'orchestrator missing at steer step')
              return
            }
            adapterState.parentSteerIssued = true
            const args = { role: ROLE, childId: adapterState.childId, prompt: planPrompt, intent: 'append' }
            adapterState.parentSteerArgs = args
            observe('parent-append-issued', { childId: adapterState.childId })
            const callId = `collab-steer-${randomUUID()}`
            adapterState.parentSteerCallId = callId
            call.toolCallId = callId
            call.toolCall = 'orchestrator:steer'
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id: callId, name: 'orchestrator', argumentsDelta: JSON.stringify(args) }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'orchestrator', arguments: JSON.stringify(args) } }
            yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }

          if (adapterState.parentSteerIssued && !adapterState.parentPostSteerSeen) {
            adapterState.parentPostSteerSeen = true
            adapterState.partial.parentPostSteerRequestIndex = call.index
            adapterState.partial.childStatusAtParentPostSteer = adapterState.childAgent?.status ?? null
            adapterState.partial.childIdAtParentPostSteer = adapterState.childAgent?.session?.id ?? null
            await captureProgress('queued')
            if (!adapterState.planGateReleased) {
              observe('plan-gate-release', { afterParentAppendIssued: adapterState.parentSteerIssued === true })
              adapterState.planGateReleased = true
              planGate.resolve()
            }
          }

          if (messagesText.includes(markers.childFinal) && adapterState.parentSteerIssued) {
            adapterState.parentCompletionRequestSeen = true
            call.parentSawCompletion = true
            if (!adapterState.parentFinalIssued) {
              adapterState.parentFinalIssued = true
              finalSignal.resolve()
            }
            yield* yieldText(markers.parentFinal)
            return
          }

          yield* yieldText(markers.parentInterim)
          return
        }

        // Child model requests: the host may only route the claimed child session here.
        adapterState.childCalls += 1
        call.childCall = adapterState.childCalls
        call.hasInitial = messagesText.includes(markers.initial)
        call.hasBlocker = messagesText.includes(markers.blocker)
        call.hasPlan = messagesText.includes(markers.plan)
        call.hasReadMarker = messagesText.includes(markers.read)

        if (!adapterState.childInitialSeen) {
          adapterState.childInitialSeen = true
          adapterState.childTools = [...tools]
          call.initial = true
          if (!tools.includes(REPORT_TOOL) || !tools.includes('read')) {
            failFlow(`scoped child initial surface is missing ${REPORT_TOOL} or read: ${JSON.stringify(tools)}`)
            yield* blocked('PROBE_CHILD_SURFACE', 'scoped child lacks the reporting or read tool')
            return
          }
          if (!messagesText.includes(markers.initial)) {
            failFlow('scoped child initial model request lacks the initial prompt marker')
            yield* blocked('PROBE_CHILD_PROMPT', 'child initial prompt marker missing')
            return
          }
          const args = { kind: 'blocker', message: markers.blocker }
          const callId = `collab-report-${randomUUID()}`
          adapterState.childReportCallId = callId
          call.toolCallId = callId
          call.toolCall = REPORT_TOOL
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: callId, name: REPORT_TOOL, argumentsDelta: JSON.stringify(args) }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: REPORT_TOOL, arguments: JSON.stringify(args) } }
          yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }

        if (!adapterState.childReadCallIssued) {
          adapterState.childPostReportRequestSeen = true
          call.postReport = true
          const childEvents = eventsOf(adapterState.childAgent)
          const reportResult = matchingResult(childEvents, adapterState.childReportCallId)
          const reportText = reportResult === undefined ? '' : eventText(reportResult)
          adapterState.partial.reportToolResult = reportResult === undefined
            ? null
            : { isError: reportResult.data?.message?.isError === true, text: reportText.slice(0, 500) }
          if (reportResult === undefined || reportResult.data?.message?.isError === true) {
            failFlow(`report_to_parent did not produce a successful tool result (${JSON.stringify(adapterState.partial.reportToolResult)})`)
            yield* blocked('PROBE_REPORT_RESULT', 'report_to_parent tool result was missing or failed')
            return
          }
          adapterState.childStatusWhileHeld = adapterState.childAgent?.status ?? null
          adapterState.partial.childReportCallIndex = call.index
          await Promise.race([planGate.promise, abortGate.promise])
          if (adapterState.aborted) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_ABORTED', message: 'collaboration probe aborted while child was held' } } }
            return
          }
          adapterState.childReadCallIssued = true
          const callId = `collab-read-${randomUUID()}`
          adapterState.childReadCallId = callId
          const args = { file_path: targetFile }
          call.toolCallId = callId
          call.toolCall = 'read'
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: callId, name: 'read', argumentsDelta: JSON.stringify(args) }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify(args) } }
          yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }

        adapterState.childObservedPlanUpdate = messagesText.includes(markers.plan)
        adapterState.childSawReadMarker = messagesText.includes(markers.read)
        call.afterRead = true
        if (adapterState.childObservedPlanUpdate) await captureProgress('delivered')
        call.sawPlanUpdate = adapterState.childObservedPlanUpdate
        call.sawReadMarker = adapterState.childSawReadMarker
        if (!adapterState.childObservedPlanUpdate) {
          failFlow('child model request after the held report step did not observe the parent plan update')
          yield* blocked('PROBE_PLAN_UPDATE_MISSING', 'child did not observe the plan update')
          return
        }
        if (!adapterState.childFinalIssued) adapterState.childFinalIssued = true
        yield* yieldText(markers.childFinal)
      }
    })()
    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], adapter)
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined

    parentSessionId = `collaboration-probe-parent-${randomUUID()}`
    state.parentSessionId = parentSessionId
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'collaboration probe parent creation')
    parent = parentHandle.agent
    // A `userQuestions` service can exist without the host ask tool being
    // registered (for example, no usable human approval channel in this rc.4
    // base smoke). Only an actual visible tool definition proves the root
    // capability; otherwise install a known local no-op named binding before
    // the first parent model call so root visibility and child absence are
    // still exercised without any human interaction.
    hostRootAskUserQuestion = askUserDefinitionVisible(parent.ctx.tools, parent)
    hostRegisteredAskUserQuestion = hostRootAskUserQuestion || visibleToolNames(parent.ctx.tools)?.has(ASK_USER_TOOL) === true
    askUserQuestionFixtureInstalled = false
    if (hostRegisteredAskUserQuestion) {
      expect(hostRootAskUserQuestion,
        `collaboration probe root lost the registered host ${ASK_USER_TOOL} tool definition: ${JSON.stringify([...(visibleToolNames(parent.ctx.tools, parent) ?? [])])}`)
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
        failures.push(`collaboration probe ask_user_question local fixture setup: ${errorMessage(error)}`)
      }
    }
    rootAskUserQuestionVisible = askUserDefinitionVisible(parent.ctx.tools, parent)
    if (hostRegisteredAskUserQuestion || askUserQuestionFixtureInstalled === true) {
      expect(rootAskUserQuestionVisible,
        `collaboration probe root does not show the verified ${ASK_USER_TOOL} tool definition to its model`)
    }
    await captureProgress('empty')

    try {
      const sessionTitle = (typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined) ?? ctx.sessionTitle
      if (sessionTitle !== null && sessionTitle !== undefined && typeof sessionTitle.rename === 'function') {
        sessionTitle.rename(parent.session, 'collaboration probe')
      }
    } catch (error) {
      failures.push(`collaboration probe: could not pin session title: ${errorMessage(error)}`)
    }

    offCreated = ctx.on('agent/created', (payload) => {
      const candidate = payload?.agent
      if (candidate === null || typeof candidate !== 'object') return
      const header = candidate.session?.header
      if (header?.parentSession !== parentSessionId) return
      childCreated.push(candidate.session?.id ?? null)
      adapterState.childAgent = candidate
      adapterState.childId = candidate.session?.id
      adapterState.childHeader = { parentSession: header.parentSession ?? null, origin: header.origin ?? null }
    })
    offStart = ctx.on('subagent/start', (info) => {
      if (info === null || typeof info !== 'object') return
      if (info.parentSessionId !== parentSessionId) return
      allSubagentStarts.push({ id: info.id ?? null, parentSessionId: info.parentSessionId ?? null, provider: info.provider ?? null, local: info.local ?? null, runId: info.runId ?? null })
      observe('subagent/start', { childId: info.id ?? null, local: info.local ?? null, runId: info.runId ?? null })
    })
    offEnd = ctx.on('subagent/end', (info) => {
      if (info === null || typeof info !== 'object') return
      if (info.parentSessionId !== parentSessionId) return
      allSubagentEnds.push({ id: info.id ?? null, parentSessionId: info.parentSessionId ?? null, provider: info.provider ?? null, local: info.local ?? null, runId: info.runId ?? null, stopReason: info.stopReason ?? null })
    })
    offInbox = ctx.on('agent/inbox/inserted', (payload) => {
      const message = payload?.message
      if (message === null || typeof message !== 'object') return
      if (payload?.agent?.id === parentSessionId) {
        const text = contentText(message.content)
        parentInboxAll.push({
          id: message.id ?? null,
          sourceKind: message.source?.kind ?? null,
          senderSessionId: message.source?.senderSessionId ?? null,
          receiptMessageId: message.source?.messageId ?? null,
          deliveryState: message.source?.deliveryState ?? null,
          text: text.slice(0, 500),
        })
        if (message.source?.kind === 'agent-message' && message.source?.senderSessionId === adapterState.childId && text.includes(markers.blocker)) {
          parentInboxInserted.push({ id: message.id ?? null, source: message.source, senderSessionId: message.source?.senderSessionId ?? null })
        }
      }
      if (payload?.agent?.id === adapterState.childId) {
        const text = contentText(message.content)
        if (message.source?.kind === 'agent-message' && message.source?.senderSessionId === parentSessionId && text.includes(markers.plan)) {
          childInboxInserted.push({ id: message.id ?? null, source: message.source, senderSessionId: message.source?.senderSessionId ?? null })
        }
      }
    })
    // Observe committed session messages globally; scope-filtered dispatch would
    // otherwise hide the child's session events from the booted root context.
    offSession = ctx.on('session/event', (session, event) => {
      sessionEvents.push({ sessionId: session?.id ?? null, type: event?.type ?? null, seq: event?.seq ?? null })
      recordSessionEvent(session, event)
    }, { global: true })
    offEvidence = ctx.on('auto-slim/evidence', (record) => {
      if (record === null || typeof record !== 'object' || Array.isArray(record)) return
      const observed = { ...record, observationOrder: ++observationSequence }
      pluginEvidence.push(observed)
      observationTimeline.push({ order: observed.observationOrder, kind: 'auto-slim/evidence', record: observed })
    })
    // Capture the actual host ToolExecution identity for the parent's native
    // orchestrator calls (never a synthetic request/task id).
    offToolsResult = ctx.on('tools/result', (exec) => {
      try {
        if (exec?.name !== 'orchestrator') return
        const sessionId = exec?.agent?.session?.id
        if (sessionId !== parentSessionId) return
        nativeOrchestratorCalls.push({
          name: exec.name,
          sessionId,
          callId: typeof exec.callId === 'string' ? exec.callId : null,
          rootCallId: typeof exec.rootCallId === 'string' ? exec.rootCallId : null,
        })
      } catch {
        // Observation only; host result handling must not be affected.
      }
    })

    parent.followup(createUserMessage({
      content: [{ type: 'text', text: `Parent collaboration probe task. ${markers.parentTask}` }],
      source: { kind: 'user' },
    }))

    try {
      await withTimeout(Promise.race([finalSignal.promise, failureSignal.promise]), FLOW_TIMEOUT_MS, 'collaboration probe flow')
      await withTimeout(parent.whenIdle(), 10_000, 'collaboration probe parent idle')
    } catch (error) {
      failures.push(`collaboration probe flow: ${errorMessage(error)}`)
    } finally {
      // Always unblock the held child before cleanup.
      adapterState.aborted = true
      abortGate.resolve()
      planGate.resolve()
    }
    await captureProgress('terminal')

    const parentEvents = eventsOf(parent)
    const childEvents = eventsOf(adapterState.childAgent)
    const findToolCall = (events, callId) => events.find(event => event.type === 'tool/call' && event.data?.callId === callId)
    const initialCall = findToolCall(parentEvents, adapterState.parentInitialCallId)
    const initialResult = matchingResult(parentEvents, adapterState.parentInitialCallId)
    const steerCall = findToolCall(parentEvents, adapterState.parentSteerCallId)
    const steerResult = matchingResult(parentEvents, adapterState.parentSteerCallId)
    const reportCall = findToolCall(childEvents, adapterState.childReportCallId)
    const reportResult = matchingResult(childEvents, adapterState.childReportCallId)
    const readCall = findToolCall(childEvents, adapterState.childReadCallId)
    const readResult = matchingResult(childEvents, adapterState.childReadCallId)
    const initialText = initialResult === undefined ? '' : eventText(initialResult)
    const steerText = steerResult === undefined ? '' : eventText(steerResult)
    const reportText = reportResult === undefined ? '' : eventText(reportResult)
    const initialReceipt = parseOrchestratorReceipt(initialText)
    const steerReceipt = parseOrchestratorReceipt(steerText)
    const reportReceipt = parseReportReceipt(reportText)
    const readText = readResult === undefined ? '' : eventText(readResult)
    const parseArgs = (event) => {
      try { return JSON.parse(event?.data?.arguments ?? '') } catch { return null }
    }
    const initialArgs = parseArgs(initialCall)
    const steerArgs = parseArgs(steerCall)
    const reportArgs = parseArgs(reportCall)
    const reportEvent = adapterState.partial.parentReportEvent
    const settlementEvent = adapterState.partial.parentSettlementEvent
    const childPlanEvent = adapterState.partial.childPlanEvent
    const steerNotices = Array.isArray(adapterState.partial.parentSteerNotices) ? adapterState.partial.parentSteerNotices : []
    const progressSnapshot = label => adapterState.progress[label] ?? null
    const progressTaskOf = snapshot => Array.isArray(snapshot?.items)
      ? snapshot.items.find(item => item?.role === ROLE) : undefined
    const progressMessageOf = snapshot => Array.isArray(snapshot?.messages)
      ? snapshot.messages.find(message => message?.messageId === steerReceipt?.messageId) : undefined
    const hasOnlyProgressMessageFields = message => message !== null && typeof message === 'object'
      && !Array.isArray(message)
      && Object.keys(message).sort().join(',') === 'at,childId,itemId,messageId,state'
      && Number.isSafeInteger(message.at) && message.at >= 0
    const emptyProgress = progressSnapshot('empty')
    const queuedProgress = progressSnapshot('queued')
    const deliveredProgress = progressSnapshot('delivered')
    const completedProgress = progressSnapshot('terminal')
    const queuedTask = progressTaskOf(queuedProgress)
    const deliveredTask = progressTaskOf(deliveredProgress)
    const completedTask = progressTaskOf(completedProgress)
    const queuedMessage = progressMessageOf(queuedProgress)
    const deliveredMessage = progressMessageOf(deliveredProgress)
    const completedMessage = progressMessageOf(completedProgress)
    const taskEvidence = typeof initialReceipt?.taskId === 'string'
      ? pluginEvidence.filter(record => record.taskId === initialReceipt.taskId)
      : []
    const spawnEvidence = taskEvidence.filter(record => record.stage === 'spawn'
      && (record.type === 'dispatch.phase' || record.type === 'dispatch.requested'))
    const spawnPhaseNames = spawnEvidence.map(record => record.type === 'dispatch.requested' ? 'requested' : record.state)
    const [preflightPhase, requestedPhase, confirmedPhase, returnedPhase] = spawnEvidence
    const phaseMillis = record => typeof record?.at === 'string' ? Date.parse(record.at) : Number.NaN
    const preflightMs = phaseMillis(preflightPhase)
    const requestedMs = phaseMillis(requestedPhase)
    const confirmedMs = phaseMillis(confirmedPhase)
    const returnedMs = phaseMillis(returnedPhase)
    const phaseWindows = {
      preflightToStartConfirmedMs: Number.isFinite(preflightMs) && Number.isFinite(confirmedMs)
        ? confirmedMs - preflightMs : null,
      requestedToStartConfirmedMs: Number.isFinite(requestedMs) && Number.isFinite(confirmedMs)
        ? confirmedMs - requestedMs : null,
      startConfirmedToReturnedMs: Number.isFinite(confirmedMs) && Number.isFinite(returnedMs)
        ? returnedMs - confirmedMs : null,
    }
    const startObservation = observationTimeline.find(entry => entry.kind === 'subagent/start'
      && entry.childId === adapterState.childId)
    const initialResultObservation = observationTimeline.find(entry => entry.kind === 'parent-initial-result'
      && entry.accepted === true)
    const appendIssueObservation = observationTimeline.find(entry => entry.kind === 'parent-append-issued')
    const gateReleaseObservation = observationTimeline.find(entry => entry.kind === 'plan-gate-release')
    const settlementEvents = Array.isArray(adapterState.partial.parentSettlementEvents)
      ? adapterState.partial.parentSettlementEvents : []
    const settlementInbox = parentInboxAll.filter(entry => entry.sourceKind === 'subagent-settled')
    const dispatchRequestedEvidence = taskEvidence.filter(record => record.type === 'dispatch.requested')
    const appendReturnedEvidence = taskEvidence.filter(record => record.type === 'dispatch.phase'
      && record.state === 'returned' && record.stage === 'append')
    const dispatchEvidence = [...spawnEvidence, ...appendReturnedEvidence]
    const initialNativeCall = nativeOrchestratorCalls.find(call => call.callId === adapterState.parentInitialCallId)
    const appendNativeCall = nativeOrchestratorCalls.find(call => call.callId === adapterState.parentSteerCallId)

    expect(childCreated.length === 1 && childCreated[0] === adapterState.childId,
      `collaboration probe expected exactly one real child for the parent, saw ${JSON.stringify(childCreated)}`)
    expect(adapterState.childHeader?.parentSession === parentSessionId && adapterState.childHeader?.origin === 'subagent',
      `collaboration probe child header ${JSON.stringify(adapterState.childHeader)} does not identify a direct subagent`)
    expect(adapterState.childTools.includes(REPORT_TOOL) && adapterState.childTools.includes('read'),
      `collaboration probe child surface ${JSON.stringify(adapterState.childTools)} lacks ${REPORT_TOOL} or read`)
    expect(!FORBIDDEN_CHILD_TOOLS.some(name => adapterState.childTools.includes(name)),
      `collaboration probe child surface is not read-only: ${JSON.stringify(adapterState.childTools)}`)
    expect(adapterState.childStatusWhileHeld === 'running',
      `collaboration probe child was not running while held: ${JSON.stringify(adapterState.childStatusWhileHeld)}`)
    expect(adapterState.partial.childStatusAtParentPostSteer === 'running',
      `collaboration probe child was not running when the parent steered: ${JSON.stringify(adapterState.partial.childStatusAtParentPostSteer)}`)
    expect(adapterState.partial.childIdAtParentPostSteer === adapterState.childId,
      'collaboration probe parent steer observed a different live child id')

    expect(initialCall !== undefined && initialArgs !== null && initialArgs.role === ROLE
      && typeof initialArgs.prompt === 'string' && initialArgs.prompt.includes(markers.initial) && initialArgs.childId === undefined
      && initialArgs.intent === undefined && initialArgs.waitMode === 'background',
      'collaboration probe initial orchestrator tool call is missing or has the wrong arguments')
    expect(initialResult !== undefined && initialResult.data?.message?.isError !== true,
      `collaboration probe initial orchestrator tool result is missing or failed: ${initialText.slice(0, 500)}`)
    expect(initialReceipt !== null && initialReceipt.accepted && initialReceipt.background === true
      && initialReceipt.role === ROLE && initialReceipt.childId === adapterState.childId
      && typeof initialReceipt.taskId === 'string' && initialReceipt.taskId.length > 0,
      `collaboration probe initial receipt was not an accepted background result: ${JSON.stringify(initialReceipt)}`)

    expect(typeof initialReceipt?.attemptId === 'string' && initialReceipt.attemptId.length > 0,
      `collaboration probe initial receipt lacks attemptId for phase correlation: ${JSON.stringify(initialReceipt)}`)
    const allowedEvidenceFields = new Set(['type', 'taskId', 'attemptId', 'childId', 'sessionId', 'callId', 'rootCallId', 'stage', 'state', 'at', 'reason', 'revision'])
    const evidencePayload = record => Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'observationOrder'))
    expect(dispatchEvidence.every(record => Object.keys(evidencePayload(record)).every(key => allowedEvidenceFields.has(key))),
      `collaboration probe phase evidence has non-contract fields: ${JSON.stringify(dispatchEvidence)}`)
    const serializedDispatchEvidence = JSON.stringify(dispatchEvidence.map(evidencePayload))
    expect(!serializedDispatchEvidence.includes(markers.initial)
      && !serializedDispatchEvidence.includes(markers.plan)
      && !serializedDispatchEvidence.includes(markers.childFinal)
      && !serializedDispatchEvidence.includes(markers.parentFinal),
      `collaboration probe phase evidence leaked prompt or output payload: ${serializedDispatchEvidence}`)
    expect(spawnEvidence.every(record => typeof record.at === 'string' && Number.isFinite(Date.parse(record.at))),
      `collaboration probe phase evidence has invalid timestamps: ${JSON.stringify(spawnEvidence)}`)
    expect(spawnPhaseNames.join('>') === 'preflight>requested>start-confirmed>returned'
      && dispatchRequestedEvidence.length === 1,
      `collaboration probe initial spawn phases were not exactly preflight>requested>start-confirmed>returned once: ${JSON.stringify(spawnPhaseNames)} requested=${dispatchRequestedEvidence.length}`)
    expect(requestedPhase?.attemptId === initialReceipt?.attemptId
      && confirmedPhase?.attemptId === initialReceipt?.attemptId
      && returnedPhase?.attemptId === initialReceipt?.attemptId
      && confirmedPhase?.childId === adapterState.childId
      && returnedPhase?.childId === adapterState.childId,
      `collaboration probe phase task/attempt/child ids do not match the initial spawn: ${JSON.stringify(spawnEvidence)}`)
    expect(nativeOrchestratorCalls.length === 2
      && initialNativeCall !== undefined && appendNativeCall !== undefined
      && initialNativeCall.name === 'orchestrator' && appendNativeCall.name === 'orchestrator'
      && initialNativeCall.sessionId === parentSessionId
      && appendNativeCall.sessionId === parentSessionId
      && typeof initialNativeCall.callId === 'string' && initialNativeCall.callId.length > 0
      && typeof appendNativeCall.callId === 'string' && appendNativeCall.callId.length > 0
      && typeof initialNativeCall.rootCallId === 'string' && initialNativeCall.rootCallId.length > 0
      && typeof appendNativeCall.rootCallId === 'string' && appendNativeCall.rootCallId.length > 0,
      `collaboration probe missing native orchestrator tool results: ${JSON.stringify(nativeOrchestratorCalls)}`)
    expect(initialNativeCall?.callId === initialCall?.data?.callId
      && appendNativeCall?.callId === steerCall?.data?.callId,
      `collaboration probe native tool call ids do not match model tool events: native=${JSON.stringify(nativeOrchestratorCalls)} initial=${initialCall?.data?.callId ?? null} append=${steerCall?.data?.callId ?? null}`)
    expect(spawnEvidence.every(record => record.sessionId === parentSessionId
      && record.callId === initialNativeCall?.callId
      && record.rootCallId === initialNativeCall?.rootCallId)
      && appendReturnedEvidence.every(record => record.sessionId === parentSessionId
        && record.callId === appendNativeCall?.callId
        && record.rootCallId === appendNativeCall?.rootCallId),
      `collaboration probe dispatch evidence identity does not match native tool results: evidence=${JSON.stringify(dispatchEvidence.map(evidencePayload))} native=${JSON.stringify(nativeOrchestratorCalls)}`)
    expect(phaseWindows.preflightToStartConfirmedMs !== null && phaseWindows.preflightToStartConfirmedMs >= 0
      && phaseWindows.requestedToStartConfirmedMs !== null && phaseWindows.requestedToStartConfirmedMs >= 0
      && phaseWindows.startConfirmedToReturnedMs !== null && phaseWindows.startConfirmedToReturnedMs >= 0,
      `collaboration probe cannot separate startup and return observation windows: ${JSON.stringify(phaseWindows)}`)
    expect(startObservation !== undefined && initialResultObservation !== undefined
      && confirmedPhase !== undefined && returnedPhase !== undefined
      && startObservation.order < confirmedPhase.observationOrder
      && confirmedPhase.observationOrder < returnedPhase.observationOrder
      && returnedPhase.observationOrder < initialResultObservation.order,
      `collaboration probe did not observe a verified child start before the accepted return: ${JSON.stringify(observationTimeline)}`)
    expect(initialResultObservation?.accepted === true
      && initialResultObservation?.planGatePending === true
      && appendIssueObservation !== undefined && gateReleaseObservation !== undefined
      && initialResultObservation.order < appendIssueObservation.order
      && appendIssueObservation.order < gateReleaseObservation.order
      && gateReleaseObservation.afterParentAppendIssued === true,
      `collaboration probe child gate did not remain pending until the parent acted: ${JSON.stringify(observationTimeline)}`)
    expect(appendReturnedEvidence.length === 1
      && appendReturnedEvidence[0]?.taskId === initialReceipt?.taskId
      && appendReturnedEvidence[0]?.childId === adapterState.childId,
      `collaboration probe explicit append returned phase did not match the same task and child: ${JSON.stringify(appendReturnedEvidence)}`)
    expect(settlementEvents.length === 1 && settlementInbox.length === 1,
      `collaboration probe expected exactly one terminal wake: committed=${settlementEvents.length} inbox=${settlementInbox.length}`)

    expect(reportCall !== undefined && reportCall.data?.name === REPORT_TOOL
      && reportArgs?.kind === 'blocker' && reportArgs?.message === markers.blocker,
      'collaboration probe child did not call report_to_parent with kind blocker and the marker')
    expect(reportResult !== undefined && reportResult.data?.message?.isError !== true,
      `collaboration probe report_to_parent result is missing or failed: ${JSON.stringify(adapterState.partial.reportToolResult)}`)
    expect(reportReceipt !== null && reportReceipt.accepted && reportReceipt.kind === 'blocker'
      && reportReceipt.delivery === 'steer' && typeof reportReceipt.messageId === 'string'
      && reportReceipt.messageId.length > 0 && reportReceipt.notCompletion,
      `collaboration probe report_to_parent receipt is not accepted steering receipt for the blocker: ${JSON.stringify(reportReceipt)}`)
    expect(parentInboxInserted.length === 1 && parentInboxInserted[0].senderSessionId === adapterState.childId
      && parentInboxInserted[0].id === reportReceipt?.messageId,
      `collaboration probe parent inbox did not receive exactly one report receipt's agent-message from the child: ${JSON.stringify(parentInboxInserted)}`)
    expect(reportEvent !== undefined && reportEvent.source?.kind === 'agent-message'
      && reportEvent.source?.senderSessionId === adapterState.childId && reportEvent.text.includes(markers.blocker)
      && reportEvent.messageId === reportReceipt?.messageId,
      'collaboration probe parent Session has no committed agent-message with child sender, receipt id and blocker marker')
    expect(adapterState.parentModelSawReport === true,
      'collaboration probe parent model request did not observe the blocker report')

    expect(steerCall !== undefined && steerArgs !== null && steerArgs.role === ROLE
      && steerArgs.childId === adapterState.childId && steerArgs.prompt.includes(markers.plan)
      && steerArgs.intent === 'append',
      'collaboration probe running-child orchestrator steer call is missing or has the wrong arguments')
    expect(steerResult !== undefined && steerResult.data?.message?.isError !== true,
      `collaboration probe steer orchestrator tool result is missing or failed: ${steerText.slice(0, 500)}`)
    expect(steerReceipt !== null && steerReceipt.accepted && steerReceipt.delivery === 'steer'
      && steerReceipt.deliveryState === 'queued' && steerReceipt.role === ROLE
      && steerReceipt.childId === adapterState.childId
      && steerReceipt.taskId === initialReceipt?.taskId && typeof steerReceipt.messageId === 'string'
      && steerReceipt.messageId.length > 0,
      `collaboration probe steer receipt lacks queued steer metadata on the same child/task: ${JSON.stringify(steerReceipt)}`)
    expect(emptyProgress !== null && emptyProgress.sessionId === parentSessionId
      && Array.isArray(emptyProgress.items) && emptyProgress.items.length === 0
      && !Object.prototype.hasOwnProperty.call(emptyProgress, 'messages'),
      `collaboration probe empty progress snapshot did not omit messages or was not scoped: ${JSON.stringify(emptyProgress)}`)
    expect(queuedProgress !== null && queuedProgress.sessionId === parentSessionId
      && Array.isArray(queuedProgress.items) && Array.isArray(queuedProgress.messages),
      `collaboration probe queued progress snapshot is missing scoped items/messages: ${JSON.stringify(queuedProgress)}`)
    expect(deliveredProgress !== null && deliveredProgress.sessionId === parentSessionId
      && Array.isArray(deliveredProgress.items) && Array.isArray(deliveredProgress.messages),
      `collaboration probe delivered progress snapshot is missing scoped items/messages: ${JSON.stringify(deliveredProgress)}`)
    expect(completedProgress !== null && completedProgress.sessionId === parentSessionId
      && Array.isArray(completedProgress.items) && Array.isArray(completedProgress.messages),
      `collaboration probe settled progress snapshot is missing scoped items/messages: ${JSON.stringify(completedProgress)}`)
    expect(queuedTask !== undefined && queuedTask.stage === 'running',
      `collaboration probe queued receipt was not recorded while the task was running: ${JSON.stringify(queuedTask)}`)
    expect(deliveredTask !== undefined && deliveredTask.stage === 'running',
      `collaboration probe delivered receipt was not recorded while the task was running: ${JSON.stringify(deliveredTask)}`)
    expect(completedTask !== undefined && completedTask.stage === 'completed',
      `collaboration probe settled snapshot did not keep the task completed: ${JSON.stringify(completedTask)}`)
    expect(queuedTask?.id !== undefined && queuedTask.id === deliveredTask?.id
      && deliveredTask?.id === completedTask?.id,
      `collaboration probe running/completed task item id was not stable: ${JSON.stringify([queuedTask?.id, deliveredTask?.id, completedTask?.id])}`)
    expect(queuedMessage !== undefined && hasOnlyProgressMessageFields(queuedMessage)
      && queuedMessage.messageId === steerReceipt?.messageId
      && queuedMessage.childId === adapterState.childId
      && queuedMessage.itemId === queuedTask?.id
      && queuedMessage.state === 'queued',
      `collaboration probe queued progress message lacks metadata-only ids/state/at: ${JSON.stringify(queuedMessage)}`)
    expect(deliveredMessage !== undefined && hasOnlyProgressMessageFields(deliveredMessage)
      && deliveredMessage.messageId === steerReceipt?.messageId
      && deliveredMessage.childId === adapterState.childId
      && deliveredMessage.itemId === queuedTask?.id
      && deliveredMessage.state === 'delivered',
      `collaboration probe progress did not record verified delivery against the same child and item: ${JSON.stringify(deliveredMessage)}`)
    expect(completedMessage !== undefined && hasOnlyProgressMessageFields(completedMessage)
      && completedMessage.messageId === steerReceipt?.messageId
      && completedMessage.childId === adapterState.childId
      && completedMessage.itemId === queuedTask?.id
      && completedMessage.state === 'delivered',
      `collaboration probe settled snapshot did not retain delivered message evidence independently from task completion: ${JSON.stringify(completedMessage)}`)

    const routineReceiptInbox = parentInboxAll.filter(entry =>
      entry.sourceKind === 'subagent-steer'
      || entry.receiptMessageId === steerReceipt?.messageId
      || entry.deliveryState !== null
      || entry.text.includes('Running-child steer delivery state:'))
    expect(steerNotices.length === 0 && routineReceiptInbox.length === 0,
      `collaboration probe received an ordinary receipt in the parent inbox/session: notices=${JSON.stringify(steerNotices.map(notice => notice.source))} inbox=${JSON.stringify(routineReceiptInbox)}`)
    expect(!adapterState.modelCalls.some(call => call.participant === 'parent' && call.hasSteerDeliveryNotice === true),
      'collaboration probe parent model request saw a routine steer delivery notice')
    const postSteerRequestIndex = adapterState.partial.parentPostSteerRequestIndex
    const postSteerParentCalls = adapterState.modelCalls.filter(call =>
      call.participant === 'parent'
      && typeof postSteerRequestIndex === 'number' && call.index > postSteerRequestIndex)
    expect(postSteerParentCalls.length === 1 && postSteerParentCalls[0]?.hasChildFinal === true,
      `collaboration probe parent had a non-terminal model wake after the queued steer receipt: ${JSON.stringify(postSteerParentCalls.map(call => ({ index: call.index, hasChildFinal: call.hasChildFinal, hasSteerDeliveryNotice: call.hasSteerDeliveryNotice })))}`)
    expect(childInboxInserted.length === 1 && childInboxInserted[0].senderSessionId === parentSessionId,
      `collaboration probe child inbox did not receive exactly one agent-message from the parent: ${JSON.stringify(childInboxInserted)}`)
    expect(childPlanEvent !== undefined && childPlanEvent.text.includes(markers.plan)
      && childPlanEvent.source?.kind === 'agent-message' && childPlanEvent.source?.senderSessionId === parentSessionId,
      'collaboration probe child Session has no committed plan update from the parent')
    expect(steerReceipt?.messageId != null && childInboxInserted[0]?.id === steerReceipt.messageId
      && childPlanEvent?.messageId === steerReceipt.messageId,
      `collaboration probe steer receipt messageId ${JSON.stringify(steerReceipt?.messageId)} does not match the queued/committed child message`)
    expect(adapterState.planGateReleased && adapterState.childPostReportRequestSeen && adapterState.childReadCallIssued,
      'collaboration probe child gate/read flow did not complete in order')
    expect(adapterState.childObservedPlanUpdate === true,
      'collaboration probe child did not observe the plan update in its post-steer model request')
    expect(readCall !== undefined && readCall.data?.name === 'read'
      && readResult !== undefined && readResult.data?.message?.isError !== true && readText.includes(markers.read),
      'collaboration probe child did not execute one successful real read after the plan update')
    expect(adapterState.childFinalIssued === true,
      'collaboration probe child never produced its final answer')
    expect(settlementEvent !== undefined && settlementEvent.source?.kind === 'subagent-settled'
      && settlementEvent.source?.senderSessionId === adapterState.childId && settlementEvent.text.includes(markers.childFinal),
      'collaboration probe parent Session has no terminal subagent-settled notice with the child final text')
    expect(adapterState.parentCompletionRequestSeen === true && adapterState.parentFinalIssued === true,
      'collaboration probe parent model never received the completion and produced its final answer')
    expect(allSubagentStarts.length === 1 && allSubagentStarts[0]?.id === adapterState.childId
      && allSubagentStarts[0]?.parentSessionId === parentSessionId && allSubagentStarts[0]?.local === true,
      `collaboration probe expected one local subagent/start for the child: ${JSON.stringify(allSubagentStarts)}`)
    expect(allSubagentEnds.length === 1 && allSubagentEnds[0]?.id === adapterState.childId
      && allSubagentEnds[0]?.stopReason === 'completed',
      `collaboration probe expected one completed subagent/end for the child: ${JSON.stringify(allSubagentEnds)}`)
    expect(guard.blockedNonLocal === 0,
      `collaboration probe guard blocked ${guard.blockedNonLocal} non-local provider request(s)`)
    expect(adapterState.modelCalls.every(call => call.sessionId === parentSessionId || call.sessionId === adapterState.childId),
      'collaboration probe made a model request outside the two probe sessions')

    // Communication guidance is sampled from the actual request messages sent
    // to the in-memory adapter. The parent is the plugin root; the child is a
    // real plugin-dispatched ordinary specialist (explorer).
    const parentModelCalls = adapterState.modelCalls.filter(call => call.participant === 'parent')
    const childModelCalls = adapterState.modelCalls.filter(call => call.participant === 'child')
    expect(parentModelCalls.length > 0 && parentModelCalls.every(call => call.input?.identitySection === true
      && call.input?.identity?.root === true),
      `collaboration probe parent model input lost the runtime subagent:identity context: ${JSON.stringify(parentModelCalls.map(call => call.input ?? null))}`)
    expect(childModelCalls.length > 0 && childModelCalls.every(call => call.input?.identitySection === true
      && call.input?.identity?.child === true),
      `collaboration probe ordinary plugin child model input lost the runtime subagent:identity context: ${JSON.stringify(childModelCalls.map(call => call.input ?? null))}`)
    expect(childModelCalls.every(call => call.input?.identity?.finishSendMessage === false),
      'collaboration probe ordinary plugin child model input still receives the host finish send_message instruction')
    expect(childModelCalls.every(call => call.input?.identity?.reportToParent === true
      && call.input?.identity?.ordinaryFinalResponse === true),
      'collaboration probe ordinary plugin child identity lacks report_to_parent or final-response guidance')
    expect(childModelCalls.every(call => call.input?.reportGuidance === true && call.input?.finalResponseGuidance === true),
      'collaboration probe ordinary plugin child model input lacks report_to_parent or final-answer guidance')
    const parentGuidanceFlags = call => call.input?.identity ?? {}
    expect(parentModelCalls.every((call) => {
      const identity = parentGuidanceFlags(call)
      return identity.hostMessageGuidance === false
        && identity.hostNativeOrUnownedOnly === true
        && identity.subjectToGuards === true
        && identity.pluginOwnedBlocked === true
        && identity.noDirectGuess === true
        && identity.orchestrator === true
        && identity.listAgents === true
        && identity.routeUnavailable === false
    }), `collaboration probe parent identity does not reserve send_message for host-native/unowned agents, block it for plugin-owned children, and retain usable orchestrator delegation guidance: ${JSON.stringify(parentModelCalls.map(parentGuidanceFlags))}`)
    expect(rootAskUserQuestionVisible === true,
      `collaboration probe root does not expose a verified ${ASK_USER_TOOL} tool definition to its model`)
    expect(parentModelCalls.length > 0 && parentModelCalls.every(call => call.tools.includes(ASK_USER_TOOL)),
      `collaboration probe root model tools lack ${ASK_USER_TOOL} while its verified tool definition is visible: ${JSON.stringify(parentModelCalls.map(call => call.tools))}`)
    expect(!adapterState.childTools.includes(ASK_USER_TOOL),
      `collaboration probe scoped read-only child unexpectedly sees ${ASK_USER_TOOL}`)
    expect(askUserQuestionFixtureInvoked === false, 'the probe-only no-op ask_user_question fixture was invoked')
    expect(askUserQuestionFixtureInstalled !== null, 'ask_user_question fixture decision did not run')
    // waitMode background returns as soon as start is confirmed, so the parent
    // gets one normal post-result interim turn before the blocker wake. After
    // that come the post-append turn and exactly one terminal wake. Routine
    // steer evidence adds no inbox notice or parent-only model turn; the child
    // still has exactly its report, read, and final steps.
    expect(adapterState.parentCalls === 5 && adapterState.childCalls === 3,
      `collaboration probe model call counts parent=${adapterState.parentCalls} child=${adapterState.childCalls}, expected exactly 5 and 3`)

    report = {
      probe: 'collaboration',
      parent: parentSessionId,
      child: adapterState.childId ?? null,
      role: ROLE,
      childTools: adapterState.childTools,
      childHeader: adapterState.childHeader,
      communication: {
        rootAskUserQuestion: {
          hostRegistered: hostRegisteredAskUserQuestion,
          hostVisible: hostRootAskUserQuestion,
          localFixtureInstalled: askUserQuestionFixtureInstalled,
          fixtureInvoked: askUserQuestionFixtureInvoked,
          rootVisible: rootAskUserQuestionVisible,
          modelVisible: parentModelCalls.length > 0 && parentModelCalls.every(call => call.tools.includes(ASK_USER_TOOL)),
        },
      },
      markers,
      receipts: { initial: initialReceipt, steer: steerReceipt, report: reportReceipt },
      progress: adapterState.progress,
      dispatchPhase: {
        spawn: spawnEvidence.map(evidencePayload),
        appendReturned: appendReturnedEvidence.map(evidencePayload),
        windows: phaseWindows,
      },
      nativeToolCalls: nativeOrchestratorCalls,
      flow: {
        initialCall: initialArgs,
        steerCall: steerArgs,
        reportCall: reportArgs,
        parentCalls: adapterState.parentCalls,
        childCalls: adapterState.childCalls,
        childStatusWhileHeld: adapterState.childStatusWhileHeld,
        childStatusAtParentPostSteer: adapterState.partial.childStatusAtParentPostSteer ?? null,
        parentModelSawReport: adapterState.parentModelSawReport,
        parentReceivedReportMessage: reportEvent !== undefined,
        parentReceivedReportInInbox: parentInboxInserted.length,
        childReceivedPlanInInbox: childInboxInserted.length,
        childObservedPlanUpdate: adapterState.childObservedPlanUpdate,
        childObservedReadMarker: adapterState.childSawReadMarker,
        childFinalIssued: adapterState.childFinalIssued,
        parentSawSettlement: adapterState.parentCompletionRequestSeen,
        parentFinalIssued: adapterState.parentFinalIssued,
        childSameId: steerReceipt?.childId === adapterState.childId,
        sameTask: steerReceipt?.taskId === initialReceipt?.taskId,
        parentCallsAfterPostSteer: postSteerParentCalls.map(call => ({
          index: call.index, hasChildFinal: call.hasChildFinal, hasSteerDeliveryNotice: call.hasSteerDeliveryNotice,
        })),
        parentRoutineReceiptInbox: routineReceiptInbox.length,
        terminalWakes: settlementEvents.length,
        terminalWakesInInbox: settlementInbox.length,
        phaseOrder: spawnPhaseNames,
        subagentStarts: allSubagentStarts,
        subagentEnds: allSubagentEnds,
      },
      events: {
        parentReport: reportEvent === undefined ? null : { seq: reportEvent.seq, messageId: reportEvent.messageId, source: reportEvent.source, text: reportEvent.text.slice(0, 500) },
        childPlan: childPlanEvent === undefined ? null : { seq: childPlanEvent.seq, messageId: childPlanEvent.messageId, source: childPlanEvent.source, text: childPlanEvent.text.slice(0, 500) },
        parentSettlement: settlementEvent === undefined ? null : { seq: settlementEvent.seq, source: settlementEvent.source, text: settlementEvent.text.slice(0, 1000) },
        parentSteerNotices: steerNotices.map(notice => ({ seq: notice.seq, source: notice.source, text: notice.text.slice(0, 500) })),
        parentInbox: parentInboxAll,
        childToolResults: { report: adapterState.partial.reportToolResult ?? null, read: { isError: readResult?.data?.message?.isError === true, sawReadMarker: readText.includes(markers.read) } },
      },
      calls: adapterState.modelCalls,
      guard,
    }
  } catch (error) {
    failures.push(`probe-collaboration: ${errorMessage(error)}`)
  } finally {
    state.aborted = true
    try { abortGate.resolve() } catch {}
    try { planGate.resolve() } catch {}
    for (const [name, dispose] of [['created', offCreated], ['start', offStart], ['end', offEnd], ['inbox', offInbox], ['session', offSession], ['evidence', offEvidence], ['toolsResult', offToolsResult], ['guard', offGuard]]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push(`collaboration probe ${name} listener cleanup: ${errorMessage(error)}`) }
    }
    if (parentHandle !== undefined) {
      try { await withTimeout(parentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'collaboration probe parent dispose') }
      catch (error) { failures.push(`collaboration probe parent dispose: ${errorMessage(error)}`) }
    }
    if (typeof disposeAskUserFixture === 'function') {
      try { disposeAskUserFixture() } catch (error) { failures.push(`collaboration probe ask-user fixture cleanup: ${errorMessage(error)}`) }
    }
    if (typeof disposeAdapter === 'function') {
      try { disposeAdapter() } catch (error) { failures.push(`collaboration probe adapter cleanup: ${errorMessage(error)}`) }
    }
  }

  if (report !== null) return { ...report, pass: failures.length === 0, failures }
  return {
    pass: failures.length === 0,
    probe: 'collaboration',
    parent: parentSessionId ?? null,
    child: state.childId ?? null,
    role: ROLE,
    failures,
    progress: state.progress,
    nativeToolCalls: nativeOrchestratorCalls,
    partial: state.partial,
    calls: state.modelCalls,
  }
}
