import { createHash, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { summarizeTask } from './auto.js'
import { createBackgroundResults } from './background-results.js'
import { createTaskNotifications } from './task-notifications.js'
import { reviewLabel } from './running-task-review.js'
import { getProgressTracker } from './progress.js'
import { isCommittedMessage, matchesMessageEvent, messageIdentity } from './message-receipts.js'
import { createChildObservation } from './child-observation.js'
import { createContinuationObservation } from './continuation-observation.js'
import {
  AMBIGUOUS_DELIVERY, SPAWN_PROVIDER, combinedStopReason,
  readSelection, targetOutput, verifiedFirstMessage,
} from './observation-evidence.js'
import { unsafeChildTitle } from './child-title.js'
import { classifyDelivery } from './completion.js'
import {
  BACKGROUND_ACCEPTED_MESSAGE, BACKGROUND_FINAL_TEXT_LIMIT, boundAgentReport, invalidArgument, invalidCancelArguments,
} from './dispatch-protocol.js'
import { createContinuationLedger, ledgerObserve, persistLedgerFact } from './dispatch-ledger.js'
import { createDispatchRecovery } from './dispatch-recovery.js'
import { cancelReloadHandoff, watchWriterStop } from './reload-recovery.js'
import { resolveEffort } from './effort.js'
import { classifyFailure, recoveryDelayMs } from './failure-evidence.js'
import { allowsRouteFallback, allowsSameChildRecovery, continuationRoutes, writeRetrySafety } from './recovery-eligibility.js'
import {
  interruptedEvidence, interruptedScope, recoveryBinding, recoveryFailure, RECOVERY_STOP_ACTION,
  refreshLiveMetadata, storedMetadataTail, storedRecoveryTail, verifiedContinuationFailure,
} from './interrupted-recovery.js'
import { activeSchemeOf } from './normalize-config.js'
import { makeCwd, resolvePhysicalPath } from './path-identity.js'
import { containProgressObserver } from './progress-observer.js'
import { SLIM_AUTO_ORCHESTRATOR_TOOL_NAME } from './tool-names.js'
import { serviceOf } from './ptc-surface.js'
import { READ_ONLY_ROLES, ROLE_IDS, declaredScopeGuidance, roleGuidance, rolePrompt, roleRoutes, withChildPermissionTableGuidance } from './roles.js'
import {
  logicalTaskAttempt, parseTaskDependencies, parseTaskSource, stableTaskId,
  VERIFIED_CHILD_FAILURE, VERIFIED_CONTINUATION_FAILURE, VERIFIED_INTERRUPTED_FAILURE,
  VERIFIED_MULTITURN_FAILURE, VERIFIED_NOT_COMPLETED, VERIFIED_RESUMABLE_CONTINUATION,
} from './task-ledger.js'
import {
  abortInfo,
  isAttemptId,
  codedError as dispatchError,
  errorCode,
  errorMessage,
  failedResult,
  isNonArrayObject as isPlainObject,
  isNonEmptyString,
  linkSignal,
  PIPELINE_PREVIOUS_RESULT_LIMIT,
  RUNTIME_REASONS,
  safeReasonCode,
  shortReason,
} from './runtime-contract.js'
import { capacityFailure, capacityStatus, createSpawnCapacity } from './spawn-capacity.js'
import { characterEnd } from './text-boundary.js'
import { scopeRereadHint, snapshotScopeFiles } from './workspace-status.js'
import {
  awaitActivation, DEFAULT_ACTIVATION_GRACE_MS, waitBounded,
  confirmedNotDeliveredCode,
  confirmedNotStartedCode,
  discardActivation,
  holdUnconfirmedChild,
  inspectActivationHandle,
  isChildLifecycleEvent,
  isNonModelStartRejection,
  isTerminalStopReason,
  observedChildStart,
  stopActivation,
  verifyChildTerminalEvidence,
} from './child-lifecycle.js'

export { BACKGROUND_ACCEPTED_MESSAGE, BACKGROUND_FINAL_TEXT_LIMIT, invalidCancelArguments }

const MAX_ATTEMPTS = 4
const MAX_REPLAY_RECORDS = 256
const MAX_PENDING_STEERS = 256
const UNCONFIRMED_STEER_RETENTION_MS = 5 * 60 * 1000
const DURABLE_ATTEMPT_STATES = new Set([
  'planned', 'admitted', 'dispatched', 'running', 'succeeded', 'failed', 'cancelled', 'unreconciled',
])
const PREVIOUS_RESULT_PREFIX = 'Previous stage result (use it as input only; do not repeat that work):'
const PREVIOUS_RESULT_TRUNCATED = '\n\n[previous stage result truncated]'
const EMPTY_COMPLETION_MESSAGE = 'The child completed without a deliverable. Check existing artifacts and tool results; resume only unfinished work. Do not repeat writes.'
const AMBIGUOUS_DELIVERY_ACTION = 'Do not replay the request or start an automatic fallback. Check the child’s recorded actions and verify whether the provider received the request before any new attempt.'
const RECOVERY_CAPACITY_ACTION = 'When capacity returns, check slim_auto_task_status and prior effects. If available, use slim_auto_resume with the same childId for only the remaining increment. Do not replay the task.'
const RELOAD_RECOVERY_PROMPT = 'The previous plugin generation was reloaded and interrupted this run. This was not a user cancellation. Check the existing conversation, workspace, and tool results, then continue the original task from where it stopped. Do not repeat completed writes or other side effects.'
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

function recoveryIdentityFailure(error, identity) {
  if (error?.reason === 'child-not-idle' || error?.reason === 'child-active') return recoveryFailure('child-active', identity)
  return recoveryFailure(error?.reason, identity) ?? recoveryFailure('owner-unverified', identity)
}

function recoveryRefusal(result, identity) {
  const failure = recoveryRefusalDetails(result, identity)
  if (result.effortRollbackFailed) {
    failure.effortRollbackFailed = true
    failure.message += ' The previous selection could not be restored.'
  }
  return failure
}

function recoveryRefusalDetails(result, identity) {
  const proof = recoveryFailure(result.reason, identity)
  if (proof) return proof
  if (result.code === 'CHILD_RUN_STATE_CHANGED') return recoveryIdentityFailure(result, identity)
  if (result.code === 'CHILD_CONTINUATION_UNAVAILABLE' && result.reason === 'not-delivered') {
    return { ...result, ...identity }
  }
  if (result.code === 'ROLE_ROUTE_UNAVAILABLE' || ROUTE_FAILURE_REASONS.has(result.code)) return recoveryFailure('route-unavailable', identity)
  if (result.code === 'SCOPE_CONFLICT') return recoveryFailure('scope-conflict', identity)
  if (result.code === 'CAPACITY_WAIT_TIMEOUT' || result.code === 'CAPACITY_QUEUE_FULL') {
    return failedResult('NO_CAPACITY', 'No activation slot was available; the continuation was not sent.', {
      ...identity, reason: 'no-capacity', causeCode: result.code, nextAction: RECOVERY_CAPACITY_ACTION,
      ...(result.timedOut ? { timedOut: true, waitedMs: result.waitedMs } : {}),
    })
  }
  // Dispatch gates have their own codes and retry advice. Preserve the code,
  // not the advice to spawn or the raw error returned by a host service.
  const code = safeReasonCode(result.code) ?? 'DISPATCH_FAILED'
  const reason = safeReasonCode(result.reason) ?? code.toLowerCase().replaceAll('_', '-')
  const nextAction = code === 'NO_CAPACITY' && result.reason === 'no-capacity' && !result.effortRollbackFailed
    ? RECOVERY_CAPACITY_ACTION : RECOVERY_STOP_ACTION
  return failedResult(code, `The continuation was refused (${reason}).`, { ...identity, reason, nextAction })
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

function truncatePrevious(text) {
  const end = characterEnd(text, PIPELINE_PREVIOUS_RESULT_LIMIT)
  return end === text.length ? text : `${text.slice(0, end)}${PREVIOUS_RESULT_TRUNCATED}`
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

const OPEN_CHILD_CONVERSATION = 'For the original answer, open the child conversation identified above.'

function boundBackgroundFinalText(text, taskId) {
  const { text: preview, truncated, originalLength } = boundAgentReport(text)
  if (!truncated) return preview
  const omitted = originalLength - BACKGROUND_FINAL_TEXT_LIMIT
  const args = `{intent:"result",taskId:${JSON.stringify(taskId)}}`
  const recovery = taskId === undefined
    ? OPEN_CHILD_CONVERSATION
    : `Only via a currently verified route, read the original answer without another model turn (read-only): call ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} with ${args}.`
      + ` Only in PTC, inspect the unmodified return: inspect(await tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}(${args})).`
      + ` Only if nextOffset is present, repeat with offset: nextOffset. If the result is unavailable, open the child conversation identified above; do not re-dispatch.`
  return `${preview}\n\n[Background completion notice: final text truncated; omitted ${omitted} of ${originalLength} Unicode code points. This is not the complete result. ${recovery}]`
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
    if (result?.nextAction === RECOVERY_STOP_ACTION || result?.nextAction === RECOVERY_CAPACITY_ACTION) {
      lines.push(`Reason: ${result.reason}`, `Next action: ${result.nextAction}`)
    }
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

function checkAttempt({ taskId, attemptId }) {
  return `Check slim_auto_task_status once with ${JSON.stringify({ id: taskId, attemptId })}.`
}

function reloadRecoveryFailureNotice(handoff, result) {
  return {
    role: 'user',
    content: [{ type: 'text', text: [
      'Background delegation was interrupted by a plugin reload and could not be resumed automatically.',
      `Role: ${handoff.role}`,
      `Child: ${handoff.childId}`,
      `Task: ${handoff.taskId}`,
      `Attempt: ${handoff.attemptId}`,
      `Code: ${result.code}`,
      `Reason: ${result.reason}`,
      `Message: ${result.message}`,
      `Next action: ${result.nextAction}`,
      checkAttempt(handoff),
    ].join('\n') }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: `Background subagent ${handoff.role} was interrupted by a plugin reload and automatic recovery failed.`,
      stopReason: 'aborted',
      senderSessionId: handoff.childId,
    },
  }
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

const RECOVERY_PENDING_MESSAGE = 'The first run failed. One same-child recovery is pending after a provider delay. This is not a completion; do not re-dispatch. If needed, check slim_auto_task_status once with this taskId.'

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

function terminalStopReasonOf(result) {
  try {
    const reason = result !== null && typeof result === 'object' ? result.stopReason : undefined
    return isTerminalStopReason(reason) ? reason : undefined
  } catch {
    return undefined
  }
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
  const notifyDiagnostic = containProgressObserver(recordEvent)
  const notifyProgress = containProgressObserver(onProgress)
  const notifyMessageProgress = containProgressObserver(onMessageProgress)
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
  let reloadHandoffs = []
  const disposeReason = dispatchError('DISPATCHER_DISPOSED', 'dispatcher was disposed')

  function confirmStopped(run) {
    run.stopped = true
    registry.confirmWriterStopped?.(run.lockId, run.childId)
  }

  // The accepted receipt controls automatic handoff, not the cause of a stop.
  function requestedReloadStop(run, signal, started) {
    return signal.reason === disposeReason && started && !run.requested && !run.multipleTurns
      && (!run.abortCause || run.abortCause === 'parent' || run.abortCause === 'disposed')
  }

  function recordReloadStop(run, result, recorded, stage) {
    run.reloadInterrupted = recorded
    run.reloadRecordFailed = !recorded
    result.nextAction = stage === 'spawn'
      ? 'Plugin reload interrupted this run. Check slim_auto_task_status and prior effects; resume only if available. Do not repeat completed work.'
      : 'Plugin reload interrupted this pipeline. No stage was replayed. Check the existing work before continuing.'
  }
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
  function withDeliveryNotice(result, terminal = result) {
    const completion = verifiedTerminalResults.get(terminal)
    return completion?.normalCompletion && completion.deliveryKind === 'unknown'
      ? { ...result, message: 'Execution completed, but no result text could be reliably attributed to this task.' }
      : result
  }
  const backgroundResults = createBackgroundResults(registry)
  const notifications = createTaskNotifications(ctx, ledger)

  const steerRecords = new Map()
  const pendingSteers = new Map()
  let steerWatchDisposers = []
  let steerWatchListening = false

  const spawnCapacity = createSpawnCapacity(ctx, {
    capacityWaitMs: options?.capacityWaitMs,
    maxCapacityQueue: options?.maxCapacityQueue ?? options?.capacityQueueLimit,
    emitGate, emitProgress,
  })

  // Registry identities survive continuation, but not a new claim or dispatcher.
  const cancellationHistory = new WeakMap()
  const activeRuns = new Map()
  const reloadRuns = new Set()
  const pendingRecoveries = createDispatchRecovery(ctx, registry)
  // A successful resume replaces the claim; a proven no-send restores it.
  const failedTurns = new WeakMap()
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
      if (run.continuation) {
        run.startSeq = run.session.seq
        // The child's header can still point at the parent's original directory.
        run.workingCwd = localWorkingCwd(run.child, run.session)?.path
      }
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
    if (!claim && !signal.aborted && isNonEmptyString(execInfo.callId) && serviceOf(ctx, 'agents')?.get?.(parentId) === parent) {
      const waiting = cancelReloadHandoff(ctx, parentId, childId, role)
      if (waiting) return { status: 'aborted', intent: 'cancel', code: 'RECOVERY_CANCELLED', childId, role,
        taskId: waiting.taskId, attemptId: waiting.attemptId,
        message: 'Pending reload continuation cancelled before reclaiming the child. Existing work was not rolled back.' }
    }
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
    const permit = spawnCapacity.find({ id: childId, parentSessionId: parentId })
    if ((run.continuation ? permit !== undefined : permit?.runId !== run.runId) || !current()) return refused()
    const cancelling = spawnCapacity.trackCancellation(permit, run, subagents, parent, parentId)
    if (run.continuation) run.permit = cancelling
    run.requested = true
    try {
      interrupt.call(subagents, childId, { kind: 'ancestor', agent: parent })
    } catch {
      return failedResult('INTERRUPT_UNCONFIRMED', 'The host interrupt could not be confirmed. Wait for the matching end; do not resend.', { childId, role, taskId: run.taskId })
    }
    return { status: 'pending', intent: 'cancel', childId, role, taskId: run.taskId, attemptId: run.attemptId,
      message: 'Interrupt requested, not confirmed. Wait for verified settlement; existing writes are not rolled back.' }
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
    notifyDiagnostic?.({ ...fields, at: Date.now() })
  }

  function emitGate(taskId, revision, reason) {
    emitDiagnostic({ type: 'dispatch.gated', taskId, revision, reason })
  }

  function emitProgress(parentId, taskId, role, stage, reasonCode, attempt) {
    if (!notifyProgress) return
    if (!isNonEmptyString(parentId) || !isNonEmptyString(taskId) || !ROLE_IDS.includes(role)) return
    const event = { parentId, taskId, role, stage }
    if (reasonCode !== undefined) event.reasonCode = reasonCode
    if (attempt !== undefined) {
      if (!Number.isSafeInteger(attempt) || attempt < 1) return
      event.attempt = attempt
    }
    notifyProgress(event)
  }

  function emitMessageProgress(record, state) {
    notifyMessageProgress?.({
      parentId: record.parentId,
      taskId: record.taskId,
      childId: record.childId,
      messageId: record.messageId,
      ...(record.run === undefined ? {} : { direction: 'to-child', attemptId: record.run.attemptId }),
      state,
      at: Date.now(),
    })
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
      ...(fields.failureStage === undefined ? {} : { failureStage: fields.failureStage }),
    }
    emitDiagnostic(event)
  }

  function emitReturnedPhase(args, result, execInfo) {
    if (args?.intent === 'cancel') return
    if (result === null || typeof result !== 'object') return
    if (result.status === 'duplicate') return
    // A rejected handoff has no task of its own. Attribute only the diagnostic to the completed stage.
    const handoff = result.taskId === undefined && result.status === 'failed'
      && (result.code === 'RESULT_UNVERIFIED' || result.code === 'EMPTY_COMPLETION')
      && result.stages?.at(-1)?.status === 'completed'
    const identity = handoff ? result.stages.at(-1) : result
    if (!isNonEmptyString(identity.taskId)) return
    let stage
    if (result.delivery === 'steer') stage = 'append'
    else if (args !== null && typeof args === 'object' && args.pipeline !== undefined) stage = 'pipeline'
    else if (args !== null && typeof args === 'object' && isNonEmptyString(args.intent)) stage = args.intent
    else stage = args !== null && typeof args === 'object' && args.childId !== undefined ? 'continue' : 'spawn'
    emitPhase({
      taskId: identity.taskId,
      attemptId: identity.attemptId,
      childId: identity.childId,
      stage,
      state: 'returned',
      reason: result.code,
      failureStage: result.status === 'failed' && !handoff ? execInfo.failureStage : undefined,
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
    const failed = failedTurns.get(known)
    if (failed) {
      const replaced = failed.session.deref() !== childSession
      if (replaced || failed.seq !== childSession.seq) {
        return { error: recoveryFailure(replaced ? 'session-identity-unverified' : 'turn-unverified', { attemptId: failed.attemptId }) }
      }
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

  async function inspectInterrupted(parent, id, signal, expectedAttemptId, lateReload = false) {
    const parentId = parent?.session?.id
    if (!isNonEmptyString(parentId)) return
    const pendingStop = lateReload ? expectedAttemptId : undefined
    let attempt
    try {
      attempt = await ledger?.findInterrupted?.(parentId, id, pendingStop)
    } catch { return }
    // No evidence about a different owner, an unbound record or a historical
    // attempt may be exposed as a diagnosis for the requested child.
    if (!attempt?.recoveryKey || attempt.parentId !== parentId || !ROLE_IDS.includes(attempt.role)
      || !isAttemptId(attempt.attemptId) || !isNonEmptyString(attempt.childId) || !isNonEmptyString(attempt.taskId)
      || (id !== attempt.childId && id !== attempt.taskId)
      || (expectedAttemptId !== undefined && expectedAttemptId !== attempt.attemptId)) return
    const { childId, taskId, role, attemptId, state } = attempt
    const identity = { childId, taskId, role, attemptId }
    const failed = attempt.reason === VERIFIED_CHILD_FAILURE || attempt.reason === VERIFIED_RESUMABLE_CONTINUATION
    const reject = reason => ({
      ok: false, ...identity, state, failure: recoveryFailure(reason, identity),
      ...(failed ? { verifiedFailure: true, failureClass: attempt.failureClass } : {}),
      ...(state === 'cancelled' && attempt.reason === RUNTIME_REASONS.PLUGIN_RELOAD ? { recoverableCancellation: true } : {}),
      ...(state === 'running' || state === 'dispatched' ? { localOwnershipUnverified: true } : {}),
    })
    const deadline = AbortSignal.timeout(3000)
    const query = { signal: signal ? AbortSignal.any([signal, deadline]) : deadline }
    let checking = 'owner-unverified'
    try {
      const cwd = localWorkingCwd(parent, parent.session)
      const agents = serviceOf(ctx, 'agents')
      function idleIssue(claim, lockId) {
        if (disposed || signal?.aborted || agents.get(parentId) !== parent || registry.lookup(childId) !== claim) return 'owner-unverified'
        if (agents.get(childId) !== undefined || registry.activeTaskIdOf(childId) !== lockId || pendingRecoveries.has(childId)) return 'child-active'
        if (!READ_ONLY_ROLES.has(role) && registry.hasDetachedWrites?.()) return 'writer-unconfirmed'
        if (!cwd || localWorkingCwd(parent, parent.session)?.key !== cwd.key) return 'workspace-unverified'
      }
      const issue = idleIssue()
      if (issue === 'owner-unverified') return
      if (!lateReload && attempt.reloadRefusal) {
        const refusal = reject(attempt.reloadRefusal)
        return refusal.failure && (!issue || issue === 'workspace-unverified') ? refusal : undefined
      }
      if (issue) return reject(issue)
      checking = 'session-unavailable'
      const persistence = serviceOf(ctx, 'sessionPersistence')
      const stored = await persistence.stat(childId, query)
      if (!isNonEmptyString(stored?.revision) || (stored.formatStatus && stored.formatStatus !== 'current')) return reject('revision-unverified')
      const handle = await persistence.open(childId, 'read', query)
      let events
      try {
        const { header, inheritedEventCount } = handle
        if (header?.id !== childId || header.parentSession !== parentId || header.origin !== 'subagent') return reject('session-identity-unverified')
        if (makeCwd(header.cwd)?.key !== cwd.key) return reject('workspace-unverified')
        events = (await handle.read(inheritedEventCount, undefined, query)).events
        if (failed && (inheritedEventCount !== 0 || events.some((event, i) => event.seq !== i)
          || (stored.eventCount !== undefined && stored.eventCount !== events.length))) return reject('history-unverified')
      } finally {
        await handle.close()
      }
      checking = 'history-unverified'
      const evidence = interruptedEvidence(events, attempt, parentId)
      if (!evidence.ok) return reject(evidence.reason)
      const { known } = evidence
      checking = 'scope-unverified'
      const scope = await interruptedScope(parent, attempt, cwd)
      if (!scope) return reject('scope-unverified')
      if (query.signal.aborted) return reject(deadline.aborted ? 'proof-timeout' : 'owner-unverified')
      function currentIssue(claim, lockId) {
        const issue = idleIssue(claim, lockId)
        if (issue) return issue
        try {
          if (!continuationRoutes(effectiveConfigFor(store, parentId), parent, known).length) return 'route-unavailable'
        } catch { return 'route-unavailable' }
      }
      checking = 'ledger-unavailable'
      const latest = await ledger.findInterrupted(parentId, childId, pendingStop)
      if (!isDeepStrictEqual(latest, attempt)) return reject('attempt-superseded')
      checking = 'session-unavailable'
      const boundary = { seq: events.at(-1).seq + 1, revision: stored.revision }
      const current = await persistence.stat(childId, query)
      if (current?.revision !== stored.revision) {
        const tail = await storedMetadataTail(persistence, { parentId, childId, seq: boundary.seq }, current, query.signal)
        if (!tail) return reject('revision-changed')
        Object.assign(boundary, tail, { revision: current.revision })
      }
      checking = 'owner-unverified'
      const changed = currentIssue()
      if (changed === 'owner-unverified') return
      if (changed) return reject(changed)
      return { ok: true, ...known, state, attemptId,
        ...(failed ? { failureClass: attempt.failureClass } : {}),
        cwd, scope, scopeDigest: attempt.scopeDigest, ...boundary, currentIssue }
    } catch {
      return reject(deadline.aborted ? 'proof-timeout' : checking)
    }
  }

  function reclaimInterrupted(known, input, requestId) {
    const { parentId, role, childId, taskId, scopeDigest, cwd } = known
    const { created, handle } = registry.reserveWithStatus({
      parentId, requestId, role, cwd: cwd.path, logicalTaskId: taskId, stage: 'spawn', prompt: input.prompt, scope: input.scope?.length ? input.scope : known.scope,
    })
    if (!created) throw dispatchError('CHILD_TASK_ACTIVE', 'An identical reservation is active.')
    try {
      if (stableTaskId(...handle.scopeKeys) !== scopeDigest) {
        throw dispatchError('SCOPE_ESCALATION', 'Continue the task with its original scope.')
      }
      registry.claim(childId, { ...input, taskId: handle.id, inheritedModel: known.inheritedModel })
      return { ...handle, rollback: () => forgetChild(childId) }
    } catch (error) {
      handle.finish('failed')
      throw error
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
          && (READ_ONLY_ROLES.has(known.role) || !registry.hasDetachedWrites?.())
          && registry.lookup(childId) === known && registry.activeTaskIdOf(childId) === recovery?.lockId) {
          return verifyIdleLiveChild(parentId, childId, known, true)
        }
      } catch {}
      return unverified
    }

    async function checkStored() {
      const failed = recovery ?? failedTurns.get(known)
      const refused = reason => failed ? { error: recoveryFailure(reason, { attemptId: failed.attemptId }) } : unverified
      try {
        const persistence = serviceOf(ctx, 'sessionPersistence')
        if (typeof persistence?.stat !== 'function') return refused('session-unavailable')
        const deadline = AbortSignal.timeout(1000)
        const querySignal = signal ? AbortSignal.any([signal, deadline]) : deadline
        if (querySignal.aborted) return unverified
        const stopped = new Promise(resolve => querySignal.addEventListener('abort', () => resolve(undefined), { once: true }))
        const stored = await Promise.race([persistence.stat(childId, { signal: querySignal }), stopped])
        const format = stored?.formatStatus
        if (querySignal.aborted) return refused('proof-timeout')
        if (format !== undefined && format !== 'current') return refused('revision-unverified')
        const header = stored?.header
        if (header?.id !== childId || header.parentSession !== parentId || header.origin !== 'subagent') return refused('session-identity-unverified')
        if (failed) {
          if (!isNonEmptyString(stored.revision) || !stored.revision.trim()) return refused('revision-unverified')
          const changed = failed.storedRevision !== undefined && failed.storedRevision !== stored.revision
          // A live notification can precede the host flush. Compare each revision with its own cursor.
          const seq = failed.storedSeq ?? failed.seq
          if (changed || stored.eventCount > seq || failed.seq > seq) {
            const tail = await Promise.race([storedMetadataTail(persistence, { parentId, childId, seq }, stored, querySignal), stopped])
            if (!tail || tail.seq < failed.seq) return refused(changed ? 'revision-changed' : 'history-unverified')
            Object.assign(failed, tail)
          } else if (stored.eventCount === undefined
            ? !await Promise.race([storedRecoveryTail(persistence, failed, querySignal), stopped])
            : stored.eventCount !== failed.seq) return refused('history-unverified')
          if (querySignal.aborted) return refused('proof-timeout')
          failed.storedRevision = stored.revision
          failed.storedSeq = failed.seq
        }

        // A live Agent or another run may have appeared during stat.
        const latest = checkLive()
        return latest.cold ? { ok: true } : latest
      } catch {
        return refused('session-unavailable')
      }
    }

    const verify = live => live.cold ? checkStored() : live
    const live = checkLive()
    if (live.error?.reason === 'turn-unverified') {
      return refreshLiveMetadata(failedTurns.get(known), serviceOf(ctx, 'agents')).then(() => verify(checkLive()))
    }
    return verify(live)
  }

  async function coldSelection(childId, signal) {
    const query = serviceOf(ctx, 'sessionQuery')
    if (!query?.observeSession) return
    let observation
    try {
      observation = await query.observeSession(childId, { signal })
      return readSelection(observation.projections?.values.modelSelection?.next)
    } catch { /* An unavailable projection does not invalidate the existing claim. */ }
    finally { observation?.[Symbol.dispose]?.() }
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

  function recoveryOwnerIsCurrent(plan) {
    const { parent, parentSession, parentId, child, childId, session, seq, identity } = plan
    try {
      const agents = serviceOf(ctx, 'agents')
      const live = agents?.get(childId)
      const root = parentSession.header
      return !disposed && !plan.cancelled && parent.session === parentSession && parentSession.id === parentId
        && (parent.id === undefined || parent.id === parentId) && root != null && (root.id === undefined || root.id === parentId)
        && root.parentSession === undefined && root.origin !== 'subagent' && registry.lookup(parentId) === undefined
        && agents?.get(parentId) === parent && registry.identityOf(childId) === identity
        && (live === undefined || (live === child && live.session === session && session.seq === seq))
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

  function runningTaskReview(parent) {
    const items = []
    for (const run of activeRuns.values()) {
      try {
        if (run.parent !== parent || run.parentSession !== parent.session
          || (!run.claim && !run.continuation)) continue
        const { role, childId, taskId, attemptId } = run
        const current = { ...run, run, agent: run.child, activeTaskId: run.lockId, known: run.claim ?? registry.lookup(childId) }
        // An interrupt request is a status, never a review target or proof of settlement.
        if (run.requested) {
          if (run.end || (run.changed && !run.awaitingFirstTurnSettlement?.())) continue
          if (serviceOf(ctx, 'agents')?.get(run.parentId) === parent
            && childClaimIsCurrent(current, run.lockId) && activeTaskLogicals.get(run.lockId) === taskId) {
            items.push({ role, childId, taskId, attemptId, state: 'cancel-pending' })
          }
          continue
        }
        if (run.changed) continue
        const turn = run.currentTurn?.()
        if (!turn || (!run.continuation && !verifiedFirstMessage(turn)) || turn.session !== run.session || turn.runId !== run.runId
          || !Number.isSafeInteger(turn.seq) || turn.seq < 0
          || serviceOf(ctx, 'agents')?.turnBoundaryOf?.(turn.session)?.openTurnStartSeq !== turn.seq) continue
        if (liveRunIsCurrent(current) && activeTaskLogicals.get(run.lockId) === run.taskId
          && childClaimIsCurrent(current, run.lockId) && run.currentTurn?.() === turn) {
          items.push({ role, childId, taskId, attemptId, state: 'running' })
        }
      } catch {}
    }
    for (const plan of pendingRecoveries.values()) {
      const { role, childId, taskId, attemptId } = plan
      if (plan.parent === parent && isRecoveryPending(parent, childId, attemptId)) {
        items.push({ role, childId, taskId, attemptId, state: 'recovery-pending' })
      }
    }
    return items
  }

  function handoffReview(parent, excludeChildId) {
    const siblings = runningTaskReview(parent).filter(item => item.state === 'running' && item.childId !== excludeChildId)
    if (!siblings.length) return ''
    // Only the verified step route may expose sibling identities, even if it was just unmounted.
    const others = getProgressTracker(ctx) ? siblings.length : siblings.map(reviewLabel).join(', ')
    return `Reviewable siblings at handoff: ${others}.`
  }

  function acknowledgeSteer(exactChildAgent, messageId) {
    const record = steerRecords.get(messageId)
    if (record?.agent !== exactChildAgent || record?.deliveryState !== 'delivered' || record.submitting
      || (!record.queuedPublished && !record.notifiedStates.has('unconfirmed'))
      || !(Date.now() < record.expiresAt) || !steerRunIsCurrent(record)) return false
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
        releaseCapacity: retained.releaseCapacity,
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
        execInfo.failureStage = 'admission'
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
        execInfo.failureStage = 'admission'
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
        execInfo.failureStage = 'admission'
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
          permissionConfig: settings.permissionConfig,
          inheritedModel: index === 0 && activeSchemeOf(settings.config).specialists[role].model === 'inherit',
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
        backgroundAccepted: input.backgroundAccepted,
        ...(stage === 'spawn' ? { claim, admissionCwd: cwd } : {}),
        // Earlier routes can only have failed preflight or been proven not to have started.
        ...(background && !backgroundStarted && isAttemptId(currentAttemptId) ? {
          recoveryTools: [],
          onTurnFailure(event) { if (run.recoveryTools) run.recovery = pendingRecoveries.watch(run, event) },
          onObservationEnd() { run.recovery?.dispose() },
        } : {}),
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
      reloadRuns.add(run)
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
        if (!activationLimit && hasNext && !nonModelFailure) {
          const retried = await prepareRetryAttempt(false)
          if (retried.error !== undefined) return retried.error
          continue
        }
        execInfo.failureStage = 'start'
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
        break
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
      // Display only: turn/end disarms control before teardown publishes the matching subagent/end.
      run.awaitingFirstTurnSettlement = () => {
        const turn = run.firstTurn
        const live = serviceOf(ctx, 'agents').get(childId)
        return !run.multipleTurns && observation.starts.length === 1 && run.attemptId === currentAttemptId
          && verifiedFirstMessage(turn) && turn.end?.verified && isTerminalStopReason(turn.end.stopReason)
          && turn.message.seq < turn.end.seq && turn.runId === run.runId && turn.session === run.session
          && run.parentSession.id === parentId && run.session.header?.parentSession === parentId
          && run.child.session === run.session && (live === undefined || live === run.child)
          && registry.identityOf(childId) === run.identity
      }
      let settled = await awaitActivation(activation, signal, { ...activationWaitOptions, interruptEnd: run.terminal.promise })
      if (settled.lateProof) {
        // A late, successful host close can retire only this writer, even after teardown.
        const lateStop = settled.lateProof.then(reason => {
          if (isTerminalStopReason(reason)) confirmStopped(run)
          return reason
        })
        if (signal.reason === disposeReason && settled.timedOut) {
          const reason = await waitBounded(lateStop, cancelGraceMs ?? DEFAULT_ACTIVATION_GRACE_MS)
          if (reason === 'aborted') settled = { ...settled, unconfirmed: false, result: { stopReason: reason } }
        }
      }
      if (!settled.unconfirmed && isTerminalStopReason(terminalStopReasonOf(settled.result))
        && (settled.aborted || verifyChildTerminalEvidence(observation, parentId, terminalStopReasonOf(settled.result)).ok)) {
        confirmStopped(run)
      }
      // The result disarms interruption, but a pending cancel must block steers until the lock is released.
      run.currentTurn = undefined
      if (run.requested) {
        // Only the paired lifecycle end can close a targeted interrupt, never disposal or the result alone.
        const target = { role, childId, taskId, attemptId: currentAttemptId }
        if (!run.end) await observeCurrent('unreconciled', { childId, reason: 'cancel-unconfirmed' })
        const end = run.end
        let stopReason
        const outcome = async reason => {
          // The paired end can arrive after the result. It proves stop even if the ledger write fails.
          if (run.end && !run.stopped) confirmStopped(run)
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
          const lateReload = settled.timedOut && settled.lateProof && ledger?.mode === 'persistent'
            && requestedReloadStop(run, signal, startConfirmed) && run.backgroundAccepted?.(childId)
          const reason = lateReload ? RUNTIME_REASONS.PLUGIN_RELOAD : 'cancel-unconfirmed'
          const saved = await observeCurrent('unreconciled', { childId, reason })
          if (lateReload && saved) run.reloadStopProof = settled.lateProof
          // The live successor will verify this stop. The old ledger must not
          // turn a late reload abort into an ordinary, non-resumable cancellation.
          retainUnconfirmedChild(childId, observation, run.reloadStopProof ? { teardownOnly: true } : {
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
          const pluginReload = run.stopped && requestedReloadStop(run, signal, startConfirmed)
          const cancelledEvidence = pluginReload
            ? { ok: false }
            : verifyChildTerminalEvidence(observation, parentId, 'aborted', { parentLabel: 'dispatch' })
          const recordedCancelled = await observeCurrent('cancelled', {
            childId,
            reason: pluginReload
              ? RUNTIME_REASONS.PLUGIN_RELOAD
              : cancelledEvidence.ok ? RUNTIME_REASONS.VERIFIED_CANCELLATION : 'aborted',
          })
          const aborted = {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId,
            ...abortInfo(signal),
          }
          if (pluginReload) recordReloadStop(run, aborted, recordedCancelled, stage)
          if (!pluginReload && recordedCancelled && cancelledEvidence.ok) {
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
        const pluginReload = run.stopped && requestedReloadStop(run, signal, startConfirmed)
        const recorded = await observeCurrent('cancelled', {
          childId,
          reason: pluginReload
            ? RUNTIME_REASONS.PLUGIN_RELOAD
            : evidence.ok ? RUNTIME_REASONS.VERIFIED_CANCELLATION : 'aborted',
        })
        const aborted = {
          status: 'aborted',
          role,
          childId,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
        }
        if (pluginReload) recordReloadStop(run, aborted, recorded, stage)
        if (!pluginReload && recorded && evidence.ok) {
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
        if (signal.aborted || !allowsRouteFallback(failureClass, facts, currentAttemptId)) hasNext = false
        if (evidence?.ok === true) terminalVerified = true
        if (ledger?.mode === 'persistent') terminalFailureClass = failureClass
        if (run.recovery && allowsSameChildRecovery({ run, failureClass, teardownFailed, aborted: settled.aborted,
          uncertainDelivery, observation, scopeKeys: auditOptions?.scopeKeys })) {
          const delay = recoveryDelayMs(facts)
          if (delay === undefined) {
            failure.message += '; the provider wait exceeds the automatic retry budget. No same-child recovery was sent.'
          } else {
            recovery = run.recovery
            recovery.delay = delay
            run.recovery = undefined
          }
        }
        if (!hasNext && !recovery && !settled.aborted && !signal.aborted) {
          if (teardownFailed) execInfo.failureStage = 'teardown'
          else if (facts) execInfo.failureStage = 'turn'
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
        reloadRuns.delete(run)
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
      // Keep the admitted route and judge snapshot together; authorization is live at attachment.
      if (verify) {
        if (customPrompt !== settings.customPrompt) {
          return failedResult('CHILD_ROUTE_CHANGED', 'the role guidance changed during preflight; no new child was started', { role, taskId })
        }
        settings.permissionConfig = config
        return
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
      const admission = await spawnCapacity.acquire({
        subagents: services.subagents,
        parent, parentId, role, taskId, revision: settings.revision, signal,
        onQueueState: state => markReplayState(tracking, state),
        snapshot: scope.length ? () => snapshotScopeFiles(ctx, parent, scope, signal).catch(() => undefined) : undefined,
        dependencyError: admissionError,
      })
      if (admission.error !== undefined) {
        if (admission.error.status === 'failed') execInfo.failureStage = 'admission'
        return admission.error
      }
      permit = admission.permit
      if (scope.length && (admission.before || source?.field === 'handoff')) {
        const baselines = []
        if (admission.before) baselines.push(['Since queuing', admission.before])
        if (source?.field === 'handoff') baselines.push(['Since handoff', source.before])
        hints = await rereadHints(parent, scope, signal, baselines)
      }
      if (signal.aborted) {
        spawnCapacity.release(permit)
        return { status: 'aborted', role, taskId, ...abortInfo(signal) }
      }
    }
    const blocked = admissionError?.() ?? (stage === 'spawn' && refreshSettings())
    if (blocked) {
      spawnCapacity.release(permit)
      return blocked
    }
    const { revision } = settings
    let permitInRetention = false
    const cwdResolution = resolveDispatchCwd(parent, scope, role, taskId)
    if (cwdResolution.error !== undefined) {
      spawnCapacity.release(permit)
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
        releaseCapacity: () => spawnCapacity.release(permit),
        release(status, forgetId) {
          if (released) return false
          released = true
          if (forgetId === undefined || forgetChild(forgetId) !== true) finishTask(task, status)
          unregisterActiveTask(id)
          spawnCapacity.release(permit)
          return true
        },
      }
    }

    const first = acquireTask()
    if (first.duplicate !== undefined) {
      spawnCapacity.release(permit)
      const duplicateTaskId = logicalTaskOf(first.duplicate, first.logicalTaskId ?? taskId)
      emitGate(duplicateTaskId, revision, 'attempt-active')
      return duplicateTaskResult(role, first.duplicate, undefined, duplicateTaskId)
    }
    if (first.error !== undefined) {
      execInfo.failureStage = 'admission'
      spawnCapacity.release(permit)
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
        execInfo.failureStage = 'admission'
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
        return notifications.send(parent, info, 'background', backgroundSettlementMessage(acceptedSnapshot, {
          status: info.status,
          stopReason: info.stopReason,
          role: info.role,
          childId,
          taskId: info.taskId,
          ...(isNonEmptyString(info.attemptId) ? { attemptId: info.attemptId } : {}),
          ...(isNonEmptyString(info.reason) ? { code: info.reason } : {}),
          ...(info.selection === undefined ? {} : { selection: info.selection }),
        }, { late: true, review: handoffReview(parent, childId) }))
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
            ...(backgroundRequested ? { onStarted, backgroundAccepted: id => acceptedSnapshot?.childId === id } : {}),
            ...(requireStartProof ? { requireConfirmedStart: true } : {}),
            execInfo,
            ...(tracking === undefined ? {} : {
              onVerifiedStart: info => noteReplayStart(tracking, info),
            }),
            bindCapacityChild: childId => spawnCapacity.bind(permit, childId),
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
        if (!permitInRetention) spawnCapacity.release(permit)
      }
      const { recovery: plan } = verifiedTerminalResults.get(result) ?? {}
      if (!plan) {
        if (verifiedTerminalResults.has(result) && result.status !== 'aborted') rememberScope(parent, result, scope, signal)
        return result
      }
      const { childId, attemptId } = result
      const identity = { role, childId, taskId, attemptId }
      const superseded = () => recoveryFailure(plan.cancelled === 'cancel' ? 'recovery-cancelled' : 'attempt-superseded', identity)
      // A refused rescue still belongs to the verified failed attempt. Do not
      // publish its outcome after cancellation or new work on the same child.
      const refused = failure => markVerifiedTerminal({ ...result, ...failure, ...identity }, verifiedTerminalResults.get(result))
      Object.assign(plan, { tracking, dependencies })
      let resumed
      try {
        if (plan.cancelled === 'superseded') return superseded()
        if (signal.aborted || !permit?.released || pendingRecoveries.has(childId)
          || !childClaimIsCurrent(plan) || !recoveryOwnerIsCurrent(plan)) return result
        if (!plan.schedule(signal)) return result
        plan.before = rememberScope(parent, result, scope, signal)
        const initialOwner = await verifyResumeIdentity(parentId, childId, plan.known, signal, plan)
        if (initialOwner.error && !plan.cancelled) return refused(recoveryIdentityFailure(initialOwner.error, identity))
        await plan.ready
        if (signal.aborted) {
          resumed = { status: 'aborted', role, childId, taskId, attemptId, ...abortInfo(signal) }
        } else if (plan.cancelled === 'scope') {
          return refused(recoveryFailure('scope-conflict', identity))
        } else if (!isRecoveryPending(parent, childId, attemptId)) {
          return superseded()
        } else if (dependencies !== undefined && !dependenciesReady(dependencies, parentId)) {
          return refused(recoveryFailure('dependency-not-ready', identity))
        } else resumed = await continueChild(parent, {
          role, childId, scope, signal, intent: 'continue', expectedAttemptId: attemptId,
          execInfo: { resumeFromAttemptId: attemptId }, recovery: plan,
          prompt: 'A temporary provider failure interrupted this task. Check the existing conversation and tool results. Continue only unfinished work within the original scope; do not repeat completed writes or other side effects.',
        })
      } finally {
        plan.dispose()
      }
      // A reload can interrupt the capacity wait or preflight before the actual send.
      if (signal.reason === disposeReason && plan.cancelled === 'aborted' && !plan.sendAttempted
        && acceptedSnapshot?.childId === childId && acceptedSnapshot.attemptId === attemptId) {
        result.message += '; plugin reload interrupted recovery; automatic continuation was not sent. Check the task status and prior effects before resuming.'
        return result
      }
      if (['superseded', 'cancel'].includes(plan.cancelled) || resumed.reason === 'attempt-superseded') return superseded()
      if (resumed.code === 'TASK_UNRECONCILED' || resumed.status === 'aborted') return resumed
      if (resumed.status !== 'accepted') return refused(recoveryRefusal(resumed, identity))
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
        if (result?.code === 'TASK_UNRECONCILED' && result.taskId === taskId && result.childId === acceptedResult.childId
          && isAttemptId(result.attemptId) && result.attemptId !== acceptedResult.attemptId) {
          backgroundNoticeClaimed = true
          return reportInterruption({ ...acceptedResult, parentId, attemptId: result.attemptId }, 'recovery-delivery-unknown', parent)
        }
        if (!disposed && result?.status === 'aborted' && !verifiedTerminalResults.has(result)
          && result.childId === acceptedResult.childId && result.attemptId === acceptedResult.attemptId) {
          return reportInterruption({ ...acceptedResult, parentId }, 'abort-unverified', parent)
        }
        if (!verifiedTerminalResults.has(result) || result === null || typeof result !== 'object') return undefined
        backgroundNoticeClaimed = true
        const { claim, normalCompletion, deliveryKind, multipleTurns, failureClass } = verifiedTerminalResults.get(result) ?? {}
        const retrievable = normalCompletion && deliveryKind === 'present'
          && claim?.childId === initial.info.childId && claim.parentId === parentId
          && result.taskId === taskId && result.childId === claim.childId && result.attemptId === initial.info.attemptId
          && backgroundResults.save(parent, taskId, claim, result.attemptId, result.text)
        const owner = { parentId, taskId, childId: result.childId ?? acceptedResult.childId, attemptId: result.attemptId ?? acceptedResult.attemptId }
        return notifications.send(parent, owner, 'background', backgroundSettlementMessage(acceptedResult, result, {
          multipleTurns, deliveryKind: normalCompletion ? deliveryKind : undefined,
          retrievable, failureClass, review: handoffReview(parent, acceptedResult.childId),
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
    return withDeliveryNotice({
      status: 'completed',
      role: last.role,
      childId: last.childId,
      ...(last.taskId === undefined ? {} : { taskId: last.taskId }),
      ...(last.attemptId === undefined ? {} : { attemptId: last.attemptId }),
      text: last.text,
      stopReason: 'completed',
      ...(last.selection === undefined ? {} : { selection: last.selection }),
      stages: results,
    }, last)
  }

  async function attemptContinue(input) {
    const {
      parent, parentId, role, prompt, childId, knownSelection, scope, routes,
      subagents, llm, config, customPrompt, signal, taskId, requestId, revision, execInfo, verifiedChild,
      checkLive, guarded, recovery, interrupted, resumeFields, changed,
    } = input
    if (signal.aborted) {
      return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
    }

    if (guarded !== undefined) {
      const failure = guarded.check()
      if (failure) return failure
      const capacity = spawnCapacity.continuationCapacity(subagents, parent, parentId, input.permit)
      if (!capacity.ok) {
        execInfo.failureStage = 'admission'
        emitGate(taskId, revision, capacity.reason)
        return capacityFailure(capacity, { role, childId, taskId })
      }
    }
    let selection
    let temperature
    let lastFailure
    const failedContinuation = failedTurns.get(verifiedChild)
    const canSelect = typeof subagents.selectModel === 'function'
    let candidates = routes
    if (!canSelect) {
      // sendMessage alone cannot change the child's selection. Preflight what will actually run.
      if (!knownSelection) return failedResult('CHILD_ROUTE_UNVERIFIABLE',
        'The current child selection is unknown and the host cannot select a model. No increment was sent.', { role, childId, taskId })
      // Only a legacy interrupted record can omit temperature; null means explicitly unset.
      const retainedTemperature = interrupted && verifiedChild.temperature === undefined
        && routes.every(route => route.provider === knownSelection.provider && route.model === knownSelection.model
          && route.temperature === routes[0].temperature) ? routes[0].temperature : verifiedChild.temperature ?? undefined
      candidates = [{ ...knownSelection, effort: knownSelection.reasoningEffort, temperature: retainedTemperature }]
    }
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
        selection = canSelect ? candidate : knownSelection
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
        lastFailure?.code ?? 'ROLE_ROUTE_UNAVAILABLE',
        `No usable model for this continuation: ${lastFailure?.message ?? 'no route is configured'}. No increment was sent.`,
        { role, childId, taskId },
      )
    }
    if (signal.aborted) {
      return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
    }
    const preflightFailure = guarded?.check()
    if (preflightFailure) return preflightFailure
    const liveCapacity = spawnCapacity.continuationCapacity(subagents, parent, parentId, input.permit)
    if (!liveCapacity.ok) {
      execInfo.failureStage = 'admission'
      emitGate(taskId, revision, liveCapacity.reason)
      return capacityFailure(liveCapacity, { role, childId, taskId })
    }

    let continuation
    const reservationFailure = guarded?.check()
    if (reservationFailure) return reservationFailure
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
      const issue = interrupted?.currentIssue()
      if (issue) return recoveryFailure(issue, { role, childId, taskId })
      continuation = interrupted ? reclaimInterrupted(interrupted, reservation, requestId) : registry.resume(childId, reservation)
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
    // A proven-unsent rollback has no host activation to produce a future end.
    const rollbackUnsent = () => {
      if (rollbackContinuation(continuation)) registry.confirmWriterStopped?.(lockId, childId)
    }
    const logicalId = logicalTaskOf(continuation, taskId)
    if (guarded !== undefined && logicalId !== taskId) {
      rollbackUnsent()
      return changed()
    }
    let claim
    if (ledger !== undefined) {
      try { claim = registry.lookup(childId) } catch {}
    }
    activeTaskIds.add(lockId)
    activeTaskLogicals.set(lockId, logicalId)
    if (recovery) recovery.admit(claim, lockId, guarded.begun.attemptId)
    if (signal.aborted) {
      rollbackUnsent()
      unregisterActiveTask(lockId)
      return { status: 'aborted', role, childId, taskId: logicalId, ...abortInfo(signal) }
    }

    let hostSelectionChanged = false
    if (!isDeepStrictEqual(knownSelection, selection)) {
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
        else rollbackUnsent()
        unregisterActiveTask(lockId)
        if (signal.aborted) {
          return { status: 'aborted', role, childId, taskId: logicalId, ...abortInfo(signal) }
        }
        return failedResult(
          knownSelection?.provider === selection.provider && knownSelection.model === selection.model
            ? 'CHILD_EFFORT_CHANGE_FAILED' : 'CHILD_CONTINUATION_UNAVAILABLE',
          `child ${JSON.stringify(childId)} could not select ${noticeRoute(selection)} under this parent${cause === undefined ? '' : ` (${cause})`}; no increment was sent${unconfirmed ? '; the child may already have recorded the new selection, so its continuation identity was discarded' : ''}; start a new full task instead: ${errorMessage(error)}`,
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
        if (restored) rollbackUnsent()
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
      if (selectionRestored) rollbackUnsent()
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return selectionRestored
    }
    if (checkLive) {
      if (failedContinuation) await refreshLiveMetadata(failedContinuation, serviceOf(ctx, 'agents'))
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
    let reloadRun
    const dropContinuationHandles = () => {
      activeRuns.delete(lockId)
      if (reloadRun !== undefined) {
        reloadRuns.delete(reloadRun)
        reloadRun.reloadStop?.resolve()
      }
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
      spawnCapacity.release(run.permit)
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
      const selectionRestored = !hostSelectionChanged
        || await restoreHostSelection(subagents, parent, childId, knownSelection)
      const reload = signal.reason === disposeReason && interrupted?.state === 'cancelled'
        && (selectionRestored || (input.automaticReload && !startedSeen))
      if (ledger !== undefined && attemptId !== undefined) {
        await ledgerObserve(ledger, {
          taskId: logicalId, attemptId, revision,
          state: reload ? 'failed' : 'cancelled',
          reason: reload ? 'continuation-not-sent' : 'cancelled',
          ...(reload && selectionRestored ? { noSend: true } : {}),
        })
      }
      // Reclaim rollback forgets the unsent writer. Only a restored selection permits another handoff.
      if (selectionRestored || reload) rollbackUnsent()
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return {
        status: reload && !selectionRestored ? 'failed' : 'aborted',
        role,
        childId,
        taskId: logicalId,
        ...(attemptId === undefined ? {} : { attemptId }),
        ...abortInfo(signal),
        ...(selectionRestored ? {} : { effortRollbackFailed: true }),
      }
    }
    const finalizeContinuation = async (stopReason, failureClass, record) => {
      spawnCapacity.markEnding(run.permit)
      const hostEnd = record?.activationEnd?.localEnd
      if (hostEnd && hostEnd.runId === run.runId && record.runId === run.runId && !run.changed) confirmStopped(run)
      const cancellation = record?.turnEnd?.reason
      const reload = run.stopped && run.reloadStop && !run.requested && !run.multipleTurns && record.parentReceipt
        && stopReason === 'aborted' && hostEnd.stopReason === 'aborted' && cancellation?.kind === 'aborted'
        && (cancellation.cause === 'parent' || cancellation.cause === 'disposed')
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
        return true
      }
      const state = stopReason === 'completed'
        ? 'succeeded'
        : stopReason === 'aborted' ? 'cancelled' : 'failed'
      // The one automatic increment belongs to the spawn. Its own failure can
      // qualify for explicit rescue, never another automatic dispatch.
      const proof = state === 'failed' && failureClass
        && await verifiedContinuationFailure(run, record, failureClass, scopeKeys, run.workingCwd)
      const resumable = proof && !signal.aborted && activeRuns.get(lockId) === run && childClaimIsCurrent({ ...run, known: claim }, lockId)
      const reason = state === 'succeeded' ? undefined
        : resumable ? VERIFIED_RESUMABLE_CONTINUATION
        : state === 'failed' ? VERIFIED_CONTINUATION_FAILURE
        : reload ? RUNTIME_REASONS.PLUGIN_RELOAD : RUNTIME_REASONS.VERIFIED_CANCELLATION
      return continuationLedger.terminal(state, reason, failureClass).then(async ok => {
        if (ok) {
          if (resumable) failedTurns.set(claim, { ...proof, attemptId })
          if (reload) run.reloadInterrupted = true
          if (state !== 'cancelled') rememberScope(parent, { taskId: logicalId, attemptId, childId, scopeKeys }, scope, signal)
          if (state === 'succeeded' && record?.turnEnd.verified && record.activationEnd.localEnd && !run.changed && !run.requested) {
            retainColdDependencyProject(run)
            // The host already notifies the parent for sendMessage; retain only the matching answer.
            try {
              if (delivery?.kind === 'present' && isAttemptId(attemptId) && activeRuns.get(lockId) === run && parent.session === run.parentSession
                && run.child.session === run.session && run.child.id === childId && claim?.taskId === lockId && claim.childId === childId) {
                backgroundResults.save(parent, logicalId, claim, attemptId, delivery.text)
              }
            } catch {}
          }
          releaseAttempt(continuationTaskStatus(stopReason))
          return true
        }
        if (run.stopped) spawnCapacity.release(run.permit)
        await continuationLedger.markUnreconciled('persistence')
        return false
      })
    }

    let admissionIssue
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
        verifyCurrent() {
          admissionIssue = interrupted.currentIssue(claim, lockId)
          return !admissionIssue
        },
      } : {}),
    })
    if (begun.ok) attemptId = begun.attemptId
    if (signal.aborted) return await cancelContinuationBeforeSend()
    if (!begun.ok) {
      let selectionRestored = true
      if (hostSelectionChanged) {
        selectionRestored = await restoreHostSelection(subagents, parent, childId, knownSelection)
      }
      if (selectionRestored) rollbackUnsent()
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      if (begun.reason === 'attempt-changed') {
        return admissionIssue ? recoveryFailure(admissionIssue, { role, childId, taskId }) : changed()
      }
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
        return proof.error ? recoveryIdentityFailure(proof.error, { role, childId, taskId }) : changed()
      }
    }
    if (guarded !== undefined && admitted === true) guarded.admitted = true
    if (signal.aborted) return await cancelContinuationBeforeSend()
    if (ledger !== undefined && admitted !== true) {
      let selectionRestored = true
      if (hostSelectionChanged) {
        selectionRestored = await restoreHostSelection(subagents, parent, childId, knownSelection)
      }
      if (selectionRestored) rollbackUnsent()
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
    reloadRun = run
    let messageId
    const continuationLedger = createContinuationLedger(ledger, { taskId: logicalId, attemptId, childId, revision },
      () => recoveryBinding(claim, messageId))
    const recordStart = () => {
      const reportContinueStartConfirmed = () => emitPhase({
        taskId: logicalId,
        ...(attemptId === undefined ? {} : { attemptId }),
        childId,
        stage: 'continue',
        state: 'start-confirmed',
      }, execInfo)
      if (ledger === undefined || continuationLedger.unreconciled) {
        reportContinueStartConfirmed()
        return
      }
      const recordedStart = continuationLedger.start()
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
      if (selectionRestored) rollbackUnsent()
      else retireContinuationChild(childId, continuation)
      unregisterActiveTask(lockId)
      return failedResult(
        'EVENT_OBSERVATION_UNAVAILABLE',
        `continuation lifecycle observation could not be installed: ${errorMessage(observation.error)}${selectionRestored ? '' : '; the previous selection could not be restored on the child, so its continuation identity was discarded. Start a new full task instead'}`,
        {
          role,
          childId,
          taskId: logicalId,
          ...(attemptId === undefined ? {} : { attemptId }),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        },
      )
    }
    reloadRuns.add(run)
    pendingContinuations.add(observation)
    retention = {
      released: false,
      async dispose() {
        if (retention.released || released) return
        retention.released = true
        if (ledger !== undefined && !continuationLedger.unreconciled) {
          await continuationLedger.markUnreconciled(RUNTIME_REASONS.STOP_UNCONFIRMED)
        }
        releaseAttempt('aborted')
      },
    }
    pendingRetentions.add(retention)
    if (signal.aborted) return await cancelContinuationBeforeSend()

    let sendAttempted = false
    try {
      if (signal.aborted) return await cancelContinuationBeforeSend()
      if (failedContinuation) await refreshLiveMetadata(failedContinuation, serviceOf(ctx, 'agents'))
      const live = checkLive ? verifyIdleLiveChild(parentId, childId, verifiedChild, true) : undefined
      let liveError = live?.error
      if (live?.cold && failedContinuation) {
        // Recheck the failed turn after preflight, including any model selection written by the host.
        const latest = await verifyResumeIdentity(parentId, childId, claim, signal, { ...failedContinuation, lockId })
        if (latest.error || latest.child) liveError = recoveryIdentityFailure(latest.error, { role, childId, taskId })
      }
      if (interrupted) {
        try {
          const persistence = serviceOf(ctx, 'sessionPersistence')
          const latest = await persistence.stat(childId, { signal })
          const sameAttempt = latest?.revision === interrupted.revision
            || await storedMetadataTail(persistence, interrupted, latest, signal)
          const issue = sameAttempt ? interrupted.currentIssue(claim, lockId) : 'revision-changed'
          if (issue) liveError = recoveryFailure(issue, { role, childId, taskId })
        } catch {
          liveError = recoveryFailure('session-unavailable', { role, childId, taskId })
        }
      }
      if (liveError === undefined) emitRequested(logicalId, attemptId, revision, 'continue', execInfo)
      if (signal.aborted) return await cancelContinuationBeforeSend()
      // Check current role availability, not equality with the route already preflighted.
      if (!interrupted && !liveError) {
        try {
          continuationRoutes(effectiveConfigFor(store, parentId), parent, verifiedChild)
        } catch (error) {
          liveError = failedResult(routeFailureReason(error), errorMessage(error))
        }
      }
      if (recovery) {
        if (!isRecoveryPending(parent, childId, attemptId)) liveError = changed()
        else if (recovery.dependencies !== undefined && !dependenciesReady(recovery.dependencies, parentId)) {
          liveError = recoveryFailure('dependency-not-ready', { role, childId, taskId })
        }
      }
      if (!liveError && input.permit) {
        const capacity = spawnCapacity.continuationCapacity(subagents, parent, parentId, input.permit)
        if (!capacity.ok) liveError = capacityFailure(capacity, { role, childId, taskId })
      }
      if (liveError !== undefined) {
        const error = dispatchError(liveError.code, liveError.message)
        error.liveError = liveError
        throw error
      }
      if (recovery) {
        recovery.sendAttempted = true
        recovery.detach()
      }
      const scopeGuidance = recovery ? '' : declaredScopeGuidance(role, interrupted?.scope ?? scope)
      sendAttempted = true
      const receipt = await subagents.sendMessage(parent, childId, [{
        type: 'text',
        text: continuationTaskText(prompt, customPrompt, scopeGuidance) + (recovery?.reread ?? ''),
      }], { signal })
      if (!isNonEmptyString(receipt) || receipt.trim().length === 0) {
        throw dispatchError('CONTINUATION_RECEIPT_UNVERIFIED', 'the host returned no usable messageId for the requested continuation')
      }
      messageId = receipt
      run.accepted = true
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
        await continuationLedger.drain()
        await continuationLedger.markUnreconciled(startedSeen ? 'started-before-reject' : RUNTIME_REASONS.START_UNCONFIRMED)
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
        if (selectionRestored) rollbackUnsent()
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
      const notDelivered = sendAttempted && !startedSeen && !signal.aborted && confirmedCode !== undefined
      const confirmedNoSend = notDelivered && selectionRestored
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
      if (confirmedNoSend) rollbackUnsent()
      else if (selectionRestored) rollbackContinuation(continuation)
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
      if (notDelivered) execInfo.failureStage = 'start'
      if ((confirmedNoSend && interrupted) || (notDelivered && (recovery || input.automaticReload))) {
        return failedResult('CHILD_CONTINUATION_UNAVAILABLE', `The host confirmed the continuation was not delivered (${confirmedCode}).`, {
          role, childId, taskId: logicalId, attemptId, causeCode: confirmedCode, reason: 'not-delivered',
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
          nextAction: confirmedNoSend && confirmedCode === 'ACTIVATION_LIMIT_REACHED' ? RECOVERY_CAPACITY_ACTION : RECOVERY_STOP_ACTION,
        })
      }
      return failedResult(
        'CHILD_CONTINUATION_UNAVAILABLE',
        confirmedNoSend
          ? `child ${JSON.stringify(childId)} did not receive this continuation (${cause}); the host confirmed it was not sent. Retry the continuation with the same childId in a new call only if task status confirms availability: ${errorMessage(error)}`
          : `child ${JSON.stringify(childId)} can no longer be continued under this parent${cause === undefined ? '' : ` (${cause})`}; start a new full task with a new child instead: ${errorMessage(error)}${selectionRestored ? '' : ' The previous selection could not be restored on the child; its continuation identity was discarded.'}`,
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
    record.expiresAt = Date.now() + UNCONFIRMED_STEER_RETENTION_MS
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
      if (steerRunIsCurrent(binding)) Object.assign(record, { run, known })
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
      if (session !== record.session || session.id !== record.childId || !matchesMessageEvent(record.identity, session, event)) return
      if (record.run !== undefined) {
        if (!steerRunIsCurrent(record)) return
        const boundary = serviceOf(ctx, 'agents').turnBoundaryOf(session)
        const start = boundary?.openTurnStartSeq
        if (!Number.isSafeInteger(start) || start < 0 || start >= event.seq
          || (data.turn !== undefined && data.turn !== boundary.lastTurn)) return
      }
      // A matching event can precede the return from send/replace. Only its committed identity proves delivery.
      record.admissionChecks++
      void isCommittedMessage(record.identity, session, event).then(committed => {
        record.admissionChecks--
        // The run was current at admission. A delayed read proves only that
        // retained receipt's history; acknowledgeSteer still checks the live run.
        if (!committed || pendingSteers.get(record.messageId) !== record) return
        if (record.expiresAt !== undefined && Date.now() >= record.expiresAt) return
        updateSteerState(record, 'delivered', 'admitted_user_message')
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
    provisionalRecord.identity = messageIdentity(child, message)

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

    const verifyingAdmission = record => record.pending && record.admissionChecks > 0
    const admissionObserved = record => record.deliveryState === 'delivered' || verifyingAdmission(record)
    if (replaceRecord === undefined) {
      try {
        send.call(child, message, 'next-step', false)
      } catch {
        // send() can throw after a splice. An empty queue alone does not exclude a claim.
        const inventory = steerInventory(child, messageId)
        const untouched = provisionalRecord.deliveryState === 'queued' && !admissionObserved(provisionalRecord)
        if (untouched && inventory.ok && inventory.count === 0 && childSession.seq === provisionalRecord.identity.queuedSeq) {
          discardSteerRecord(provisionalRecord)
          return failedResult('CHILD_STEER_FAILED',
            `the live Agent for child ${JSON.stringify(childId)} rejected the next-step steer; nothing was queued`,
            { ...base, reason: 'steer-send-failed', deliveryState: 'not_delivered' })
        }
        if (!untouched || inventory.count !== 1) {
          updateSteerState(provisionalRecord, 'unconfirmed', 'send_unconfirmed')
          releaseHeldSteerStates(provisionalRecord)
          return {
            ...acceptedReceipt(false), deliveryState: provisionalRecord.deliveryState,
            message: `The host threw while sending this update (deliveryState: ${provisionalRecord.deliveryState}). Do not resend; check the child input for this messageId.`,
          }
        }
      }
      publishQueuedSteer(provisionalRecord)
      return acceptedReceipt(false)
    }

    // Without a run binding we cannot keep a second queued instruction after
    // observing the first one's admission. Roll it back, but don't claim proof.
    const previousConflict = () => {
      if (!replaceRecord.pending) return replaceRecord.deliveryState === 'delivered' ? 'delivered' : 'not_pending'
      if (!replaceRecord.run && verifyingAdmission(replaceRecord)) {
        updateSteerState(replaceRecord, 'unconfirmed', 'replace_outcome_unconfirmed')
        return 'unconfirmed'
      }
    }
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
      const oldLabel = previousConflict()
      if (oldLabel) {
        const rollback = rollbackNewSteer(child, messageId)
        const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
        if (newPresent === false) discardSteerRecord(provisionalRecord)
        else publishQueuedSteer(provisionalRecord)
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
      const oldState = oldGone === false ? 'still_pending' : 'unconfirmed'
      const newLabel = newPresent === true ? 'queued' : newPresent === false ? 'not_queued' : 'unconfirmed'
      return failedResult(
        'CHILD_STEER_REPLACE_PARTIAL',
        `partial replacement of steer update ${JSON.stringify(replaceMessageId)}: the previous update is ${oldState} and the replacement is ${newLabel}${newPresent === true ? ` with queuedMessageId ${JSON.stringify(messageId)}` : ''}; do not assume either update was delivered`,
        {
          ...base,
          reason: 'steer-replace-partial',
          partial: true,
          replaceMessageId,
          oldState,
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
    let oldLabel = previousConflict()
    if (oldLabel) {
      const rollback = rollbackNewSteer(child, messageId)
      const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
      if (newPresent === false) discardSteerRecord(provisionalRecord)
      else publishQueuedSteer(provisionalRecord)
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
    oldLabel = previousConflict()
    if (oldLabel) {
      const rollback = rollbackNewSteer(child, messageId)
      const newPresent = rollback.cleared ? false : (rollback.present === true ? true : undefined)
      if (newPresent === false) discardSteerRecord(provisionalRecord)
      else publishQueuedSteer(provisionalRecord)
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
  async function continueChild(parent, input, admittedPermit) {
    const { role, prompt, childId, scope, signal, execInfo, replaceMessageId, intent, expectedAttemptId } = input
    const parentId = parent.session.id
    const exact = expectedAttemptId !== undefined
    // Auto recovery also uses the ledger's CAS, but the caller did not supply
    // an expectedAttemptId. Only an explicit stale guard is an argument error.
    const explicit = exact && execInfo.resumeFromAttemptId === undefined
    const changed = (reason = 'attempt-superseded') => explicit
      ? attemptChanged({ role, childId }) : recoveryFailure(reason, { role, childId })
    if (exact) {
      const { error, replay } = attachDirectReplay(parentId, input, scope, execInfo)
      if (error || replay) return error ?? replay
    }

    let known
    try {
      known = registry.lookup(childId)
    } catch (error) {
      if (exact) return changed('owner-unverified')
      return failedResult('CHILD_LOOKUP_FAILED', `child lookup failed: ${errorMessage(error)}`, {
        role, childId, field: 'childId',
        nextAction: 'Child ownership could not be verified; inspect the registry and retry only after the child is readable.',
      })
    }
    let interrupted
    if (known === undefined && intent === 'continue' && !input.recovery) {
      const proof = await inspectInterrupted(parent, childId, signal, expectedAttemptId ?? execInfo.resumeFromAttemptId)
      if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
      if (proof?.childId === childId && proof.role === role && proof.ok === false) {
        return explicit && proof.failure.reason === 'attempt-superseded' ? changed() : proof.failure
      }
      if (proof?.childId === childId && proof.ok === true) known = interrupted = proof
      else if (exact || execInfo.resumeFromAttemptId !== undefined) return changed('owner-unverified')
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
    const currentIssue = interrupted?.currentIssue ?? (() => {
      if (signal.aborted || !childClaimIsCurrent(childInput) || (input.recovery && !recoveryOwnerIsCurrent(input.recovery))) return 'owner-unverified'
    })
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
      pending.cancel('superseded')
    }

    if (exact) {
      const rejectEarly = reason => {
        const rejected = attachDirectReplay(parentId, input, scope, execInfo, taskId, 'continue')
        if (rejected.error || rejected.replay) return rejected.error ?? rejected.replay
        const result = changed(reason)
        finishReplayRecord(rejected.record, result)
        return result
      }
      const issue = currentIssue()
      if (issue) return rejectEarly(issue)
      let snapshot
      try {
        snapshot = await ledger?.inspectTask?.(taskId)
      } catch {
        return rejectEarly('ledger-unavailable')
      }
      if (snapshot?.ok !== true) return rejectEarly('ledger-unavailable')
      const attempt = snapshot.found === true && snapshot.task?.taskId === taskId
        ? logicalTaskAttempt(snapshot.task.attempts) : undefined
      if (attempt?.attemptId !== expectedAttemptId || attempt.parentId !== parentId
        || attempt.childId !== childId || attempt.role !== role
        || (input.recovery && (known !== input.recovery.known || attempt !== snapshot.task.attempts.at(-1)
          || attempt.state !== 'failed' || attempt.resumableFailure !== true))
        || (!interrupted && !['succeeded', 'failed', 'cancelled'].includes(attempt.state))) return rejectEarly()
      const changedIssue = currentIssue()
      if (changedIssue) return rejectEarly(changedIssue)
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
    let knownSelection
    if (checkLive && !interrupted && replaceMessageId === undefined) {
      let live = intent === 'continue' || failedTurns.has(known) ? verifyResumeIdentity(parentId, childId, known, signal, input.recovery)
        : verifyIdleLiveChild(parentId, childId, known, true)
      if (typeof live.then === 'function') live = await live
      if (signal.aborted) return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
      if (live.error !== undefined) {
        if (input.recovery) return recoveryIdentityFailure(live.error, { role, childId, taskId })
        if (live.error.attemptId) {
          if (!childClaimIsCurrent(childInput) || (execInfo.resumeFromAttemptId && execInfo.resumeFromAttemptId !== live.error.attemptId)) return changed()
          return { ...live.error, role, childId, taskId }
        }
        return failedResult(live.error.code, live.error.message, {
          role,
          childId,
          taskId,
          reason: live.error.reason,
          field: 'childId',
          nextAction: live.error.nextAction,
        })
      }
      knownSelection = live.child ? readSelection(live.child.model?.current?.()) : await coldSelection(childId, signal)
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
      routes = continuationRoutes(config, parent, known)
    } catch (error) {
      return failedResult(
        errorCode(error) ?? 'ROLE_ROUTE_UNAVAILABLE',
        errorMessage(error),
        { role, childId },
      )
    }
    const customPrompt = roleCustomPrompt(config, role)

    const revision = revisionOf(store, config)
    const requestId = requestIdOf(parentId, execInfo, 'continue')

    const automaticReload = interrupted && exact && !explicit
    const automatic = input.recovery || automaticReload
    if (!automatic && (!exact || interrupted)) {
      const capacity = capacityStatus(services.subagents, parent)
      if (!capacity.ok) {
        execInfo.failureStage = 'admission'
        emitGate(taskId, revision, capacity.reason)
        return capacityFailure(capacity, { role, childId, taskId })
      }
    }

    let permit, record
    let guarded
    let result
    const resumeFromAttemptId = interrupted?.attemptId ?? execInfo.resumeFromAttemptId
    const resumeFields = resumeFromAttemptId === undefined ? {} : {
      resumeFromAttemptId, resumeChildId: childId, ...(interrupted && !interrupted.failureClass ? { resumeInterrupted: true } : {}),
    }
    try {
      if (automatic && !admittedPermit) {
        const admissionSignal = input.recovery?.admissionSignal ?? signal
        const admission = await spawnCapacity.acquire({
          subagents: services.subagents, parent, parentId, role, taskId, revision, signal: admissionSignal,
        })
        permit = admission.permit
        if (permit && input.recovery && scope.length) {
          input.recovery.reread = await rereadHints(parent, scope, admissionSignal, [['Since failure', input.recovery.before]])
        }
        if (input.recovery?.cancelled === 'scope') return changed('scope-conflict')
        if (admission.error) return admission.error
        if (signal.aborted) return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
        const issue = interrupted?.currentIssue()
        if (issue) return changed(issue)
        if (input.recovery && !isRecoveryPending(parent, childId, expectedAttemptId)) return changed()
        if (input.recovery?.dependencies && !dependenciesReady(input.recovery.dependencies, parentId)) return changed('dependency-not-ready')
        // Reuse the full identity, attempt, route and scope proof once after waiting.
        // No ledger attempt or writer lock has been taken yet; the permit skips requeueing.
        if (admission.waited) return await continueChild(parent, input, permit)
      }
      const attached = attachDirectReplay(parentId, input, scope, execInfo, taskId, 'continue')
      if (attached.error || attached.replay) return attached.error ?? attached.replay
      record = attached.record
      if (exact && !interrupted) {
        let admissionIssue
        const verifyCurrent = () => {
          admissionIssue = currentIssue()
          if (!admissionIssue) {
            const { error } = verifyIdleLiveChild(parentId, childId, known, true)
            if (error) admissionIssue = recoveryIdentityFailure(error).reason
          }
          return !admissionIssue
        }
        const begun = await ledgerBegin(ledger, {
          taskId, requestId, parentId, role, revision, scopeKeys: [], stage: 'continue', continuation: true,
          continuationChildId: childId, expectedAttemptId, verifyCurrent,
          ...resumeFields,
        })
        if (!begun.ok) {
          result = begun.reason === 'attempt-changed' ? changed(admissionIssue) : gateFailure(begun.reason, { role, childId, taskId })
          return result
        }
        guarded = { begun, check: () => verifyCurrent() ? undefined : changed(admissionIssue), admitted: false }
      }
      result = await attemptContinue({
        parent,
        parentId,
        role,
        prompt,
        childId,
        knownSelection: knownSelection ?? readSelection(input.recovery?.selection ?? failedTurns.get(known)?.selection ?? known.selection),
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
        automaticReload,
        permit: admittedPermit ?? permit,
        changed,
        resumeFields,
        checkLive,
        tracking: input.recovery?.tracking ?? record,
        recovery: input.recovery,
        guarded,
      })
    } catch (error) {
      result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, childId, taskId })
    } finally {
      spawnCapacity.release(permit)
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
        dependsOn, verifyDependencies: dependency => inSameIdleProject(parent, parentId, dependency),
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
    if (result.status === 'completed') result = withDeliveryNotice(result)
    if (result.status === 'accepted' || result.status === 'completed' || result.status === 'failed') {
      const review = handoffReview(parent, result.childId)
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

  function reportInterruption(handoff, reason, parentAgent, failure = recoveryFailure(reason)) {
    const { parentId, childId, role, taskId, attemptId } = handoff
    const aborted = reason === 'abort-unverified'
    emitPhase({ taskId, childId, attemptId, stage: aborted ? 'spawn' : 'continue', state: 'interrupted', reason }, {})
    try {
      const parent = parentAgent ?? serviceOf(ctx, 'agents')?.get?.(parentId)
      const summary = aborted ? `Background ${role} stopped responding without a verified terminal event.`
        : reason === 'recovery-delivery-unknown' ? `Delivery of the automatic continuation for ${role} is unconfirmed (TASK_UNRECONCILED).`
        : `Automatic continuation of ${role} after reload is not confirmed.`
      // Closing a handoff is not proof that a child settled. Reserve the
      // terminal key only for a final refusal, never for uncertain delivery.
      return notifications.send(parent, handoff, failure ? 'recovery-failure' : 'interruption', {
        role: 'user', source: { kind: 'auto-slim:interruption', form: 'notice', summary, senderSessionId: childId },
        content: [{ type: 'text', text: [summary, `Task: ${taskId}`, `Child: ${childId}`, `Attempt: ${attemptId}`,
          ...(failure ? [`Code: ${failure.code}`, `Reason: ${failure.reason}`, `Message: ${failure.message}`,
            `Next action: ${failure.nextAction}`] : [`Reason: ${reason}`]),
          `This is not settlement. Do not wait for the original activation or replay work. ${checkAttempt(handoff)} Verify any pending writes before proceeding.`,
        ].join('\n') }],
      })
    } catch { /* The parent may itself have been unloaded. */ }
  }

  // Interrupt only the live continuation that consumed this exact receipt.
  async function quiesceContinuation(run) {
    if (!run.continuation || !run.accepted || run.requested || run.changed || run.multipleTurns) return
    const turn = run.currentTurn?.()
    const agents = serviceOf(ctx, 'agents')
    const subagents = serviceOf(ctx, 'subagents')
    if (!turn || !run.runId || turn.runId !== run.runId || turn.session !== run.session
      || agents?.get(run.childId) !== run.child || agents.get(run.parentId) !== run.parent
      || run.parent.session !== run.parentSession || run.child.session !== run.session
      || run.child.status !== 'running' || registry.lookup(run.childId) !== run.claim
      || registry.activeTaskIdOf(run.childId) !== run.lockId || activeRuns.get(run.lockId) !== run
      || agents.turnBoundaryOf?.(run.session)?.openTurnStartSeq !== turn.seq || typeof subagents?.interrupt !== 'function') return
    const stop = Promise.withResolvers()
    run.reloadStop = stop
    subagents.interrupt(run.childId, { kind: 'ancestor', agent: run.parent })
    await waitBounded(stop.promise, cancelGraceMs ?? DEFAULT_ACTIVATION_GRACE_MS)
  }

  function dispose() {
    if (shutdown !== undefined) return shutdown
    const reloadCandidates = [...reloadRuns]
    disposed = true
    backgroundResults.dispose()
    try { offProjectChanges?.() } catch {}
    clearPendingSteers()
    const pending = [...active]
    for (const entry of pending) entry.controller.abort(disposeReason)
    spawnCapacity.cancelAll()
    shutdown = (async () => {
      // A sendMessage receipt outlives its tool call. Keep observers installed until
      // the matching run ends; a timeout retires local handles, never a writer fence.
      await Promise.allSettled(pending.map(entry => entry.done))
      await Promise.allSettled(reloadCandidates.map(quiesceContinuation))
      for (const run of reloadCandidates) {
        if (!run.continuation || !run.accepted || run.stopped || run.changed || !run.runId
          || READ_ONLY_ROLES.has(run.role) || activeRuns.get(run.lockId) !== run
          || run.parent.session !== run.parentSession || !run.parent.ctx?.on) continue
        watchWriterStop(run.parent.ctx, run, registry.confirmWriterStopped)
      }
      activeRuns.clear()
      await Promise.allSettled(drainPending())
      const remaining = drainPending()
      if (remaining.length > 0) await Promise.allSettled(remaining)
      for (const run of reloadCandidates) {
        if (run.requested || !(run.accepted || run.backgroundAccepted?.(run.childId))) continue
        const { parentId, childId, taskId, role, attemptId } = run
        const handoff = { parentId, childId, taskId, role, attemptId }
        if (run.reloadStopProof && isAttemptId(attemptId)) {
          reloadHandoffs.push({ ...handoff, stopProof: run.reloadStopProof })
        } else if (run.reloadInterrupted && isAttemptId(attemptId)) reloadHandoffs.push(handoff)
        else if (!run.stopped || run.reloadRecordFailed) await reportInterruption(handoff, run.stopped ? 'persistence' : 'stop-unconfirmed')
      }
      notifications.dispose()
      reloadRuns.clear()
      disposeComplete = true
      spawnCapacity.clear()
      replayRecords.clear()
      terminalReplayKeys.length = 0
      return undefined
    })()
    return shutdown
  }

  function takeReloadHandoffs() {
    const handoffs = reloadHandoffs
    reloadHandoffs = []
    return handoffs
  }

  function reloadNotStarted(handoff) {
    return failedResult('RELOAD_NOT_STARTED', 'This dispatcher closed before sending.', handoff)
  }

  async function recoverReloaded(entry, signal) {
    const { stopProof, ...handoff } = entry
    const { parentId, childId, taskId, role, attemptId } = handoff
    if (disposed) return reloadNotStarted(handoff)
    let stopped
    let stopFailure
    if (stopProof) {
      stopped = await stopProof
      if (signal?.aborted) return { status: 'aborted' }
      if (disposed) return reloadNotStarted(handoff)
      if (stopped !== 'aborted') stopFailure = recoveryFailure('reload-outcome-unverified', handoff)
    }
    const parent = serviceOf(ctx, 'agents')?.get?.(parentId)
    if (!parent) return failedResult('PARENT_UNAVAILABLE', 'The parent is not available for automatic recovery.', handoff)
    if (isTerminalStopReason(stopped)) {
      // A terminal stop permits a diagnosis on this attempt. Only an aborted
      // stop with matching relay, turn, scope and tool evidence permits recovery.
      const proof = await inspectInterrupted(parent, taskId, signal, attemptId, true)
      if (disposed) return reloadNotStarted(handoff)
      if (signal?.aborted) return { status: 'aborted' }
      if (proof?.state === 'unreconciled' && proof.childId === childId && proof.taskId === taskId && proof.role === role) {
        const issue = proof.ok ? proof.currentIssue() : proof.failure.reason
        if (stopFailure || issue) {
          stopFailure ??= recoveryFailure(issue, handoff)
          // Keep the failed proof on the exact stopped attempt, not on a child
          // or a notification that could outlive this owner.
          if (!registry.lookup(childId) && registry.activeTaskIdOf(childId) === undefined
            && !['child-active', 'writer-unconfirmed', 'owner-unverified', 'attempt-superseded'].includes(issue)) {
            await ledgerObserve(ledger, { taskId, childId, attemptId, state: 'unreconciled', reloadRefusal: stopFailure.reason })
          }
        } else if (!await persistLedgerFact(ledger, { taskId, childId, attemptId, state: 'cancelled', reason: RUNTIME_REASONS.PLUGIN_RELOAD })) {
          stopFailure = ledgerPersistenceFailure('The reload cancellation could not be recorded.', handoff)
        }
      }
    }
    const snapshot = await ledger?.inspectTask?.(taskId)
    const attempts = snapshot?.task?.attempts ?? []
    const latest = logicalTaskAttempt(attempts)
    if (signal?.aborted) return { status: 'aborted' }
    if (disposed) return reloadNotStarted(handoff)
    // A handoff is only a wake-up hint. Never turn it into a generic continuation.
    if (registry.lookup(childId) || (latest && (latest.attemptId !== attemptId || latest.verifiedCancellation || latest.state === 'succeeded'))) {
      return { status: 'duplicate' }
    }
    let chain = 0
    for (let i = attempts.length - 1; i >= 0; --i) {
      if (attempts[i].noSend) continue
      if (!attempts[i].recoverableCancellation) break
      chain++
    }
    let result
    if (stopFailure) result = stopFailure
    else if (snapshot?.task?.taskId !== taskId || !latest?.recoverableCancellation || latest.parentId !== parentId
      || latest.childId !== childId || latest.role !== role || parent.session?.id !== parentId
      || parent.session.header?.parentSession !== undefined) {
      result = recoveryFailure('reload-attempt-unverified', handoff)
    } else if (chain > 3) {
      result = recoveryFailure('reload-limit', handoff)
    } else {
      result = await execute(parent, {
        intent: 'continue', role, childId, expectedAttemptId: attemptId, prompt: RELOAD_RECOVERY_PROMPT,
      }, signal, { callId: `reload-${taskId}-${attemptId}-${snapshot.task.attemptSeq}`, resumeFromAttemptId: attemptId })
    }
    if (signal?.aborted || ['accepted', 'completed', 'duplicate'].includes(result.status)) return result
    if (result.code === 'TASK_UNRECONCILED' || result.causeCode === AMBIGUOUS_DELIVERY) {
      await reportInterruption({ ...handoff, attemptId: result.attemptId ?? attemptId }, 'delivery-unknown', parent)
      return result
    }
    const refusal = reportReloadRefusal(parent, handoff, result, signal, stopFailure)
    if (!result.effortRollbackFailed) return refusal
    // A rejected rollback can finish during disposal. Drain its ownership check
    // and single notice before the dispatcher closes notification recording.
    const retention = { dispose: () => refusal }
    pendingRetentions.add(retention)
    return refusal.finally(() => pendingRetentions.delete(retention))
  }

  async function reportReloadRefusal(parent, handoff, result, signal, stopFailure) {
    const { parentId, taskId, childId, role, attemptId } = handoff
    const current = await ledger?.inspectTask?.(taskId)
    const owner = logicalTaskAttempt(current?.task?.attempts)
    // A failed rollback retires the claim and deliberately does not mark the
    // rejected increment noSend. Its failed, unbound attempt is ours, not a new run.
    const ownRejection = result.effortRollbackFailed && result.status === 'failed' && result.taskId === taskId && result.childId === childId
      && owner?.attemptId === result.attemptId && owner?.state === 'failed' && owner.childId === undefined
      && owner.parentId === parentId && owner.role === role
    if (signal?.aborted || (owner && owner.attemptId !== attemptId && !ownRejection)) return result
    if (disposed && owner?.recoverableCancellation && !registry.lookup(childId)) return reloadNotStarted(handoff)
    const failure = recoveryRefusal(result, handoff)
    if (!registry.lookup(childId)) {
      if (stopFailure) await reportInterruption(handoff, failure.reason, parent, failure)
      else await notifications.send(parent, handoff, 'recovery-failure', reloadRecoveryFailureNotice(handoff, failure))
    }
    return failure
  }

  return { execute, inspectInterrupted, verifyResumeIdentity, readBackgroundResult: backgroundResults.read, acknowledgeSteer, runningTaskReview, isRecoveryPending, dispose, takeReloadHandoffs, recoverReloaded, reportReloadIssue: reportInterruption }
}
