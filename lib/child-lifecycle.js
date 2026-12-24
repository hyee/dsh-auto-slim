// Shared child lifecycle primitives for the delegation dispatcher and the
// council orchestrator.
//
// Both callers reserve one child id, start one host activation, cross-check the
// activation result against the real subagent/start and subagent/end events
// for that exact child, and dispose an activation when the caller cancels.
// This module owns only that shared protocol:
//   - child identity matching and temporary start/end observation,
//   - activation handle validation, cancellation, and quiet disposal,
//   - terminal evidence verification (one ordered pair, one parent, one runId,
//     matching stopReason),
//   - distinguishing rc.4's explicit pre-publication startup failures from
//     an unconfirmed activation (silence is not evidence),
//   - watching an unconfirmed attempt through the preinstalled observation
//     until its exact start/end pair arrives or the caller tears down.
// Scheduling, fallback budgets, council seat thresholds and single retry,
// continuation `accepted` locks, and write-side-effect guards remain in the
// calling modules, because those semantics intentionally differ.

import { isNonEmptyString } from './runtime-contract.js'

/** Default bounded wait for a cancellation's result/disposal to settle. */
export const DEFAULT_ACTIVATION_GRACE_MS = 500

// SubagentStopReasonMap in the pinned DSH rc.4 runtime. A fabricated,
// malformed or nonterminal reason cannot release a retained execution.
const TERMINAL_STOP_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'refusal'])

export function isTerminalStopReason(value) {
  return TERMINAL_STOP_REASONS.has(value)
}

/** True when a host subagent event names exactly this child (and parent, when given). */
export function isChildLifecycleEvent(info, childId, parentId) {
  if (info === null || typeof info !== 'object' || info.id !== childId) return false
  return parentId === undefined || info.parentSessionId === parentId
}

function activationGraceMs(options) {
  if (options === null || typeof options !== 'object') return DEFAULT_ACTIVATION_GRACE_MS
  for (const key of ['graceMs', 'cancelGraceMs', 'cancellationGraceMs', 'activationGraceMs', 'disposeGraceMs', 'timeoutMs']) {
    const value = options[key]
    if (value !== undefined) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? value
        : DEFAULT_ACTIVATION_GRACE_MS
    }
  }
  return DEFAULT_ACTIVATION_GRACE_MS
}

const TIMED_OUT = Symbol('activation-wait-timed-out')

/** Wait at most `ms` for `promise`; returns TIMED_OUT on expiry. */
async function waitBounded(promise, ms) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms))
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Temporarily observe one child's real subagent/start and subagent/end events.
 *
 * `starts` and `ends` keep only events for this exact child id plus their
 * observation order; parent and runId checks happen later in
 * verifyChildTerminalEvidence(). Listeners are installed before the caller
 * starts the activation and released by dispose() on every path. A failed
 * installation returns { error } and the caller must refuse to start a child.
 *
 * An optional onSessionEvent(session, event) listener is installed in the same
 * transaction so callers with extra per-child observations (the dispatcher's
 * write-side-effect tracking) share the same cleanup guarantee.
 */
export function observeChildLifecycle(ctx, childId, options = {}) {
  const starts = []
  const ends = []
  const disposers = []
  let order = 0
  let onChange

  const onStart = info => {
    if (!isChildLifecycleEvent(info, childId)) return
    starts.push({
      runId: info.runId,
      parentSessionId: info.parentSessionId,
      order: ++order,
    })
    onChange?.()
  }
  const onEnd = info => {
    if (!isChildLifecycleEvent(info, childId)) return
    ends.push({
      runId: info.runId,
      parentSessionId: info.parentSessionId,
      stopReason: info.stopReason,
      order: ++order,
    })
    onChange?.()
  }
  const dispose = () => {
    onChange = undefined
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
        // Cleanup must not mask the caller's result.
      }
    }
  }
  const listeners = [
    ['subagent/start', onStart],
    ['subagent/end', onEnd],
  ]
  if (typeof options.onSessionEvent === 'function') {
    const onSessionEvent = options.onSessionEvent
    listeners.push(['session/event', (session, event) => onSessionEvent(session, event)])
  }
  try {
    for (const [name, listener] of listeners) {
      const disposer = ctx.on(name, listener)
      if (typeof disposer === 'function') disposers.push(disposer)
    }
  } catch (error) {
    dispose()
    return { error }
  }
  return {
    starts, ends, dispose,
    watch(listener) {
      onChange = listener
      return () => { if (onChange === listener) onChange = undefined }
    },
  }
}

// DSH 0.3.0-rc.4: these structured SubagentError codes are produced before
// publication for reserved, local, text-only Spawn (index.ts startActivation /
// expectProvider / assertProviderCurrent; manager.ts startLocalNamed and
// ActivationPool.reserve). Other failures may come from publishing the child
// and then failing inbox admission or cataloging in submitMaterialized().
const PRE_PUBLICATION_START_CODES = new Set([
  'NO_PROVIDER', 'PROVIDER_CHANGED', 'MODEL_UNAVAILABLE', 'ACTIVATION_LIMIT_REACHED',
])

export function confirmedNotStartedCode(error, signal) {
  // Cancellation reasons are caller-provided and may be thrown after publication.
  if (signal.aborted && error === signal.reason) return undefined
  try {
    if (error?.name !== 'SubagentError') return undefined
    const code = error.code
    return PRE_PUBLICATION_START_CODES.has(code) ? code : undefined
  } catch {
    return undefined
  }
}

export function observedChildStart(observation, parentId) {
  return observation.starts.find(start => start.parentSessionId === parentId && isNonEmptyString(start.runId))
}

/**
 * Watch the reserved child's first exact start and ordered end (which may arrive
 * long after startActivation failed). Reuse the preinstalled observation so there
 * is no listener handoff gap or second subscription that could fail. Child id is
 * already fixed by that observation. No bare end, different parent/run, or end
 * lacking a terminal reason is sufficient.
 */
export function createRetainedChildWatch(observation, parentId, onMatchedEnd, onStarted) {
  let start
  let disposed = false
  const checkExisting = () => {
    if (disposed) return
    if (start === undefined) {
      start = observedChildStart(observation, parentId)
      if (start === undefined) return
      onStarted?.()
    }
    if (disposed) return // An onStarted callback may have reentered or disposed.
    const end = observation.ends.find(event => event.parentSessionId === parentId
      && event.runId === start.runId && event.order > start.order && TERMINAL_STOP_REASONS.has(event.stopReason))
    if (end === undefined) return
    dispose()
    onMatchedEnd(end.stopReason)
  }
  const unsubscribe = observation.watch(checkExisting)
  function dispose() {
    if (disposed) return
    disposed = true
    unsubscribe()
  }
  return { dispose, checkExisting }
}

/**
 * Transfer an unconfirmed activation to its caller's retention set. Only an
 * ordered end or teardown releases it. Caller callbacks retain ownership
 * of registry/ledger policy; this owns listener lifetime and write ordering.
 */
export function holdUnconfirmedChild({
  childId, parentId, observation, pendingRetentions, observe, onStarted, releaseLock,
  pendingReason, teardownOnly = false, forgetOnRelease = teardownOnly,
}) {
  let watch
  let startWrite
  let finalWrite
  let released = false
  const recordStart = () => {
    // An admitted attempt already blocks replay. Do not give it a child id
    // until real start evidence arrives, before marking it unreconciled.
    startWrite = Promise.resolve().then(async () => {
      const dispatched = await observe('dispatched', { childId })
      await observe('unreconciled', { childId, reason: pendingReason })
      return dispatched
    })
    onStarted?.()
  }
  function release(status, state) {
    if (released) return finalWrite
    released = true
    watch?.dispose()
    observation.dispose()
    if (state !== undefined) {
      const terminal = () => observe(state, {
        childId,
        ...(state === 'succeeded' ? {} : { reason: state === 'cancelled' ? 'aborted' : 'child-error' }),
      })
      finalWrite = startWrite === undefined ? terminal() : startWrite.then(dispatched => dispatched ? terminal() : false)
    } else if (pendingReason !== undefined) {
      finalWrite = startWrite ?? observe('unreconciled', { reason: pendingReason })
    }
    const forget = forgetOnRelease || (pendingReason !== undefined && startWrite === undefined)
    releaseLock(status, forget)
    if (finalWrite === undefined) pendingRetentions.delete(entry)
    else void finalWrite.then(() => pendingRetentions.delete(entry), () => pendingRetentions.delete(entry))
    return finalWrite
  }
  const entry = { dispose: () => release('aborted') }
  pendingRetentions.add(entry)
  if (teardownOnly) {
    observation.dispose() // A mismatch offers no receipt runId to bind to either child.
    return
  }
  watch = createRetainedChildWatch(observation, parentId, stopReason => {
    if (stopReason === 'completed') release('completed', 'succeeded')
    else if (stopReason === 'aborted') release('aborted', 'cancelled')
    else release('failed', 'failed')
  }, pendingReason === undefined ? undefined : recordStart)
  watch.checkExisting()
}

/**
 * Read and validate the activation handle returned by host startActivation().
 * Returns the host-established child id so the caller can compare it with its
 * reserved id before treating the child as its own.
 */
export function inspectActivationHandle(activation) {
  let childId
  try {
    childId = activation?.childId
    const valid = activation !== null && typeof activation === 'object'
      && isNonEmptyString(childId)
      && typeof activation.dispose === 'function'
      && activation.result !== null && typeof activation.result === 'object'
      && typeof activation.result.then === 'function'
    return { valid, childId }
  } catch {
    return { valid: false, childId }
  }
}

/**
 * Cross-check the activation result with the real start/end pair observed for
 * the same child. Exactly one pair must share one runId, name the same parent
 * session, and carry the same stop reason as the activation result.
 *
 * `options.parentLabel` only keeps the caller's wording ("dispatch" or
 * "council" parent) in the diagnostic; the verification rules are identical.
 */
export function verifyChildTerminalEvidence(observation, parentId, expectedStopReason, options = {}) {
  if (observation.starts.length !== 1 || observation.ends.length !== 1) {
    return {
      ok: false,
      reason: `expected one subagent/start and one subagent/end for the child, observed ${observation.starts.length} start(s) and ${observation.ends.length} end(s)`,
    }
  }
  const start = observation.starts[0]
  const end = observation.ends[0]
  const parentLabel = isNonEmptyString(options.parentLabel) ? options.parentLabel : 'expected'
  if (start.parentSessionId !== parentId || end.parentSessionId !== parentId) {
    return { ok: false, reason: `the lifecycle parentSessionId does not match the ${parentLabel} parent` }
  }
  if (!isNonEmptyString(start.runId) || !isNonEmptyString(end.runId) || start.runId !== end.runId) {
    return { ok: false, reason: 'subagent/start and subagent/end do not share one runId' }
  }
  if (!TERMINAL_STOP_REASONS.has(end.stopReason)) {
    return { ok: false, reason: 'subagent/end carries no valid terminal stopReason' }
  }
  if (start.order >= end.order) {
    return { ok: false, reason: 'subagent/end was observed before subagent/start' }
  }
  if (expectedStopReason !== undefined && end.stopReason !== expectedStopReason) {
    return {
      ok: false,
      reason: 'subagent/end stopReason does not match the activation result',
    }
  }
  return { ok: true }
}

/**
 * Wait for one activation, disposing it and awaiting settlement on cancellation.
 * The activation is explicitly disposed (not merely signaled). Without
 * cancellation the result is awaited without a bound and no disposal is
 * requested, preserving the normal path. Once cancelled, the result and the
 * disposal are awaited concurrently but only for a bounded grace period; a
 * timeout or a rejection returns an explicit `unconfirmed` flag so the caller
 * can retain the child lock instead of reporting an ordinary abort.
 *
 * `options.graceMs` (also accepts cancelGraceMs/activationGraceMs/etc.) bounds
 * the post-cancel wait in milliseconds.
 */
export async function awaitActivation(activation, signal, options = {}) {
  const graceMs = activationGraceMs(options)
  let disposePromise
  let disposeError
  let disposeRejected = false
  let requested = false
  let abortedAt
  let abortResolved = false
  let notifyAbort
  const abortedPromise = new Promise(resolve => { notifyAbort = resolve })
  const markAborted = () => {
    if (abortResolved) return
    abortResolved = true
    abortedAt = Date.now()
    notifyAbort()
  }
  const requestDispose = () => {
    if (requested) return
    requested = true
    let raw
    try {
      raw = Promise.resolve(activation.dispose())
    } catch (error) {
      raw = Promise.reject(error)
    }
    disposePromise = raw.then(
      value => value,
      error => {
        disposeRejected = true
        disposeError = error
        return undefined
      },
    )
  }
  const onAbort = () => {
    markAborted()
    requestDispose()
  }
  if (signal.aborted) {
    markAborted()
    requestDispose()
  } else {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  let result
  let resultError
  let resultRejected = false
  let resultPromise
  try {
    resultPromise = Promise.resolve(activation.result).then(
      value => {
        result = value
        return undefined
      },
      error => {
        resultRejected = true
        resultError = error
        return undefined
      },
    )
  } catch (error) {
    resultRejected = true
    resultError = error
    resultPromise = Promise.resolve()
  }

  if (!abortResolved) {
    await Promise.race([resultPromise, abortedPromise])
  }
  signal.removeEventListener('abort', onAbort)
  if (!abortResolved && signal.aborted) {
    markAborted()
    requestDispose()
  }

  let timedOut = false
  if (abortResolved) {
    if (!requested) requestDispose()
    const remaining = Math.max(0, graceMs - (abortedAt === undefined ? 0 : Date.now() - abortedAt))
    const pending = Promise.all([resultPromise, disposePromise ?? Promise.resolve()])
    const outcome = await waitBounded(pending.then(() => false), remaining)
    timedOut = outcome === TIMED_OUT
  }
  const aborted = abortResolved
  const unconfirmed = aborted && (timedOut || resultRejected || disposeRejected)
  return { result, resultError, disposeError, resultRejected, aborted, timedOut, unconfirmed }
}

/**
 * Dispose one activation and report whether stopping was actually confirmed.
 *
 * Returns `{ confirmed, timedOut, error? }`. A handle without a callable
 * `dispose` provides no evidence. A synchronous throw, an asynchronous
 * rejection, or expiry of the bounded wait is also NOT a confirmed
 * stop: `confirmed: false`, with `error` for the first two and `timedOut: true`
 * for the last. The caller must then keep its claim and task/scope locks
 * instead of finishing or falling back as if the child were gone. A late
 * rejection is silenced either way so it cannot become an unhandled rejection.
 */
export async function stopActivation(activation, options = {}) {
  const graceMs = activationGraceMs(options)
  let raw
  try {
    const dispose = activation?.dispose
    if (typeof dispose !== 'function') return { confirmed: false, timedOut: false }
    raw = Promise.resolve(dispose.call(activation))
  } catch (error) {
    return { confirmed: false, timedOut: false, error }
  }
  // Silence a late teardown rejection even if the bounded wait expires.
  const outcome = await waitBounded(
    raw.then(() => ({ ok: true }), error => ({ ok: false, error })),
    graceMs,
  )
  if (outcome === TIMED_OUT) return { confirmed: false, timedOut: true }
  if (outcome.ok !== true) return { confirmed: false, timedOut: false, error: outcome.error }
  return { confirmed: true, timedOut: false }
}

/**
 * Dispose an activation that was never accepted as a real child. A rejected
 * result promise on the rejected handle is silenced so it cannot surface as an
 * unhandled rejection after the caller already failed the attempt.
 */
export async function discardActivation(activation, options = {}) {
  // Attach the rejection handler before yielding to potentially slow disposal.
  try {
    if (activation !== null && typeof activation === 'object'
      && activation.result !== null && typeof activation.result === 'object'
      && typeof activation.result.then === 'function') {
      void Promise.resolve(activation.result).catch(() => {})
    }
  } catch {
    // The handle is already rejected; failed inspection changes nothing.
  }
  return await stopActivation(activation, options)
}
