/**
 * Metadata-only delegation entry evidence for the existing
 * `auto-slim/evidence` diagnostic channel.
 *
 * This observer answers only "did a delegation call reach this plugin's real
 * registered delegation-entry body (`orchestrator` or `slim_auto_delegate`), and
 * where did it stop otherwise?" It is not a progress
 * state machine, starts nothing, queues nothing, and sends no notification.
 * Every host listener is observation-only; every failure is contained.
 *
 * Trusted host inputs (DSH 0.3.0-rc.4):
 *   - `tools/result(exec, result)` is emitted by the shared tool execution
 *     pipeline for native calls AND for PTC nested calls. The frozen
 *     ToolExecution carries the actual `callId`, `rootCallId`, `name` and
 *     the optional `parent` marker (present for a program call). PTC inner
 *     call ids follow the host's own "<outer>:ptc:<n>" shape; that text is
 *     only ever compared by equality, never parsed.
 *   - `session/event` `tool/call` is the positive beginning of a
 *     model-requested outer `run_code` call. Seeing that start for the exact
 *     outer call id, then its own settlement, is what permits a "no-call"
 *     conclusion. A result alone after the observer attached mid-call is only
 *     "unknown" (insufficient evidence).
 *   - `entered(exec)` is called by a real registered delegation-entry tool body
 *     after root verification and before configuration/validation. It is the
 *     only direct proof that this plugin's entry was entered: an entry-named
 *     result without it is never attributed, and no error text is parsed.
 *   - New-entry records carry the closed `entryName: "slim_auto_delegate"` tag;
 *     legacy orchestrator records omit the field for backward compatibility.
 *   - The actual host session id (`exec.agent.session.id`, `session.id`) is
 *     required for every identity. Missing session evidence yields unknown
 *     (a result without its observed outer start) and never a global no-call.
 *
 * Events written through the supplied recordEvent (identifiers and closed
 * enums only, never arguments, prompts, content, error text or credentials).
 * Host call ids are not globally unique across sessions, so every entry record
 * is scoped by the actual host sessionId and all stores/dedupe keys include it:
 *   entry.observed    { type, sessionId, callId, rootCallId, layer, state: 'entered', at }
 *   entry.result      { type, sessionId, callId, rootCallId, layer, state, reason?, at }
 *       state: 'returned' | 'failed'   — the body was directly entered
 *              'unavailable'           — not entered; host code UNKNOWN_TOOL
 *              'blocked'               — not entered; host approval denial code
 *              'unknown'               — not entered, no structured proof
 *     `layer` is 'native' or 'ptc-inner'. `returned` means only that the tool
 *     call returned: it is not a launch. Launches stay with the dispatcher's
 *     dispatch.requested / dispatch.phase evidence.
 *   entry.observation { type, sessionId, rootCallId, layer: 'ptc-outer', state, reason?, at }
 *       state: 'called' | 'no-call' | 'unknown' — bounded to one outer
 *       run_code execution. 'no-call' requires an observed start of that same
 *       outer execution, its settlement, and no tracking loss.
 *   entry.surface     { type, sessionId?, layer, state, callId?, rootCallId?, entryName?, at }
 *       Optional, only when a trusted surface proof supplies a closed state
 *       ('own' | 'conflict' | 'missing' | 'stale'). Identifiers are included
 *       only when the proof carries legal host ids; a route/root-level proof
 *       stays unbound instead of being conflated with a call. New-entry
 *       records carry `entryName: 'slim_auto_delegate'`; legacy records omit it.
 *
 * Optional surface proof objects are lightweight and flattened:
 *   { route, state, sessionId?, callId?, rootCallId?, stale?, entryName? }
 * `route` (or `layer`) is 'native' | 'ptc' | 'ptc-inner' ('ptc' normalizes
 * to the ptc-inner layer); extra keys are ignored (the optional sessionId
 * scopes dedupe only); unknown/malformed/throw => no event. `entryName` is a
 * closed optional tag: only 'slim_auto_delegate' is accepted. `stale: true` is
 * honoured only as an owner-supplied statement of a known held/current
 * definition difference.
 * The optional `resolveSurface(exec)` callback returns one such object and
 * the returned `noteSurface(proof)` accepts it directly. Neither ever invents
 * an owner or a denial.
 */

import {
  ORCHESTRATOR_TOOL_NAME,
  PTC_TRANSPORT_TOOL_NAMES,
  SLIM_AUTO_DELEGATE_TOOL_NAME,
} from './delegation-gate.js'

/** Maximum number of tracked identities in one observer. */
export const ENTRY_EVIDENCE_LIMIT = 512

const HOST_CALL_ID = /^[\x21-\x7E]{1,512}$/
const ENTRY_NAMES = new Set([ORCHESTRATOR_TOOL_NAME, SLIM_AUTO_DELEGATE_TOOL_NAME])
const PTC_OUTER_NAMES = new Set(PTC_TRANSPORT_TOOL_NAMES)
const SURFACE_STATES = new Set(['own', 'conflict', 'missing', 'stale'])
const APPROVAL_CODES = new Set(['APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE'])
const HOST_RESULT_CODES = new Set(['UNKNOWN_TOOL', ...APPROVAL_CODES])

/** A host-supplied identifier we are willing to copy onto the evidence channel. */
function hostIdentifier(value) {
  return typeof value === 'string' && HOST_CALL_ID.test(value) ? value : undefined
}

/** Closed provenance tag: only the new entry is tagged; legacy records omit it. */
function entryNameFor(name) {
  return name === SLIM_AUTO_DELEGATE_TOOL_NAME ? SLIM_AUTO_DELEGATE_TOOL_NAME : undefined
}

/** Add the new-entry provenance field only when it is the closed new value. */
function entryNameProperty(name) {
  return name === SLIM_AUTO_DELEGATE_TOOL_NAME ? { entryName: name } : {}
}

/** Read only the frozen execution identity; arguments/content are never read. */
function identityOf(exec) {
  if (exec === null || (typeof exec !== 'object' && typeof exec !== 'function')) return undefined
  try {
    const sessionId = hostIdentifier(exec.agent?.session?.id)
    const callId = hostIdentifier(exec.callId)
    const rootCallId = hostIdentifier(exec.rootCallId)
    const name = typeof exec.name === 'string' ? exec.name : undefined
    // rc.4 sets `parent` only for a program (PTC nested) call. No id shape
    // heuristic and no text parsing decides this provenance.
    const nested = exec.parent !== undefined && exec.parent !== null
    if (sessionId === undefined || callId === undefined || rootCallId === undefined
      || name === undefined) return undefined
    return { sessionId, callId, rootCallId, name, nested }
  } catch {
    return undefined
  }
}

/** Scope key: host identities are only unique within one host session. */
function scopeKey(...parts) {
  return parts.join('\u0000')
}

/**
 * A structured host denial code from the frozen tool result. Only the closed
 * whitelist is ever copied; no message, content, stack or reason text.
 */
function hostResultCodeOf(result) {
  try {
    if (result === null || typeof result !== 'object' || result.isError !== true) return undefined
    const error = result.error
    if (error === null || typeof error !== 'object') return undefined
    const info = error.info
    if (info === null || typeof info !== 'object') return undefined
    const code = info.code
    return typeof code === 'string' && HOST_RESULT_CODES.has(code) ? code : undefined
  } catch {
    return undefined
  }
}

/** Validate an optional surface proof; anything unreadable is simply unknown. */
function surfaceStateOf(proof) {
  try {
    if (proof === null || typeof proof !== 'object') return undefined
    // `stale` is only supplied by the attribution owner after a known
    // held/current definition difference; it is never inferred here.
    if (proof.stale === true) return 'stale'
    const state = proof.state
    return typeof state === 'string' && SURFACE_STATES.has(state) ? state : undefined
  } catch {
    return undefined
  }
}

/**
 * Create one bounded entry-evidence observer.
 *
 * @param {object} ctx - plugin context exposing `on(event, listener)`.
 * @param {{ recordEvent?: Function, resolveSurface?: Function, maxTracked?: number }} [options]
 * @returns {{ entered(exec): boolean, noteSurface(proof): boolean, snapshot(): object, dispose(): void }}
 */
export function createEntryEvidence(ctx, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')
    || typeof ctx.on !== 'function') {
    throw new TypeError('createEntryEvidence: ctx must expose on(event, listener)')
  }
  const opts = options !== null && typeof options === 'object' ? options : {}
  const recordEvent = typeof opts.recordEvent === 'function' ? opts.recordEvent : undefined
  const resolveSurface = typeof opts.resolveSurface === 'function' ? opts.resolveSurface : undefined
  const maxTracked = Number.isSafeInteger(opts.maxTracked) && opts.maxTracked > 0
    ? opts.maxTracked
    : ENTRY_EVIDENCE_LIMIT

  let disposed = false
  let listening = false
  let loss = false
  /** Outer run_code call ids whose session `tool/call` start was observed. */
  const pendingStarts = new Set()
  /** Outer-root ids that already showed an orchestrator (inner) call. */
  const calledRoots = new Set()
  /** sessionId+callId -> { rootCallId, layer } for directly entered bodies not yet settled. */
  const enteredCalls = new Map()
  /** Bounded recency sets (insertion-ordered) used only for deduplication. */
  const resultSeen = new Set()
  const settledOuter = new Set()
  const surfaceSeen = new Set()
  const disposers = []

  function remember(set, value) {
    if (set.has(value)) return
    if (set.size >= maxTracked) set.delete(set.values().next().value)
    set.add(value)
  }

  function emit(event) {
    if (recordEvent === undefined) return
    try {
      const result = recordEvent({ ...event, at: Date.now() })
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {})
      }
    } catch {
      // Diagnostics never change a host event, a dispatch or a result.
    }
  }

  function rememberCalledRoot(sessionId, rootCallId) {
    const key = scopeKey(sessionId, rootCallId)
    if (calledRoots.has(key)) return
    if (calledRoots.size >= maxTracked) {
      // A lost "called" marker could otherwise make a later empty observation
      // look like a no-call; stop making that claim after any loss.
      loss = true
      return
    }
    calledRoots.add(key)
  }

  function observeSurface(layer, state, ids = undefined, entryName = undefined) {
    if (state === undefined) return
    const key = [
      layer, state, ids?.sessionId ?? '', ids?.callId ?? '', ids?.rootCallId ?? '',
      entryName ?? '',
    ].join('\u0000')
    if (surfaceSeen.has(key)) return
    remember(surfaceSeen, key)
    emit({
      type: 'entry.surface',
      ...entryNameProperty(entryName),
      ...(ids?.sessionId === undefined ? {} : { sessionId: ids.sessionId }),
      layer,
      state,
      ...(ids?.callId === undefined ? {} : { callId: ids.callId }),
      ...(ids?.rootCallId === undefined ? {} : { rootCallId: ids.rootCallId }),
    })
  }

  function maybeResolveSurface(exec, identity, layer) {
    if (resolveSurface === undefined) return
    let proof
    try {
      proof = resolveSurface(exec)
    } catch {
      return
    }
    observeSurface(layer, surfaceStateOf(proof), {
      sessionId: identity.sessionId,
      callId: identity.callId,
      rootCallId: identity.rootCallId,
    }, entryNameFor(identity.name))
  }

  function handleEntryResult(identity, result, exec) {
    const { sessionId, callId, rootCallId, nested, name } = identity
    const entryName = entryNameFor(name)
    const key = scopeKey(sessionId, callId)
    if (resultSeen.has(key)) return
    remember(resultSeen, key)
    const layer = nested ? 'ptc-inner' : 'native'
    if (nested) rememberCalledRoot(sessionId, rootCallId)

    const direct = enteredCalls.get(key)
    const wasEntered = direct !== undefined
      && direct.rootCallId === rootCallId && direct.layer === layer && direct.name === name
    // One result per entered body: keeping this only across the in-flight
    // interval bounds memory without losing the direct-entry link.
    if (direct !== undefined) enteredCalls.delete(key)

    const isError = result !== null && typeof result === 'object' ? result.isError : undefined
    let state
    let reason
    if (wasEntered) {
      state = isError === true ? 'failed' : isError === false ? 'returned' : 'unknown'
    } else if (isError === true) {
      const code = hostResultCodeOf(result)
      if (code === 'UNKNOWN_TOOL') {
        state = 'unavailable'
        reason = code
      } else if (code !== undefined) {
        state = 'blocked'
        reason = code
      } else {
        // No structured host proof: a guard denial, missing definition and a
        // throwing wrapper are indistinguishable here. Never parse text.
        state = 'unknown'
      }
    } else {
      state = 'unknown'
    }
    emit({
      type: 'entry.result',
      ...entryNameProperty(entryName),
      sessionId,
      callId,
      rootCallId,
      layer,
      state,
      ...(reason === undefined ? {} : { reason }),
    })
    maybeResolveSurface(exec, identity, layer)
  }

  function handleOuterResult(identity) {
    const { sessionId, callId, rootCallId } = identity
    // A root model-requested execution's root id is its own call id in rc.4.
    // Anything else is not a trustworthy outer observation scope boundary.
    if (rootCallId !== callId) return
    const key = scopeKey(sessionId, callId)
    if (settledOuter.has(key)) return
    remember(settledOuter, key)

    const started = pendingStarts.delete(key)
    const rootKey = scopeKey(sessionId, rootCallId)
    const called = calledRoots.has(rootKey)
    calledRoots.delete(rootKey)
    let state
    let reason
    if (called) {
      state = 'called'
    } else if (started && !loss) {
      state = 'no-call'
    } else {
      state = 'unknown'
      reason = loss ? 'observation-incomplete' : 'start-not-observed'
    }
    emit({
      type: 'entry.observation',
      sessionId,
      rootCallId,
      layer: 'ptc-outer',
      state,
      ...(reason === undefined ? {} : { reason }),
    })
  }

  function onToolsResult(exec, result) {
    if (disposed) return
    try {
      const identity = identityOf(exec)
      if (identity === undefined) return
      if (ENTRY_NAMES.has(identity.name)) {
        handleEntryResult(identity, result, exec)
      } else if (!identity.nested && PTC_OUTER_NAMES.has(identity.name)) {
        handleOuterResult(identity)
      }
    } catch {
      // Observation must never change the tool result or its observers.
    }
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    try {
      if (event === null || typeof event !== 'object' || event.type !== 'tool/call') return
      const data = event.data
      if (data === null || typeof data !== 'object') return
      // Only the model-requested outer transport starts a PTC observation
      // scope. No argument or content is read or retained; only the trusted
      // session id and the outer call id/name are compared.
      if (typeof data.name !== 'string' || !PTC_OUTER_NAMES.has(data.name)) return
      const sessionId = hostIdentifier(session?.id)
      const callId = hostIdentifier(data.callId)
      if (sessionId === undefined || callId === undefined) return
      const key = scopeKey(sessionId, callId)
      if (pendingStarts.has(key)) return
      if (pendingStarts.size >= maxTracked) {
        // The start is lost for this call: its settlement can only be unknown.
        return
      }
      pendingStarts.add(key)
    } catch {
      // Session publication is never broken by evidence observation.
    }
  }

  try {
    const offResult = ctx.on('tools/result', onToolsResult)
    if (typeof offResult === 'function') disposers.push(offResult)
    const offSession = ctx.on('session/event', onSessionEvent)
    if (typeof offSession === 'function') disposers.push(offSession)
    listening = true
  } catch {
    // A host without these events simply yields insufficient evidence.
    for (const disposer of disposers.splice(0)) {
      try {
        disposer()
      } catch {
        // A partial listener rollback never masks the caller's work.
      }
    }
    listening = false
  }

  /**
   * Direct proof from a real plugin delegation-entry tool body. Called once per
   * body entry after root verification; duplicates and malformed identities
   * are ignored. Returns whether a new entry observation was recorded.
   */
  function entered(exec) {
    if (disposed) return false
    try {
      const identity = identityOf(exec)
      if (identity === undefined || !ENTRY_NAMES.has(identity.name)) return false
      const key = scopeKey(identity.sessionId, identity.callId)
      if (enteredCalls.has(key)) return false
      if (enteredCalls.size >= maxTracked) return false
      const layer = identity.nested ? 'ptc-inner' : 'native'
      enteredCalls.set(key, { rootCallId: identity.rootCallId, layer, name: identity.name })
      if (identity.nested) rememberCalledRoot(identity.sessionId, identity.rootCallId)
      emit({
        type: 'entry.observed',
        ...entryNameProperty(entryNameFor(identity.name)),
        sessionId: identity.sessionId,
        callId: identity.callId,
        rootCallId: identity.rootCallId,
        layer,
        state: 'entered',
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * Accept an already-proven surface state from the trusted root-scoped
   * attribution owner. Unknown/invalid proofs are ignored (no attribution).
   */
  function noteSurface(proof) {
    if (disposed) return false
    try {
      if (proof === null || typeof proof !== 'object') return false
      // entryName is a closed optional provenance tag. Only the new entry may
      // carry it; legacy proofs omit the field entirely. An unknown value is
      // not propagated and the malformed proof is ignored.
      const proofEntryName = proof.entryName
      if (proofEntryName !== undefined && proofEntryName !== SLIM_AUTO_DELEGATE_TOOL_NAME) return false
      const route = proof.route !== undefined ? proof.route : proof.layer
      // The attribution owner says 'native' or 'ptc'; the event layer uses
      // the disambiguated form. 'ptc' normalizes to the inner entry layer (a
      // surface proof never describes the outer run_code layer).
      const layer = route === 'native' ? 'native'
        : route === 'ptc' || route === 'ptc-inner' ? 'ptc-inner'
          : undefined
      if (layer === undefined) return false
      const state = surfaceStateOf(proof)
      if (state === undefined) return false
      const sessionId = hostIdentifier(proof.sessionId)
      const callId = hostIdentifier(proof.callId)
      const rootCallId = hostIdentifier(proof.rootCallId)
      // Legal host identifiers are copied when present. A route/root-level
      // proof stays unbound: missing identity is never fabricated and a root
      // state is not conflated with a particular call.
      observeSurface(layer, state, {
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(callId === undefined ? {} : { callId }),
        ...(rootCallId === undefined ? {} : { rootCallId }),
      }, proofEntryName)
      return true
    } catch {
      return false
    }
  }

  /** Bounded counters for tests/probes; contains no host objects or payloads. */
  function snapshot() {
    return {
      active: !disposed,
      listening,
      pendingStarts: pendingStarts.size,
      calledRoots: calledRoots.size,
      entered: enteredCalls.size,
      resultSeen: resultSeen.size,
      settledOuter: settledOuter.size,
      overflowed: loss,
    }
  }

  /** Idempotent teardown: removes both listeners and all retained identities. */
  function dispose() {
    if (disposed) return
    disposed = true
    listening = false
    for (const disposer of disposers.splice(0)) {
      try {
        disposer()
      } catch {
        // Teardown must not mask the host's disposal path.
      }
    }
    pendingStarts.clear()
    calledRoots.clear()
    enteredCalls.clear()
    resultSeen.clear()
    settledOuter.clear()
    surfaceSeen.clear()
  }

  return { entered, noteSurface, snapshot, dispose }
}
