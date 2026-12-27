
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { derivesFromOwnedDefinition } from './ptc-surface.js'
import { PTC_TRANSPORT_TOOL_NAMES, SLIM_AUTO_ORCHESTRATOR_TOOL_NAME } from './tool-names.js'

export const DELEGATION_FEEDBACK_CONTEXT_NAME = 'auto-slim:delegation-feedback'

export const DELEGATION_FEEDBACK_NOTICE_PREFIX = 'Auto Slim runtime feedback:'

export const DELEGATION_FEEDBACK_REPEAT_PREFIX = 'Auto Slim runtime advisory:'

export const DELEGATION_FEEDBACK_REPEAT_THRESHOLD = 3

export const DELEGATION_FEEDBACK_LIMITS = Object.freeze({
  maxDepth: 10,
  maxNodes: 256,
  maxBytes: 8192,
})

const PTC_NAMES = new Set(PTC_TRANSPORT_TOOL_NAMES)
const APPROVAL_CODES = new Set(['APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE'])
const PRE_ENTRY_CODES = new Set(['INVALID_ARGS', ...APPROVAL_CODES])
const NOT_ENTERED_SENTENCE =
  'That particular call did not enter the Auto Slim plugin and started no Auto Slim task.'

const REPEAT_WARNING =
  `${DELEGATION_FEEDBACK_REPEAT_PREFIX} the same Auto Slim call has returned the same deterministic invalid result `
  + `${DELEGATION_FEEDBACK_REPEAT_THRESHOLD} consecutive times. Stop resending it unchanged. `
  + 'Follow the `field` and `nextAction` guidance, or the schema validation details, in the original tool response, '
  + 'and change the request before calling again. This notice is advisory only: no call was blocked, cached, or replaced.'

function placeholderField(name, args, value) {
  if (name !== SLIM_AUTO_ORCHESTRATOR_TOOL_NAME || !objectLike(args)) return null
  if (value.field === 'childId' && (
    (typeof args.childId === 'string' && args.childId.trim() === '')
    || (args.childId === undefined && (args.intent === 'append' || args.intent === 'continue'))
  )) return value.field
  if (value.field === 'pipeline' && Array.isArray(args.pipeline) && args.pipeline.length === 0) return value.field
  return null
}

function placeholderNotice(field) {
  return DELEGATION_FEEDBACK_REPEAT_PREFIX + ' the recent ' + SLIM_AUTO_ORCHESTRATOR_TOOL_NAME + ' call was refused for `' + field + '` before delegation. '
    + 'Do not resend the same invalid input, even with a rewritten prompt. Follow the original field and nextAction. '
    + 'For an ordinary first dispatch, omit unused childId and pipeline; for explicit append or continue, keep the intent and use the verified childId.'
}

function objectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

function preEntryNotice(name, code) {
  const call = `the recent \`${name}\` call`
  if (code === 'INVALID_ARGS') {
    return `${DELEGATION_FEEDBACK_NOTICE_PREFIX} ${call} failed host input-schema validation (\`INVALID_ARGS\`) `
      + `before the Auto Slim tool body ran. ${NOT_ENTERED_SENTENCE} Do not resend it unchanged; `
      + 'correct the arguments using the validation details in the original tool response.'
  }
  if (code === 'APPROVAL_REJECTED') {
    return `${DELEGATION_FEEDBACK_NOTICE_PREFIX} ${call} was denied by host approval handling (\`APPROVAL_REJECTED\`) `
      + `before the Auto Slim tool body ran. ${NOT_ENTERED_SENTENCE} Do not resend it unchanged unless the approval state has actually changed.`
  }
  if (code === 'APPROVAL_CANCELLED') {
    return `${DELEGATION_FEEDBACK_NOTICE_PREFIX} ${call} was cancelled by host approval handling (\`APPROVAL_CANCELLED\`) `
      + `before the Auto Slim tool body ran. ${NOT_ENTERED_SENTENCE} Do not resend it unchanged.`
  }
  if (code === 'APPROVAL_UNAVAILABLE') {
    return `${DELEGATION_FEEDBACK_NOTICE_PREFIX} ${call} could not obtain host approval handling (\`APPROVAL_UNAVAILABLE\`) `
      + `before the Auto Slim tool body ran. ${NOT_ENTERED_SENTENCE} Do not resend it unchanged unless approval support becomes available.`
  }
  return `${DELEGATION_FEEDBACK_NOTICE_PREFIX} ${call} returned an error before the Auto Slim tool body ran. `
    + 'No allowlisted structured schema or approval code was recorded, so the cause is unclassified. '
    + `${NOT_ENTERED_SENTENCE} Do not resend it unchanged; check whether the relevant state has changed before trying again.`
}

function hasStructuredInvalidIdentity(value) {
  try {
    if (!objectLike(value) || Array.isArray(value)) return false
    return typeof value.field === 'string' && value.field !== ''
      && typeof value.nextAction === 'string' && value.nextAction !== ''
  } catch {
    return false
  }
}

function fingerprintInvalid(name, exec, functionalResult) {
  const limit = DELEGATION_FEEDBACK_LIMITS
  const hash = createHash('sha256')
  const ancestors = new Set()
  let nodes = 0
  let bytes = 0
  const OVER = Symbol('over-limit')

  function token(text) {
    bytes += Buffer.byteLength(text, 'utf8')
    if (bytes > limit.maxBytes) throw OVER
    hash.update(text)
  }

  function writeString(text) {
    if (text.length > limit.maxBytes - bytes) throw OVER
    token(JSON.stringify(text))
  }

  function writeValue(value, depth) {
    nodes += 1
    if (nodes > limit.maxNodes || depth > limit.maxDepth) throw OVER
    if (value === null) { token('null'); return }
    if (value === undefined) { token('undefined'); return }
    const kind = typeof value
    if (kind === 'string') { writeString(value); return }
    if (kind === 'number') {
      token(Number.isFinite(value) ? JSON.stringify(value) : `number:${String(value)}`)
      return
    }
    if (kind === 'boolean') { token(value ? 'true' : 'false'); return }
    if (kind !== 'object') throw OVER
    if (ancestors.has(value)) throw OVER
    ancestors.add(value)
    if (Array.isArray(value)) {
      token('[')
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) token(',')
        writeValue(value[index], depth + 1)
      }
      token(']')
    } else {
      const keys = Object.keys(value).sort()
      token('{')
      for (let index = 0; index < keys.length; index += 1) {
        if (index > 0) token(',')
        writeString(keys[index])
        token(':')
        writeValue(value[keys[index]], depth + 1)
      }
      token('}')
    }
    ancestors.delete(value)
  }

  function classifyText(text) {
    if (text.length > limit.maxBytes - bytes) throw OVER
    return text.trim() === '' ? 'blank' : 'text'
  }

  function writePromptShape(value) {
    if (typeof value === 'string') {
      token(classifyText(value) === 'blank' ? '"prompt:blank"' : '"prompt:text"')
      return
    }
    if (value === undefined) { token('"prompt:undefined"'); return }
    if (value === null) { token('"prompt:null"'); return }
    const kind = typeof value
    if (kind === 'object') token(Array.isArray(value) ? '"prompt:array"' : '"prompt:object"')
    else token(`"prompt:${kind}"`)
  }

  function writeShape(value, depth, key) {
    nodes += 1
    if (nodes > limit.maxNodes || depth > limit.maxDepth) throw OVER
    if (key === 'prompt') { writePromptShape(value); return }
    if (value === null) { token('null'); return }
    if (value === undefined) { token('undefined'); return }
    const kind = typeof value
    if (kind === 'string') {
      token(classifyText(value) === 'blank' ? '"shape:blank"' : '"shape:text"')
      return
    }
    if (kind === 'number') { token('shape:number'); return }
    if (kind === 'boolean') { token(value ? 'true' : 'false'); return }
    if (kind !== 'object') { token(`shape:${kind}`); return }
    if (ancestors.has(value)) throw OVER
    ancestors.add(value)
    if (Array.isArray(value)) {
      token('[')
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) token(',')
        writeShape(value[index], depth + 1)
      }
      token(']')
    } else {
      const keys = Object.keys(value).sort()
      token('{')
      for (let index = 0; index < keys.length; index += 1) {
        if (index > 0) token(',')
        writeString(keys[index])
        token(':')
        writeShape(value[keys[index]], depth + 1, keys[index])
      }
      token('}')
    }
    ancestors.delete(value)
  }

  function writeIntent(intent) {
    if (typeof intent === 'string') { writeString(intent); return }
    if (intent === undefined) { token('intent:undefined'); return }
    if (intent === null) { token('intent:null'); return }
    if (objectLike(intent)) { token(Array.isArray(intent) ? 'intent:array' : 'intent:object'); return }
    token(`intent:${typeof intent}`)
  }

  try {
    let args
    try {
      args = exec.arguments
    } catch {
      return undefined
    }
    const value = functionalResult.kind === 'internal-invalid' ? functionalResult.value : undefined
    if (hasStructuredInvalidIdentity(value)) {
      const intent = objectLike(args) ? args.intent : undefined
      token('dsh-auto-slim/delegation-feedback/invalid/projected/v1\n')
      writeString(name)
      token('\n')
      writeString(value.field)
      token('\n')
      writeValue(value.message, 0)
      token('\n')
      writeString(value.nextAction)
      token('\n')
      writeIntent(intent)
      token('\n')
      writeShape(args, 0)
      token('\n')
      writeValue(functionalResult.rendered, 0)
      return hash.digest('hex')
    }
    token('dsh-auto-slim/delegation-feedback/invalid/v2\n')
    writeValue(name, 0)
    token('\n')
    writeValue(args, 0)
    token('\n')
    writeValue(functionalResult, 0)
    return hash.digest('hex')
  } catch {
    return undefined
  }
}

function normalizeOwned(raw) {
  const owned = []
  let list
  try {
    list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]
  } catch {
    return owned
  }
  for (let index = 0; index < list.length; index += 1) {
    try {
      const item = list[index]
      if (!objectLike(item)) continue
      let definition = item.definition
      if (!objectLike(definition)) definition = item
      if (!objectLike(definition)) continue
      let name = typeof item.name === 'string' ? item.name : undefined
      if (name === undefined) {
        const declared = definition.name
        if (typeof declared === 'string') name = declared
      }
      if (typeof name !== 'string' || name === '' || PTC_NAMES.has(name)) continue
      const declared = definition.name
      if (typeof declared === 'string' && declared !== '' && declared !== name) continue
      owned.push({ name, definition })
    } catch {
    }
  }
  return owned
}

function structuredErrorCode(result) {
  try {
    if (result === null || typeof result !== 'object' || result.isError !== true) return undefined
    const info = result.error?.info
    if (info === null || typeof info !== 'object') return undefined
    return typeof info.code === 'string' ? info.code : undefined
  } catch {
    return undefined
  }
}

function isGenuineHumanMessage(message) {
  try {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return false
    if (message.role !== undefined && message.role !== 'user') return false
    const source = message.source
    if (source === null || typeof source !== 'object') return false
    if (source.kind !== 'user') return false
    if (source.form !== undefined) return false
    return Array.isArray(message.content)
  } catch {
    return false
  }
}

function renderedTextOf(result) {
  try {
    const content = result.content
    if (!Array.isArray(content)) return undefined
    const texts = []
    for (const block of content) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text)
      }
    }
    return texts.length === 0 ? undefined : texts.join('\n')
  } catch {
    return undefined
  }
}

function isInternalInvalid(result) {
  try {
    if (result === null || typeof result !== 'object' || result.isError !== false) return false
    const value = result.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
    return value.status === 'failed' && value.code === 'INVALID_ARGUMENT'
  } catch {
    return false
  }
}

export function createDelegationFeedback(ctx, options = {}) {
  let rawOwned
  try {
    rawOwned = Array.isArray(options) ? options : objectLike(options) ? options.owned : undefined
  } catch {
    rawOwned = undefined
  }
  const owned = normalizeOwned(rawOwned)

  let disposed = false
  let listening = false
  let sessionListening = false
  let claimedListening = false
  let agentStates = new WeakMap()
  let sessionAgents = new WeakMap()
  let markedExecs = new WeakSet()
  let seenResults = new WeakSet()
  const disposers = []
  const counters = { preEntryNotices: 0, invalidResults: 0, warningsIssued: 0 }

  function rememberSession(agent, state) {
    try {
      const session = agent.session
      if (!objectLike(session)) return
      if (state.session !== undefined && state.session !== session
        && sessionAgents.get(state.session) === agent) {
        sessionAgents.delete(state.session)
      }
      state.session = session
      sessionAgents.set(session, agent)
    } catch {
    }
  }

  function stateFor(agent) {
    let state = agentStates.get(agent)
    if (state === undefined) {
      state = { pending: null, placeholderField: null, fingerprint: null, streak: 0, warned: false, session: undefined }
      agentStates.set(agent, state)
    }
    rememberSession(agent, state)
    return state
  }

  function dropAgent(agent) {
    const state = agentStates.get(agent)
    if (state === undefined) return false
    if (state.session !== undefined && sessionAgents.get(state.session) === agent) {
      sessionAgents.delete(state.session)
    }
    agentStates.delete(agent)
    return true
  }

  function resetStreak(agent) {
    const state = agentStates.get(agent)
    if (state === undefined) return
    state.placeholderField = null
    state.fingerprint = null
    state.streak = 0
    state.warned = false
    if (state.pending === null) dropAgent(agent)
  }

  function clearPending(agent) {
    const state = agentStates.get(agent)
    if (state === undefined) return
    state.pending = null
    if (state.fingerprint === null && state.placeholderField === null) dropAgent(agent)
  }

  function setPending(agent, toolName, code) {
    const state = stateFor(agent)
    state.pending = {
      toolName,
      code: typeof code === 'string' && PRE_ENTRY_CODES.has(code) ? code : null,
    }
  }

  function observeInvalid(agent, toolName, kind, exec, result) {
    const state = stateFor(agent)
    counters.invalidResults += 1
    let functional
    state.placeholderField = null
    try {
      if (kind === 'internal') state.placeholderField = placeholderField(toolName, exec.arguments, result.value)
      const rendered = renderedTextOf(result)
      functional = kind === 'internal'
        ? { kind: 'internal-invalid', value: result.value, rendered }
        : { kind: 'host-invalid-args', error: result.error, rendered }
    } catch {
      functional = undefined
    }
    const fingerprint = functional === undefined
      ? undefined
      : fingerprintInvalid(toolName, exec, functional)
    if (fingerprint === undefined) {
      state.fingerprint = null
      state.streak = 0
      state.warned = false
      if (state.pending === null && state.placeholderField === null) dropAgent(agent)
      return
    }
    if (state.fingerprint === fingerprint) {
      if (state.streak < DELEGATION_FEEDBACK_REPEAT_THRESHOLD) state.streak += 1
    } else {
      state.fingerprint = fingerprint
      state.streak = 1
      state.warned = false
    }
    if (state.streak >= DELEGATION_FEEDBACK_REPEAT_THRESHOLD && state.warned !== true) {
      state.warned = true
      counters.warningsIssued += 1
    }
  }

  function ownedFor(exec) {
    let name
    let definition
    try {
      name = exec.name
      definition = exec.definition
    } catch {
      return undefined
    }
    if (typeof name !== 'string' || name === '' || PTC_NAMES.has(name)) return undefined
    if (!objectLike(definition)) return undefined
    for (const entry of owned) {
      if (entry.name !== name) continue
      try {
        if (definition === entry.definition || derivesFromOwnedDefinition(definition, entry.definition)) {
          return entry
        }
      } catch {
      }
    }
    return undefined
  }

  function onToolsResult(exec, result) {
    if (disposed) return
    try {
      if (!objectLike(exec) || !objectLike(result)) return
      if (seenResults.has(exec)) return
      const entry = ownedFor(exec)
      if (entry === undefined) return
      let agent
      try {
        agent = exec.agent
      } catch {
        return
      }
      if (!objectLike(agent)) return
      seenResults.add(exec)

      const entered = markedExecs.has(exec)
      let isError
      try {
        isError = result.isError
      } catch {
        return
      }
      const code = isError === true ? structuredErrorCode(result) : undefined
      const hostInvalid = isError === true && code === 'INVALID_ARGS'

      if (hostInvalid) {
        if (!entered) {
          setPending(agent, entry.name, 'INVALID_ARGS')
          counters.preEntryNotices += 1
        }
        observeInvalid(agent, entry.name, 'host', exec, result)
        return
      }

      if (!entered) {
        if (isError !== true) return
        setPending(agent, entry.name, typeof code === 'string' && PRE_ENTRY_CODES.has(code) ? code : null)
        counters.preEntryNotices += 1
        resetStreak(agent)
        return
      }

      if (isInternalInvalid(result)) {
        clearPending(agent)
        observeInvalid(agent, entry.name, 'internal', exec, result)
        return
      }

      if (isError === false) {
        resetStreak(agent)
        clearPending(agent)
        return
      }

      resetStreak(agent)
    } catch {
    }
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    try {
      if (!objectLike(event) || event.type !== 'user/message') return
      if (!isGenuineHumanMessage(event.data)) return
      noteUserTurn(session)
    } catch {
    }
  }

  function onAgentInboxClaimed(payload) {
    if (disposed) return
    try {
      if (!objectLike(payload)) return
      const agent = payload.agent
      if (!objectLike(agent)) return
      if (!isGenuineHumanMessage(payload.message)) return
      dropAgent(agent)
    } catch {
    }
  }

  function status(agent) {
    if (disposed) return ''
    try {
      if (!objectLike(agent)) return ''
      const state = agentStates.get(agent)
      if (state === undefined) return ''
      const parts = []
      if (state.pending !== null) parts.push(preEntryNotice(state.pending.toolName, state.pending.code))
      if (state.warned === true) parts.push(REPEAT_WARNING)
      if (state.placeholderField !== null) parts.push(placeholderNotice(state.placeholderField))
      return parts.join('\n\n')
    } catch {
      return ''
    }
  }

  function markEntered(exec) {
    if (disposed) return false
    try {
      if (!objectLike(exec)) return false
      if (markedExecs.has(exec)) return false
      markedExecs.add(exec)
      return true
    } catch {
      return false
    }
  }

  function noteUserTurn(sessionOrAgent) {
    if (disposed) return false
    try {
      if (!objectLike(sessionOrAgent)) return false
      let cleared = false
      const mapped = sessionAgents.get(sessionOrAgent)
      if (mapped !== undefined) {
        sessionAgents.delete(sessionOrAgent)
        cleared = dropAgent(mapped) || cleared
      }
      if (agentStates.has(sessionOrAgent)) cleared = dropAgent(sessionOrAgent) || cleared
      let nested
      try {
        nested = sessionOrAgent.session
      } catch {
        nested = undefined
      }
      if (objectLike(nested) && nested !== sessionOrAgent) {
        const nestedAgent = sessionAgents.get(nested)
        if (nestedAgent !== undefined) {
          sessionAgents.delete(nested)
          cleared = dropAgent(nestedAgent) || cleared
        }
      }
      return cleared
    } catch {
      return false
    }
  }

  function snapshot() {
    return {
      active: !disposed,
      listening,
      sessionListening,
      claimedListening,
      preEntryNotices: counters.preEntryNotices,
      invalidResults: counters.invalidResults,
      warningsIssued: counters.warningsIssued,
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    listening = false
    sessionListening = false
    claimedListening = false
    for (const off of disposers.splice(0)) {
      try {
        off()
      } catch {
      }
    }
    agentStates = new WeakMap()
    sessionAgents = new WeakMap()
    markedExecs = new WeakSet()
    seenResults = new WeakSet()
  }

  try {
    const off = ctx.on('tools/result', onToolsResult)
    if (typeof off === 'function') disposers.push(off)
    listening = true
  } catch {
    listening = false
  }
  try {
    const off = ctx.on('session/event', onSessionEvent)
    if (typeof off === 'function') disposers.push(off)
    sessionListening = true
  } catch {
    sessionListening = false
  }
  try {
    const off = ctx.on('agent/inbox/claimed', onAgentInboxClaimed)
    if (typeof off === 'function') disposers.push(off)
    claimedListening = true
  } catch {
    claimedListening = false
  }

  return { markEntered, status, noteUserTurn, snapshot, dispose }
}
