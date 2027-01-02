
export const PIPELINE_PREVIOUS_RESULT_LIMIT = 65536

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

export function isNonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function isTaskId(value) {
  return isNonEmptyString(value) && value.length <= 512
}

// Persisted attempts are labels; only progress and status require a safe numeric ordinal.
export function isAttemptId(value) {
  return isTaskId(value) && /^a[1-9][0-9]*$/.test(value)
}

export function isSafeAttemptId(value) {
  return isAttemptId(value) && Number.isSafeInteger(Number(value.slice(1)))
}

export function temperatureOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2 ? value : undefined
}

export function isNonArrayObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isPlainObject(value) {
  if (!isNonArrayObject(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

export function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function errorCode(error) {
  return error !== null && typeof error === 'object'
    && typeof error.code === 'string' && error.code.length > 0
    ? error.code
    : undefined
}

export function errorMessage(error) {
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

export function failedResult(code, message, extra = {}) {
  return { status: 'failed', ...extra, code, message }
}

export function isAborted(signal) {
  return signal?.aborted === true
}

export function abortInfo(signal) {
  if (signal.aborted !== true || signal.reason === undefined) return {}
  const reason = signal.reason
  const code = errorCode(reason)
  const message = errorMessage(reason)
  return {
    ...(code === undefined ? {} : { code }),
    ...(message.length === 0 ? {} : { message }),
  }
}

export function linkSignal(external, defaultCode, defaultMessage) {
  const controller = new AbortController()
  if (external === undefined) return { controller, detach() {} }
  if (external === null || typeof external !== 'object'
    || typeof external.aborted !== 'boolean'
    || typeof external.addEventListener !== 'function'
    || typeof external.removeEventListener !== 'function') {
    throw new TypeError('signal must be an AbortSignal when supplied')
  }
  const onAbort = () => {
    controller.abort(external.reason ?? codedError(defaultCode, defaultMessage))
  }
  if (external.aborted) onAbort()
  else external.addEventListener('abort', onAbort, { once: true })
  return {
    controller,
    detach() {
      try {
        if (!external.aborted) external.removeEventListener('abort', onAbort)
      } catch {
      }
    },
  }
}

const SHORT_REASON = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

export function isShortReason(value) {
  return typeof value === 'string' && SHORT_REASON.test(value)
}

export function shortReason(value, fallback) {
  return isShortReason(value) ? value : fallback
}

export const RUNTIME_REASONS = Object.freeze({
  SEND_FAILED: 'send-failed',
  START_UNCONFIRMED: 'start-unconfirmed',
  STOP_UNCONFIRMED: 'stop-unconfirmed',
  VERIFIED_CANCELLATION: 'aborted-verified',
  PLUGIN_RELOAD: 'plugin-reload',
  JUDGE_PENDING: 'judge-pending',
  LEDGER_MIGRATION_REQUIRED: 'ledger-migration-required',
})

export const SAFE_REASON_CODES = Object.freeze([
  'aborted', 'activation-rejected', 'ambiguous-delivery', 'attempt-limit', 'attempt-active', 'cancel-unconfirmed', 'cancelled',
  'cancelled-before-dispatch', 'capacity-unavailable', 'child-error', 'child-id-mismatch',
  'closed', 'completion-unverified', 'continuation-denied', 'duplicate', 'failed-before-dispatch',
  'invalid', 'invalid-activation', 'invalid-selection', 'ledger-error', 'no-capacity',
  'not-completed', 'observation-unavailable', 'persistence', 'preflight-failed', 'redacted',
  'registry-claim-failed', 'retry-denied', RUNTIME_REASONS.SEND_FAILED, 'start-failed',
  RUNTIME_REASONS.START_UNCONFIRMED, 'started-before-reject', RUNTIME_REASONS.STOP_UNCONFIRMED,
  RUNTIME_REASONS.VERIFIED_CANCELLATION, RUNTIME_REASONS.PLUGIN_RELOAD,
  'storage-unavailable', 'unreconciled',
  'ABORT_UNVERIFIED', 'ACTIVATION_RESULT_REJECTED', 'ACTIVATION_RESULT_UNVERIFIED',
  'ACTIVATION_START_FAILED', 'ADMISSION_TIMEOUT', 'CANCEL_CONFIRMATION_FAILED',
  'CAPACITY_UNAVAILABLE', 'CHILD_ABORTED', 'CHILD_ALREADY_CLAIMED', 'CHILD_CONTINUATION_REFUSED',
  'CHILD_CONTINUATION_UNAVAILABLE', 'CHILD_EFFORT_CHANGE_FAILED', 'CHILD_EFFORT_CHANGE_UNAVAILABLE',
  'CHILD_ERROR', 'CHILD_ID_MISMATCH', 'CHILD_LOOKUP_FAILED', 'CHILD_NOT_COMPLETED',
  'CHILD_NOT_FOUND', 'CHILD_PARENT_MISMATCH', 'CHILD_ROLE_MISMATCH', 'CHILD_ROUTE_CHANGED',
  'CHILD_ROUTE_UNVERIFIABLE', 'CHILD_TASK_ACTIVE', 'COMPLETION_UNVERIFIED', 'CONFIG_UNAVAILABLE',
  'COUNCIL_ABORTED', 'COUNCIL_ADMISSION_TIMEOUT', 'COUNCIL_CAPACITY_BLOCKED', 'COUNCIL_CHILD_FAILED',
  'COUNCIL_CONFIG_INVALID', 'COUNCIL_CONFIG_UNAVAILABLE', 'COUNCIL_DISABLED', 'COUNCIL_DISPOSED',
  'COUNCIL_DUPLICATE_REQUEST', 'COUNCIL_FAILED', 'COUNCIL_INVALID_ARGUMENT', 'COUNCIL_INVALID_PARENT',
  'COUNCIL_LEDGER_REFUSED', 'COUNCIL_NO_VALID_OPINIONS', 'COUNCIL_PARENT_ROUTE_UNAVAILABLE',
  'COUNCIL_SEATS_INVALID', 'COUNCIL_SEATS_NOT_STARTED', 'COUNCIL_SEAT_CONFIG_INVALID',
  'COUNCIL_SEAT_UNVERIFIED', 'COUNCIL_SEAT_WORKER_FAILED', 'COUNCIL_SERVICES_UNAVAILABLE',
  'COUNCIL_WAIT_TIMEOUT', 'COUNCIL_JOBS_UNAVAILABLE',
  'COUNCIL_SYNTHESIS_EMPTY', 'COUNCIL_SYNTHESIS_FAILED', 'COUNCIL_SYNTHESIS_INPUT_LIMIT',
  'COUNCIL_SYNTHESIS_PREFLIGHT_FAILED', 'COUNCIL_SYNTHESIS_UNVERIFIED', 'COUNCIL_SYNTHESIZER_INVALID',
  'DISPATCHER_DISPOSED', 'DISPATCH_ABORTED', 'DISPATCH_FAILED', 'EFFORT_ABORTED',
  'EFFORT_JUDGE_TIMEOUT', 'EFFORT_NOT_APPLIED', 'EFFORT_PREFLIGHT_FAILED', 'EMPTY_COMPLETION',
  'EVENT_OBSERVATION_UNAVAILABLE', 'INHERIT_CONTEXT_UNSUPPORTED', 'INPUT_LIMIT', 'INVALID_ACTIVATION',
  'INVALID_ARGUMENT', 'INVALID_PARENT', 'INVALID_SELECTION', 'LEDGER_REFUSED',
  'MODEL_CAPABILITY_UNKNOWN', 'NO_ADAPTER', 'NO_CAPACITY', 'PERSISTENCE_UNCONFIRMED',
  'PREFLIGHT_FAILED', 'REGISTRY_CLAIM_FAILED', 'REGISTRY_FORGET_FAILED', 'REGISTRY_INVALID',
  'REGISTRY_RESERVE_FAILED', 'REGISTRY_TASK_LOST', 'RESULT_UNVERIFIED', 'ROLE_CONFIG_DISABLED',
  'ROLE_CONFIG_INVALID', 'ROLE_DISABLED', 'ROLE_NOT_CONFIGURED', 'ROLE_PARENT_ROUTE_INVALID',
  'ROLE_ROUTE_INVALID', 'ROLE_ROUTE_UNAVAILABLE', 'ROLE_SCHEME_MISSING', 'SCOPE_CONFLICT',
  'SCOPE_ESCALATION', 'SEAT_ATTEMPT_FAILED', 'SEAT_FAILED', 'SEAT_NOT_STARTED', 'SEAT_PREFLIGHT_FAILED',
  'SERVICES_UNAVAILABLE', 'SIDE_EFFECTS_OBSERVED', 'SIDE_EFFECTS_UNVERIFIED',
  'START_REJECTED_UNRECONCILED', 'TASK_ALREADY_CLAIMED', 'TASK_CONTINUATION_DENIED', 'TASK_DUPLICATE',
  'TASK_ATTEMPT_LIMIT', 'TASK_GATED', 'TASK_IN_PROGRESS', 'TASK_LEDGER_CLOSED', 'TASK_LEDGER_PERSISTENCE',
  'TASK_LEDGER_UNAVAILABLE', 'TASK_MISMATCH', 'TASK_NOT_ACTIVE', 'TASK_REQUEST_INVALID',
  'TASK_RETRY_DENIED', 'TASK_UNRECONCILED', 'TERMINAL_UNVERIFIED', 'UNKNOWN_MODEL', 'UNKNOWN_ROLE',
  'UNSUPPORTED_REASONING_EFFORT', 'USAGE_SESSION_UNREADABLE',
])

const SAFE_REASON_SET = new Set(SAFE_REASON_CODES)

export function safeReasonCode(value) {
  return SAFE_REASON_SET.has(value) ? value : undefined
}
