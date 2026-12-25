#!/usr/bin/env node
/**
 * Real rc.4 file-coordination probe. Runs only inside the isolated smoke child.
 *
 * Two real ordinary fixer children are started by one real root parent through
 * the mounted orchestrator and an in-memory LlmAdapter (no external model,
 * network, or active GUI). Both are driven through the host's actual tool
 * pipeline, so the mounted plugin's global ToolGuard and scoped guards run:
 *
 * 1. The holder child performs a real native edit of the shared smoke-temp
 *    target. Its next model step is held open, so its task and runtime target
 *    lease stay active.
 * 2. The requester child attempts a real native edit and then a real native
 *    write of the exact same target. Both tool calls must fail before mutation
 *    with the runtime conflict denial; the file remains the holder's content.
 * 3. The requester's unrelated native write must still succeed, and the
 *    verified parent must receive one metadata-only conflict notice (path,
 *    requesting child, tool, same-parent owner) without file contents.
 * 4. The holder is released and must finish (the parent receives its
 *    subagent-settled notice, proving task settlement/release).
 * 5. Only then is the requester released. It performs a fresh native read of
 *    the shared target, observes the holder's content, and performs one new
 *    native write. No automatic retry, merge, replay, or owner transfer is
 *    involved: the in-memory model fixture explicitly issues each tool call.
 *
 * All writes are under the smoke child's temporary workspace; the smoke
 * parent removes that temp root. Scenario transitions use promise gates and
 * real host events; the only elapsed-time waits are the mounted plugin's
 * bounded background wait and timeout guards.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, posix, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'fcp-inmem'
const MODEL = 'fcp-model'
const ROLE = 'fixer'
const REPORT_TOOL = 'report_to_parent'
const REQUIRED_CHILD_TOOLS = ['edit', 'read', 'write']
const FORBIDDEN_CHILD_TOOLS = ['orchestrator', 'slim_auto_delegate', 'slim_council', 'subagent', 'subagent_fork', 'run_code']
const CREATE_TIMEOUT_MS = 15_000
const FLOW_TIMEOUT_MS = 60_000
const IDLE_TIMEOUT_MS = 15_000
const DISPOSE_TIMEOUT_MS = 5_000
const SHARED_BASENAME = 'shared-target.txt'
const UNRELATED_BASENAME = 'unrelated-target.txt'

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
        timer = setTimeout(() => reject(new Error(label + ' timed out after ' + milliseconds + ' ms')), milliseconds)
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

function matchingCall(events, callId) {
  return events.find(event => event.type === 'tool/call'
    && (event.data?.callId === callId || event.data?.id === callId))
}

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const normalize = value => {
    // The guard reports physical identity, which on Windows may use a
    // different drive letter or case for the same smoke-temp file than the
    // lexical process.cwd() path used by this probe. Compare the real paths.
    let absolute
    try { absolute = realpathSync.native(value) } catch { absolute = resolve(value) }
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
  }
  try { return normalize(left) === normalize(right) } catch { return false }
}

function pathBasename(value) {
  if (typeof value !== 'string') return ''
  return value.includes('\\') || /^[A-Za-z]:/.test(value) ? win32.basename(value).toLowerCase() : posix.basename(value).toLowerCase()
}

export async function probeFileConflict(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('probeFileConflict: ctx must be a Cordis context exposing on()')
  }
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') {
    throw new TypeError('probeFileConflict: hostRequire must be a Node require() bound to the host')
  }
  if (process.env.DSH_SLIM_SMOKE_CHILD !== '1') {
    throw new Error('probeFileConflict only runs inside the isolated smoke child; refusing to write outside smoke temps')
  }

  const failures = []
  const expect = (condition, message) => { if (!condition) failures.push(message) }
  const id = randomUUID()
  const markers = {
    parentTask: 'FCP_PARENT_TASK_' + id,
    holderTask: 'FCP_HOLDER_TASK_' + id,
    requesterTask: 'FCP_REQUESTER_TASK_' + id,
    secret: 'FCP_SECRET_' + id,
    initial: 'FCP_INITIAL_' + id,
    holderEdit: 'FCP_HOLDER_EDIT_' + id,
    requesterStale: 'FCP_REQUESTER_STALE_' + id,
    requesterEarly: 'FCP_REQUESTER_EARLY_' + id,
    unrelated: 'FCP_UNRELATED_' + id,
    requesterFinal: 'FCP_REQUESTER_FINAL_' + id,
    holderReply: 'FCP_HOLDER_REPLY_' + id,
    requesterReply: 'FCP_REQUESTER_REPLY_' + id,
    parentReply: 'FCP_PARENT_REPLY_' + id,
  }
  const initialContent = markers.initial + '\nsecret=' + markers.secret + '\n'
  const holderContent = markers.holderEdit + '\nsecret=' + markers.secret + '\n'
  const requesterFinalContent = markers.requesterFinal + '\nsecret=' + markers.secret + '\n'
  const unrelatedContent = markers.unrelated + '\n'
  const holderPrompt = 'Edit the shared smoke-derived target once, then finish. ' + markers.holderTask
  const requesterPrompt = 'Attempt the shared target operations, re-read after release, then write the final content. ' + markers.requesterTask
  const parentPrompt = 'File-coordination probe: delegate holder then requester work. ' + markers.parentTask

  const probeDir = join(process.cwd(), 'file-conflict-probe')
  const sharedPath = join(probeDir, SHARED_BASENAME)
  const unrelatedPath = join(probeDir, UNRELATED_BASENAME)
  mkdirSync(probeDir, { recursive: true })
  writeFileSync(sharedPath, initialContent)
  expect(!existsSync(unrelatedPath), 'probe setup: unrelated target unexpectedly exists before the scenario')

  const holderEditDone = Promise.withResolvers()
  const requesterAttemptsDone = Promise.withResolvers()
  const parentPastRequester = Promise.withResolvers()
  const noticeObserved = Promise.withResolvers()
  const holderSettled = Promise.withResolvers()
  const requesterSettled = Promise.withResolvers()
  const holderRelease = Promise.withResolvers()
  const requesterRelease = Promise.withResolvers()
  const cleanupAbort = Promise.withResolvers()
  const failureSignal = Promise.withResolvers()
  failureSignal.promise.catch(() => {})
  let failureRaised = false
  function failFlow(message) {
    if (failureRaised) return
    failureRaised = true
    failureSignal.reject(new Error(message))
  }

  const state = {
    aborted: false,
    parentSessionId: undefined,
    parentCalls: 0,
    parentInitialCallId: null,
    parentRequesterCallId: null,
    parentModelSawConflict: false,
    parentConflictModelCall: null,
    holder: {
      id: null, agent: null, calls: 0, firstTools: [], firstMessageHasTask: false,
      editCallId: null, editOutcome: null, holding: false, released: false, finalIssued: false,
    },
    requester: {
      id: null, agent: null, calls: 0, firstTools: [], firstMessageHasTask: false,
      attempts: [], holding: false, released: false, resumed: false, finalIssued: false,
      readSawHolderContent: false,
    },
    modelCalls: [],
    partial: {},
  }
  const liveAgents = new Map()
  const parentCommitted = []
  const parentInbox = []
  const parentConflictNotices = []
  const settlements = { holder: null, requester: null }
  const rawStarts = []
  const rawEnds = []
  const guard = { allowed: 0, blockedNonLocal: 0, blockedOther: 0, blockedOtherDetails: [] }

  // Notifier contract: a relayed agent-message to the verified parent with
  // reportKind 'file_conflict'. The prose may change; these structural markers
  // and field labels are the coordination contract. The parent-model
  // observation check also requires the dynamic target basename, which no
  // static role guidance carries.
  function isConflictNoticeText(value) {
    return typeof value === 'string' && value.includes('File conflict:') && value.includes(SHARED_BASENAME)
  }
  function isConflictNotice(source, text) {
    return source?.kind === 'agent-message'
      && source?.form === 'relay'
      && source?.reportKind === 'file_conflict'
      && typeof source?.senderSessionId === 'string'
      && isConflictNoticeText(text)
  }
  function parseNoticeFields(text) {
    const fields = {}
    for (const line of String(text).split(/\r?\n/)) {
      const match = /^[\s-]*(Child|Role|Task|Tool|Path|Owner task|Owner child):\s*(.+?)\s*$/.exec(line)
      if (match === null) continue
      let value = match[2].trim()
      // Path is rendered as a JSON string literal (so Windows separators are
      // escaped in the message text); decode it before comparing paths.
      if (value.startsWith('"') && value.endsWith('"')) {
        try { value = JSON.parse(value) } catch { value = value.slice(1, -1) }
      } else {
        value = value.replace(/^[`']+|[`']+$/g, '').trim()
      }
      fields[match[1]] = value
    }
    return fields
  }

  let LlmAdapter
  let createUserMessage
  let isAgentLoopRequest
  let llm
  let agents
  let parentHandle
  let parent
  let parentSessionId
  let offGuard
  let disposeAdapter
  let offCreated
  let offStart
  let offEnd
  let offInbox
  let offSession
  let report = null

  try {
    const llmModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    LlmAdapter = llmModule.LlmAdapter
    createUserMessage = llmModule.createUserMessage
    isAgentLoopRequest = llmModule.isAgentLoopRequest
    expect(typeof LlmAdapter === 'function' && typeof createUserMessage === 'function' && typeof isAgentLoopRequest === 'function',
      'host llm probe modules are unavailable')
    llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    expect(llm && typeof llm.registerAdapter === 'function', 'ctx.llm.registerAdapter() is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    if (!llm || !agents || typeof LlmAdapter !== 'function' || typeof createUserMessage !== 'function'
      || typeof isAgentLoopRequest !== 'function') throw new Error('required host services are unavailable')

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      if (provider === MOCK_PROVIDER && !hasPurpose && isAgentLoopRequest(options)) {
        guard.allowed += 1
        return next()
      }
      if (provider !== MOCK_PROVIDER) {
        guard.blockedNonLocal += 1
        if (guard.blockedOtherDetails.length < 8) guard.blockedOtherDetails.push({ provider, purpose: hasPurpose, agentLoop: isAgentLoopRequest(options) })
      } else {
        guard.blockedOther += 1
        if (guard.blockedOtherDetails.length < 8) guard.blockedOtherDetails.push({ provider, purpose: typeof options?.purpose === 'string' ? options.purpose : null, agentLoop: isAgentLoopRequest(options) })
      }
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: 'file-coordination probe blocked a non-local or auxiliary request' } } }
      })()
    }, { global: true, prepend: true })

    const adapter = new (class FileCoordinationProbeAdapter extends LlmAdapter {
      async listModels(provider) {
        return [{ provider, id: MODEL, name: MODEL, description: 'file-coordination probe in-memory mock' }]
      }
      async resolveModel(provider, model) {
        if (model !== MODEL) throw new Error('file-coordination probe mock has no model ' + JSON.stringify(model) + ' for ' + JSON.stringify(provider))
        return {
          provider, id: model, name: model, context: { contextWindow: 131072 },
          reasoning: { efforts: [{ id: 'low', name: 'low' }], defaultEffort: 'low' },
        }
      }
      async *stream(options) {
        if (options?.provider !== MOCK_PROVIDER) {
          throw new Error('file-coordination probe mock received non-local provider ' + JSON.stringify(options?.provider))
        }
        const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : null
        const messagesText = JSON.stringify(options?.messages ?? [])
        const tools = Array.isArray(options?.tools)
          ? options.tools.map(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' ? tool.name : '').filter(Boolean)
          : []
        const isParent = sessionId !== null && sessionId === state.parentSessionId
        const holderKnown = state.holder.id !== null && sessionId === state.holder.id
        const requesterKnown = state.requester.id !== null && sessionId === state.requester.id
        const looksHolder = !isParent && !requesterKnown && messagesText.includes(markers.holderTask) && !messagesText.includes(markers.requesterTask)
        const looksRequester = !isParent && !holderKnown && messagesText.includes(markers.requesterTask) && !messagesText.includes(markers.holderTask)
        const isHolder = holderKnown || (state.holder.id === null && looksHolder)
        const isRequester = requesterKnown || (state.requester.id === null && looksRequester)
        const callIndex = state.modelCalls.length
        const call = {
          index: callIndex, participant: isParent ? 'parent' : isHolder ? 'holder' : isRequester ? 'requester' : 'unexpected',
          sessionId, toolsCount: tools.length,
        }
        state.modelCalls.push(call)
        if (guard.blockedNonLocal > 0) {
          failFlow('probe blocked a non-local provider request')
        }
        if (!isParent && !isHolder && !isRequester) {
          failFlow('file-coordination probe received a model request without a known host session')
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_UNEXPECTED_SESSION', message: 'unexpected session' } } }
          return
        }
        if ((isHolder || isRequester) && (sessionId === null || sessionId === state.parentSessionId)) {
          failFlow('child model request is missing a distinct host session id')
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_SESSION_ID', message: 'missing child session id' } } }
          return
        }
        if (isHolder && state.requester.id !== null && sessionId === state.requester.id) {
          failFlow('holder and requester resolved to the same child session')
        }
        if (isRequester && state.holder.id !== null && sessionId === state.holder.id) {
          failFlow('requester and holder resolved to the same child session')
        }
        if (isParent && state.parentCalls > 0 && !state.parentInitialCallId) {
          failFlow('parent initial orchestrator call id was not recorded')
        }

        const yieldText = async function* (text) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
        const yieldToolCall = async function* (callId, name, args) {
          const serialized = JSON.stringify(args)
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: serialized }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: serialized } }
          yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        }
        const blocked = async function* (code, message) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
        }
        const attempt = (kind, tool, callId, targetPath) => ({ kind, tool, callId, targetPath })
        const recordOutcome = (entry, events) => {
          const result = matchingResult(events, entry.callId)
          const text = result === undefined ? '' : eventText(result)
          const outcome = {
            callSeen: matchingCall(events, entry.callId) !== undefined,
            resultSeen: result !== undefined,
            isError: result?.data?.message?.isError === true,
            text: text.slice(0, 1200),
          }
          entry.outcome = outcome
          return outcome
        }

        if (isParent) {
          state.parentCalls += 1
          call.parentCall = state.parentCalls
          call.hasParentTask = messagesText.includes(markers.parentTask)
          const sawNotice = isConflictNoticeText(messagesText)
          call.sawNoticeMarker = sawNotice
          if (sawNotice) {
            if (!state.parentModelSawConflict) state.parentConflictModelCall = call.index
            state.parentModelSawConflict = true
            noticeObserved.resolve()
            state.partial.parentConflictCall = state.parentCalls
          }
          if (!state.parentInitialCallId) {
            if (!tools.includes('orchestrator') || !messagesText.includes(markers.parentTask)) {
              failFlow('parent initial model request lacks orchestrator or parent task marker')
              yield* blocked('PROBE_PARENT_SURFACE', 'parent initial surface is incomplete')
              return
            }
            const callId = 'fcp-orchestrator-holder-' + randomUUID()
            state.parentInitialCallId = callId
            state.parentCallsWithHolder = state.parentCalls
            yield* yieldToolCall(callId, 'orchestrator', { role: ROLE, prompt: holderPrompt, description: 'fcp-holder' })
            return
          }
          if (state.parentRequesterCallId === null) {
            if (!tools.includes('orchestrator')) {
              failFlow('orchestrator is not visible to the parent at the requester dispatch step')
              yield* blocked('PROBE_PARENT_SURFACE', 'orchestrator missing at requester dispatch')
              return
            }
            const callId = 'fcp-orchestrator-requester-' + randomUUID()
            state.parentRequesterCallId = callId
            state.parentCallsWithRequester = state.parentCalls
            yield* yieldToolCall(callId, 'orchestrator', { role: ROLE, prompt: requesterPrompt, description: 'fcp-requester' })
            return
          }
          // The parent has received both orchestrator results once it reaches
          // this branch: both children were still held, so both calls returned
          // their accepted background receipts rather than terminal results.
          if (state.parentCalls >= 3) parentPastRequester.resolve()
          state.partial.parentReplies = (state.partial.parentReplies ?? 0) + 1
          yield* yieldText(markers.parentReply)
          return
        }

        if (isHolder) {
          const holder = state.holder
          if (holder.id === null) {
            holder.id = sessionId
            holder.agent = liveAgents.get(sessionId) ?? agents.get(sessionId) ?? null
            if (holder.agent === null) {
              failFlow('holder child agent is not live at its first model request')
              yield* blocked('PROBE_HOLDER_AGENT', 'holder agent is not live')
              return
            }
          }
          holder.calls += 1
          call.childCall = holder.calls
          call.participant = 'holder'
          if (holder.calls === 1) {
            holder.firstTools = [...tools]
            holder.firstMessageHasTask = messagesText.includes(markers.holderTask)
            if (!holder.firstMessageHasTask) {
              failFlow('holder initial prompt marker is missing')
              yield* blocked('PROBE_HOLDER_PROMPT', 'holder prompt marker missing')
              return
            }
            if (!REQUIRED_CHILD_TOOLS.every(name => tools.includes(name))) {
              failFlow('holder is not an ordinary write child; tools=' + JSON.stringify(tools))
              yield* blocked('PROBE_HOLDER_SURFACE', 'holder lacks write/edit/read')
              return
            }
            const callId = 'fcp-holder-edit-' + randomUUID()
            holder.editCallId = callId
            yield* yieldToolCall(callId, 'edit', { file_path: sharedPath, old_string: markers.initial, new_string: markers.holderEdit })
            return
          }
          if (holder.calls === 2) {
            const outcome = recordOutcome({ callId: holder.editCallId, kind: 'edit-shared', tool: 'edit', targetPath: sharedPath }, eventsOf(holder.agent))
            holder.editOutcome = outcome
            if (!outcome.resultSeen || outcome.isError || !outcome.callSeen) {
              failFlow('holder native edit did not succeed: ' + JSON.stringify(outcome))
              yield* blocked('PROBE_HOLDER_EDIT', 'holder edit did not succeed')
              return
            }
            holder.holding = true
            holderEditDone.resolve()
            await Promise.race([holderRelease.promise, cleanupAbort.promise])
            if (state.aborted) {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_ABORTED', message: 'probe aborted while holder was held' } } }
              return
            }
            holder.released = true
            if (holder.finalIssued) failFlow('holder final answer issued twice')
            holder.finalIssued = true
            yield* yieldText(markers.holderReply)
            return
          }
          failFlow('holder made an unexpected extra model call ' + holder.calls)
          yield* blocked('PROBE_HOLDER_EXTRA', 'unexpected extra holder model call')
          return
        }

        const requester = state.requester
        if (requester.id === null) {
          requester.id = sessionId
          requester.agent = liveAgents.get(sessionId) ?? agents.get(sessionId) ?? null
          if (requester.agent === null) {
            failFlow('requester child agent is not live at its first model request')
            yield* blocked('PROBE_REQUESTER_AGENT', 'requester agent is not live')
            return
          }
        }
        requester.calls += 1
        call.childCall = requester.calls
        call.participant = 'requester'
        const requesterEvents = () => eventsOf(requester.agent)

        if (requester.calls === 1) {
          requester.firstTools = [...tools]
          requester.firstMessageHasTask = messagesText.includes(markers.requesterTask)
          if (!requester.firstMessageHasTask) {
            failFlow('requester initial prompt marker is missing')
            yield* blocked('PROBE_REQUESTER_PROMPT', 'requester prompt marker missing')
            return
          }
          if (!REQUIRED_CHILD_TOOLS.every(name => tools.includes(name))) {
            failFlow('requester is not an ordinary write child; tools=' + JSON.stringify(tools))
            yield* blocked('PROBE_REQUESTER_SURFACE', 'requester lacks write/edit/read')
            return
          }
          const entry = attempt('edit-shared-denied', 'edit', 'fcp-requester-edit-' + randomUUID(), sharedPath)
          requester.attempts.push(entry)
          yield* yieldToolCall(entry.callId, 'edit', { file_path: sharedPath, old_string: markers.holderEdit, new_string: markers.requesterStale })
          return
        }

        if (requester.calls === 2) {
          const entry = requester.attempts[0]
          const outcome = recordOutcome(entry, requesterEvents())
          call.sawDenial = outcome.isError && outcome.text.includes('same parent')
          if (!outcome.callSeen || !outcome.resultSeen || !outcome.isError) {
            failFlow('requester shared-target edit was not denied by the runtime guard: ' + JSON.stringify(outcome))
          }
          const next = attempt('write-shared-denied', 'write', 'fcp-requester-write-' + randomUUID(), sharedPath)
          requester.attempts.push(next)
          yield* yieldToolCall(next.callId, 'write', { file_path: sharedPath, content: markers.requesterEarly + '\nsecret=' + markers.secret + '\n' })
          return
        }

        if (requester.calls === 3) {
          const entry = requester.attempts[1]
          const outcome = recordOutcome(entry, requesterEvents())
          call.sawDenial = outcome.isError && outcome.text.includes('same parent')
          if (!outcome.callSeen || !outcome.resultSeen || !outcome.isError) {
            failFlow('requester shared-target write was not denied by the runtime guard: ' + JSON.stringify(outcome))
          }
          const next = attempt('write-unrelated-allowed', 'write', 'fcp-requester-unrelated-' + randomUUID(), unrelatedPath)
          requester.attempts.push(next)
          yield* yieldToolCall(next.callId, 'write', { file_path: unrelatedPath, content: unrelatedContent })
          return
        }

        if (requester.calls === 4) {
          const entry = requester.attempts[2]
          const outcome = recordOutcome(entry, requesterEvents())
          if (!outcome.callSeen || !outcome.resultSeen || outcome.isError) {
            failFlow('requester unrelated-target write was not allowed: ' + JSON.stringify(outcome))
          }
          requester.holding = true
          requesterAttemptsDone.resolve()
          await Promise.race([requesterRelease.promise, cleanupAbort.promise])
          if (state.aborted) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_ABORTED', message: 'probe aborted while requester was held' } } }
            return
          }
          requester.released = true
          requester.resumed = true
          const next = attempt('read-shared-after-release', 'read', 'fcp-requester-read-' + randomUUID(), sharedPath)
          requester.attempts.push(next)
          yield* yieldToolCall(next.callId, 'read', { file_path: sharedPath })
          return
        }

        if (requester.calls === 5) {
          const entry = requester.attempts[3]
          const outcome = recordOutcome(entry, requesterEvents())
          requester.readSawHolderContent = outcome.isError === false && outcome.resultSeen && outcome.text.includes(markers.holderEdit) && outcome.text.includes(markers.secret)
          if (!outcome.callSeen || !outcome.resultSeen || outcome.isError) {
            failFlow('requester manual re-read after release did not succeed: ' + JSON.stringify(outcome))
          }
          if (!requester.readSawHolderContent) {
            failFlow('requester manual re-read did not observe the holder content')
          }
          const next = attempt('write-shared-after-release', 'write', 'fcp-requester-final-write-' + randomUUID(), sharedPath)
          requester.attempts.push(next)
          yield* yieldToolCall(next.callId, 'write', { file_path: sharedPath, content: requesterFinalContent })
          return
        }

        if (requester.calls === 6) {
          const entry = requester.attempts[4]
          const outcome = recordOutcome(entry, requesterEvents())
          if (!outcome.callSeen || !outcome.resultSeen || outcome.isError) {
            failFlow('requester final write after manual re-read did not succeed: ' + JSON.stringify(outcome))
          }
          if (requester.finalIssued) failFlow('requester final answer issued twice')
          requester.finalIssued = true
          yield* yieldText(markers.requesterReply)
          return
        }

        failFlow('requester made an unexpected extra model call ' + requester.calls)
        yield* blocked('PROBE_REQUESTER_EXTRA', 'unexpected extra requester model call')
      }
    })()
    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], adapter)
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined

    parentSessionId = 'fcp-parent-' + randomUUID()
    state.parentSessionId = parentSessionId
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'file-coordination probe parent creation')
    parent = parentHandle.agent

    offCreated = ctx.on('agent/created', (payload) => {
      const candidate = payload?.agent
      if (candidate === null || typeof candidate !== 'object') return
      const header = candidate.session?.header
      if (header?.parentSession !== parentSessionId) return
      const childId = candidate.session?.id
      if (typeof childId !== 'string') return
      liveAgents.set(childId, candidate)
      state.partial.childrenCreated = [...(state.partial.childrenCreated ?? []), {
        id: childId, parentSession: header.parentSession ?? null, origin: header.origin ?? null,
      }]
    })
    offStart = ctx.on('subagent/start', (info) => {
      if (info === null || typeof info !== 'object' || info.parentSessionId !== parentSessionId) return
      rawStarts.push({ id: info.id ?? info.childId ?? null, parentSessionId: info.parentSessionId ?? null, local: info.local ?? null, provider: info.provider ?? null })
    })
    offEnd = ctx.on('subagent/end', (info) => {
      if (info === null || typeof info !== 'object' || info.parentSessionId !== parentSessionId) return
      rawEnds.push({ id: info.id ?? info.childId ?? null, parentSessionId: info.parentSessionId ?? null, stopReason: info.stopReason ?? null })
    })
    offInbox = ctx.on('agent/inbox/inserted', (payload) => {
      const message = payload?.message
      if (message === null || typeof message !== 'object' || payload?.agent?.id !== parentSessionId) return
      const text = contentText(message.content)
      parentInbox.push({ id: message.id ?? null, source: message.source ?? null, text })
      if (isConflictNotice(message.source, text)) noticeObserved.resolve()
    })
    // Observe committed parent session messages globally; scope-filtered
    // dispatch would otherwise hide another session's events from this root.
    offSession = ctx.on('session/event', (session, event) => {
      if (session?.id !== parentSessionId || event?.type !== 'user/message') return
      const source = event.data?.source ?? null
      const text = contentText(event.data?.content)
      const record = { seq: event.seq ?? null, messageId: event.data?.id ?? null, source, text }
      parentCommitted.push(record)
      if (isConflictNotice(source, text)) {
        parentConflictNotices.push(record)
        noticeObserved.resolve()
        return
      }
      if (source?.kind === 'subagent-settled' && typeof source.senderSessionId === 'string') {
        if (source.senderSessionId === state.holder.id && text.includes(markers.holderReply)) {
          settlements.holder = record
          holderSettled.resolve()
        } else if (source.senderSessionId === state.requester.id && text.includes(markers.requesterReply)) {
          settlements.requester = record
          requesterSettled.resolve()
        }
      }
    }, { global: true })

    parent.followup(createUserMessage({
      content: [{ type: 'text', text: parentPrompt }],
      source: { kind: 'user' },
    }))

    const control = (async () => {
      await requesterAttemptsDone.promise
      // Snapshot real bytes immediately after the requester's scripted shared
      // write was denied and its unrelated write finished. The holder is still
      // held here, so this is the pre-release, pre-final-write file state.
      try {
        state.partial.sharedAfterDeniedAttempts = readFileSync(sharedPath, 'utf8')
        state.partial.unrelatedAfterWrite = readFileSync(unrelatedPath, 'utf8')
      } catch (error) {
        failFlow('could not snapshot probe temp files after denied attempts: ' + errorMessage(error))
      }
      await Promise.race([parentPastRequester.promise, failureSignal.promise])
      await Promise.race([noticeObserved.promise, failureSignal.promise])
      // Both children must still be live and running at the release boundary.
      const holderAgent = liveAgents.get(state.holder.id) ?? agents.get(state.holder.id)
      const requesterAgent = liveAgents.get(state.requester.id) ?? agents.get(state.requester.id)
      state.partial.holderStatusBeforeRelease = holderAgent?.status ?? null
      state.partial.requesterStatusBeforeRelease = requesterAgent?.status ?? null
      if (state.partial.holderStatusBeforeRelease !== 'running') {
        failFlow('holder was not live/running before release; status=' + JSON.stringify(state.partial.holderStatusBeforeRelease))
      }
      if (state.partial.requesterStatusBeforeRelease !== 'running') {
        failFlow('requester was not live/running before release; status=' + JSON.stringify(state.partial.requesterStatusBeforeRelease))
      }
      if (state.holder.id === null || state.requester.id === null || state.holder.id === state.requester.id) {
        failFlow('two distinct live child ids were not established')
      }
      holderRelease.resolve()
      await Promise.race([holderSettled.promise, failureSignal.promise])
      state.partial.holderStatusAfterRelease = (liveAgents.get(state.holder.id) ?? agents.get(state.holder.id))?.status ?? null
      requesterRelease.resolve()
      await Promise.race([requesterSettled.promise, failureSignal.promise])
      state.partial.requesterStatusAfterRelease = (liveAgents.get(state.requester.id) ?? agents.get(state.requester.id))?.status ?? null
    })()
    control.catch(() => {})
    try {
      await withTimeout(Promise.race([control, failureSignal.promise]), FLOW_TIMEOUT_MS, 'file-coordination probe flow')
      await withTimeout(parent.whenIdle(), IDLE_TIMEOUT_MS, 'file-coordination probe parent idle')
    } catch (error) {
      failures.push('file-coordination probe flow: ' + errorMessage(error))
    } finally {
      state.aborted = true
      cleanupAbort.resolve()
      holderRelease.resolve()
      requesterRelease.resolve()
    }

    const holderAgent = state.holder.id === null ? undefined : (liveAgents.get(state.holder.id) ?? agents.get(state.holder.id))
    const requesterAgent = state.requester.id === null ? undefined : (liveAgents.get(state.requester.id) ?? agents.get(state.requester.id))
    const holderEvents = eventsOf(holderAgent)
    const requesterEvents = eventsOf(requesterAgent)
    const parentEvents = eventsOf(parent)
    const holderTool = state.holder.editCallId === null ? null : {
      callSeen: matchingCall(holderEvents, state.holder.editCallId) !== undefined,
      outcome: state.holder.editOutcome,
    }
    const requesterTools = state.requester.attempts.map(entry => ({
      kind: entry.kind, tool: entry.tool, target: entry.targetPath, callId: entry.callId,
      callSeen: matchingCall(requesterEvents, entry.callId) !== undefined,
      outcome: entry.outcome ?? null,
    }))
    const orchestratorResult = (callId) => {
      const event = callId === null ? undefined : matchingResult(parentEvents, callId)
      if (event === undefined) return { seen: false, isError: null, text: '' }
      return { seen: true, isError: event.data?.message?.isError === true, text: eventText(event).slice(0, 1200) }
    }
    const sharedAfterDenied = state.partial.sharedAfterDeniedAttempts
    const unrelatedAfterDenied = state.partial.unrelatedAfterWrite
    // After the full flow, read final contents for the report. In a failed
    // early-flow case these may still show the last proven state.
    const finalShared = (() => { try { return readFileSync(sharedPath, 'utf8') } catch (error) { return 'READ_ERROR: ' + errorMessage(error) } })()
    const finalUnrelated = (() => { try { return readFileSync(unrelatedPath, 'utf8') } catch (error) { return 'READ_ERROR: ' + errorMessage(error) } })()

    // Structural checks: two live ordinary write children, created by the
    // host's real subagent infrastructure under this one parent.
    const holderId = state.holder.id
    const requesterId = state.requester.id
    expect(typeof holderId === 'string' && holderId.length > 0, 'holder child was never started')
    expect(typeof requesterId === 'string' && requesterId.length > 0, 'requester child was never started')
    expect(holderId !== requesterId, 'holder and requester are not distinct children')
    expect((state.partial.childrenCreated ?? []).filter(child => child.parentSession === parentSessionId).length === 2,
      'parent did not create exactly two real children: ' + JSON.stringify(state.partial.childrenCreated ?? []))
    expect(state.partial.childrenCreated?.every(child => child.origin === 'subagent'), 'created children do not identify subagent origin')
    expect(rawStarts.filter(event => event.id === holderId || event.id === requesterId).length === 2,
      'host subagent/start evidence is missing for the two children: ' + JSON.stringify(rawStarts))
    expect(rawEnds.filter(event => event.id === holderId && event.stopReason === 'completed').length === 1,
      'holder did not complete: ' + JSON.stringify(rawEnds))
    expect(rawEnds.filter(event => event.id === requesterId && event.stopReason === 'completed').length === 1,
      'requester did not complete: ' + JSON.stringify(rawEnds))
    for (const [label, childState] of [['holder', state.holder], ['requester', state.requester]]) {
      expect(childState.firstMessageHasTask === true, label + ' did not receive its own initial prompt marker')
      expect(REQUIRED_CHILD_TOOLS.every(name => childState.firstTools.includes(name)),
        label + ' child model surface lacks native write/edit/read: ' + JSON.stringify(childState.firstTools))
      expect(!FORBIDDEN_CHILD_TOOLS.some(name => childState.firstTools.includes(name)),
        label + ' child unexpectedly exposes delegation/transport tools: ' + JSON.stringify(childState.firstTools))
      expect(childState.firstTools.includes(REPORT_TOOL), label + ' ordinary specialist lacks ' + REPORT_TOOL)
      expect(childState.calls === (label === 'holder' ? 2 : 6), label + ' model call count was ' + childState.calls)
    }
    expect(state.holder.firstTools.length > 0 && state.requester.firstTools.length > 0, 'child tool surfaces were not observed')
    expect(state.requester.firstTools.includes('edit') && state.requester.firstTools.includes('write'), 'requester does not expose both edit and write')

    // The two real orchestrator calls returned non-error receipts while their
    // children were still held, and each call was answered by the mock parent.
    const holderReceipt = orchestratorResult(state.parentInitialCallId)
    const requesterReceipt = orchestratorResult(state.parentRequesterCallId)
    expect(holderReceipt.seen && holderReceipt.isError === false, 'holder orchestrator call did not return a non-error result: ' + JSON.stringify(holderReceipt))
    expect(requesterReceipt.seen && requesterReceipt.isError === false, 'requester orchestrator call did not return a non-error result: ' + JSON.stringify(requesterReceipt))
    expect(/accepted/i.test(holderReceipt.text), 'holder orchestrator receipt was not an accepted background receipt: ' + holderReceipt.text.slice(0, 400))
    expect(/accepted/i.test(requesterReceipt.text), 'requester orchestrator receipt was not an accepted background receipt: ' + requesterReceipt.text.slice(0, 400))
    expect(state.parentCalls >= 3, 'parent model did not get past its two orchestrator calls; calls=' + state.parentCalls)

    // Real native tool outcomes, in order.
    expect(holderTool?.callSeen === true && holderTool?.outcome?.isError === false,
      'holder real edit call/result evidence is missing or failed: ' + JSON.stringify(holderTool))
    expect(requesterTools.length === 5, 'requester did not make exactly the five scripted tool calls')
    const [deniedEdit, deniedWrite, allowedUnrelated, manualRead, finalWrite] = requesterTools
    for (const [label, entry] of [['shared edit', deniedEdit], ['shared write', deniedWrite]]) {
      expect(entry?.callSeen === true && entry?.outcome?.resultSeen === true, 'requester ' + label + ' call/result evidence missing')
      expect(entry?.outcome?.isError === true, 'requester ' + label + ' was not denied: ' + JSON.stringify(entry?.outcome))
      expect(entry?.outcome?.text?.includes('same parent') === true, 'requester ' + label + ' denial is not the same-parent file-conflict denial: ' + (entry?.outcome?.text ?? '').slice(0, 500))
      expect(entry?.outcome?.text?.includes(pathBasename(sharedPath)) === true, 'requester ' + label + ' denial did not name the shared target')
      expect(entry?.outcome?.text?.includes('re-read') === true, 'requester ' + label + ' denial lacks the manual re-read guidance marker')
    }
    expect(allowedUnrelated?.callSeen === true && allowedUnrelated?.outcome?.resultSeen === true && allowedUnrelated?.outcome?.isError === false,
      'requester unrelated native write did not succeed: ' + JSON.stringify(allowedUnrelated?.outcome))
    expect(manualRead?.tool === 'read' && manualRead?.callSeen === true && manualRead?.outcome?.isError === false,
      'requester did not manually re-read the shared target after release: ' + JSON.stringify(manualRead?.outcome))
    expect(manualRead?.outcome?.text?.includes(markers.holderEdit) === true && manualRead?.outcome?.text?.includes(markers.secret) === true,
      'manual re-read did not contain the holder content: ' + (manualRead?.outcome?.text ?? '').slice(0, 500))
    expect(finalWrite?.tool === 'write' && finalWrite?.callSeen === true && finalWrite?.outcome?.isError === false,
      'requester final native write after manual re-read did not succeed: ' + JSON.stringify(finalWrite?.outcome))
    expect(state.requester.readSawHolderContent === true, 'requester model did not see the holder content in its fresh read result')
    expect(requesterTools.map(entry => entry.kind).join(',') === 'edit-shared-denied,write-shared-denied,write-unrelated-allowed,read-shared-after-release,write-shared-after-release',
      'requester tool operation order changed: ' + JSON.stringify(requesterTools.map(entry => entry.kind)))
    const finalWriteIndex = requesterEvents.findIndex(event => event.type === 'tool/call' && (event.data?.callId === finalWrite?.callId || event.data?.id === finalWrite?.callId))
    const readIndex = requesterEvents.findIndex(event => event.type === 'tool/call' && (event.data?.callId === manualRead?.callId || event.data?.id === manualRead?.callId))
    expect(readIndex !== -1 && finalWriteIndex !== -1 && readIndex < finalWriteIndex,
      'requester did not re-read before its final write in the host session event order')
    expect(state.requester.released === true && state.requester.resumed === true && state.requester.readSawHolderContent === true && state.requester.finalIssued === true,
      'requester release/re-read/final sequence did not complete')

    // File-state checks prove the denied calls did not mutate the target and
    // that the unrelated target stayed writable. The holder was still active
    // when these snapshots were taken (before release).
    expect(state.holder.holding === true && state.holder.released === true, 'holder was not held then released')
    expect(state.requester.holding === true && state.requester.released === true, 'requester was not held then released')
    expect(sharedAfterDenied === holderContent, 'shared target changed during the denied requester attempts: ' + JSON.stringify(sharedAfterDenied))
    expect(unrelatedAfterDenied === unrelatedContent, 'unrelated target content differs before release: ' + JSON.stringify(unrelatedAfterDenied))
    const physicalSharedPath = (() => { try { return realpathSync.native(sharedPath) } catch (error) { return 'READ_ERROR: ' + errorMessage(error) } })()
    expect(state.partial.holderStatusBeforeRelease === 'running', 'holder was not live/running when requester was denied')
    expect(state.partial.requesterStatusBeforeRelease === 'running', 'requester was not live/running during its denied attempts')
    expect(finalShared === requesterFinalContent, 'shared target final content is not the requester final write: ' + JSON.stringify(finalShared))
    expect(finalUnrelated === unrelatedContent, 'unrelated target final content differs: ' + JSON.stringify(finalUnrelated))

    // Release evidence: the holder settled (task finished and lease released)
    // before the requester was allowed to resume.
    expect(state.holder.released === true && settlements.holder !== null,
      'holder completion did not produce its parent subagent-settled notice before requester release')
    expect(state.requester.released === true && settlements.requester !== null,
      'requester completion did not produce its parent subagent-settled notice')
    expect(settlements.holder !== null && settlements.requester !== null
      && (settlements.holder.seq ?? 0) < (settlements.requester.seq ?? Number.MAX_SAFE_INTEGER),
      'holder settlement did not precede requester settlement')
    expect(state.partial.holderStatusAfterRelease !== 'running', 'holder was still running after its settlement notice')
    expect(state.partial.requesterStatusAfterRelease !== 'running', 'requester was still running after its settlement notice')

    // Verified parent notice: committed in the real parent session, observed
    // by the parent model on a later request, metadata-only.
    expect(parentConflictNotices.length === 1,
      'expected exactly one deduplicated conflict notice at the verified parent, saw ' + parentConflictNotices.length + ': ' + JSON.stringify(parentConflictNotices.map(record => ({ seq: record.seq, source: record.source, text: record.text.slice(0, 300) }))))
    const notice = parentConflictNotices[0] ?? null
    const noticeText = notice?.text ?? ''
    const noticeSource = notice?.source ?? null
    const noticeFields = parseNoticeFields(noticeText)
    expect(state.parentModelSawConflict === true && state.parentConflictModelCall !== null,
      'the parent model never observed the conflict marker in a subsequent request')
    if (notice !== null) {
      expect(noticeSource?.kind === 'agent-message' && noticeSource?.form === 'relay' && noticeSource?.reportKind === 'file_conflict',
        'parent notice source markers differ from the relayed file_conflict contract: ' + JSON.stringify(noticeSource))
      expect(noticeSource?.senderSessionId === requesterId,
        'parent notice senderSessionId is not the requesting child: ' + JSON.stringify(noticeSource?.senderSessionId))
      expect(noticeSource?.senderRole === ROLE, 'parent notice senderRole is not the requesting child role: ' + JSON.stringify(noticeSource?.senderRole))
      expect(noticeText.includes('File conflict:'), 'parent notice lacks the File conflict marker')
      expect(noticeFields.Child === requesterId, 'parent notice Child field is not the requesting child: ' + JSON.stringify(noticeFields.Child))
      expect(noticeFields.Role === ROLE, 'parent notice Role field is not the requesting child role: ' + JSON.stringify(noticeFields.Role))
      expect(typeof noticeFields.Task === 'string' && noticeFields.Task.length > 0, 'parent notice lacks the requesting task metadata')
      expect(noticeFields.Tool === 'edit', 'parent notice Tool field is not the denied native edit: ' + JSON.stringify(noticeFields.Tool))
      expect(samePath(noticeFields.Path ?? '', sharedPath), 'parent notice Path field is not the shared target: ' + JSON.stringify(noticeFields.Path))
      expect(typeof noticeFields['Owner task'] === 'string' && noticeFields['Owner task'].length > 0,
        'same-parent notice lacks Owner task metadata: ' + JSON.stringify(noticeFields['Owner task']))
      expect(noticeFields['Owner child'] === holderId,
        'same-parent notice Owner child is not the holder: ' + JSON.stringify(noticeFields['Owner child']))
      const serializedNotice = JSON.stringify({ text: noticeText, source: noticeSource })
      for (const [label, value] of [
        ['file secret', markers.secret], ['initial file content', markers.initial], ['holder content', markers.holderEdit],
        ['rejected stale edit content', markers.requesterStale], ['rejected early write content', markers.requesterEarly],
        ['final requester content', markers.requesterFinal], ['unrelated target content', markers.unrelated],
      ]) {
        expect(!serializedNotice.includes(value), 'parent notice leaked ' + label)
      }
      expect(!serializedNotice.includes(holderPrompt) && !serializedNotice.includes(requesterPrompt) && !serializedNotice.includes(parentPrompt),
        'parent notice leaked a child task prompt')
    }
    expect(parentInbox.filter(entry => isConflictNotice(entry.source, entry.text)).length <= 1, 'conflict notice was delivered to the parent inbox more than once')
    // Non-local providers must never pass. Auxiliary mock-provider requests
    // (for example a purpose-tagged host helper) are intentionally blocked
    // off the agent loop and are recorded above; they are not child calls.
    expect(guard.blockedNonLocal === 0, 'probe guard blocked a non-local model request: ' + JSON.stringify(guard))
    expect(guard.allowed >= 13, 'probe guard allowed fewer agent-loop calls than the scripted parent/child steps: ' + JSON.stringify(guard))
    expect(state.modelCalls.every(call => call.sessionId === parentSessionId || call.sessionId === holderId || call.sessionId === requesterId),
      'a model request was routed to an unexpected session')
    expect(state.modelCalls.filter(call => call.participant === 'holder').length === 2
      && state.modelCalls.filter(call => call.participant === 'requester').length === 6,
    'adapter model call participant counts differ from the scripted sequence')

    report = {
      probe: 'file-conflict',
      execution: 'two real fixer child agents through mounted orchestrator and host tool pipeline; in-memory mock model only',
      parent: parentSessionId,
      children: {
        holder: { id: holderId, role: ROLE, statusBeforeRelease: state.partial.holderStatusBeforeRelease, statusAfterRelease: state.partial.holderStatusAfterRelease, tools: state.holder.firstTools, modelCalls: state.holder.calls },
        requester: { id: requesterId, role: ROLE, statusBeforeRelease: state.partial.requesterStatusBeforeRelease, statusAfterRelease: state.partial.requesterStatusAfterRelease, tools: state.requester.firstTools, modelCalls: state.requester.calls },
      },
      paths: { shared: sharedPath, physicalShared: physicalSharedPath, unrelated: unrelatedPath, withinSmokeWorkspace: resolve(sharedPath).startsWith(resolve(process.cwd())) && resolve(unrelatedPath).startsWith(resolve(process.cwd())) },
      markers: { parentTask: markers.parentTask, holderTask: markers.holderTask, requesterTask: markers.requesterTask, sharedTargetBasename: SHARED_BASENAME },
      release: {
        holderHeldThenReleased: state.holder.holding && state.holder.released,
        holderSettlementSeq: settlements.holder?.seq ?? null,
        holderSettlementBeforeRequesterRelease: settlements.holder !== null && state.requester.released === true,
        requesterHeldThenReleased: state.requester.holding && state.requester.released,
        requesterSettlementSeq: settlements.requester?.seq ?? null,
      },
      outcomes: {
        holder: holderTool,
        requester: requesterTools.map(entry => ({
          kind: entry.kind, tool: entry.tool, target: entry.target, callSeen: entry.callSeen,
          resultSeen: entry.outcome?.resultSeen ?? false, isError: entry.outcome?.isError ?? null,
          text: entry.outcome?.text ?? '',
        })),
      },
      fileStates: {
        initial: initialContent,
        holderContent,
        sharedAfterDeniedAttemptsWhileHolderLive: sharedAfterDenied,
        unrelatedAfterWrite: unrelatedAfterDenied,
        sharedFinal: finalShared,
        unrelatedFinal: finalUnrelated,
        requesterManualReadObservedHolderContent: state.requester.readSawHolderContent,
      },
      orchestratorReceipts: {
        holder: holderReceipt,
        requester: requesterReceipt,
        parentModelCalls: state.parentCalls,
        parentPastRequesterDispatchAtCall: state.parentCallsWithRequester ?? null,
      },
      notice: {
        count: parentConflictNotices.length,
        seenByParentModel: state.parentModelSawConflict,
        parentModelCallIndex: state.parentConflictModelCall,
        parentInboxConflictCount: parentInbox.filter(entry => isConflictNotice(entry.source, entry.text)).length,
        record: notice === null ? null : { seq: notice.seq, messageId: notice.messageId, source: notice.source, fields: noticeFields, text: notice.text.slice(0, 1200) },
        metadataOnlyChecked: notice !== null,
      },
      parentInbox: parentInbox.map(entry => ({ id: entry.id, sourceKind: entry.source?.kind ?? null, reportKind: entry.source?.reportKind ?? null, text: entry.text.slice(0, 300) })),
      lifecycle: { starts: rawStarts, ends: rawEnds, childCreated: state.partial.childrenCreated ?? [] },
      guard,
    }
  } catch (error) {
    failures.push('probe-file-conflict: ' + errorMessage(error))
  } finally {
    state.aborted = true
    try { cleanupAbort.resolve() } catch {}
    try { holderRelease.resolve() } catch {}
    try { requesterRelease.resolve() } catch {}
    for (const [name, dispose] of [['created', offCreated], ['start', offStart], ['end', offEnd], ['inbox', offInbox], ['session', offSession], ['guard', offGuard]]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push('file-coordination probe ' + name + ' listener cleanup: ' + errorMessage(error)) }
    }
    if (parentHandle !== undefined) {
      try { await withTimeout(parentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'file-coordination probe parent dispose') }
      catch (error) { failures.push('file-coordination probe parent dispose: ' + errorMessage(error)) }
    }
    if (typeof disposeAdapter === 'function') {
      try { disposeAdapter() } catch (error) { failures.push('file-coordination probe adapter cleanup: ' + errorMessage(error)) }
    }
  }

  if (report !== null) return { ...report, pass: failures.length === 0, failures }
  return {
    pass: failures.length === 0,
    probe: 'file-conflict',
    parent: state.parentSessionId ?? null,
    children: { holder: state.holder.id, requester: state.requester.id },
    failures,
    partial: state.partial,
    modelCalls: state.modelCalls,
  }
}
