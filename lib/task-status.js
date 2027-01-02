import { failedResult, isSafeAttemptId as isAttemptId } from './runtime-contract.js'
import { recoveryFailure, RECOVERY_STOP_ACTION } from './interrupted-recovery.js'
import { renderStatus } from './status-render.js'
import { SLIM_AUTO_ORCHESTRATOR_TOOL_NAME } from './tool-names.js'

export const TASK_STATUS_TOOL_NAME = 'slim_auto_task_status'

export const TASK_STATUS_VALUES = Object.freeze(['unknown', 'pending', 'unreconciled', 'settled'])
export const TASK_STATUS_LOCK_VALUES = Object.freeze(['unknown', 'free', 'held'])
export const TASK_STATUS_AVAILABILITY_VALUES = Object.freeze(['unknown', 'blocked', 'available'])
export const TASK_STATUS_LEDGER_VALUES = Object.freeze([
  'unknown', 'missing', 'none', 'unavailable', 'pending',
  'unreconciled', 'succeeded', 'failed', 'cancelled',
])

export const MAX_TASK_STATUS_ID = 512
export const MAX_TASK_STATUS_RENDER = 40000

const SAFE_ARGUMENT_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/

const ID_NEXT_ACTION =
  'Call slim_auto_task_status with {"id":"<exact taskId or childId from the delegation receipt>"}. '
  + 'Optionally add attemptId using the exact aN from the receipt. Use bare values; do not add prefixes, trim or normalize, or send placeholders or extra keys such as taskId or childId.'
const OWNER_NEXT_ACTION =
  'Ownership of this task or child by the current root session could not be proven. Do not resume, retry, or start work from this answer; verify the exact id from the receipt and the host state first.'
const STATE_NEXT_ACTION =
  'The task state could not be verified from trusted local evidence. Do not call slim_auto_resume or resend a request from this answer; verify the child and task state first.'
const ACTIVE_NEXT_ACTION =
  'A local execution lock is held for this child. Wait for the current run to settle and for completion evidence; slim_auto_resume cannot append to or reopen it. Use the existing ' + SLIM_AUTO_ORCHESTRATOR_TOOL_NAME + ' only when an explicit append is appropriate.'
const SETTLE_NEXT_ACTION =
  'The recorded attempt is not terminal. Wait for settlement and completion evidence; do not resume or resend automatically.'
const UNRECONCILED_NEXT_ACTION =
  'Do not retry, resume, or duplicate this task. Verify the previous task and child state from host evidence before deciding whether any further dispatch is safe.'
const RESUME_NEXT_ACTION =
  'Call slim_auto_resume with exactly this childId and a new prompt. It continues the same settled child using the registered role and original write scope; it never appends to a running child or starts a new child.'
const RELOAD_RECOVERY_BLOCKED_NEXT_ACTION =
  'The previous run was interrupted by a plugin reload. The child session is preserved but continuation is not verified. Do not wait for a completion. ' + RECOVERY_STOP_ACTION
const SETTLED_NO_RESUME_NEXT_ACTION =
  'The task is settled, but slim_auto_resume is not available for this child because no current same-parent idle child registration is verified. Do not guess; start a new task only when authorized.'
const SETTLED_FAILED_NEXT_ACTION =
  'The previous run ended without success and cannot be resumed from the available evidence. Start a new ordinary task only when authorized.'
const VERIFIED_FAILURE_NEXT_ACTION =
  'The previous run stopped with a verified failure. Review its files and other possible side effects and confirm the current lock is still free first. To continue an authorized increment in the same child, use slim_auto_resume with exactly this childId and a new prompt; do not repeat the original work.'
const HISTORICAL_NEXT_ACTION =
  'This is a historical attempt, not the current run. It does not prove the current execution lock is free or authorize resume or replay; check the latest attempt separately.'
const CANCELLED_NEXT_ACTION =
  'The recorded attempt ended without success because it was cancelled. Do not resume, retry, or revive cancelled work.'
const FAILURE_NEXT_ACTIONS = {
  'transient-provider': 'The provider reported a transient failure. This is evidence only, not permission to retry or re-dispatch automatically. Use slim_auto_resume only when available and authorized for this same child; do not replay prior work.',
  'provider-transport': 'The model connection was interrupted. Use slim_auto_resume only when available and authorized for this same child; do not replay prior work.',
  'delivery-unknown': 'Delivery is uncertain. Do not retry, resume, or duplicate this task until host evidence reconciles the previous attempt.',
  denied: 'Access or credentials were denied. Do not retry or bypass host permissions; resolve access through the authorized route.',
  unknown: 'The failure is verified, but its cause is unknown. Do not assume a retry is safe.',
}
const FAILURE_RECHECK_NEXT_ACTION =
  ' Before any authorized continuation, review files and other side effects, rule out duplicate work, and confirm the current execution lock is still free.'

function argumentFailure(message, field, nextAction = ID_NEXT_ACTION) {
  return { failure: failedResult('INVALID_ARGUMENT', message, { field, nextAction }) }
}

function idProblem(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return argumentFailure('id must be a non-empty string', 'id')
  }
  if (value.trim().length === 0) {
    return argumentFailure('id must not be blank', 'id')
  }
  if (value.trim() !== value) {
    return argumentFailure('id must be an exact id without surrounding whitespace', 'id')
  }
  if (value.length > MAX_TASK_STATUS_ID) {
    return argumentFailure(`id is longer than the supported ${MAX_TASK_STATUS_ID}-character limit`, 'id')
  }
  return undefined
}

export function normalizeTaskStatusArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return argumentFailure(
      'slim_auto_task_status arguments must be an object with required id and optional attemptId',
      'arguments',
    )
  }
  const keys = Object.keys(args)
  if (keys.length === 0) {
    return argumentFailure('slim_auto_task_status requires id', 'id')
  }
  const extraKeys = keys.filter(key => key !== 'id' && key !== 'attemptId')
  if (extraKeys.length > 0) {
    const safeExtras = extraKeys.map(key => SAFE_ARGUMENT_NAME.test(key) ? key : 'unrecognized argument').slice(0, 8)
    const legacy = keys.includes('taskId') || keys.includes('childId')
    return argumentFailure(
      (legacy ? 'slim_auto_task_status no longer accepts taskId or childId; ' : '')
        + 'slim_auto_task_status accepts only required id and optional attemptId; unsupported argument'
        + (extraKeys.length === 1 ? ': ' : 's: ') + safeExtras.join(', '),
      extraKeys.find(key => SAFE_ARGUMENT_NAME.test(key)) ?? 'arguments',
    )
  }
  const problem = idProblem(Object.hasOwn(args, 'id') ? args.id : undefined)
  if (problem !== undefined) return problem
  if (!Object.hasOwn(args, 'attemptId')) return { id: args.id }
  if (!isAttemptId(args.attemptId)) {
    return argumentFailure('attemptId must be an exact aN id with a positive integer N', 'attemptId')
  }
  return { id: args.id, attemptId: args.attemptId }
}

function ownedView(evidence) {
  const historical = evidence.historical === true
  const lock = !historical && TASK_STATUS_LOCK_VALUES.includes(evidence.lock) ? evidence.lock : 'unknown'
  const ledger = TASK_STATUS_LEDGER_VALUES.includes(evidence.ledger) ? evidence.ledger : 'unknown'
  const recoverableCancellation = ledger === 'cancelled' && evidence.recoverableCancellation === true
  const recognizedCancellation = evidence.verifiedCancellation === true || recoverableCancellation
  const unverifiedCancellation = ledger === 'cancelled' && !recognizedCancellation
  const terminal = ledger === 'succeeded'
    || (ledger === 'failed' && evidence.failureVerified === true)
    || (ledger === 'cancelled' && recognizedCancellation)
  let status
  let availability
  let nextAction

  if (evidence.previousWriter && !historical) {
    status = 'unreconciled' // The ledger remains visible, but the writer is not confirmed stopped.
    availability = 'blocked'
    nextAction = 'The previous plugin generation has not confirmed this writer stopped. The fence is not a running task. Do not repeat work; verify the original child and outstanding writes.'
  } else if (historical && terminal) {
    status = 'settled'
    availability = 'blocked'
  } else if (unverifiedCancellation) {
    status = 'unreconciled'
    availability = 'blocked'
    nextAction = UNRECONCILED_NEXT_ACTION
  } else if (lock === 'held') {
    status = ledger === 'unreconciled' ? 'unreconciled' : 'pending'
    availability = 'blocked'
    nextAction = ledger === 'unreconciled' ? UNRECONCILED_NEXT_ACTION : ACTIVE_NEXT_ACTION
  } else if (lock === 'free' && terminal) {
    status = 'settled'
    if (evidence.resumable === true && (ledger !== 'cancelled' || recoverableCancellation)) {
      availability = 'available'
      nextAction = ledger === 'failed' ? VERIFIED_FAILURE_NEXT_ACTION : RESUME_NEXT_ACTION
    } else if (ledger === 'succeeded') {
      availability = 'blocked'
      nextAction = SETTLED_NO_RESUME_NEXT_ACTION
    } else if (recoverableCancellation) {
      availability = 'blocked'
      nextAction = RELOAD_RECOVERY_BLOCKED_NEXT_ACTION
    } else {
      availability = 'blocked'
      nextAction = SETTLED_FAILED_NEXT_ACTION
    }
  } else if (ledger === 'unreconciled') {
    status = 'unreconciled'
    availability = 'blocked'
    nextAction = UNRECONCILED_NEXT_ACTION
  } else if (ledger === 'pending') {
    const unverified = !historical && evidence.localOwnershipUnverified === true
    status = unverified ? 'unreconciled' : 'pending'
    availability = 'blocked'
    nextAction = unverified
      ? 'This attempt may have been interrupted by a restart or may still be running in another instance. ' + UNRECONCILED_NEXT_ACTION
      : SETTLE_NEXT_ACTION
  } else {
    status = 'unknown'
    availability = historical ? 'blocked' : 'unknown'
    nextAction = STATE_NEXT_ACTION
  }

  const view = {
    status,
    verified: status === 'settled' && (!recoverableCancellation || evidence.resumable === true),
    lock,
    availability,
    ledger,
  }
  if (typeof evidence.taskId === 'string' && evidence.taskId.length > 0) view.taskId = evidence.taskId
  if (typeof evidence.childId === 'string' && evidence.childId.length > 0) view.childId = evidence.childId
  if (typeof evidence.role === 'string' && evidence.role.length > 0) view.role = evidence.role
  if (status !== 'unknown' && isAttemptId(evidence.attemptId)) view.attemptId = evidence.attemptId
  if (historical) view.historical = true
  const failureClass = evidence.failureClass
  if (status === 'settled' && ledger === 'failed' && evidence.historical === false && view.attemptId !== undefined
    && typeof failureClass === 'string' && Object.hasOwn(FAILURE_NEXT_ACTIONS, failureClass)) {
    view.failureClass = failureClass
    if (failureClass === 'delivery-unknown' || failureClass === 'denied') view.availability = 'blocked'
    nextAction = FAILURE_NEXT_ACTIONS[failureClass] + FAILURE_RECHECK_NEXT_ACTION
  }
  const cancelled = ledger === 'cancelled' && terminal && !recoverableCancellation
  view.nextAction = historical
    ? HISTORICAL_NEXT_ACTION + (cancelled ? ` ${CANCELLED_NEXT_ACTION}` : '')
    : cancelled ? CANCELLED_NEXT_ACTION : nextAction
  // The ledger outcome and the continuation proof are separate facts. The
  // latter never makes an uncertain turn settled or overrides a live lock.
  if (!historical && lock === 'free' && !evidence.previousWriter && evidence.recoveryFailure
    && (recoverableCancellation || ledger === 'failed' || ledger === 'pending' || ledger === 'unreconciled')) {
    const failure = recoveryFailure(evidence.recoveryFailure.reason)
    if (failure) {
      view.availability = 'blocked'
      view.code = failure.code
      view.reason = failure.reason
      view.nextAction = failure.nextAction
    }
  }
  return view
}

// Supply attemptId only for an exact persisted same-parent record, and owned:false for missing or foreign selections.
// Set historical:false only for the latest effective attempt, with its verified ledger outcome and current lock state.
export function buildTaskStatusView(evidence) {
  if (evidence === null || typeof evidence !== 'object' || evidence.owned !== true
    || (evidence.historical === true && !isAttemptId(evidence.attemptId))) {
    return {
      status: 'unknown',
      verified: false,
      lock: 'unknown',
      availability: 'unknown',
      ledger: 'unknown',
      nextAction: OWNER_NEXT_ACTION,
    }
  }
  return ownedView(evidence)
}

export function renderTaskStatus(value) {
  return renderStatus(
    value,
    MAX_TASK_STATUS_RENDER,
    'Task status could not be rendered.',
    '\n\n[Task status output was truncated. Incomplete output is not evidence that a task is settled or owned.]',
  )
}
