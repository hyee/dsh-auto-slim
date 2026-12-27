import { failedResult } from './runtime-contract.js'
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
  'Call slim_auto_task_status with exactly one argument shaped as {"id":"<exact taskId or childId from the delegation receipt>"}. '
  + 'Use the exact bare string from the receipt as id; do not use taskId or childId keys, add a kind prefix, trim or normalize the value, or send placeholders or extra keys.'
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
const SETTLED_NO_RESUME_NEXT_ACTION =
  'The task is settled, but slim_auto_resume is not available for this child because no current same-parent idle child registration is verified. Do not guess; start a new task only when authorized.'
const SETTLED_FAILED_NEXT_ACTION =
  'The previous run ended without success and cannot be resumed from the available evidence. Start a new ordinary task only when authorized.'
const VERIFIED_FAILURE_NEXT_ACTION =
  'The previous run stopped with a verified failure. Review its files and other possible side effects first. To continue an authorized increment in the same child, use slim_auto_resume with exactly this childId and a new prompt; do not repeat the original work.'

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
      'slim_auto_task_status arguments must be an object with exactly one required argument: id',
      'arguments',
    )
  }
  const keys = Object.keys(args)
  if (keys.length === 0) {
    return argumentFailure('slim_auto_task_status requires exactly one argument: id', 'id')
  }
  const extraKeys = keys.filter(key => key !== 'id')
  if (extraKeys.length > 0) {
    const safeExtras = extraKeys.map(key => SAFE_ARGUMENT_NAME.test(key) ? key : 'unrecognized argument').slice(0, 8)
    const legacy = keys.includes('taskId') || keys.includes('childId')
    return argumentFailure(
      (legacy ? 'slim_auto_task_status no longer accepts taskId or childId; ' : '')
        + 'slim_auto_task_status accepts exactly one argument, id; unsupported argument'
        + (extraKeys.length === 1 ? ': ' : 's: ') + safeExtras.join(', '),
      extraKeys.find(key => SAFE_ARGUMENT_NAME.test(key)) ?? 'arguments',
    )
  }
  const problem = idProblem(args.id)
  if (problem !== undefined) return problem
  return { id: args.id }
}

function ownedView(evidence) {
  const lock = TASK_STATUS_LOCK_VALUES.includes(evidence.lock) ? evidence.lock : 'unknown'
  const ledger = TASK_STATUS_LEDGER_VALUES.includes(evidence.ledger) ? evidence.ledger : 'unknown'
  const unverifiedCancellation = ledger === 'cancelled' && evidence.verifiedCancellation !== true
  const terminal = ledger === 'succeeded'
    || (ledger === 'failed' && evidence.failureVerified === true)
    || (ledger === 'cancelled' && evidence.verifiedCancellation === true)
  let status
  let availability
  let nextAction

  if (unverifiedCancellation) {
    status = 'unreconciled'
    availability = 'blocked'
    nextAction = UNRECONCILED_NEXT_ACTION
  } else if (lock === 'held') {
    status = ledger === 'unreconciled' ? 'unreconciled' : 'pending'
    availability = 'blocked'
    nextAction = ledger === 'unreconciled' ? UNRECONCILED_NEXT_ACTION : ACTIVE_NEXT_ACTION
  } else if (lock === 'free' && terminal) {
    status = 'settled'
    if (evidence.resumable === true) {
      availability = 'available'
      nextAction = ledger === 'failed' ? VERIFIED_FAILURE_NEXT_ACTION : RESUME_NEXT_ACTION
    } else if (ledger === 'succeeded') {
      availability = 'blocked'
      nextAction = SETTLED_NO_RESUME_NEXT_ACTION
    } else {
      availability = 'blocked'
      nextAction = SETTLED_FAILED_NEXT_ACTION
    }
  } else if (ledger === 'unreconciled') {
    status = 'unreconciled'
    availability = 'blocked'
    nextAction = UNRECONCILED_NEXT_ACTION
  } else if (ledger === 'pending') {
    status = 'pending'
    availability = 'blocked'
    nextAction = SETTLE_NEXT_ACTION
  } else {
    status = 'unknown'
    availability = 'unknown'
    nextAction = STATE_NEXT_ACTION
  }

  const view = {
    status,
    verified: status === 'settled',
    lock,
    availability,
    ledger,
  }
  if (typeof evidence.taskId === 'string' && evidence.taskId.length > 0) view.taskId = evidence.taskId
  if (typeof evidence.childId === 'string' && evidence.childId.length > 0) view.childId = evidence.childId
  if (typeof evidence.role === 'string' && evidence.role.length > 0) view.role = evidence.role
  view.nextAction = nextAction
  return view
}

export function buildTaskStatusView(evidence) {
  if (evidence === null || typeof evidence !== 'object' || evidence.owned !== true) {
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
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = 'Task status could not be rendered.'
  }
  if (typeof text !== 'string') text = 'Task status could not be rendered.'
  if (text.length > MAX_TASK_STATUS_RENDER) {
    text = text.slice(0, MAX_TASK_STATUS_RENDER)
      + '\n\n[Task status output was truncated. Incomplete output is not evidence that a task is settled or owned.]'
  }
  return [{ type: 'text', text }]
}
