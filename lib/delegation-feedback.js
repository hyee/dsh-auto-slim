/**
 * Observation-only delegation feedback for borrowing-plan sections I.2 and I.5.
 *
 * This module is deliberately standalone: it registers no tools, guards, prompt
 * sections, timers, messages or model turns. It only observes the host's final
 * rc.4 `tools/result(exec, result)` event, `session/event` and the host-verified
 * `agent/inbox/claimed` event (the latter fires before prompt build, so a
 * claimed human turn resets prior-turn feedback before the next runtime
 * snapshot) and derives two pieces of advisory state per Agent:
 *
 *   I.2  A finite pending notice after an attributed Auto Slim call returned a
 *        host error before our real `execute` body was entered. Attribution
 *        requires the exact plugin-owned definition (or a host derivation whose
 *        `origin` chain reaches it via derivesFromOwnedDefinition), the matching
 *        call name and an object-like `exec.agent`. The outer PTC `run_code`
 *        transport, foreign definitions, missing definitions and text guesses
 *        are never attributed. Body entry is proven only by the exact execution
 *        object passed to `markEntered` (a WeakSet marker placed at the very
 *        start of the plugin execute, before requireRootToolCaller). This is
 *        separate from, and never derived from, entry-evidence state.
 *
 *        The pending notice is read passively by this agent's scoped runtime
 *        context provider (`status(agent)`; empty string means no notice). The
 *        caller must NOT pass it to systemPrompt.section or route it through a
 *        synthetic user message. It clears after a verified successful owned
 *        call (attributed + marked + host `isError === false`), on a genuine
 *        user/message, or on dispose. Only closed allowlisted schema/approval
 *        error.info.code values are identified; every other pre-entry failure
 *        is unclassified, with no message text, plugin blame or bypass advice.
 *
 *   I.5  A targeted advisory from the first refused placeholder/continuation
 *        shape; changing only the prompt is not a correction. Separately,
 *        an advisory warning after 3 consecutive identical deterministic
 *        invalid results from the same Agent and Auto Slim tool. Only internal
 *        `{ isError: false, value: { status: 'failed', code: 'INVALID_ARGUMENT' } }`
 *        and the reliable host ToolArgsError code `INVALID_ARGS` are tracked.
 *        Internal INVALID_ARGUMENT results carrying a structured non-empty
 *        `field` and `nextAction` are grouped by tool name, that structured
 *        correction (field/nextAction, message when present, rendered text),
 *        the exact `intent` when present, and the bounded malformed argument
 *        shape: prompt text is reduced to blank/absent/text/other-type so a
 *        prompt-only rewrite keeps the same key, while a blank prompt stays
 *        distinct from a valid one and other value types, array/object shapes
 *        and keys remain distinct. Internal results without that reliable
 *        structure and host INVALID_ARGS without a structured field keep the
 *        conservative full canonical identity (all arguments + functional
 *        result). Host error text is never parsed to guess a field. Never
 *        per-call transport metadata such as host additionalContexts/meta;
 *        no raw arguments, payload, message, nextAction or host error is kept
 *        or echoed. Each Agent holds at most one fingerprint/streak/warned bit.
 *        Changed arguments/result or any non-invalid result resets it. The
 *        warning never blocks, caches, replaces or retries a call; the original
 *        tool response remains the only source of its exact nextAction. A PTC
 *        caught failure followed by a later valid inner call clears the stale
 *        warning in the same outer program; the outer run_code result is ignored.
 *
 * Every listener, callback and registration failure is contained: this helper
 * never throws into the host and never changes a tool result or a gate.
 *
 * Wiring (see the accompanying tests for executable fixtures):
 *   const feedback = createDelegationFeedback(ctx, {
 *     owned: [{ name: 'orchestrator', definition: tool }, ...],
 *   })
 *   // first statement of each owned tool execute(args, exec):
 *   feedback.markEntered(exec)
 *   // inside that Agent's scoped ctx, register systemPrompt.context({
 *   //   name: DELEGATION_FEEDBACK_CONTEXT_NAME, order, interpolate: false,
 *   //   text: () => feedback.status(agent),
 *   // })
 *   // and call feedback.dispose() from the plugin/mount disposer.
 */

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { derivesFromOwnedDefinition } from './ptc-surface.js'
import { PTC_TRANSPORT_TOOL_NAMES } from './tool-names.js'

/** Suggested scoped systemPrompt.context name for status(agent). Never a section name. */
export const DELEGATION_FEEDBACK_CONTEXT_NAME = 'auto-slim:delegation-feedback'

/** Prefix shared by every pre-entry feedback notice. */
export const DELEGATION_FEEDBACK_NOTICE_PREFIX = 'Auto Slim runtime feedback:'

/** Prefix shared by the consecutive-invalid advisory. */
export const DELEGATION_FEEDBACK_REPEAT_PREFIX = 'Auto Slim runtime advisory:'

/** Number of consecutive identical deterministic invalid results that warns once. */
export const DELEGATION_FEEDBACK_REPEAT_THRESHOLD = 3

/** Small hard bounds for the canonical fingerprint walk. */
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

// Only closed, confirmed input failures use this early advisory. It retains
// the field name, never the request, result text, or exact correction.
function placeholderField(name, args, value) {
  if (name !== 'orchestrator' || !objectLike(args)) return null
  if (value.field === 'childId' && (
    (typeof args.childId === 'string' && args.childId.trim() === '')
    || (args.childId === undefined && (args.intent === 'append' || args.intent === 'continue'))
  )) return value.field
  if (value.field === 'pipeline' && Array.isArray(args.pipeline) && args.pipeline.length === 0) return value.field
  return null
}

function placeholderNotice(field) {
  return DELEGATION_FEEDBACK_REPEAT_PREFIX + ' the recent orchestrator call was refused for `' + field + '` before delegation. '
    + 'Do not resend the same invalid input, even with a rewritten prompt. Follow the original field and nextAction. '
    + 'For an ordinary first dispatch, omit unused childId and pipeline; for explicit append or continue, keep the intent and use the verified childId.'
}

function objectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

/** Static, finite pre-entry notice text. Unknown codes never reach this switch. */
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

/**
 * Internal INVALID_ARGUMENT with the structured correction contract: a
 * non-empty field and a non-empty nextAction. Without both, the conservative
 * full identity is used instead.
 */
function hasStructuredInvalidIdentity(value) {
  try {
    if (!objectLike(value) || Array.isArray(value)) return false
    return typeof value.field === 'string' && value.field !== ''
      && typeof value.nextAction === 'string' && value.nextAction !== ''
  } catch {
    return false
  }
}

/**
 * Bounded canonical sha256 of the invalid call. The canonical string exists
 * only as local transient chunks while hashing; the returned digest is the
 * only representation retained in Agent state. Anything beyond the limits,
 * cyclic, or non-JSON-like aborts the fingerprint (undefined).
 *
 * The functional projection intentionally excludes per-call transport metadata
 * on the host result (`additionalContexts`, `meta`, `concludesTurn`, extra host
 * fields). In rc.4 the host repeat-tool-reminder appends an `additionalContexts`
 * message with a fresh random id exactly on the third identical model-direct
 * call; hashing the whole result made the third fingerprint differ and reset the
 * streak instead of warning.
 *
 * Two identities are hashed:
 *  - Projected (internal INVALID_ARGUMENT with a reliable field/nextAction,
 *    and optional message): tool name, structured correction, rendered correction, the
 *    exact intent when present, and the bounded malformed argument shape.
 *    Shape keeps structure/types/keys and whether a prompt is blank, absent or
 *    non-blank text, but never hashes prompt wording, so rewriting only the
 *    prompt cannot reset a repeat streak for the same invalid field and shape.
 *    A blank prompt still differs from a valid text prompt, and unrelated
 *    fields or malformed shapes differ. Raw arguments and correction strings
 *    are never retained or echoed.
 *  - Full (host INVALID_ARGS, and internal results without that structured
 *    contract): canonical tool name + all arguments + functional result
 *    (value/error + rendered content). Raw host text is never parsed to guess
 *    a field. Both identities are bounded by the same limits and are hashed,
 *    never stored or echoed.
 */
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
    // UTF-8 bytes are never fewer than UTF-16 code units: reject a huge
    // string before JSON.stringify would allocate its escaped copy.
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

  // Shape-only projection: the same hard depth/node/byte budget as writeValue,
  // but strings (other than object keys) are reduced to a small classification.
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

/** Normalize [{ name, definition }] (or definitions carrying their name). */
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
      // Malformed descriptor: simply not owned.
    }
  }
  return owned
}

/** Structured host error code only; never message/content text. */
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

/**
 * A genuine human turn for resetting per-Agent feedback: user role, source.kind
 * 'user' with no synthetic context form, and a content array. Image-only user
 * messages count (no text block is required); runtime-context, agent-message,
 * repeat-tool-reminder and formed notices never do.
 */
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

/** Stable model-visible correction text only (no per-call block metadata). */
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

/** Internal failedResult shape produced by the Auto Slim tool bodies. */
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

/**
 * Create the bounded observer.
 *
 * @param {object} ctx plugin context exposing on(event, listener)
 * @param {{ owned?: Array<{name?: string, definition: object}> }} [options]
 * @returns {{ markEntered(exec: object): boolean, status(agent: object): string,
 *   noteUserTurn(sessionOrAgent: object): boolean, snapshot(): object, dispose(): void }}
 */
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
      // No usable live session identity; per-Agent state still works.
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
        // A throwing origin chain grants nothing.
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
        // The host-level call succeeded (isError:false): it proves the owned
        // body ran, so a prior pre-entry notice is no longer pending. The
        // structured invalid value still participates in the streak.
        clearPending(agent)
        observeInvalid(agent, entry.name, 'internal', exec, result)
        return
      }

      if (isError === false) {
        // Verified successful owned call: clear both the pending notice and
        // the repetition streak/warning for this Agent.
        resetStreak(agent)
        clearPending(agent)
        return
      }

      // A marked call with a host error: not a successful call. Its changed
      // result still resets the invalid streak, but a prior pending notice is
      // kept until success/new user turn/dispose.
      resetStreak(agent)
    } catch {
      // Observation must never change a tool result, its observers or gates.
    }
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    try {
      if (!objectLike(event) || event.type !== 'user/message') return
      // Existing post-commit fallback. Genuine human messages (including
      // image-only) clear; synthetic runtime-context/agent-message/repeat
      // notices and formed user-role notices never do.
      if (!isGenuineHumanMessage(event.data)) return
      noteUserTurn(session)
    } catch {
      // Session publication must never be changed by feedback observation.
    }
  }

  /**
   * Host-verified claim of one inbox message before prompt build. The payload
   * carries the actual Agent, the claimed UserMessage and its turn. A genuine
   * human message clears prior-turn feedback for that exact Agent immediately,
   * so the next runtime-context snapshot cannot leak a stale notice/warning.
   * No wake, message, result or inbox state is changed.
   */
  function onAgentInboxClaimed(payload) {
    if (disposed) return
    try {
      if (!objectLike(payload)) return
      const agent = payload.agent
      if (!objectLike(agent)) return
      if (!isGenuineHumanMessage(payload.message)) return
      // Exact payload.agent only: never fall back through a shared session
      // object, so a non-actual agent copy cannot clear another Agent's state.
      dropAgent(agent)
    } catch {
      // Claim observation must never affect the inbox claim or prompt build.
    }
  }

  /** Passive read for the agent-scoped runtime context provider; no mutation. */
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

  /**
   * Trace marker: call with the actual host exec object as the very first
   * statement of the owned tool execute, before requireRootToolCaller and
   * before any validation. Never derive this from entry-evidence state.
   */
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

  /**
   * Clear the per-Agent pending notice, fingerprint, streak and warning for a
   * genuine new user turn. Accepts the actual host Session object (preferred)
   * or, as a manual convenience, the actual Agent object.
   */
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
        // Teardown must not mask the host's disposal path.
      }
    }
    agentStates = new WeakMap()
    sessionAgents = new WeakMap()
    markedExecs = new WeakSet()
    seenResults = new WeakSet()
  }

  // Register separately so one failing event registration still leaves the
  // other observer working and never escapes into plugin mount.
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
