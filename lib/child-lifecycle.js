
import { isNonEmptyString, RUNTIME_REASONS } from './runtime-contract.js'

export const DEFAULT_ACTIVATION_GRACE_MS = 500

const TERMINAL_STOP_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'refusal'])

export function isTerminalStopReason(value) {
  return TERMINAL_STOP_REASONS.has(value)
}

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

const disposeOutcomes = new WeakMap()
const trustedLateProofs = new WeakSet()

function disposeOutcomeOf(activation) {
  const object = activation !== null && (typeof activation === 'object' || typeof activation === 'function')
  if (object) {
    const cached = disposeOutcomes.get(activation)
    if (cached !== undefined) return cached
  }
  let raw
  try {
    const dispose = activation?.dispose
    if (typeof dispose !== 'function') {
      const missing = Promise.resolve({
        ok: false,
        missing: true,
        error: new TypeError('activation.dispose is not a function'),
      })
      if (object) disposeOutcomes.set(activation, missing)
      return missing
    }
    raw = Promise.resolve(dispose.call(activation))
  } catch (error) {
    raw = Promise.reject(error)
  }
  const outcome = raw.then(() => ({ ok: true }), error => ({ ok: false, error }))
  if (object) disposeOutcomes.set(activation, outcome)
  return outcome
}

export async function waitBounded(promise, ms) {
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
    options.onStart?.(info)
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
    options.onEnd?.(info)
    onChange?.()
  }
  const dispose = () => {
    onChange = undefined
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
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

const CHILD_ATTACH_FAILED = 'CHILD_ATTACH_FAILED'
const PRE_PUBLICATION_SUBAGENT_CODES = new Set([
  'NO_PROVIDER', 'PROVIDER_CHANGED', 'MODEL_UNAVAILABLE', 'ACTIVATION_LIMIT_REACHED',
  'WORKING_DIRECTORY_UNAVAILABLE',
])
const PRE_PUBLICATION_WORKING_DIRECTORY_CODES = new Set([
  'WORKING_DIRECTORY_INVALID', 'WORKING_DIRECTORY_NOT_FOUND', 'WORKING_DIRECTORY_UNAVAILABLE',
])
const childAttachFailures = new WeakMap()

/**
 * Bind a failure from the verified-child attach hook to its reserved child id.
 * The WeakMap keeps the original error and message intact and is private to
 * this module, so arbitrary/unknown/external errors cannot masquerade as attach
 * failures by setting properties.
 */
export function markChildAttachFailure(error, childId) {
  if (!isNonEmptyString(childId)) return error
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    childAttachFailures.set(error, childId)
    return error
  }
  const wrapped = new Error(String(error), { cause: error })
  childAttachFailures.set(wrapped, childId)
  return wrapped
}

export function confirmedNotStartedCode(error, signal, childId) {
  if (signal.aborted && error === signal.reason) return undefined
  try {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')
      && childAttachFailures.has(error)) {
      return isNonEmptyString(childId) && childAttachFailures.get(error) === childId
        ? CHILD_ATTACH_FAILED
        : undefined
    }
    if (!(error instanceof Error)) return undefined
    const code = error.code
    if (error?.name === 'SubagentError') {
      return PRE_PUBLICATION_SUBAGENT_CODES.has(code) ? code : undefined
    }
    if (error?.name === 'WorkingDirectoryError') {
      return PRE_PUBLICATION_WORKING_DIRECTORY_CODES.has(code) ? code : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

export function isNonModelStartRejection(code) {
  return code === CHILD_ATTACH_FAILED || PRE_PUBLICATION_WORKING_DIRECTORY_CODES.has(code)
}

const PRE_DELIVERY_SEND_CODES = new Set([
  'ACTIVATION_CLOSING', 'ACTIVATION_LIMIT_REACHED', 'CONTINUATION_UNAVAILABLE', 'DEPTH_EXCEEDED',
  'DRAINING', 'INPUT_CLOSED', 'INVALID_CWD', 'INVALID_DEPTH', 'INVALID_MODEL_SELECTION_SETTINGS',
  'LLM_PROVIDER_NOT_FOUND', 'MODEL_DOES_NOT_SUPPORT_IMAGES', 'MODEL_ROUTE_NOT_ALLOWED',
  'MODEL_UNAVAILABLE', 'NO_PROVIDER', 'NOT_CONTINUABLE', 'NOT_RESUMABLE', 'PERSISTENCE_UNAVAILABLE',
  'PRESET_UNAVAILABLE', 'PROVIDER_CHANGED', 'UNAUTHORIZED', 'UNSUPPORTED_CAPABILITY',
  'WORKING_DIRECTORY_UNAVAILABLE',
])

export function confirmedNotDeliveredCode(error) {
  try {
    if (error?.name !== 'SubagentError') return undefined
    const code = error.code
    return PRE_DELIVERY_SEND_CODES.has(code) ? code : undefined
  } catch {
    return undefined
  }
}

export function observedChildStart(observation, parentId) {
  return observation.starts.find(start => start.parentSessionId === parentId && isNonEmptyString(start.runId))
}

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
    if (disposed) return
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

function proofContradictsLifecycle(observation, parentId, stopReason) {
  let ends
  try {
    ends = observation?.ends
  } catch {
    return true
  }
  if (!Array.isArray(ends)) return true
  for (const end of ends) {
    try {
      if (end === null || typeof end !== 'object') continue
      if (end.parentSessionId !== parentId) continue
      if (!isTerminalStopReason(end.stopReason)) continue
      if (end.stopReason !== stopReason) return true
    } catch {
      return true
    }
  }
  return false
}

export function holdUnconfirmedChild({
  childId, parentId, observation, pendingRetentions, observe, onStarted, onLateTerminal, releaseLock, releaseCapacity,
  pendingReason, lateStart, signal, teardownOnly = false, forgetOnRelease = teardownOnly,
  proof, cancelled = false, durable = false, verifiedOutcome = false, failureReason = 'child-error', outcome,
}) {
  let watch
  let startWrite
  let finalWrite
  let teardownWrite
  let settled = false
  let unlocked = false
  const awaitingStart = () => pendingReason !== undefined && startWrite === undefined
  const forgetNow = () => forgetOnRelease || awaitingStart()
  const unlock = (status, forget) => {
    if (unlocked) return false
    unlocked = true
    try {
      const result = releaseLock(status, forget)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {})
        return false
      }
      return result === true
    } catch {
      return false
    }
  }
  const decisionFor = (stopReason, verified) => {
    if (!isTerminalStopReason(stopReason)) return { status: 'failed', state: 'failed', reason: 'completion-unverified' }
    if (cancelled && !verifiedOutcome) return { status: 'aborted', state: 'cancelled', reason: 'aborted' }
    if (stopReason === 'completed') return { status: 'completed', state: 'succeeded' }
    if (stopReason === 'aborted') {
      return {
        status: 'aborted',
        state: 'cancelled',
        reason: verified ? RUNTIME_REASONS.VERIFIED_CANCELLATION : 'aborted',
      }
    }
    return { status: 'failed', state: 'failed', reason: failureReason }
  }
  const writeTerminal = decision => {
    const write = () => observe(decision.state, {
      ...(awaitingStart() ? {} : { childId }),
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    })
    let raw
    try {
      raw = startWrite === undefined
        ? write()
        : startWrite.then(dispatched => dispatched === true ? write() : false)
    } catch {
      raw = false
    }
    return Promise.resolve(raw).then(value => value === true, () => false)
  }
  const recordStart = () => {
    if (settled || startWrite !== undefined) return
    startWrite = Promise.resolve().then(async () => {
      try {
        const dispatched = await observe('dispatched', { childId })
        await observe('unreconciled', { childId, reason: pendingReason })
        return dispatched === true
      } catch {
        return false
      }
    })
    onStarted?.()
  }
  const persist = (stopReason, verifiedSource) => {
    const decision = decisionFor(stopReason, verifiedSource === true)
    const forget = forgetNow()
    const write = writeTerminal(decision)
    if (!durable) {
      unlock(decision.status, forget)
      pendingRetentions.delete(entry)
      return write
    }
    return write.then(ok => {
      if (ok) {
        const released = unlock(decision.status, forget)
        pendingRetentions.delete(entry)
        if (released && verifiedSource === true && typeof onLateTerminal === 'function') {
          try {
            onLateTerminal({
              childId,
              parentId,
              stopReason,
              status: decision.status,
              state: decision.state,
              reason: decision.reason,
            })
          } catch {
          }
        }
      } else if (verifiedSource) {
        // A failed ledger write retains the task lock, not a verified stopped activation.
        releaseCapacity?.()
      }
      return ok
    })
  }
  const finish = (stopReason, verifiedSource = false) => {
    if (settled || !isTerminalStopReason(stopReason)) return finalWrite
    if (verifiedOutcome && verifiedSource !== true) return finalWrite
    settled = true
    watch?.dispose()
    observation.dispose()
    let reason
    try {
      reason = outcome === undefined ? stopReason : outcome(stopReason)
    } catch {
      // The child stopped, but its task outcome could not be verified.
    }
    finalWrite = isTerminalStopReason(reason)
      ? persist(reason, verifiedSource)
      : Promise.resolve(reason).catch(() => undefined).then(value => persist(value, verifiedSource))
    return finalWrite
  }
  const teardown = () => {
    if (teardownWrite !== undefined) return teardownWrite
    watch?.dispose()
    observation.dispose()
    if (settled) {
      teardownWrite = Promise.resolve(finalWrite).then(ok => {
        if (ok !== true) {
          unlock('aborted', forgetNow())
          pendingRetentions.delete(entry)
        }
        return undefined
      }, () => {
        unlock('aborted', forgetNow())
        pendingRetentions.delete(entry)
        return undefined
      })
      return teardownWrite
    }
    settled = true
    let write
    if (awaitingStart()) {
      try {
        write = observe('unreconciled', { reason: pendingReason })
      } catch {
        write = undefined
      }
    } else if (startWrite !== undefined) {
      write = startWrite
    }
    unlock('aborted', forgetNow())
    pendingRetentions.delete(entry)
    teardownWrite = write === undefined || write === null
      ? Promise.resolve(undefined)
      : Promise.resolve(write).then(() => undefined, () => undefined)
    return teardownWrite
  }
  const entry = { dispose: teardown }
  pendingRetentions.add(entry)
  if (teardownOnly) {
    observation.dispose()
    return
  }
  watch = createRetainedChildWatch(observation, parentId, stopReason => {
    finish(stopReason, true)
  }, pendingReason === undefined ? undefined : recordStart)
  if (lateStart !== undefined) {
    void lateStart.catch(error => {
      // A timeout is not proof of non-publication. A later host refusal can be.
      if (!settled && awaitingStart() && observation.ends.length === 0
        && confirmedNotStartedCode(error, signal, childId) !== undefined) finish('aborted')
    })
  }
  if (proof !== undefined && proof !== null && typeof proof.then === 'function') {
    if (!verifiedOutcome) {
      proof.then(value => { finish(value) }, () => {})
    } else if (trustedLateProofs.has(proof)) {
      proof.then(value => {
        if (settled || !isTerminalStopReason(value)) return
        if (proofContradictsLifecycle(observation, parentId, value)) return
        finish(value, true)
      }, () => {})
    }
  }
  watch.checkExisting()
  return finalWrite
}

const activationResults = new WeakMap()

// A result can reject while admission writes are pending, before awaitActivation runs.
function watchActivationResult(activation) {
  if (activationResults.has(activation)) return true
  const result = activation?.result
  if (result === null || typeof result !== 'object' || typeof result.then !== 'function') return false
  const promise = Promise.resolve(result)
  void promise.catch(() => {})
  activationResults.set(activation, promise)
  return true
}

export function inspectActivationHandle(activation) {
  let childId
  try {
    childId = activation?.childId
    const valid = activation !== null && typeof activation === 'object'
      && isNonEmptyString(childId)
      && typeof activation.dispose === 'function'
      && watchActivationResult(activation)
    return { valid, childId }
  } catch {
    return { valid: false, childId }
  }
}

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
    disposePromise = disposeOutcomeOf(activation).then(
      outcome => {
        if (outcome.ok === true) return undefined
        disposeRejected = true
        disposeError = outcome.error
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
    resultPromise = (activationResults.get(activation) ?? Promise.resolve(activation.result)).then(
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
    const waiting = [resultPromise, abortedPromise]
    if (options?.interruptEnd) waiting.push(options.interruptEnd)
    await Promise.race(waiting)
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
  const terminalReason = () => {
    try {
      const reason = result !== null && typeof result === 'object' ? result.stopReason : undefined
      return isTerminalStopReason(reason) ? reason : undefined
    } catch {
      return undefined
    }
  }
  const unconfirmed = aborted && (timedOut || resultRejected || disposeRejected || terminalReason() === undefined)
  const lateProof = unconfirmed
    ? Promise.all([resultPromise, disposePromise ?? Promise.resolve()]).then(() =>
      requested && !resultRejected && !disposeRejected ? terminalReason() : undefined)
    : undefined
  if (lateProof !== undefined) trustedLateProofs.add(lateProof)
  return { result, resultError, disposeError, resultRejected, aborted, timedOut, unconfirmed, lateProof }
}

export async function stopActivation(activation, options = {}) {
  try {
    watchActivationResult(activation)
  } catch {
  }
  const graceMs = activationGraceMs(options)
  const outcome = await waitBounded(
    disposeOutcomeOf(activation),
    graceMs,
  )
  if (outcome === TIMED_OUT) return { confirmed: false, timedOut: true }
  if (outcome.missing === true) return { confirmed: false, timedOut: false }
  if (outcome.ok !== true) return { confirmed: false, timedOut: false, error: outcome.error }
  return { confirmed: true, timedOut: false }
}

export { stopActivation as discardActivation }
