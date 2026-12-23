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
//     matching stopReason).
// Scheduling, fallback budgets, council seat thresholds and single retry,
// continuation `accepted` locks, and write-side-effect guards remain in the
// calling modules, because those semantics intentionally differ.

/** True when a host subagent event names exactly this child (and parent, when given). */
export function isChildLifecycleEvent(info, childId, parentId) {
  if (info === null || typeof info !== 'object' || info.id !== childId) return false
  return parentId === undefined || info.parentSessionId === parentId
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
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
 * The activation is explicitly disposed (not merely signaled) and both the
 * disposal and the result settlement are awaited.
 */
export async function awaitActivation(activation, signal) {
  let disposePromise
  let disposeError
  let requested = false
  const requestDispose = () => {
    if (requested) return
    requested = true
    try {
      disposePromise = Promise.resolve(activation.dispose())
    } catch (error) {
      disposePromise = Promise.reject(error)
    }
    disposePromise.catch(() => {})
  }
  const onAbort = () => requestDispose()
  if (signal.aborted) requestDispose()
  else signal.addEventListener('abort', onAbort, { once: true })

  let result
  let resultError
  try {
    result = await activation.result
  } catch (error) {
    resultError = error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  if (signal.aborted) requestDispose()
  if (disposePromise !== undefined) {
    try {
      await disposePromise
    } catch (error) {
      disposeError = error
    }
  }
  return { result, resultError, disposeError, aborted: signal.aborted }
}

/** Dispose one activation quietly; the caller reports the outcome it already knows. */
export async function stopActivation(activation) {
  try {
    if (activation !== null && typeof activation === 'object' && typeof activation.dispose === 'function') {
      await activation.dispose()
    }
  } catch {
    // A rejected teardown must not turn a settled outcome into a failure here.
  }
}

/**
 * Dispose an activation that was never accepted as a real child. A rejected
 * result promise on the rejected handle is silenced so it cannot surface as an
 * unhandled rejection after the caller already failed the attempt.
 */
export async function discardActivation(activation) {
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
  await stopActivation(activation)
}
