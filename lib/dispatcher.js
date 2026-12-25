/**
 * Stage-1 delegation dispatcher used by the orchestrator tool.
 *
 * `execute(parent, args, signal)` resolves one delegation request to a plain
 * JSON result. A first dispatch (or one pipeline stage) reads the live config,
 * resolves the role route chain, resolves effort per candidate, reserves a
 * task in the registry, pre-claims each generated child id before the host
 * `startActivation()`, and waits for the real activation result. Up to three
 * configured fallbacks are tried after preflight or runtime failures, but
 * never after cancellation, and a child that settled with a non-retryable
 * terminal reason is reported as failed rather than silently completed.
 *
 * A request carrying `childId` is a continuation: the registry record must
 * confirm the same parent session and role, the current role route must still
 * resolve to the child's recorded provider/model, and only the increment
 * prompt is sent through the host `sendMessage()`. A changed reasoning effort
 * is moved on the same child with `subagents.selectModel()` after the
 * continuation is registered; a changed provider/model (or permissions) is
 * refused instead. Continuations never spawn a replacement silently and only
 * report `accepted` (never `completed`).
 * Before sending, the registry registers a fresh execution task for that same
 * child (`resume()`), inheriting the original cwd and write scope (an explicit
 * non-empty scope may only narrow it). `accepted` only means the increment was
 * queued: the execution lock stays active until a real `subagent/start` and
 * `subagent/end` pair for this child and parent shares one runId. Late or
 * mismatched events never release the lock, and a refused or aborted send
 * rolls the continuation task back to the previous identity/selection.
 * `inheritContext: true` is refused: every child receives a complete,
 * self-contained task and no parent history is copied.
 *
 * Completion is cross-checked against the real `subagent/start` and
 * `subagent/end` pair (one child id, one parent session, one shared runId,
 * matching activation stopReason) observed through temporary `ctx.on`
 * listeners installed before startActivation() and removed on every path.
 * Missing, late, or mismatched evidence never yields `completed`.
 *
 * A write-capable role (anything outside READ_ONLY_ROLES) that already
 * started and then failed is retried only when that lifecycle pair is
 * verified AND its recorded `tool/call` events contain no side-effecting or
 * unknown tool; otherwise automatic re-dispatch is refused. Preflight
 * failures and start rejections never started a child and may fall back.
 *
 * A direct first dispatch may request bounded background waiting through the
 * internal `execInfo.background === true` plus a non-negative safe-integer
 * `execInfo.backgroundWaitMs` (never from model-facing arguments). Such a
 * dispatch keeps `delivery: 'caller'`: configured fallbacks may still handle
 * clean preflight/start failures until a real child is running, and once the
 * ledger has recorded dispatched+running no further route may start. Only
 * after that running child is established does the budget apply: it waits at
 * most `backgroundWaitMs` for the activation to settle, so a slow preflight
 * or start can make the tool call wait longer than the budget. A child that
 * settled inside the budget keeps the normal completed/failed/aborted result
 * and sends no message. A still-running child returns `accepted` with its
 * real childId/taskId/attemptId; the attempt then continues in this dispatcher
 * with terminal evidence verification, ledger writes, task finish and
 * scopeAudit unchanged. Only after such an accepted job finishes (task lock
 * released and ledger terminal written) does the plugin post one
 * `subagent-settled` notice to the parent Agent through `steer()` (with
 * `followup()` as fallback); delivery failures are contained. `dispose()`
 * aborts and awaits the background job. Pipeline stages and continuations
 * ignore the flags and stay foreground. Internal
 * `execInfo.requireConfirmedStart === true` (only meaningful with background)
 * moves the accepted boundary to an actual host-observed `subagent/start`
 * proof (plus the running ledger write when a ledger exists), so
 * `backgroundWaitMs: 0` still waits through a slow start; if the attempt ends
 * without that proof it returns its normal failure/unreconciled result and
 * never accepted. Without the flag the legacy boundary is unchanged.
 *
 * Pipeline stages run serially from a fresh config read, receive only the
 * previous stage's text result as input, and stop at the first failure. Every
 * emitted route uses the existing `roleRoutes` / `rolePrompt` / `resolveEffort`
 * modules; this dispatcher itself writes no request state and installs no
 * `agent/request` listener.
 *
 * Explicit delegation intent (optional model-facing `args.intent`):
 *   - omitted: all existing automatic spawn/pipeline/childId routing above is
 *     unchanged; failures only receive additive field/nextAction hints.
 *   - "spawn": a new ordinary first dispatch; childId, replaceMessageId and
 *     pipeline are rejected as INVALID_ARGUMENT.
 *   - "append": requires childId and only targets the exact currently active
 *     execution lock and verified live running Agent (replaceMessageId is
 *     allowed; pipeline is rejected). After the provisional correlation record
 *     is registered and immediately before the first send or atomic replace,
 *     it synchronously re-reads activeTaskIdOf(childId) and child.status. A run
 *     that ended, changed lock, or is not running returns
 *     CHILD_RUN_STATE_CHANGED without queuing or starting anything. An inactive
 *     child is never auto-replayed; its nextAction mentions explicit
 *     "continue" only conditionally. It never falls through to continuation.
 *   - "continue": requires childId and rejects replaceMessageId/pipeline. An
 *     active lock is refused; the exact verified live child Agent must report
 *     status "idle" before any config, route, judge, capacity, lock or send
 *     preflight. After that gate it uses the existing continuation resume and
 *     ledger safety path. It never steers.
 *   - Argument, run-state and capacity failures carry stable `field` and
 *     `nextAction` strings. Capacity keeps NO_CAPACITY / CAPACITY_UNAVAILABLE
 *     and the existing wait semantics unchanged; an absent capacity probe is
 *     unknown availability and is refused rather than assumed to have room.
 *
 * Optional timing evidence through the existing `recordEvent` channel:
 *   - `dispatch.requested` and `dispatch.phase` also copy the actual host
 *     ToolExecution `callId` and `rootCallId` plus the actual parent
 *     `sessionId` when the caller supplied them through execInfo. They are
 *     never derived from the synthetic requestId or a generated UUID, so
 *     phases without a real host call omit the link.
 *   - `type: 'dispatch.phase'` with only scalar fields from
 *     `{ type, taskId, attemptId?, childId?, callId?, rootCallId?, stage, state, at, reason? }`.
 *     `state: 'preflight'` is emitted when a spawn stage or continuation starts
 *     its config/route/judge/capacity preflight; `state: 'start-confirmed'` only
 *     after the exact host `subagent/start` observation (and, when a ledger
 *     exists, after its running write succeeded); `state: 'returned'` when a
 *     public execute result with a taskId resolves (reason = its error code when
 *     present). No prompt, child output, route, exception text or object enters
 *     these events. Existing `dispatch.requested`, ledger and capacity gate
 *     events remain unchanged, so preflight, host startup and post-start wait
 *     timings can be read separately.
 *
 * Durable attempts (optional `options.ledger`):
 *   - One logical `taskId` covers all routes, retries, and correction
 *     continuations of the same task; each candidate/round receives a fresh
 *     `attemptId` from `ledger.beginAttempt()` and its own registry execution
 *     lock. `retry: true` is sent only after the previous attempt was observed
 *     failed; a continuation of a normally completed task uses the original
 *     logical taskId with `continuation: true` and a new request identity.
 *   - The request identity is stable only when the host supplies a real call
 *     id (`execute(parent, args, signal, { callId, rootCallId })`), combined
 *     with the parent session, main-task anchor, and stage; internal calls
 *     without one get a per-call UUID. Capacity, cancellation, and active
 *     locks are preflighted before any judge, child, or ledger attempt.
 *   - `ledger.observe()` advances admitted → dispatched → running → a terminal
 *     state only with the real host childId and lifecycle evidence. A refused
 *     begin or a false observe stops the dispatch conservatively: no fallback,
 *     no completed result, and unreconciled or gated states are reported
 *     explicitly. Without a ledger the legacy module contract is preserved.
 *   - Optional `options.onProgress(event)` receives only supplementary progress
 *     the durable ledger cannot know: `failed`/`cancelled` for a first dispatch
 *     that stops before any ledger attempt exists (fixed safe codes, never raw
 *     errors or task text), and for a retry round refused before its next
 *     ledger attempt (1-based `attempt`). Dispatcher capacity is a preflight,
 *     not a queue, so it never emits `waiting` or `starting`; duplicate
 *     active tasks, replays, ledger gates, continuations, and ledger-observed
 *     lifecycle states emit nothing. Callback exceptions and async rejections
 *     are isolated from results and public diagnostics.
 *
 * Registry boundary (lib/task-registry.js):
 *   - `reserve()` returns the same handle while the same task is active. This
 *     dispatcher tracks active task ids synchronously: a duplicate call never
 *     claims, starts, finishes, or releases the active task.
 *     Such a duplicate returns `status: 'accepted'` with
 *     `code: 'TASK_IN_PROGRESS'` rather than a second child.
 *   - One execution lock admits one claimed child. Every candidate/round gets
 *     its own lock: after a preflight or runtime failure the failed lock is
 *     finished before the next lock is reserved, with no await between the
 *     release and the new reservation. After a failed start, `forget(childId)`
 *     releases the claim and a fresh lock is reserved before the next claim.
 *     The resolver receives the stable logical `taskId`, never the lock id.
 *   - Finished/aborted/failed tasks keep the child claim lookup-able for
 *     continuation; each continuation registers its own `resume()` execution
 *     lock, inherits the logical task identity and normalized scope, and
 *     finishes when the child's resumed run reaches a terminal state.
 *
 * Running-child steer updates:
 *   - A `childId` request whose child still owns an active task is not a
 *     continuation. When the child's live Agent is found through
 *     `ctx.agents.get(childId)`, its session identity still names this
 *     parent's registered subagent child, and its status is `running`, the
 *     prompt is queued directly into that Agent's next step with
 *     `child.send(message, 'next-step', false)`: no new child, execution
 *     lock, ledger attempt, route/judge/capacity preflight, model or effort
 *     change happens and nothing wakes an idle Agent. A non-empty `scope` is
 *     refused (`SCOPE_ESCALATION`) because a steer cannot expand or redefine
 *     the original authorization. Active children without a live running
 *     Agent fail closed as `CHILD_TASK_ACTIVE`; identity mismatches fail
 *     closed as `CHILD_ID_MISMATCH` / `CHILD_PARENT_MISMATCH`. The steer
 *     message is a relay user message from the parent, never a new user task.
 *   - An accepted steer receipt reports `deliveryState: 'queued'` and its
 *     actual `messageId`: it is never reported as delivered by the execute
 *     call. A single dispatcher-owned observation watch (one `agent/status`
 *     listener plus one `session/event` listener while anything is pending)
 *     correlates delivery only with the host's real admitted `user/message`
 *     event for the exact verified child Agent/session object, relay source,
 *     parent id, message id and fixed relay prefix. Inbox inserted/claimed
 *     events, status transitions, sends, and child self-reports are never
 *     delivery evidence; fake sessions/sources and duplicate events are
 *     ignored. Optional `options.onMessageProgress(event)` receives one
 *     metadata-only object `{ parentId, taskId, childId, messageId, state, at }`
 *     (at = epoch ms) per state transition, and nothing else: no prompt, child
 *     output, reason text, or role. `queued` is published once only after a
 *     positive submission of an accepted steer/replacement (a send that
 *     returned, or a confirmed replace/append kept tracked); `delivered`,
 *     `not_delivered` (a positive confirmed removal/replacement: remove() true
 *     or a confirmed atomic replace before admission), and `unconfirmed`
 *     (whenever evidence is ambiguous) follow deduplicated state transitions.
 *     The observer replaces parent notices: a state update never calls the
 *     parent's steer()/followup(), and an absent observer, a throw, or a
 *     rejected promise is swallowed without fallback. A record is registered
 *     before the synchronous host mutation. Progress observed during that
 *     submission is buffered, then emitted after `queued`, so an accepted
 *     message always reports `queued` before its later states (including
 *     synchronous admission during send) and never a stale queued after it.
 *     Terminal records are deleted from the tracking map immediately so no
 *     Agent/session reference is retained for resolved messages; stale
 *     replacement ids then fail as unknown/not-pending.
 *   - The next-step queue is not durable. On `agent/status` idle for the exact
 *     verified Agent/session, the dispatcher best-effort withdraws each
 *     still-pending steer with `child.inbox.remove(messageId)`; the host inbox
 *     locates the unique id across next-step and next-turn, including messages
 *     returned by an interrupted-step claim. Only a positive remove() true
 *     confirms withdrawal and reports `not_delivered`. false at idle is not
 *     definitive (admission evidence may be unobservable or another component
 *     may have removed it): it reports `unconfirmed` and keeps the record and
 *     listeners for later admission/retry. A throw likewise reports
 *     `unconfirmed` once and keeps the record and listeners for a later idle
 *     retry or dispose. Dispatcher dispose attempts to withdraw every pending
 *     steer, reports positive removals `not_delivered` and false/throw
 *     `unconfirmed`, then clears every pending record and both listeners.
 *     Withdrawal is best effort, never an absolute guarantee.
 *   - Optional model-facing `replaceMessageId` (only with `childId`) names a
 *     dispatcher-owned, still-pending steer for the same exact active child,
 *     execution lock/logical task, and parent session, verified present once
 *     across the live Agent inbox before any mutation. It is refused as
 *     `CHILD_STEER_REPLACE_CONFLICT` when unknown, mismatched, resolved, no
 *     longer pending, not removable, or when the child has no active task.
 *     Such a request is never reinterpreted as a continuation or allowed to
 *     wake a non-running Agent. When the host inbox exposes `replace()`, the
 *     pending entry is replaced atomically in place; otherwise the dispatcher
 *     uses the safe synchronous fallback order: append the new `next-step`
 *     steer first (a send failure leaves the old instruction pending and
 *     untouched), then remove the old id. If old removal is not confirmed, the
 *     new append is rolled back when possible; if rollback also cannot be
 *     confirmed the result is an explicit `CHILD_STEER_REPLACE_PARTIAL` with
 *     `partial: true`, `queuedMessageId`, `oldState` and `newState`, and any
 *     still-possible queued id stays tracked. A confirmed replacement returns
 *     the new queued receipt plus `replacedMessageId` and
 *     `replacedDeliveryState: 'not_delivered'`, and reports the old message
 *     `not_delivered` with reason `replaced`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { resolveEffort } from './effort.js'
import { activeSchemeOf } from './normalize-config.js'
import { makeCwd } from './path-identity.js'
import { serviceOf } from './ptc-surface.js'
import { READ_ONLY_ROLES, ROLE_IDS, roleGuidance, rolePrompt, roleRoutes } from './roles.js'
import { stableTaskId } from './task-ledger.js'
import {
  abortInfo,
  codedError as dispatchError,
  errorCode,
  errorMessage,
  failedResult,
  isNonArrayObject as isPlainObject,
  isNonEmptyString,
  linkSignal,
  RUNTIME_REASONS,
  shortReason,
} from './runtime-contract.js'
import { inspectScopeCalls } from './task-registry.js'
import {
  awaitActivation,
  confirmedNotStartedCode,
  discardActivation,
  holdUnconfirmedChild,
  inspectActivationHandle,
  isChildLifecycleEvent,
  isTerminalStopReason,
  observeChildLifecycle,
  observedChildStart,
  stopActivation,
  verifyChildTerminalEvidence,
} from './child-lifecycle.js'

const SPAWN_PROVIDER = 'spawn'
/** Primary route plus at most three configured fallbacks. */
const MAX_ATTEMPTS = 4
/** Short bounded wait for capacity on an ordinary first launch. */
const DEFAULT_CAPACITY_WAIT_MS = 1000
/** Bounded FIFO waiters per parent before a truthful queue-limit refusal. */
const DEFAULT_MAX_CAPACITY_QUEUE = 64
/** Bounded process-local terminal replay metadata (active calls are never evicted). */
const MAX_REPLAY_RECORDS = 256
const DURABLE_ATTEMPT_STATES = new Set([
  'planned', 'admitted', 'dispatched', 'running', 'succeeded', 'failed', 'cancelled', 'unreconciled',
])
/** Previous pipeline output is context, not a transcript: keep it bounded. */
const PREVIOUS_RESULT_LIMIT = 8000
const PREVIOUS_RESULT_PREFIX = 'Previous stage result (use it as input only; do not repeat that work):'
const PREVIOUS_RESULT_TRUNCATED = '\n\n[previous stage result truncated]'
/**
 * Tools a write-capable child may have used and still be safe to retry
 * automatically. Anything else (writes, shell, MCP, unknown names) counts as
 * unverified side effects and blocks a runtime fallback.
 */
const RETRY_SAFE_TOOLS = new Set(['read', 'glob', 'grep'])
const AMBIGUOUS_DELIVERY = 'AMBIGUOUS_DELIVERY'
const AMBIGUOUS_DELIVERY_ACTION = 'Do not replay the request or start an automatic fallback. Check the child’s recorded actions and verify whether the provider received the request before any new attempt.'
/** Fixed relay header shared by queued steers and host-admission correlation. */
const STEER_RELAY_PREFIX = 'Running-task update from the parent orchestrator (next-step steer while you are still working; this is not a new task and not a completion notice):\n\n'
/** Largest delay Node timers accept; longer waits are retried in chunks. */
const MAX_TIMER_DELAY = 2_147_483_647
/**
 * Known short refusal codes actually thrown by roleRoutes() in roles.js and
 * accepted by the progress reason allowlist. Any other code or raw text falls
 * back to ROLE_ROUTE_UNAVAILABLE instead of being forwarded.
 */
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
  'continuation-denied': ['TASK_CONTINUATION_DENIED', 'the task ledger refused continuation of this task; only a successfully completed task may be continued by a new request, so start a new full task instead'],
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

/** Map only a durable ledger state supplied by beginAttempt; never infer one. */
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

function capacityStatus(subagents, parent) {
  // An absent capacity probe is unknown availability, never implicit room.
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

/** Trusted host-call identity for ordinary direct spawns only. Inner callId is essential. */
function directReplayKey(parentId, execInfo) {
  if (!isNonEmptyString(parentId) || !isNonEmptyString(execInfo?.callId)) return undefined
  const root = isNonEmptyString(execInfo.rootCallId) ? execInfo.rootCallId : null
  const step = isNonEmptyString(execInfo.stepIdentity) ? execInfo.stepIdentity : null
  return JSON.stringify(['direct-spawn', parentId, root, execInfo.callId, step])
}

/** Canonical hash of launch-affecting payload; raw prompts and output never enter metadata. */
function directPayloadDigest(args, scope) {
  try {
    const payload = JSON.stringify([
      args.role,
      args.prompt,
      args.description ?? null,
      scope,
      args.waitMode ?? null,
    ])
    return createHash('sha256').update(payload, 'utf8').digest('hex')
  } catch {
    return undefined
  }
}

/** Structured refusal for one trusted call identity reused with conflicting data or role. */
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

function replayResultOf(record) {
  const terminal = record.finished === true
  const taskStatus = record.state
  const code = !terminal
    ? 'TASK_IN_PROGRESS'
    : taskStatus === 'unreconciled' ? 'TASK_UNRECONCILED' : 'TASK_DUPLICATE'
  let message
  if (taskStatus === 'queued') {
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

/**
 * Durable-only replay fence after process-local metadata was evicted or lost.
 * A persisted dispatched/running state is not current host evidence. Only a
 * persisted succeeded state is reported completed; unreconciled stays so.
 */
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
    // A store without a readable revision uses zero or the snapshot's revision.
  }
  return Number.isInteger(config?.revision) && config.revision >= 0 ? config.revision : 0
}

function execInfoOf(exec) {
  if (!isPlainObject(exec)) return {}
  try {
    const callId = isNonEmptyString(exec.callId) ? exec.callId : undefined
    const rootCallId = isNonEmptyString(exec.rootCallId) ? exec.rootCallId : undefined
    // Internal-only background request: a malformed or missing budget keeps
    // the ordinary foreground behaviour instead of inventing an unbounded or
    // negative wait. Neither value is ever read from model-facing args.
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
      ...(backgroundWaitMs === undefined ? {} : { background: true, backgroundWaitMs }),
      ...(exec.background === true && exec.requireConfirmedStart === true
        ? { requireConfirmedStart: true }
        : {}),
    }
  } catch {
    return {}
  }
}

/**
 * A request id is stable only when the host supplied a real tool call id.
 * It depends only on durable host identity (parent, call/root ids, stage) and
 * never on an in-memory main-task anchor, so re-hanging that anchor cannot turn
 * the same host request into a runnable new task. Internal direct calls
 * without a call id are single requests and get a fresh UUID.
 */
const DIAGNOSTIC_CALL_ID = /^[\x21-\x7E]{1,512}$/

/**
 * Copies of the actual host ToolExecution ids only. A synthetic request id or
 * generated UUID is never exposed here: an event can link a phase to a real
 * host call or omit the link entirely.
 */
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
    // The actual parent session id scopes id correlation: host call ids are
    // only unique within a session and the evidence channel is global.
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

/** The actual parent session id as a bounded diagnostic identifier, if legal. */
function parentSessionIdOf(parent) {
  try {
    const id = parent?.session?.id
    return typeof id === 'string' && DIAGNOSTIC_CALL_ID.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/** Host-synthetic per-step fallback ids (outer "call-N" and "<outer>:ptc:<n>" inner forms). */
const SYNTHETIC_HOST_CALL_ID = /^call-\d+(?::ptc:\d+)*$/

/** True only when callId or rootCallId uses the host's repeatable synthetic fallback shape. */
function isSyntheticHostFallbackCall(execInfo) {
  return (isNonEmptyString(execInfo.callId) && SYNTHETIC_HOST_CALL_ID.test(execInfo.callId))
    || (isNonEmptyString(execInfo.rootCallId) && SYNTHETIC_HOST_CALL_ID.test(execInfo.rootCallId))
}

function requestIdOf(parentId, execInfo, stage) {
  if (execInfo.callId === undefined) return randomUUID()
  // A real host model step is part of a direct spawn's request identity when
  // supplied: synthesized per-step call ids (for example call-0) must never
  // merge distinct model steps. Legacy non-spawn stages (pipeline and
  // continuation) add the committed step only for the host's repeatable
  // synthetic fallback ids, including inner "<outer>:ptc:<n>" derivations.
  // Opaque host call ids keep their historical ids exactly.
  if (isNonEmptyString(execInfo.stepIdentity)
    && (stage === 'spawn' || isSyntheticHostFallbackCall(execInfo))) {
    return stableTaskId('dispatch-request', parentId, execInfo.rootCallId ?? '', execInfo.callId, stage, execInfo.stepIdentity)
  }
  return stableTaskId('dispatch-request', parentId, execInfo.rootCallId ?? '', execInfo.callId, stage)
}

function logicalTaskIdOf(parentId, requestId, stage, role) {
  return stableTaskId('dispatch-task', parentId, requestId, stage, role)
}

/**
 * Legacy role-derived task ids that could hold a prior record for the same
 * trusted direct request identity. Computed only from dispatcher-owned
 * identity and the fixed role catalog (never from model-facing arguments),
 * bounded to the other supported roles. Used solely as an optional durable
 * begin fence; the dispatcher's own task id stays role-derived as before.
 */
function legacyRolePeerTaskIds(parentId, requestId, stage, role) {
  if (stage !== 'spawn' || !isNonEmptyString(parentId) || !isNonEmptyString(requestId)
    || !ROLE_IDS.includes(role)) return []
  return ROLE_IDS.filter(candidate => candidate !== role)
    .map(candidate => logicalTaskIdOf(parentId, requestId, 'spawn', candidate))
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

function outputText(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function truncatePrevious(text) {
  return text.length <= PREVIOUS_RESULT_LIMIT
    ? text
    : `${text.slice(0, PREVIOUS_RESULT_LIMIT)}${PREVIOUS_RESULT_TRUNCATED}`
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

/** Render only the bounded advisory scope-audit summary for a notice. */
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
  return `Scope audit (advisory, non-blocking): ${parts.join('; ')}. Review touched artifacts if needed.`
}

/**
 * Build the single completion notice posted after an accepted background job
 * has finished. It mirrors the host's `subagent-settled` user-message source
 * (same kind/form/summary/stopReason/senderSessionId) while carrying only the
 * bounded, model-useful completion facts instead of the raw dispatch objects.
 */
function backgroundSettlementMessage(accepted, result) {
  const status = result?.status === 'completed'
    ? 'completed'
    : result?.status === 'aborted' ? 'aborted' : 'error'
  const childId = isNonEmptyString(result?.childId) ? result.childId : accepted.childId
  const role = isNonEmptyString(result?.role) ? result.role : accepted.role
  const taskId = isNonEmptyString(result?.taskId) ? result.taskId : accepted.taskId
  const attemptId = isNonEmptyString(result?.attemptId) ? result.attemptId : accepted.attemptId
  const selection = readSelection(result?.selection) ?? readSelection(accepted.selection)
  const heading = status === 'completed'
    ? 'Background delegation completed.'
    : status === 'aborted' ? 'Background delegation was aborted.' : 'Background delegation failed.'
  const lines = [
    heading,
    `Status: ${isNonEmptyString(result?.status) ? result.status : status}`,
    `Role: ${role}`,
    `Child: ${childId}`,
    `Task: ${taskId}`,
  ]
  if (isNonEmptyString(attemptId)) lines.push(`Attempt: ${attemptId}`)
  const route = noticeRoute(selection)
  if (route !== undefined) lines.push(`Route: ${route}`)
  if (status === 'completed') {
    if (typeof result?.text === 'string' && result.text.length > 0) {
      lines.push('', 'Final text:', result.text)
    } else {
      lines.push('', 'Final text: (none)')
    }
  } else {
    if (isNonEmptyString(result?.code)) lines.push(`Code: ${result.code}`)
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
      stopReason: status,
      senderSessionId: childId,
    },
  }
}

/**
 * Prefer Agent.steer (starts an idle turn, or enters the running parent's next
 * step). A synchronous throw or an unavailable method falls back to followup;
 * a thenable outcome is silenced. Returns the method that accepted the call.
 */
function deliverBackgroundNotice(parent, message) {
  for (const name of ['steer', 'followup']) {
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
      return name
    } catch {
      // Fall through to the next delivery method; notice failures are never
      // allowed to change the finished job's task status or lock release.
    }
  }
  return undefined
}

async function notifyBackgroundSettlement(parent, accepted, result) {
  try {
    deliverBackgroundNotice(parent, backgroundSettlementMessage(accepted, result))
  } catch {
    // A notice failure must never make the finished background job reject.
  }
}

/**
 * Build the host-visible title for an ordinary specialist child. The title is
 * `<role>: <description>` with whitespace/control characters normalized; an
 * empty description stays just `<role>`, and a description that already starts
 * with the same role prefix (`role:` or `role：`) is not prefixed twice.
 * Title text never changes the child name, id, authorization or dedup identity.
 */
function labelFor(role, description) {
  const roleText = typeof role === 'string' ? role.trim() : ''
  if (typeof description !== 'string') return roleText
  const trimmed = description
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (trimmed.length === 0) return roleText
  const prefix = roleText.toLowerCase()
  const candidate = trimmed.toLowerCase()
  if (prefix.length > 0
    && (candidate.startsWith(`${prefix}:`) || candidate.startsWith(`${prefix}：`))) {
    return trimmed
  }
  return prefix.length > 0 ? `${roleText}: ${trimmed}` : trimmed
}

/** Read only the active scheme's custom guidance for this exact role. */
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

/**
 * Resolve the effective configuration for one parent session. Newer stores
 * merge the session-menu override over the global defaults; older/fake stores
 * without `effectiveConfig` fall back to `current()`.
 */
function effectiveConfigFor(store, sessionId) {
  if (typeof sessionId === 'string' && sessionId !== ''
    && typeof store.effectiveConfig === 'function') {
    const config = store.effectiveConfig(sessionId)
    if (config !== undefined && config !== null) return config
  }
  return store.current()
}

/** Current non-empty role guidance plus only the new increment; never the old task. */
function continuationTaskText(prompt, customPrompt) {
  const guidance = roleGuidance(customPrompt)
  return guidance === '' ? prompt : `${guidance}\n\nIncrement:\n${prompt}`
}

/** Choose a host-valid child name once, before claim and startActivation. */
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
    // The host outcome already happened; registry bookkeeping cannot change it.
  }
}

/**
 * Temporarily observe one child's real lifecycle and tool events.
 *
 * Scope audit findings are evaluated and folded into bounded, deduplicated
 * sets as each tool/call event arrives: raw tool arguments (file contents,
 * commands, patch text) are never retained. Unscoped and read-only
 * delegations pass no audit options and skip audit collection entirely.
 * Audit work is advisory and contained; its failures never change the
 * dispatch result or write retry safety, which only depend on observed
 * lifecycle evidence and RETRY_SAFE_TOOLS.
 *
 * An audited observation owns a bounded read-only path-resolution cache and
 * passes it to every tool/call audit in that observation, so repeated observed
 * targets reuse their physical lookup across events. The cache is never shared
 * across children or runs; dispose() removes the listener closure that owns it.
 * Entries are advisory identity lookups only, never writes or authorization.
 *
 * The listeners are installed before startActivation() and released by
 * dispose() on every path. A failed installation makes the caller refuse to
 * start the child; missing event support must never silently pass.
 */
function createChildObservation(ctx, childId, auditOptions) {
  const unsafeToolNames = new Set()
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
      // Advisory audit failures must not affect dispatch or retry safety.
    }
  }

  // The activation result carries only stopReason. Capture the latest committed
  // turn of this exact child during the observed residency, without retaining
  // adapter messages or trusting error-like strings in tool/model output.
  let turn
  let observation
  observation = observeChildLifecycle(ctx, childId, {
    onSessionEvent(session, event) {
      if (session === null || typeof session !== 'object' || session.id !== childId) return
      if (event === null || typeof event !== 'object') return
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        if (observation?.starts.length !== 1 || observation.ends.length !== 0) return
        const number = event.data?.turn
        const seq = event.seq
        if (!Number.isSafeInteger(number) || number < 0 || !Number.isSafeInteger(seq) || seq < 0) {
          turn = undefined
        } else if (event.type === 'turn/start') {
          turn = { session, number, seq, ended: false, ambiguous: false }
        } else if (turn?.session === session && turn.number === number && seq > turn.seq && !turn.ended) {
          turn.ended = true
          const reason = event.data?.reason
          turn.ambiguous = reason?.kind === 'error' && reason.error?.code === AMBIGUOUS_DELIVERY
        } else {
          turn = undefined
        }
        return
      }
      if (event.type !== 'tool/call') return
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const name = data !== undefined && typeof data.name === 'string' ? data.name : undefined
      if (name !== undefined) observeScopeAudit(name, data)
      if (name !== undefined && RETRY_SAFE_TOOLS.has(name)) return
      unsafeToolActivity = true
      unsafeToolNames.add(name ?? '(unnamed)')
    },
  })
  if (observation.error !== undefined) return observation
  return {
    starts: observation.starts,
    ends: observation.ends,
    dispose: observation.dispose,
    watch: observation.watch,
    get ambiguousDelivery() { return turn?.ambiguous === true },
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

/**
 * Validate the task handle returned by `registry.resume()`.
 * A continuation can always be rolled back before the host accepts the send.
 */
function isContinuationTask(task) {
  return task !== null && typeof task === 'object'
    && isNonEmptyString(task.id)
    && typeof task.finish === 'function'
    && typeof task.rollback === 'function'
}

/** Release a continuation task; a finish is the fallback if rollback refuses. */
function rollbackContinuation(task) {
  if (!isContinuationTask(task)) return false
  try {
    if (task.rollback() === true) return true
  } catch {
    // A throwing rollback must still not leave an execution lock behind.
  }
  finishTask(task, 'failed')
  return false
}

/**
 * Best-effort rollback of a host selection change made for a continuation.
 * A fresh signal is used because the caller's signal may be the reason for the
 * rollback. Returns false when the host cannot confirm the previous choice.
 */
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

/**
 * Watch the resumed execution of an existing child without blocking `accepted`.
 *
 * The accepted receipt only proves the increment was queued. The continuation
 * task stays active until a real start/end pair for this exact child and
 * parent shares one runId; late ends of earlier runs, mismatched parents, and
 * ends without an observed start never release it.
 */
function createContinuationObservation(ctx, childId, parentId, onTerminal, onStarted) {
  const startedRunIds = new Set()
  let primaryRunId, primaryStopReason
  const disposers = []
  let settled = false
  let disposed = false
  let started = false
  let terminalPromise

  const dispose = () => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
        // Cleanup must not mask the continuation result.
      }
    }
  }
  const settle = stopReason => {
    if (settled) return terminalPromise
    settled = true
    dispose()
    let outcome
    try {
      outcome = onTerminal(stopReason)
    } catch {
      outcome = undefined
    }
    // onTerminal may need to await a ledger write; abort() exposes that
    // completion so dispose() can wait for it. The terminal callback runs
    // synchronously, so an event-driven end still releases the lock before
    // this promise settles on a later microtask.
    terminalPromise = Promise.resolve(outcome).then(() => undefined, () => undefined)
    return terminalPromise
  }
  const onStart = info => {
    if (settled || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId)) return
    startedRunIds.add(info.runId)
    if (started) return
    started = true
    primaryRunId = info.runId
    if (typeof onStarted === 'function') onStarted()
  }
  const onEnd = info => {
    if (settled || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId) || !startedRunIds.has(info.runId) || !isTerminalStopReason(info.stopReason)) return
    startedRunIds.delete(info.runId)
    if (info.runId === primaryRunId) primaryStopReason = info.stopReason
    // A second matching start can be reported before the first run ends.
    // Keep the writer lock until all observed matching runs have ended.
    if (startedRunIds.size === 0) settle(primaryStopReason)
  }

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
  return {
    dispose,
    /** Settle as aborted exactly once (used by dispatcher teardown). */
    abort() {
      return settle('aborted')
    },
    /** Alias for abort(), for callers that name the operation cancel(). */
    cancel() {
      return settle('aborted')
    },
    get settled() {
      return settled
    },
    get started() {
      return started
    },
  }
}

/**
 * Decide whether a started write-capable child may be retried on a fallback.
 * Only verified lifecycle events plus an observed absence of side-effecting
 * tool calls permit automatic re-dispatch.
 */
function writeRetrySafety(observation, parentId, expectedStopReason) {
  const evidence = verifyChildTerminalEvidence(observation, parentId, expectedStopReason, { parentLabel: 'dispatch' })
  if (!evidence.ok) {
    return {
      ok: false,
      code: 'SIDE_EFFECTS_UNVERIFIED',
      reason: `a write-capable child cannot be retried automatically because its side effects cannot be verified (${evidence.reason})`,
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

/**
 * Create the stage-1 dispatcher.
 *
 * @param {object} ctx - Cordis context exposing the granted `subagents` and `llm` services.
 * @param {{ current(): object, effectiveConfig?(sessionId: string): object }} store - the plugin's config store.
 * @param {{ reserve: Function, lookup: Function, claim: Function, resume: Function, forget: Function }} registry - task registry.
 * @param {{ onJudge?: Function, onRole?: Function, onProgress?: Function, onMessageProgress?: Function }} [options] - optional dynamic-effort judge usage, trusted child-role attribution, supplementary progress and metadata-only message-progress observer hooks.
 * @returns {{ execute: (parent: object, args: object, signal?: AbortSignal) => Promise<object>, dispose: () => Promise<void> }}
 */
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
  function beginAuto(route, parentId, taskId) {
    if (autoUsage === undefined || route.effort !== 'dynamic') return undefined
    const info = { sessionId: parentId, taskId, scope: 'delegation' }
    try { autoUsage.trigger(info) } catch { /* Telemetry is advisory. */ }
    return info
  }
  function noteAuto(info, reason, selection) {
    if (info === undefined) return
    try { autoUsage.noteDecision({ ...info, reason, selection }) } catch { /* Advisory. */ }
  }
  function bindAuto(childId, info, selection, reason) {
    if (info === undefined) return () => {}
    try {
      const release = autoUsage.bindSession(childId, { ...info, selection, reason })
      return () => { try { release?.() } catch { /* Advisory. */ } }
    } catch { return () => {} }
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
      // Attribution must not change the dispatch outcome.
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
  /** In-flight executions: { controller, done }. */
  const active = new Set()
  /** Task ids owned by an in-flight stage in this dispatcher. */
  const activeTaskIds = new Set()
  /** Logical task id for each active execution lock known to this dispatcher. */
  const activeTaskLogicals = new Map()
  /** Continuation lifecycle watchers that outlive the accepted execute() call. */
  const pendingContinuations = new Set()
  /**
   * Locks retained after a start/send rejection that already observed a real
   * child start. Each entry owns its watcher and releases the scope lock on
   * dispatcher dispose if no matching terminal event arrived first.
   */
  const pendingRetentions = new Set()
  /**
   * Every running-child steer created by this dispatcher, keyed by its unique
   * messageId. Final records stay here (bounded only by dispatcher lifetime)
   * so duplicate host events or stale replacement targets never produce a
   * second notice or revive a settled record. Each record carries only ids,
   * the verified live Agent/session, its parent Agent reference and delivery
   * bookkeeping: never the prompt text.
   */
  const steerRecords = new Map()
  /**
   * Records still awaiting admission evidence or confirmed withdrawal:
   * messageId -> record. The agent/status and session/event listeners exist
   * only while this map is non-empty and are removed on the last cleanup or
   * dispatcher dispose.
   */
  const pendingSteers = new Map()
  let steerWatchDisposers = []
  let steerWatchListening = false

  // ── Ordinary first-launch capacity queue ────────────────────────────────
  // Only direct ordinary spawns acquire permits. The queue is process-local
  // and FIFO per parent; it never takes a registry task/scope lock while
  // waiting. A permit is held until the whole spawn job has released its
  // registry lock (or a retained lock is explicitly released). Visibility is
  // corrected only from real subagent start/end events, and every wake is a
  // hint to re-read the host capacity. No token is inferred from stale state.
  const capacityWaitMs = options?.capacityWaitMs ?? DEFAULT_CAPACITY_WAIT_MS
  if (!Number.isSafeInteger(capacityWaitMs) || capacityWaitMs < 0 || capacityWaitMs > MAX_TIMER_DELAY) {
    throw new TypeError('createDispatcher: options.capacityWaitMs must be a non-negative safe integer within timer bounds')
  }
  const maxCapacityQueue = options?.maxCapacityQueue ?? options?.capacityQueueLimit ?? DEFAULT_MAX_CAPACITY_QUEUE
  if (!Number.isSafeInteger(maxCapacityQueue) || maxCapacityQueue < 1) {
    throw new TypeError('createDispatcher: options.maxCapacityQueue must be a positive safe integer')
  }
  /** parentId -> FIFO waiter[] */
  const capacityWaiters = new Map()
  /** Admitted permits for ordinary spawns until their local lock release. */
  const capacityHolds = new Set()
  let capacityDisposers = []
  let capacityListening = false
  const pendingCapacityPumps = new Set()
  let capacityPumpScheduled = false

  function disposeCapacityListeners() {
    capacityListening = false
    const disposers = capacityDisposers
    capacityDisposers = []
    while (disposers.length > 0) {
      try {
        disposers.pop()()
      } catch {
        // A failed listener cleanup must not change a dispatch or block teardown.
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
      // Only a still-pending admission can become visible. A late, duplicate,
      // or invalid start must never revive an ending permit (whose local lock
      // is still held) or a released one (already absent from capacityHolds).
      if (permit === undefined || permit.phase !== 'pending') return
      permit.phase = 'visible'
      // The real host capacity probe now counts this started child, so the
      // pending permit no longer blocks local admission. Re-pump this
      // parent's queue immediately; otherwise a waiter can sit until timeout
      // despite a real free slot (the host already counts reserved startup).
      scheduleCapacityPump(permit.parentId)
    } catch {
      // A wake/visibility hint never changes a dispatch outcome.
    }
  }

  function onCapacityEnd(info) {
    try {
      if (!isPlainObject(info) || typeof info.parentSessionId !== 'string'
        || !isNonEmptyString(info.runId) || !isTerminalStopReason(info.stopReason)) return
      const permit = findCapacityPermit(info)
      // The host has released the child slot, but the plugin may still own the
      // registry lock until activation.result settles. Keep accounting for the
      // permit as locally held until releaseCapacityPermit() actually runs.
      if (permit !== undefined) permit.phase = 'ending'
      scheduleCapacityPump(info.parentSessionId)
    } catch {
      // Events are wake hints only; a later recheck remains authoritative.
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
        try { disposers.pop()() } catch { /* best-effort rollback */ }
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

  function blockingCapacityHolds(parentId) {
    let count = 0
    for (const permit of capacityHolds) {
      if (permit.released || permit.parentId !== parentId) continue
      // A started child is represented by real host running capacity. Pending
      // permits and children whose end was observed but whose local lock still
      // unwinds are not (or no longer) safely representable by host free slots.
      if (permit.phase !== 'visible') count += 1
    }
    return count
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
      try { waiter.signal.removeEventListener('abort', waiter.onAbort) } catch { /* already detached */ }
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
        // Availability became unknowable: fail every queued request closed
        // rather than guess a slot or keep polling indefinitely.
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
      // A real full probe is not an admission: keep FIFO tickets and their
      // original deadline. A later end event or local release pumps again.
      return
    }
    let available = Math.max(0, Math.floor(capacity.limit - capacity.running) - blockingCapacityHolds(parentId))
    while (available > 0 && queue.length > 0) {
      const waiter = queue.shift()
      if (waiter.settled) continue
      waiter.settled = true
      if (waiter.timer !== undefined) {
        clearTimeout(waiter.timer)
        waiter.timer = undefined
      }
      if (waiter.onAbort !== undefined) {
        try { waiter.signal.removeEventListener('abort', waiter.onAbort) } catch { /* already detached */ }
        waiter.onAbort = undefined
      }
      if (queue.length === 0) capacityWaiters.delete(parentId)
      const permit = grantCapacityPermit(waiter.subagents, waiter.parent, parentId)
      waiter.onDequeued?.()
      waiter.resolve({ permit })
      available -= 1
    }
    cleanupCapacityListenersIfIdle()
  }

  async function acquireSpawnCapacity(input) {
    const { subagents, parent, parentId, role, taskId, revision, signal, tracking } = input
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
    const free = capacity.ok ? Math.max(0, Math.floor(capacity.limit - capacity.running)) : 0
    const available = Math.max(0, free - blockingCapacityHolds(parentId))
    if ((queue === undefined || queue.length === 0) && available > 0) {
      // With no wait needed, an unavailable temporary listener must not change
      // the legacy observation-failure boundary below. Queueing, however,
      // requires a real end watcher so cleanup/wakeups cannot be guessed.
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
        settled: false, timer: undefined, onAbort: undefined, resolve,
        onDequeued: () => { if (tracking !== undefined) markReplayState(tracking, 'pending') },
      }
      let list = capacityWaiters.get(parentId)
      if (list === undefined) {
        list = []
        capacityWaiters.set(parentId, list)
      }
      list.push(waiter)
      if (tracking !== undefined) markReplayState(tracking, 'queued')
      emitProgress(parentId, taskId, role, 'waiting')
      // Subscribe before any reentrant observer can abort; an already-aborted
      // signal never fires a newly added listener, so check it afterwards too.
      waiter.onAbort = () => abortCapacityWaiter(waiter)
      signal.addEventListener('abort', waiter.onAbort, { once: true })
      if (signal.aborted) {
        abortCapacityWaiter(waiter)
        return
      }
      waiter.timer = setTimeout(() => timeoutCapacityWaiter(waiter), capacityWaitMs)
      // Close the check/subscribe race: any end event or availability change
      // before or during enqueue is followed by an authoritative recheck.
      scheduleCapacityPump(parentId)
    })
  }

  function bindCapacityPermitChild(permit, childId) {
    if (permit === undefined || permit === null || permit.released || !isNonEmptyString(childId)) return
    permit.childId = childId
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

  // ── Bounded process-local direct-request replay metadata ───────────────
  // Only ids, a payload digest and bounded state flags are retained: never a
  // prompt, tool output, child text, or original result object. Active calls
  // are never evicted; at most MAX_REPLAY_RECORDS terminal entries stay.
  const replayRecords = new Map()
  const terminalReplayKeys = []
  // Actual host ToolStep object -> stable step identity. Committed boundary
  // seq is preferred only while the current step boundary is open ("start").
  // Otherwise a per-step opaque local token keeps distinct step objects apart.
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
          identity = `seq:${boundary.seq}`
        }
      }
    } catch {
      identity = undefined
    }
    if (identity === undefined) identity = `local:${++directStepSequence}`
    directStepAnchors.set(toolStep, identity)
    return identity
  }

  function trimTerminalReplay() {
    while (terminalReplayKeys.length > MAX_REPLAY_RECORDS) {
      const key = terminalReplayKeys.shift()
      const record = replayRecords.get(key)
      if (record?.finished === true) replayRecords.delete(key)
    }
  }

  function attachDirectReplay(parentId, args, scope, execInfo) {
    const key = directReplayKey(parentId, execInfo)
    if (key === undefined) return {}
    const digest = directPayloadDigest(args, scope)
    if (digest === undefined) return {}
    const existing = replayRecords.get(key)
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
      return { replay: replayResultOf(existing) }
    }
    const requestId = requestIdOf(parentId, execInfo, 'spawn')
    const record = {
      key,
      role: args.role,
      taskId: logicalTaskIdOf(parentId, requestId, 'spawn', args.role),
      payloadDigest: digest,
      state: 'pending',
      finished: false,
      attemptId: undefined,
      childId: undefined,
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

  function finishReplayRecord(record, result) {
    if (record === undefined || record === null || record.finished === true) return
    if (result?.status === 'accepted' && result?.background === true) return
    if (result?.status === 'duplicate' || result?.code === 'REQUEST_IDENTITY_CONFLICT') {
      // This metadata entry was only attached for a call that turned out to
      // be a durable-ledger replay or a durable identity conflict. Do not
      // replace that durable answer with a guessed local state; future calls
      // keep consulting the ledger fence.
      if (replayRecords.get(record.key) === record) replayRecords.delete(record.key)
      return
    }
    // Only real verified starts ever populated childId; a terminal result is
    // never allowed to promote an unverified reserved id into that field.
    if (isNonEmptyString(result?.attemptId)) record.attemptId = result.attemptId
    if (isNonEmptyString(result?.code)) record.priorCode = result.code
    record.state = result?.status === 'completed'
      ? 'completed'
      : result?.status === 'aborted'
        ? 'aborted'
        : result?.status === 'failed'
          && (result.code === 'TASK_UNRECONCILED' || result.code === 'CANCEL_CONFIRMATION_FAILED')
          ? 'unreconciled'
          : 'failed'
    record.finished = true
    terminalReplayKeys.push(record.key)
    trimTerminalReplay()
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
      // Diagnostics never change a dispatch result.
    }
  }

  function emitGate(taskId, revision, reason) {
    emitDiagnostic({ type: 'dispatch.gated', taskId, revision, reason })
  }

  /**
   * Supplementary progress for states the durable ledger cannot know. Only
   * fixed short codes and real host identities are exposed; callback
   * exceptions and async rejections never change a dispatch result.
   */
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
      // Progress must never change a dispatch result or its diagnostics.
    }
  }

  /**
   * Report one running-child message state transition through the optional
   * observer. The event is metadata-only and exactly these six fields; the
   * observer is the only consumer (never the parent Agent), and its absence,
   * throw, or rejecting thenable is isolated from host event dispatch.
   */
  function emitMessageProgress(record, state) {
    if (typeof onMessageProgress !== 'function') return
    const event = {
      parentId: record.parentId,
      taskId: record.taskId,
      childId: record.childId,
      messageId: record.messageId,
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
      // Message progress is best effort; no fallback or parent wake exists.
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

  /**
   * Metadata-only timing evidence. Only the documented scalar whitelist is
   * written: type, taskId, optional attemptId/childId, stage, state, at and
   * optional reason. Prompts, routes, exceptions, objects and inferred facts
   * never pass through this helper.
   */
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

  /** Emit the public-call return boundary from already-real result fields. */
  function emitReturnedPhase(args, result, execInfo) {
    if (result === null || typeof result !== 'object') return
    if (!isNonEmptyString(result.taskId)) return
    // A replayed/duplicate call reports prior state only; it is not another
    // progression of the original task.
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

  /**
   * Verify the exact live Agent required for an explicit idle continuation
   * (intent "continue") before any config, route, judge, capacity, lock or
   * send work. Only reads Agent state: nothing is steered or sent here.
   */
  function verifyIdleLiveChild(parentId, childId, known) {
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
    return { ok: true, child, childSession }
  }

  /** @returns {boolean | undefined} whether forget released the claim, or undefined on a throwing registry. */
  function forgetChild(childId) {
    try {
      return registry.forget(childId)
    } catch {
      return false
    }
  }

  /**
   * The host may have applied an effort change it could not confirm or
   * restore. Its real selection is now unknown, so keeping the old registry
   * identity would let a later continuation compare against a stale effort.
   * Cancel the active continuation through forget() so the child must be
   * rebuilt; only fall back to rollback if forget could not release it.
   */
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
        // Only a direct ordinary launch with a trusted host call identity gets
        // request-keyed registry dedup. Legacy/internal calls keep prompt-keyed
        // protection, and scope conflicts are always checked by the registry.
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
        // The registry's raw conflict error names the other active task and its
        // role. Expose only our structured correction, never that ownership.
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
      parent, parentId, role, taskText, promptText, description, routes,
      subagents, llm, config, signal, taskId, requestId, stage, revision, fallbackScope, cwd,
      getCurrentTask, releaseCurrentTask, finishCurrentTask, retainCurrentTask, reserveNextTask,
      background = false, onStarted, requireConfirmedStart = false, execInfo,
      onVerifiedStart, bindCapacityChild, includeDurableState = false,
      identityTaskIds = [],
    } = input
    const attempts = []
    let lastFailure
    let currentAttemptId
    let retry = false
    let retainObservation = false
    let attemptsBegun = 0

    async function observeCurrent(state, extra = {}) {
      if (currentAttemptId === undefined) return true
      return ledgerObserve(ledger, {
        taskId,
        attemptId: currentAttemptId,
        state,
        revision,
        ...extra,
      })
    }

    /** Keep the execution lock through exact lifecycle proof or local teardown. */
    function retainUnconfirmedChild(childId, observation, options) {
      if (disposeComplete) return
      const retained = retainCurrentTask?.()
      if (retained === undefined) return
      retainObservation = true
      holdUnconfirmedChild({
        ...options, childId, parentId, observation, pendingRetentions, observe: observeCurrent,
        onStarted: () => notifyRole({ childId, role, parentId }),
        releaseLock: (status, forget) => retained.release(status, forget ? childId : undefined),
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
        revision,
        scopeKeys,
        stage,
        ...(includeDurableState ? { includeState: true } : {}),
        // Only the initial attempt of a trusted direct spawn fences across
        // its other role-derived task ids; a same-role fallback retry stays
        // on the existing primary task record and is never treated as a
        // conflicting actor role.
        ...(!retry && identityTaskIds.length > 0 ? { identityTaskIds } : {}),
        ...(retry ? { retry: true } : {}),
      })
      if (!begun.ok) {
        if (begun.reason === 'identity-conflict') {
          return {
            error: requestIdentityConflictResult(
              isNonEmptyString(begun.conflict?.role) ? begun.conflict.role : role,
              isNonEmptyString(begun.conflict?.taskId) ? begun.conflict.taskId : taskId,
            ),
          }
        }
        // A real durable state is surfaced as a replay without guessing. A
        // reason-only refusal (including test doubles) keeps the existing gate.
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

    /**
     * Release the failed execution lock, recheck real capacity, and reserve the
     * next lock synchronously. No await may intervene between releasing the old
     * lock and reserving the next one, or another identical request could slip in.
     */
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
      const capacity = capacityStatus(subagents, parent)
      if (!capacity.ok) {
        emitProgress(parentId, taskId, role, 'failed', capacity.code, attemptsBegun + 1)
        if (lockHeld) {
          finishCurrentTask('failed')
          releaseCurrentTask()
        }
        emitGate(taskId, revision, capacity.reason)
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
        emitGate(duplicateTaskId, revision, 'attempt-active')
        return {
          error: duplicateTaskResult(role, next.duplicate, attempts, duplicateTaskId),
        }
      }
      return { ok: true }
    }

    // True once a background dispatch's real child reached dispatched+running.
    // Before that, configured fallbacks may handle clean preflight/start
    // failures; afterwards no further route may ever be started.
    let backgroundStarted = false
    for (let index = 0; index < routes.length; index += 1) {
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

      const autoDecision = beginAuto(route, parentId, taskId)
      let resolved
      try {
        resolved = await resolveEffort({
          llm,
          route,
          parent,
          signal,
          task: taskText,
          config,
          taskId,
          revision,
          ledger,
          recordEvent,
          onJudge,
          sessionId: parent.session.id,
          ...(autoDecision === undefined ? {} : { includeDecisionCode: true }),
        })
      } catch (error) {
        if (!signal.aborted) noteAuto(autoDecision, 'decision-failed')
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
      noteAuto(autoDecision, selection === undefined ? 'decision-failed' : resolved.reasonCode, selection)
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
      // Capacity may have changed while the route/judge preflight was
      // awaiting. Re-read the real host capacity before claiming a child.
      const liveCapacity = capacityStatus(subagents, parent)
      if (!liveCapacity.ok) {
        await observeCurrent('failed', { reason: liveCapacity.reason })
        if (ledger === undefined) emitGate(taskId, revision, liveCapacity.reason)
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
      const childId = randomUUID()
      const childName = childNameFor(role, childId)
      try {
        registry.claim(childId, { parentId, role, selection, taskId: currentTask.id, name: childName,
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
      try { bindCapacityChild?.(childId) } catch { /* Capacity accounting is advisory to the launch. */ }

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
      const observation = createChildObservation(ctx, childId, auditOptions)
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
      const releaseAuto = bindAuto(childId, autoDecision, selection, resolved.reasonCode)
      const disposeObservation = observation.dispose
      observation.dispose = () => {
        releaseAuto()
        disposeObservation()
      }
      try {
      let activation
      try {
        emitRequested(taskId, currentAttemptId, revision, stage, execInfo)
        activation = await subagents.startActivation({
          childId,
          name: childName,
          provider: SPAWN_PROVIDER,
          parent,
          cwd,
          prompt: [{ type: 'text', text: promptText }],
          label: labelFor(role, description),
          agentOptions: selection,
          delivery: 'caller',
          maxDepth: 1,
          signal,
        })
      } catch (error) {
        const startRejectedCode = confirmedNotStartedCode(error, signal)
        const started = observedChildStart(observation, parentId) !== undefined
        if (started || startRejectedCode === undefined) {
          const reason = started ? 'started-before-reject' : RUNTIME_REASONS.START_UNCONFIRMED
          if (started) {
            try { onVerifiedStart?.({ childId, attemptId: currentAttemptId }) } catch { /* advisory */ }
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
        const failure = activationLimit
          ? {
            code: 'NO_CAPACITY',
            message: 'host reported ACTIVATION_LIMIT_REACHED before publishing a child; this is an activation capacity refusal, not a reason to switch models',
            causeCode: startRejectedCode,
          }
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
        // startActivation rejected before a child was established; release the
        // claim and open the next lock only after the failed attempt is durable.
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
          // The host explicitly refused for activation capacity before any
          // child was established. Release already completed above, do not
          // consume or switch to a configured fallback model, and report the
          // capacity meaning with its original host code preserved separately.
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
        if (!hasNext) break
        const retried = await prepareRetryAttempt(false)
        if (retried.error !== undefined) return retried.error
        continue
      }

      const handle = inspectActivationHandle(activation)
      const mismatch = isNonEmptyString(handle.childId) && handle.childId !== childId
      if (!handle.valid || mismatch) {
        // Reject the receipt and silence its result. Successful disposal is
        // binding for an exact valid receipt, or a malformed one that still
        // names our reservation. Unknown identity cannot prove a stop.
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
          // rc.4 receipts expose no runId. Even an apparent lifecycle pair
          // for either id cannot prove the mismatched activation stopped.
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
            try { onVerifiedStart?.({ childId, attemptId: currentAttemptId }) } catch { /* advisory */ }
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



      // The host established exactly the reserved child: this is a real
      // dispatch, so announce the trusted role even if a later ledger/outcome
      // step fails or a retry creates another child.
      notifyRole({ childId, role, parentId })

      const dispatched = await observeCurrent('dispatched', { childId })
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
      // The activation handle is valid and the running observation was
      // recorded. The host's real lifecycle start may still arrive later, so
      // only the exact observed subagent/start event emits start-confirmed.
      // Legacy background callers keep the old wait boundary here; callers
      // that opted into requireConfirmedStart receive onStarted only after
      // that real start proof exists (also without a ledger).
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
            // Replay metadata is advisory to the running child's fate.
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
              // A notification failure must not change the running child's fate.
            }
          }
        } catch {
          // Evidence reporting must never affect the child or the dispatch.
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
            // A notification failure must not change the running child's fate.
          }
        }
      }
      confirmObservedStart()
      if (!startConfirmed) {
        try {
          observation.watch(confirmObservedStart)
        } catch {
          // Losing the timing listener never changes the dispatch outcome.
        }
      }

      const settled = await awaitActivation(activation, signal, activationWaitOptions)
      if (settled.aborted) {
        if (settled.unconfirmed === true) {
          await observeCurrent('unreconciled', { childId, reason: 'cancel-unconfirmed' })
          // Disposal/result did not confirm the child ended, whether or not a
          // start was observed yet. Retain the claim and task/scope lock; the
          // watcher also accepts a late start+end and dispatcher dispose
          // releases it when no end ever arrives.
          retainUnconfirmedChild(childId, observation)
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
        await observeCurrent('cancelled', { childId, reason: 'aborted' })
        // Cancellation dominates: once the caller's signal aborted, a late
        // completion must not be resurrected into a completed result.
        return {
          status: 'aborted',
          role,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          childId,
          ...abortInfo(signal),
        }
      }

      if (settled.resultRejected) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          // The result was rejected but stopping is not confirmed. Never treat
          // this as an ordinary failure that releases the lock or (for a
          // read-only role) falls back to the next route.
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
          await observeCurrent('cancelled', { childId, reason: 'aborted' })
          return {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId,
            ...abortInfo(signal),
            ...(attempts.length === 0 ? {} : { attempts }),
          }
        }
        const failure = {
          code: errorCode(settled.resultError) ?? 'ACTIVATION_RESULT_REJECTED',
          message: errorMessage(settled.resultError),
        }
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          childId,
          ...failure,
        })
        lastFailure = failure
        // A rejected activation result after a valid host handle is not proof
        // that the request was never delivered or that retrying is safe. Stop
        // this task conservatively; the lock/claim cleanup above already ran.
        hasNext = false
        if (hasNext && !READ_ONLY_ROLES.has(role)) {
          const safety = writeRetrySafety(observation, parentId, undefined)
          if (!safety.ok) {
            await observeCurrent('failed', {
              childId,
              reason: shortReason(failure.code, 'child-error'),
            })
            return failedResult(safety.code, safety.reason, {
              role,
              childId,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...(attempts.length === 0 ? {} : { attempts }),
            })
          }
        }
        const recorded = await observeCurrent('failed', {
          childId,
          reason: shortReason(failure.code, 'activation-rejected'),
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
        if (!hasNext) break
        const retried = await prepareRetryAttempt(true)
        if (retried.error !== undefined) return retried.error
        continue
      }

      const result = settled.result
      const stopReason = result !== null && typeof result === 'object' && isTerminalStopReason(result.stopReason)
        ? result.stopReason
        : undefined
      const evidence = stopReason === undefined ? undefined
        : verifyChildTerminalEvidence(observation, parentId, stopReason, { parentLabel: 'dispatch' })
      if (evidence?.ok !== true) {
        // A known result with missing or contradictory events can be stopped
        // via its exact receipt, but it cannot prove completion or a safe write retry.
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
      if (stopReason === 'completed') {
        if (!evidence.ok) {
          await observeCurrent('failed', { childId, reason: 'completion-unverified' })
          return failedResult(
            'COMPLETION_UNVERIFIED',
            `activation reported completed, but the real subagent/start+end evidence could not be confirmed: ${evidence.reason}`,
            {
              role,
              childId,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        const recorded = await observeCurrent('succeeded', { childId })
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
        let scopeAudit
        try {
          scopeAudit = observation.scopeAudit
        } catch {
          scopeAudit = undefined
        }
        return {
          status: 'completed',
          role,
          childId,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          text: outputText(result.output),
          stopReason: 'completed',
          selection,
          ...(scopeAudit === undefined ? {} : { scopeAudit }),
        }
      }
      if (stopReason === 'aborted') {
        await observeCurrent('cancelled', { childId, reason: 'aborted' })
        return {
          status: 'aborted',
          role,
          childId,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
        }
      }
      if (stopReason === 'error') {
        if (signal.aborted) {
          await observeCurrent('cancelled', { childId, reason: 'aborted' })
          return {
            status: 'aborted',
            role,
            childId,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...abortInfo(signal),
            ...(attempts.length === 0 ? {} : { attempts }),
          }
        }
        const uncertainDelivery = evidence?.ok === true && observation.ambiguousDelivery
        const ambiguity = uncertainDelivery ? { causeCode: AMBIGUOUS_DELIVERY, nextAction: AMBIGUOUS_DELIVERY_ACTION } : undefined
        const failure = {
          code: 'CHILD_ERROR',
          message: uncertainDelivery ? 'The child stopped after the provider reported uncertain request delivery.'
            : 'child ended with stopReason error',
          stopReason: 'error',
          ...(uncertainDelivery ? { causeCode: AMBIGUOUS_DELIVERY } : {}),
        }
        if (uncertainDelivery) hasNext = false
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          childId,
          ...failure,
        })
        lastFailure = failure
        if (hasNext && READ_ONLY_ROLES.has(role) && evidence?.ok !== true) {
          // Unlike a verified read-only runtime error, a foreground error
          // without a matching real start/end pair cannot prove safe delivery
          // or a retry-safe terminal outcome. Never auto-switch models here.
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
            await observeCurrent('failed', { childId, reason: 'child-error' })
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
        const recorded = await observeCurrent('failed', { childId, reason: uncertainDelivery ? 'ambiguous-delivery' : 'child-error' })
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
        if (ambiguity !== undefined) {
          return failedResult(failure.code, failure.message, {
            ...ambiguity, role, childId, taskId, stopReason, selection, attempts,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          })
        }
        if (!hasNext) break
        const retried = await prepareRetryAttempt(true)
        if (retried.error !== undefined) return retried.error
        continue
      }
      await observeCurrent('failed', { childId, reason: 'not-completed' })
      return failedResult(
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
      } finally {
        if (!retainObservation) observation.dispose()
      }
    }

    return failedResult(
      lastFailure?.code ?? 'ROLE_ROUTE_UNAVAILABLE',
      lastFailure?.message ?? 'no model route could be prepared',
      {
        role,
        taskId,
        ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
        ...(lastFailure?.stopReason === undefined ? {} : { stopReason: lastFailure.stopReason }),
        attempts,
      },
    )
  }

  /**
   * Resolve the parent's current committed directory once, after any capacity
   * wait and before the task/scope lock. The same absolute value is pinned to
   * every reservation, launch attempt and scope audit in this stage. A
   * present host service is authoritative (and must be readable); only an
   * older/fake host without it may use a valid session header. With no cwd at
   * all, an unscoped legacy launch may still use the process directory, while
   * a declared scope must fail closed rather than resolve against a guess.
   */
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
      tracking,
    } = input
    // Background waiting is an internal direct-first-dispatch option only.
    // Pipeline stages (`stage` is the numeric stage index) never opt in, even
    // if the caller forwarded the flags.
    const backgroundRequested = background === true && stage === 'spawn'
      && Number.isSafeInteger(backgroundWaitMs) && backgroundWaitMs >= 0
    const requireStartProof = backgroundRequested && requireConfirmedStart === true
    const parentId = parent.session.id
    const requestId = requestIdOf(parentId, execInfo, stage)
    const taskId = logicalTaskIdOf(parentId, requestId, stage, role)
    const trustedRequestId = stage === 'spawn' && isNonEmptyString(execInfo?.callId)
      ? requestId
      : undefined
    // Optional durable fence candidates: only a trusted direct spawn supplies
    // them, fixed to the other role-derived legacy task ids for this request.
    const identityTaskIds = trustedRequestId === undefined
      ? []
      : legacyRolePeerTaskIds(parentId, requestId, stage, role)
    emitPhase({ taskId, stage, state: 'preflight' }, execInfo)

    let config
    try {
      config = effectiveConfigFor(store, parentId)
    } catch (error) {
      emitProgress(parentId, taskId, role, 'failed', 'CONFIG_UNAVAILABLE')
      return failedResult('CONFIG_UNAVAILABLE', `configuration could not be read: ${errorMessage(error)}`, { role })
    }
    let routes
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
    // Background routes are NOT truncated here: configured fallbacks may still
    // handle clean preflight/start failures before a real child is running.
    // attemptSpawn disables every further fallback the moment onStarted fires.

    const customPrompt = roleCustomPrompt(config, role)
    let promptText
    try {
      promptText = rolePrompt(role, taskText, customPrompt)
    } catch (error) {
      emitProgress(parentId, taskId, role, 'failed', 'INVALID_ARGUMENT')
      return failedResult(errorCode(error) ?? 'INVALID_ARGUMENT', errorMessage(error), { role })
    }

    const services = servicesFor(false)
    if (services.error) {
      emitProgress(parentId, taskId, role, 'failed', 'SERVICES_UNAVAILABLE')
      return { ...services.error, role }
    }

    const revision = revisionOf(store, config)
    if (signal.aborted) {
      emitProgress(parentId, taskId, role, 'cancelled', 'aborted')
      return { status: 'aborted', role, taskId, ...abortInfo(signal) }
    }

    // Only an ordinary direct first launch queues for capacity. Pipeline
    // stages keep their original ordering/ownership: registry reservation is
    // followed by a single real capacity preflight with no waiting ticket.
    let permit
    if (stage === 'spawn') {
      // Capacity admission happens before any registry execution/scope lock.
      // A queued call owns no task, claim, ledger attempt or child yet.
      const admission = await acquireSpawnCapacity({
        subagents: services.subagents,
        parent, parentId, role, taskId, revision, signal, tracking,
      })
      if (admission.error !== undefined) return admission.error
      permit = admission.permit
    }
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
    /**
     * Keep the current execution lock active after the request that created it
     * was rejected but a real child start was already observed. The returned
     * release() must only be called on the matching run end or dispatcher
     * teardown; until then the active task reservation stays held for this task.
     */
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

    // The real attempt job: terminal evidence verification, ledger writes,
    // task finish/lock release and observation cleanup all stay inside it.
    // In background mode this promise outlives the `accepted` public result.
    const job = (async () => {
      try {
        let result
        try {
          result = await attemptSpawn({
            parent,
            parentId,
            role,
            taskText,
            promptText,
            description,
            routes,
            subagents: services.subagents,
            llm: services.llm,
            config,
            signal,
            taskId,
            requestId,
            stage,
            cwd,
            revision,
            fallbackScope: scope,
            background: backgroundRequested,
            ...(backgroundRequested ? { onStarted } : {}),
            ...(requireStartProof ? { requireConfirmedStart: true } : {}),
            execInfo,
            ...(tracking === undefined ? {} : {
              onVerifiedStart: info => noteReplayStart(tracking, info),
            }),
            bindCapacityChild: childId => bindCapacityPermitChild(permit, childId),
            // Only a proven trusted direct-spawn request opts into durable
            // refusal-state reporting. Legacy/internal, pipeline, continuation
            // and council ledger calls keep their original beginAttempt shape.
            includeDurableState: tracking !== undefined && trustedRequestId !== undefined,
            ...(identityTaskIds.length === 0 ? {} : { identityTaskIds }),
            getCurrentTask: () => currentTask,
            releaseCurrentTask,
            finishCurrentTask,
            retainCurrentTask,
            reserveNextTask: () => acquireTask(),
          })
        } catch (error) {
          result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, taskId })
        }
        // A durable-only replay is reported as status "duplicate"; its fresh
        // placeholder registry reservation was never a real attempt and must
        // still be released with a valid registry terminal status.
        finishCurrentTask(result.status === 'completed' ? 'completed' : result.status === 'aborted' ? 'aborted' : 'failed')
        return result
      } finally {
        for (const id of ownedTaskIds) {
          activeTaskIds.delete(id)
          activeTaskLogicals.delete(id)
        }
        ownedTaskIds.clear()
        // A retained/rejected activation lock owns its permit until its own
        // release; every ordinary completion releases only after cleanup.
        if (!permitInRetention) releaseCapacityPermit(permit)
      }
    })()
    // Once accepted has been returned nobody awaits `job` at the call site;
    // this outcome wrapper (and the explicit catch below) make sure a later
    // failure can never surface as an unhandled rejection.
    const jobOutcome = job.then(
      result => {
        finishReplayRecord(tracking, result)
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

    // A child that settles inside the post-running budget, or an attempt that
    // fails before any running child is established, returns its normal
    // completed/failed/aborted result. `accepted` is only possible after the
    // ledger recorded dispatched+running for the real child id, so a receipt
    // is never returned without a child.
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
      message: 'the child is still running in the background; its final result arrives later as one subagent-settled notice in the parent inbox, so this accepted receipt is not the child\'s result',
    })

    // The budget starts only now, after the real child was recorded running.
    // Preflight/startup may have taken arbitrarily long before this point.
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
      // Cancellation dominates a just-expired budget: never accept after the
      // signal aborted; wait for the attempt's honest aborted/unreconciled end.
      if (signal.aborted) return (await jobOutcome).result
      remaining = backgroundDeadline - Date.now()
    }
    const acceptedResult = accepted()
    // Only an accepted receipt gets the one completion notice, and only after
    // the job has finished its terminal evidence check, ledger terminal write,
    // task finish/lock release and observation cleanup. Tracking the combined
    // promise keeps dispatcher.dispose() alive through the notice as well.
    const tracked = job
      .then(result => notifyBackgroundSettlement(parent, acceptedResult, result), () => undefined)
      .catch(() => undefined)
    if (typeof trackBackground === 'function') {
      try {
        trackBackground(tracked)
      } catch {
        // Tracking is advisory; losing it must not change the accepted result.
      }
    }
    return acceptedResult
  }

  async function runPipeline(parent, stages, args, scope, signal, execInfo) {
    const results = []
    let previousText = ''
    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index]
      if (signal.aborted) {
        return { status: 'aborted', ...abortInfo(signal), stages: results }
      }
      const stageResult = await runSpawnStage(parent, {
        role: stage.role,
        taskText: stageTaskText(previousText, stage.prompt),
        description: args.description,
        scope,
        signal,
        stage: String(index),
        execInfo,
      })
      results.push(stageResult)
      if (stageResult.status !== 'completed') {
        return { ...stageResult, stages: results }
      }
      previousText = typeof stageResult.text === 'string' ? stageResult.text : ''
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
      subagents, llm, config, customPrompt, signal, taskId, requestId, revision, execInfo,
    } = input
    if (signal.aborted) {
      return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
    }

    let selection
    let autoDecision
    let autoReason
    let temperature
    let lastFailure
    const compatibleRoutes = knownSelection === undefined ? routes : routes.filter(route =>
      route.provider === knownSelection.provider && route.model === knownSelection.model)
    if (compatibleRoutes.length === 0) {
      return failedResult(
        'CHILD_ROUTE_CHANGED',
        'the current role has no route for this child’s provider and model; start a new full task instead of continuing this child',
        { role, childId, taskId },
      )
    }
    for (const route of compatibleRoutes) {
      if (signal.aborted) {
        return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
      }
      const info = beginAuto(route, parentId, taskId)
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
          ...(info === undefined ? {} : { includeDecisionCode: true }),
        })
        const candidate = readSelection(resolved?.selection)
        noteAuto(info, candidate === undefined ? 'decision-failed' : resolved.reasonCode, candidate)
        if (candidate === undefined) {
          lastFailure = { code: 'INVALID_SELECTION', message: 'resolveEffort returned no usable selection' }
          continue
        }
        selection = candidate
        temperature = route.temperature
        autoDecision = info
        autoReason = resolved.reasonCode
        break
      } catch (error) {
        if (!signal.aborted) noteAuto(info, 'decision-failed')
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
      noteAuto(autoDecision, 'selection-failed')
      return failedResult(
        'CHILD_ROUTE_CHANGED',
        'the role route provider or model changed since this child was created; changing the provider, model, or permissions cannot be applied to an existing child; start a new full task instead of continuing this child',
        { role, childId, taskId },
      )
    }
    // Only the reasoning effort may move on an existing child. The host
    // records it for future steps without adding a message or starting a run.
    const effortChanged = knownSelection !== undefined
      && knownSelection.reasoningEffort !== selection.reasoningEffort
    if (effortChanged
      && (subagents === null || typeof subagents !== 'object'
        || typeof subagents.selectModel !== 'function')) {
      noteAuto(autoDecision, 'selection-failed')
      return failedResult(
        'CHILD_EFFORT_CHANGE_UNAVAILABLE',
        'the role effort changed since this child was created, but ctx.subagents.selectModel() is unavailable so its effort cannot be changed safely; start a new full task instead',
        { role, childId, taskId },
      )
    }
    if (signal.aborted) {
      return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
    }
    // Re-read real capacity after route/effort preflight and before taking
    // the execution lock; the host limit may have changed meanwhile.
    const liveCapacity = capacityStatus(subagents, parent)
    if (!liveCapacity.ok) {
      emitGate(taskId, revision, liveCapacity.reason)
      return capacityFailure(liveCapacity, { role, childId, taskId })
    }

    let continuation
    try {
      continuation = registry.resume(childId, {
        parentId,
        role,
        prompt,
        scope,
        selection,
        ...(temperature === undefined ? {} : { temperature }),
      })
    } catch (error) {
      if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
      if (errorCode(error) === 'SCOPE_CONFLICT') {
        // The registry's raw conflict error names the other active task, its
        // role, and the absolute lease. Expose only this structured refusal.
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
    activeTaskIds.add(lockId)
    activeTaskLogicals.set(lockId, logicalId)
    if (signal.aborted) {
      rollbackContinuation(continuation)
      unregisterActiveTask(lockId)
      return { status: 'aborted', role, childId, taskId: logicalId, ...abortInfo(signal) }
    }

    // Register first, then move the child to the new effort. A failed or
    // cancelled selection releases the registration and restores the child's
    // previous choice, so an accepted increment never runs at a silent default.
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
        if (!signal.aborted) noteAuto(autoDecision, 'selection-failed')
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

    const scopeKeys = Array.isArray(continuation.scopeKeys)
      ? [...continuation.scopeKeys]
      : Array.isArray(scope) ? [...scope] : []

    let attemptId
    let observation
    let releaseAuto = () => {}
    let startedSeen = false
    let retention
    let ledgerChain = Promise.resolve()
    let ledgerChainOk = true
    const enqueueLedger = job => {
      if (ledger === undefined) return ledgerChain
      ledgerChain = ledgerChain.then(async () => {
        if (!ledgerChainOk) return
        const ok = await job()
        if (ok !== true) ledgerChainOk = false
      }, () => {
        ledgerChainOk = false
      })
      return ledgerChain
    }

    // The ledger decides whether this new request may continue the logical
    // task. A rejected gate is rolled back before any increment is sent.
    const begun = await ledgerBegin(ledger, {
      taskId: logicalId,
      requestId,
      parentId,
      role,
      revision,
      scopeKeys,
      stage: 'continue',
      continuation: true,
    })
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
    attemptId = begun.attemptId
    const admitted = await ledgerObserve(ledger, {
      taskId: logicalId,
      ...(attemptId === undefined ? {} : { attemptId }),
      state: 'admitted',
      revision,
    })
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

    // The accepted receipt only queues the increment. Watch the resumed run's
    // real start/end pair so the execution lock and ledger attempt can only
    // advance or finish on observed evidence.
    observation = createContinuationObservation(ctx, childId, parentId, stopReason => {
      releaseAuto()
      pendingContinuations.delete(observation)
      if (retention !== undefined) {
        retention.released = true
        pendingRetentions.delete(retention)
      }
      let terminalWrite
      if (ledger !== undefined) {
        const state = stopReason === 'completed'
          ? 'succeeded'
          : stopReason === 'aborted' ? 'cancelled' : 'failed'
        terminalWrite = enqueueLedger(() => ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state,
          childId,
          revision,
          ...(state === 'succeeded' ? {} : { reason: state === 'cancelled' ? 'aborted' : 'child-error' }),
        }))
      }
      finishTask(continuation, continuationTaskStatus(stopReason))
      unregisterActiveTask(lockId)
      return terminalWrite
    }, () => {
      startedSeen = true
      const reportContinueStartConfirmed = () => emitPhase({
        taskId: logicalId,
        ...(attemptId === undefined ? {} : { attemptId }),
        childId,
        stage: 'continue',
        state: 'start-confirmed',
      }, execInfo)
      const recordedStart = enqueueLedger(async () => {
        const dispatched = await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'dispatched',
          childId,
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
      if (ledger === undefined) reportContinueStartConfirmed()
      else void recordedStart.then(() => {
        if (ledgerChainOk) reportContinueStartConfirmed()
      }, () => {})
    })
    if (observation.error !== undefined) {
      if (ledger !== undefined) {
        await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: 'failed',
          revision,
          reason: 'observation-unavailable',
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
    releaseAuto = bindAuto(childId, autoDecision, selection, autoReason)

    emitRequested(logicalId, attemptId, revision, 'continue', execInfo)
    let messageId
    try {
      messageId = await subagents.sendMessage(parent, childId, [{
        type: 'text',
        text: continuationTaskText(prompt, customPrompt),
      }], { signal })
    } catch (error) {
      if (startedSeen) {
        // The host started a run and then rejected the send. Do not restore
        // the old selection or release the identity or scope lock until the
        // matching real run end arrives.
        await ledgerChain
        if (ledger !== undefined) {
          await ledgerObserve(ledger, {
            taskId: logicalId,
            attemptId,
            state: 'unreconciled',
            childId,
            revision,
            reason: 'started-before-reject',
          })
        }
        if (!observation.settled) {
          retention = {
            released: false,
            dispose() {
              if (retention.released) return
              retention.released = true
              pendingRetentions.delete(retention)
              releaseAuto()
              observation.dispose()
              pendingContinuations.delete(observation)
              finishTask(continuation, 'aborted')
              unregisterActiveTask(lockId)
            },
          }
          pendingRetentions.add(retention)
        }
        return failedResult(
          'TASK_UNRECONCILED',
          `sendMessage rejected after a real subagent/start was observed for child ${JSON.stringify(childId)}; the increment outcome is unreconciled and no rollback or respawn was attempted; verify the previous task and child state before deciding any further dispatch`,
          {
            role,
            childId,
            taskId: logicalId,
            ...(attemptId === undefined ? {} : { attemptId }),
            reason: 'started-before-reject',
            ...(errorCode(error) === undefined ? {} : { causeCode: errorCode(error) }),
          },
        )
      }
      releaseAuto()
      observation.dispose()
      pendingContinuations.delete(observation)
      if (ledger !== undefined) {
        await ledgerObserve(ledger, {
          taskId: logicalId,
          attemptId,
          state: signal.aborted ? 'cancelled' : 'failed',
          revision,
          reason: signal.aborted ? 'cancelled' : shortReason(errorCode(error), 'send-failed'),
        })
      }
      const selectionRestored = hostSelectionChanged
        ? await restoreHostSelection(subagents, parent, childId, knownSelection)
        : true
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
      const cause = errorCode(error)
      return failedResult(
        'CHILD_CONTINUATION_UNAVAILABLE',
        `child ${JSON.stringify(childId)} can no longer be continued under this parent${cause === undefined ? '' : ` (${cause})`}; start a new full task with a new child instead: ${errorMessage(error)}${selectionRestored ? '' : ' The changed effort could not be restored on the child; its continuation identity was discarded.'}`,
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
          // Roll back a partial listener installation without masking failure.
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
        // A teardown failure must not turn an event or dispose into a throw.
      }
    }
  }

  /**
   * Record one dispatcher-owned delivery transition. delivered/not_delivered
   * are terminal and stop the observation listeners once nothing is pending;
   * unconfirmed keeps the record pending so a later idle retry, admission
   * event, replacement, or dispose can resolve it. Each state produces at most
   * one metadata-only onMessageProgress event; duplicate host events never
   * repeat it. While the record's synchronous submission is still being
   * evaluated (it is registered before the host mutation, but queued is not
   * yet published), observed states are held and emitted after queued once
   * the submission succeeds. A refused submission releases only real evidence.
   */
  function updateSteerState(record, state, reason) {
    if (record === undefined || record === null || record.pending !== true) return
    if (record.deliveryState === 'delivered' || record.deliveryState === 'not_delivered') return
    record.deliveryState = state
    record.reason = reason
    if (state === 'delivered' || state === 'not_delivered') {
      record.pending = false
      pendingSteers.delete(record.messageId)
      // Terminal records are dropped immediately: no Agent/session reference
      // survives resolution, so duplicate events and stale ids are simply
      // unknown and cannot grow dispatcher memory without bound.
      steerRecords.delete(record.messageId)
      if (pendingSteers.size === 0 && steerWatchListening) removeSteerWatch()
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
    parentId, role, childId, taskId, activeTaskId, agent, session, messageId,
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
      notifiedStates: new Set(),
      submitting: true,
      queuedPublished: false,
      heldStates: [],
    }
    steerRecords.set(messageId, record)
    pendingSteers.set(messageId, record)
    return record
  }

  /** Emit states observed during synchronous submission after their queued event. */
  function flushHeldSteerStates(record) {
    while (record.heldStates.length > 0) {
      emitMessageProgress(record, record.heldStates.shift())
    }
  }

  /**
   * Publish queued exactly once after a positive submission for this message.
   * The record stays in submitting mode until buffered evidence has been
   * emitted in order, so a reentrant observer callback cannot overtake it.
   */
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

  /** Release buffered evidence without queued for a refused or rolled-back submission. */
  function releaseHeldSteerStates(record) {
    if (record === undefined || record === null) return
    flushHeldSteerStates(record)
    record.submitting = false
  }

  /** Drop a provisional record for a steer mutation that was cleanly refused. */
  function discardSteerRecord(record) {
    if (record === undefined || record === null) return
    if (record.pending === true) {
      record.pending = false
      pendingSteers.delete(record.messageId)
      steerRecords.delete(record.messageId)
      if (pendingSteers.size === 0 && steerWatchListening) removeSteerWatch()
    }
    releaseHeldSteerStates(record)
  }

  /**
   * The host session/event feed is the only admission evidence: the event is
   * published post-commit for a real user/message appended to the model-visible
   * surface. inbox inserted/claimed/returned state, status transitions, sends,
   * and child self-reports are never treated as delivery. Only the exact
   * stored Agent session object and the relay source/id/prefix generated here
   * are accepted; a fake session, other source, or duplicate event is ignored.
   */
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
      updateSteerState(record, 'delivered', 'admitted_user_message')
    } catch {
      // Host event publication is never broken by delivery observation.
    }
  }

  /**
   * On idle, attempt the host Inbox.remove(messageId) for every still-pending
   * steer belonging to the exact verified Agent/session. remove searches both
   * next-step and next-turn (including returned claims). Only true confirms
   * the update was withdrawn (not_delivered). false is ambiguous: the event
   * feed may be unobservable or another component may have removed it, so it
   * is reported unconfirmed and kept for later admission/retry. A throw or
   * unexpected result is likewise unconfirmed, keeping the record and both
   * listeners for a later idle event or dispose retry.
   */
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
      // Status observation must never break the host's event dispatch.
    }
  }

  /**
   * Best-effort withdraw every pending steer on dispose. A confirmed remove is
   * not_delivered; false/throw/missing remove cannot distinguish a claimed
   * in-flight message from an absent one during teardown, so it is reported
   * unconfirmed. Records and both listeners are always cleared.
   */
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
    }
    pendingSteers.clear()
    steerRecords.clear()
    if (steerWatchListening || steerWatchDisposers.length > 0) removeSteerWatch()
  }

  /** Read-only inventory of one message id across both host inbox queues. */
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

  /** Best-effort synchronous remove used only for rollback/confirmation. */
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

  /** Roll back a newly appended replacement; never throws or wakes the agent. */
  function rollbackNewSteer(agent, messageId) {
    const outcome = tryRemoveSteerMessage(agent, messageId)
    const inventory = steerInventory(agent, messageId)
    const cleared = outcome === 'removed' || (inventory.ok && inventory.count === 0)
    return {
      cleared,
      present: inventory.ok ? inventory.count > 0 : undefined,
    }
  }

  /**
   * Queue one next-step steer update into an already running child. This path
   * is intentionally synchronous: it validates the registered claim, the live
   * Agent/session identity, and any replaceMessageId target, installs the
   * idle-withdrawal and admission-observation watch, calls the low-level host
   * inbox path (never a waking sendMessage/steer), and returns an accepted
   * receipt with deliveryState 'queued' (never delivered). It touches no
   * routes, models, effort, capacity, ledger attempts, or locks. Later
   * delivered/not_delivered/unconfirmed evidence is reported only through the
   * optional onMessageProgress observer as metadata-only events; nothing is
   * sent, woken, or relayed to the parent. queued is published only after a
   * positive submission and always before evidence observed during that
   * synchronous submission.
   */
  function steerActiveChild(input) {
    const { parentId, role, prompt, childId, scope, known, taskId, replaceMessageId, activeTaskId, intent } = input
    const strictAppend = intent === 'append'
    const base = { role, childId, taskId }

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
    const message = {
      id: messageId,
      role: 'user',
      content: [{
        type: 'text',
        text: `${STEER_RELAY_PREFIX}${prompt}`,
      }],
      source: {
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: parentId,
      },
    }

    // Register the new id before any synchronous send/replace mutation so a
    // host observer that admits it during that call can correlate the event.
    // Progress stays buffered until the submission is accepted, then queued
    // is emitted before that buffered evidence. A clean refusal below discards
    // this provisional record without a queued event.
    const provisionalRecord = registerSteerRecord({
      parentId,
      role,
      childId,
      taskId,
      activeTaskId,
      agent: child,
      session: childSession,
      messageId,
    })

    // Explicit append only: after pre-registering the correlation record and
    // immediately before the first host mutation (send or atomic replace),
    // re-check the exact active execution lock and live child status. A run
    // that ended or changed is never silently continued, steered, respawned,
    // or allowed to queue a stale message.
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

    const acceptedReceipt = (replaced) => ({
      status: 'accepted',
      delivery: 'steer',
      deliveryState: 'queued',
      role,
      childId,
      taskId,
      messageId,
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
      if (replaceRecord.pending !== true
        || replaceRecord.deliveryState === 'delivered'
        || replaceRecord.deliveryState === 'not_delivered') {
        // The old update resolved reentrantly inside inbox.replace (for
        // example an admitted user/message). Never claim it was replaced:
        // withdraw the new append when possible, exactly like the fallback path.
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
      if (replaceConfirmed && oldAfter.ok && oldAfter.count === 0 && newAfter.ok && newAfter.count === 1) {
        updateSteerState(replaceRecord, 'not_delivered', 'replaced')
        publishQueuedSteer(provisionalRecord)
        return acceptedReceipt(true)
      }
      if (oldAfter.ok && oldAfter.count === 1 && newAfter.ok && newAfter.count === 0) {
        discardSteerRecord(provisionalRecord)
        const detail = replaceThrew ? 'inbox.replace threw' : 'inbox.replace did not confirm the replacement'
        return failedResult(
          'CHILD_STEER_FAILED',
          `the live Agent inbox could not replace steer update ${JSON.stringify(replaceMessageId)} (${detail}); the previous update remains pending and nothing new was queued`,
          { ...base, reason: 'steer-replace-failed', replaceMessageId },
        )
      }
      // Not a clean replacement: withdraw the new id when it may be queued so
      // the previous instruction is not lost or duplicated silently.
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
      // An absent old id without a positive replace/remove confirmation may
      // still be a claimed in-flight message; report it unconfirmed, never as
      // definite failure or delivery.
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

    // Host inbox without replace(): send the replacement first without waking
    // the driver, then remove the old id. A send failure leaves the old
    // instruction untouched; a removal failure rolls the new append back.
    try {
      send.call(child, message, 'next-step', false)
    } catch {
      discardSteerRecord(provisionalRecord)
      return failedResult(
        'CHILD_STEER_FAILED',
        `the live Agent for child ${JSON.stringify(childId)} rejected the replacement next-step steer send; the previous update ${JSON.stringify(replaceMessageId)} remains pending and was not removed`,
        { ...base, reason: 'steer-replace-send-failed', replaceMessageId },
      )
    }
    const afterSend = steerInventory(child, messageId)
    if (afterSend.ok && afterSend.count === 0) {
      discardSteerRecord(provisionalRecord)
      return failedResult(
        'CHILD_STEER_FAILED',
        `the replacement next-step steer for child ${JSON.stringify(childId)} was not queued by the synchronous send; the previous update ${JSON.stringify(replaceMessageId)} remains pending and was not removed`,
        { ...base, reason: 'steer-replace-send-failed', replaceMessageId },
      )
    }
    if (!afterSend.ok || afterSend.count !== 1) {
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
    if (removeOutcome === 'removed') {
      updateSteerState(replaceRecord, 'not_delivered', 'replaced')
      publishQueuedSteer(provisionalRecord)
      return acceptedReceipt(true)
    }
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
    // The old id is no longer in a queue but the removal did not confirm it.
    // It may have been claimed for a step and still be admitted: report the
    // old state as unconfirmed, withdraw the new append when possible, and
    // keep the old record tracked for admission/idle resolution.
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
    const { role, prompt, childId, scope, signal, execInfo, replaceMessageId, intent } = input
    const parentId = parent.session.id

    let known
    try {
      known = registry.lookup(childId)
    } catch (error) {
      return failedResult('CHILD_LOOKUP_FAILED', `child lookup failed: ${errorMessage(error)}`, {
        role, childId, field: 'childId',
        nextAction: 'Child ownership could not be verified; inspect the registry and retry only after the child is readable.',
      })
    }
    if (known === null || known === undefined || typeof known !== 'object') {
      return failedResult('CHILD_NOT_FOUND', `child ${JSON.stringify(childId)} is not registered; start a new full task instead`, {
        role, childId, field: 'childId',
        nextAction: 'Use the childId returned by the original dispatch, or use intent "spawn" for a new child.',
      })
    }
    if (known.parentId !== parentId) {
      return failedResult('CHILD_PARENT_MISMATCH', 'child belongs to another parent session; cross-parent continuation is refused; start a new full task instead', {
        role, childId, field: 'childId',
        nextAction: 'Use a childId created by this same parent session, or use intent "spawn" for a new child.',
      })
    }
    if (known.role !== role) {
      return failedResult('CHILD_ROLE_MISMATCH', `child is registered to role ${JSON.stringify(known.role)}, not ${JSON.stringify(role)}; start a new full task instead`, {
        role, childId, field: 'role',
        nextAction: 'Pass the role this child was created with, or use intent "spawn" for a new child.',
      })
    }
    if (!ROLE_IDS.includes(role)) {
      return failedResult('UNKNOWN_ROLE', 'the ordinary orchestrator cannot append to or continue a council seat, synthesizer, or unsupported child role; no message was queued and no run was started', {
        role, childId, field: 'childId',
        nextAction: 'Let the existing council finish, or use the explicit council entry for a separate authorized review. Use orchestrator only for ordinary expert children.',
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

    // An active execution task turns this childId request into a running-child
    // steer update (or a fail-closed refusal), never a new continuation. This
    // check happens before any continuation service, config, route, judge,
    // selection or capacity preflight so a steer creates no new attempt/lock.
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

    if (intent === 'append') {
      if (!activeTaskVerified) {
        return failedResult(
          'CHILD_RUN_STATE_CHANGED',
          `the dispatcher could not verify an active execution lock for child ${JSON.stringify(childId)}, so intent "append" queued nothing and started no new run; inspect the child state before retrying`,
          {
            role, childId, taskId, reason: 'run-state-unverified', field: 'childId',
            nextAction: 'The active run could not be verified; inspect the child and retry append only against a verified active run.',
          },
        )
      }
      if (activeTaskId === undefined) {
        return failedResult(
          'CHILD_RUN_STATE_CHANGED',
          `child ${JSON.stringify(childId)} has no active execution run, so intent "append" queued nothing and started no new run; if its previous run ended and the child is verified idle, retry with intent "continue"`,
          {
            role, childId, taskId, reason: 'not-active', field: 'childId',
            nextAction: 'No active run: if the child completed and is verified idle, retry with intent "continue"; do not replay this append automatically.',
          },
        )
      }
      return steerActiveChild({
        parentId,
        role,
        prompt,
        childId,
        scope,
        known,
        taskId,
        activeTaskId,
        replaceMessageId,
        signal,
        intent: 'append',
      })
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
      const live = verifyIdleLiveChild(parentId, childId, known)
      if (live.error !== undefined) {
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

    if (intent === undefined && activeTaskId !== undefined) {
      return steerActiveChild({
        parentId,
        role,
        prompt,
        childId,
        scope,
        known,
        taskId,
        activeTaskId,
        replaceMessageId,
        signal,
      })
    }
    if (intent === undefined && replaceMessageId !== undefined) {
      // A replacement names one pending running-child steer. Once the child has
      // no active execution lock it can never be reinterpreted as a continuation
      // (nor wake an idle Agent): refuse before any continuation service,
      // config, route, judge, selection, or capacity preflight runs.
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

    // Preflight real capacity before any judge call, host selection change,
    // or continuation lock acquisition can happen.
    const capacity = capacityStatus(services.subagents, parent)
    if (!capacity.ok) {
      emitGate(taskId, revision, capacity.reason)
      return capacityFailure(capacity, { role, childId, taskId })
    }

    // A continuation adds no child; `registry.resume()` registers a fresh
    // execution lock for the same identity after the direct parent/role checks
    // above. The logical task id is inherited, never re-derived per round.
    let result
    try {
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
      })
    } catch (error) {
      result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, childId, taskId })
    }
    return result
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
    if (intent !== undefined && intent !== 'spawn' && intent !== 'append' && intent !== 'continue') {
      return invalidArgument(
        'intent must be "spawn", "append", or "continue" when supplied',
        'intent',
        'Omit intent for legacy auto-routing, or use "spawn", "append", or "continue".',
      )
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

    // Explicit intent validation owns every cross-field rule. Legacy requests
    // (intent omitted) keep their original validation order and routing below.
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
      // Validate every stage prompt/role before the first child starts.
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
        ...(args.replaceMessageId === undefined ? {} : { replaceMessageId: args.replaceMessageId }),
        intent,
        scope,
        signal,
        execInfo,
      })
    }
    const parentId = parent.session.id
    // Attach before capacity admission, route/judgment work or any start for
    // this trusted direct-spawn identity. The digest detects conflicting data;
    // only ids/state are retained, never a prompt or output.
    const attached = attachDirectReplay(parentId, args, scope, execInfo)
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
      result = await runSpawnStage(parent, {
        role: args.role,
        taskText: args.prompt,
        description: args.description,
        scope,
        signal,
        stage: 'spawn',
        execInfo,
        tracking,
        // Only a direct first dispatch (no pipeline, no childId) may opt into
        // the internal bounded background wait. Continuations and pipeline
        // stages above never receive these fields.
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
    }
    finishReplayRecord(tracking, result)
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
    /**
     * Track a background attempt job with this execute() entry. The public
     * promise below may return `accepted` long before the job settles, while
     * entry.done (awaited by dispose()) and the active-set membership last
     * until every tracked job has settled and released its locks.
     */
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
      const stepIdentity = directStepIdentityOf(parent, info.toolStep)
      if (stepIdentity !== undefined) info.stepIdentity = stepIdentity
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
          // Detach failures never belong to the dispatch result.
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

  /**
   * Abort every pending continuation and dispose every retained lock. Returns
   * the terminal-write promises exposed by continuation observations so
   * dispose can wait until their ledger state is recorded. Sets are snapshotted
   * because both callbacks delete themselves from the live sets.
   */
  function drainPending() {
    const waits = []
    for (const observation of [...pendingContinuations]) {
      try {
        const result = observation.abort()
        if (result !== undefined && result !== null && typeof result.then === 'function') {
          waits.push(Promise.resolve(result).catch(() => {}))
        }
      } catch {
        // A failed abort must not prevent the remaining locks from draining.
      }
    }
    for (const retention of [...pendingRetentions]) {
      try {
        const result = retention.dispose()
        if (result !== undefined) waits.push(Promise.resolve(result).catch(() => {}))
      } catch {
        // Teardown must release as much as it can without masking other cleanup.
      }
    }
    return waits
  }

  function dispose() {
    if (shutdown !== undefined) return shutdown
    disposed = true
    // Best-effort withdraw every pending running steer, then remove all
    // records and the withdrawal listener; no timer or listener is left
    // behind by a disposed dispatcher, and a failed inbox removal is contained.
    clearPendingSteers()
    // First drain what is already pending, then abort active work. Active work
    // can add a continuation observation or a retained lock while it unwinds;
    // that is why the same drain is repeated after every active execution has
    // settled. Truly late additions after completion are not left holding a
    // lock because all tracked active work is already done by then.
    const pending = [...active]
    const waits = drainPending()
    for (const entry of pending) {
      try {
        entry.controller.abort(dispatchError('DISPATCHER_DISPOSED', 'dispatcher was disposed'))
      } catch {
        // An aborted controller cannot reject this loop.
      }
    }
    // Abort listeners normally settle every waiter synchronously. Remove any
    // remaining ticket/timer/listener explicitly so teardown cannot leak one.
    cancelAllCapacityWaiters()
    shutdown = (async () => {
      await Promise.allSettled(pending.map(entry => entry.done))
      waits.push(...drainPending())
      await Promise.allSettled(waits)
      // One final synchronous drain catches a retention added by a terminal
      // callback that ran while the terminal ledger writes were awaited.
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

  return { execute, dispose }
}
