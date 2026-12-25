import { failedResult } from './runtime-contract.js'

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

const SELECTOR_KEYS = new Set(['taskId', 'childId'])
const SAFE_SELECTOR_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/

const SELECTOR_NEXT_ACTION =
  'Call slim_auto_task_status with exactly one selector: either taskId or childId, not both. '
  + 'Send no other keys and no placeholder values; selectors are exact and are not trimmed or normalized.'
const OWNER_NEXT_ACTION =
  'Ownership of this task or child by the current root session could not be proven. Do not resume, retry, or start work from this answer; verify the exact selector and host state first.'
const STATE_NEXT_ACTION =
  'The task state could not be verified from trusted local evidence. Do not call slim_auto_resume or resend a request from this answer; verify the child and task state first.'
const ACTIVE_NEXT_ACTION =
  'A local execution lock is held for this child. Wait for the current run to settle and for completion evidence; slim_auto_resume cannot append to or reopen it. Use the existing orchestrator only when an explicit append is appropriate.'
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

function selectorFailure(message, field, nextAction = SELECTOR_NEXT_ACTION) {
  return { failure: failedResult('INVALID_ARGUMENT', message, { field, nextAction }) }
}

function selectorProblem(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    return selectorFailure(`${field} must be a non-empty string`, field)
  }
  if (value.trim() !== value || value.trim().length === 0) {
    return selectorFailure(`${field} must be an exact id without surrounding whitespace`, field)
  }
  if (value.length > MAX_TASK_STATUS_ID) {
    return selectorFailure(`${field} is longer than the supported ${MAX_TASK_STATUS_ID}-character limit`, field)
  }
  return undefined
}

export function normalizeTaskStatusArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return selectorFailure(
      'slim_auto_task_status arguments must be an object with exactly one selector: taskId or childId',
      'arguments',
    )
  }
  const keys = Object.keys(args)
  const extraKeys = keys.filter(key => !SELECTOR_KEYS.has(key))
  if (extraKeys.length > 0) {
    const safeExtras = extraKeys.map(key => SAFE_SELECTOR_NAME.test(key) ? key : 'unrecognized argument').slice(0, 8)
    return selectorFailure(
      'slim_auto_task_status accepts only one selector, taskId or childId; unsupported argument'
        + (extraKeys.length === 1 ? ': ' : 's: ') + safeExtras.join(', '),
      extraKeys.find(key => SAFE_SELECTOR_NAME.test(key)) ?? 'arguments',
    )
  }
  const hasTaskId = Object.prototype.hasOwnProperty.call(args, 'taskId')
  const hasChildId = Object.prototype.hasOwnProperty.call(args, 'childId')
  if (hasTaskId === hasChildId) {
    return selectorFailure(
      'slim_auto_task_status requires exactly one selector: either taskId or childId',
      'arguments',
    )
  }
  const field = hasTaskId ? 'taskId' : 'childId'
  const problem = selectorProblem(args[field], field)
  if (problem !== undefined) return problem
  return { selector: { kind: field, value: args[field] } }
}

function ownedView(evidence) {
  const lock = TASK_STATUS_LOCK_VALUES.includes(evidence.lock) ? evidence.lock : 'unknown'
  const ledger = TASK_STATUS_LEDGER_VALUES.includes(evidence.ledger) ? evidence.ledger : 'unknown'
  const terminal = ledger === 'succeeded' || (ledger === 'failed' && evidence.failureVerified === true) || ledger === 'cancelled'
  let status
  let availability
  let nextAction

  if (lock === 'held') {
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
