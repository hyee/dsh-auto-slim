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
//   - waiting one event-loop turn after a rejected start or invalid handle
//     before treating the child as never started (this only catches already
//     scheduled late starts, it is not proof that none can arrive later),
//   - watching a child that already emitted a real start until its matching
//     end arrives (or the caller disposes the watcher).
// Scheduling, fallback budgets, council seat thresholds and single retry,
// continuation `accepted` locks, and write-side-effect guards remain in the
// calling modules, because those semantics intentionally differ.

/** Default bounded wait for a cancellation's result/disposal to settle. */
export const DEFAULT_ACTIVATION_GRACE_MS = 500

/** True when a host subagent event names exactly this child (and parent, when given). */
export function isChildLifecycleEvent(info, childId, parentId) {
  if (info === null || typeof info !== 'object' || info.id !== childId) return false
  return parentId === undefined || info.parentSessionId === parentId
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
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

  const onStart = info => {
    if (!isChildLifecycleEvent(info, childId)) return
    starts.push({
      runId: info.runId,
      parentSessionId: info.parentSessionId,
      order: ++order,
    })
  }
  const onEnd = info => {
    if (!isChildLifecycleEvent(info, childId)) return
    ends.push({
      runId: info.runId,
      parentSessionId: info.parentSessionId,
      stopReason: info.stopReason,
      order: ++order,
    })
  }
  const dispose = () => {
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
  return { starts, ends, dispose }
}

/**
 * A real subagent/start may be published just after startActivation rejects or
 * returns an invalid activation handle. Yield one event-loop turn so that
 * already-scheduled evidence is seen before the caller decides whether the
 * child can safely be released. This fixed turn only catches synchronous or
 * microtask-near late starts; it is not proof that no start can arrive later.
 * An unconfirmed disposal must therefore still retain its lock and watcher.
 */
export async function startObservationAfterRejection(observation) {
  if (observation.starts.length > 0) return true
  await new Promise(resolve => {
    setTimeout(() => setImmediate(resolve), 0)
  })
  return observation.starts.length > 0
}

/**
 * Keep watching a child whose rejected activation/send request had already
 * emitted a real subagent/start. The retained scope lock may only be released
 * by a subagent/end for the same child and parent sharing an already observed
 * runId. Late ends of other runs, other parents, or unpaired ends never count.
 * `checkExisting()` also settles a matching end that was observed while the
 * caller was recording the unreconciled disposition.
 */
export function createRetainedChildWatch(ctx, childId, parentId, observation, onMatchedEnd) {
  const startedRuns = new Map()
  const disposers = []
  let disposed = false
  let settled = false

  const rememberObservedStarts = () => {
    if (!Array.isArray(observation?.starts)) return
    for (const start of observation.starts) {
      if (start === null || typeof start !== 'object') continue
      if (start.parentSessionId !== parentId || !isNonEmptyString(start.runId)) continue
      if (!startedRuns.has(start.runId)) startedRuns.set(start.runId, start.order)
    }
  }
  const dispose = () => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
        // Cleanup must not mask the retained-lock outcome.
      }
    }
  }
  const settle = stopReason => {
    if (settled) return
    settled = true
    dispose()
    onMatchedEnd(stopReason)
  }
  const onStart = info => {
    if (settled || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId)) return
    if (!startedRuns.has(info.runId)) startedRuns.set(info.runId, undefined)
  }
  const onEnd = info => {
    if (settled || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId) || !startedRuns.has(info.runId)) return
    settle(typeof info.stopReason === 'string' ? info.stopReason : undefined)
  }

  rememberObservedStarts()
  try {
    for (const [name, listener] of [
      ['subagent/start', onStart],
      ['subagent/end', onEnd],
    ]) {
      const disposer = ctx.on(name, listener)
      if (typeof disposer === 'function') disposers.push(disposer)
    }
  } catch (error) {
    dispose()
    return { error }
  }

  const checkExisting = () => {
    if (settled || !Array.isArray(observation?.ends)) return
    for (const end of observation.ends) {
      if (end === null || typeof end !== 'object') continue
      if (end.parentSessionId !== parentId || !isNonEmptyString(end.runId)) continue
      if (!startedRuns.has(end.runId)) continue
      const startOrder = startedRuns.get(end.runId)
      if (typeof startOrder === 'number' && !(startOrder < end.order)) continue
      settle(typeof end.stopReason === 'string' ? end.stopReason : undefined)
      return
    }
  }

  return {
    dispose,
    checkExisting,
    get settled() {
      return settled
    },
  }
}

/**
 * Read and validate the activation handle returned by host startActivation().
 * Returns the host-established child id so the caller can compare it with its
 * reserved id before treating the child as its own.
 */
export function inspectActivationHandle(activation) {
  try {
    const childId = activation?.childId
    const valid = activation !== null && typeof activation === 'object'
      && typeof childId === 'string'
      && typeof activation.dispose === 'function'
      && activation.result !== null && typeof activation.result === 'object'
      && typeof activation.result.then === 'function'
    return { valid, childId }
  } catch {
    return { valid: false, childId: undefined }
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
  if (!isNonEmptyString(end.stopReason)) {
    return { ok: false, reason: 'subagent/end carries no stopReason' }
  }
  if (start.order >= end.order) {
    return { ok: false, reason: 'subagent/end was observed before subagent/start' }
  }
  if (expectedStopReason !== undefined && end.stopReason !== expectedStopReason) {
    return {
      ok: false,
      reason: `subagent/end stopReason ${JSON.stringify(end.stopReason)} does not match the activation result ${JSON.stringify(expectedStopReason)}`,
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
  let resultPromise
  try {
    resultPromise = Promise.resolve(activation.result).then(
      value => {
        result = value
        return undefined
      },
      error => {
        resultError = error
        return undefined
      },
    )
  } catch (error) {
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
  const unconfirmed = aborted && (timedOut || resultError !== undefined || disposeError !== undefined)
  return { result, resultError, disposeError, aborted, timedOut, unconfirmed }
}

/**
 * Dispose one activation and report whether stopping was actually confirmed.
 *
 * Returns `{ confirmed, timedOut, error? }`. A handle without a callable
 * `dispose` is trivially stopped (`confirmed: true`). A synchronous throw, an
 * asynchronous rejection, or expiry of the bounded wait is NOT a confirmed
 * stop: `confirmed: false`, with `error` for the first two and `timedOut: true`
 * for the last. The caller must then keep its claim and task/scope locks
 * instead of finishing or falling back as if the child were gone. A late
 * rejection is silenced either way so it cannot become an unhandled rejection.
 */
export async function stopActivation(activation, options = {}) {
  const graceMs = activationGraceMs(options)
  let raw
  try {
    if (activation === null || typeof activation !== 'object' || typeof activation.dispose !== 'function') {
      return { confirmed: true, timedOut: false }
    }
    raw = Promise.resolve(activation.dispose())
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
