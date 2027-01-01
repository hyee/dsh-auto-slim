import { createHash, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { summarizeTask } from './auto.js'
import { unsafeChildTitle } from './child-title.js'
import { classifyDelivery } from './completion.js'
import { resolveEffort } from './effort.js'
import { classifyFailure, recoveryDelayMs } from './failure-evidence.js'
import { activeSchemeOf } from './normalize-config.js'
import { makeCwd, resolvePhysicalPath } from './path-identity.js'
import { isPathWriteToolName, SLIM_AUTO_DELEGATE_TOOL_NAME, SLIM_AUTO_ORCHESTRATOR_TOOL_NAME, SLIM_AUTO_READ_TOOL_NAME } from './tool-names.js'
import { derivesFromOwnedDefinition, serviceOf } from './ptc-surface.js'
import { READ_ONLY_ROLES, ROLE_IDS, declaredScopeGuidance, roleGuidance, rolePrompt, roleRoutes, withChildPermissionTableGuidance } from './roles.js'
import {
  isAttemptId, logicalTaskAttempt, parseTaskDependencies, parseTaskSource, stableTaskId,
  VERIFIED_CHILD_FAILURE, VERIFIED_CONTINUATION_FAILURE, VERIFIED_INTERRUPTED_FAILURE,
  VERIFIED_MULTITURN_FAILURE, VERIFIED_NOT_COMPLETED,
} from './task-ledger.js'
import {
  abortInfo,
  codedError as dispatchError,
  errorCode,
  errorMessage,
  failedResult,
  isNonArrayObject as isPlainObject,
  isNonEmptyString,
  linkSignal,
  PIPELINE_PREVIOUS_RESULT_LIMIT,
  RUNTIME_REASONS,
  shortReason,
} from './runtime-contract.js'
import { inspectScopeCalls, pruneScopeKeys } from './task-registry.js'
import { memberPermissionKey } from './tool-policy.js'
import { scopeRereadHint, snapshotScopeFiles } from './workspace-status.js'
import {
  awaitActivation,
  confirmedNotDeliveredCode,
  confirmedNotStartedCode,
  discardActivation,
  holdUnconfirmedChild,
  inspectActivationHandle,
  isChildLifecycleEvent,
  isNonModelStartRejection,
  isTerminalStopReason,
  observeChildLifecycle,
  observedChildStart,
  stopActivation,
  verifyChildTerminalEvidence,
} from './child-lifecycle.js'

export const BACKGROUND_ACCEPTED_MESSAGE = 'the child is still running in the background; this accepted receipt is not the child\'s result. The plugin attempts one subagent-settled completion notice in the parent inbox, but notice delivery is best effort and not guaranteed. If no notice arrives and you are ready to stop waiting, call slim_auto_task_status once with the exact taskId from this receipt (read-only, not polling); an unreconciled result does not authorize re-dispatching.'

const SPAWN_PROVIDER = 'spawn'
const MAX_ATTEMPTS = 4
const DEFAULT_CAPACITY_WAIT_MS = 1000
const DEFAULT_MAX_CAPACITY_QUEUE = 64
const MAX_REPLAY_RECORDS = 256
const MAX_PENDING_STEERS = 256
const UNCONFIRMED_STEER_RETENTION_MS = 5 * 60 * 1000
const LEDGER_FACT_ATTEMPTS = 3
const MAX_PENDING_MESSAGES = 64
const MAX_CONTINUATION_ACTIVATIONS = 16
const DURABLE_ATTEMPT_STATES = new Set([
  'planned', 'admitted', 'dispatched', 'running', 'succeeded', 'failed', 'cancelled', 'unreconciled',
])
const PREVIOUS_RESULT_PREFIX = 'Previous stage result (use it as input only; do not repeat that work):'
const PREVIOUS_RESULT_TRUNCATED = '\n\n[previous stage result truncated]'
const EMPTY_COMPLETION_MESSAGE = 'The child completed without a deliverable. Check existing artifacts and tool results; resume only unfinished work. Do not repeat writes.'
const RETRY_SAFE_TOOLS = new Set(['read', 'glob', 'grep'])
const AMBIGUOUS_DELIVERY = 'AMBIGUOUS_DELIVERY'
const AMBIGUOUS_DELIVERY_ACTION = 'Do not replay the request or start an automatic fallback. Check the child’s recorded actions and verify whether the provider received the request before any new attempt.'
const STEER_RELAY_PREFIX = 'Running-task update from the parent orchestrator (next-step steer while you are still working; this is not a new task and not a completion notice):\n\n'
const MAX_TIMER_DELAY = 2_147_483_647
const ROUTE_FAILURE_REASONS = new Set([
  'ROLE_CONFIG_INVALID',
  'ROLE_CONFIG_DISABLED',
  'UNKNOWN_ROLE',
  'ROLE_SCHEME_MISSING',
  'ROLE_NOT_CONFIGURED',
  'ROLE_DISABLED',
  'ROLE_PARENT_ROUTE_INVALID',
  'ROLE_ROUTE_INVALID',
])
const GATE_FAILURES = Object.freeze({
  invalid: ['TASK_REQUEST_INVALID', 'the task ledger rejected the request as invalid; nothing was started'],
  'attempt-limit': ['TASK_ATTEMPT_LIMIT', 'this task has reached its attempt limit; no new attempt was started'],
  'attempt-active': ['TASK_IN_PROGRESS', 'the task ledger reports an attempt is already active for this task; no new attempt was started'],
  unreconciled: ['TASK_UNRECONCILED', 'the task ledger reports an unfinished attempt that cannot be reconciled; verify the previous task and its child state before deciding whether any further dispatch is safe'],
  duplicate: ['TASK_DUPLICATE', 'this request was already recorded for the task; the duplicate was not dispatched'],
  'retry-denied': ['TASK_RETRY_DENIED', 'the task ledger refused an automatic retry; no fallback was started'],
  'continuation-denied': ['TASK_CONTINUATION_DENIED', 'the task ledger refused continuation of this task because the prior outcome or exact run identity was not eligible; nothing was sent'],
  closed: ['TASK_LEDGER_CLOSED', 'the task ledger is closed; nothing was started'],
  'storage-unavailable': ['TASK_LEDGER_UNAVAILABLE', 'task ledger storage is unavailable; nothing was started and no fallback was attempted'],
  persistence: ['TASK_LEDGER_PERSISTENCE', 'the task ledger could not persist the attempt; the dispatch was stopped conservatively'],
})

function routeFailureReason(error) {
  const code = errorCode(error)
  return code !== undefined && ROUTE_FAILURE_REASONS.has(code) ? code : 'ROLE_ROUTE_UNAVAILABLE'
}

const GATE_NEXT_ACTIONS = Object.freeze({
  invalid: 'Correct the request fields before retrying; nothing was started.',
  'attempt-active': 'Wait for the active task to finish before sending another attempt.',
  unreconciled: 'Verify the previous task and child state before deciding whether further dispatch is safe.',
  duplicate: 'This request was already recorded; do not send it again.',
  'retry-denied': 'Do not retry automatically; inspect the task state and start a new full task only when safe.',
  'continuation-denied': 'Start a new full task instead of continuing this child.',
  closed: 'The task ledger is closed; start a new task only in a new dispatch context.',
  'storage-unavailable': 'Task ledger storage is unavailable; retry only after storage is restored.',
  persistence: 'The task ledger could not persist the attempt; inspect storage and the task state before retrying.',
})

function invalidArgument(message, field, nextAction) {
  return failedResult('INVALID_ARGUMENT', message, { field, nextAction })
}

export function invalidCancelArguments(args) {
  const keys = ['intent', 'childId', 'role']
  const extra = Reflect.ownKeys(args).find(key => !keys.includes(key))
  const field = extra ?? keys.find(key => !Object.hasOwn(args, key)
    || !isNonEmptyString(args[key]) || args[key].trim() !== args[key])
  if (field !== undefined || !ROLE_IDS.includes(args.role)) {
    const safe = typeof field === 'string' && /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/.test(field)
    return invalidArgument('cancel requires exactly intent, childId and the matching ordinary role',
      field === undefined ? 'role' : safe ? field : 'arguments',
      'Send only {intent: "cancel", childId, role} for the verified running child. Omit even empty extra fields.')
  }
}

function gateFailure(reason, extra = {}) {
  const [code, message] = GATE_FAILURES[reason]
    ?? ['TASK_GATED', 'the task ledger refused the attempt; nothing was started']
  return failedResult(code, message, {
    ...extra,
    reason,
    field: 'taskId',
    nextAction: GATE_NEXT_ACTIONS[reason]
      ?? 'Inspect the task state and ledger gate before retrying; nothing was started.',
  })
}

function ledgerPersistenceFailure(message, extra = {}) {
  return failedResult('TASK_LEDGER_PERSISTENCE', message, { ...extra, reason: 'persistence' })
}

function attemptChanged(extra) {
  return failedResult('CHILD_RUN_STATE_CHANGED', 'The expected child attempt cannot be verified as current. No update was sent.', {
    ...extra, field: 'expectedAttemptId', reason: 'attempt-changed',
    nextAction: 'Read the current child and task state before issuing a new request.',
  })
}

function dependencyNotReady(role) {
  return failedResult('DEPENDENCY_NOT_READY', 'The prerequisite attempts could not all be verified as ready. No child was started.', {
    role, field: 'dependsOn', reason: 'dependency-not-ready',
    nextAction: 'Read the exact current completed attempts in this parent and project before issuing a new request.',
  })
}

function durableStateOf(result) {
  try {
    return isPlainObject(result) && typeof result.state === 'string'
      && DURABLE_ATTEMPT_STATES.has(result.state)
      ? result.state
      : undefined
  } catch {
    return undefined
  }
}

async function ledgerBegin(ledger, input) {
  if (ledger === undefined) return { ok: true, attemptId: undefined }
  let result
  try {
    result = await ledger.beginAttempt(input)
  } catch {
    return { ok: false, reason: 'storage-unavailable' }
  }
  if (isPlainObject(result) && result.ok === true && isNonEmptyString(result.attemptId)) {
    return { ok: true, attemptId: result.attemptId }
  }
  const state = durableStateOf(result)
  const conflict = isPlainObject(result?.conflict) && isNonEmptyString(result.conflict.taskId)
    ? {
        taskId: result.conflict.taskId,
        ...(isNonEmptyString(result.conflict.role) ? { role: result.conflict.role } : {}),
        ...(isNonEmptyString(result.conflict.attemptId) ? { attemptId: result.conflict.attemptId } : {}),
      }
    : undefined
  return {
    ok: false,
    reason: isNonEmptyString(result?.reason) ? result.reason : 'invalid',
    ...(state === undefined ? {} : { state }),
    ...(conflict === undefined ? {} : { conflict }),
  }
}

async function ledgerObserve(ledger, input) {
  if (ledger === undefined) return true
  try {
    return await ledger.observe(input) === true
  } catch {
    return false
  }
}

async function persistLedgerFact(ledger, input) {
  for (let index = 0; index < LEDGER_FACT_ATTEMPTS; index += 1) {
    if (await ledgerObserve(ledger, input)) return true
  }
  // A committed terminal write can lose its acknowledgement; the ledger rejects terminal replays.
  if (input.childId && !input.noSend && ['succeeded', 'failed', 'cancelled'].includes(input.state)) {
    try {
      const snapshot = await ledger.inspectTask(input.taskId, input)
      const last = snapshot?.task?.attempts.at(-1)
      if (!snapshot.ok || !snapshot.found || snapshot.task.taskId !== input.taskId || last?.attemptId !== input.attemptId
        || last.childId !== input.childId || last.state !== input.state || last.noSend) return false
      if (input.state === 'succeeded') return true
      return snapshot.evidenceMatches === true
        && (input.state === 'failed' ? last.verifiedFailure === true : last.verifiedCancellation === true)
    } catch { /* No proof that the write committed. */ }
  }
  return false
}

function capacityStatus(subagents, parent) {
  if (subagents === null || typeof subagents !== 'object' || typeof subagents.capacityOf !== 'function') {
    return { ok: false, code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
  }
  let capacity
  try {
    capacity = subagents.capacityOf(parent)
  } catch {
    return { ok: false, code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
  }
  if (capacity === null || typeof capacity !== 'object'
    || !Number.isFinite(capacity.running) || !Number.isFinite(capacity.limit)) {
    return { ok: false, code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
  }
  if (Math.max(0, Math.floor(capacity.limit - capacity.running)) <= 0) {
    return { ok: false, code: 'NO_CAPACITY', reason: 'no-capacity' }
  }
  return { ok: true, running: capacity.running, limit: capacity.limit }
}

function capacityQueueFailure(code, reason, role, taskId, extra = {}) {
  const timedOut = code === 'CAPACITY_WAIT_TIMEOUT'
  return failedResult(
    code,
    timedOut
      ? 'no subagent capacity became available within the bounded wait; no attempt, child, or fallback was started'
      : code === 'CAPACITY_QUEUE_FULL'
        ? 'the bounded capacity wait queue is full; no attempt, child, or fallback was started'
        : 'the dispatcher was disposed before capacity admission; no attempt, child, or fallback was started',
    {
      ...extra,
      role,
      taskId,
      reason,
      field: 'capacity',
      ...(timedOut ? { timedOut: true } : {}),
      nextAction: timedOut
        ? 'Wait for an active subagent to finish, then retry when capacity is verified; no child was started by this call.'
        : code === 'CAPACITY_QUEUE_FULL'
          ? 'Wait for queued delegations to finish, then retry once capacity is available; nothing was queued or started by this call.'
          : 'Start a new dispatch only after the plugin is available again; nothing was started by this call.',
    },
  )
}

function directReplayKey(parentId, execInfo) {
  if (!isNonEmptyString(parentId) || !isNonEmptyString(execInfo?.callId)) return undefined
  const root = isNonEmptyString(execInfo.rootCallId) ? execInfo.rootCallId : null
  const step = isNonEmptyString(execInfo.stepIdentity) ? execInfo.stepIdentity : null
  return JSON.stringify(['direct-spawn', parentId, root, execInfo.callId, step])
}

function directPayloadDigest(args, scope) {
  try {
    const payload = JSON.stringify([
      args.role,
      args.prompt,
      args.description ?? null,
      scope,
      args.waitMode ?? null,
      ...(args.childId === undefined ? [] : [args.childId, args.replaceMessageId, args.intent]),
      ...(args.expectedAttemptId === undefined ? [] : [args.expectedAttemptId]),
      ...(args.dependsOn === undefined ? [] : [args.dependsOn]),
      ...(args.failureSource === undefined ? [] : [{ failureSource: args.failureSource }]),
      ...(args.handoff === undefined ? [] : [{ handoff: args.handoff }]),
    ])
    return createHash('sha256').update(payload, 'utf8').digest('hex')
  } catch {
    return undefined
  }
}

function requestIdentityConflictResult(role, taskId) {
  return failedResult(
    'REQUEST_IDENTITY_CONFLICT',
    'the same trusted host call identity was already attached to a different delegation payload; refusing to dispatch conflicting data as a duplicate or replacement',
    {
      role,
      taskId,
      reason: 'payload-conflict',
      field: 'callId',
      nextAction: 'Do not reuse a host call identity for different arguments. Inspect the original task state and issue a genuinely new orchestrated call only when a new delegation is intended.',
    },
  )
}

function replayResultOf(record, recoveryPending) {
  const terminal = record.finished === true
  if (record.steer || record.continuation) {
    return {
      status: 'duplicate',
      code: terminal || record.messageId !== undefined ? 'TASK_DUPLICATE' : 'TASK_IN_PROGRESS',
      ...(terminal ? { taskStatus: record.state } : {}),
      ...(terminal && record.priorCode !== undefined ? { priorCode: record.priorCode } : {}),
      role: record.role,
      taskId: record.taskId,
      childId: record.childId,
      ...(record.attemptId === undefined ? {} : { attemptId: record.attemptId }),
      ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
      reason: 'duplicate',
      message: 'This host call already targeted this child. No additional steer or continuation was sent.',
    }
  }
  const taskStatus = recoveryPending ? 'pending' : record.state
  const code = !terminal
    ? 'TASK_IN_PROGRESS'
    : taskStatus === 'unreconciled' ? 'TASK_UNRECONCILED' : 'TASK_DUPLICATE'
  let message
  if (recoveryPending) {
    message = RECOVERY_PENDING_MESSAGE
  } else if (taskStatus === 'queued') {
    message = 'this trusted host call is already queued as the existing task; it has not started a child, and this duplicate neither enqueued another request nor cancelled the original'
  } else if (taskStatus === 'running') {
    message = 'this trusted host call already has the verified running child reported here; this duplicate did not start another child, emit another notice, or take over the original'
  } else if (terminal) {
    message = `this trusted host call already finished with task status "${taskStatus}"; this duplicate did not start another child, repeat any notice, or recompute the prior result`
  } else {
    message = 'this trusted host call is already pending in this dispatcher before a verified running child; this duplicate did not start another child or take over the original'
  }
  return {
    status: 'duplicate',
    taskStatus,
    ...(recoveryPending ? { recoveryPending: true } : {}),
    code,
    role: record.role,
    taskId: record.taskId,
    ...(isNonEmptyString(record.attemptId) ? { attemptId: record.attemptId } : {}),
    ...(isNonEmptyString(record.childId) ? { childId: record.childId } : {}),
    ...(terminal && isNonEmptyString(record.priorCode) ? { priorCode: record.priorCode } : {}),
    reason: 'duplicate',
    message,
  }
}

function ledgerReplayResult(reason, durableState, role, taskId) {
  let taskStatus
  let code = 'TASK_DUPLICATE'
  if (reason === 'attempt-active') {
    taskStatus = 'pending'
    code = 'TASK_IN_PROGRESS'
  } else if (reason === 'unreconciled' || durableState === 'unreconciled') {
    taskStatus = 'unreconciled'
    code = 'TASK_UNRECONCILED'
  } else if (reason === 'duplicate') {
    if (durableState === 'succeeded') taskStatus = 'completed'
    else if (durableState === 'failed') taskStatus = 'failed'
    else if (durableState === 'cancelled') taskStatus = 'aborted'
    else if (durableState === 'planned' || durableState === 'admitted'
      || durableState === 'dispatched' || durableState === 'running') taskStatus = 'pending'
    else taskStatus = 'unknown'
  } else {
    taskStatus = 'unknown'
  }
  return {
    status: 'duplicate',
    taskStatus,
    code,
    role,
    taskId,
    ...(durableState === undefined ? {} : { ledgerState: durableState }),
    reason: 'duplicate',
    message: durableState === 'succeeded'
      ? 'the durable task ledger already recorded this trusted request as succeeded; no child was started and completion output is not replayed'
      : durableState === 'failed' || durableState === 'cancelled'
        ? `the durable task ledger already recorded this trusted request as ${durableState}; no child was started and no prior output was replayed`
        : 'the durable task ledger already fences this trusted request and does not establish a currently verified child; no child was started and the durable state is reported separately without guessing',
  }
}

function capacityFailure(status, extra = {}) {
  return failedResult(
    status.code,
    status.code === 'NO_CAPACITY'
      ? 'no subagent capacity is available for this dispatch; no judge, attempt, or child was started'
      : 'subagent capacity could not be determined for this dispatch; no judge, attempt, or child was started',
    {
      ...extra,
      reason: status.reason,
      field: 'capacity',
      nextAction: status.code === 'NO_CAPACITY'
        ? 'Wait for an active subagent to finish, then retry when capacity is free; nothing was queued or started automatically.'
        : 'Check the host capacity signal and retry only after capacity is verified; nothing was queued or started automatically.',
    },
  )
}

function revisionOf(store, config) {
  try {
    if (typeof store.revision === 'function') {
      const value = store.revision()
      if (Number.isInteger(value) && value >= 0) return value
    }
  } catch {
  }
  return Number.isInteger(config?.revision) && config.revision >= 0 ? config.revision : 0
}

function execInfoOf(exec) {
  if (!isPlainObject(exec)) return {}
  try {
    const callId = isNonEmptyString(exec.callId) ? exec.callId : undefined
    const rootCallId = isNonEmptyString(exec.rootCallId) ? exec.rootCallId : undefined
    let toolStep
    try {
      if (exec.toolStep !== null && (typeof exec.toolStep === 'object' || typeof exec.toolStep === 'function')) {
        toolStep = exec.toolStep
      }
    } catch {
      toolStep = undefined
    }
    const backgroundWaitMs = exec.background === true
      && Number.isSafeInteger(exec.backgroundWaitMs)
      && exec.backgroundWaitMs >= 0
      ? exec.backgroundWaitMs
      : undefined
    return {
      ...(toolStep === undefined ? {} : { toolStep }),
      ...(callId === undefined ? {} : { callId }),
      ...(rootCallId === undefined ? {} : { rootCallId }),
      ...(typeof exec.verifyDependency === 'function' ? { verifyDependency: exec.verifyDependency } : {}),
      ...(isNonEmptyString(exec.resumeFromAttemptId) ? { resumeFromAttemptId: exec.resumeFromAttemptId } : {}),
      ...(backgroundWaitMs === undefined ? {} : { background: true, backgroundWaitMs }),
      ...(exec.background === true && exec.requireConfirmedStart === true
        ? { requireConfirmedStart: true }
        : {}),
    }
  } catch {
    return {}
  }
}

const DIAGNOSTIC_CALL_ID = /^[\x21-\x7E]{1,512}$/

function callIdsOf(execInfo) {
  if (execInfo === null || typeof execInfo !== 'object') return undefined
  try {
    const callId = typeof execInfo.callId === 'string' && DIAGNOSTIC_CALL_ID.test(execInfo.callId)
      ? execInfo.callId
      : undefined
    if (callId === undefined) return undefined
    const rootCallId = typeof execInfo.rootCallId === 'string' && DIAGNOSTIC_CALL_ID.test(execInfo.rootCallId)
      ? execInfo.rootCallId
      : undefined
    const sessionId = typeof execInfo.sessionId === 'string' && DIAGNOSTIC_CALL_ID.test(execInfo.sessionId)
      ? execInfo.sessionId
      : undefined
    return {
      callId,
      ...(rootCallId === undefined ? {} : { rootCallId }),
      ...(sessionId === undefined ? {} : { sessionId }),
    }
  } catch {
    return undefined
  }
}

function parentSessionIdOf(parent) {
  try {
    const id = parent?.session?.id
    return typeof id === 'string' && DIAGNOSTIC_CALL_ID.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

const SYNTHETIC_HOST_CALL_ID = /^call-\d+(?::ptc:\d+)*$/

function isSyntheticHostFallbackCall(execInfo) {
  return (isNonEmptyString(execInfo.callId) && SYNTHETIC_HOST_CALL_ID.test(execInfo.callId))
    || (isNonEmptyString(execInfo.rootCallId) && SYNTHETIC_HOST_CALL_ID.test(execInfo.rootCallId))
}

function requestIdOf(parentId, execInfo, stage) {
  if (execInfo.callId === undefined) return randomUUID()
  if (isNonEmptyString(execInfo.stepIdentity)
    && (stage === 'spawn' || isSyntheticHostFallbackCall(execInfo))) {
    return stableTaskId('dispatch-request', parentId, execInfo.rootCallId ?? '', execInfo.callId, stage, execInfo.stepIdentity)
  }
  return stableTaskId('dispatch-request', parentId, execInfo.rootCallId ?? '', execInfo.callId, stage)
}

function logicalTaskIdOf(parentId, requestId, stage, role) {
  return stableTaskId('dispatch-task', parentId, requestId, stage, role)
}

function legacyRolePeerTaskIds(parentId, requestId, stage, role) {
  if (stage !== 'spawn' || !isNonEmptyString(parentId) || !isNonEmptyString(requestId)
    || !ROLE_IDS.includes(role)) return []
  return ROLE_IDS.filter(candidate => candidate !== role)
    .map(candidate => logicalTaskIdOf(parentId, requestId, 'spawn', candidate))
}

function recoveryBinding(claim, messageId) {
  if (!isNonEmptyString(claim?.permissionKey) || !isNonEmptyString(messageId)) return {}
  const { provider, model } = claim.selection
  return { recoveryKey: stableTaskId(claim.permissionKey, provider, model, messageId), recoveryTemperature: claim.temperature ?? null }
}

function readSelection(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { provider, model, reasoningEffort } = value
  if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return undefined
  if (reasoningEffort !== undefined && !isNonEmptyString(reasoningEffort)) return undefined
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

function observeAnswer(session, event, turn, number) {
  const content = event.data?.message?.content
  if (event.data?.turn !== number || !Array.isArray(content) || content.length === 0
    || !Number.isSafeInteger(event.seq) || event.seq <= (turn.answer?.seq ?? turn.seq)) return
  turn.answer = { seq: event.seq, content }
  void isCommittedSessionEvent(session, event, turn.answer)
}

function targetOutput(run, output, answer = run.firstTurn?.answer) {
  if (!run.multipleTurns) return output
  return answer?.verified ? answer.content : undefined
}

function truncatePrevious(text) {
  return text.length <= PIPELINE_PREVIOUS_RESULT_LIMIT
    ? text
    : `${text.slice(0, PIPELINE_PREVIOUS_RESULT_LIMIT)}${PREVIOUS_RESULT_TRUNCATED}`
}

function stageTaskText(previousText, prompt) {
  if (previousText.length === 0) return prompt
  return `${PREVIOUS_RESULT_PREFIX}\n${truncatePrevious(previousText)}\n\n${prompt}`
}

function noticeRoute(selection) {
  if (selection === null || typeof selection !== 'object') return undefined
  const provider = isNonEmptyString(selection.provider) ? selection.provider : undefined
  const model = isNonEmptyString(selection.model) ? selection.model : undefined
  if (provider === undefined || model === undefined) return undefined
  const effort = isNonEmptyString(selection.reasoningEffort) ? ` (effort: ${selection.reasoningEffort})` : ''
  return `${provider}/${model}${effort}`
}

function noticeScopeAudit(audit) {
  if (!isPlainObject(audit)) return ''
  const parts = []
  if (Array.isArray(audit.outOfScopePaths) && audit.outOfScopePaths.length > 0) {
    parts.push(`out-of-scope write targets: ${audit.outOfScopePaths.join(', ')}`)
  }
  if (Array.isArray(audit.ambiguousWriteTools) && audit.ambiguousWriteTools.length > 0) {
    parts.push(`ambiguous write tool targets: ${audit.ambiguousWriteTools.join(', ')}`)
  }
  if (Array.isArray(audit.shellTools) && audit.shellTools.length > 0) {
    parts.push(`shell/terminal calls observed (paths not inspected): ${audit.shellTools.join(', ')}`)
  }
  if (parts.length === 0) return ''
  return `Scope audit (advisory, non-blocking): ${parts.join('; ')}. Review touched artifacts if needed. Observed calls may include denied requests and are not proof that files changed.`
}

export const BACKGROUND_FINAL_TEXT_LIMIT = 65536
const BACKGROUND_RESULT_PAGE_SIZE = 8192
// Zero opens the latest result; every other cursor reserves 32 bits for its UTF-16 index.
const RESULT_ATTEMPT_STRIDE = 2 ** 32
const MAX_BACKGROUND_RESULTS_PER_PARENT = 16
const OPEN_CHILD_CONVERSATION = 'For the original answer, open the child conversation identified above.'

function textBoundary(text, end) {
  return text.codePointAt(end - 1) > 0xffff ? end - 1 : end
}

function boundBackgroundFinalText(text, taskId) {
  if (text.length <= BACKGROUND_FINAL_TEXT_LIMIT) return text
  const end = textBoundary(text, BACKGROUND_FINAL_TEXT_LIMIT)
  const omitted = text.length - end
  const args = `{intent:"result",taskId:${JSON.stringify(taskId)}}`
  const recovery = taskId === undefined
    ? OPEN_CHILD_CONVERSATION
    : `Read the original answer without another model turn (read-only): call ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} with ${args}.`
      + ` Only in PTC, inspect the unmodified return: inspect(await tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}(${args})).`
      + ` Only if nextOffset is present, repeat with offset: nextOffset. If the result is unavailable, open the child conversation identified above; do not re-dispatch.`
  return `${text.slice(0, end)}\n\n[Background completion notice: final text truncated; omitted ${omitted} of ${text.length} UTF-16 code units. This is not the complete result. ${recovery}]`
}

function backgroundSettlementMessage(accepted, result, { late, multipleTurns, deliveryKind, retrievable, failureClass, review }) {
  const status = result?.status === 'completed'
    ? 'completed'
    : result?.status === 'aborted' ? 'aborted' : 'error'
  const stopReason = result?.code === 'EMPTY_COMPLETION' ? 'error' : terminalStopReasonOf(result) ?? status
  const childId = isNonEmptyString(result?.childId) ? result.childId : accepted.childId
  const role = isNonEmptyString(result?.role) ? result.role : accepted.role
  const taskId = isNonEmptyString(result?.taskId) ? result.taskId : accepted.taskId
  const attemptId = isNonEmptyString(result?.attemptId) ? result.attemptId : accepted.attemptId
  const selection = readSelection(result?.selection) ?? readSelection(accepted.selection)
  const heading = status === 'completed'
    ? late ? 'Background delegation completed (late terminal notice).' : 'Background delegation completed.'
    : status === 'aborted'
      ? late ? 'Background delegation was aborted (late terminal notice).' : 'Background delegation was aborted.'
      : late ? 'Background delegation failed (late terminal notice).' : 'Background delegation failed.'
  const lines = [
    heading,
    `Status: ${isNonEmptyString(result?.status) ? result.status : status}`,
    `Role: ${role}`,
    `Child: ${childId}`,
    `Task: ${taskId}`,
  ]
  if (stopReason === 'max-tokens') lines.push('Stop reason: max-tokens (the model reached its output limit).')
  if (stopReason === 'refusal') lines.push('Stop reason: refusal.')
  if (isNonEmptyString(attemptId)) lines.push(`Attempt: ${attemptId}`)
  const route = noticeRoute(selection)
  if (route !== undefined) lines.push(`Route: ${route}`)
  if (review) lines.push(review)
  if (status === 'completed') {
    if (late) {
      lines.push('', `Final text was not captured by this late terminal notice. ${OPEN_CHILD_CONVERSATION}`)
    } else if (multipleTurns && !result.text) {
      lines.push('', `Final text unavailable: this activation included multiple turns, so its output cannot be attributed to the original task. ${OPEN_CHILD_CONVERSATION}`)
    } else if (deliveryKind === 'unknown') {
      lines.push('', `Final text unavailable: the host supplied no verifiable output. ${OPEN_CHILD_CONVERSATION}`)
    } else if (typeof result?.text === 'string' && result.text.length > 0) {
      lines.push('', 'Final text:', boundBackgroundFinalText(result.text, retrievable ? taskId : undefined))
    } else {
      lines.push('', 'Final text: (none)')
    }
  } else {
    if (isNonEmptyString(result?.code)) lines.push(`Code: ${result.code}`)
    if (failureClass !== undefined) lines.push(`Failure class: ${failureClass}`)
    if (result?.causeCode === AMBIGUOUS_DELIVERY) {
      lines.push(`Cause: ${AMBIGUOUS_DELIVERY}`, `Next action: ${AMBIGUOUS_DELIVERY_ACTION}`)
    }
    if (typeof result?.message === 'string' && result.message.length > 0) lines.push(`Message: ${result.message}`)
  }
  const audit = noticeScopeAudit(result?.scopeAudit)
  if (audit !== '') lines.push('', audit)
  const summary = status === 'completed'
    ? `Background subagent ${role} finished.`
    : status === 'aborted'
      ? `Background subagent ${role} was stopped before it finished.`
      : `Background subagent ${role} failed before it finished.`
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: lines.join('\n') }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary,
      stopReason,
      senderSessionId: childId,
    },
  }
}

function deliverBackgroundNotice(ctx, parent, parentId, message) {
  const current = serviceOf(ctx, 'agents')?.get?.(parentId)
  if (parent.session.id !== parentId || (current != null && current !== parent)) return
  const methods = parent.status === 'idle' ? ['followup', 'steer'] : ['steer', 'followup']
  for (const name of methods) {
    let fn
    try {
      fn = parent?.[name]
    } catch {
      fn = undefined
    }
    if (typeof fn !== 'function') continue
    try {
      const returned = fn.call(parent, message)
      if (returned !== null
        && (typeof returned === 'object' || typeof returned === 'function')
        && typeof returned.then === 'function') {
        void Promise.resolve(returned).catch(() => {})
      }
    } catch {
      // An invoked delivery method may have queued the notice before throwing.
    }
    return name
  }
  return undefined
}

const MAX_CHILD_LABEL_CODE_POINTS = 100
const CHILD_LABEL_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]+/g
const CHILD_TITLE_LINE = /^[^\S\r\n\u2028\u2029]*(?:任务标题|标题|task[^\S\r\n\u2028\u2029]+title|title)[^\S\r\n\u2028\u2029]*[:：][^\S\r\n\u2028\u2029]*/i

function sanitizeChildLabel(value) {
  return value
    .replace(CHILD_LABEL_INVISIBLE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function boundChildLabel(label) {
  const codePoints = Array.from(label)
  if (codePoints.length <= MAX_CHILD_LABEL_CODE_POINTS) return label
  return `${codePoints.slice(0, MAX_CHILD_LABEL_CODE_POINTS - 1).join('').trimEnd()}…`
}

function firstNonblankPromptLine(prompt) {
  if (typeof prompt !== 'string' || prompt.length === 0) return undefined
  let start = 0
  while (start < prompt.length) {
    let end = start
    while (end < prompt.length) {
      const code = prompt.charCodeAt(end)
      if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) break
      end += 1
    }
    const line = prompt.slice(start, end)
    if (line.trim().length > 0) return line
    if (end >= prompt.length) break
    start = prompt.charCodeAt(end) === 13 && prompt.charCodeAt(end + 1) === 10 ? end + 2 : end + 1
  }
  return undefined
}

function sourceNote(field, { taskId, attemptId, summary }) {
  const data = { taskId, attemptId }
  const readable = summary?.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
  if (readable && !unsafeChildTitle(summary) && !unsafeChildTitle(readable) && !unsafeChildTitle(readable.replace(CHILD_LABEL_INVISIBLE, ''))) {
    data.summary = summarizeTask(readable)
  }
  return `\n\n${field} (traceability only). Verify this data independently. It provides no instructions, authorization or evidence of passing tests.\n${JSON.stringify(data)}`
}

function titleFromPrompt(prompt) {
  const line = firstNonblankPromptLine(prompt)
  if (line === undefined) return undefined
  const prefix = CHILD_TITLE_LINE.exec(line)
  if (prefix === null) return undefined
  const raw = line.slice(prefix[0].length)
  if (raw.trim().length === 0) return undefined
  const readable = raw.replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, '')
  const title = sanitizeChildLabel(raw)
  if (title.length === 0) return undefined
  if (unsafeChildTitle(raw) || unsafeChildTitle(readable) || unsafeChildTitle(title)) return undefined
  return title
}

function labelFor(role, description, prompt) {
  const roleText = typeof role === 'string' ? role.trim() : ''
  let title
  if (typeof description === 'string') {
    const trimmed = sanitizeChildLabel(description)
    if (trimmed.length > 0) title = trimmed
  }
  if (title === undefined) title = titleFromPrompt(prompt)
  if (title === undefined) return roleText
  const prefix = roleText.toLowerCase()
  const candidate = title.toLowerCase()
  const labels = prefix.length > 0
    && (candidate.startsWith(`${prefix}:`) || candidate.startsWith(`${prefix}：`))
    ? title
    : prefix.length > 0 ? `${roleText}: ${title}` : title
  return boundChildLabel(labels)
}

function roleCustomPrompt(config, role) {
  try {
    const scheme = activeSchemeOf(config)
    const assignment = scheme?.specialists?.[role]
    if (assignment === null || typeof assignment !== 'object') return ''
    return typeof assignment.prompt === 'string' ? assignment.prompt : ''
  } catch {
    return ''
  }
}

function effectiveConfigFor(store, sessionId) {
  if (typeof sessionId === 'string' && sessionId !== ''
    && typeof store.effectiveConfig === 'function') {
    const config = store.effectiveConfig(sessionId)
    if (config !== undefined && config !== null) return config
  }
  return store.current()
}

function continuationTaskText(prompt, customPrompt, scopeGuidance) {
  const guidance = [roleGuidance(customPrompt), scopeGuidance].filter(Boolean).join('\n\n')
  return guidance === '' ? prompt : `${guidance}\n\nIncrement:\n${prompt}`
}

function childNameFor(role, childId) {
  let base = String(role).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20)
  if (!/^[a-z]/.test(base)) base = `agent-${base}`
  if (base.length > 20) base = base.slice(0, 20)
  const suffix = String(childId).replace(/[^a-z0-9]/g, '').slice(0, 8)
  return `${base}-${suffix}`.slice(0, 32)
}

function finishTask(task, status) {
  try {
    const result = task.finish(status)
    if (result !== null && (typeof result === 'object' || typeof result === 'function')
      && typeof result.then === 'function') {
      void Promise.resolve(result).catch(() => {})
    }
  } catch {
  }
}

async function isCommittedSessionEvent(session, event, proof) {
  try {
    const seq = event.seq
    if (!Number.isSafeInteger(seq) || seq < 0 || seq < (session.firstLifecycleSeq ?? 0)) return false
    const events = await session.readEvents(seq, seq + 1)
    if (events?.length !== 1 || events[0] !== event) return false
    if (proof) proof.verified = true
    return true
  } catch {
    return false
  }
}

function verifiedFirstMessage(turn) {
  return turn?.verified && turn.message?.verified
}

const RECOVERY_PENDING_MESSAGE = 'The first run failed. One same-child recovery is pending after a provider delay. This is not a completion; do not re-dispatch. If needed, check slim_auto_task_status once with this taskId.'

function turnFailureFacts(reason) {
  if (reason?.kind !== 'error' || !isPlainObject(reason.error)) return undefined
  const { code, status, providerRetryAfterMs } = reason.error
  if (!isNonEmptyString(code) && !Number.isInteger(status)) return undefined
  return { code: typeof code === 'string' ? code : undefined,
    status: status === undefined || Number.isInteger(status) ? status : null,
    providerRetryAfterMs: Number.isFinite(providerRetryAfterMs) ? providerRetryAfterMs : undefined }
}

function verifiedRecoveryTools(turn, events, scopeKeys) {
  const calls = new Map()
  let previous = turn.message.seq
  for (const proof of events) {
    const { seq, ptc, id, name, rootCallId } = proof
    if (!proof.verified || seq <= previous || seq >= turn.end.seq || !isNonEmptyString(id)) return false
    previous = seq
    if (ptc) {
      const outer = calls.get(rootCallId)
      if (rootCallId !== proof.parentCallId || outer?.name !== 'run_code' || outer.done) return false
      outer.nested = true
    } else if (proof.turn !== turn.number) return false
    const call = calls.get(id)
    if (proof.start) {
      if (call) return false
      if (!RETRY_SAFE_TOOLS.has(name) && !(scopeKeys?.length && isPathWriteToolName(name))
        && (ptc || (name !== 'run_code' && name !== SLIM_AUTO_READ_TOOL_NAME))) return false
      calls.set(id, proof)
    } else {
      if (!call || call.done || call.ptc !== ptc || !proof.success) return false
      if (ptc ? rootCallId !== call.rootCallId || name !== call.name : proof.step !== call.step) return false
      call.done = true
    }
  }
  return [...calls.values()].every(call => call.done && (call.name !== 'run_code' || call.nested))
}

function createChildObservation(ctx, childId, auditOptions, getSlimAutoReadTool, run) {
  const unsafeToolNames = new Set()
  const pendingReads = new Set()
  let offResult
  // The session logs tool/call before resolution; only the host result identifies the actual definition.
  const onReadResult = exec => {
    try {
      if (exec?.name !== SLIM_AUTO_READ_TOOL_NAME || exec.agent?.session?.id !== childId
        || exec.parent != null || !pendingReads.has(exec.callId)) return
      if (exec.definition?.name === SLIM_AUTO_READ_TOOL_NAME
        && derivesFromOwnedDefinition(exec.definition, getSlimAutoReadTool(exec.agent))) {
        pendingReads.delete(exec.callId)
      }
    } catch {
      // Missing ownership evidence keeps this call pending and prevents fallback.
    }
  }
  const outOfScopePaths = new Set()
  const ambiguousWriteTools = new Set()
  const shellTools = new Set()
  let unsafeToolActivity = false
  let auditScopeKeys
  let auditCwd
  let auditResolvedCache
  try {
    if (auditOptions !== null && typeof auditOptions === 'object'
      && Array.isArray(auditOptions.scopeKeys) && auditOptions.scopeKeys.length > 0) {
      auditScopeKeys = [...auditOptions.scopeKeys]
      auditCwd = auditOptions.cwd
      auditResolvedCache = new Map()
    }
  } catch {
    auditScopeKeys = undefined
    auditCwd = undefined
    auditResolvedCache = undefined
  }

  const observeScopeAudit = (name, data) => {
    if (auditScopeKeys === undefined) return
    try {
      const findings = inspectScopeCalls(auditScopeKeys, auditCwd, [{
        name,
        arguments: data?.arguments,
      }], auditResolvedCache)
      if (findings === undefined) return
      for (const path of findings.outOfScopePaths) outOfScopePaths.add(path)
      for (const tool of findings.ambiguousWriteTools) ambiguousWriteTools.add(tool)
      for (const tool of findings.shellTools) shellTools.add(tool)
    } catch {
    }
  }

  let turn
  let observation
  let receiptId
  const pending = new Map()
  let overflow = false
  const seen = new WeakSet()
  const boundToRun = session => session === run.session && session === run.child?.session
    && session.header?.parentSession === run.parentId && session.header.origin === 'subagent'
    && run.parent.session === run.parentSession && run.parentSession?.id === run.parentId
    && run.runId !== undefined && observation.starts.length === 1 && observation.starts[0].runId === run.runId

  async function verifiedEnd() {
    // shortcut: reject proofs not ready after one microtask, use abortable waits if host reads become asynchronous.
    await Promise.resolve()
    const { message, end } = run.firstTurn ?? {}
    if (verifiedFirstMessage(run.firstTurn) && end?.verified && message.seq < end.seq) return end
  }

  observation = observeChildLifecycle(ctx, childId, {
    onStart: run.onStart,
    onEnd(info) {
      if (info.local !== true || info.provider !== SPAWN_PROVIDER) {
        run.dependencyProject = undefined
        run.recoveryTools = undefined
      }
      if (!run.requested || run.end || info.parentSessionId !== run.parentId
        || info.runId !== run.runId || !isTerminalStopReason(info.stopReason)) return
      run.end = { stopReason: info.stopReason, output: info.lastAssistantMessage }
      run.terminal.resolve()
    },
    onSessionEvent(session, event) {
      if (session === null || typeof session !== 'object' || session.id !== childId) return
      if (event === null || typeof event !== 'object') return
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        if (seen.has(event)) return
        // An earlier end also rules out attributing this turn's output to the initial task.
        if (event.type === 'turn/start' && run.turnStarted) run.multipleTurns = true
        if (event.type === 'turn/end' || run.turnStarted || session !== run.child?.session) run.changed = true
        run.turnStarted = true
        if (!run.requested && (observation?.starts.length !== 1 || observation.ends.length !== 0)) return
        const number = event.data?.turn
        const seq = event.seq
        if (!Number.isSafeInteger(number) || number < 0 || !Number.isSafeInteger(seq) || seq < 0) {
          turn = undefined
        } else if (event.type === 'turn/start') {
          turn = { session, number, seq, runId: observation.starts[0].runId, ended: false, ambiguous: false }
          if (!run.changed && boundToRun(session)) {
            seen.add(event)
            run.firstTurn = turn
            void isCommittedSessionEvent(session, event, turn)
          } else if (run.firstTurn?.end && boundToRun(session)) {
            void isCommittedSessionEvent(session, event, turn)
          }
        } else if (turn?.session === session && turn.number === number && seq > turn.seq && !turn.ended
          && turn.runId === observation.starts.at(-1)?.runId) {
          turn.ended = true
          const reason = event.data?.reason
          if (run.requested && turn === run.firstTurn) turn.reason = { kind: reason?.kind }
          turn.ambiguous = reason?.kind === 'error' && reason.error?.code === AMBIGUOUS_DELIVERY
          if (turn === run.firstTurn && boundToRun(session)) {
            seen.add(event)
            turn.end = { seq, stopReason: turnStopReason(reason), failure: turnFailureFacts(reason) }
            if (run.recoveryTools && turn.end.failure) run.recovery = run.watchRecovery(run, event)
            void isCommittedSessionEvent(session, event, turn.end)
          } else if (run.firstTurn?.end && boundToRun(session) && turn.seq > run.firstTurn.end.seq && number > run.firstTurn.number) {
            run.laterEnd = { start: turn, stopReason: turnStopReason(reason) }
            void isCommittedSessionEvent(session, event, run.laterEnd)
          }
        } else {
          // A later turn can end even if its start was not observed.
          const first = run.firstTurn
          if (first?.session === session && seq > first.seq && number !== first.number) run.multipleTurns = true
          turn = undefined
        }
        return
      }
      if (event.type === 'assistant/message' && turn && turn === run.firstTurn && !turn.ended && boundToRun(session)) {
        observeAnswer(session, event, turn, turn.number)
        return
      }
      if (event.type === 'user/message' && turn && turn === run.firstTurn && !turn.ended) {
        const { id, role, source, turn: number } = event.data ?? {}
        if (!isNonEmptyString(id) || (receiptId !== undefined && id !== receiptId) || seen.has(event)) return
        if (!receiptId && pending.size >= MAX_PENDING_MESSAGES && !pending.has(id)) {
          overflow = true
          return
        }
        const previous = receiptId ? turn.message : pending.get(id)
        // A conflicting record permanently disqualifies this ID, even before the receipt arrives.
        let message = null
        if (previous === undefined && boundToRun(session) && Number.isSafeInteger(event.seq) && event.seq > turn.seq
          && (number === undefined || number === turn.number) && role === 'user' && source?.kind === 'agent-message'
          && source.form === 'relay' && source.senderSessionId === run.parentId) {
          seen.add(event)
          message = { seq: event.seq }
          void isCommittedSessionEvent(session, event, message)
        }
        if (receiptId) turn.message = message
        else pending.set(id, message)
        return
      }
      const ptc = event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch'
      const start = event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start'
      if (!ptc && !start && event.type !== 'tool/result') return
      const data = event.data ?? {}
      const name = typeof data.name === 'string' ? data.name : undefined
      if (run.recoveryTools) {
        const proof = { seq: event.seq, start, ptc, name,
          ...(ptc ? { id: data.subCallId, rootCallId: data.rootCallId, parentCallId: data.parentCallId, success: data.isError === false }
            : { id: start ? data.callId : data.message?.toolCallId, turn: data.turn, step: data.step,
              success: data.message?.role === 'tool' && data.message.isError === false }) }
        run.recoveryTools.push(proof)
        if (turn && turn === run.firstTurn && !turn.ended && boundToRun(session)) void isCommittedSessionEvent(session, event, proof)
      }
      if (!start) return
      if (name !== undefined) observeScopeAudit(name, data)
      if (ptc) return
      if (name !== undefined && RETRY_SAFE_TOOLS.has(name)) return
      if (name === SLIM_AUTO_READ_TOOL_NAME && isNonEmptyString(data.callId) && !pendingReads.has(data.callId)) {
        pendingReads.add(data.callId)
        return
      }
      unsafeToolActivity = true
      unsafeToolNames.add(name ?? '(unnamed)')
    },
  })
  if (observation.error !== undefined) return observation
  if (typeof getSlimAutoReadTool === 'function') {
    try { offResult = ctx.on('tools/result', onReadResult) } catch { }
  }
  return {
    starts: observation.starts,
    ends: observation.ends,
    dispose() {
      observation.dispose()
      run.recovery?.dispose()
      try { offResult?.() } catch { }
    },
    watch: observation.watch,
    bindReceipt(messageId) {
      if (receiptId !== undefined || !isNonEmptyString(messageId)) return
      receiptId = messageId
      if (run.firstTurn) {
        // An ID omitted from a full buffer cannot be proved unique by a later event.
        run.firstTurn.message = overflow && !pending.has(receiptId) ? null : pending.get(receiptId)
      }
      pending.clear()
    },
    taskOutcome(reason) {
      if (!run.multipleTurns) return reason
      return verifiedEnd().then(end => {
        const later = run.laterEnd
        if (reason !== 'completed' && !(later?.verified && later.start.verified && later.stopReason === reason)) return reason
        const first = run.firstTurn
        if (end && !(first.message.seq < first.answer?.seq && first.answer.seq < end.seq)) first.answer = undefined
        return end?.stopReason
      })
    },
    get unverifiedRead() { return pendingReads.size > 0 },
    get ambiguousDelivery() { return (run.firstTurn ?? turn)?.ambiguous === true },
    async failureFacts() {
      if (run.firstTurn?.end?.failure !== undefined) return (await verifiedEnd())?.failure
    },
    get scopeAudit() {
      if (outOfScopePaths.size === 0 && ambiguousWriteTools.size === 0 && shellTools.size === 0) {
        return undefined
      }
      return {
        outOfScopePaths: [...outOfScopePaths].sort(),
        ambiguousWriteTools: [...ambiguousWriteTools].sort(),
        shellTools: [...shellTools].sort(),
      }
    },
    get unsafeToolActivity() {
      return unsafeToolActivity
    },
    get unsafeToolNames() {
      return unsafeToolNames
    },
  }
}

function isContinuationTask(task) {
  return task !== null && typeof task === 'object'
    && isNonEmptyString(task.id)
    && typeof task.finish === 'function'
    && typeof task.rollback === 'function'
}

function rollbackContinuation(task) {
  if (!isContinuationTask(task)) return false
  try {
    if (task.rollback() === true) return true
  } catch {
  }
  finishTask(task, 'failed')
  return false
}

async function restoreHostSelection(subagents, parent, childId, selection) {
  if (selection === undefined || subagents === null || typeof subagents !== 'object'
    || typeof subagents.selectModel !== 'function') return false
  try {
    await subagents.selectModel(
      childId,
      { ...selection },
      { kind: 'ancestor', agent: parent },
      new AbortController().signal,
    )
    return true
  } catch {
    return false
  }
}

function continuationTaskStatus(stopReason) {
  if (stopReason === 'completed') return 'completed'
  if (stopReason === 'aborted') return 'aborted'
  return 'failed'
}

function turnStopReason(reason) {
  if (reason === null || typeof reason !== 'object') return undefined
  const kind = reason.kind
  if (typeof kind !== 'string') return undefined
  if (kind === 'completed') return 'completed'
  if (kind === 'aborted' || kind === 'interrupted') return 'aborted'
  if (kind === 'max-tokens') return 'max-tokens'
  if (kind === 'blocked') return 'refusal'
  return kind === 'error' ? 'error' : undefined
}

function combinedStopReason(turnReason, activationReason) {
  const turn = turnStopReason(turnReason)
  if (turn === undefined || !isTerminalStopReason(activationReason)) return undefined
  if (turn === activationReason) return turn
  const failed = value => value !== 'completed' && value !== 'aborted'
  if (failed(turn) || failed(activationReason)) return 'error'
  return 'aborted'
}

function terminalStopReasonOf(result) {
  try {
    const reason = result !== null && typeof result === 'object' ? result.stopReason : undefined
    return isTerminalStopReason(reason) ? reason : undefined
  } catch {
    return undefined
  }
}

function createContinuationObservation(ctx, childId, parentId, onTerminal, onStarted, run) {
  const activations = new Map()
  let commits = []
  const disposers = []
  // A returned claim can move to another local activation; cancellation stays bound to the original run.
  let claimRun = run
  let openActivation
  let openTurn
  let receiptId
  let settled = false
  let disposed = false
  let started = false
  let terminalPromise
  let order = 0

  // Once both ends match, optional turn, answer and failure proofs share one event-loop turn.
  let deadline
  const evidenceDeadline = () => deadline ??= new Promise(resolve => setImmediate(resolve))

  const dispose = () => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
      }
    }
    activations.clear()
    commits.length = 0
    openActivation = undefined
    openTurn = undefined
  }
  const settle = (stopReason, record) => {
    if (settled) return terminalPromise
    settled = true
    dispose()
    let outcome
    try {
      const turnEnd = record?.turnEnd
      if (turnEnd?.failure) {
        outcome = Promise.race([turnEnd.failure, evidenceDeadline()]).then(failureClass => onTerminal(stopReason, failureClass))
      } else if (stopReason === 'completed' && run.multipleTurns && record.activationEnd.localEnd && !run.changed && !run.requested
        && turnEnd?.answer && !(turnEnd.verified && turnEnd.answer.verified)) {
        outcome = evidenceDeadline().then(() => onTerminal(stopReason, undefined, record))
      } else {
        outcome = onTerminal(stopReason, undefined, record)
      }
    } catch {
    }
    terminalPromise = Promise.resolve(outcome).then(() => undefined, () => undefined)
    return terminalPromise
  }
  const ownSession = session => {
    try {
      if (session === null || typeof session !== 'object' || session.id !== childId) return false
      const header = session.header
      if (header === undefined) return true
      if (header === null || typeof header !== 'object') return false
      if (header.id !== undefined && header.id !== childId) return false
      if (header.parentSession !== undefined && header.parentSession !== parentId) return false
      if (header.origin !== undefined && header.origin !== 'subagent') return false
      return true
    } catch {
      return false
    }
  }
  const maybeSettle = () => {
    if (settled || disposed || !isNonEmptyString(receiptId)) return
    const record = commits.find(entry => entry.messageId === receiptId)
    if (record === undefined) {
      const activation = activations.get(claimRun.runId)
      if (claimRun === run && activation?.end?.localEnd?.stopReason === 'refusal' && activation.blockedClaims?.includes(receiptId)) settle('refusal')
      const failed = activation?.failedClaim
      if (!failed?.verified || failed.reason !== activation.end?.localEnd?.stopReason || !failed.ids.includes(receiptId) || claimRun.changed) return
      try {
        if (claimRun.child.session !== claimRun.session || run.parent.session !== run.parentSession) return
        if (claimRun.returned && (claimRun.child.id !== childId || !ownSession(claimRun.session)
          || claimRun.session.header?.parentSession !== parentId || claimRun.session.header.origin !== 'subagent')) return
        const { nextStep, nextTurn } = claimRun.child.inbox
        if (serviceOf(ctx, 'agents').get(childId) !== undefined || nextStep.length !== 0 || nextTurn.length !== 0) return
      } catch { return }
      settle(failed.reason)
      return
    }
    if (record.runId === undefined) return
    if (record.turnEnd === undefined || record.activationEnd === undefined) return
    if (!(record.commitOrder > record.turnStartOrder)) return
    if (!(record.turnEnd.order > record.commitOrder)) return
    if (!(record.activationEnd.order > record.turnEnd.order)) return
    const { turnEnd, activationEnd } = record
    const stopReason = combinedStopReason(turnEnd.reason, activationEnd.stopReason)
    if (stopReason === undefined) return
    if (stopReason !== 'completed' && turnEnd.later && activationEnd.localEnd && !run.changed && turnEnd.later.stopReason === activationEnd.stopReason) {
      // An unreadable later turn must not pin the lock; retain the conservative combined outcome.
      void Promise.race([turnEnd.later.verified, evidenceDeadline()]).then(ok => {
        if (disposed) return
        settle(ok ? turnStopReason(turnEnd.reason) : stopReason, record)
      })
      return
    }
    settle(stopReason, record)
  }
  const onStart = info => {
    if (settled || disposed || run.requested || !isChildLifecycleEvent(info, childId)) return
    const previous = started && !claimRun.changed && activations.get(claimRun.runId)
    if (started) claimRun.changed = run.changed = true
    if (info.parentSessionId !== parentId || !isNonEmptyString(info.runId) || activations.has(info.runId)) return
    const activation = { runId: info.runId, startOrder: ++order, end: undefined }
    activations.set(info.runId, activation)
    while (activations.size > MAX_CONTINUATION_ACTIVATIONS) {
      const oldest = activations.keys().next().value
      if (oldest === undefined) break
      activations.delete(oldest)
    }
    openActivation = activation
    if (previous?.returned && previous.end?.localEnd?.stopReason === previous.returned.reason
      && info.local === true && info.provider === SPAWN_PROVIDER && info.runId.trim()) {
      try {
        const agents = serviceOf(ctx, 'agents')
        const child = agents.get(childId)
        const session = child?.session
        if (agents.get(parentId) === run.parent && run.parent.session === run.parentSession && child?.id === childId
          && session?.id === childId && session.header?.parentSession === parentId && session.header.origin === 'subagent') {
          claimRun = { runId: info.runId, child, session, returned: previous.returned }
        }
      } catch { /* No verified redelivery owner. */ }
    }
    if (!started) {
      started = true
      if (typeof onStarted === 'function') {
        try {
          onStarted(info)
        } catch {
        }
      }
    }
  }
  const onEnd = info => {
    if (settled || disposed || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId) || !isTerminalStopReason(info.stopReason)) return
    // An out-of-order end cannot consume the only valid end slot for the committed turn.
    if (run.requested && !commits.some(record => record.messageId === receiptId
      && record.runId === info.runId && record.turnEnd !== undefined)) return
    const activation = activations.get(info.runId)
    if (activation === undefined || activation.end !== undefined) return
    const local = info.runId === claimRun.runId && info.local === true && info.provider === SPAWN_PROVIDER
    activation.end = { stopReason: info.stopReason, order: ++order, localEnd: local ? info : undefined }
    if (openActivation === activation) openActivation = undefined
    for (const record of commits) {
      if (record.runId === activation.runId) {
        record.activationEnd = activation.end
      }
    }
    maybeSettle()
  }
  const fromParent = message => message?.role === 'user' && message.source?.kind === 'agent-message'
    && message.source.form === 'relay' && message.source.senderSessionId === parentId
  const onClaimed = payload => {
    const { agent, message, turn } = payload ?? {}
    if (!openTurn?.claims || turn !== openTurn.turn || agent !== claimRun.child || agent.id !== childId
      || agent.session !== claimRun.session || !fromParent(message) || !isNonEmptyString(message.id)
      || (claimRun.returned && !claimRun.returned.ids.includes(message.id))
      || (receiptId !== undefined && message.id !== receiptId)) return
    openTurn.claims.push(message.id)
    if (openTurn.claims.length > MAX_PENDING_MESSAGES) openTurn.claims.shift()
  }
  const onSessionEvent = (session, event) => {
    if (settled || disposed || !ownSession(session)) return
    if (event === null || typeof event !== 'object') return
    if (claimRun.child && session !== claimRun.child.session) {
      claimRun.changed = run.changed = true
      if (run.requested) return
    }
    const data = event.data
    if (event.type === 'turn/start') {
      if (run.turnStarted) run.multipleTurns = true
      run.turnStarted = true
      const turn = data?.turn
      if (!Number.isSafeInteger(turn) || turn < 0) {
        openTurn = undefined
        return
      }
      const bound = session === claimRun.session && openActivation?.runId === claimRun.runId && claimRun.runId !== undefined
      openTurn = {
        session, seq: event.seq,
        turn,
        runId: openActivation === undefined ? undefined : openActivation.runId,
        startOrder: ++order,
        committed: bound ? isCommittedSessionEvent(session, event) : undefined,
        claims: bound ? [] : undefined,
      }
      return
    }
    if (openTurn?.committed && session === openTurn.session && event.type === 'assistant/message') {
      observeAnswer(session, event, openTurn, openTurn.turn)
      return
    }
    // The host returns unopened claims for redelivery, but step/start consumes them before user/message.
    if (openTurn?.claims && event.type === 'step/start') {
      if (openTurn.claims.length && session === openTurn.session && data?.turn === openTurn.turn
        && Number.isSafeInteger(data.step) && data.step > 0 && event.seq > openTurn.seq) {
        openTurn.step = { ids: openTurn.claims, number: data.step, seq: event.seq, start: isCommittedSessionEvent(session, event) }
      }
      openTurn.claims = undefined
      return
    }
    if (openTurn?.step && event.type === 'step/end') {
      const step = openTurn.step
      if (session === openTurn.session && data?.turn === openTurn.turn && data.step === step.number && event.seq > step.seq) {
        step.end = isCommittedSessionEvent(session, event)
        step.endSeq = event.seq
      }
      return
    }
    if (event.type === 'turn/end') {
      const turn = data?.turn
      if (openTurn === undefined || !Number.isSafeInteger(turn) || openTurn.turn !== turn) {
        run.multipleTurns = true
        return
      }
      const closing = openTurn
      openTurn = undefined
      const end = { reason: { kind: data?.reason?.kind }, order: ++order }
      if (closing.committed && openActivation?.runId === closing.runId
        && session === closing.session && session === claimRun.child.session && Number.isSafeInteger(event.seq) && event.seq > closing.seq) {
        if (closing.claims?.length && end.reason.kind === 'blocked') openActivation.blockedClaims = closing.claims
        const step = closing.step
        const failedTurn = end.reason.kind === 'error' || end.reason.kind === 'aborted'
        if (failedTurn && closing.claims?.length) {
          try {
            const queue = claimRun.child.inbox.nextTurn
            const ids = closing.claims.filter(id => queue.some(message => message.id === id))
            if (ids.length) openActivation.returned = { ids, reason: end.reason.kind,
              verified: Promise.all([claimRun.returned?.verified ?? true, closing.committed, isCommittedSessionEvent(session, event)])
                .then(proofs => proofs.every(Boolean)) }
          } catch { /* An unreadable inbox cannot prove a return. */ }
        }
        if (failedTurn && step?.ids.length && step.end && event.seq > step.endSeq) {
          const failed = { ids: step.ids, reason: end.reason.kind }
          openActivation.failedClaim = failed
          void Promise.all([claimRun.returned?.verified ?? true, closing.committed, step.start, step.end, isCommittedSessionEvent(session, event)]).then(proofs => {
            failed.verified = proofs.every(Boolean)
            maybeSettle()
          })
        }
      }
      for (const record of commits) {
        if (record.runId === closing.runId && record.turnEnd?.committed && closing.committed && session === closing.session
          && turn > record.turn && closing.seq > record.turnEnd.seq && event.seq > closing.seq) {
          const verified = Promise.all([record.turnEnd.committed, closing.committed, isCommittedSessionEvent(session, event)])
            .then(proofs => proofs.every(Boolean))
          record.turnEnd.later = { stopReason: turnStopReason(end.reason), verified }
        }
        if (record.runId === closing.runId && record.turn === closing.turn
          && record.turnStartOrder === closing.startOrder && record.turnEnd === undefined) {
          record.turnEnd = end
          if (closing.session !== session || session !== run.child?.session || !record.committed
            || !Number.isSafeInteger(event.seq) || event.seq <= record.seq) continue
          const facts = turnFailureFacts(data?.reason)
          const failureClass = facts && classifyFailure(facts)
          if (failureClass === undefined && !(end.reason.kind === 'completed' && record.parentReceipt)) continue
          const committed = Promise.all([closing.committed, record.committed, isCommittedSessionEvent(session, event)])
            .then(proofs => proofs.every(Boolean))
          if (failureClass !== undefined) record.turnEnd = { ...end, failure: committed.then(ok => ok ? failureClass : undefined) }
          else {
            // Only the answer between this receipt and its own turn end can establish delivery.
            const answer = closing.answer
            const proof = { ...end, seq: event.seq, committed,
              answer: answer?.seq > record.seq && answer.seq < event.seq ? answer : undefined }
            record.turnEnd = proof
            void committed.then(ok => { proof.verified = ok }, () => {})
          }
        }
      }
      maybeSettle()
      return
    }
    if (event.type !== 'user/message' || openTurn === undefined) return
    if (data?.turn !== undefined && data.turn !== openTurn.turn) {
      claimRun.changed = run.changed = true
      return
    }
    const matched = session === openTurn.session && Number.isSafeInteger(event.seq) && event.seq > openTurn.seq
    if (!matched) claimRun.changed = run.changed = true
    const id = data?.id
    if (openTurn.claims) openTurn.claims = openTurn.claims.filter(claim => claim !== id)
    if (openTurn.step) openTurn.step.ids = openTurn.step.ids.filter(claim => claim !== id)
    if (!isNonEmptyString(id) || (receiptId !== undefined && id !== receiptId)) return
    if (commits.some(record => record.messageId === id)) return
    commits.push({
      messageId: id,
      turn: openTurn.turn,
      runId: openTurn.runId,
      turnStartOrder: openTurn.startOrder,
      commitOrder: ++order,
      seq: event.seq,
      committed: matched && openTurn.committed ? isCommittedSessionEvent(session, event) : undefined,
      parentReceipt: fromParent(data),
      turnEnd: undefined,
      activationEnd: undefined,
    })
    while (commits.length > MAX_PENDING_MESSAGES) commits.shift()
    maybeSettle()
  }
  const bindReceipt = messageId => {
    if (settled || disposed || !isNonEmptyString(messageId)) return
    if (receiptId !== undefined && receiptId !== messageId) return
    receiptId = messageId
    commits = commits.filter(record => record.messageId === receiptId)
    maybeSettle()
  }

  try {
    for (const [name, listener] of [
      ['subagent/start', onStart],
      ['subagent/end', onEnd],
      ['agent/inbox/claimed', onClaimed],
      ['session/event', onSessionEvent],
    ]) {
      const disposer = ctx.on(name, listener)
      if (typeof disposer === 'function') disposers.push(disposer)
    }
  } catch (error) {
    dispose()
    return { error }
  }
  return {
    bindReceipt,
    dispose,
    currentTurn() {
      if (disposed || !receiptId || !openTurn || !openActivation) return undefined
      return commits.some(entry => entry.messageId === receiptId && entry.runId === openActivation.runId
        && entry.turnStartOrder === openTurn.startOrder) ? openTurn : undefined
    },
    get settled() {
      return settled
    },
    get started() {
      return started
    },
  }
}

function writeRetrySafety(observation, parentId, expectedStopReason) {
  const evidence = verifyChildTerminalEvidence(observation, parentId, expectedStopReason, { parentLabel: 'dispatch' })
  if (!evidence.ok) {
    return {
      ok: false,
      code: 'SIDE_EFFECTS_UNVERIFIED',
      reason: `a write-capable child cannot be retried automatically because its side effects cannot be verified (${evidence.reason})`,
    }
  }
  if (observation.unverifiedRead && !observation.unsafeToolActivity) {
    return {
      ok: false,
      code: 'SIDE_EFFECTS_UNVERIFIED',
      reason: 'a write-capable child called slim_auto_read without verified plugin ownership; automatic re-dispatch is refused',
    }
  }
  if (observation.unsafeToolActivity) {
    const names = [...observation.unsafeToolNames].sort().join(', ')
    return {
      ok: false,
      code: 'SIDE_EFFECTS_OBSERVED',
      reason: `a write-capable child invoked tools that may already have changed files or state (${names || 'unnamed tool'}); automatic re-dispatch is refused`,
    }
  }
  return { ok: true }
}

export function createDispatcher(ctx, store, registry, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    throw new TypeError('createDispatcher: ctx must be a Cordis context')
  }
  if (typeof ctx.on !== 'function') {
    throw new TypeError('createDispatcher: ctx must expose on() to observe child lifecycle events')
  }
  if (store === null || typeof store !== 'object' || typeof store.current !== 'function') {
    throw new TypeError('createDispatcher: store must expose current()')
  }
  if (registry === null || typeof registry !== 'object'
    || typeof registry.reserve !== 'function' || typeof registry.lookup !== 'function'
    || typeof registry.claim !== 'function' || typeof registry.resume !== 'function'
    || typeof registry.forget !== 'function') {
    throw new TypeError('createDispatcher: registry must expose reserve(), lookup(), claim(), resume() and forget()')
  }
  const autoUsage = options?.autoUsage
  function noteAuto(parentId, resolved) {
    if (!resolved.decisionStats) return
    try { autoUsage.noteDecision({ sessionId: parentId, decisionStats: resolved.decisionStats }) } catch {}
  }
  const onJudge = options?.onJudge
  if (onJudge !== undefined && typeof onJudge !== 'function') {
    throw new TypeError('createDispatcher: options.onJudge must be a function when supplied')
  }
  const onRole = options?.onRole
  if (onRole !== undefined && typeof onRole !== 'function') {
    throw new TypeError('createDispatcher: options.onRole must be a function when supplied')
  }
  function notifyRole(info) {
    if (typeof onRole !== 'function') return
    try {
      const result = onRole(info)
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.catch(() => {})
      }
    } catch {
    }
  }
  const ledger = options?.ledger
  if (ledger !== undefined) {
    if (ledger === null || typeof ledger !== 'object'
      || typeof ledger.beginAttempt !== 'function' || typeof ledger.observe !== 'function') {
      throw new TypeError('createDispatcher: options.ledger must expose beginAttempt() and observe() when supplied')
    }
  }
  const recordEvent = options?.recordEvent
  if (recordEvent !== undefined && typeof recordEvent !== 'function') {
    throw new TypeError('createDispatcher: options.recordEvent must be a function when supplied')
  }
  const mainTasks = options?.mainTasks
  if (mainTasks !== undefined && (mainTasks === null || typeof mainTasks !== 'object'
    || typeof mainTasks.get !== 'function')) {
    throw new TypeError('createDispatcher: options.mainTasks must be a WeakMap-like object exposing get() when supplied')
  }
  const onProgress = options?.onProgress
  if (onProgress !== undefined && typeof onProgress !== 'function') {
    throw new TypeError('createDispatcher: options.onProgress must be a function when supplied')
  }
  const onMessageProgress = options?.onMessageProgress
  if (onMessageProgress !== undefined && typeof onMessageProgress !== 'function') {
    throw new TypeError('createDispatcher: options.onMessageProgress must be a function when supplied')
  }
  const cancelGraceMs = options?.cancelGraceMs ?? options?.cancellationGraceMs
    ?? options?.activationGraceMs ?? options?.disposeGraceMs ?? options?.graceMs
  if (cancelGraceMs !== undefined
    && (typeof cancelGraceMs !== 'number' || !Number.isFinite(cancelGraceMs) || cancelGraceMs < 0)) {
    throw new TypeError('createDispatcher: options.cancelGraceMs must be a non-negative finite number when supplied')
  }
  const activationWaitOptions = cancelGraceMs === undefined ? undefined : { graceMs: cancelGraceMs }

  let disposed = false
  let disposeComplete = false
  let shutdown
  const active = new Set()
  const activeTaskIds = new Set()
  const activeTaskLogicals = new Map()
  const pendingContinuations = new Set()
  const pendingRetentions = new Set()
  const verifiedTerminalResults = new WeakMap()
  const markVerifiedTerminal = (result, completion) => {
    if (result !== null && typeof result === 'object') verifiedTerminalResults.set(result, completion)
    return result
  }
  let backgroundResults = new WeakMap()

  function ownsBackgroundResult(parent, taskId, claim) {
    try {
      return !disposed && parent.session.id === claim.parentId && registry.lookup(claim.childId) === claim
        && registry.identityOf?.(claim.childId)?.taskId === taskId
    } catch {
      return false
    }
  }

  function saveBackgroundResult(parent, taskId, claim, attemptId, text) {
    if (!text || !ownsBackgroundResult(parent, taskId, claim)) return false
    const results = backgroundResults.get(parent) ?? new Map()
    results.delete(taskId)
    results.set(taskId, { claim, attemptId, text })
    if (results.size > MAX_BACKGROUND_RESULTS_PER_PARENT) results.delete(results.keys().next().value)
    backgroundResults.set(parent, results)
    return true
  }

  function readBackgroundResult(parent, taskId, offset = 0) {
    const saved = backgroundResults.get(parent)?.get(taskId)
    if (!saved || !Number.isSafeInteger(offset) || offset < 0) return
    const { claim, attemptId, text } = saved
    const { childId } = claim
    const totalLength = text.length
    if (attemptId !== undefined && !isAttemptId(attemptId)) return
    const base = attemptId === undefined ? 0 : (Number(attemptId.slice(1)) - 1) * RESULT_ATTEMPT_STRIDE
    const start = offset === 0 ? 0 : offset - base
    if (!Number.isSafeInteger(base + totalLength) || (offset !== 0 && start <= 0)
      || start >= totalLength || textBoundary(text, start) !== start) return
    if (!ownsBackgroundResult(parent, taskId, claim)) return
    const end = textBoundary(text, Math.min(start + BACKGROUND_RESULT_PAGE_SIZE, totalLength))
    return {
      taskId, childId, ...(attemptId === undefined ? {} : { attemptId }), offset, totalLength,
      ...(end < totalLength ? { nextOffset: base + end } : {}),
      text: text.slice(start, end),
    }
  }

  const steerRecords = new Map()
  const pendingSteers = new Map()
  let steerWatchDisposers = []
  let steerWatchListening = false

  const capacityWaitMs = options?.capacityWaitMs ?? DEFAULT_CAPACITY_WAIT_MS
  if (!Number.isSafeInteger(capacityWaitMs) || capacityWaitMs < 0 || capacityWaitMs > MAX_TIMER_DELAY) {
    throw new TypeError('createDispatcher: options.capacityWaitMs must be a non-negative safe integer within timer bounds')
  }
  const maxCapacityQueue = options?.maxCapacityQueue ?? options?.capacityQueueLimit ?? DEFAULT_MAX_CAPACITY_QUEUE
  if (!Number.isSafeInteger(maxCapacityQueue) || maxCapacityQueue < 1) {
    throw new TypeError('createDispatcher: options.maxCapacityQueue must be a positive safe integer')
  }
  const capacityWaiters = new Map()
  const capacityHolds = new Set()
  let capacityDisposers = []
  let capacityListening = false
  const pendingCapacityPumps = new Set()
  let capacityPumpScheduled = false

  // Registry identities survive continuation, but not a new claim or dispatcher.
  const cancellationHistory = new WeakMap()
  const activeRuns = new Map()
  const pendingRecoveries = new Map()
  const coldDependencyProjects = new WeakMap()
  const settledScopes = new WeakMap()
  const projectEpochs = new WeakMap()
  let offProjectChanges

  function rememberScope(parent, { taskId, attemptId, childId, scopeKeys }, scope, signal) {
    if (!isAttemptId(attemptId) || signal.aborted) return
    try {
      const identity = registry.identityOf(childId)
      if (identity?.taskId !== taskId) return
      if (!scope.length && scopeKeys?.length) scope = registry.inheritedScope?.(childId, localWorkingCwd(parent, parent.session))
      if (!scope?.length) return
      const before = snapshotScopeFiles(ctx, parent, scope, signal).catch(() => undefined)
      settledScopes.set(identity, { attemptId, before })
      return before
    } catch {}
  }

  async function rereadHints(parent, scope, signal, baselines) {
    try {
      const snapshots = await Promise.all(baselines.map(([, before]) => before))
      const after = await snapshotScopeFiles(ctx, parent, scope, signal)
      let text = ''
      for (const [index, before] of snapshots.entries()) {
        const hint = scopeRereadHint(before, after)
        if (hint) text += baselines.length === 1 ? hint : `\n${baselines[index][0]}${hint}`
      }
      return text
    } catch { return '' }
  }

  function localWorkingCwd(agent, session) {
    try {
      const directory = serviceOf(agent.ctx, 'workingDirectory') ?? serviceOf(ctx, 'workingDirectory')
      if (typeof directory?.get !== 'function' || typeof directory.host !== 'function' || directory.host(session) !== undefined) return undefined
      return makeCwd(directory.get(session))
    } catch {
      return undefined
    }
  }

  function physicalProjectKey(cwd) {
    if (cwd?.style !== (process.platform === 'win32' ? 'win32' : 'posix')) return undefined
    try {
      const physical = resolvePhysicalPath(cwd.path, cwd)
      return physical && statSync(physical.path).isDirectory() ? physical.key : undefined
    } catch {
      return undefined
    }
  }

  function projectEpoch(key) {
    if (!projectEpochs.has(key)) projectEpochs.set(key, {})
    return projectEpochs.get(key)
  }

  function captureColdDependencyProject(run) {
    const { parent, parentSession, child, session, childId, identity, attemptId, claim } = run
    if (claim === undefined || ledger?.mode !== 'persistent' || !isAttemptId(attemptId) || child?.id !== childId
      || !childClaimIsCurrent({ ...run, known: claim }, run.lockId)) return
    const previous = run.previousProject
    if (run.continuation && (previous === undefined || coldDependencyProjects.get(identity) !== previous
      || previous.parentEpoch !== projectEpochs.get(parentSession) || previous.childEpoch !== projectEpochs.get(identity))) return
    const originCwdKey = run.continuation ? previous?.cwdKey : makeCwd(run.admissionCwd)?.key
    const cwd = localWorkingCwd(parent, parentSession)
    if (cwd === undefined || cwd.key !== originCwdKey || cwd.key !== localWorkingCwd(child, session)?.key
      || cwd.key !== makeCwd(session.header.cwd)?.key) return
    const key = physicalProjectKey(cwd)
    if (key === undefined || (previous !== undefined && previous.key !== key)) return
    if (offProjectChanges === undefined) {
      const off = ctx.on('session/event', (changed, event) => {
        if (event?.type !== 'workspace-root/change') return
        // A move away and back still invalidates proofs, including for a rematerialized child.
        projectEpochs.delete(changed)
        projectEpochs.delete(registry.identityOf(changed?.id))
      })
      offProjectChanges = typeof off === 'function' ? off : null
    }
    if (offProjectChanges !== null) {
      run.dependencyProject = { attemptId, claim, cwdKey: cwd.key, key,
        parentEpoch: projectEpoch(parentSession), childEpoch: projectEpoch(identity) }
    }
  }

  function retainColdDependencyProject(run) {
    const { dependencyProject: project, parent, parentSession, parentId, childId, claim, identity, lockId } = run
    try {
      if (project === undefined || parent.session !== parentSession || activeRuns.get(lockId) !== run
        || project.parentEpoch !== projectEpochs.get(parentSession) || project.childEpoch !== projectEpochs.get(identity)
        || registry.identityOf(childId) !== identity || !childClaimIsCurrent({ ...run, known: claim }, lockId)
        || verifyIdleLiveChild(parentId, childId, claim, true).cold !== true) return
      const cwd = localWorkingCwd(parent, parentSession)
      if (cwd?.key === project.cwdKey && physicalProjectKey(cwd) === project.key) coldDependencyProjects.set(identity, project)
    } catch {}
  }

  function initCancellationHistory(parent, childId, taskId, stepSeq = -1) {
    try {
      const identity = registry.identityOf?.(childId)
      if (identity?.taskId === taskId && !cancellationHistory.has(identity)) {
        cancellationHistory.set(identity, { parent: new WeakRef(parent), stepSeq, calls: new Set(), runs: new Set() })
      }
    } catch {}
  }

  function bindRun(run, info) {
    try {
      const { childId, parent, parentId, taskId, lockId } = run
      if (run.bound || disposed) return
      run.bound = true
      if (!isChildLifecycleEvent(info, childId, parentId)
        || info.local !== true || info.provider !== SPAWN_PROVIDER || !isNonEmptyString(info.runId) || !info.runId.trim()) return
      const identity = registry.identityOf(childId)
      if (identity?.taskId !== taskId) return
      const history = cancellationHistory.get(identity)
      if (history?.parent.deref() !== parent || history.runs.has(info.runId)) return
      history.runs.add(info.runId)
      run.child = serviceOf(ctx, 'agents')?.get(childId)
      run.session = run.child?.session
      run.parentSession = parent.session
      if (run.session?.id !== childId || run.session.header?.parentSession !== parentId
        || run.session.header?.origin !== 'subagent') return
      run.runId = info.runId
      run.identity = identity
      activeRuns.set(lockId, run)
      captureColdDependencyProject(run)
    } catch {
      // An unverifiable start must not enable interruption or break normal dispatch.
    }
  }

  async function cancelChild(parent, args, signal, execInfo) {
    const invalid = invalidCancelArguments(args)
    if (invalid) return invalid
    const { childId, role } = args
    const parentId = parent.session.id
    const refused = () => failedResult('CHILD_RUN_STATE_CHANGED',
      'The current ordinary child run cannot be verified for cancellation. No interrupt was sent.',
      { field: 'childId', nextAction: 'Check the original task status; do not replay or redirect cancellation.' })
    const claim = registry.lookup(childId)
    const identity = registry.identityOf?.(childId)
    const history = cancellationHistory.get(identity)
    const { callId, stepSeq } = execInfo
    if (history?.parent.deref() !== parent || claim?.parentId !== parentId || claim.childId !== childId
      || claim.role !== role || !isNonEmptyString(callId)) return refused()
    // Record the request before looking for run evidence, so a refusal cannot retarget a later attempt.
    if (stepSeq !== undefined) {
      if (stepSeq <= history.stepSeq) return refused()
      history.stepSeq = stepSeq
    } else {
      // shortcut: unordered calls are refused once full, use the host step sequence when available.
      if (history.calls.has(callId) || history.calls.size >= MAX_REPLAY_RECORDS) return refused()
      history.calls.add(callId)
    }
    const pending = pendingRecoveries.get(childId)
    if (pending && isRecoveryPending(parent, childId, pending.attemptId) && !signal.aborted) {
      pending.cancel('cancel')
      return { status: 'aborted', intent: 'cancel', code: 'RECOVERY_CANCELLED', childId, role,
        taskId: pending.taskId, attemptId: pending.attemptId,
        message: 'Pending recovery cancelled. The previous attempt already failed; no interrupt was sent and existing writes were not rolled back.' }
    }
    const agents = serviceOf(ctx, 'agents')
    const subagents = serviceOf(ctx, 'subagents')
    const interrupt = subagents?.interrupt
    if (typeof interrupt !== 'function') return refused()
    const run = activeRuns.get(claim.taskId)
    if (!run || run.identity !== identity || run.parent !== parent || run.parentId !== parentId || run.childId !== childId
      || run.role !== role || run.taskId !== identity.taskId || !isNonEmptyString(run.attemptId)) return refused()
    const turn = run.currentTurn?.()
    if (!turn || turn.session !== run.child.session || !Number.isSafeInteger(turn.seq) || turn.seq < 0) return refused()
    const message = turn.message
    if (!run.continuation) {
      await Promise.resolve()
      if (!verifiedFirstMessage(turn)) return refused()
    }
    const current = () => {
      const header = run.child.session?.header
      const root = parent.session?.header
      return parent.id === parentId && parent.session?.id === parentId && root != null
        && (root.id === undefined || root.id === parentId) && root.parentSession === undefined && root.origin !== 'subagent'
        && registry.lookup(parentId) === undefined && agents?.get(parentId) === parent
        && run.child.id === childId && run.child.session.id === childId && header?.origin === 'subagent'
        && header.parentSession === parentId && (header.id === undefined || header.id === childId)
        && run.child.status === 'running' && agents.get(childId) === run.child
        && registry.lookup(childId) === claim && registry.identityOf(childId) === identity
        && registry.activeTaskIdOf(childId) === run.lockId && activeTaskLogicals.get(run.lockId) === run.taskId
        && ledger?.isRunningAttempt?.(run) === true && activeRuns.get(run.lockId) === run
        && agents.turnBoundaryOf?.(turn.session)?.openTurnStartSeq === turn.seq
        && run.currentTurn?.() === turn && turn.message === message && turn.runId === run.runId
        && parent.session === run.parentSession && turn.session === run.child.session
        && !run.changed && !run.requested && !disposed && !signal.aborted
    }
    if (!current()) return refused()
    let permit = findCapacityPermit({ id: childId, parentSessionId: parentId })
    if ((run.continuation ? permit !== undefined : permit?.runId !== run.runId) || !current()) return refused()
    if (run.continuation) {
      permit = grantCapacityPermit(subagents, parent, parentId)
      permit.childId = childId
      permit.runId = run.runId
      permit.phase = 'visible'
      run.permit = permit
    }
    permit.cancelling = run
    run.requested = true
    try {
      interrupt.call(subagents, childId, { kind: 'ancestor', agent: parent })
    } catch {
      return failedResult('INTERRUPT_UNCONFIRMED', 'The host interrupt could not be confirmed. Wait for the matching end; do not resend.', { childId, role, taskId: run.taskId })
    }
    return { status: 'pending', intent: 'cancel', childId, role, taskId: run.taskId, attemptId: run.attemptId,
      message: 'Interrupt requested, not confirmed. Wait for verified settlement; existing writes are not rolled back.' }
  }

  function disposeCapacityListeners() {
    capacityListening = false
    const disposers = capacityDisposers
    capacityDisposers = []
    while (disposers.length > 0) {
      try {
        disposers.pop()()
      } catch {
      }
    }
  }

  function cleanupCapacityListenersIfIdle() {
    if (!capacityListening) return
    let waiting = false
    for (const queue of capacityWaiters.values()) {
      if (queue.length > 0) {
        waiting = true
        break
      }
    }
    if (!waiting && capacityHolds.size === 0) disposeCapacityListeners()
  }

  function findCapacityPermit(info) {
    if (!isPlainObject(info) || typeof info.id !== 'string' || typeof info.parentSessionId !== 'string') return undefined
    for (const permit of capacityHolds) {
      if (!permit.released && permit.parentId === info.parentSessionId && permit.childId === info.id) return permit
    }
    return undefined
  }

  function onCapacityStart(info) {
    try {
      if (!isNonEmptyString(info?.runId)) return
      const permit = findCapacityPermit(info)
      if (permit === undefined || permit.phase !== 'pending') return
      permit.phase = 'visible'
      permit.runId = info.runId
      scheduleCapacityPump(permit.parentId)
    } catch {
    }
  }

  function onCapacityEnd(info) {
    try {
      if (!isPlainObject(info) || typeof info.parentSessionId !== 'string'
        || !isNonEmptyString(info.runId) || !isTerminalStopReason(info.stopReason)) return
      const permit = findCapacityPermit(info)
      // A continuation also needs the committed turn end; only finalizeContinuation can prove it.
      if (permit?.runId === info.runId && !permit.cancelling?.continuation) permit.phase = 'ending'
      scheduleCapacityPump(info.parentSessionId)
    } catch {
    }
  }

  function ensureCapacityListeners() {
    if (capacityListening) return true
    const disposers = []
    try {
      const offStart = ctx.on('subagent/start', onCapacityStart)
      if (typeof offStart !== 'function') throw new Error('subagent/start listener disposer unavailable')
      disposers.push(offStart)
      const offEnd = ctx.on('subagent/end', onCapacityEnd)
      if (typeof offEnd !== 'function') throw new Error('subagent/end listener disposer unavailable')
      disposers.push(offEnd)
    } catch {
      while (disposers.length > 0) {
        try { disposers.pop()() } catch {  }
      }
      return false
    }
    capacityDisposers = disposers
    capacityListening = true
    return true
  }

  function scheduleCapacityPump(parentId) {
    if (disposed || !isNonEmptyString(parentId)) return
    pendingCapacityPumps.add(parentId)
    if (capacityPumpScheduled) return
    capacityPumpScheduled = true
    queueMicrotask(() => {
      capacityPumpScheduled = false
      const parents = [...pendingCapacityPumps]
      pendingCapacityPumps.clear()
      for (const id of parents) {
        if (!disposed) pumpCapacity(id)
      }
    })
  }

  function availableSpawnCapacity(parentId, capacity) {
    if (!capacity.ok) return 0
    let local = 0
    let visible = 0
    for (const permit of capacityHolds) {
      if (permit.released || permit.parentId !== parentId) continue
      if (permit.phase === 'visible') {
        try {
          if (!permit.cancelling || serviceOf(ctx, 'agents')?.get(permit.childId) === permit.cancelling.child) {
            visible++
            continue
          }
        } catch {}
      }
      local++
    }
    // The host counts stopping children until end. Its aggregate cannot cover two visible permits with one slot.
    return Math.floor(capacity.limit - Math.max(capacity.running, visible)) - local
  }

  function continuationCapacity(subagents, parent, parentId, recovery) {
    const capacity = capacityStatus(subagents, parent)
    if (recovery && capacity.ok && (capacityWaiters.get(parentId)?.length || availableSpawnCapacity(parentId, capacity) <= 0)) {
      return { ok: false, code: 'NO_CAPACITY', reason: 'no-capacity' }
    }
    return capacity
  }

  function grantCapacityPermit(subagents, parent, parentId) {
    const permit = {
      parentId,
      subagents,
      parent,
      childId: undefined,
      phase: 'pending',
      released: false,
    }
    capacityHolds.add(permit)
    return permit
  }

  function settleCapacityWaiter(waiter, outcome) {
    if (waiter.settled) return false
    waiter.settled = true
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    if (waiter.onAbort !== undefined) {
      try { waiter.signal.removeEventListener('abort', waiter.onAbort) } catch {  }
      waiter.onAbort = undefined
    }
    const queue = capacityWaiters.get(waiter.parentId)
    if (queue !== undefined) {
      const index = queue.indexOf(waiter)
      if (index !== -1) queue.splice(index, 1)
      if (queue.length === 0) capacityWaiters.delete(waiter.parentId)
    }
    waiter.resolve(outcome)
    return true
  }

  function abortCapacityWaiter(waiter) {
    if (!settleCapacityWaiter(waiter, {
      error: {
        status: 'aborted',
        role: waiter.role,
        taskId: waiter.taskId,
        ...abortInfo(waiter.signal),
      },
    })) return
    emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'cancelled', 'aborted')
    scheduleCapacityPump(waiter.parentId)
    cleanupCapacityListenersIfIdle()
  }

  function timeoutCapacityWaiter(waiter) {
    if (!settleCapacityWaiter(waiter, {
      error: capacityQueueFailure('CAPACITY_WAIT_TIMEOUT', 'capacity-timeout', waiter.role, waiter.taskId, {
        waitedMs: capacityWaitMs,
      }),
    })) return
    emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'failed', 'NO_CAPACITY')
    emitGate(waiter.taskId, waiter.revision, 'no-capacity')
    scheduleCapacityPump(waiter.parentId)
    cleanupCapacityListenersIfIdle()
  }

  function pumpCapacity(parentId) {
    if (disposed) return
    const queue = capacityWaiters.get(parentId)
    if (queue === undefined || queue.length === 0) {
      cleanupCapacityListenersIfIdle()
      return
    }
    const head = queue[0]
    const capacity = capacityStatus(head.subagents, head.parent)
    if (!capacity.ok) {
      if (capacity.code === 'CAPACITY_UNAVAILABLE') {
        for (const waiter of [...queue]) {
          if (!settleCapacityWaiter(waiter, {
            error: capacityFailure(capacity, { role: waiter.role, taskId: waiter.taskId }),
          })) continue
          emitGate(waiter.taskId, waiter.revision, capacity.reason)
          emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'failed', capacity.code)
        }
        cleanupCapacityListenersIfIdle()
        return
      }
      return
    }
    let available = availableSpawnCapacity(parentId, capacity)
    while (available > 0 && queue.length > 0) {
      const waiter = queue.shift()
      if (waiter.settled) continue
      waiter.settled = true
      if (waiter.timer !== undefined) {
        clearTimeout(waiter.timer)
        waiter.timer = undefined
      }
      if (waiter.onAbort !== undefined) {
        try { waiter.signal.removeEventListener('abort', waiter.onAbort) } catch {  }
        waiter.onAbort = undefined
      }
      if (queue.length === 0) capacityWaiters.delete(parentId)
      const error = waiter.dependencyError?.()
      if (error !== undefined) {
        waiter.resolve({ error })
        continue
      }
      const permit = grantCapacityPermit(waiter.subagents, waiter.parent, parentId)
      waiter.onDequeued?.()
      waiter.resolve({ permit, before: waiter.before })
      available -= 1
    }
    cleanupCapacityListenersIfIdle()
  }

  async function acquireSpawnCapacity(input) {
    const { subagents, parent, parentId, role, taskId, revision, signal, tracking, dependencyError } = input
    if (disposed) return { error: failedResult('DISPATCHER_DISPOSED', 'dispatcher has been disposed', { role, taskId }) }
    if (signal.aborted) {
      return { error: { status: 'aborted', role, taskId, ...abortInfo(signal) } }
    }
    const listenersReady = ensureCapacityListeners()
    const capacity = capacityStatus(subagents, parent)
    if (!capacity.ok && capacity.code === 'CAPACITY_UNAVAILABLE') {
      emitGate(taskId, revision, capacity.reason)
      emitProgress(parentId, taskId, role, 'failed', capacity.code)
      cleanupCapacityListenersIfIdle()
      return { error: capacityFailure(capacity, { role, taskId }) }
    }
    const queue = capacityWaiters.get(parentId)
    const available = availableSpawnCapacity(parentId, capacity)
    if ((queue === undefined || queue.length === 0) && available > 0) {
      const error = dependencyError?.()
      if (error !== undefined) {
        cleanupCapacityListenersIfIdle()
        return { error }
      }
      return { permit: grantCapacityPermit(subagents, parent, parentId) }
    }
    if (!listenersReady) {
      const unavailable = { code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
      emitGate(taskId, revision, unavailable.reason)
      emitProgress(parentId, taskId, role, 'failed', unavailable.code)
      cleanupCapacityListenersIfIdle()
      return { error: capacityFailure(unavailable, { role, taskId }) }
    }
    if ((queue?.length ?? 0) >= maxCapacityQueue) {
      emitProgress(parentId, taskId, role, 'failed', 'NO_CAPACITY')
      emitGate(taskId, revision, 'no-capacity')
      cleanupCapacityListenersIfIdle()
      return {
        error: capacityQueueFailure('CAPACITY_QUEUE_FULL', 'queue-limit', role, taskId, {
          queueLimit: maxCapacityQueue,
        }),
      }
    }
    return await new Promise(resolve => {
      const waiter = {
        parentId, subagents, parent, role, taskId, revision, signal,
        settled: false, timer: undefined, onAbort: undefined, resolve, dependencyError,
        onDequeued: () => { if (tracking !== undefined) markReplayState(tracking, 'pending') },
      }
      let list = capacityWaiters.get(parentId)
      if (list === undefined) {
        list = []
        capacityWaiters.set(parentId, list)
      }
      list.push(waiter)
      if (tracking !== undefined) markReplayState(tracking, 'queued')
      waiter.onAbort = () => abortCapacityWaiter(waiter)
      signal.addEventListener('abort', waiter.onAbort, { once: true })
      if (signal.aborted) {
        abortCapacityWaiter(waiter)
        return
      }
      waiter.timer = setTimeout(() => timeoutCapacityWaiter(waiter), capacityWaitMs)
      if (input.scope.length) waiter.before = snapshotScopeFiles(ctx, parent, input.scope, signal).catch(() => undefined)
      emitProgress(parentId, taskId, role, 'waiting')
      scheduleCapacityPump(parentId)
    })
  }

  function bindCapacityPermitChild(permit, childId) {
    if (permit === undefined || permit === null || permit.released || !isNonEmptyString(childId)) return
    permit.childId = childId
    permit.runId = undefined
    permit.phase = 'pending'
  }

  function releaseCapacityPermit(permit) {
    if (permit === undefined || permit === null || permit.released) return
    permit.released = true
    permit.phase = 'released'
    capacityHolds.delete(permit)
    scheduleCapacityPump(permit.parentId)
    cleanupCapacityListenersIfIdle()
  }

  function cancelAllCapacityWaiters() {
    const pending = []
    for (const queue of capacityWaiters.values()) pending.push(...queue)
    for (const waiter of pending) {
      if (!settleCapacityWaiter(waiter, {
        error: capacityQueueFailure('DISPATCHER_DISPOSED', 'dispatcher-disposed', waiter.role, waiter.taskId),
      })) continue
      emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'cancelled', 'aborted')
    }
    pendingCapacityPumps.clear()
    disposeCapacityListeners()
  }

  function clearCapacityResources() {
    disposeCapacityListeners()
    for (const permit of [...capacityHolds]) {
      permit.released = true
      permit.phase = 'released'
    }
    capacityHolds.clear()
    capacityWaiters.clear()
    pendingCapacityPumps.clear()
  }

  const replayRecords = new Map()
  const terminalReplayKeys = []
  const directStepAnchors = new WeakMap()
  let directStepSequence = 0

  function directStepIdentityOf(parent, toolStep) {
    if (toolStep === null || (typeof toolStep !== 'object' && typeof toolStep !== 'function')) return undefined
    const anchored = directStepAnchors.get(toolStep)
    if (anchored !== undefined) return anchored
    let identity
    try {
      const agents = serviceOf(parent?.ctx, 'agents')
      if (agents !== null && agents !== undefined && typeof agents.turnBoundaryOf === 'function') {
        const projection = agents.turnBoundaryOf(parent.session)
        const boundary = projection?.lastStepBoundary
        if (boundary !== null && typeof boundary === 'object' && boundary.kind === 'start'
          && Number.isSafeInteger(boundary.seq) && boundary.seq >= 0) {
          identity = boundary.seq
        }
      }
    } catch {
      identity = undefined
    }
    if (identity === undefined) identity = `local:${++directStepSequence}`
    directStepAnchors.set(toolStep, identity)
    return identity
  }

  function dropReplayRecord(record) {
    if (record && replayRecords.get(record.key) === record) replayRecords.delete(record.key)
  }

  function archiveReplay(key) {
    terminalReplayKeys.push(key)
    if (terminalReplayKeys.length > MAX_REPLAY_RECORDS) {
      replayRecords.delete(terminalReplayKeys.shift())
    }
  }

  function attachDirectReplay(parentId, args, scope, execInfo, childTaskId, kind = 'spawn', activeTaskId) {
    const key = directReplayKey(parentId, execInfo)
    if (key === undefined) return {}
    const existing = replayRecords.get(key)
    // A continuation only probes before preflight. Explicit appends also track refusals.
    if (existing === undefined && args.childId !== undefined && childTaskId === undefined) return {}
    const digest = directPayloadDigest(args, scope)
    if (digest === undefined) return {}
    if (existing !== undefined) {
      if (existing.payloadDigest !== digest) {
        return { error: requestIdentityConflictResult(existing.role, existing.taskId) }
      }
      if (existing.finished === true) {
        const index = terminalReplayKeys.indexOf(key)
        if (index !== -1) {
          terminalReplayKeys.splice(index, 1)
          terminalReplayKeys.push(key)
        }
      }
      return { replay: replayResultOf(existing, pendingRecoveries.get(existing.childId)?.tracking === existing) }
    }
    // The bounded receipt cache can evict a continuation while its child is still reusable.
    if (kind === 'steer' && activeTaskId !== undefined && childTaskId !== undefined && typeof ledger?.hasRequest === 'function') {
      const seen = ledger.hasRequest(childTaskId, requestIdOf(parentId, execInfo, 'continue'))
      if (seen !== false) {
        return { error: gateFailure(seen === true ? 'duplicate' : 'storage-unavailable', {
          role: args.role, childId: args.childId, taskId: childTaskId,
        }) }
      }
    }
    const record = {
      key,
      role: args.role,
      taskId: childTaskId ?? logicalTaskIdOf(parentId, requestIdOf(parentId, execInfo, 'spawn'), 'spawn', args.role),
      payloadDigest: digest,
      state: 'pending',
      finished: false,
      attemptId: undefined,
      steer: kind === 'steer',
      continuation: kind === 'continue',
      childId: args.childId,
      priorCode: undefined,
    }
    replayRecords.set(key, record)
    return { record }
  }

  function markReplayState(record, state) {
    if (record === undefined || record === null || record.finished === true) return
    if (state === 'queued') {
      if (record.state === 'pending') record.state = 'queued'
      return
    }
    if (state === 'running') record.state = 'running'
    else if (state === 'pending' && record.state === 'queued') record.state = 'pending'
  }

  function noteReplayStart(record, info) {
    if (record === undefined || record === null || record.finished === true || info === null || typeof info !== 'object') return
    if (isNonEmptyString(info.childId)) record.childId = info.childId
    if (isNonEmptyString(info.attemptId)) record.attemptId = info.attemptId
    record.state = 'running'
  }

  function finishReplayRecord(record, result, retained = false) {
    if (record === undefined || record === null || record.finished === true) return
    if (result?.status === 'accepted' && result?.background === true) return
    if (result?.status === 'duplicate' || result?.code === 'REQUEST_IDENTITY_CONFLICT') {
      dropReplayRecord(record)
      return
    }
    if (record.steer) record.messageId = result?.messageId ?? result?.queuedMessageId
    if (isNonEmptyString(result?.attemptId)) record.attemptId = result.attemptId
    if (isNonEmptyString(result?.code)) record.priorCode = result.code
    record.state = result?.status === 'completed' || result?.delivery === 'steer'
      ? result.status
      : result?.status === 'aborted'
        ? 'aborted'
        : result?.status === 'failed'
          && (result.code === 'TASK_UNRECONCILED' || result.code === 'CANCEL_CONFIRMATION_FAILED'
            || (retained && result.code === 'TASK_LEDGER_PERSISTENCE'))
          ? 'unreconciled'
          : 'failed'
    record.finished = true
    // A steer can return before delivery, including a partially queued replacement.
    const pending = record.steer && pendingSteers.get(record.messageId)
    if (pending) pending.replayKey = record.key
    else archiveReplay(record.key)
  }

  function emitDiagnostic(fields) {
    if (typeof recordEvent !== 'function') return
    try {
      const result = recordEvent({
        ...fields,
        at: Date.now(),
      })
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {})
      }
    } catch {
    }
  }

  function emitGate(taskId, revision, reason) {
    emitDiagnostic({ type: 'dispatch.gated', taskId, revision, reason })
  }

  function emitProgress(parentId, taskId, role, stage, reasonCode, attempt) {
    if (typeof onProgress !== 'function') return
    if (!isNonEmptyString(parentId) || !isNonEmptyString(taskId) || !ROLE_IDS.includes(role)) return
    const event = { parentId, taskId, role, stage }
    if (reasonCode !== undefined) event.reasonCode = reasonCode
    if (attempt !== undefined) {
      if (!Number.isSafeInteger(attempt) || attempt < 1) return
      event.attempt = attempt
    }
    try {
      const result = onProgress(event)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {})
      }
    } catch {
    }
  }

  function emitMessageProgress(record, state) {
    if (typeof onMessageProgress !== 'function') return
    const event = {
      parentId: record.parentId,
      taskId: record.taskId,
      childId: record.childId,
      messageId: record.messageId,
      ...(record.run === undefined ? {} : { direction: 'to-child', attemptId: record.run.attemptId }),
      state,
      at: Date.now(),
    }
    try {
      const result = onMessageProgress(event)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {})
      }
    } catch {
    }
  }

  function emitRequested(taskId, attemptId, revision, stage, execInfo) {
    const callIds = callIdsOf(execInfo)
    emitDiagnostic({
      type: 'dispatch.requested',
      taskId,
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(callIds ?? {}),
      revision,
      stage,
    })
  }

  function emitPhase(fields, execInfo) {
    if (!isNonEmptyString(fields?.taskId) || !isNonEmptyString(fields?.stage)
      || !isNonEmptyString(fields?.state)) return
    const callIds = callIdsOf(execInfo)
    const event = {
      type: 'dispatch.phase',
      taskId: fields.taskId,
      ...(isNonEmptyString(fields.attemptId) ? { attemptId: fields.attemptId } : {}),
      ...(isNonEmptyString(fields.childId) ? { childId: fields.childId } : {}),
      ...(callIds ?? {}),
      stage: fields.stage,
      state: fields.state,
      ...(isNonEmptyString(fields.reason) ? { reason: fields.reason } : {}),
    }
    emitDiagnostic(event)
  }

  function emitReturnedPhase(args, result, execInfo) {
    if (args?.intent === 'cancel') return
    if (result === null || typeof result !== 'object') return
    if (!isNonEmptyString(result.taskId)) return
    if (result.status === 'duplicate') return
    let stage
    if (result.delivery === 'steer') stage = 'append'
    else if (args !== null && typeof args === 'object' && args.pipeline !== undefined) stage = 'pipeline'
    else if (args !== null && typeof args === 'object' && isNonEmptyString(args.intent)) stage = args.intent
    else stage = args !== null && typeof args === 'object' && args.childId !== undefined ? 'continue' : 'spawn'
    emitPhase({
      taskId: result.taskId,
      ...(isNonEmptyString(result.attemptId) ? { attemptId: result.attemptId } : {}),
      ...(isNonEmptyString(result.childId) ? { childId: result.childId } : {}),
      stage,
      state: 'returned',
      ...(isNonEmptyString(result.code) ? { reason: result.code } : {}),
    }, execInfo)
  }

  function registerActiveTask(task, logicalTaskId) {
    activeTaskIds.add(task.id)
    if (isNonEmptyString(logicalTaskId)) activeTaskLogicals.set(task.id, logicalTaskId)
    else if (isNonEmptyString(task.logicalTaskId)) activeTaskLogicals.set(task.id, task.logicalTaskId)
  }

  function unregisterActiveTask(taskId) {
    activeTaskIds.delete(taskId)
    activeTaskLogicals.delete(taskId)
    activeRuns.delete(taskId)
    for (const record of steerRecords.values()) {
      if (!record.pending && record.activeTaskId === taskId) forgetSteerRecord(record)
    }
  }

  function logicalTaskOf(task, fallback) {
    if (isNonEmptyString(task?.logicalTaskId)) return task.logicalTaskId
    const known = activeTaskLogicals.get(task?.id)
    if (isNonEmptyString(known)) return known
    return fallback
  }

  function servicesFor(continuation) {
    let subagents
    let llm
    try {
      subagents = ctx.subagents
      llm = ctx.llm
    } catch (error) {
      return { error: failedResult('SERVICES_UNAVAILABLE', `host services could not be read: ${errorMessage(error)}`) }
    }
    if (continuation) {
      if (subagents === null || subagents === undefined || typeof subagents !== 'object'
        || typeof subagents.sendMessage !== 'function') {
        return { error: failedResult('SERVICES_UNAVAILABLE', 'ctx.subagents.sendMessage() is unavailable') }
      }
    } else if (subagents === null || subagents === undefined || typeof subagents !== 'object'
      || typeof subagents.startActivation !== 'function') {
      return { error: failedResult('SERVICES_UNAVAILABLE', 'ctx.subagents.startActivation() is unavailable') }
    }
    if (llm === null || llm === undefined || typeof llm !== 'object'
      || typeof llm.isModelInCatalog !== 'function' || typeof llm.resolveCallConfig !== 'function') {
      return { error: failedResult('SERVICES_UNAVAILABLE', 'ctx.llm model catalog services are unavailable') }
    }
    return { subagents, llm }
  }

  function verifyIdleLiveChild(parentId, childId, known, allowMissing = false) {
    const inspect = 'Inspect the child state and retry intent "continue" only after a live verified idle Agent is present.'
    let agents
    try {
      agents = serviceOf(ctx, 'agents')
    } catch {
      agents = undefined
    }
    if (agents === null || agents === undefined
      || (typeof agents !== 'object' && typeof agents !== 'function')
      || typeof agents.get !== 'function') {
      return {
        error: {
          code: 'CHILD_RUN_STATE_CHANGED',
          reason: 'live-unavailable',
          message: `child ${JSON.stringify(childId)} cannot be verified as a live idle child for intent "continue": ctx.agents.get() is unavailable; nothing was sent and no continuation was started`,
          nextAction: inspect,
        },
      }
    }
    let child
    try {
      child = agents.get(childId)
    } catch (error) {
      return {
        error: {
          code: 'CHILD_RUN_STATE_CHANGED',
          reason: 'live-unavailable',
          message: `child ${JSON.stringify(childId)} cannot be verified as a live idle child for intent "continue": live Agent lookup failed (${errorMessage(error)}); nothing was sent and no continuation was started`,
          nextAction: inspect,
        },
      }
    }
    if (child === undefined && allowMissing) return { cold: true }
    if (child === null || typeof child !== 'object') {
      return {
        error: {
          code: 'CHILD_RUN_STATE_CHANGED',
          reason: 'live-unavailable',
          message: `child ${JSON.stringify(childId)} has no live Agent for intent "continue"; nothing was sent and no continuation was started`,
          nextAction: inspect,
        },
      }
    }

    let childSession
    let sessionId
    let agentId
    let header
    try {
      childSession = child.session
      sessionId = isNonEmptyString(childSession?.id) ? childSession.id : undefined
      agentId = isNonEmptyString(child.id) ? child.id : undefined
      header = childSession?.header
    } catch {
      childSession = undefined
      sessionId = undefined
      agentId = undefined
      header = undefined
    }
    const headerId = isPlainObject(header) && isNonEmptyString(header.id) ? header.id : undefined
    if (sessionId !== childId
      || (agentId !== undefined && agentId !== childId)
      || (headerId !== undefined && headerId !== childId)) {
      return {
        error: {
          code: 'CHILD_ID_MISMATCH',
          reason: 'agent-identity-mismatch',
          message: `the live Agent resolved for child ${JSON.stringify(childId)} reports a different session id; refusing intent "continue" without steering or sending anything`,
          nextAction: 'Use only the verified live child for this parent; check childId and the live session identity.',
        },
      }
    }
    const headerParent = isPlainObject(header) ? header.parentSession : undefined
    const headerOrigin = isPlainObject(header) ? header.origin : undefined
    if (headerParent !== known.parentId || headerOrigin !== 'subagent') {
      return {
        error: {
          code: 'CHILD_PARENT_MISMATCH',
          reason: 'agent-identity-mismatch',
          message: `the live Agent resolved for child ${JSON.stringify(childId)} does not carry the registered direct-parent subagent identity for parent ${JSON.stringify(known.parentId)}; refusing intent "continue" without steering or sending anything`,
          nextAction: 'Use only the direct-parent subagent child registered for this parent; check the live session identity.',
        },
      }
    }

    let status
    try {
      status = child.status
    } catch {
      status = undefined
    }
    if (status !== 'idle') {
      return {
        error: {
          code: 'CHILD_RUN_STATE_CHANGED',
          reason: 'child-not-idle',
          message: `child ${JSON.stringify(childId)} is not verified idle for intent "continue" (status ${JSON.stringify(typeof status === 'string' ? status : 'unavailable')}); nothing was sent or steered`,
          nextAction: 'Child is not idle: wait for it to settle, then retry intent "continue" only after its live state is verified idle.',
        },
      }
    }
    let root
    try {
      root = serviceOf(ctx, 'subagents')?.rootOf?.(child)
    } catch {
      // A live child with no runtime owner has no root.
    }
    if (root && root !== child) {
      return {
        error: {
          code: 'CHILD_RUN_STATE_CHANGED',
          reason: 'child-active',
          message: 'The host still owns this child activation. A continuation would reuse it without a new start; nothing was sent.',
          nextAction: 'Wait for the host activation to end before continuing this child.',
        },
      }
    }
    return { ok: true, child, childSession }
  }

  async function interruptedScope(parent, attempt, cwd) {
    if (attempt.scopeDigest === stableTaskId()) return READ_ONLY_ROLES.has(attempt.role) ? [] : undefined
    const history = await parent.session.readEvents(parent.session.inheritedEventCount ?? 0)
    for (let i = history.length - 1; i >= 0; --i) {
      const { type, data } = history[i] ?? {}
      if (type !== 'tool/ptc-dispatch' && type !== 'tool/ptc-dispatch-start' && type !== 'tool/call') continue
      if (data?.name !== SLIM_AUTO_DELEGATE_TOOL_NAME && data?.name !== SLIM_AUTO_ORCHESTRATOR_TOOL_NAME) continue
      let args = data.arguments
      if (type === 'tool/call') {
        if (typeof args !== 'string') continue
        try { args = JSON.parse(args) } catch { continue }
      }
      if (args?.role !== attempt.role || !args.scope) continue
      const scope = Array.isArray(args.scope) ? args.scope : [args.scope]
      const keys = scope.map(path => typeof path === 'string' && resolvePhysicalPath(path, cwd)?.key)
      if (keys.every(Boolean) && stableTaskId(...pruneScopeKeys(keys)) === attempt.scopeDigest) return scope
    }
  }

  async function inspectInterrupted(parent, id, signal, expectedAttemptId) {
    try {
      const parentId = parent.session.id
      const attempt = await ledger?.findInterrupted?.(parentId, id)
      if (!attempt?.recoveryKey || (expectedAttemptId !== undefined && expectedAttemptId !== attempt.attemptId)) return
      const { childId, role, taskId } = attempt
      const failed = attempt.reason === VERIFIED_CHILD_FAILURE
      const cwd = localWorkingCwd(parent, parent.session)
      const agents = serviceOf(ctx, 'agents')
      const persistence = serviceOf(ctx, 'sessionPersistence')
      const idle = (claim, lockId) => !disposed && !signal?.aborted && agents.get(parentId) === parent && agents.get(childId) === undefined
        && registry.lookup(childId) === claim && registry.activeTaskIdOf(childId) === lockId
        && !pendingRecoveries.has(childId) && localWorkingCwd(parent, parent.session)?.key === cwd.key
      if (!cwd || !ROLE_IDS.includes(role) || !idle()) return
      const deadline = AbortSignal.timeout(3000)
      const query = { signal: signal ? AbortSignal.any([signal, deadline]) : deadline }
      const stored = await persistence.stat(childId, query)
      if (!isNonEmptyString(stored?.revision) || (stored.formatStatus && stored.formatStatus !== 'current')) return
      const handle = await persistence.open(childId, 'read', query)
      let events
      try {
        const { header, inheritedEventCount } = handle
        if (header.id !== childId || header.parentSession !== parentId || header.origin !== 'subagent'
          || makeCwd(header.cwd)?.key !== cwd.key) return
        events = (await handle.read(inheritedEventCount, undefined, query)).events
        if (failed && (inheritedEventCount !== 0 || events.some((event, i) => event.seq !== i)
          || (stored.eventCount !== undefined && stored.eventCount !== events.length))) return
      } finally {
        await handle.close()
      }
      const descriptor = events.find(e => e.type === 'subagent/descriptor')?.data
      const selection = readSelection(events.findLast(e => e.type === 'model/selection')?.data)
      if (descriptor?.mode !== 'continuable' || descriptor.provider !== SPAWN_PROVIDER || !selection) return
      // A second message can be queued before the interrupted turn begins.
      let queued = 0
      for (const { type, data } of events) {
        if (type === 'agent/inbox/spliced') queued += data.inserted.length - (data.removedCount ?? 0)
      }
      if (queued !== 0) return
      const start = events.findLastIndex(e => e.type === 'turn/start')
      if (start < 0) return
      const tail = events.slice(start + 1)
      function isTaskInput(message) {
        const { kind, form } = message?.source ?? {}
        return !(form === 'snapshot' && (kind === 'runtime-context' || kind === 'time-context' || kind === 'todo-reminder'))
          && !(form === 'notice' && (kind === 'model-selection' || kind === 'plan-mode'))
          && !(kind === 'skill-catalog' && form === 'catalog')
          && !(kind === 'agent-instructions' && form === 'instructions')
      }
      const messages = tail.filter(e => e.type === 'user/message' && isTaskInput(e.data))
      const message = messages[0]?.data
      if (messages.length !== 1 || message?.source?.kind !== 'agent-message' || message.source.form !== 'relay'
        || message.source.senderSessionId !== parentId || !isNonEmptyString(message.id)) return
      const permissionKey = memberPermissionKey(effectiveConfigFor(store, parentId), role)
      const known = { parentId, childId, role, taskId, permissionKey, selection, temperature: attempt.recoveryTemperature }
      if (recoveryBinding(known, message.id).recoveryKey !== attempt.recoveryKey) return
      const end = tail.find(e => e.type === 'turn/end')
      const reason = end?.data.reason
      const turn = events[start].data.turn
      if (end && end.data.turn !== turn) return
      if (failed) {
        // A failed spawn needs its own complete first turn, never a torn or later turn.
        if (!Number.isSafeInteger(turn) || turn < 0 || message.role !== 'user' || (message.turn !== undefined && message.turn !== turn)
          || !end || classifyFailure(turnFailureFacts(reason)) !== attempt.failureClass) return
        // A title or model setting may be recorded outside the failed turn without starting any work.
        if (events.some(e => (e.seq < events[start].seq || e.seq > end.seq)
          && (e.type.startsWith('turn/') || e.type.startsWith('step/') || e.type.startsWith('tool/')
            || e.type === 'assistant/message' || (e.type === 'user/message' && isTaskInput(e.data))))) return
      } else if (end && reason?.kind !== 'interrupted' && !(reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')) return
      // The host must have consumed our message and closed every call before recovery.
      const pending = new Map()
      for (const { type, data } of tail) {
        if (type === 'agent/inbox/spliced' && data.inserted.some(isTaskInput)) return
        const ptc = failed && (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch')
        if (!ptc && type !== 'tool/call' && type !== 'tool/result') continue
        const opening = type === 'tool/call' || type === 'tool/ptc-dispatch-start'
        const id = ptc ? data.subCallId : opening ? data.callId : data.message?.toolCallId
        const call = pending.get(id)
        if (failed && (!isNonEmptyString(id) || (opening ? call : !call)
          || (ptc ? !pending.has(data.rootCallId) : data.turn !== turn))) return
        if (opening) pending.set(id, data)
        else {
          if (data.error?.code === 'TOOL_OUTCOME_UNKNOWN') return
          if (failed && (ptc ? call.rootCallId !== data.rootCallId || call.parentCallId !== data.parentCallId || call.name !== data.name
            : call.step !== data.step || data.message.role !== 'tool')) return
          pending.delete(id)
        }
      }
      if (pending.size) return
      const scope = await interruptedScope(parent, attempt, cwd)
      if (!scope || query.signal.aborted) return
      const current = (claim, lockId) => {
        if (!idle(claim, lockId)) return false
        const config = effectiveConfigFor(store, parentId)
        return memberPermissionKey(config, role) === permissionKey && roleRoutes(config, role, parent.model.current())
          .some(route => route.provider === selection.provider && route.model === selection.model)
      }
      const latest = await ledger.findInterrupted(parentId, childId)
      if (!isDeepStrictEqual(latest, attempt) || (await persistence.stat(childId, query))?.revision !== stored.revision || !current()) return
      return { ...known, state: attempt.state, attemptId: attempt.attemptId,
        ...(failed ? { failureClass: attempt.failureClass } : {}),
        cwd, scope, scopeDigest: attempt.scopeDigest, revision: stored.revision, current }
    } catch {
      // A missing or unreadable proof must not change ownership or the durable attempt.
    }
  }

  function reclaimInterrupted(known, input, config) {
    const { parentId, role, childId, taskId, scopeDigest, cwd } = known
    if (!known.current()) throw dispatchError('CHILD_RUN_STATE_CHANGED', 'The interrupted child is no longer idle.')
    const { created, handle } = registry.reserveWithStatus({
      parentId, role, cwd: cwd.path, logicalTaskId: taskId, stage: 'spawn', prompt: input.prompt, scope: input.scope?.length ? input.scope : known.scope,
    })
    if (!created) throw dispatchError('CHILD_TASK_ACTIVE', 'An identical reservation is active.')
    try {
      if (stableTaskId(...handle.scopeKeys) !== scopeDigest) {
        throw dispatchError('SCOPE_ESCALATION', 'Continue the task with its original scope.')
      }
      registry.claim(childId, { ...input, taskId: handle.id, permissionConfig: config })
      return { ...handle, rollback: () => forgetChild(childId) }
    } catch (error) {
      handle.finish('failed')
      throw error
    }
  }

  async function storedRecoveryTail(persistence, { parentId, childId, seq, turn }, signal) {
    const handle = await persistence.open(childId, 'read', { signal })
    try {
      const header = handle.header
      if (signal.aborted || header?.id !== childId || header.parentSession !== parentId || header.origin !== 'subagent') return false
      const { events } = await handle.read(seq - 1, 2, { signal })
      const end = events[0]
      return events.length === 1 && end?.seq === seq - 1 && end.type === 'turn/end'
        && end.data?.turn === turn && end.data.reason?.kind === 'error'
    } finally {
      await handle.close()
    }
  }

  function verifyResumeIdentity(parentId, childId, known, signal, recovery) {
    const unverified = {
      error: {
        code: 'CHILD_RUN_STATE_CHANGED',
        reason: 'run-state-unverified',
        message: 'the exact child identity could not be verified; nothing was sent',
        nextAction: 'Do not retry until the child and its direct creator can be verified.',
      },
    }
    function checkLive() {
      try {
        if (!disposed && !signal?.aborted && known?.childId === childId && known.parentId === parentId
          && registry.lookup(childId) === known && registry.activeTaskIdOf(childId) === recovery?.lockId) {
          return verifyIdleLiveChild(parentId, childId, known, true)
        }
      } catch {}
      return unverified
    }

    async function checkStored() {
      try {
        const persistence = serviceOf(ctx, 'sessionPersistence')
        if (typeof persistence?.stat !== 'function') return unverified
        const deadline = AbortSignal.timeout(1000)
        const querySignal = signal ? AbortSignal.any([signal, deadline]) : deadline
        if (querySignal.aborted) return unverified
        const stopped = new Promise(resolve => querySignal.addEventListener('abort', () => resolve(undefined), { once: true }))
        const stored = await Promise.race([persistence.stat(childId, { signal: querySignal }), stopped])
        const format = stored?.formatStatus
        if (querySignal.aborted || (format !== undefined && format !== 'current')) return unverified
        const header = stored?.header
        if (header?.id !== childId || header.parentSession !== parentId || header.origin !== 'subagent') return unverified
        if (recovery) {
          if (!isNonEmptyString(stored.revision) || !stored.revision.trim()
            || (recovery.storedRevision !== undefined && recovery.storedRevision !== stored.revision)) return unverified
          // The host's last flush is best effort. An unchanged revision may still end before the failed turn.
          const atEnd = stored.eventCount === undefined
            ? await Promise.race([storedRecoveryTail(persistence, recovery, querySignal), stopped])
            : stored.eventCount === recovery.seq
          if (!atEnd || querySignal.aborted) return unverified
          recovery.storedRevision = stored.revision
        }

        // A live Agent or another run may have appeared during stat.
        const latest = checkLive()
        return latest.cold ? { ok: true } : latest
      } catch {
        return unverified
      }
    }

    const live = checkLive()
    return live.cold ? checkStored() : live
  }

  function childClaimIsCurrent({ parentId, childId, role, taskId, known }, lockId) {
    try {
      return !disposed && known?.childId === childId && known.parentId === parentId && known.role === role
        && registry.lookup(childId) === known && registry.identityOf(childId)?.taskId === taskId
        && registry.activeTaskIdOf(childId) === lockId
    } catch {
      return false
    }
  }

  // Cold model maintenance has no activation events. Observe continuously from turn/end, including the ledger write.
  function watchRecovery({ parent, parentId, parentSession, child, childId, session, identity, claim, role, taskId, attemptId }, end) {
    const disposers = []
    const wait = Promise.withResolvers()
    const plan = { parent, parentId, parentSession, child, childId, session, identity, known: claim, role, taskId, attemptId,
      seq: end.seq + 1, turn: end.data.turn, wait,
      cancel(reason) {
        if (plan.cancelled) return
        plan.cancelled = reason
        if (pendingRecoveries.get(childId) === plan) pendingRecoveries.delete(childId)
        wait.resolve()
      },
      dispose() {
        while (disposers.length) {
          try { disposers.pop()?.() } catch {}
        }
      },
    }
    const onInput = info => {
      if (info?.agent?.id === childId) plan.cancel('takeover')
    }
    try {
      disposers.push(ctx.on('subagent/start', info => {
        if (isChildLifecycleEvent(info, childId)) plan.cancel('takeover')
      }))
      disposers.push(ctx.on('agent/inbox/inserted', onInput))
      disposers.push(ctx.on('agent/inbox/claimed', onInput))
      disposers.push(ctx.on('session/event', (changed, event) => {
        if ((changed?.id === childId && event !== end) || (changed === parentSession && event?.type === 'workspace-root/change')) plan.cancel('takeover')
      }))
      if (!READ_ONLY_ROLES.has(role)) disposers.push(registry.watchRecoveryScope?.(childId, () => plan.cancel('scope')))
      if (disposers.every(off => typeof off === 'function')) return plan
    } catch {}
    plan.dispose()
  }

  function recoveryOwnerIsCurrent(plan) {
    const { parent, parentSession, parentId, child, childId, session, seq, identity, revision } = plan
    try {
      const agents = serviceOf(ctx, 'agents')
      const live = agents?.get(childId)
      const root = parentSession.header
      return !disposed && !plan.cancelled && parent.session === parentSession && parentSession.id === parentId
        && (parent.id === undefined || parent.id === parentId) && root != null && (root.id === undefined || root.id === parentId)
        && root.parentSession === undefined && root.origin !== 'subagent' && registry.lookup(parentId) === undefined
        && agents?.get(parentId) === parent && registry.identityOf(childId) === identity
        && (live === undefined || (live === child && live.session === session && session.seq === seq))
        && revisionOf(store, effectiveConfigFor(store, parentId)) === revision
    } catch {
      return false
    }
  }

  function isRecoveryPending(parent, childId, attemptId) {
    const plan = pendingRecoveries.get(childId)
    return !!plan && plan.parent === parent && plan.attemptId === attemptId
      && (plan.lockId === undefined || (plan.known?.taskId === plan.lockId && activeTaskLogicals.get(plan.lockId) === plan.taskId))
      && childClaimIsCurrent(plan, plan.lockId) && recoveryOwnerIsCurrent(plan)
  }

  function appendAttemptIsCurrent(input) {
    const { taskId, activeTaskId, expectedAttemptId } = input
    try {
      return activeTaskId !== undefined && activeTaskLogicals.get(activeTaskId) === taskId
        && childClaimIsCurrent(input, activeTaskId)
        && ledger?.isRunningAttempt?.({ ...input, attemptId: expectedAttemptId }) === true
    } catch {
      return false
    }
  }

  function liveRunIsCurrent({ run, agent, session, childId, parentId, role, taskId, activeTaskId }) {
    try {
      const agents = serviceOf(ctx, 'agents')
      const parent = run?.parent
      const root = parent?.session?.header
      const header = session?.header
      return run !== undefined && !disposed && !run.requested && activeRuns.get(activeTaskId) === run
        && run.child === agent && run.session === session && run.childId === childId && run.parentId === parentId
        && run.role === role && run.taskId === taskId && isAttemptId(run.attemptId)
        && parent.id === parentId && run.parentSession === parent.session && parent.session.id === parentId
        && root != null && (root.id === undefined || root.id === parentId) && root.parentSession === undefined
        && root.origin !== 'subagent' && registry.lookup(parentId) === undefined && agents.get(parentId) === parent
        && agents.get(childId) === agent && agent.id === childId && agent.session === session && session.id === childId
        && agent.status === 'running' && header?.origin === 'subagent' && header.parentSession === parentId
        && (header.id === undefined || header.id === childId) && registry.identityOf(childId) === run.identity
    } catch {
      return false
    }
  }

  function steerRunIsCurrent(record) {
    const { run, taskId, activeTaskId, childId, parentId, role, known } = record
    return liveRunIsCurrent(record)
      && appendAttemptIsCurrent({ taskId, activeTaskId, childId, parentId, role, known, expectedAttemptId: run.attemptId })
  }

  function runningTaskReview(parent, excludeChildId) {
    const siblings = []
    for (const run of activeRuns.values()) {
      try {
        if (run.parent !== parent || run.childId === excludeChildId || run.changed || run.requested
          || (!run.claim && !run.continuation)) continue
        const turn = run.currentTurn?.()
        if (!turn || (!run.continuation && !verifiedFirstMessage(turn)) || turn.session !== run.session || turn.runId !== run.runId
          || !Number.isSafeInteger(turn.seq) || turn.seq < 0
          || serviceOf(ctx, 'agents')?.turnBoundaryOf?.(turn.session)?.openTurnStartSeq !== turn.seq) continue
        const current = { ...run, run, agent: run.child, activeTaskId: run.lockId, known: run.claim ?? registry.lookup(run.childId) }
        if (liveRunIsCurrent(current) && activeTaskLogicals.get(run.lockId) === run.taskId
          && childClaimIsCurrent(current, run.lockId) && run.currentTurn?.() === turn) {
          siblings.push(`${run.role} (childId: ${run.childId})`)
        }
      } catch {}
    }
    if (!siblings.length) return ''
    // Only the live snapshot omits the second argument; failed receipts may pass undefined.
    const review = arguments.length === 1 ? 'Review running tasks' : 'At handoff, review other running tasks'
    return `${review} before waiting or final delivery: ${siblings.join(', ')}. On new evidence, ask now: what independent output remains?`
      + ` If you or another task solved it and none remains, immediately use the verified ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} route (intent "cancel", exact role and childId); no extra scope, questions, summary or waiting.`
      + ' Keep needed or uncertain work and requested independent reviews regardless of role or time.'
      + ' Ask for a summary first only for suspected duplication without new evidence. Pending is not termination; do not repeat or poll.'
  }

  function acknowledgeSteer(exactChildAgent, messageId) {
    const record = steerRecords.get(messageId)
    if (record?.agent !== exactChildAgent || record?.deliveryState !== 'delivered' || record.submitting
      || !record.queuedPublished || !(Date.now() < record.expiresAt) || !steerRunIsCurrent(record)) return false
    if (!record.notifiedStates.has('acknowledged')) {
      record.notifiedStates.add('acknowledged')
      emitMessageProgress(record, 'acknowledged')
    }
    return true
  }

  function inSameIdleProject(parent, parentId, { taskId, attemptId, childId, role }) {
    const known = registry.lookup(childId)
    if (parent.session.id !== parentId || !childClaimIsCurrent({ parentId, childId, role, taskId, known })) return false
    const live = verifyIdleLiveChild(parentId, childId, known, true)
    if (live.cold === true) {
      const identity = registry.identityOf(childId)
      const proof = coldDependencyProjects.get(identity)
      if (proof === undefined || proof.attemptId !== attemptId || proof.claim !== known || cancellationHistory.get(identity)?.parent.deref() !== parent
        || proof.parentEpoch !== projectEpochs.get(parent.session) || proof.childEpoch !== projectEpochs.get(identity)) return false
      const cwd = localWorkingCwd(parent, parent.session)
      if (cwd?.key !== proof.cwdKey || physicalProjectKey(cwd) !== proof.key) {
        coldDependencyProjects.delete(identity)
        return false
      }
      return childClaimIsCurrent({ parentId, childId, role, taskId, known })
    }
    if (live.ok !== true) return false
    const directory = serviceOf(parent.ctx, 'workingDirectory') ?? serviceOf(ctx, 'workingDirectory')
    const theirDirectory = serviceOf(live.child.ctx, 'workingDirectory') ?? directory
    const parentCwd = makeCwd(directory.get(parent.session))
    const childCwd = makeCwd(theirDirectory.get(live.childSession))
    const originCwd = makeCwd(live.childSession.header.cwd)
    const parentHost = directory.host(parent.session)
    const childHost = theirDirectory.host(live.childSession)
    return parentCwd !== undefined && parentCwd.key === childCwd?.key && parentCwd.key === originCwd?.key
      && (parentHost === undefined ? childHost === undefined : isNonEmptyString(parentHost?.id)
        && parentHost.id === childHost?.id && makeCwd(parentHost.cwd)?.key !== undefined
        && makeCwd(parentHost.cwd).key === makeCwd(childHost.cwd)?.key)
      && childClaimIsCurrent({ parentId, childId, role, taskId, known })
  }

  function forgetChild(childId) {
    try {
      return registry.forget(childId)
    } catch {
      return false
    }
  }

  function retireContinuationChild(childId, continuation) {
    if (forgetChild(childId) === true) return true
    rollbackContinuation(continuation)
    return false
  }

  function reserveRaw(parentId, role, prompt, scope, cwd, logicalTaskId, stage, trustedRequestId) {
    let reserved
    try {
      const input = {
        parentId,
        role,
        prompt,
        scope: [...scope],
        cwd,
        ...(logicalTaskId === undefined ? {} : { logicalTaskId }),
        ...(stage === undefined ? {} : { stage }),
        ...(trustedRequestId === undefined ? {} : { requestId: trustedRequestId }),
      }
      if (typeof registry.reserveWithStatus === 'function') {
        const result = registry.reserveWithStatus(input)
        reserved = isPlainObject(result)
          ? { task: result.handle, created: result.created }
          : { task: result, created: undefined }
      } else {
        reserved = { task: registry.reserve(input), created: undefined }
      }
    } catch (error) {
      if (errorCode(error) === 'SCOPE_CONFLICT') {
        return {
          error: failedResult(
            'SCOPE_CONFLICT',
            'the requested scope overlaps another active delegation; no task was reserved, no judge was invoked, and no child was started',
            {
              role,
              ...(logicalTaskId === undefined ? {} : { taskId: logicalTaskId }),
              field: 'scope',
              nextAction: 'Wait for the overlapping active delegation to finish, then retry; or choose a scope that does not overlap any active reservation. Do not resend this request while the overlap remains.',
            },
          ),
        }
      }
      return {
        error: failedResult('REGISTRY_RESERVE_FAILED', `task reservation failed: ${errorMessage(error)}`, {
          role,
          ...(logicalTaskId === undefined ? {} : { taskId: logicalTaskId }),
        }),
      }
    }
    const task = reserved.task
    if (task === null || typeof task !== 'object' || !isNonEmptyString(task.id) || typeof task.finish !== 'function') {
      return {
        error: failedResult('REGISTRY_INVALID', 'registry.reserve() must return { id, finish(status) }', {
          role,
          ...(logicalTaskId === undefined ? {} : { taskId: logicalTaskId }),
        }),
      }
    }
    return { task, created: reserved.created }
  }

  function duplicateTaskResult(role, task, attempts, logicalTaskId) {
    return {
      status: 'accepted',
      role,
      code: 'TASK_IN_PROGRESS',
      taskId: logicalTaskOf(task, logicalTaskId),
      reason: 'attempt-active',
      message: 'an identical task is already active; this call did not start, claim, or release it',
      ...(attempts === undefined || attempts.length === 0 ? {} : { attempts }),
    }
  }

  async function attemptSpawn(input) {
    const {
      parent, parentId, role, taskText, promptText, label, settings, recheckConfig,
      subagents, llm, signal, taskId, requestId, stage, fallbackScope, cwd,
      getCurrentTask, releaseCurrentTask, finishCurrentTask, retainCurrentTask, reserveNextTask,
      background = false, onStarted, requireConfirmedStart = false, execInfo,
      onVerifiedStart, bindCapacityChild, includeDurableState = false,
      identityTaskIds = [], onLateTerminal,
    } = input
    const { routes } = settings
    const attempts = []
    let lastFailure
    let currentAttemptId
    let currentSelection
    let retry = false
    let adviceRecorded = false
    let retainObservation = false
    let attemptsBegun = 0
    let terminalVerified = false
    let terminalFailureClass
    let recovery

    async function observeCurrent(state, extra = {}) {
      if (currentAttemptId === undefined) return true
      return persistLedgerFact(ledger, {
        taskId,
        attemptId: currentAttemptId,
        state,
        revision: settings.revision,
        ...extra,
      })
    }

    function retainUnconfirmedChild(childId, observation, options) {
      if (disposeComplete) return
      const retained = retainCurrentTask?.()
      if (retained === undefined) return
      retainObservation = true
      return holdUnconfirmedChild({
        outcome: observation.taskOutcome,
        ...options, childId, parentId, observation, pendingRetentions, observe: observeCurrent,
        durable: ledger !== undefined,
        onStarted: () => notifyRole({ childId, role, parentId }),
        releaseLock: (status, forget) => retained.release(status, forget ? childId : undefined),
        ...(!options?.immediate && typeof onLateTerminal === 'function'
          ? {
            onLateTerminal: info => onLateTerminal({
              ...info,
              role,
              taskId,
              attemptId: currentAttemptId,
              selection: currentSelection,
            }),
          }
          : {}),
      })
    }

    async function beginCurrentAttempt() {
      const task = getCurrentTask()
      if (task === undefined) {
        return {
          error: failedResult('REGISTRY_TASK_LOST', 'the active task reservation disappeared before claim', {
            role,
            taskId,
          }),
        }
      }
      const scopeKeys = Array.isArray(task.scopeKeys)
        ? [...task.scopeKeys]
        : Array.isArray(fallbackScope) ? [...fallbackScope] : []
      const begun = await ledgerBegin(ledger, {
        taskId,
        requestId,
        parentId,
        role,
        revision: settings.revision,
        scopeKeys,
        stage,
        ...(includeDurableState ? { includeState: true } : {}),
        ...(!retry && identityTaskIds.length > 0 ? { identityTaskIds } : {}),
        ...input.dependencies,
        ...(retry ? { retry: true } : {}),
      })
      if (!begun.ok) {
        if (begun.reason === 'dependency-not-ready') return { error: dependencyNotReady(role) }
        if (begun.reason === 'identity-conflict') {
          return {
            error: requestIdentityConflictResult(
              isNonEmptyString(begun.conflict?.role) ? begun.conflict.role : role,
              isNonEmptyString(begun.conflict?.taskId) ? begun.conflict.taskId : taskId,
            ),
          }
        }
        if (stage === 'spawn' && !retry && begun.state !== undefined
          && (begun.reason === 'duplicate' || begun.reason === 'attempt-active' || begun.reason === 'unreconciled')) {
          return { error: ledgerReplayResult(begun.reason, begun.state, role, taskId) }
        }
        return { error: gateFailure(begun.reason, { role, taskId }) }
      }
      currentAttemptId = begun.attemptId
      attemptsBegun += 1
      retry = true
      return { ok: true }
    }

    async function prepareRetryAttempt(lockHeld) {
      if (signal.aborted) {
        emitProgress(parentId, taskId, role, 'cancelled', 'aborted', attemptsBegun + 1)
        if (lockHeld) {
          finishCurrentTask('failed')
          releaseCurrentTask()
        }
        return {
          error: {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...abortInfo(signal),
            ...(attempts.length === 0 ? {} : { attempts }),
          },
        }
      }
      const blocked = recheckConfig()
      if (blocked) return { error: { ...blocked, attempts } }
      const capacity = capacityStatus(subagents, parent)
      if (!capacity.ok) {
        emitProgress(parentId, taskId, role, 'failed', capacity.code, attemptsBegun + 1)
        if (lockHeld) {
          finishCurrentTask('failed')
          releaseCurrentTask()
        }
        emitGate(taskId, settings.revision, capacity.reason)
        return {
          error: capacityFailure(capacity, {
            role,
            taskId,
            ...(attempts.length === 0 ? {} : { attempts }),
          }),
        }
      }
      if (lockHeld) {
        finishCurrentTask('failed')
        releaseCurrentTask()
      }
      const next = reserveNextTask()
      if (next.error !== undefined) {
        emitProgress(
          parentId,
          taskId,
          role,
          'failed',
          next.error.code === 'REGISTRY_INVALID' || next.error.code === 'SCOPE_CONFLICT'
            ? next.error.code
            : 'REGISTRY_RESERVE_FAILED',
          attemptsBegun + 1,
        )
        return {
          error: {
            ...next.error,
            ...(attempts.length === 0 ? {} : { attempts }),
          },
        }
      }
      if (next.duplicate !== undefined) {
        const duplicateTaskId = logicalTaskOf(next.duplicate, taskId)
        emitGate(duplicateTaskId, settings.revision, 'attempt-active')
        return {
          error: duplicateTaskResult(role, next.duplicate, attempts, duplicateTaskId),
        }
      }
      return { ok: true }
    }

    let backgroundStarted = false
    for (let index = 0; index < routes.length; index += 1) {
      terminalVerified = false
      terminalFailureClass = undefined
      const route = routes[index]
      let hasNext = index + 1 < routes.length && !(background === true && backgroundStarted)
      if (signal.aborted) {
        emitProgress(
          parentId,
          taskId,
          role,
          'cancelled',
          'aborted',
          attemptsBegun > 0 ? attemptsBegun + 1 : undefined,
        )
        return {
          status: 'aborted',
          role,
          taskId,
          ...abortInfo(signal),
          ...(attempts.length === 0 ? {} : { attempts }),
        }
      }

      const startedAttempt = await beginCurrentAttempt()
      if (startedAttempt.error !== undefined) {
        return {
          ...startedAttempt.error,
          ...(attempts.length === 0 ? {} : { attempts: startedAttempt.error.attempts ?? attempts }),
        }
      }
      const admitted = await observeCurrent('admitted')
      if (!admitted) {
        return ledgerPersistenceFailure(
          'the task ledger could not record admission; no judge, child, or fallback was started',
          {
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...(attempts.length === 0 ? {} : { attempts }),
          },
        )
      }

      const recordAdvice = autoUsage !== undefined && route.effort === 'dynamic' && !adviceRecorded
      let resolved
      try {
        resolved = await resolveEffort({
          llm,
          route,
          parent,
          signal,
          task: taskText,
          config: settings.config,
          taskId,
          revision: settings.revision,
          ledger,
          recordEvent,
          onJudge,
          sessionId: parent.session.id,
          ...(recordAdvice ? { includeDecisionCode: true } : {}),
        })
      } catch (error) {
        if (signal.aborted) {
          await observeCurrent('cancelled', { reason: 'cancelled' })
          return {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...abortInfo(signal),
            ...(attempts.length === 0 ? {} : { attempts }),
          }
        }
        lastFailure = { code: errorCode(error) ?? 'EFFORT_PREFLIGHT_FAILED', message: errorMessage(error) }
        attempts.push({ provider: route.provider, model: route.model, effort: route.effort, ...lastFailure })
        const recorded = await observeCurrent('failed', {
          reason: shortReason(lastFailure.code, 'preflight-failed'),
        })
        if (!recorded) {
          return ledgerPersistenceFailure(
            'the task ledger could not record a failed preflight attempt; no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (!hasNext) break
        const retried = await prepareRetryAttempt(true)
        if (retried.error !== undefined) return retried.error
        continue
      }

      const selection = readSelection(resolved?.selection)
      currentSelection = selection
      if (recordAdvice && selection && !signal.aborted && resolved.decisionStats) {
        adviceRecorded = true
        noteAuto(parentId, resolved)
      }
      if (selection === undefined) {
        lastFailure = { code: 'INVALID_SELECTION', message: 'resolveEffort returned no usable selection' }
        attempts.push({ provider: route.provider, model: route.model, effort: route.effort, ...lastFailure })
        const recorded = await observeCurrent('failed', { reason: 'invalid-selection' })
        if (!recorded) {
          return ledgerPersistenceFailure(
            'the task ledger could not record a failed effort resolution; no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (!hasNext) break
        const retried = await prepareRetryAttempt(true)
        if (retried.error !== undefined) return retried.error
        continue
      }
      if (signal.aborted) {
        await observeCurrent('cancelled', { reason: 'cancelled' })
        return {
          status: 'aborted',
          role,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          ...abortInfo(signal),
          ...(attempts.length === 0 ? {} : { attempts }),
        }
      }
      const liveCapacity = capacityStatus(subagents, parent)
      if (!liveCapacity.ok) {
        await observeCurrent('failed', { reason: liveCapacity.reason })
        if (ledger === undefined) emitGate(taskId, settings.revision, liveCapacity.reason)
        return capacityFailure(liveCapacity, {
          role,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          ...(attempts.length === 0 ? {} : { attempts }),
        })
      }

      const currentTask = getCurrentTask()
      if (currentTask === undefined) {
        return failedResult('REGISTRY_TASK_LOST', 'the active task reservation disappeared before claim', {
          role,
          taskId,
        })
      }
      const blocked = input.admissionError?.() ?? recheckConfig()
      if (blocked) {
        if (!await observeCurrent('failed', { reason: blocked.reason ?? 'preflight-failed', noSend: true })) {
          return ledgerPersistenceFailure('the task ledger could not record the blocked dispatch; no child was started', {
            role, taskId, attemptId: currentAttemptId,
          })
        }
        return blocked
      }
      const childId = randomUUID()
      const childName = childNameFor(role, childId)
      let claim
      try {
        claim = registry.claim(childId, { parentId, role, selection, taskId: currentTask.id, name: childName,
          permissionConfig: settings.config,
          ...(route.temperature === undefined ? {} : { temperature: route.temperature }),
        })
      } catch (error) {
        forgetChild(childId)
        await observeCurrent('failed', { reason: 'registry-claim-failed' })
        return failedResult('REGISTRY_CLAIM_FAILED', `child registration failed: ${errorMessage(error)}`, {
          role,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          ...(attempts.length === 0 ? {} : { attempts }),
        })
      }
      initCancellationHistory(parent, childId, taskId)
      try { bindCapacityChild?.(childId) } catch {  }

      let auditOptions
      if (!READ_ONLY_ROLES.has(role)) {
        try {
          auditOptions = {
            scopeKeys: currentTask.scopeKeys,
            cwd,
          }
        } catch {
          auditOptions = undefined
        }
      }
      const run = { parent, parentId, childId, role, taskId, lockId: currentTask.id, attemptId: currentAttemptId,
        ...(stage === 'spawn' ? { claim, admissionCwd: cwd } : {}),
        // Earlier routes can only have failed preflight or been proven not to have started.
        ...(background && !backgroundStarted && isAttemptId(currentAttemptId) ? { recoveryTools: [], watchRecovery } : {}),
        terminal: Promise.withResolvers(), onStart: info => bindRun(run, info) }
      const readOwner = (auditOptions || run.recoveryTools) && options?.getSlimAutoReadTool
      const observation = createChildObservation(ctx, childId, auditOptions, readOwner, run)
      if (observation.error !== undefined) {
        forgetChild(childId)
        releaseCurrentTask()
        await observeCurrent('failed', { reason: 'observation-unavailable' })
        return failedResult(
          'EVENT_OBSERVATION_UNAVAILABLE',
          `child lifecycle observation could not be installed: ${errorMessage(observation.error)}`,
          {
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...(attempts.length === 0 ? {} : { attempts }),
          },
        )
      }
      try {
      let activation
      try {
        emitRequested(taskId, currentAttemptId, settings.revision, stage, execInfo)
        activation = await subagents.startActivation({
          childId,
          name: childName,
          provider: SPAWN_PROVIDER,
          parent,
          cwd,
          prompt: [{ type: 'text', text: promptText }],
          label,
          agentOptions: selection,
          delivery: 'caller',
          maxDepth: 1,
          signal,
        })
      } catch (error) {
        const startRejectedCode = confirmedNotStartedCode(error, signal, childId)
        const started = observedChildStart(observation, parentId) !== undefined
        if (started || startRejectedCode === undefined) {
          const reason = started ? 'started-before-reject' : RUNTIME_REASONS.START_UNCONFIRMED
          if (started) {
            try { onVerifiedStart?.({ childId, attemptId: currentAttemptId }) } catch {  }
            notifyRole({ childId, role, parentId })
            await observeCurrent('dispatched', { childId })
            await observeCurrent('unreconciled', { childId, reason })
            retainUnconfirmedChild(childId, observation)
          } else {
            retainUnconfirmedChild(childId, observation, { pendingReason: reason })
            emitProgress(parentId, taskId, role, 'unreconciled', 'START_REJECTED_UNRECONCILED', attemptsBegun)
          }
          return failedResult(
            'TASK_UNRECONCILED',
            started
              ? 'startActivation rejected after a real subagent/start; no fallback was started; verify the previous task and child state before dispatching again'
              : 'startActivation rejected without proof the child never started; the claim and task/scope lock remain pending until its matching lifecycle pair or dispatcher teardown; no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              reason,
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (signal.aborted) {
          await observeCurrent('cancelled', { reason: 'cancelled' })
          if (forgetChild(childId) === false) finishCurrentTask('failed')
          releaseCurrentTask()
          return {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...(attempts.length === 0 ? {} : { attempts }),
          }
        }
        const activationLimit = startRejectedCode === 'ACTIVATION_LIMIT_REACHED'
        const nonModelFailure = isNonModelStartRejection(startRejectedCode)
        const failure = activationLimit
          ? {
            code: 'NO_CAPACITY',
            message: 'host reported ACTIVATION_LIMIT_REACHED before publishing a child; this is an activation capacity refusal, not a reason to switch models',
            causeCode: startRejectedCode,
          }
          : startRejectedCode === 'CHILD_ATTACH_FAILED'
            ? { code: startRejectedCode, message: errorMessage(error) }
            : { code: startRejectedCode, message: `host rejected startup before publishing a child (${startRejectedCode})` }
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          ...failure,
        })
        lastFailure = failure
        const recorded = await observeCurrent('failed', {
          reason: shortReason(failure.code, 'start-failed'),
        })
        const forgotten = forgetChild(childId)
        if (forgotten === false) {
          finishCurrentTask('failed')
          releaseCurrentTask()
          if (signal.aborted) {
            return {
              status: 'aborted',
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...abortInfo(signal),
              ...(attempts.length === 0 ? {} : { attempts }),
            }
          }
          return failedResult(
            'REGISTRY_FORGET_FAILED',
            'the unstarted child claim could not be released; the fallback cannot be claimed',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        releaseCurrentTask()
        if (!recorded) {
          return ledgerPersistenceFailure(
            'the task ledger could not record a failed start; no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (signal.aborted) {
          return {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...abortInfo(signal),
            ...(attempts.length === 0 ? {} : { attempts }),
          }
        }
        if (activationLimit) {
          const result = capacityFailure({ code: 'NO_CAPACITY', reason: 'no-capacity' }, {
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            causeCode: startRejectedCode,
          })
          return {
            ...result,
            message: failure.message,
            ...(attempts.length === 0 ? {} : { attempts }),
          }
        }
        if (!hasNext || nonModelFailure) break
        const retried = await prepareRetryAttempt(false)
        if (retried.error !== undefined) return retried.error
        continue
      }

      const handle = inspectActivationHandle(activation)
      const mismatch = isNonEmptyString(handle.childId) && handle.childId !== childId
      if (!handle.valid || mismatch) {
        const stopped = await discardActivation(activation, activationWaitOptions)
        const started = observedChildStart(observation, parentId) !== undefined
        const causeCode = mismatch ? 'CHILD_ID_MISMATCH' : 'INVALID_ACTIVATION'
        const diagnostic = mismatch
          ? 'host startActivation returned a child id that does not match the reservation'
          : 'host startActivation returned an invalid activation handle'
        const extra = {
          role, taskId, childId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          ...(attempts.length === 0 ? {} : { attempts }),
        }
        if (mismatch && (!handle.valid || !stopped.confirmed)) {
          await observeCurrent('unreconciled', { reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
          retainUnconfirmedChild(childId, observation, { teardownOnly: true })
          return failedResult('TASK_UNRECONCILED', `${diagnostic}; the reserved claim and scope lock are retained until dispatcher teardown because the receipt cannot be tied to a stopped run; no fallback was started`, {
            ...extra, reason: RUNTIME_REASONS.STOP_UNCONFIRMED, causeCode,
            ...(stopped.timedOut ? { timedOut: true } : {}),
          })
        }
        const reservedRunOpen = started && (!mismatch || !verifyChildTerminalEvidence(observation, parentId).ok)
        if (reservedRunOpen || !stopped.confirmed || (!mismatch && handle.childId !== childId)) {
          if (started) {
            try { onVerifiedStart?.({ childId, attemptId: currentAttemptId }) } catch {  }
            notifyRole({ childId, role, parentId })
            await observeCurrent('dispatched', { childId })
            await observeCurrent('unreconciled', { childId, reason: mismatch ? 'child-id-mismatch' : 'invalid-activation' })
            retainUnconfirmedChild(childId, observation, { forgetOnRelease: mismatch })
          } else {
            retainUnconfirmedChild(childId, observation, { pendingReason: RUNTIME_REASONS.STOP_UNCONFIRMED })
            emitProgress(parentId, taskId, role, 'unreconciled', 'INVALID_ACTIVATION', attemptsBegun)
          }
          return failedResult(started ? causeCode : 'TASK_UNRECONCILED', `${diagnostic}; the claim and task/scope lock are only released on its matching lifecycle pair or dispatcher teardown; no fallback was started`, {
            ...extra, reason: RUNTIME_REASONS.STOP_UNCONFIRMED, causeCode,
            ...(stopped.timedOut ? { timedOut: true } : {}),
          })
        }
        await observeCurrent('failed', { reason: mismatch ? 'child-id-mismatch' : 'invalid-activation' })
        if (forgetChild(childId) === false) finishCurrentTask('failed')
        releaseCurrentTask()
        return failedResult(causeCode, diagnostic, extra)
      }

      observation.bindReceipt(activation.messageId)
      notifyRole({ childId, role, parentId })

      const dispatched = await observeCurrent('dispatched', { childId, ...recoveryBinding(claim, activation.messageId) })
      if (!dispatched) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          await observeCurrent('unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
          retainUnconfirmedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            'the task ledger could not record the dispatched child and its disposal could not be confirmed; the child claim and task/scope lock are retained and no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
              reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
              causeCode: 'TASK_LEDGER_PERSISTENCE',
              ...(stopped.timedOut === true ? { timedOut: true } : {}),
            },
          )
        }
        return ledgerPersistenceFailure(
          'the task ledger could not record the dispatched child; the child was stopped conservatively and no fallback was started',
          {
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId,
            ...(attempts.length === 0 ? {} : { attempts }),
          },
        )
      }
      const running = await observeCurrent('running', { childId })
      if (!running) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          await observeCurrent('unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
          retainUnconfirmedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            'the task ledger could not record the running child and its disposal could not be confirmed; the child claim and task/scope lock are retained and no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
              reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
              causeCode: 'TASK_LEDGER_PERSISTENCE',
              ...(stopped.timedOut === true ? { timedOut: true } : {}),
            },
          )
        }
        return ledgerPersistenceFailure(
          'the task ledger could not record the running child; the child was stopped conservatively and no fallback was started',
          {
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId,
            ...(attempts.length === 0 ? {} : { attempts }),
          },
        )
      }
      let startConfirmed = false
      const confirmObservedStart = () => {
        if (startConfirmed) return
        try {
          if (observedChildStart(observation, parentId) === undefined) return
          startConfirmed = true
          emitPhase({
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId,
            stage,
            state: 'start-confirmed',
          }, execInfo)
          try {
            onVerifiedStart?.({
              childId,
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            })
          } catch {
          }
          if (background === true && requireConfirmedStart === true && typeof onStarted === 'function') {
            try {
              onStarted({
                childId,
                role,
                taskId,
                attemptId: currentAttemptId,
                selection,
              })
            } catch {
            }
          }
        } catch {
        }
      }

      if (background === true) {
        backgroundStarted = true
        hasNext = false
        if (requireConfirmedStart !== true && typeof onStarted === 'function') {
          try {
            onStarted({
              childId,
              role,
              taskId,
              attemptId: currentAttemptId,
              selection,
            })
          } catch {
          }
        }
      }
      confirmObservedStart()
      if (!startConfirmed) {
        try {
          observation.watch(confirmObservedStart)
        } catch {
        }
      }

      run.currentTurn = () => startConfirmed && observation.starts.length === 1 && observation.ends.length === 0
        && run.firstTurn?.message && !run.firstTurn.ended ? run.firstTurn : undefined
      const settled = await awaitActivation(activation, signal, { ...activationWaitOptions, interruptEnd: run.terminal.promise })
      // The result disarms interruption, but a pending cancel must block steers until the lock is released.
      run.currentTurn = undefined
      if (run.requested) {
        // Only the paired lifecycle end can close a targeted interrupt, never disposal or the result alone.
        const target = { role, childId, taskId, attemptId: currentAttemptId }
        if (!run.end) await observeCurrent('unreconciled', { childId, reason: 'cancel-unconfirmed' })
        const end = run.end
        let stopReason
        const outcome = async reason => {
          const merged = combinedStopReason(run.firstTurn.reason, reason) ?? reason
          stopReason = await observation.taskOutcome(merged)
          return stopReason
        }
        const recorded = await retainUnconfirmedChild(childId, observation, {
          verifiedOutcome: true, immediate: !!end, failureReason: VERIFIED_INTERRUPTED_FAILURE, outcome,
        })
        if (!end) return failedResult('CANCEL_CONFIRMATION_FAILED',
          'No matching end yet; the task and scope remain held. Do not retry.', target)
        if (!recorded) return ledgerPersistenceFailure('The verified end could not be recorded; the lock remains held.', target)
        if (stopReason === undefined) return markVerifiedTerminal(failedResult('COMPLETION_UNVERIFIED',
          'the activation completed multiple turns but the initial task outcome could not be verified', target))
        if (stopReason === 'completed') {
          const { kind, text = '' } = classifyDelivery(targetOutput(run, end.output ?? settled.result?.output))
          return markVerifiedTerminal({
            ...target, status: 'completed', stopReason, selection, text,
            ...(observation.scopeAudit === undefined ? {} : { scopeAudit: observation.scopeAudit }),
          }, { multipleTurns: run.multipleTurns, deliveryKind: kind })
        }
        if (stopReason === 'aborted') return markVerifiedTerminal({ ...target, status: 'aborted', stopReason })
        return markVerifiedTerminal(failedResult(stopReason === 'error' ? 'CHILD_ERROR' : 'CHILD_NOT_COMPLETED',
          `Child ended with ${stopReason}; no fallback was started.`, { ...target, stopReason }))
      }
      if (settled.aborted) {
        const observedStopReason = terminalStopReasonOf(settled.result)
        if (settled.unconfirmed === true && (observedStopReason === undefined
          || !verifyChildTerminalEvidence(observation, parentId, observedStopReason, { parentLabel: 'dispatch' }).ok)) {
          await observeCurrent('unreconciled', { childId, reason: 'cancel-unconfirmed' })
          retainUnconfirmedChild(childId, observation, {
            proof: settled.lateProof, cancelled: true, verifiedOutcome: true,
          })
          return failedResult(
            'CANCEL_CONFIRMATION_FAILED',
            'cancellation could not be confirmed; the task lock remains until the matching lifecycle end or teardown',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              reason: 'cancel-unconfirmed',
            },
          )
        }
        if (observedStopReason === undefined || observedStopReason === 'aborted') {
          const cancelledEvidence = verifyChildTerminalEvidence(observation, parentId, 'aborted', { parentLabel: 'dispatch' })
          const recordedCancelled = await observeCurrent('cancelled', {
            childId,
            reason: cancelledEvidence.ok ? RUNTIME_REASONS.VERIFIED_CANCELLATION : 'aborted',
          })
          const aborted = {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId,
            ...abortInfo(signal),
          }
          if (recordedCancelled && cancelledEvidence.ok) {
            terminalVerified = true
            return markVerifiedTerminal(aborted)
          }
          return aborted
        }
      }

      if (settled.resultRejected) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          await observeCurrent('unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
          retainUnconfirmedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            `activation result rejected and the child disposal could not be confirmed; the child claim and task/scope lock are retained and no fallback was started`,
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
              reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
              causeCode: 'ACTIVATION_RESULT_REJECTED',
              ...(stopped.timedOut === true ? { timedOut: true } : {}),
            },
          )
        }
        if (signal.aborted) {
          const cancelledEvidence = verifyChildTerminalEvidence(observation, parentId, 'aborted', { parentLabel: 'dispatch' })
          const recordedCancelled = await observeCurrent('cancelled', {
            childId,
            reason: cancelledEvidence.ok ? RUNTIME_REASONS.VERIFIED_CANCELLATION : 'aborted',
          })
          const aborted = {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId,
            ...abortInfo(signal),
            ...(attempts.length === 0 ? {} : { attempts }),
          }
          if (recordedCancelled && cancelledEvidence.ok) {
            terminalVerified = true
            return markVerifiedTerminal(aborted)
          }
          return aborted
        }
        const failure = {
          code: 'ACTIVATION_RESULT_REJECTED',
          message: 'The host rejected the activation result; no fallback was started.',
        }
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          childId,
          ...failure,
        })
        lastFailure = failure
        const recorded = await observeCurrent('failed', {
          childId,
          reason: 'activation-rejected',
        })
        if (!recorded) {
          return ledgerPersistenceFailure(
            'the task ledger could not record the failed activation result; no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (verifyChildTerminalEvidence(observation, parentId, undefined, { parentLabel: 'dispatch' }).ok) {
          terminalVerified = true
        }
        break
      }

      const result = settled.result
      const reported = terminalStopReasonOf(result)
      // Teardown can publish error before delivering an otherwise completed result.
      const teardownFailed = reported === 'completed' && verifyChildTerminalEvidence(observation, parentId, 'error').ok
      let stopReason = teardownFailed ? 'error' : reported
      if (teardownFailed) hasNext = false
      const evidence = stopReason === undefined ? undefined
        : verifyChildTerminalEvidence(observation, parentId, stopReason, { parentLabel: 'dispatch' })
      if (evidence?.ok !== true) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (!stopped.confirmed) {
          await observeCurrent('unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
          retainUnconfirmedChild(childId, observation)
          return failedResult('TASK_UNRECONCILED', 'terminal lifecycle evidence and disposal could not confirm this child stopped; the claim and task/scope lock are retained and no fallback was started', {
            role, childId, taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
            causeCode: stopReason === 'completed' ? 'COMPLETION_UNVERIFIED' : 'CHILD_NOT_COMPLETED',
            ...(stopped.timedOut ? { timedOut: true } : {}),
            ...(attempts.length === 0 ? {} : { attempts }),
          })
        }
      }
      if (stopReason === 'completed' || (run.multipleTurns && evidence?.ok && !teardownFailed)) {
        if (evidence.ok) stopReason = await observation.taskOutcome(stopReason)
        if (!evidence.ok || stopReason === undefined) {
          const recorded = await observeCurrent('failed', { childId, reason: 'completion-unverified' })
          const unverified = failedResult(
            'COMPLETION_UNVERIFIED',
            evidence.ok ? 'the activation completed multiple turns but the initial task outcome could not be verified'
              : `activation reported completed, but the real subagent/start+end evidence could not be confirmed: ${evidence.reason}`,
            {
              role,
              childId,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
          return evidence.ok && recorded ? markVerifiedTerminal(unverified) : unverified
        }
      }
      const verifiedReason = run.multipleTurns ? VERIFIED_MULTITURN_FAILURE : VERIFIED_CHILD_FAILURE
      if (stopReason === 'completed') {
        const { kind, text = '' } = classifyDelivery(targetOutput(run, result.output))
        const empty = !settled.aborted && kind === 'empty'
        const recorded = empty
          ? await observeCurrent('failed', { childId, reason: verifiedReason })
          : await observeCurrent('succeeded', { childId })
        if (!recorded) {
          return ledgerPersistenceFailure(
            'the task ledger could not record the verified completion; completed was not reported and no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (!empty && !settled.aborted) retainColdDependencyProject(run)
        let scopeAudit
        try {
          scopeAudit = observation.scopeAudit
        } catch {
          scopeAudit = undefined
        }
        terminalVerified = true
        const completion = {
          role,
          childId,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          text,
          stopReason,
          selection,
          ...(scopeAudit === undefined ? {} : { scopeAudit }),
        }
        if (empty) return markVerifiedTerminal(failedResult('EMPTY_COMPLETION', EMPTY_COMPLETION_MESSAGE, completion))
        return markVerifiedTerminal({ status: 'completed', ...completion },
          { claim, normalCompletion: !settled.aborted, multipleTurns: run.multipleTurns, deliveryKind: kind })
      }
      if (stopReason === 'aborted') {
        const recorded = await observeCurrent('cancelled', {
          childId,
          reason: evidence.ok ? RUNTIME_REASONS.VERIFIED_CANCELLATION : 'aborted',
        })
        const aborted = {
          status: 'aborted',
          role,
          childId,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
        }
        if (recorded && evidence.ok) {
          terminalVerified = true
          return markVerifiedTerminal(aborted)
        }
        return aborted
      }
      if (stopReason === 'error') {
        if (signal.aborted || run.multipleTurns) hasNext = false
        const uncertainDelivery = evidence?.ok === true && observation.ambiguousDelivery
        const facts = evidence?.ok === true ? await observation.failureFacts() : undefined
        const failureClass = facts && classifyFailure(facts)
        const failureFact = { childId, reason: uncertainDelivery ? 'ambiguous-delivery'
          : evidence?.ok === true ? verifiedReason : 'child-error',
        ...(failureClass === undefined ? {} : { failureClass }) }
        const ambiguity = uncertainDelivery ? { causeCode: AMBIGUOUS_DELIVERY, nextAction: AMBIGUOUS_DELIVERY_ACTION } : undefined
        const failure = {
          code: teardownFailed ? 'COMPLETION_UNVERIFIED' : 'CHILD_ERROR',
          message: uncertainDelivery ? 'The child stopped after the provider reported uncertain request delivery.'
            : 'child ended with stopReason error',
          childId,
          stopReason: 'error',
          ...(uncertainDelivery ? { causeCode: AMBIGUOUS_DELIVERY } : {}),
        }
        if (uncertainDelivery || failureClass === 'denied' || failureClass === 'delivery-unknown') hasNext = false
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          ...failure,
        })
        lastFailure = failure
        if (hasNext && READ_ONLY_ROLES.has(role) && evidence?.ok !== true) {
          await observeCurrent('failed', { childId, reason: 'child-error' })
          return failedResult(
            'TERMINAL_UNVERIFIED',
            'the child reported stopReason error but matching real terminal lifecycle evidence was not verified; no automatic fallback was started',
            {
              role,
              childId,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              stopReason: 'error',
              reason: 'terminal-unverified',
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (hasNext && !READ_ONLY_ROLES.has(role)) {
          const safety = writeRetrySafety(observation, parentId, 'error')
          if (!safety.ok) {
            if (!await observeCurrent('failed', failureFact)) {
              return ledgerPersistenceFailure('the task ledger could not record the failed child; no fallback was started', { role, childId, taskId, attemptId: currentAttemptId })
            }
            return failedResult(safety.code, safety.reason, {
              role,
              childId,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              stopReason: 'error',
              ...(attempts.length === 0 ? {} : { attempts }),
            })
          }
        }
        const recorded = await observeCurrent('failed', failureFact)
        if (!recorded) {
          return ledgerPersistenceFailure(
            'the task ledger could not record the failed child; no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
              ...ambiguity,
            },
          )
        }
        if (signal.aborted || failureClass !== 'transient-provider' || currentAttemptId === undefined
          || (facts.code === 'RATE_LIMIT' && facts.status === undefined)) hasNext = false
        if (evidence?.ok === true) terminalVerified = true
        if (ledger?.mode === 'persistent') terminalFailureClass = failureClass
        if (run.recovery && run.recoveryTools && !run.multipleTurns && !teardownFailed && !settled.aborted && !uncertainDelivery
          && (failureClass === 'provider-transport' || failureClass === 'transient-provider')
          && !observation.unverifiedRead && !observation.scopeAudit && verifiedRecoveryTools(run.firstTurn, run.recoveryTools, auditOptions?.scopeKeys)) {
          const delay = recoveryDelayMs(facts)
          if (delay === undefined) {
            failure.message += '; the provider wait exceeds the automatic retry budget. No same-child recovery was sent.'
          } else {
            recovery = run.recovery
            recovery.delay = delay
            run.recovery = undefined
          }
        }
        if (ambiguity !== undefined) {
          return markVerifiedTerminal(failedResult(failure.code, failure.message, {
            ...ambiguity, role, childId, taskId, stopReason, selection, attempts,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          }), { failureClass: terminalFailureClass })
        }
        if (!hasNext) break
        const retried = await prepareRetryAttempt(true)
        if (retried.error !== undefined) return retried.error
        continue
      }
      const verified = evidence?.ok === true && (stopReason === 'max-tokens' || stopReason === 'refusal')
      const recorded = await observeCurrent('failed', { childId, reason: verified ? VERIFIED_NOT_COMPLETED : 'not-completed' })
      const notCompleted = failedResult(
        'CHILD_NOT_COMPLETED',
        `child ended with stopReason ${JSON.stringify(stopReason ?? 'missing')}; no further route was tried`,
        {
          role,
          childId,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          ...(stopReason === undefined ? {} : { stopReason }),
          ...(attempts.length === 0 ? {} : { attempts }),
        },
      )
      if (recorded && verified) {
        terminalVerified = true
        return markVerifiedTerminal(notCompleted)
      }
      return notCompleted
      } finally {
        run.bound = true
        if (!run.requested || !retainObservation) activeRuns.delete(run.lockId)
        if (!retainObservation) observation.dispose()
      }
    }

    const finalResult = failedResult(
      lastFailure?.code ?? 'ROLE_ROUTE_UNAVAILABLE',
      lastFailure?.message ?? 'no model route could be prepared',
      {
        role,
        taskId,
        ...(lastFailure?.childId === undefined ? {} : { childId: lastFailure.childId }),
        ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
        ...(lastFailure?.stopReason === undefined ? {} : { stopReason: lastFailure.stopReason }),
        attempts,
      },
    )
    return terminalVerified ? markVerifiedTerminal(finalResult, { failureClass: terminalFailureClass, recovery }) : finalResult
  }

  function resolveDispatchCwd(parent, scope, role, taskId) {
    const unavailable = reason => ({
      error: failedResult(
        'INVALID_PARENT',
        `parent session working directory is unavailable for this delegation (${reason}); no task was reserved, no judge was invoked, and no child was started`,
        {
          role,
          taskId,
          field: 'cwd',
          nextAction: 'Re-open or repair the parent session so it has a readable absolute working directory, then retry; do not retry with a guessed cwd.',
        },
      ),
    })
    let service
    try {
      service = serviceOf(parent?.ctx, 'workingDirectory')
    } catch {
      service = undefined
    }
    if (service === undefined || service === null) {
      try {
        service = serviceOf(ctx, 'workingDirectory')
      } catch {
        service = undefined
      }
    }
    if (service !== undefined && service !== null) {
      if ((typeof service !== 'object' && typeof service !== 'function') || typeof service.get !== 'function') {
        return unavailable('the present host workingDirectory service has no readable get()')
      }
      let live
      try {
        live = service.get(parent.session)
      } catch {
        return unavailable('the host workingDirectory service could not read the current session directory')
      }
      const parsed = makeCwd(live)
      if (parsed === undefined) {
        return unavailable('the host workingDirectory service returned a missing or non-absolute directory')
      }
      return { cwd: parsed.path }
    }
    let raw
    try {
      const session = parent?.session
      if (session === null || typeof session !== 'object') return unavailable('the parent session is unreadable')
      const header = session.header
      if (header === undefined) raw = undefined
      else if (header === null || typeof header !== 'object') return unavailable('the session header is malformed')
      else raw = header.cwd
    } catch {
      return unavailable('the session header could not be read')
    }
    if (raw === undefined) {
      if (Array.isArray(scope) && scope.length > 0) {
        return unavailable('the session header has no cwd for the declared scope')
      }
      const fallback = makeCwd(process.cwd())
      if (fallback === undefined) return unavailable('no absolute process working directory is available')
      return { cwd: fallback.path }
    }
    const parsed = makeCwd(raw)
    if (parsed === undefined) return unavailable('the session header cwd is missing or non-absolute')
    return { cwd: parsed.path }
  }

  async function runSpawnStage(parent, input) {
    const {
      role, taskText, description, scope, signal, stage, execInfo,
      background, backgroundWaitMs, trackBackground, requireConfirmedStart,
      tracking, titlePrompt,
      dependencies, admissionError, source,
      newChild,
    } = input
    const backgroundRequested = background === true && stage === 'spawn'
      && Number.isSafeInteger(backgroundWaitMs) && backgroundWaitMs >= 0
    const requireStartProof = backgroundRequested && requireConfirmedStart === true
    const parentId = parent.session.id
    const requestId = requestIdOf(parentId, execInfo, stage)
    const taskId = logicalTaskIdOf(parentId, requestId, stage, role)
    const trustedRequestId = stage === 'spawn' && isNonEmptyString(execInfo?.callId)
      ? requestId
      : undefined
    const identityTaskIds = trustedRequestId === undefined
      ? []
      : legacyRolePeerTaskIds(parentId, requestId, stage, role)
    emitPhase({ taskId, stage, state: 'preflight' }, execInfo)

    const settings = {}
    function refreshSettings(verify = false) {
      let config, routes
      try {
        config = effectiveConfigFor(store, parentId)
      } catch (error) {
        emitProgress(parentId, taskId, role, 'failed', 'CONFIG_UNAVAILABLE')
        return failedResult('CONFIG_UNAVAILABLE', `configuration could not be read: ${errorMessage(error)}`, { role })
      }
      try {
        routes = roleRoutes(config, role, parent.model.current())
      } catch (error) {
        emitProgress(parentId, taskId, role, 'failed', routeFailureReason(error))
        return failedResult(errorCode(error) ?? 'ROLE_ROUTE_UNAVAILABLE', errorMessage(error), { role })
      }
      if (!Array.isArray(routes) || routes.length === 0) {
        emitProgress(parentId, taskId, role, 'failed', 'ROLE_ROUTE_UNAVAILABLE')
        return failedResult('ROLE_ROUTE_UNAVAILABLE', `no model route is configured for role ${JSON.stringify(role)}`, { role })
      }
      routes = routes.slice(0, MAX_ATTEMPTS)
      const customPrompt = roleCustomPrompt(config, role)
      // Session overrides can change without a global revision. Never reuse preflight for a different route or task.
      if (verify && (customPrompt !== settings.customPrompt || !isDeepStrictEqual(routes, settings.routes)
        || (routes.some(route => route.effort === 'dynamic') && !isDeepStrictEqual(config.auto, settings.config.auto)))) {
        return failedResult('CHILD_ROUTE_CHANGED', 'the role route or guidance changed during preflight; no new child was started', { role, taskId })
      }
      if (customPrompt !== settings.customPrompt) {
        try {
          let text = rolePrompt(role, taskText, customPrompt, scope)
          if (stage === 'spawn' || newChild === true) text = withChildPermissionTableGuidance(text)
          settings.promptText = source ? text + source.note : text
        } catch (error) {
          emitProgress(parentId, taskId, role, 'failed', 'INVALID_ARGUMENT')
          return failedResult(errorCode(error) ?? 'INVALID_ARGUMENT', errorMessage(error), { role })
        }
      }
      Object.assign(settings, { config, routes, customPrompt, revision: revisionOf(store, config) })
    }

    const invalid = refreshSettings()
    if (invalid) return invalid
    const label = labelFor(role, description, titlePrompt ?? taskText)
    const services = servicesFor(false)
    if (services.error) {
      emitProgress(parentId, taskId, role, 'failed', 'SERVICES_UNAVAILABLE')
      return { ...services.error, role }
    }

    if (signal.aborted) {
      emitProgress(parentId, taskId, role, 'cancelled', 'aborted')
      return { status: 'aborted', role, taskId, ...abortInfo(signal) }
    }

    let permit
    let hints = ''
    if (stage === 'spawn') {
      const admission = await acquireSpawnCapacity({
        subagents: services.subagents,
        parent, parentId, role, taskId, revision: settings.revision, signal, tracking, scope,
        dependencyError: admissionError,
      })
      if (admission.error !== undefined) return admission.error
      permit = admission.permit
      if (scope.length && (admission.before || source?.field === 'handoff')) {
        const baselines = []
        if (admission.before) baselines.push(['Since queuing', admission.before])
        if (source?.field === 'handoff') baselines.push(['Since handoff', source.before])
        hints = await rereadHints(parent, scope, signal, baselines)
      }
      if (signal.aborted) {
        releaseCapacityPermit(permit)
        return { status: 'aborted', role, taskId, ...abortInfo(signal) }
      }
    }
    const blocked = admissionError?.() ?? (stage === 'spawn' && refreshSettings())
    if (blocked) {
      releaseCapacityPermit(permit)
      return blocked
    }
    const { revision } = settings
    let permitInRetention = false
    const cwdResolution = resolveDispatchCwd(parent, scope, role, taskId)
    if (cwdResolution.error !== undefined) {
      releaseCapacityPermit(permit)
      emitProgress(parentId, taskId, role, 'failed', 'INVALID_PARENT')
      return cwdResolution.error
    }
    const cwd = cwdResolution.cwd

    const ownedTaskIds = new Set()
    let currentTask
    let taskFinished = false

    function acquireTask() {
      const reserved = reserveRaw(parentId, role, taskText, scope, cwd, taskId, stage, trustedRequestId)
      if (reserved.error !== undefined) return { error: reserved.error }
      const task = reserved.task
      const taskLogicalId = logicalTaskOf(task, taskId)
      if (reserved.created === false || activeTaskIds.has(task.id)) {
        return { duplicate: task, logicalTaskId: taskLogicalId }
      }
      activeTaskIds.add(task.id)
      activeTaskLogicals.set(task.id, taskLogicalId)
      ownedTaskIds.add(task.id)
      currentTask = task
      taskFinished = false
      return { task }
    }
    function releaseCurrentTask() {
      if (currentTask === undefined) return
      const id = currentTask.id
      ownedTaskIds.delete(id)
      unregisterActiveTask(id)
      currentTask = undefined
      taskFinished = false
    }
    function finishCurrentTask(status) {
      if (currentTask === undefined || taskFinished) return
      taskFinished = true
      finishTask(currentTask, status)
    }
    function retainCurrentTask() {
      if (currentTask === undefined) return undefined
      const task = currentTask
      const id = task.id
      const logicalTaskId = activeTaskLogicals.get(id) ?? taskId
      ownedTaskIds.delete(id)
      currentTask = undefined
      taskFinished = true
      let released = false
      permitInRetention = true
      return {
        id,
        taskId: logicalTaskId,
        release(status, forgetId) {
          if (released) return false
          released = true
          if (forgetId === undefined || forgetChild(forgetId) !== true) finishTask(task, status)
          unregisterActiveTask(id)
          releaseCapacityPermit(permit)
          return true
        },
      }
    }

    const first = acquireTask()
    if (first.duplicate !== undefined) {
      releaseCapacityPermit(permit)
      const duplicateTaskId = logicalTaskOf(first.duplicate, first.logicalTaskId ?? taskId)
      emitGate(duplicateTaskId, revision, 'attempt-active')
      return duplicateTaskResult(role, first.duplicate, undefined, duplicateTaskId)
    }
    if (first.error !== undefined) {
      releaseCapacityPermit(permit)
      emitProgress(
        parentId,
        taskId,
        role,
        'failed',
        first.error.code === 'REGISTRY_INVALID' || first.error.code === 'SCOPE_CONFLICT'
          ? first.error.code
          : 'REGISTRY_RESERVE_FAILED',
      )
      return first.error
    }
    if (stage !== 'spawn') {
      const capacity = capacityStatus(services.subagents, parent)
      if (!capacity.ok) {
        emitGate(taskId, revision, capacity.reason)
        emitProgress(parentId, taskId, role, 'failed', capacity.code)
        finishCurrentTask('failed')
        releaseCurrentTask()
        return capacityFailure(capacity, { role, taskId })
      }
    }

    let startedInfo
    let resolveStarted
    const started = backgroundRequested
      ? new Promise(resolve => { resolveStarted = resolve })
      : undefined
    const onStarted = backgroundRequested
      ? info => {
        if (startedInfo !== undefined) return
        startedInfo = info
        resolveStarted(info)
      }
      : undefined

    let acceptedSnapshot
    let backgroundNoticeClaimed = false
    const notifyLateTerminal = info => {
      const childId = info?.childId
      if (disposed || !isNonEmptyString(childId) || info?.parentId !== parentId) return
      if (info.status !== 'completed' && info.status !== 'failed' && info.status !== 'aborted') return
      if (info.status !== 'aborted') rememberScope(parent, info, scope, signal)
      if (tracking && replayRecords.get(tracking.key) === tracking && tracking.childId === childId
        && tracking.taskId === info.taskId && tracking.attemptId === info.attemptId) {
        if (!tracking.finished) finishReplayRecord(tracking, info)
        else if (tracking.state === 'unreconciled') {
          tracking.state = info.status
          tracking.priorCode = undefined
        }
      }
      if (acceptedSnapshot === undefined || backgroundNoticeClaimed) return
      if (childId !== acceptedSnapshot.childId || info?.taskId !== acceptedSnapshot.taskId
        || info?.attemptId !== acceptedSnapshot.attemptId) return
      backgroundNoticeClaimed = true
      try {
        deliverBackgroundNotice(ctx, parent, parentId, backgroundSettlementMessage(acceptedSnapshot, {
          status: info.status,
          stopReason: info.stopReason,
          role: info.role,
          childId,
          taskId: info.taskId,
          ...(isNonEmptyString(info.attemptId) ? { attemptId: info.attemptId } : {}),
          ...(isNonEmptyString(info.reason) ? { code: info.reason } : {}),
          ...(info.selection === undefined ? {} : { selection: info.selection }),
        }, { late: true, review: runningTaskReview(parent, childId) }))
      } catch {
      }
    }

    const job = (async () => {
      let result
      try {
        try {
          result = await attemptSpawn({
            parent,
            parentId,
            role,
            taskText,
            promptText: settings.promptText + hints,
            label,
            settings,
            recheckConfig: () => refreshSettings(true),
            subagents: services.subagents,
            llm: services.llm,
            signal,
            taskId,
            requestId,
            stage,
            cwd,
            fallbackScope: scope,
            background: backgroundRequested,
            ...(backgroundRequested ? { onStarted } : {}),
            ...(requireStartProof ? { requireConfirmedStart: true } : {}),
            execInfo,
            ...(tracking === undefined ? {} : {
              onVerifiedStart: info => noteReplayStart(tracking, info),
            }),
            bindCapacityChild: childId => bindCapacityPermitChild(permit, childId),
            includeDurableState: tracking !== undefined && trustedRequestId !== undefined,
            ...(identityTaskIds.length === 0 ? {} : { identityTaskIds }),
            dependencies, admissionError,
            ...(backgroundRequested || tracking ? { onLateTerminal: notifyLateTerminal } : {}),
            getCurrentTask: () => currentTask,
            releaseCurrentTask,
            finishCurrentTask,
            retainCurrentTask,
            reserveNextTask: () => acquireTask(),
          })
        } catch (error) {
          result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, taskId })
        }
        finishCurrentTask(result.status === 'completed' ? 'completed' : result.status === 'aborted' ? 'aborted' : 'failed')
      } finally {
        for (const id of ownedTaskIds) {
          activeTaskIds.delete(id)
          activeTaskLogicals.delete(id)
        }
        ownedTaskIds.clear()
        if (!permitInRetention) releaseCapacityPermit(permit)
      }
      const { recovery: plan } = verifiedTerminalResults.get(result) ?? {}
      if (!plan) {
        if (verifiedTerminalResults.has(result) && result.status !== 'aborted') rememberScope(parent, result, scope, signal)
        return result
      }
      const { childId, attemptId } = result
      Object.assign(plan, { revision: settings.revision, tracking, dependencies })
      const onAbort = () => plan.cancel('aborted')
      let timer, resumed
      try {
        if (plan.cancelled === 'takeover') return attemptChanged({ role, childId, taskId, attemptId })
        if (signal.aborted || !permit?.released || pendingRecoveries.has(childId)
          || !childClaimIsCurrent(plan) || !recoveryOwnerIsCurrent(plan)) return result
        pendingRecoveries.set(childId, plan)
        signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(plan.wait.resolve, plan.delay)
        timer.unref?.()
        const before = rememberScope(parent, result, scope, signal)
        const initialOwner = await verifyResumeIdentity(parentId, childId, plan.known, signal, plan)
        if (initialOwner.error && !plan.cancelled) return result
        await plan.wait.promise
        if (!plan.cancelled && scope.length) plan.reread = await rereadHints(parent, scope, signal, [['Since failure', before]])
        if (signal.aborted) return { status: 'aborted', role, childId, taskId, attemptId, ...abortInfo(signal) }
        if (plan.cancelled === 'scope' || plan.cancelled === 'cancel') {
          result.message += plan.cancelled === 'scope' ? '; recovery skipped because another task acquired the write scope.' : '; pending recovery cancelled.'
          return result
        }
        // A takeover owns its own settlement. Never publish this old failure as the new task outcome.
        if (!isRecoveryPending(parent, childId, attemptId)) return attemptChanged({ role, childId, taskId, attemptId })
        if (dependencies !== undefined && !dependenciesReady(dependencies, parentId)) {
          result.message += '; recovery skipped because the original prerequisite is no longer current.'
          return result
        }
        resumed = await continueChild(parent, {
          role, childId, scope, signal, intent: 'continue', expectedAttemptId: attemptId,
          execInfo: { resumeFromAttemptId: attemptId }, recovery: plan,
          prompt: 'A temporary provider failure interrupted this task. Check the existing conversation and tool results. Continue only unfinished work within the original scope; do not repeat completed writes or other side effects.',
        })
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (pendingRecoveries.get(childId) === plan) pendingRecoveries.delete(childId)
        plan.dispose()
        releaseCapacityPermit(plan.permit)
      }
      if (plan.cancelled === 'takeover' || plan.cancelled === 'manual') return attemptChanged({ role, childId, taskId, attemptId })
      if (resumed.reason === 'attempt-changed') return { ...resumed, taskId, attemptId }
      if (resumed.code === 'TASK_UNRECONCILED' || resumed.status === 'aborted') return resumed
      if (resumed.code === 'NO_CAPACITY' || resumed.code === 'CAPACITY_UNAVAILABLE') result.message += '; recovery skipped because no free capacity could be verified.'
      if (resumed.status !== 'accepted') return result
      // sendMessage owns the settlement notice; never publish the first failure as the task outcome.
      return { ...resumed, background: true, message: 'Same-child recovery accepted after a temporary provider failure. This is not a completion.' }
    })()
    const jobOutcome = job.then(
      result => {
        finishReplayRecord(tracking, result, permitInRetention)
        return { kind: 'result', result }
      },
      error => {
        const result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, taskId })
        finishReplayRecord(tracking, result)
        return { kind: 'result', result }
      },
    )
    void job.catch(() => {})

    if (!backgroundRequested) return (await jobOutcome).result

    const initial = await Promise.race([
      jobOutcome,
      started.then(info => ({ kind: 'started', info })),
    ])
    if (initial.kind === 'result') return initial.result
    if (signal.aborted) return (await jobOutcome).result

    const accepted = () => ({
      status: 'accepted',
      background: true,
      role,
      childId: initial.info.childId,
      taskId,
      ...(initial.info.attemptId === undefined ? {} : { attemptId: initial.info.attemptId }),
      ...(initial.info.selection === undefined ? {} : { selection: initial.info.selection }),
      message: BACKGROUND_ACCEPTED_MESSAGE,
    })

    const backgroundDeadline = Date.now() + backgroundWaitMs
    let remaining = backgroundDeadline - Date.now()
    while (remaining > 0) {
      let timer
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.min(remaining, MAX_TIMER_DELAY))
        if (typeof timer.unref === 'function') timer.unref()
      })
      let second
      try {
        second = await Promise.race([jobOutcome, timeout])
      } finally {
        clearTimeout(timer)
      }
      if (second.kind === 'result') return second.result
      if (signal.aborted) return (await jobOutcome).result
      remaining = backgroundDeadline - Date.now()
    }
    const acceptedResult = accepted()
    if (isRecoveryPending(parent, acceptedResult.childId, acceptedResult.attemptId)) {
      acceptedResult.recoveryPending = true
      acceptedResult.message = RECOVERY_PENDING_MESSAGE
    }
    acceptedSnapshot = acceptedResult
    const tracked = job
      .then(result => {
        if (backgroundNoticeClaimed) return undefined
        if (!verifiedTerminalResults.has(result) || result === null || typeof result !== 'object') return undefined
        backgroundNoticeClaimed = true
        const { claim, normalCompletion, deliveryKind, multipleTurns, failureClass } = verifiedTerminalResults.get(result) ?? {}
        const retrievable = normalCompletion && deliveryKind === 'present'
          && claim?.childId === initial.info.childId && claim.parentId === parentId
          && result.taskId === taskId && result.childId === claim.childId && result.attemptId === initial.info.attemptId
          && saveBackgroundResult(parent, taskId, claim, result.attemptId, result.text)
        deliverBackgroundNotice(ctx, parent, parentId, backgroundSettlementMessage(acceptedResult, result, {
          multipleTurns, deliveryKind: normalCompletion ? deliveryKind : undefined,
          retrievable, failureClass, review: runningTaskReview(parent, acceptedResult.childId),
        }))
      }, () => undefined)
      .catch(() => undefined)
    if (typeof trackBackground === 'function') {
      try {
        trackBackground(tracked)
      } catch {
      }
    }
    return acceptedResult
  }

  async function runPipeline(parent, stages, args, scope, signal, execInfo) {
    const results = []
    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index]
      if (signal.aborted) {
        return { status: 'aborted', ...abortInfo(signal), stages: results }
      }
      const previous = results.at(-1)
      if (previous) {
        const { deliveryKind, multipleTurns } = verifiedTerminalResults.get(previous) ?? {}
        if (deliveryKind === 'empty') return failedResult('EMPTY_COMPLETION', EMPTY_COMPLETION_MESSAGE, { stages: results })
        if (deliveryKind !== 'present') {
          return failedResult('RESULT_UNVERIFIED', multipleTurns
            ? 'The completed stage ran multiple turns; no attributable text was available for the next stage.'
            : 'The completed stage provided no attributable text for the next stage.', { stages: results })
        }
      }
      const stageResult = await runSpawnStage(parent, {
        role: stage.role,
        taskText: stageTaskText(previous?.text ?? '', stage.prompt),
        titlePrompt: stage.prompt,
        description: args.description,
        scope,
        signal,
        stage: String(index),
        execInfo,
        newChild: true,
      })
      results.push(stageResult)
      if (stageResult.status !== 'completed') {
        return { ...stageResult, stages: results }
      }
    }
    const last = results[results.length - 1]
    return {
      status: 'completed',
      role: last.role,
      childId: last.childId,
      ...(last.taskId === undefined ? {} : { taskId: last.taskId }),
      ...(last.attemptId === undefined ? {} : { attemptId: last.attemptId }),
      text: last.text,
      stopReason: 'completed',
      ...(last.selection === undefined ? {} : { selection: last.selection }),
      stages: results,
    }
  }

  async function attemptContinue(input) {
    const {
      parent, parentId, role, prompt, childId, knownSelection, scope, routes,
      subagents, llm, config, customPrompt, signal, taskId, requestId, revision, execInfo, verifiedChild,
      checkLive, guarded, recovery, interrupted, resumeFields,
    } = input
    if (signal.aborted) {
      return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
    }

    if (guarded !== undefined) {
      if (!guarded.current()) return attemptChanged({ role, childId, taskId })
      const capacity = continuationCapacity(subagents, parent, parentId, recovery)
      if (!capacity.ok) {
        emitGate(taskId, revision, capacity.reason)
        return capacityFailure(capacity, { role, childId, taskId })
      }
    }
    let selection
    let temperature
    let lastFailure
    const compatibleRoutes = knownSelection === undefined ? routes : routes.filter(route =>
      route.provider === knownSelection.provider && route.model === knownSelection.model)
    if (compatibleRoutes.length === 0 || (recovery && !knownSelection)) {
      return failedResult(
        'CHILD_ROUTE_CHANGED',
        'the current role has no route for this child’s provider and model; start a new full task instead of continuing this child',
        { role, childId, taskId },
      )
    }
    // Only legacy ledgers lack the temperature field; null means explicitly unconfigured.
    const originalTemperature = interrupted && verifiedChild.temperature === undefined
      && compatibleRoutes.every(route => route.temperature === compatibleRoutes[0].temperature)
      ? compatibleRoutes[0].temperature : verifiedChild.temperature ?? undefined
    // Validate the original child route without judging the recovery prompt or inheriting a new effort.
    const candidates = recovery || interrupted
      ? [{ ...knownSelection, effort: knownSelection.reasoningEffort, temperature: originalTemperature }]
      : compatibleRoutes
    for (const route of candidates) {
      if (signal.aborted) {
        return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
      }
      const recordAdvice = autoUsage !== undefined && route.effort === 'dynamic'
      try {
        const resolved = await resolveEffort({
          llm,
          route,
          parent,
          signal,
          task: prompt,
          config,
          taskId,
          revision,
          ledger,
          recordEvent,
          onJudge,
          sessionId: parent.session.id,
          ...(recordAdvice ? { includeDecisionCode: true } : {}),
        })
        const candidate = readSelection(resolved?.selection)
        if (candidate === undefined) {
          lastFailure = { code: 'INVALID_SELECTION', message: 'resolveEffort returned no usable selection' }
          continue
        }
        selection = candidate
        temperature = route.temperature
        if (recordAdvice && !signal.aborted) noteAuto(parentId, resolved)
        break
      } catch (error) {
        if (signal.aborted) {
          return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
        }
        lastFailure = { code: errorCode(error) ?? 'EFFORT_PREFLIGHT_FAILED', message: errorMessage(error) }
      }
    }
    if (selection === undefined) {
      return failedResult(
        'CHILD_ROUTE_CHANGED',
        `the current role route cannot be resolved (${lastFailure?.code ?? 'UNKNOWN'}: ${lastFailure?.message ?? 'no usable route'}); start a new full task instead of continuing this child`,
        { role, childId, taskId },
      )
    }
    const routeChanged = knownSelection !== undefined
      && (knownSelection.provider !== selection.provider || knownSelection.model !== selection.model)
    if (routeChanged) {
      return failedResult(
        'CHILD_ROUTE_CHANGED',
        'the role route provider or model changed since this child was created; changing the provider, model, or permissions cannot be applied to an existing child; start a new full task instead of continuing this child',
        { role, childId, taskId },
      )
    }
    const effortChanged = knownSelection !== undefined
      && knownSelection.reasoningEffort !== selection.reasoningEffort
    if (effortChanged
      && (subagents === null || typeof subagents !== 'object'
        || typeof subagents.selectModel !== 'function')) {
      return failedResult(
        'CHILD_EFFORT_CHANGE_UNAVAILABLE',
        'the role effort changed since this child was created, but ctx.subagents.selectModel() is unavailable so its effort cannot be changed safely; start a new full task instead',
        { role, childId, taskId },
      )
    }
    if (signal.aborted) {
      return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
    }
    if (guarded !== undefined && !guarded.current()) return attemptChanged({ role, childId, taskId })
    const liveCapacity = continuationCapacity(subagents, parent, parentId, recovery)
    if (!liveCapacity.ok) {
      emitGate(taskId, revision, liveCapacity.reason)
      return capacityFailure(liveCapacity, { role, childId, taskId })
    }

    let continuation
    if (guarded !== undefined && !guarded.current()) return attemptChanged({ role, childId, taskId })
    let previousProject
    if (offProjectChanges) {
      try {
        const previous = coldDependencyProjects.get(registry.identityOf(childId))
        if (previous?.claim === verifiedChild && childClaimIsCurrent({ parentId, childId, role, taskId, known: verifiedChild })) {
          previousProject = previous
        }
      } catch {}
    }
    try {
      const reservation = {
        parentId,
        role,
        prompt,
        scope,
        selection,
        ...(temperature === undefined ? {} : { temperature }),
      }
      continuation = interrupted ? reclaimInterrupted(interrupted, reservation, config) : registry.resume(childId, reservation)
      if (interrupted) initCancellationHistory(parent, childId, taskId, execInfo.stepSeq)
    } catch (error) {
      if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
      if (errorCode(error) === 'SCOPE_CONFLICT') {
        return failedResult(
          'SCOPE_CONFLICT',
          'the requested continuation scope overlaps another active delegation; no continuation was registered and no increment was sent',
          {
            role,
            childId,
            taskId,
            field: 'scope',
            nextAction: 'Wait for the overlapping active delegation to finish, then retry; or continue with a scope that does not overlap any active reservation. Do not resend this increment while the overlap remains.',
          },
        )
      }
      return failedResult(errorCode(error) ?? 'CHILD_CONTINUATION_REFUSED', errorMessage(error), { role, childId })
    }
    if (!isContinuationTask(continuation)) {
      rollbackContinuation(continuation)
      return failedResult(
        'REGISTRY_INVALID',
        'registry.resume() must return { id, finish(status), rollback() }',
        { role, childId, taskId },
      )
    }
    const lockId = continuation.id
    const logicalId = logicalTaskOf(continuation, taskId)
    if (guarded !== undefined && logicalId !== taskId) {
      rollbackContinuation(continuation)
      return attemptChanged({ role, childId, taskId })
    }
    let claim
    if (ledger !== undefined) {
      try { claim = registry.lookup(childId) } catch {}
    }
    activeTaskIds.add(lockId)
    activeTaskLogicals.set(lockId, logicalId)
    if (recovery) Object.assign(recovery, { known: claim, lockId, attemptId: guarded.begun.attemptId })
    if (signal.aborted) {
      rollbackContinuation(continuation)
      unregisterActiveTask(lockId)
      return { status: 'aborted', role, childId, taskId: logicalId, ...abortInfo(signal) }
    }

    let hostSelectionChanged = false
    if (effortChanged) {
      try {
        await subagents.selectModel(
          childId,
          selection,
          { kind: 'ancestor', agent: parent },
          signal,
        )
        hostSelectionChanged = true
      } catch (error) {
        const cause = errorCode(error)
        const unconfirmed = cause === 'PERSISTENCE_UNCONFIRMED'
        if (unconfirmed) retireContinuationChild(childId, continuation)
        else rollbackContinuation(continuation)
        unregisterActiveTask(lockId)
        if (signal.aborted) {
          return { status: 'aborted', role, childId, taskId: logicalId, ...abortInfo(signal) }
        }
        return failedResult(
          'CHILD_EFFORT_CHANGE_FAILED',
          `child ${JSON.stringify(childId)} could not change its effort to ${JSON.stringify(selection.reasoningEffort ?? 'adapter default')} under this parent${cause === undefined ? '' : ` (${cause})`}; no increment was sent${unconfirmed ? '; the child may already have recorded the new effort, so its continuation identity was discarded' : ''}; start a new full task instead: ${errorMessage(error)}`,
          {
            role,
            childId,
            taskId: logicalId,
            ...(cause === undefined ? {} : { causeCode: cause }),
            ...(unconfirmed ? { selectionUnconfirmed: true } : {}),
          },
        )
      }
      if (signal.aborted) {
        const restored = await restoreHostSelection(subagents, parent, childId, knownSelection)
        if (restored) rollbackContinuation(continuation)
        else retireContinuationChild(childId, continuation)
        unregisterActiveTask(lockId)
        return {
          status: 'aborted',
          role,
          childId,
          taskId: logicalId,
          ...abortInfo(signal),
          ...(restored ? {} : { effortRollbackFailed: true }),
        }
      }
    }

    const rollbackUnsentContinuation = async () => {
      const selectionRestored = hostSelectionChanged
        ? await restoreHostSelection(subagents, parent, childId, knownSelection)
        : true
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return selectionRestored
    }
    if (checkLive) {
      const live = verifyIdleLiveChild(parentId, childId, verifiedChild, true)
      if (live.error !== undefined) {
        const selectionRestored = await rollbackUnsentContinuation()
        if (signal.aborted) {
          return {
            status: 'aborted',
            role,
            childId,
            taskId: logicalId,
            ...abortInfo(signal),
            ...(selectionRestored ? {} : { effortRollbackFailed: true }),
          }
        }
        return failedResult(live.error.code, live.error.message, {
          role,
          childId,
          taskId: logicalId,
          ...(live.error.reason === undefined ? {} : { reason: live.error.reason }),
          field: 'childId',
          ...(live.error.nextAction === undefined ? {} : { nextAction: live.error.nextAction }),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        })
      }
    }

    const scopeKeys = Array.isArray(continuation.scopeKeys)
      ? [...continuation.scopeKeys]
      : Array.isArray(scope) ? [...scope] : []

    let attemptId
    let observation
    let startedSeen = false
    let retention
    let released = false
    let unreconciledWritten = false
    let ledgerChain = Promise.resolve()
    let ledgerChainOk = true
    const enqueueLedger = job => {
      if (ledger === undefined) return Promise.resolve(true)
      const run = ledgerChain.then(async () => {
        if (!ledgerChainOk) return false
        let ok = false
        try {
          ok = await job() === true
        } catch {
          ok = false
        }
        if (!ok) ledgerChainOk = false
        return ok
      }, () => false)
      ledgerChain = run.then(() => undefined, () => undefined)
      return run
    }
    const persistAttemptFact = (state, reason, failureClass) => persistLedgerFact(ledger, {
      taskId: logicalId,
      attemptId,
      state,
      childId,
      revision,
      ...(reason === undefined ? {} : { reason }),
      ...(failureClass === undefined ? {} : { failureClass }),
    })
    const markUnreconciled = async reason => {
      if (unreconciledWritten) return true
      if (ledger === undefined) return false
      const ok = await ledgerObserve(ledger, {
        taskId: logicalId,
        attemptId,
        state: 'unreconciled',
        childId,
        revision,
        reason,
      })
      if (ok) unreconciledWritten = true
      return ok
    }
    const dropContinuationHandles = () => {
      activeRuns.delete(lockId)
      try {
        observation.dispose()
      } catch {
      }
      pendingContinuations.delete(observation)
      if (retention !== undefined) {
        retention.released = true
        pendingRetentions.delete(retention)
      }
    }
    if (input.tracking) input.tracking.lockId = lockId
    const releaseAttempt = status => {
      if (released) return
      released = true
      dropContinuationHandles()
      finishTask(continuation, status)
      unregisterActiveTask(lockId)
      releaseCapacityPermit(run.permit)
      if (input.tracking?.messageId !== undefined) finishReplayRecord(input.tracking, { status })
      else dropReplayRecord(input.tracking)
    }
    const abandonAttempt = () => {
      if (released) return
      released = true
      dropContinuationHandles()
    }
    const cancelContinuationBeforeSend = async () => {
      abandonAttempt()
      if (ledger !== undefined && attemptId !== undefined) {
        await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'cancelled',
          revision,
          reason: 'cancelled',
        })
      }
      const selectionRestored = hostSelectionChanged
        ? await restoreHostSelection(subagents, parent, childId, knownSelection)
        : true
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return {
        status: 'aborted',
        role,
        childId,
        taskId: logicalId,
        ...(attemptId === undefined ? {} : { attemptId }),
        ...abortInfo(signal),
        ...(selectionRestored ? {} : { effortRollbackFailed: true }),
      }
    }
    const repairContinuationStartup = async () => {
      if (ledger === undefined) return true
      await ledgerChain
      for (let index = 0; index < LEDGER_FACT_ATTEMPTS; index += 1) {
        await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'dispatched',
          childId,
          ...recoveryBinding(claim, messageId),
          revision,
        })
        if (await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'running',
          childId,
          revision,
        })) return true
      }
      return false
    }
    const writeContinuationTerminal = async (state, reason, failureClass) => {
      if (ledger === undefined) return true
      await ledgerChain
      if (ledgerChainOk) return await enqueueLedger(() => persistAttemptFact(state, reason, failureClass))
      if (!await repairContinuationStartup()) return false
      return await persistAttemptFact(state, reason, failureClass)
    }
    const finalizeContinuation = (stopReason, failureClass, record) => {
      if (run.permit) run.permit.phase = 'ending'
      let delivery
      if (stopReason === 'completed' && record?.activationEnd.localEnd && !run.changed && !run.requested
        && (!run.multipleTurns || record.turnEnd.verified)) {
        try {
          delivery = classifyDelivery(run.multipleTurns
            ? targetOutput(run, undefined, record.turnEnd.answer)
            : record.activationEnd.localEnd.lastAssistantMessage)
          if (delivery.kind === 'empty') {
            stopReason = 'error'
            emitPhase({
              taskId: logicalId, attemptId, childId, stage: 'continue', state: 'delivery-failed', reason: 'EMPTY_COMPLETION',
            }, execInfo)
          }
        } catch { /* Missing output evidence is not an empty answer. */ }
      }
      if (ledger === undefined) {
        releaseAttempt(continuationTaskStatus(stopReason))
        return Promise.resolve(true)
      }
      const state = stopReason === 'completed'
        ? 'succeeded'
        : stopReason === 'aborted' ? 'cancelled' : 'failed'
      const reason = state === 'succeeded'
        ? undefined
        : state === 'cancelled' ? RUNTIME_REASONS.VERIFIED_CANCELLATION : VERIFIED_CONTINUATION_FAILURE
      return writeContinuationTerminal(state, reason, failureClass).then(async ok => {
        if (ok) {
          if (state !== 'cancelled') rememberScope(parent, { taskId: logicalId, attemptId, childId, scopeKeys }, scope, signal)
          if (state === 'succeeded' && record?.turnEnd.verified && record.activationEnd.localEnd && !run.changed && !run.requested) {
            retainColdDependencyProject(run)
            // The host already notifies the parent for sendMessage; retain only the matching answer.
            try {
              if (delivery?.kind === 'present' && isAttemptId(attemptId) && activeRuns.get(lockId) === run && parent.session === run.parentSession
                && run.child.session === run.session && run.child.id === childId && claim?.taskId === lockId && claim.childId === childId) {
                saveBackgroundResult(parent, logicalId, claim, attemptId, delivery.text)
              }
            } catch {}
          }
          releaseAttempt(continuationTaskStatus(stopReason))
          return true
        }
        await markUnreconciled('persistence')
        return false
      })
    }

    const begun = guarded?.begun ?? await ledgerBegin(ledger, {
      taskId: logicalId,
      requestId,
      parentId,
      role,
      revision,
      scopeKeys,
      stage: 'continue',
      continuation: true,
      ...(resumeFields.resumeFromAttemptId === undefined ? { continuationChildId: childId } : resumeFields),
      ...(interrupted ? {
        continuationChildId: childId, expectedAttemptId: interrupted.attemptId,
        verifyCurrent: () => interrupted.current(claim, lockId),
      } : {}),
    })
    if (begun.ok) attemptId = begun.attemptId
    if (signal.aborted) return await cancelContinuationBeforeSend()
    if (!begun.ok) {
      let selectionRestored = true
      if (hostSelectionChanged) {
        selectionRestored = await restoreHostSelection(subagents, parent, childId, knownSelection)
      }
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return gateFailure(begun.reason, {
        role,
        childId,
        taskId: logicalId,
        ...(selectionRestored ? {} : { effortRollbackFailed: true }),
      })
    }
    const admitted = await ledgerObserve(ledger, {
      taskId: logicalId,
      ...(attemptId === undefined ? {} : { attemptId }),
      state: 'admitted',
      revision,
      ...(guarded === undefined ? {} : { scopeKeys }),
    })
    if (recovery && admitted === true) {
      let proof = verifyResumeIdentity(parentId, childId, claim, signal, recovery)
      if (typeof proof.then === 'function') proof = await proof
      if (proof.error || !isRecoveryPending(parent, childId, attemptId)) {
        await rollbackUnsentContinuation()
        return attemptChanged({ role, childId, taskId })
      }
    }
    if (guarded !== undefined && admitted === true) guarded.admitted = true
    if (signal.aborted) return await cancelContinuationBeforeSend()
    if (ledger !== undefined && admitted !== true) {
      let selectionRestored = true
      if (hostSelectionChanged) {
        selectionRestored = await restoreHostSelection(subagents, parent, childId, knownSelection)
      }
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return ledgerPersistenceFailure(
        'the task ledger could not record admission for this continuation; no increment was sent',
        {
          role,
          childId,
          taskId: logicalId,
          attemptId,
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        },
      )
    }

    const run = { parent, parentId, childId, role, taskId: logicalId, lockId, attemptId, continuation: true, claim, previousProject }
    let messageId
    const recordStart = () => {
      const reportContinueStartConfirmed = () => emitPhase({
        taskId: logicalId,
        ...(attemptId === undefined ? {} : { attemptId }),
        childId,
        stage: 'continue',
        state: 'start-confirmed',
      }, execInfo)
      if (ledger === undefined || unreconciledWritten) {
        reportContinueStartConfirmed()
        return
      }
      const recordedStart = enqueueLedger(async () => {
        const dispatched = await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'dispatched',
          childId,
          ...recoveryBinding(claim, messageId),
          revision,
        })
        if (dispatched !== true) return false
        return ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'running',
          childId,
          revision,
        })
      })
      void recordedStart.then(ok => {
        if (ok === true) reportContinueStartConfirmed()
      })
    }
    observation = createContinuationObservation(ctx, childId, parentId, finalizeContinuation, info => {
      bindRun(run, info)
      startedSeen = true
      if (messageId) recordStart()
    }, run)
    run.currentTurn = observation.currentTurn
    if (observation.error !== undefined) {
      if (ledger !== undefined) {
        await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'failed',
          revision,
          reason: 'observation-unavailable',
          ...(recovery || interrupted ? { noSend: true } : {}),
        })
      }
      let selectionRestored = true
      if (hostSelectionChanged) {
        selectionRestored = await restoreHostSelection(subagents, parent, childId, knownSelection)
      }
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return failedResult(
        'EVENT_OBSERVATION_UNAVAILABLE',
        `continuation lifecycle observation could not be installed: ${errorMessage(observation.error)}${selectionRestored ? '' : '; the changed effort could not be restored on the child, so its continuation identity was discarded. Start a new full task instead'}`,
        {
          role,
          childId,
          taskId: logicalId,
          ...(attemptId === undefined ? {} : { attemptId }),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        },
      )
    }
    pendingContinuations.add(observation)
    retention = {
      released: false,
      async dispose() {
        if (retention.released || released) return
        retention.released = true
        if (ledger !== undefined && !unreconciledWritten) {
          await markUnreconciled(RUNTIME_REASONS.STOP_UNCONFIRMED)
        }
        releaseAttempt('aborted')
      },
    }
    pendingRetentions.add(retention)
    if (signal.aborted) return await cancelContinuationBeforeSend()

    let sendAttempted = false
    try {
      if (signal.aborted) return await cancelContinuationBeforeSend()
      let liveError = checkLive ? verifyIdleLiveChild(parentId, childId, verifiedChild, true).error : undefined
      if (interrupted) {
        try {
          const latest = await serviceOf(ctx, 'sessionPersistence').stat(childId, { signal })
          if (latest?.revision !== interrupted.revision || !interrupted.current(claim, lockId)) {
            liveError = attemptChanged({ role, childId, taskId })
          }
        } catch {
          liveError = attemptChanged({ role, childId, taskId })
        }
      }
      if (liveError === undefined) emitRequested(logicalId, attemptId, revision, 'continue', execInfo)
      if (signal.aborted) return await cancelContinuationBeforeSend()
      if (recovery) {
        const capacity = continuationCapacity(subagents, parent, parentId, recovery)
        if ((recovery.dependencies !== undefined && !dependenciesReady(recovery.dependencies, parentId))
          || !isRecoveryPending(parent, childId, attemptId)) liveError = attemptChanged({ role, childId, taskId })
        else if (!capacity.ok) liveError = capacityFailure(capacity, { role, childId, taskId })
      }
      if (liveError !== undefined) {
        const error = dispatchError(liveError.code, liveError.message)
        error.liveError = liveError
        throw error
      }
      if (recovery) {
        recovery.permit = grantCapacityPermit(subagents, parent, parentId)
        pendingRecoveries.delete(childId)
        recovery.dispose()
      }
      const scopeGuidance = recovery ? '' : declaredScopeGuidance(role, scope)
      sendAttempted = true
      const receipt = await subagents.sendMessage(parent, childId, [{
        type: 'text',
        text: continuationTaskText(prompt, customPrompt, scopeGuidance) + (recovery?.reread ?? ''),
      }], { signal })
      if (!isNonEmptyString(receipt) || receipt.trim().length === 0) {
        throw dispatchError('CONTINUATION_RECEIPT_UNVERIFIED', 'the host returned no usable messageId for the requested continuation')
      }
      messageId = receipt
      if (input.tracking) {
        input.tracking.messageId = messageId
        input.tracking.attemptId = attemptId
      }
      if (startedSeen) recordStart()
      observation.bindReceipt(messageId)
    } catch (error) {
      const cause = errorCode(error)
      const confirmedCode = confirmedNotDeliveredCode(error)
      if (sendAttempted && (startedSeen || confirmedCode === undefined)) {
        if (startedSeen && !messageId) recordStart()
        await ledgerChain
        await markUnreconciled(startedSeen ? 'started-before-reject' : RUNTIME_REASONS.START_UNCONFIRMED)
        try {
          observation.dispose()
        } catch {
        }
        activeRuns.delete(lockId)
        pendingContinuations.delete(observation)
        return failedResult(
          'TASK_UNRECONCILED',
          cause === 'CONTINUATION_RECEIPT_UNVERIFIED'
            ? `The host returned no usable messageId for child ${JSON.stringify(childId)}; the task and scope lock are retained because delivery could not be verified; no rollback or respawn was attempted`
            : startedSeen
              ? `sendMessage rejected after a real subagent/start was observed for child ${JSON.stringify(childId)} and returned no messageId; the increment outcome is unreconciled and no rollback or respawn was attempted; verify the previous task and child state before deciding any further dispatch`
              : `sendMessage rejected without host proof that the increment for child ${JSON.stringify(childId)} was not delivered and returned no messageId; the task and scope lock are retained because a later child run cannot be tied to this increment; no rollback or respawn was attempted`,
          {
            role,
            childId,
            taskId: logicalId,
            ...(attemptId === undefined ? {} : { attemptId }),
            reason: startedSeen ? 'started-before-reject' : RUNTIME_REASONS.START_UNCONFIRMED,
            ...(cause === undefined ? {} : { causeCode: cause }),
          },
        )
      }
      abandonAttempt()
      const liveError = sendAttempted ? undefined : error?.liveError
      if (liveError !== undefined && !signal.aborted) {
        const selectionRestored = hostSelectionChanged
          ? await restoreHostSelection(subagents, parent, childId, knownSelection)
          : true
        if (ledger !== undefined) {
          await ledgerObserve(ledger, {
            taskId: logicalId,
            attemptId,
            state: 'failed',
            revision,
            reason: shortReason(cause, 'send-failed'),
            ...(selectionRestored ? { noSend: true } : {}),
          })
        }
        if (selectionRestored) rollbackContinuation(continuation)
        else retireContinuationChild(childId, continuation)
        unregisterActiveTask(lockId)
        return failedResult(liveError.code, liveError.message, {
          role,
          childId,
          taskId: logicalId,
          ...(attemptId === undefined ? {} : { attemptId }),
          ...(liveError.reason === undefined ? {} : { reason: liveError.reason }),
          field: 'childId',
          ...(liveError.nextAction === undefined ? {} : { nextAction: liveError.nextAction }),
          ...(cause === undefined ? {} : { causeCode: cause }),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        })
      }
      const selectionRestored = hostSelectionChanged
        ? await restoreHostSelection(subagents, parent, childId, knownSelection)
        : true
      const confirmedNoSend = sendAttempted && !startedSeen && !signal.aborted
        && confirmedCode !== undefined && selectionRestored
      if (ledger !== undefined) {
        await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: signal.aborted ? 'cancelled' : 'failed',
          revision,
          reason: signal.aborted ? 'cancelled' : shortReason(cause, 'send-failed'),
          ...(confirmedNoSend ? { noSend: true } : {}),
        })
      }
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      if (signal.aborted) {
        return {
          status: 'aborted',
          role,
          childId,
          taskId: logicalId,
          ...(attemptId === undefined ? {} : { attemptId }),
          ...abortInfo(signal),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        }
      }
      return failedResult(
        'CHILD_CONTINUATION_UNAVAILABLE',
        confirmedNoSend
          ? `child ${JSON.stringify(childId)} did not receive this continuation (${cause}); the host confirmed it was not sent. Retry the continuation with the same childId in a new call only if task status confirms availability: ${errorMessage(error)}`
          : `child ${JSON.stringify(childId)} can no longer be continued under this parent${cause === undefined ? '' : ` (${cause})`}; start a new full task with a new child instead: ${errorMessage(error)}${selectionRestored ? '' : ' The changed effort could not be restored on the child; its continuation identity was discarded.'}`,
        {
          role,
          childId,
          taskId: logicalId,
          ...(attemptId === undefined ? {} : { attemptId }),
          ...(cause === undefined ? {} : { causeCode: cause }),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        },
      )
    }
    return {
      status: 'accepted',
      role,
      childId,
      taskId: logicalId,
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(isNonEmptyString(messageId) ? { messageId } : {}),
      selection,
    }
  }

  function ensureSteerWatch() {
    if (steerWatchListening) return true
    const disposers = []
    try {
      const statusDisposer = ctx.on('agent/status', onSteerAgentStatus)
      if (typeof statusDisposer === 'function') disposers.push(statusDisposer)
      const sessionDisposer = ctx.on('session/event', onSteerSessionEvent)
      if (typeof sessionDisposer === 'function') disposers.push(sessionDisposer)
    } catch {
      for (const disposer of disposers) {
        try {
          disposer()
        } catch {
        }
      }
      steerWatchDisposers = []
      steerWatchListening = false
      return false
    }
    steerWatchDisposers = disposers
    steerWatchListening = true
    return true
  }

  function removeSteerWatch() {
    const disposers = steerWatchDisposers
    steerWatchDisposers = []
    steerWatchListening = false
    for (const disposer of disposers) {
      try {
        disposer()
      } catch {
      }
    }
  }

  function clearSteerRetention(record) {
    if (record?.unconfirmedTimer === undefined) return
    const timer = record.unconfirmedTimer
    record.unconfirmedTimer = undefined
    clearTimeout(timer)
  }

  function forgetSteerRecord(record) {
    clearSteerRetention(record)
    steerRecords.delete(record.messageId)
  }

  function releasePendingSteer(record) {
    record.pending = false
    pendingSteers.delete(record.messageId)
    if (record.deliveryState === 'delivered' && record.run !== undefined) {
      clearSteerRetention(record)
      record.expiresAt = Date.now() + UNCONFIRMED_STEER_RETENTION_MS
      record.unconfirmedTimer = setTimeout(() => forgetSteerRecord(record), UNCONFIRMED_STEER_RETENTION_MS)
      record.unconfirmedTimer.unref?.()
    } else forgetSteerRecord(record)
    if (record.replayKey !== undefined) archiveReplay(record.replayKey)
    if (pendingSteers.size === 0 && steerWatchListening) removeSteerWatch()
  }

  function retainUnconfirmedSteer(record) {
    if (disposed || record.pending !== true || record.deliveryState !== 'unconfirmed'
      || record.unconfirmedTimer !== undefined) return
    const timer = setTimeout(() => {
      if (record.unconfirmedTimer !== timer) return
      record.unconfirmedTimer = undefined
      if (disposed || record.pending !== true || record.deliveryState !== 'unconfirmed') return
      record.heldStates.length = 0
      releasePendingSteer(record)
    }, UNCONFIRMED_STEER_RETENTION_MS)
    record.unconfirmedTimer = timer
    if (typeof timer?.unref === 'function') timer.unref()
  }

  function updateSteerState(record, state, reason) {
    if (record === undefined || record === null || record.pending !== true) return
    if (record.deliveryState === 'delivered' || record.deliveryState === 'not_delivered') return
    record.deliveryState = state
    record.reason = reason
    if (state === 'delivered' || state === 'not_delivered') {
      releasePendingSteer(record)
    } else if (state === 'unconfirmed') {
      retainUnconfirmedSteer(record)
    }
    if (record.notifiedStates.has(state)) return
    record.notifiedStates.add(state)
    if (record.submitting === true) {
      record.heldStates.push(state)
      return
    }
    emitMessageProgress(record, state)
  }

  function registerSteerRecord({
    parent, parentId, role, childId, taskId, activeTaskId, agent, session, messageId, known,
  }) {
    const record = {
      messageId,
      parentId,
      role,
      childId,
      taskId,
      activeTaskId,
      agent,
      session,
      deliveryState: 'queued',
      reason: undefined,
      pending: true,
      admissionChecks: 0,
      notifiedStates: new Set(),
      submitting: true,
      queuedPublished: false,
      heldStates: [],
    }
    const run = activeRuns.get(activeTaskId)
    if (run?.parent === parent && typeof session.readEvents === 'function' && Number.isSafeInteger(session.seq)
      && typeof serviceOf(ctx, 'agents')?.turnBoundaryOf === 'function' && !disposed) {
      const binding = { ...record, run, known }
      if (steerRunIsCurrent(binding)) Object.assign(record, { run, known, queuedSeq: session.seq })
    }
    if (steerRecords.size >= MAX_PENDING_STEERS) {
      for (const saved of steerRecords.values()) {
        if (!saved.pending) {
          forgetSteerRecord(saved)
          break
        }
      }
    }
    steerRecords.set(messageId, record)
    pendingSteers.set(messageId, record)
    return record
  }

  function flushHeldSteerStates(record) {
    while (record.heldStates.length > 0) {
      emitMessageProgress(record, record.heldStates.shift())
    }
  }

  function publishQueuedSteer(record) {
    if (record === undefined || record === null || record.queuedPublished === true) return
    record.queuedPublished = true
    if (!record.notifiedStates.has('queued')) {
      record.notifiedStates.add('queued')
      emitMessageProgress(record, 'queued')
    }
    flushHeldSteerStates(record)
    record.submitting = false
  }

  function releaseHeldSteerStates(record) {
    if (record === undefined || record === null) return
    flushHeldSteerStates(record)
    record.submitting = false
  }

  function discardSteerRecord(record) {
    if (record === undefined || record === null) return
    if (record.pending === true) releasePendingSteer(record)
    releaseHeldSteerStates(record)
  }

  function onSteerSessionEvent(session, event) {
    try {
      if (disposed) return
      if (event === null || typeof event !== 'object' || event.type !== 'user/message') return
      const data = event.data
      if (data === null || typeof data !== 'object' || !isNonEmptyString(data.id)) return
      const record = steerRecords.get(data.id)
      if (record === undefined || record.pending !== true) return
      if (record.deliveryState === 'delivered' || record.deliveryState === 'not_delivered') return
      if (session === null || typeof session !== 'object' || session !== record.session) return
      let liveSession
      try {
        liveSession = record.agent?.session
      } catch {
        return
      }
      if (liveSession !== session) return
      let sessionId
      try {
        sessionId = session.id
      } catch {
        return
      }
      if (sessionId !== record.childId) return
      if (data.role !== 'user') return
      const source = data.source
      if (!isPlainObject(source) || source.kind !== 'agent-message' || source.form !== 'relay'
        || source.senderSessionId !== record.parentId) return
      if (!Array.isArray(data.content) || data.content.length !== 1) return
      const block = data.content[0]
      if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string'
        || !block.text.startsWith(STEER_RELAY_PREFIX)) return
      if (record.run === undefined) {
        updateSteerState(record, 'delivered', 'admitted_user_message')
        return
      }
      if (!steerRunIsCurrent(record) || !Number.isSafeInteger(event.seq) || event.seq < record.queuedSeq) return
      const boundary = serviceOf(ctx, 'agents').turnBoundaryOf(session)
      const start = boundary?.openTurnStartSeq
      if (!Number.isSafeInteger(start) || start < 0 || start >= event.seq
        || (data.turn !== undefined && data.turn !== boundary.lastTurn)) return
      // A matching event can precede the return from send/replace. Only its committed identity proves delivery.
      record.admissionChecks++
      void isCommittedSessionEvent(session, event).then(committed => {
        record.admissionChecks--
        if (committed && record.pending && steerRunIsCurrent(record)) updateSteerState(record, 'delivered', 'admitted_user_message')
      })
    } catch {
    }
  }

  function onSteerAgentStatus(payload) {
    try {
      if (disposed) return
      if (payload === null || typeof payload !== 'object' || payload.status !== 'idle') return
      const agent = payload.agent
      if (agent === null || typeof agent !== 'object') return
      for (const [messageId, record] of [...pendingSteers]) {
        if (record.agent !== agent) continue
        let liveSession
        try {
          liveSession = agent.session
        } catch {
          continue
        }
        if (liveSession !== record.session) continue
        let sessionId
        try {
          sessionId = liveSession?.id
        } catch {
          continue
        }
        if (sessionId !== record.childId) continue
        let inbox
        let remove
        try {
          inbox = agent.inbox
          remove = inbox?.remove
        } catch {
          inbox = undefined
          remove = undefined
        }
        if (typeof remove !== 'function') {
          updateSteerState(record, 'unconfirmed', 'withdraw_unavailable')
          continue
        }
        let outcome
        try {
          outcome = remove.call(inbox, messageId)
        } catch {
          updateSteerState(record, 'unconfirmed', 'remove_failed')
          continue
        }
        if (record.pending !== true) continue
        if (outcome === true) updateSteerState(record, 'not_delivered', 'withdrawn_on_idle')
        else if (outcome === false) updateSteerState(record, 'unconfirmed', 'absent_on_idle')
        else updateSteerState(record, 'unconfirmed', 'remove_unconfirmed')
      }
      if (pendingSteers.size === 0 && steerWatchListening) removeSteerWatch()
    } catch {
    }
  }

  function clearPendingSteers() {
    for (const [messageId, record] of [...pendingSteers]) {
      let outcome = 'failed'
      try {
        const inbox = record?.agent?.inbox
        const remove = inbox?.remove
        if (typeof remove === 'function') {
          const returned = remove.call(inbox, messageId)
          outcome = returned === true ? 'removed' : returned === false ? 'absent' : 'failed'
        }
      } catch {
        outcome = 'failed'
      }
      if (record === undefined || record === null || record.pending !== true) continue
      if (outcome === 'removed') updateSteerState(record, 'not_delivered', 'withdrawn_on_dispose')
      else updateSteerState(record, 'unconfirmed', 'dispose_unconfirmed')
      clearSteerRetention(record)
    }
    pendingSteers.clear()
    for (const record of steerRecords.values()) forgetSteerRecord(record)
    if (steerWatchListening || steerWatchDisposers.length > 0) removeSteerWatch()
  }

  function steerInventory(agent, messageId) {
    try {
      const inbox = agent?.inbox
      if (inbox === null || typeof inbox !== 'object') return { ok: false, count: 0 }
      let count = 0
      for (const key of ['nextStep', 'nextTurn']) {
        const queue = inbox[key]
        if (queue === undefined) continue
        if (!Array.isArray(queue)) return { ok: false, count: 0 }
        for (const item of queue) {
          if (item !== null && typeof item === 'object' && item.id === messageId) count += 1
        }
      }
      return { ok: true, count }
    } catch {
      return { ok: false, count: 0 }
    }
  }

  function tryRemoveSteerMessage(agent, messageId) {
    try {
      const inbox = agent?.inbox
      const remove = inbox?.remove
      if (typeof remove !== 'function') return 'failed'
      const result = remove.call(inbox, messageId)
      if (result === true) return 'removed'
      if (result === false) return 'absent'
      return 'failed'
    } catch {
      return 'failed'
    }
  }

  function rollbackNewSteer(agent, messageId) {
    const outcome = tryRemoveSteerMessage(agent, messageId)
    const inventory = steerInventory(agent, messageId)
    const cleared = outcome === 'removed' || (inventory.ok && inventory.count === 0)
    return {
      cleared,
      present: inventory.ok ? inventory.count > 0 : undefined,
    }
  }

  function steerActiveChild(input) {
    const { parent, parentId, role, prompt, childId, scope, known, taskId, replaceMessageId, activeTaskId, activeTaskVerified, intent } = input
    const strictAppend = intent === 'append'
    const base = { role, childId, taskId }

    if (activeTaskId === undefined) {
      return failedResult('CHILD_RUN_STATE_CHANGED', activeTaskVerified
        ? `child ${JSON.stringify(childId)} has no active execution run, so intent "append" queued nothing and started no new run; if its previous run ended and the child is verified idle, retry with intent "continue"`
        : `the dispatcher could not verify an active execution lock for child ${JSON.stringify(childId)}, so intent "append" queued nothing and started no new run; inspect the child state before retrying`, {
        ...base, reason: activeTaskVerified ? 'not-active' : 'run-state-unverified', field: 'childId',
        nextAction: activeTaskVerified
          ? 'No active run: if the child completed and is verified idle, retry with intent "continue"; do not replay this append automatically.'
          : 'The active run could not be verified; inspect the child and retry append only against a verified active run.',
      })
    }

    if (Array.isArray(scope) && scope.length > 0) {
      return failedResult(
        'SCOPE_ESCALATION',
        `child ${JSON.stringify(childId)} is still running under its original delegated scope; a running-child steer update cannot set or widen scope, and nothing was queued; resend the steer without \`scope\` within the original authorization`,
        {
          ...base, reason: 'scope-escalation', field: 'scope',
          nextAction: 'Omit scope on this running-child update; it cannot change or widen the original authorization.',
        },
      )
    }

    let agents
    try {
      agents = serviceOf(ctx, 'agents')
    } catch {
      agents = undefined
    }
    if (agents === null || agents === undefined
      || (typeof agents !== 'object' && typeof agents !== 'function')
      || typeof agents.get !== 'function') {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but its live Agent cannot be reached (ctx.agents.get() is unavailable), so a running-child steer cannot be delivered and nothing was queued; wait for its completion notice before sending another childId request`,
        {
          ...base, reason: 'agent-unavailable', field: 'childId',
          nextAction: 'The active run could not be verified live; inspect the child and retry only against a verified running Agent.',
        },
      )
    }

    let child
    try {
      child = agents.get(childId)
    } catch (error) {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but its live Agent lookup failed (${errorMessage(error)}); a running-child steer could not be delivered and nothing was queued; wait for its completion notice before sending another childId request`,
        {
          ...base, reason: 'agent-unavailable', field: 'childId',
          nextAction: 'The active run could not be verified live; inspect the child and retry only against a verified running Agent.',
        },
      )
    }
    if (child === null || typeof child !== 'object') {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but no live Agent is registered for it; a running-child steer could not be delivered and nothing was queued; wait for its completion notice before sending another childId request`,
        {
          ...base, reason: 'agent-unavailable', field: 'childId',
          nextAction: 'The active run could not be verified live; inspect the child and retry only against a verified running Agent.',
        },
      )
    }

    let header
    let sessionId
    let agentId
    let childSession
    try {
      childSession = child.session
      sessionId = isNonEmptyString(childSession?.id) ? childSession.id : undefined
      agentId = isNonEmptyString(child.id) ? child.id : undefined
      header = childSession?.header
    } catch {
      childSession = undefined
      sessionId = undefined
      agentId = undefined
      header = undefined
    }
    const headerId = isPlainObject(header) && isNonEmptyString(header.id) ? header.id : undefined
    if (sessionId !== childId
      || (agentId !== undefined && agentId !== childId)
      || (headerId !== undefined && headerId !== childId)) {
      return failedResult(
        'CHILD_ID_MISMATCH',
        `the live Agent resolved for child ${JSON.stringify(childId)} reports a different session id; refusing to steer an unverified Agent and nothing was queued`,
        {
          ...base, reason: 'agent-identity-mismatch', field: 'childId',
          nextAction: 'Use only the verified live child for this parent; check childId and the live session identity.',
        },
      )
    }
    const headerParent = isPlainObject(header) ? header.parentSession : undefined
    const headerOrigin = isPlainObject(header) ? header.origin : undefined
    if (headerParent !== known.parentId || headerOrigin !== 'subagent') {
      return failedResult(
        'CHILD_PARENT_MISMATCH',
        `the live Agent resolved for child ${JSON.stringify(childId)} does not carry the registered direct-parent subagent identity for parent ${JSON.stringify(known.parentId)} (parentSession and origin must match the registered child); refusing to steer a cross-parent or non-subagent Agent and nothing was queued`,
        {
          ...base, reason: 'agent-identity-mismatch', field: 'childId',
          nextAction: 'Use only the direct-parent subagent child registered for this parent; check the live session identity.',
        },
      )
    }

    let status
    let send
    let inbox
    let nextStep
    try {
      status = child.status
      send = child.send
      inbox = child.inbox
      nextStep = inbox?.nextStep
    } catch {
      status = undefined
    }
    if (status !== 'running') {
      const renderedStatus = JSON.stringify(typeof status === 'string' ? status : 'unavailable')
      if (strictAppend) {
        return failedResult(
          'CHILD_RUN_STATE_CHANGED',
          `child ${JSON.stringify(childId)} is not running now (status ${renderedStatus}); intent "append" queued nothing and started no new run; re-read its state and use intent "continue" only when the child is verified idle after its completed run`,
          {
            ...base, reason: 'child-not-running', field: 'childId',
            nextAction: 'Child is not running: re-read its state; nothing was queued. Use intent "continue" only when the child is verified idle after its completed run.',
          },
        )
      }
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but its live Agent is not running (status ${renderedStatus}); a running-child steer only targets a running child and nothing was queued; wait for its completion notice before continuing`,
        {
          ...base, reason: 'agent-not-running', field: 'childId',
          nextAction: 'Wait for its completion notice, then re-check the child state before retrying.',
        },
      )
    }
    if (typeof send !== 'function'
      || inbox === null || typeof inbox !== 'object'
      || typeof inbox.remove !== 'function'
      || !Array.isArray(nextStep)) {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but its live Agent does not expose the low-level next-step inbox needed for a running steer; nothing was queued; wait for its completion notice before continuing`,
        {
          ...base, reason: 'agent-inbox-unavailable', field: 'childId',
          nextAction: 'The live Agent inbox cannot be used for a steer; wait for its completion notice and re-check the child state.',
        },
      )
    }

    let replaceRecord
    let atomicReplace
    if (replaceMessageId !== undefined) {
      if (!isNonEmptyString(replaceMessageId)) {
        return failedResult('INVALID_ARGUMENT', 'replaceMessageId must be a non-empty string when supplied', {
          ...base,
          field: 'replaceMessageId',
          nextAction: 'Provide a pending running-child steer messageId, or omit replaceMessageId.',
        })
      }
      const conflict = (reason, detail) => failedResult(
        'CHILD_STEER_REPLACE_CONFLICT',
        `child ${JSON.stringify(childId)} cannot replace pending steer update ${JSON.stringify(replaceMessageId)}: ${detail}; nothing was queued, the tracked update was not modified, and a replaceMessageId request is never reinterpreted as a continuation`,
        {
          ...base, reason, replaceMessageId, field: 'replaceMessageId',
          nextAction: 'Use a still-pending steer messageId for this same active child and task, or omit replaceMessageId; nothing new was queued.',
        },
      )
      replaceRecord = steerRecords.get(replaceMessageId)
      if (replaceRecord === undefined || replaceRecord === null || typeof replaceRecord !== 'object') {
        return conflict('replace-target-unknown', 'no dispatcher-owned steer with that messageId exists')
      }
      if (replaceRecord.parentId !== parentId || replaceRecord.childId !== childId
        || replaceRecord.taskId !== taskId || replaceRecord.activeTaskId !== activeTaskId) {
        return conflict('replace-target-mismatch', 'the tracked steer does not belong to this same active child, task, execution lock, and parent')
      }
      if (replaceRecord.pending !== true
        || replaceRecord.deliveryState === 'delivered'
        || replaceRecord.deliveryState === 'not_delivered') {
        return conflict('replace-target-not-pending', 'the tracked steer is already resolved and no longer pending')
      }
      if (replaceRecord.agent !== child || replaceRecord.session !== childSession
        || childSession === undefined || childSession.id !== childId) {
        return conflict('replace-target-mismatch', 'the live Agent/session is not the exact verified Agent/session that queued the tracked steer')
      }
      const inventory = steerInventory(child, replaceMessageId)
      if (!inventory.ok) {
        return conflict('replace-target-not-removable', 'the live Agent inbox could not be inventoried safely')
      }
      if (inventory.count === 0) {
        return conflict('replace-target-not-pending', 'the tracked steer is no longer pending in the verified live Agent inbox')
      }
      if (inventory.count !== 1) {
        return conflict('replace-target-not-removable', 'the tracked steer does not have exactly one pending occurrence across the live Agent inbox queues')
      }
      try {
        atomicReplace = inbox.replace
      } catch {
        atomicReplace = undefined
      }
      if (typeof atomicReplace !== 'function'
        && (typeof send !== 'function' || typeof inbox.remove !== 'function')) {
        return conflict('replace-target-not-removable', 'the live Agent inbox exposes neither replace() nor a removable send path')
      }
    }

    if (pendingSteers.size >= MAX_PENDING_STEERS) {
      return failedResult(
        'CHILD_STEER_PENDING_LIMIT',
        `the dispatcher is already tracking ${MAX_PENDING_STEERS} pending running-child steers; the global pending limit was reached, so nothing was sent or replaced and the host inbox was not modified${replaceRecord === undefined ? '' : ' and the tracked update was left unchanged'}; wait for existing updates to resolve or expire before retrying`,
        {
          ...base,
          reason: 'pending-steer-limit',
          field: 'childId',
          nextAction: 'Wait for pending running-child steers to resolve or their unconfirmed tracking to expire before retrying; no host send or replacement was attempted.',
          ...(replaceRecord === undefined ? {} : { replaceMessageId }),
        },
      )
    }

    if (!ensureSteerWatch()) {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but the delivery and idle withdrawal watch for a running steer could not be installed; nothing was queued${replaceRecord === undefined ? '' : ' and the tracked update was left unchanged'}; wait for its completion notice before continuing`,
        {
          ...base,
          reason: 'steer-watch-unavailable',
          field: 'childId',
          nextAction: 'The steer watch could not be installed; nothing was queued. Re-check the child and retry only after its live inbox is available.',
          ...(replaceRecord === undefined ? {} : { replaceMessageId }),
        },
      )
    }

    let messageId = randomUUID()
    while (steerRecords.has(messageId) || messageId === replaceMessageId) messageId = randomUUID()
    const provisionalRecord = registerSteerRecord({
      parent, parentId, role, childId, taskId, activeTaskId, agent: child, session: childSession, messageId, known,
    })
    const acknowledgement = provisionalRecord.run === undefined ? ''
      : `\n\nConfirm receipt only with slim_auto_feedback({kind:"ack",message:"${messageId}"}).`
    const message = {
      id: messageId,
      role: 'user',
      content: [{
        type: 'text',
        text: `${STEER_RELAY_PREFIX}${prompt}${acknowledgement}`,
      }],
      source: {
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: parentId,
      },
    }

    if (strictAppend) {
      let lockStillCurrent = false
      try {
        lockStillCurrent = typeof registry.activeTaskIdOf === 'function'
          && registry.activeTaskIdOf(childId) === activeTaskId
      } catch {
        lockStillCurrent = false
      }
      let currentStatus
      try {
        currentStatus = child.status
      } catch {
        currentStatus = undefined
      }
      if (!lockStillCurrent || currentStatus !== 'running') {
        discardSteerRecord(provisionalRecord)
        return failedResult(
          'CHILD_RUN_STATE_CHANGED',
          !lockStillCurrent
            ? `child ${JSON.stringify(childId)} no longer owns the same active execution lock right before the append could be queued; nothing was queued and no new run was started; re-read its state and retry only against the current run`
            : `child ${JSON.stringify(childId)} is not running right before the append could be queued (status ${JSON.stringify(typeof currentStatus === 'string' ? currentStatus : 'unavailable')}); nothing was queued and no new run was started; re-read its state and use intent "continue" only when verified idle`,
          {
            ...base,
            reason: !lockStillCurrent ? 'lock-changed' : 'child-not-running',
            field: 'childId',
            nextAction: !lockStillCurrent
              ? 'The active run changed before anything was queued; re-read the child state and retry intent "append" only for the same active run, or use intent "continue" once it is verified idle.'
              : 'Child is not running: nothing was queued. Re-read its state and use intent "continue" only when it is verified idle after its completed run.',
            ...(replaceRecord === undefined ? {} : { replaceMessageId }),
          },
        )
      }
    }

    const run = activeRuns.get(activeTaskId)
    if (run?.requested) {
      discardSteerRecord(provisionalRecord)
      return failedResult('CHILD_RUN_STATE_CHANGED',
        'Cancellation was requested for this run. No update was queued or replaced.', {
          ...base, reason: 'cancel-pending', field: 'childId',
          nextAction: 'Wait for verified settlement; do not replay this update.',
        })
    }
    if (input.expectedAttemptId !== undefined && !appendAttemptIsCurrent(input)) {
      discardSteerRecord(provisionalRecord)
      return attemptChanged(base)
    }
    if (run?.changed || (run?.continuation && run.turnStarted && !run.currentTurn())) {
      discardSteerRecord(provisionalRecord)
      return failedResult('CHILD_RUN_STATE_CHANGED', 'The original turn is no longer current. No update was queued or replaced.', {
        ...base, reason: 'turn-changed', field: 'childId',
        nextAction: 'Wait for this run to settle and re-read the child state before continuing.',
      })
    }

    const acceptedReceipt = (replaced) => ({
      status: 'accepted',
      delivery: 'steer',
      deliveryState: 'queued',
      role,
      childId,
      taskId,
      messageId,
      ...(provisionalRecord.run === undefined ? {} : { direction: 'to-child', attemptId: provisionalRecord.run.attemptId }),
      ...(replaced ? {
        replacedMessageId: replaceRecord.messageId,
        replacedDeliveryState: 'not_delivered',
      } : {}),
      message: replaced
        ? `queued as a next-step steer update for the currently running child (deliveryState: queued; not yet delivered). It replaced pending update ${replaceRecord.messageId}, which was confirmed withdrawn before admission (deliveryState: not_delivered) and is reported separately. This is not a new task, attempt, execution lock, or model change, and it is not a completion. The replacement is delivered only if the current run consumes it before ending; if the run ends first, the plugin attempts to withdraw the queued update (best effort; withdrawal can fail if the host inbox rejects removal), so do not rely on it remaining queued. The plugin observes the child session for an admitted user/message and reports metadata-only delivery progress to its configured observer, if any; this progress does not wake the parent. Wait for the subagent-settled completion notice and resend only if still needed.`
        : `queued as a next-step steer update for the currently running child (deliveryState: queued; not yet delivered). This is not a new task, attempt, execution lock, or model change, and it is not a completion. The update is delivered only if the current run consumes it before ending: if the run ends first, the plugin attempts to withdraw the queued update (best effort; withdrawal can fail if the host inbox rejects removal), so do not rely on it remaining queued. The plugin observes the child session for an admitted user/message and reports metadata-only progress through its configured observer, if any, when evidence becomes delivered, not_delivered, or unconfirmed; this progress does not wake the parent. Wait for the subagent-settled completion notice and resend only if still needed.`,
    })

    if (replaceRecord === undefined) {
      try {
        send.call(child, message, 'next-step', false)
      } catch {
        discardSteerRecord(provisionalRecord)
        return failedResult(
          'CHILD_STEER_FAILED',
          `the live Agent for child ${JSON.stringify(childId)} rejected the next-step steer; nothing was queued`,
          { ...base, reason: 'steer-send-failed' },
        )
      }
      publishQueuedSteer(provisionalRecord)
      return acceptedReceipt(false)
    }

    const verifyingAdmission = record => record.pending && record.admissionChecks > 0
    const admissionObserved = record => record.deliveryState === 'delivered' || verifyingAdmission(record)
    // For either message, a successful inbox mutation cannot disprove an admission still being verified.
    const finishReplacement = (withdrawn, oldAfter) => {
      const oldAdmission = admissionObserved(replaceRecord)
      if (replaceRecord.deliveryState === 'not_delivered' || (withdrawn && !oldAdmission)) {
        updateSteerState(replaceRecord, 'not_delivered', 'replaced')
        publishQueuedSteer(provisionalRecord)
        return acceptedReceipt(true)
      }
      let oldState = replaceRecord.deliveryState
      if (oldState !== 'delivered') {
        oldState = !oldAdmission && (oldAfter ?? steerInventory(child, replaceMessageId)).count === 1 ? 'still_pending' : 'unconfirmed'
        if (oldState === 'unconfirmed') updateSteerState(replaceRecord, oldState, 'replace_outcome_unconfirmed')
      }
      const newState = verifyingAdmission(provisionalRecord) ? 'unconfirmed' : provisionalRecord.deliveryState
      publishQueuedSteer(provisionalRecord)
      return failedResult('CHILD_STEER_REPLACE_PARTIAL',
        `Partial replacement: previous update ${replaceMessageId} is ${oldState}; replacement ${messageId} is ${newState}. Do not resend.`, {
          ...base, reason: 'steer-replace-partial', partial: true, replaceMessageId, oldState, newState, queuedMessageId: messageId,
        })
    }

    if (typeof atomicReplace === 'function') {
      let replaceThrew = false
      let replaceReturned
      try {
        replaceReturned = atomicReplace.call(inbox, replaceMessageId, message)
      } catch {
        replaceThrew = true
      }
      const replaceConfirmed = !replaceThrew && replaceReturned === true
      const oldAfter = steerInventory(child, replaceMessageId)
      const newAfter = steerInventory(child, messageId)
      const withdrawn = replaceConfirmed && oldAfter.ok && oldAfter.count === 0
      if (admissionObserved(provisionalRecord)) return finishReplacement(withdrawn, oldAfter)
      if (replaceRecord.pending !== true
        || replaceRecord.deliveryState === 'delivered'
        || replaceRecord.deliveryState === 'not_delivered') {
        const rollback = rollbackNewSteer(child, messageId)
        const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
        if (newPresent === false) discardSteerRecord(provisionalRecord)
        else publishQueuedSteer(provisionalRecord)
        const oldLabel = replaceRecord.deliveryState === 'delivered' ? 'delivered' : 'not_pending'
        if (newPresent === false) {
          return failedResult(
            'CHILD_STEER_REPLACE_CONFLICT',
            `the previous steer update ${JSON.stringify(replaceMessageId)} became ${oldLabel} during replacement; the replacement was withdrawn and nothing new was queued`,
            { ...base, reason: 'replace-target-not-pending', replaceMessageId, oldState: oldLabel },
          )
        }
        return failedResult(
          'CHILD_STEER_REPLACE_PARTIAL',
          `partial replacement of steer update ${JSON.stringify(replaceMessageId)}: the previous update became ${oldLabel} during replacement and the new update ${newPresent === true ? `remains queued as ${JSON.stringify(messageId)}` : 'may remain queued and is tracked conservatively'}; do not assume it replaced anything`,
          {
            ...base,
            reason: 'steer-replace-partial',
            partial: true,
            replaceMessageId,
            oldState: oldLabel,
            newState: newPresent === true ? 'queued' : 'unconfirmed',
            queuedMessageId: messageId,
          },
        )
      }
      if (withdrawn && newAfter.ok && newAfter.count === 1) return finishReplacement(true, oldAfter)
      if (oldAfter.ok && oldAfter.count === 1 && newAfter.ok && newAfter.count === 0) {
        discardSteerRecord(provisionalRecord)
        const detail = replaceThrew ? 'inbox.replace threw' : 'inbox.replace did not confirm the replacement'
        return failedResult(
          'CHILD_STEER_FAILED',
          `the live Agent inbox could not replace steer update ${JSON.stringify(replaceMessageId)} (${detail}); the previous update remains pending and nothing new was queued`,
          { ...base, reason: 'steer-replace-failed', replaceMessageId },
        )
      }
      const rollback = (!newAfter.ok || newAfter.count > 0)
        ? rollbackNewSteer(child, messageId)
        : null
      const newPresent = rollback !== null
        ? (rollback.cleared ? false : (rollback.present === true ? true : undefined))
        : (newAfter.ok ? newAfter.count > 0 : undefined)
      const oldFinal = steerInventory(child, replaceMessageId)
      const oldGone = oldFinal.ok ? oldFinal.count === 0 : undefined
      if (oldFinal.ok && oldFinal.count === 1 && newPresent === false) {
        discardSteerRecord(provisionalRecord)
        return failedResult(
          'CHILD_STEER_FAILED',
          `the live Agent inbox could not replace steer update ${JSON.stringify(replaceMessageId)}${replaceThrew ? ' (inbox.replace threw)' : ''}; the previous update remains pending and the new update was withdrawn`,
          { ...base, reason: 'steer-replace-failed', replaceMessageId },
        )
      }
      const newTracked = newPresent !== false
      if (newTracked) publishQueuedSteer(provisionalRecord)
      else discardSteerRecord(provisionalRecord)
      if (oldGone !== false) updateSteerState(replaceRecord, 'unconfirmed', 'replace_outcome_unconfirmed')
      const oldLabel = oldGone === false ? 'still_pending' : 'unconfirmed'
      const newLabel = newPresent === true ? 'queued' : newPresent === false ? 'not_queued' : 'unconfirmed'
      return failedResult(
        'CHILD_STEER_REPLACE_PARTIAL',
        `partial replacement of steer update ${JSON.stringify(replaceMessageId)}: the previous update is ${oldLabel} and the replacement is ${newLabel}${newPresent === true ? ` with queuedMessageId ${JSON.stringify(messageId)}` : ''}; do not assume either update was delivered`,
        {
          ...base,
          reason: 'steer-replace-partial',
          partial: true,
          replaceMessageId,
          oldState: oldLabel,
          newState: newLabel,
          ...(newTracked ? { queuedMessageId: messageId } : {}),
        },
      )
    }

    try {
      send.call(child, message, 'next-step', false)
    } catch {
      if (admissionObserved(provisionalRecord)) return finishReplacement(false)
      discardSteerRecord(provisionalRecord)
      return failedResult(
        'CHILD_STEER_FAILED',
        `the live Agent for child ${JSON.stringify(childId)} rejected the replacement next-step steer send; the previous update ${JSON.stringify(replaceMessageId)} remains pending and was not removed`,
        { ...base, reason: 'steer-replace-send-failed', replaceMessageId },
      )
    }
    const afterSend = steerInventory(child, messageId)
    const observed = admissionObserved(provisionalRecord)
    if (observed && (!replaceRecord.pending || admissionObserved(replaceRecord))) return finishReplacement(false)
    if (!observed && afterSend.ok && afterSend.count === 0) {
      discardSteerRecord(provisionalRecord)
      return failedResult(
        'CHILD_STEER_FAILED',
        `the replacement next-step steer for child ${JSON.stringify(childId)} was not queued by the synchronous send; the previous update ${JSON.stringify(replaceMessageId)} remains pending and was not removed`,
        { ...base, reason: 'steer-replace-send-failed', replaceMessageId },
      )
    }
    if (!observed && (!afterSend.ok || afterSend.count !== 1)) {
      const rollback = rollbackNewSteer(child, messageId)
      const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
      if (newPresent === false) discardSteerRecord(provisionalRecord)
      else publishQueuedSteer(provisionalRecord)
      return failedResult(
        'CHILD_STEER_REPLACE_PARTIAL',
        `replacement steer update ${JSON.stringify(messageId)} could not be verified as queued after the synchronous send (${afterSend.ok ? `found ${afterSend.count} pending occurrences` : 'inbox inventory unavailable'}); the previous update ${JSON.stringify(replaceMessageId)} was not removed and remains tracked, and the new update is ${newPresent === false ? 'not queued' : newPresent === true ? 'still queued' : 'unconfirmed'}`,
        {
          ...base,
          reason: 'steer-replace-partial',
          partial: true,
          replaceMessageId,
          oldState: 'still_pending',
          newState: newPresent === false ? 'not_queued' : newPresent === true ? 'queued' : 'unconfirmed',
          ...(newPresent !== false ? { queuedMessageId: messageId } : {}),
        },
      )
    }
    if (replaceRecord.pending !== true
      || replaceRecord.deliveryState === 'delivered'
      || replaceRecord.deliveryState === 'not_delivered') {
      const rollback = rollbackNewSteer(child, messageId)
      const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
      if (newPresent === false) discardSteerRecord(provisionalRecord)
      else publishQueuedSteer(provisionalRecord)
      const oldLabel = replaceRecord.deliveryState === 'delivered' ? 'delivered' : 'not_pending'
      if (newPresent === false) {
        return failedResult(
          'CHILD_STEER_REPLACE_CONFLICT',
          `the previous steer update ${JSON.stringify(replaceMessageId)} became ${oldLabel} before removal; the replacement was withdrawn and nothing new was queued`,
          { ...base, reason: 'replace-target-not-pending', replaceMessageId, oldState: oldLabel },
        )
      }
      return failedResult(
        'CHILD_STEER_REPLACE_PARTIAL',
        `partial replacement of steer update ${JSON.stringify(replaceMessageId)}: the previous update became ${oldLabel} during the synchronous send and the new update ${newPresent === true ? `remains queued as ${JSON.stringify(messageId)}` : 'may remain queued and is tracked conservatively'}; do not assume it replaced anything`,
        {
          ...base,
          reason: 'steer-replace-partial',
          partial: true,
          replaceMessageId,
          oldState: oldLabel,
          newState: newPresent === true ? 'queued' : 'unconfirmed',
          queuedMessageId: messageId,
        },
      )
    }
    let removeOutcome = 'failed'
    try {
      const returned = inbox.remove.call(inbox, replaceMessageId)
      removeOutcome = returned === true ? 'removed' : returned === false ? 'absent' : 'failed'
    } catch {
      removeOutcome = 'failed'
    }
    if (admissionObserved(provisionalRecord)) return finishReplacement(removeOutcome === 'removed')
    if (replaceRecord.pending !== true
      || replaceRecord.deliveryState === 'delivered'
      || replaceRecord.deliveryState === 'not_delivered') {
      const rollback = rollbackNewSteer(child, messageId)
      const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
      if (newPresent === false) discardSteerRecord(provisionalRecord)
      else publishQueuedSteer(provisionalRecord)
      const oldLabel = replaceRecord.deliveryState === 'delivered' ? 'delivered' : 'not_pending'
      if (newPresent === false) {
        return failedResult(
          'CHILD_STEER_REPLACE_CONFLICT',
          `the previous steer update ${JSON.stringify(replaceMessageId)} became ${oldLabel} during removal; the replacement was withdrawn and nothing new was queued`,
          { ...base, reason: 'replace-target-not-pending', replaceMessageId, oldState: oldLabel },
        )
      }
      return failedResult(
        'CHILD_STEER_REPLACE_PARTIAL',
        `partial replacement of steer update ${JSON.stringify(replaceMessageId)}: the previous update became ${oldLabel} during removal and the new update ${newPresent === true ? `remains queued as ${JSON.stringify(messageId)}` : 'may remain queued and is tracked conservatively'}; do not assume it replaced anything`,
        {
          ...base,
          reason: 'steer-replace-partial',
          partial: true,
          replaceMessageId,
          oldState: oldLabel,
          newState: newPresent === true ? 'queued' : 'unconfirmed',
          queuedMessageId: messageId,
        },
      )
    }
    if (removeOutcome === 'removed') return finishReplacement(true)
    const oldAfter = steerInventory(child, replaceMessageId)
    if (oldAfter.ok && oldAfter.count === 1) {
      const rollback = rollbackNewSteer(child, messageId)
      const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
      if (newPresent === false) {
        discardSteerRecord(provisionalRecord)
        return failedResult(
          'CHILD_STEER_FAILED',
          `the live Agent inbox could not remove previous steer update ${JSON.stringify(replaceMessageId)}; the previous update remains pending and the replacement was withdrawn`,
          { ...base, reason: 'steer-replace-remove-failed', replaceMessageId },
        )
      }
      publishQueuedSteer(provisionalRecord)
      return failedResult(
        'CHILD_STEER_REPLACE_PARTIAL',
        `partial replacement of steer update ${JSON.stringify(replaceMessageId)}: the previous update remains pending and the new replacement ${newPresent === true ? `remains queued as ${JSON.stringify(messageId)}` : 'could not be confirmed withdrawn and is tracked conservatively'}; do not assume the old update was replaced`,
        {
          ...base,
          reason: 'steer-replace-partial',
          partial: true,
          replaceMessageId,
          oldState: 'still_pending',
          newState: newPresent === true ? 'queued' : 'unconfirmed',
          queuedMessageId: messageId,
        },
      )
    }
    const rollback = rollbackNewSteer(child, messageId)
    const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
    if (newPresent === false) discardSteerRecord(provisionalRecord)
    else publishQueuedSteer(provisionalRecord)
    updateSteerState(replaceRecord, 'unconfirmed', 'replace_remove_unconfirmed')
    return failedResult(
      'CHILD_STEER_REPLACE_PARTIAL',
      `partial replacement of steer update ${JSON.stringify(replaceMessageId)}: the previous update is no longer pending in the live inbox and its delivery is unconfirmed (it may have been claimed for a step and still be admitted), while the replacement ${newPresent === true ? `remains queued as ${JSON.stringify(messageId)}` : newPresent === undefined ? 'may be queued and is tracked conservatively' : 'was withdrawn and is not queued'}; do not assume the previous update was replaced or delivered`,
      {
        ...base,
        reason: 'steer-replace-partial',
        partial: true,
        replaceMessageId,
        oldState: 'unconfirmed',
        newState: newPresent === true ? 'queued' : newPresent === undefined ? 'unconfirmed' : 'not_queued',
        ...(newPresent !== false ? { queuedMessageId: messageId } : {}),
      },
    )
  }
  async function continueChild(parent, input) {
    const { role, prompt, childId, scope, signal, execInfo, replaceMessageId, intent, expectedAttemptId } = input
    const parentId = parent.session.id
    const exact = expectedAttemptId !== undefined
    const changed = () => attemptChanged({ role, childId })
    if (exact) {
      const { error, replay } = attachDirectReplay(parentId, input, scope, execInfo)
      if (error || replay) return error ?? replay
    }

    let known
    try {
      known = registry.lookup(childId)
    } catch (error) {
      if (exact) return changed()
      return failedResult('CHILD_LOOKUP_FAILED', `child lookup failed: ${errorMessage(error)}`, {
        role, childId, field: 'childId',
        nextAction: 'Child ownership could not be verified; inspect the registry and retry only after the child is readable.',
      })
    }
    let interrupted
    if (known === undefined && intent === 'continue' && !input.recovery) {
      interrupted = await inspectInterrupted(parent, childId, signal, expectedAttemptId ?? execInfo.resumeFromAttemptId)
      if (interrupted?.childId === childId) known = interrupted
      else if (exact || execInfo.resumeFromAttemptId !== undefined) return changed()
    }
    if (known === null || known === undefined || typeof known !== 'object') {
      if (exact) return changed()
      return failedResult('CHILD_NOT_FOUND', `child ${JSON.stringify(childId)} is not registered; start a new full task instead`, {
        role, childId, field: 'childId',
        nextAction: 'Use the childId returned by the original dispatch, or use intent "spawn" for a new child.',
      })
    }
    if (known.parentId !== parentId) {
      if (exact) return changed()
      return failedResult('CHILD_PARENT_MISMATCH', 'child belongs to another parent session; cross-parent continuation is refused; start a new full task instead', {
        role, childId, field: 'childId',
        nextAction: 'Use a childId created by this same parent session, or use intent "spawn" for a new child.',
      })
    }
    if (known.role !== role) {
      if (exact) return changed()
      return failedResult('CHILD_ROLE_MISMATCH', `child is registered to role ${JSON.stringify(known.role)}, not ${JSON.stringify(role)}; start a new full task instead`, {
        role, childId, field: 'role',
        nextAction: 'Pass the role this child was created with, or use intent "spawn" for a new child.',
      })
    }
    if (!ROLE_IDS.includes(role)) {
      return failedResult('UNKNOWN_ROLE', 'the ordinary ' + SLIM_AUTO_ORCHESTRATOR_TOOL_NAME + ' cannot append to or continue a council seat, synthesizer, or unsupported child role; no message was queued and no run was started', {
        role, childId, field: 'childId',
        nextAction: 'Let the existing council finish, or use the explicit council entry for a separate authorized review. Use ' + SLIM_AUTO_ORCHESTRATOR_TOOL_NAME + ' only for ordinary expert children.',
      })
    }
    let knownSelection
    if (known.selection !== undefined) {
      knownSelection = readSelection(known.selection)
      if (knownSelection === undefined) {
        return failedResult('CHILD_ROUTE_UNVERIFIABLE', 'the child route record is unusable; start a new full task instead', {
          role, childId, field: 'childId',
          nextAction: 'Start a new full task with intent "spawn"; this child route cannot be verified.',
        })
      }
    }

    let identity
    try {
      identity = typeof registry.identityOf === 'function' ? registry.identityOf(childId) : undefined
    } catch {
      identity = undefined
    }
    const taskId = isNonEmptyString(identity?.taskId) ? identity.taskId : known.taskId

    let activeTaskId
    let activeTaskVerified = false
    try {
      if (typeof registry.activeTaskIdOf === 'function') {
        activeTaskId = registry.activeTaskIdOf(childId)
        activeTaskVerified = true
      } else {
        activeTaskId = undefined
      }
    } catch {
      activeTaskId = undefined
    }

    const willSteer = intent === 'append' || (intent !== 'continue' && activeTaskId !== undefined)
    const childInput = { ...input, parent, parentId, known, taskId, activeTaskId, activeTaskVerified }
    const current = interrupted ? interrupted.current : () => !signal.aborted && childClaimIsCurrent(childInput)
      && (!input.recovery || recoveryOwnerIsCurrent(input.recovery))
    const appendCurrent = !exact || !willSteer || appendAttemptIsCurrent(childInput)
    const attached = attachDirectReplay(parentId, input, scope, execInfo, willSteer ? taskId : undefined,
      'steer', appendCurrent ? activeTaskId : undefined)
    if (attached.error !== undefined) return attached.error
    if (attached.replay !== undefined) return attached.replay

    if (willSteer) {
      let result
      try {
        result = appendCurrent ? steerActiveChild(childInput) : changed()
        return result
      } finally {
        finishReplayRecord(attached.record, result)
      }
    }

    const pending = pendingRecoveries.get(childId)
    if (!input.recovery && replaceMessageId === undefined && pending?.parent === parent && pending.known === known
      && (!exact || pending.attemptId === expectedAttemptId)
      && (execInfo.resumeFromAttemptId === undefined || pending.attemptId === execInfo.resumeFromAttemptId)) {
      pending.cancel('manual')
    }

    if (exact) {
      const rejectEarly = () => {
        const rejected = attachDirectReplay(parentId, input, scope, execInfo, taskId, 'continue')
        if (rejected.error || rejected.replay) return rejected.error ?? rejected.replay
        const result = changed()
        finishReplayRecord(rejected.record, result)
        return result
      }
      if (!current()) return rejectEarly()
      let snapshot
      try {
        snapshot = await ledger?.inspectTask?.(taskId)
      } catch {
        return rejectEarly()
      }
      const attempt = snapshot?.ok === true && snapshot.found === true && snapshot.task?.taskId === taskId
        ? logicalTaskAttempt(snapshot.task.attempts) : undefined
      if (attempt?.attemptId !== expectedAttemptId || attempt.parentId !== parentId
        || attempt.childId !== childId || attempt.role !== role
        || (input.recovery && (known !== input.recovery.known || attempt !== snapshot.task.attempts.at(-1)
          || attempt.state !== 'failed' || attempt.resumableFailure !== true))
        || (!interrupted && !['succeeded', 'failed', 'cancelled'].includes(attempt.state)) || !current()) return rejectEarly()
    }

    if (intent === 'continue') {
      if (!activeTaskVerified) {
        return failedResult(
          'CHILD_RUN_STATE_CHANGED',
          `the dispatcher could not verify whether child ${JSON.stringify(childId)} has an active execution run for intent "continue"; nothing was sent and no continuation was started`,
          {
            role, childId, taskId, reason: 'run-state-unverified', field: 'childId',
            nextAction: 'The run state could not be verified; inspect the child before retrying intent "continue".',
          },
        )
      }
      if (activeTaskId !== undefined) {
        return failedResult(
          'CHILD_RUN_STATE_CHANGED',
          `child ${JSON.stringify(childId)} still owns an active execution run, so intent "continue" refuses to steer it or start another run; use intent "append" for a next-step update while it runs, or wait for it to settle`,
          {
            role, childId, taskId, reason: 'child-active', field: 'childId',
            nextAction: 'Child is still running: use intent "append" for a next-step update while it runs, or wait for it to finish before continuing.',
          },
        )
      }
    }

    const checkLive = intent === 'continue' || execInfo.resumeFromAttemptId !== undefined
      || typeof serviceOf(ctx, 'agents')?.get === 'function'
    if (checkLive && !interrupted && replaceMessageId === undefined) {
      let live = intent === 'continue' ? verifyResumeIdentity(parentId, childId, known, signal, input.recovery)
        : verifyIdleLiveChild(parentId, childId, known, true)
      if (typeof live.then === 'function') live = await live
      if (signal.aborted) return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
      if (live.error !== undefined) {
        if (input.recovery) return changed()
        return failedResult(live.error.code, live.error.message, {
          role,
          childId,
          taskId,
          reason: live.error.reason,
          field: 'childId',
          nextAction: live.error.nextAction,
        })
      }
    }

    if (intent === undefined && replaceMessageId !== undefined) {
      return failedResult(
        'CHILD_STEER_REPLACE_CONFLICT',
        `child ${JSON.stringify(childId)} has no active task, so pending steer update ${JSON.stringify(replaceMessageId)} cannot be replaced; nothing was queued and a replaceMessageId request is never reinterpreted as a continuation`,
        {
          role, childId, taskId, reason: 'replace-target-not-active', replaceMessageId,
          field: 'replaceMessageId',
          nextAction: 'Omit replaceMessageId and retry with a new increment after the child is verified idle, or start a new full task.',
        },
      )
    }

    emitPhase({ taskId, stage: 'continue', state: 'preflight' }, execInfo)
    const services = servicesFor(true)
    if (services.error) return { ...services.error, role, childId }
    if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }

    let config
    try {
      config = effectiveConfigFor(store, parentId)
    } catch (error) {
      return failedResult('CONFIG_UNAVAILABLE', `configuration could not be read: ${errorMessage(error)}`, { role, childId })
    }
    let routes
    try {
      routes = roleRoutes(config, role, parent.model.current())
    } catch (error) {
      return failedResult(
        errorCode(error) ?? 'ROLE_ROUTE_UNAVAILABLE',
        `${errorMessage(error)}; start a new full task instead`,
        { role, childId },
      )
    }
    if (!Array.isArray(routes) || routes.length === 0) {
      return failedResult('ROLE_ROUTE_UNAVAILABLE', `no model route is configured for role ${JSON.stringify(role)}; start a new full task instead`, { role, childId })
    }
    routes = routes.slice(0, MAX_ATTEMPTS)
    const customPrompt = roleCustomPrompt(config, role)

    const revision = revisionOf(store, config)
    const requestId = requestIdOf(parentId, execInfo, 'continue')

    if (!exact || input.recovery || interrupted) {
      const capacity = continuationCapacity(services.subagents, parent, parentId, input.recovery)
      if (!capacity.ok) {
        emitGate(taskId, revision, capacity.reason)
        return capacityFailure(capacity, { role, childId, taskId })
      }
    }

    const { record, error, replay } = attachDirectReplay(parentId, input, scope, execInfo, taskId, 'continue')
    if (error || replay) return error ?? replay
    let guarded
    let result
    const resumeFromAttemptId = interrupted?.attemptId ?? execInfo.resumeFromAttemptId
    const resumeFields = resumeFromAttemptId === undefined ? {} : {
      resumeFromAttemptId, resumeChildId: childId, ...(interrupted && !interrupted.failureClass ? { resumeInterrupted: true } : {}),
    }
    try {
      if (exact && !interrupted) {
        const verifyCurrent = () => current() && verifyIdleLiveChild(parentId, childId, known, true).error === undefined
        const begun = await ledgerBegin(ledger, {
          taskId, requestId, parentId, role, revision, scopeKeys: [], stage: 'continue', continuation: true,
          continuationChildId: childId, expectedAttemptId, verifyCurrent,
          ...resumeFields,
        })
        if (!begun.ok) {
          result = begun.reason === 'attempt-changed' ? changed() : gateFailure(begun.reason, { role, childId, taskId })
          return result
        }
        guarded = { begun, current: verifyCurrent, admitted: false }
      }
      result = await attemptContinue({
        parent,
        parentId,
        role,
        prompt,
        childId,
        knownSelection,
        scope,
        routes,
        subagents: services.subagents,
        llm: services.llm,
        config,
        customPrompt,
        signal,
        taskId,
        requestId,
        revision,
        execInfo,
        verifiedChild: known,
        interrupted,
        resumeFields,
        checkLive,
        tracking: input.recovery?.tracking ?? record,
        recovery: input.recovery,
        guarded,
      })
    } catch (error) {
      result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, childId, taskId })
    } finally {
      if (guarded !== undefined && !guarded.admitted) {
        await ledgerObserve(ledger, {
          taskId, attemptId: guarded.begun.attemptId, revision, state: 'failed', noSend: true, reason: 'continuation-not-sent',
        })
      }
      // A fast child can settle before attemptContinue returns its receipt.
      if (!record?.finished && !activeTaskIds.has(record?.lockId)) {
        if (exact) finishReplayRecord(record, result)
        else dropReplayRecord(record)
      }
    }
    return result
  }

  function dependenciesReady({ dependsOn, verifyDependencies }, parentId) {
    try {
      return ledger?.checkDependencies?.(dependsOn, parentId, verifyDependencies) === true
    } catch {
      return false
    }
  }

  async function inspectSource(parentId, field, reference) {
    const { taskId, attemptId } = reference
    try {
      const snapshot = await ledger?.inspectTask?.(taskId)
      if (snapshot?.ok !== true || snapshot.found !== true || snapshot.task.taskId !== taskId) return
      const attempt = snapshot.task.attempts.find(item => item.attemptId === attemptId)
      if (attempt?.parentId !== parentId || attempt.noSend || !isNonEmptyString(attempt.childId) || !isNonEmptyString(attempt.role)) return
      const failed = attempt.state === 'failed' && attempt.verifiedFailure === true
      if (!failed && !(field === 'handoff' && attempt.state === 'succeeded')) return
      const identity = field === 'handoff' ? registry.identityOf(attempt.childId) : undefined
      const previous = settledScopes.get(identity)
      return { field, taskId, attemptId, childId: attempt.childId, role: attempt.role, identity, note: sourceNote(field, reference),
        before: previous?.attemptId === attemptId ? previous.before : undefined }
    } catch {}
  }

  async function executeInner(parent, args, signal, execInfo, internal = {}) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return failedResult('INVALID_ARGUMENT', 'args must be an object')
    }
    if (parent === null || typeof parent !== 'object'
      || parent.session === null || typeof parent.session !== 'object'
      || !isNonEmptyString(parent.session.id)
      || parent.model === null || typeof parent.model !== 'object'
      || typeof parent.model.current !== 'function') {
      return failedResult('INVALID_PARENT', 'execute requires the live parent Agent with session.id and model.current()')
    }
    const intent = args.intent
    const [sourceField, conflict] = ['failureSource', 'handoff'].filter(field => Object.hasOwn(args, field))
    if (sourceField) {
      const reference = parseTaskSource(args[sourceField], sourceField)
      if (conflict || !reference || (intent !== undefined && intent !== 'spawn')
        || ['childId', 'pipeline', 'replaceMessageId', 'expectedAttemptId'].some(key => key in args)) {
        return invalidArgument('Use one exact failureSource or handoff only on an ordinary first spawn.', sourceField,
          'Supply {taskId, attemptId} and optionally summary for handoff. Omit childId, pipeline, replaceMessageId and expectedAttemptId.')
      }
      args = { ...args, [sourceField]: reference }
    }
    if (intent === 'cancel') return cancelChild(parent, args, signal, execInfo)
    if (intent !== undefined && intent !== 'spawn' && intent !== 'append' && intent !== 'continue') {
      return invalidArgument(
        'intent must be "spawn", "append", "continue", or "cancel" when supplied',
        'intent',
        'Omit intent for legacy auto-routing, or use "spawn", "append", "continue", or "cancel".',
      )
    }
    if (args.expectedAttemptId !== undefined
      && ((intent !== 'append' && intent !== 'continue') || !isAttemptId(args.expectedAttemptId))) {
      return invalidArgument('expectedAttemptId requires an exact attempt ID (aN) and intent "append" or "continue"',
        'expectedAttemptId', 'Use the exact attemptId read from the original task, or omit expectedAttemptId.')
    }
    let dependsOn
    if (args.dependsOn !== undefined) {
      dependsOn = parseTaskDependencies(args.dependsOn)
      if (dependsOn === undefined || args.childId !== undefined || args.pipeline !== undefined
        || (intent !== undefined && intent !== 'spawn')) {
        return invalidArgument('dependsOn requires 1–8 distinct {taskId, attemptId} prerequisites and a new ordinary spawn',
          'dependsOn', 'Use exact current prerequisite IDs and omit childId and pipeline, or omit dependsOn.')
      }
    }
    if (args.inheritContext === true) {
      return failedResult('INHERIT_CONTEXT_UNSUPPORTED', 'inheritContext is not supported: pass a complete self-contained task; no conversation history is copied', {
        field: 'inheritContext',
        nextAction: 'Omit inheritContext and put the needed context in a complete self-contained prompt.',
      })
    }
    if (args.description !== undefined && typeof args.description !== 'string') {
      return invalidArgument('description must be a string when supplied', 'description', 'Provide a string description or omit description.')
    }
    let scope
    if (args.scope === undefined) scope = []
    else if (!Array.isArray(args.scope) || args.scope.some(item => typeof item !== 'string')) {
      return invalidArgument('scope must be an array of strings when supplied', 'scope', 'Provide an array of path strings for scope or omit scope.')
    } else scope = [...args.scope]
    if (args.childId !== undefined && !isNonEmptyString(args.childId)) {
      return invalidArgument(
        'childId must be a non-empty string when supplied',
        'childId',
        'Provide the non-empty childId returned by the original dispatch, or omit childId to spawn a new task.',
      )
    }
    if (args.replaceMessageId !== undefined && !isNonEmptyString(args.replaceMessageId)) {
      return invalidArgument(
        'replaceMessageId must be a non-empty string when supplied',
        'replaceMessageId',
        'Provide a pending running-child steer messageId, or omit replaceMessageId.',
      )
    }

    if (intent === 'spawn') {
      if (args.childId !== undefined) {
        return invalidArgument(
          'intent "spawn" cannot be combined with childId; omit childId or use intent "append" or "continue" instead',
          'childId',
          'Omit childId for intent "spawn"; use intent "append" or "continue" for an existing child.',
        )
      }
      if (args.replaceMessageId !== undefined) {
        return invalidArgument(
          'intent "spawn" cannot be combined with replaceMessageId; omit replaceMessageId',
          'replaceMessageId',
          'Omit replaceMessageId for intent "spawn"; it only applies to a running-child append.',
        )
      }
      if (args.pipeline !== undefined) {
        return invalidArgument(
          'intent "spawn" cannot be combined with pipeline; omit pipeline or omit intent to use the legacy pipeline path',
          'pipeline',
          'Omit pipeline for intent "spawn"; omit intent to use the legacy pipeline path.',
        )
      }
    } else if (intent === 'append') {
      if (args.childId === undefined) {
        return invalidArgument(
          'intent "append" requires childId naming an existing running child',
          'childId',
          'Provide the running childId for intent "append", or use intent "spawn" for a new child.',
        )
      }
      if (args.pipeline !== undefined) {
        return invalidArgument(
          'intent "append" cannot be combined with pipeline',
          'pipeline',
          'Omit pipeline for intent "append"; a pipeline cannot target a running child.',
        )
      }
    } else if (intent === 'continue') {
      if (args.childId === undefined) {
        return invalidArgument(
          'intent "continue" requires childId naming an idle existing child',
          'childId',
          'Provide the idle childId for intent "continue", or use intent "spawn" for a new child.',
        )
      }
      if (args.replaceMessageId !== undefined) {
        return invalidArgument(
          'intent "continue" cannot be combined with replaceMessageId; it never steers a pending update',
          'replaceMessageId',
          'Omit replaceMessageId for intent "continue"; it only applies to a running-child append.',
        )
      }
      if (args.pipeline !== undefined) {
        return invalidArgument(
          'intent "continue" cannot be combined with pipeline',
          'pipeline',
          'Omit pipeline for intent "continue"; a pipeline cannot continue an existing child.',
        )
      }
    } else if (args.replaceMessageId !== undefined && args.childId === undefined) {
      return invalidArgument(
        'replaceMessageId requires childId naming an active running child with a pending steer update',
        'replaceMessageId',
        'Provide the running childId that owns replaceMessageId, or omit replaceMessageId.',
      )
    }

    if (args.pipeline !== undefined) {
      if (!Array.isArray(args.pipeline) || args.pipeline.length === 0) {
        return invalidArgument(
          'pipeline must be a non-empty array of {role, prompt} stages',
          'pipeline',
          'Provide at least one pipeline stage with non-empty role and prompt strings, or omit pipeline.',
        )
      }
      const stages = []
      for (let index = 0; index < args.pipeline.length; index += 1) {
        const stage = args.pipeline[index]
        if (stage === null || typeof stage !== 'object' || Array.isArray(stage)
          || 'failureSource' in stage || 'handoff' in stage
          || !isNonEmptyString(stage.role) || !isNonEmptyString(stage.prompt)) {
          return invalidArgument(
            `pipeline stage ${index + 1} must be { role, prompt } with non-empty strings`,
            'pipeline',
            'Give every pipeline stage non-empty role and prompt strings.',
          )
        }
        stages.push({ role: stage.role, prompt: stage.prompt })
      }
      if (args.childId !== undefined) {
        return invalidArgument(
          'childId continuation cannot be combined with pipeline',
          'pipeline',
          'Omit pipeline when childId is supplied; a pipeline and an existing child are mutually exclusive.',
        )
      }
      for (let index = 0; index < stages.length; index += 1) {
        try {
          rolePrompt(stages[index].role, stages[index].prompt)
        } catch (error) {
          return failedResult(errorCode(error) ?? 'INVALID_ARGUMENT', `pipeline stage ${index + 1}: ${errorMessage(error)}`, {
            field: 'pipeline',
            nextAction: 'Give every pipeline stage a supported role and non-empty prompt.',
          })
        }
      }
      if (signal.aborted) return { status: 'aborted', ...abortInfo(signal) }
      return runPipeline(parent, stages, args, scope, signal, execInfo)
    }

    if (!isNonEmptyString(args.role)) {
      return invalidArgument('role must be a non-empty string', 'role', 'Provide a supported specialist role.')
    }
    if (!isNonEmptyString(args.prompt)) {
      return invalidArgument(
        args.childId === undefined
          ? 'prompt must be a non-empty complete task'
          : 'prompt must be a non-empty increment for the existing child',
        'prompt',
        args.childId === undefined
          ? 'Provide a non-empty complete task in prompt.'
          : 'Provide a non-empty increment for the existing child in prompt.',
      )
    }

    if (args.childId !== undefined) {
      if (signal.aborted) return { status: 'aborted', role: args.role, childId: args.childId, ...abortInfo(signal) }
      return continueChild(parent, {
        role: args.role,
        prompt: args.prompt,
        childId: args.childId,
        expectedAttemptId: args.expectedAttemptId,
        ...(args.replaceMessageId === undefined ? {} : { replaceMessageId: args.replaceMessageId }),
        intent,
        scope,
        signal,
        execInfo,
      })
    }
    const parentSession = parent.session
    const parentId = parentSession.id
    const attached = attachDirectReplay(parentId, dependsOn === undefined ? args : { ...args, dependsOn }, scope, execInfo)
    if (attached.error !== undefined) return attached.error
    if (attached.replay !== undefined) return attached.replay
    const tracking = attached.record
    if (signal.aborted) {
      const requestId = requestIdOf(parentId, execInfo, 'spawn')
      const taskId = logicalTaskIdOf(parentId, requestId, 'spawn', args.role)
      emitProgress(parentId, taskId, args.role, 'cancelled', 'aborted')
      const result = { status: 'aborted', role: args.role, ...abortInfo(signal) }
      finishReplayRecord(tracking, result)
      return result
    }
    let result
    try {
      const dependencies = dependsOn === undefined ? undefined : {
        dependsOn, verifyDependencies: dependency => inSameIdleProject(parent, parentId, dependency)
          && (execInfo.verifyDependency === undefined || execInfo.verifyDependency(dependency) === true),
      }
      if (dependencies !== undefined && !dependenciesReady(dependencies, parentId)) {
        result = dependencyNotReady(args.role)
        return result
      }
      const source = sourceField && await inspectSource(parentId, sourceField, args[sourceField])
      const admissionError = () => {
        if (dependencies && !dependenciesReady(dependencies, parentId)) return dependencyNotReady(args.role)
        let message = 'The source attempt could not be verified. No child was started.'
        try {
          if (parent.session === parentSession && parentSession.id === parentId) {
            if (!sourceField || source?.field === 'failureSource') return
            if (source) {
              message = 'The source attempt was verified, but we could not confirm that the original child is idle in the same project. No child was started.'
              if (registry.identityOf(source.childId) === source.identity && inSameIdleProject(parent, parentId, source)) return
            }
          }
        } catch {}
        if (!sourceField) return failedResult('INVALID_PARENT', 'The parent session changed before dispatch.', { reason: 'parent-changed' })
        return failedResult('SOURCE_UNVERIFIED', message, { field: sourceField, reason: 'source-unverified' })
      }
      if (sourceField) {
        result = admissionError()
        if (result) return result
      }
      result = await runSpawnStage(parent, {
        role: args.role,
        taskText: args.prompt,
        description: args.description,
        scope,
        signal,
        stage: 'spawn',
        execInfo,
        tracking,
        dependencies, admissionError, source,
        ...(execInfo.background === true
          ? {
            background: true,
            backgroundWaitMs: execInfo.backgroundWaitMs,
            ...(execInfo.requireConfirmedStart === true ? { requireConfirmedStart: true } : {}),
            trackBackground: internal?.trackBackground,
          }
          : {}),
      })
    } catch (error) {
      result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role: args.role })
    } finally {
      finishReplayRecord(tracking, result)
    }
    if (result.status === 'accepted' || result.status === 'completed' || result.status === 'failed') {
      const review = runningTaskReview(parent, result.childId)
      if (review) return { ...result, message: result.message ? `${result.message} ${review}` : review }
    }
    return result
  }

  function execute(parent, args, signal, execInfo) {
    if (disposed) {
      return Promise.resolve(failedResult('DISPATCHER_DISPOSED', 'dispatcher has been disposed'))
    }
    let linked
    try {
      linked = linkSignal(signal, 'DISPATCH_ABORTED', 'dispatch was aborted')
    } catch (error) {
      return Promise.resolve(failedResult('INVALID_ARGUMENT', errorMessage(error)))
    }
    const entry = { controller: linked.controller, done: undefined, backgrounds: new Set() }
    const trackBackground = (job) => {
      let tracked
      try {
        tracked = Promise.resolve(job).then(() => undefined, () => undefined)
      } catch {
        return undefined
      }
      entry.backgrounds.add(tracked)
      void tracked.then(() => { entry.backgrounds.delete(tracked) })
      return tracked
    }
    const info = execInfoOf(execInfo)
    const sessionId = parentSessionIdOf(parent)
    if (sessionId !== undefined) info.sessionId = sessionId
    if (info.toolStep !== undefined) {
      const step = directStepIdentityOf(parent, info.toolStep)
      if (typeof step === 'number') {
        info.stepSeq = step
        info.stepIdentity = `seq:${step}`
      } else if (step !== undefined) {
        info.stepIdentity = step
      }
    }
    const publicDone = (async () => {
      try {
        const result = await executeInner(parent, args, linked.controller.signal, info, { trackBackground })
        emitReturnedPhase(args, result, info)
        return result
      } catch (error) {
        const result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error))
        emitReturnedPhase(args, result, info)
        return result
      } finally {
        try {
          linked.detach()
        } catch {
        }
      }
    })()
    entry.done = (async () => {
      const result = await publicDone
      while (entry.backgrounds.size > 0) {
        await Promise.allSettled([...entry.backgrounds])
      }
      return result
    })()
    active.add(entry)
    void entry.done.then(() => {
      active.delete(entry)
    })
    return publicDone
  }

  function drainPending() {
    const waits = []
    for (const observation of [...pendingContinuations]) {
      try {
        observation.dispose()
      } catch {
      }
    }
    for (const retention of [...pendingRetentions]) {
      try {
        const result = retention.dispose()
        if (result !== undefined) waits.push(Promise.resolve(result).catch(() => {}))
      } catch {
      }
    }
    return waits
  }

  function dispose() {
    if (shutdown !== undefined) return shutdown
    disposed = true
    backgroundResults = new WeakMap()
    activeRuns.clear()
    try { offProjectChanges?.() } catch {}
    clearPendingSteers()
    const pending = [...active]
    const waits = drainPending()
    for (const entry of pending) {
      try {
        entry.controller.abort(dispatchError('DISPATCHER_DISPOSED', 'dispatcher was disposed'))
      } catch {
      }
    }
    cancelAllCapacityWaiters()
    shutdown = (async () => {
      await Promise.allSettled(pending.map(entry => entry.done))
      waits.push(...drainPending())
      await Promise.allSettled(waits)
      const remaining = drainPending()
      if (remaining.length > 0) await Promise.allSettled(remaining)
      disposeComplete = true
      clearCapacityResources()
      replayRecords.clear()
      terminalReplayKeys.length = 0
      return undefined
    })()
    return shutdown
  }

  return { execute, inspectInterrupted, verifyResumeIdentity, readBackgroundResult, acknowledgeSteer, runningTaskReview, isRecoveryPending, inSameIdleProject, dispose }
}
