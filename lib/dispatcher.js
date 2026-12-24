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
 * ignore the flags and stay foreground.
 *
 * Pipeline stages run serially from a fresh config read, receive only the
 * previous stage's text result as input, and stop at the first failure. Every
 * emitted route uses the existing `roleRoutes` / `rolePrompt` / `resolveEffort`
 * modules; this dispatcher itself writes no request state and installs no
 * `agent/request` listener.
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
 *   - The next-step queue is not durable. A single dispatcher-owned
 *     `agent/status` listener best-effort withdraws each still-pending steer
 *     when that Agent turns idle by calling `child.inbox.remove(messageId)`.
 *     The host inbox locates that unique id across next-step and next-turn,
 *     including messages returned to next-turn by an interrupted-step claim.
 *     A successful remove call (true when withdrawn, false when already
 *     consumed) clears the record and listener when empty; a throwing remove
 *     keeps the record and listener for a later idle event or dispose.
 *     Dispatcher dispose attempts to withdraw every remaining pending steer
 *     before clearing all records and removing the listener. Withdrawal is
 *     best effort if the host inbox rejects removal, never an absolute
 *     guarantee.
 */
import { randomUUID } from 'node:crypto'
import { resolveEffort } from './effort.js'
import { activeSchemeOf } from './normalize-config.js'
import { serviceOf } from './ptc-surface.js'
import { READ_ONLY_ROLES, ROLE_IDS, roleGuidance, rolePrompt, roleRoutes } from './roles.js'
import { stableTaskId } from './task-ledger.js'
import { inspectScopeCalls } from './task-registry.js'
import {
  awaitActivation,
  createRetainedChildWatch,
  discardActivation,
  inspectActivationHandle,
  isChildLifecycleEvent,
  observeChildLifecycle,
  startObservationAfterRejection,
  stopActivation,
  verifyChildTerminalEvidence,
} from './child-lifecycle.js'

const SPAWN_PROVIDER = 'spawn'
/** Primary route plus at most three configured fallbacks. */
const MAX_ATTEMPTS = 4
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
const SHORT_REASON = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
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
  'attempt-active': ['TASK_IN_PROGRESS', 'the task ledger reports an attempt is already active for this task; no new attempt was started'],
  unreconciled: ['TASK_UNRECONCILED', 'the task ledger reports an unfinished attempt that cannot be reconciled; verify the previous task and its child state before deciding whether any further dispatch is safe'],
  duplicate: ['TASK_DUPLICATE', 'this request was already recorded for the task; the duplicate was not dispatched'],
  'retry-denied': ['TASK_RETRY_DENIED', 'the task ledger refused an automatic retry; no fallback was started'],
  'continuation-denied': ['TASK_CONTINUATION_DENIED', 'the task ledger refused continuation of this task; only a successfully completed task may be continued by a new request, so start a new full task instead'],
  closed: ['TASK_LEDGER_CLOSED', 'the task ledger is closed; nothing was started'],
  'storage-unavailable': ['TASK_LEDGER_UNAVAILABLE', 'task ledger storage is unavailable; nothing was started and no fallback was attempted'],
  persistence: ['TASK_LEDGER_PERSISTENCE', 'the task ledger could not persist the attempt; the dispatch was stopped conservatively'],
})

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function errorCode(error) {
  return error !== null && typeof error === 'object'
    && typeof error.code === 'string' && error.code.length > 0
    ? error.code
    : undefined
}

function routeFailureReason(error) {
  const code = errorCode(error)
  return code !== undefined && ROUTE_FAILURE_REASONS.has(code) ? code : 'ROLE_ROUTE_UNAVAILABLE'
}

function errorMessage(error) {
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

function failedResult(code, message, extra = {}) {
  return { status: 'failed', ...extra, code, message }
}

function dispatchError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function shortReason(value, fallback) {
  return typeof value === 'string' && SHORT_REASON.test(value) ? value : fallback
}

function gateFailure(reason, extra = {}) {
  const [code, message] = GATE_FAILURES[reason]
    ?? ['TASK_GATED', 'the task ledger refused the attempt; nothing was started']
  return failedResult(code, message, { ...extra, reason })
}

function ledgerPersistenceFailure(message, extra = {}) {
  return failedResult('TASK_LEDGER_PERSISTENCE', message, { ...extra, reason: 'persistence' })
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
  return { ok: false, reason: isNonEmptyString(result?.reason) ? result.reason : 'invalid' }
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
  if (subagents === null || typeof subagents !== 'object' || typeof subagents.capacityOf !== 'function') {
    return { ok: true }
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
  return { ok: true }
}

function capacityFailure(status, extra = {}) {
  return failedResult(
    status.code,
    status.code === 'NO_CAPACITY'
      ? 'no subagent capacity is available for this dispatch; no judge, attempt, or child was started'
      : 'subagent capacity could not be determined for this dispatch; no judge, attempt, or child was started',
    { ...extra, reason: status.reason },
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
    const backgroundWaitMs = exec.background === true
      && Number.isSafeInteger(exec.backgroundWaitMs)
      && exec.backgroundWaitMs >= 0
      ? exec.backgroundWaitMs
      : undefined
    return {
      ...(callId === undefined ? {} : { callId }),
      ...(rootCallId === undefined ? {} : { rootCallId }),
      ...(backgroundWaitMs === undefined ? {} : { background: true, backgroundWaitMs }),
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
function requestIdOf(parentId, execInfo, stage) {
  if (execInfo.callId === undefined) return randomUUID()
  return stableTaskId('dispatch-request', parentId, execInfo.rootCallId ?? '', execInfo.callId, stage)
}

function logicalTaskIdOf(parentId, requestId, stage, role) {
  return stableTaskId('dispatch-task', parentId, requestId, stage, role)
}

function abortInfo(signal) {
  if (signal.aborted !== true || signal.reason === undefined) return {}
  const reason = signal.reason
  const code = errorCode(reason)
  const message = errorMessage(reason)
  return {
    ...(code === undefined ? {} : { code }),
    ...(message.length === 0 ? {} : { message }),
  }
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

function linkSignal(external) {
  const controller = new AbortController()
  if (external === undefined) return { controller, detach() {} }
  if (external === null || typeof external !== 'object'
    || typeof external.aborted !== 'boolean'
    || typeof external.addEventListener !== 'function'
    || typeof external.removeEventListener !== 'function') {
    throw new TypeError('signal must be an AbortSignal when supplied')
  }
  const onAbort = () => {
    controller.abort(external.reason ?? dispatchError('DISPATCH_ABORTED', 'dispatch was aborted'))
  }
  if (external.aborted) onAbort()
  else external.addEventListener('abort', onAbort, { once: true })
  return {
    controller,
    detach() {
      try {
        if (!external.aborted) external.removeEventListener('abort', onAbort)
      } catch {
        // A detaching listener must not turn a settled dispatch into a failure.
      }
    },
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

  const observation = observeChildLifecycle(ctx, childId, {
    onSessionEvent(session, event) {
      if (session === null || typeof session !== 'object' || session.id !== childId) return
      if (event === null || typeof event !== 'object' || event.type !== 'tool/call') return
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
    if (typeof onStarted === 'function') onStarted()
  }
  const onEnd = info => {
    if (settled || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId) || !startedRunIds.has(info.runId)) return
    startedRunIds.delete(info.runId)
    settle(typeof info.stopReason === 'string' ? info.stopReason : undefined)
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
 * @param {{ onJudge?: Function, onRole?: Function, onProgress?: Function }} [options] - optional dynamic-effort judge usage, trusted child-role attribution and supplementary progress hooks.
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
   * Running-child next-step steers awaiting an idle withdrawal check:
   * messageId -> { childId, agent }. The single agent/status listener exists
   * only while this map is non-empty and is removed on the last cleanup or
   * dispatcher dispose.
   */
  const pendingSteers = new Map()
  let steerStatusDisposer
  let steerStatusListening = false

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

  function emitRequested(taskId, attemptId, revision, stage) {
    emitDiagnostic({
      type: 'dispatch.requested',
      taskId,
      ...(attemptId === undefined ? {} : { attemptId }),
      revision,
      stage,
    })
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

  function reserveRaw(parentId, role, prompt, scope, cwd, logicalTaskId, stage) {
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
      subagents, llm, config, signal, taskId, requestId, stage, revision, fallbackScope,
      getCurrentTask, releaseCurrentTask, finishCurrentTask, retainCurrentTask, reserveNextTask,
      background = false, onStarted,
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

    /**
     * Retain the current task lock and child claim after a real start was
     * observed but the terminal state is still unconfirmed. The watcher
     * releases them only on a matching subagent/end for this child, parent
     * and an already observed runId; dispatcher dispose releases them if no
     * end ever arrives.
     */
    function retainStartedChild(childId, observation) {
      // Dispatcher teardown already drained every retained lock. A retention
      // cannot appear after all active executions settled in normal flow, but
      // if one ever does, do not leave it holding a lock forever: the caller
      // returns and its normal task finish releases what is left.
      if (disposeComplete) return false
      const retained = typeof retainCurrentTask === 'function' ? retainCurrentTask() : undefined
      if (retained === undefined) return false
      let released = false
      let retentionEntry
      let watch
      const finishRetained = stopReason => {
        if (released) return
        released = true
        if (retentionEntry !== undefined) pendingRetentions.delete(retentionEntry)
        if (watch !== undefined) watch.dispose()
        observation.dispose()
        if (ledger !== undefined) {
          const state = stopReason === 'completed'
            ? 'succeeded'
            : stopReason === 'aborted' ? 'cancelled' : 'failed'
          void ledgerObserve(ledger, {
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            state,
            childId,
            revision,
            ...(state === 'succeeded'
              ? {}
              : { reason: state === 'cancelled' ? 'aborted' : 'child-error' }),
          })
        }
        retained.release(continuationTaskStatus(stopReason))
      }
      watch = createRetainedChildWatch(ctx, childId, parentId, observation, finishRetained)
      if (watch.error === undefined) {
        retainObservation = true
        retentionEntry = {
          dispose() {
            if (released) return
            released = true
            pendingRetentions.delete(retentionEntry)
            watch.dispose()
            observation.dispose()
            retained.release('aborted')
          },
        }
        pendingRetentions.add(retentionEntry)
        watch.checkExisting()
      } else {
        // A real start was seen but no end watcher can be installed;
        // never leave an unobservable lock behind.
        retained.release('failed')
      }
      return watch.error === undefined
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
        ...(retry ? { retry: true } : {}),
      })
      if (!begun.ok) return { error: gateFailure(begun.reason, { role, taskId }) }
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
          next.error.code === 'REGISTRY_INVALID' ? 'REGISTRY_INVALID' : 'REGISTRY_RESERVE_FAILED',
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
        registry.claim(childId, { parentId, role, selection, taskId: currentTask.id, name: childName })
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

      let auditOptions
      if (!READ_ONLY_ROLES.has(role)) {
        try {
          auditOptions = {
            scopeKeys: currentTask.scopeKeys,
            cwd: parent?.session?.header?.cwd ?? process.cwd(),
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
      try {
      let activation
      try {
        emitRequested(taskId, currentAttemptId, revision, stage)
        activation = await subagents.startActivation({
          childId,
          name: childName,
          provider: SPAWN_PROVIDER,
          parent,
          prompt: [{ type: 'text', text: promptText }],
          label: labelFor(role, description),
          agentOptions: selection,
          delivery: 'caller',
          maxDepth: 1,
          signal,
        })
      } catch (error) {
        // A rejection is only conclusively "not started" when no real
        // subagent/start was observed for this reserved child. Evidence that
        // the child started before the rejection makes the outcome ambiguous;
        // it must be recorded as unreconciled and never blindly re-dispatched.
        if (await startObservationAfterRejection(observation)) {
          // Persist the real start evidence before the unreconciled state so
          // recovery can recognize this attempt as started and reconcile it.
          notifyRole({ childId, role, parentId })
          await observeCurrent('dispatched', { childId })
          await observeCurrent('unreconciled', { childId, reason: 'started-before-reject' })
          retainStartedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            `startActivation rejected after a real subagent/start was observed for child ${JSON.stringify(childId)}; the outcome is unreconciled and no fallback was started; verify the previous task and child state before deciding any further dispatch`,
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              reason: 'started-before-reject',
              ...(errorCode(error) === undefined ? {} : { causeCode: errorCode(error) }),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        if (signal.aborted) {
          await observeCurrent('cancelled', { reason: 'cancelled' })
          const forgotten = forgetChild(childId)
          if (forgotten === false) {
            finishCurrentTask('failed')
            releaseCurrentTask()
          } else {
            releaseCurrentTask()
          }
          return {
            status: 'aborted',
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            ...abortInfo(signal),
            ...(attempts.length === 0 ? {} : { attempts }),
          }
        }
        const failure = { code: errorCode(error) ?? 'ACTIVATION_START_FAILED', message: errorMessage(error) }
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
        if (!hasNext) break
        const retried = await prepareRetryAttempt(false)
        if (retried.error !== undefined) return retried.error
        continue
      }

      const handle = inspectActivationHandle(activation)
      if (!handle.valid) {
        // Give an already-scheduled bad-handle child the same one-turn chance
        // to publish subagent/start that a rejected startActivation gets. One
        // fixed turn only catches synchronous or microtask-near late starts;
        // it is not proof that no start can arrive later.
        await startObservationAfterRejection(observation)
        // Dispose and silence any result promise on the rejected handle; it
        // must not surface as an unhandled rejection after this dispatch fails.
        const stopped = await discardActivation(activation, activationWaitOptions)
        const invalidExtra = {
          role,
          taskId,
          ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
          ...(attempts.length === 0 ? {} : { attempts }),
        }
        if (observation.starts.length > 0) {
          notifyRole({ childId, role, parentId })
          await observeCurrent('dispatched', { childId })
          await observeCurrent('unreconciled', { childId, reason: 'invalid-activation' })
          // A real start was observed even though the handle is invalid: keep
          // the claim and active task lock until a matching terminal end
          // confirms the child's state (or dispose releases them).
          retainStartedChild(childId, observation)
          if (stopped.confirmed !== true) {
            return failedResult(
              'TASK_UNRECONCILED',
              'host startActivation returned an invalid activation handle and its disposal could not be confirmed; the observed child claim and task/scope lock are retained and no fallback was started',
              {
                ...invalidExtra,
                childId,
                reason: 'stop-unconfirmed',
                causeCode: 'INVALID_ACTIVATION',
                ...(stopped.timedOut === true ? { timedOut: true } : {}),
              },
            )
          }
          return failedResult('INVALID_ACTIVATION', 'host startActivation returned an invalid activation handle', {
            ...invalidExtra,
            childId,
          })
        }
        if (stopped.confirmed !== true) {
          // Disposal did not confirm that nothing was established. Keep the
          // reserved claim and task/scope lock; the watcher accepts a late
          // start and its matching end (dispatcher dispose releases it when no
          // end ever arrives).
          await observeCurrent('unreconciled', { childId, reason: 'stop-unconfirmed' })
          retainStartedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            'host startActivation returned an invalid activation handle and its disposal could not be confirmed; the reserved child claim and task/scope lock are retained and no fallback was started',
            {
              ...invalidExtra,
              childId,
              reason: 'stop-unconfirmed',
              causeCode: 'INVALID_ACTIVATION',
              ...(stopped.timedOut === true ? { timedOut: true } : {}),
            },
          )
        }
        if (observation.ends.length > 0) {
          await observeCurrent('unreconciled', { childId, reason: 'invalid-activation' })
        } else {
          await observeCurrent('failed', { reason: 'invalid-activation' })
        }
        // No child was established: never leave a continuable identity or an
        // active task lock behind for an invalid activation handle.
        if (forgetChild(childId) === false) finishCurrentTask('failed')
        releaseCurrentTask()
        return failedResult('INVALID_ACTIVATION', 'host startActivation returned an invalid activation handle', invalidExtra)
      }
      const actualChildId = handle.childId
      if (actualChildId !== childId) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          // The mismatched child may already be running. Do not forget the
          // reserved claim, finish the task, or release its scope lock; retain
          // them until a matching end or dispatcher dispose.
          await observeCurrent('unreconciled', { childId: actualChildId, reason: 'stop-unconfirmed' })
          retainStartedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            `host established child ${JSON.stringify(actualChildId)} instead of the reserved id ${JSON.stringify(childId)} and the mismatched activation could not be confirmed stopped; the reserved claim and task/scope lock are retained and no fallback was started`,
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId: actualChildId,
              ...(attempts.length === 0 ? {} : { attempts }),
              reason: 'stop-unconfirmed',
              causeCode: 'CHILD_ID_MISMATCH',
              ...(stopped.timedOut === true ? { timedOut: true } : {}),
            },
          )
        }
        await observeCurrent('failed', { reason: 'child-id-mismatch' })
        if (forgetChild(childId) === false) finishCurrentTask('failed')
        releaseCurrentTask()
        return failedResult(
          'CHILD_ID_MISMATCH',
          `host established child ${JSON.stringify(actualChildId)} instead of the reserved id ${JSON.stringify(childId)}`,
          {
            role,
            taskId,
            ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
            childId: actualChildId,
            ...(attempts.length === 0 ? {} : { attempts }),
          },
        )
      }

      // The host established exactly the reserved child: this is a real
      // dispatch, so announce the trusted role even if a later ledger/outcome
      // step fails or a retry creates another child.
      notifyRole({ childId, role, parentId })

      const dispatched = await observeCurrent('dispatched', { childId })
      if (!dispatched) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          await observeCurrent('unreconciled', { childId, reason: 'stop-unconfirmed' })
          retainStartedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            'the task ledger could not record the dispatched child and its disposal could not be confirmed; the child claim and task/scope lock are retained and no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
              reason: 'stop-unconfirmed',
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
          await observeCurrent('unreconciled', { childId, reason: 'stop-unconfirmed' })
          retainStartedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            'the task ledger could not record the running child and its disposal could not be confirmed; the child claim and task/scope lock are retained and no fallback was started',
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
              reason: 'stop-unconfirmed',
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
      // The real child is established and durable as dispatched+running. From
      // here on a background dispatch may never fall back or retry, and the
      // wait budget starts: calling onStarted marks that boundary even if the
      // receiver's own callback throws.
      if (background === true) {
        backgroundStarted = true
        hasNext = false
        if (typeof onStarted === 'function') {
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

      const settled = await awaitActivation(activation, signal, activationWaitOptions)
      if (settled.aborted) {
        if (settled.unconfirmed === true) {
          await observeCurrent('unreconciled', { childId, reason: 'cancel-unconfirmed' })
          const detail = settled.disposeError !== undefined
            ? errorMessage(settled.disposeError)
            : settled.resultError !== undefined
              ? errorMessage(settled.resultError)
              : 'the child did not settle within the cancellation grace period'
          // Disposal/result did not confirm the child ended, whether or not a
          // start was observed yet. Retain the claim and task/scope lock; the
          // watcher also accepts a late start+end and dispatcher dispose
          // releases it when no end ever arrives.
          retainStartedChild(childId, observation)
          return failedResult(
            'CANCEL_CONFIRMATION_FAILED',
            `cancellation could not be confirmed: ${detail}`,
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

      if (settled.resultError !== undefined) {
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          // The result was rejected but stopping is not confirmed. Never treat
          // this as an ordinary failure that releases the lock or (for a
          // read-only role) falls back to the next route.
          await observeCurrent('unreconciled', { childId, reason: 'stop-unconfirmed' })
          retainStartedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            `activation result rejected and the child disposal could not be confirmed; the child claim and task/scope lock are retained and no fallback was started`,
            {
              role,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
              reason: 'stop-unconfirmed',
              causeCode: errorCode(settled.resultError) ?? 'ACTIVATION_RESULT_REJECTED',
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
      const stopReason = result !== null && typeof result === 'object' && typeof result.stopReason === 'string'
        ? result.stopReason
        : undefined
      if (stopReason === 'completed') {
        const evidence = verifyChildTerminalEvidence(observation, parentId, 'completed', { parentLabel: 'dispatch' })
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
        const failure = { code: 'CHILD_ERROR', message: 'child ended with stopReason error', stopReason: 'error' }
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          childId,
          ...failure,
        })
        lastFailure = failure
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
        const recorded = await observeCurrent('failed', { childId, reason: 'child-error' })
        if (!recorded) {
          return ledgerPersistenceFailure(
            'the task ledger could not record the failed child; no fallback was started',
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
      if (stopReason === undefined) {
        // A result without a usable stopReason is not a verified terminal. Stop
        // the activation; if that cannot be confirmed, retain the claim and
        // task/scope lock instead of finishing the task as an ordinary failure.
        const stopped = await stopActivation(activation, activationWaitOptions)
        if (stopped.confirmed !== true) {
          await observeCurrent('unreconciled', { childId, reason: 'stop-unconfirmed' })
          retainStartedChild(childId, observation)
          return failedResult(
            'TASK_UNRECONCILED',
            'activation result carried no usable stopReason and its disposal could not be confirmed; the child claim and task/scope lock are retained and no fallback was started',
            {
              role,
              childId,
              taskId,
              ...(currentAttemptId === undefined ? {} : { attemptId: currentAttemptId }),
              reason: 'stop-unconfirmed',
              causeCode: 'CHILD_NOT_COMPLETED',
              ...(stopped.timedOut === true ? { timedOut: true } : {}),
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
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

  async function runSpawnStage(parent, input) {
    const {
      role, taskText, description, scope, signal, stage, execInfo,
      background, backgroundWaitMs, trackBackground,
    } = input
    // Background waiting is an internal direct-first-dispatch option only.
    // Pipeline stages (`stage` is the numeric stage index) never opt in, even
    // if the caller forwarded the flags.
    const backgroundRequested = background === true && stage === 'spawn'
      && Number.isSafeInteger(backgroundWaitMs) && backgroundWaitMs >= 0
    const parentId = parent.session.id
    const cwd = parent.session?.header?.cwd ?? process.cwd()
    const requestId = requestIdOf(parentId, execInfo, stage)
    const taskId = logicalTaskIdOf(parentId, requestId, stage, role)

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

    const ownedTaskIds = new Set()
    let currentTask
    let taskFinished = false

    function acquireTask() {
      const reserved = reserveRaw(parentId, role, taskText, scope, cwd, taskId, stage)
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
      return {
        id,
        taskId: logicalTaskId,
        release(status) {
          if (released) return false
          released = true
          finishTask(task, status)
          unregisterActiveTask(id)
          return true
        },
      }
    }

    const first = acquireTask()
    if (first.duplicate !== undefined) {
      const duplicateTaskId = logicalTaskOf(first.duplicate, first.logicalTaskId ?? taskId)
      emitGate(duplicateTaskId, revision, 'attempt-active')
      return duplicateTaskResult(role, first.duplicate, undefined, duplicateTaskId)
    }
    if (first.error !== undefined) {
      emitProgress(
        parentId,
        taskId,
        role,
        'failed',
        first.error.code === 'REGISTRY_INVALID' ? 'REGISTRY_INVALID' : 'REGISTRY_RESERVE_FAILED',
      )
      return first.error
    }
    // The execution lock is acquired first only to keep active-input
    // protection exact; real capacity is checked before any judge, ledger
    // attempt, or child, and the unused lock is released when capacity is 0.
    const capacity = capacityStatus(services.subagents, parent)
    if (!capacity.ok) {
      emitGate(taskId, revision, capacity.reason)
      emitProgress(parentId, taskId, role, 'failed', capacity.code)
      finishCurrentTask('failed')
      releaseCurrentTask()
      return capacityFailure(capacity, { role, taskId })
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
            revision,
            fallbackScope: scope,
            background: backgroundRequested,
            ...(backgroundRequested ? { onStarted } : {}),
            getCurrentTask: () => currentTask,
            releaseCurrentTask,
            finishCurrentTask,
            retainCurrentTask,
            reserveNextTask: () => acquireTask(),
          })
        } catch (error) {
          result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, taskId })
        }
        finishCurrentTask(result.status)
        return result
      } finally {
        for (const id of ownedTaskIds) {
          activeTaskIds.delete(id)
          activeTaskLogicals.delete(id)
        }
        ownedTaskIds.clear()
      }
    })()
    // Once accepted has been returned nobody awaits `job` at the call site;
    // this outcome wrapper (and the explicit catch below) make sure a later
    // failure can never surface as an unhandled rejection.
    const jobOutcome = job.then(
      result => ({ kind: 'result', result }),
      error => ({
        kind: 'result',
        result: failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, taskId }),
      }),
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
      subagents, llm, config, customPrompt, signal, taskId, requestId, revision,
    } = input
    if (signal.aborted) {
      return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
    }

    let selection
    let lastFailure
    for (const route of routes) {
      if (signal.aborted) {
        return { status: 'aborted', role, childId, taskId, ...abortInfo(signal) }
      }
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
        })
        const candidate = readSelection(resolved?.selection)
        if (candidate === undefined) {
          lastFailure = { code: 'INVALID_SELECTION', message: 'resolveEffort returned no usable selection' }
          continue
        }
        selection = candidate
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
    // Only the reasoning effort may move on an existing child. The host
    // records it for future steps without adding a message or starting a run.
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
      })
    } catch (error) {
      if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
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
      enqueueLedger(async () => {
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

    emitRequested(logicalId, attemptId, revision, 'continue')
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

  function ensureSteerStatusListener() {
    if (steerStatusListening) return true
    try {
      steerStatusDisposer = ctx.on('agent/status', onSteerAgentStatus)
      steerStatusListening = true
      return true
    } catch {
      steerStatusDisposer = undefined
      steerStatusListening = false
      return false
    }
  }

  function removeSteerStatusListener() {
    const disposer = steerStatusDisposer
    steerStatusDisposer = undefined
    steerStatusListening = false
    if (typeof disposer === 'function') {
      try {
        disposer()
      } catch {
        // A teardown failure must not turn a status event or dispose into a throw.
      }
    }
  }

  /**
   * Withdraw pending steers when their Agent turns idle. The host inbox
   * remove(messageId) searches every pending queue (next-step and next-turn,
   * covering messages returned by a claimed-step rollback), so every matching
   * record is attempted regardless of which queue currently holds the unique
   * id. A non-throwing result — true (withdrawn) or false (already consumed) —
   * clears the record. A throwing remove keeps both record and listener for a
   * later idle event or dispatcher dispose.
   */
  function onSteerAgentStatus(payload) {
    try {
      if (payload === null || typeof payload !== 'object' || payload.status !== 'idle') return
      const agent = payload.agent
      if (agent === null || typeof agent !== 'object') return
      let agentId
      try {
        agentId = isNonEmptyString(agent.session?.id) ? agent.session.id : agent.id
      } catch {
        agentId = undefined
      }
      for (const [messageId, record] of [...pendingSteers]) {
        if (record.agent !== agent && (agentId === undefined || record.childId !== agentId)) continue
        try {
          const inbox = agent.inbox
          const remove = inbox?.remove
          if (typeof remove !== 'function') continue
          // Host Inbox.remove(messageId) searches both next-step and
          // next-turn; do not pre-filter on nextStep or a returned claim
          // would be missed. Do not delete the record until remove returns.
          remove.call(inbox, messageId)
        } catch {
          // Keep the record and listener so a later idle event or dispose
          // retries; never let an inbox failure escape here.
          continue
        }
        pendingSteers.delete(messageId)
      }
      if (pendingSteers.size === 0 && steerStatusListening) removeSteerStatusListener()
    } catch {
      // Status observation must never break the host's event dispatch.
    }
  }

  /**
   * Best-effort withdraw every pending steer before clearing records and
   * removing the listener. A removal failure is contained and never blocks
   * dispatcher dispose.
   */
  function clearPendingSteers() {
    for (const [messageId, record] of [...pendingSteers]) {
      try {
        const inbox = record?.agent?.inbox
        const remove = inbox?.remove
        if (typeof remove === 'function') remove.call(inbox, messageId)
      } catch {
        // Dispose still clears every record and listener when inbox removal
        // fails; the failure is contained and never rejects shutdown.
      }
    }
    pendingSteers.clear()
    if (steerStatusListening || steerStatusDisposer !== undefined) removeSteerStatusListener()
  }

  /**
   * Queue one next-step steer update into an already running child. This path
   * is intentionally synchronous: it validates the registered claim and the
   * live Agent identity, installs the idle withdrawal watch, calls the
   * low-level Agent.send(message, 'next-step', false) — never a waking
   * sendMessage/steer — and returns an accepted steer receipt without
   * touching routes, models, effort, capacity, ledger attempts, or locks.
   */
  function steerActiveChild(parent, input) {
    const { parentId, role, prompt, childId, scope, known, taskId } = input
    const base = { role, childId, taskId }

    if (Array.isArray(scope) && scope.length > 0) {
      return failedResult(
        'SCOPE_ESCALATION',
        `child ${JSON.stringify(childId)} is still running under its original delegated scope; a running-child steer update cannot set or widen scope, and nothing was queued; resend the steer without \`scope\` within the original authorization`,
        { ...base, reason: 'scope-escalation' },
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
        { ...base, reason: 'agent-unavailable' },
      )
    }

    let child
    try {
      child = agents.get(childId)
    } catch (error) {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but its live Agent lookup failed (${errorMessage(error)}); a running-child steer could not be delivered and nothing was queued; wait for its completion notice before sending another childId request`,
        { ...base, reason: 'agent-unavailable' },
      )
    }
    if (child === null || typeof child !== 'object') {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but no live Agent is registered for it; a running-child steer could not be delivered and nothing was queued; wait for its completion notice before sending another childId request`,
        { ...base, reason: 'agent-unavailable' },
      )
    }

    let header
    let sessionId
    let agentId
    try {
      sessionId = isNonEmptyString(child.session?.id) ? child.session.id : undefined
      agentId = isNonEmptyString(child.id) ? child.id : undefined
      header = child.session?.header
    } catch {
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
        { ...base, reason: 'agent-identity-mismatch' },
      )
    }
    const headerParent = isPlainObject(header) ? header.parentSession : undefined
    const headerOrigin = isPlainObject(header) ? header.origin : undefined
    if (headerParent !== known.parentId || headerOrigin !== 'subagent') {
      return failedResult(
        'CHILD_PARENT_MISMATCH',
        `the live Agent resolved for child ${JSON.stringify(childId)} does not carry the registered direct-parent subagent identity for parent ${JSON.stringify(known.parentId)} (parentSession and origin must match the registered child); refusing to steer a cross-parent or non-subagent Agent and nothing was queued`,
        { ...base, reason: 'agent-identity-mismatch' },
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
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but its live Agent is not running (status ${JSON.stringify(typeof status === 'string' ? status : 'unavailable')}); a running-child steer only targets a running child and nothing was queued; wait for its completion notice before continuing`,
        { ...base, reason: 'agent-not-running' },
      )
    }
    if (typeof send !== 'function'
      || inbox === null || typeof inbox !== 'object'
      || typeof inbox.remove !== 'function'
      || !Array.isArray(nextStep)) {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but its live Agent does not expose the low-level next-step inbox needed for a running steer; nothing was queued; wait for its completion notice before continuing`,
        { ...base, reason: 'agent-inbox-unavailable' },
      )
    }

    if (!ensureSteerStatusListener()) {
      return failedResult(
        'CHILD_TASK_ACTIVE',
        `child ${JSON.stringify(childId)} already has an active task, but the idle withdrawal watch for a running steer could not be installed; nothing was queued; wait for its completion notice before continuing`,
        { ...base, reason: 'steer-watch-unavailable' },
      )
    }

    const messageId = randomUUID()
    const message = {
      id: messageId,
      role: 'user',
      content: [{
        type: 'text',
        text: `Running-task update from the parent orchestrator (next-step steer while you are still working; this is not a new task and not a completion notice):\n\n${prompt}`,
      }],
      source: {
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: parentId,
      },
    }
    try {
      send.call(child, message, 'next-step', false)
    } catch (error) {
      if (pendingSteers.size === 0) removeSteerStatusListener()
      return failedResult(
        'CHILD_STEER_FAILED',
        `the live Agent for child ${JSON.stringify(childId)} rejected the next-step steer: ${errorMessage(error)}; nothing was queued`,
        { ...base, reason: 'steer-send-failed' },
      )
    }
    pendingSteers.set(messageId, { childId, agent: child })
    return {
      status: 'accepted',
      delivery: 'steer',
      role,
      childId,
      taskId,
      messageId,
      message: 'queued as a next-step steer update for the currently running child; this is not a new task, attempt, execution lock, or model change, and it is not a completion. The update is delivered only if the current run consumes it before ending: if the run ends first, the plugin attempts to withdraw the queued update (best effort; withdrawal can fail if the host inbox rejects removal), so do not rely on it remaining queued. Wait for the subagent-settled completion notice and resend only if still needed.',
    }
  }

  async function continueChild(parent, input) {
    const { role, prompt, childId, scope, signal, execInfo } = input
    const parentId = parent.session.id

    let known
    try {
      known = registry.lookup(childId)
    } catch (error) {
      return failedResult('CHILD_LOOKUP_FAILED', `child lookup failed: ${errorMessage(error)}`, { role, childId })
    }
    if (known === null || known === undefined || typeof known !== 'object') {
      return failedResult('CHILD_NOT_FOUND', `child ${JSON.stringify(childId)} is not registered; start a new full task instead`, { role, childId })
    }
    if (known.parentId !== parentId) {
      return failedResult('CHILD_PARENT_MISMATCH', 'child belongs to another parent session; cross-parent continuation is refused; start a new full task instead', { role, childId })
    }
    if (known.role !== role) {
      return failedResult('CHILD_ROLE_MISMATCH', `child is registered to role ${JSON.stringify(known.role)}, not ${JSON.stringify(role)}; start a new full task instead`, { role, childId })
    }
    let knownSelection
    if (known.selection !== undefined) {
      knownSelection = readSelection(known.selection)
      if (knownSelection === undefined) {
        return failedResult('CHILD_ROUTE_UNVERIFIABLE', 'the child route record is unusable; start a new full task instead', { role, childId })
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
    try {
      activeTaskId = typeof registry.activeTaskIdOf === 'function'
        ? registry.activeTaskIdOf(childId)
        : undefined
    } catch {
      activeTaskId = undefined
    }
    if (activeTaskId !== undefined) {
      return steerActiveChild(parent, {
        parentId,
        role,
        prompt,
        childId,
        scope,
        known,
        taskId,
        signal,
      })
    }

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
    if (args.inheritContext === true) {
      return failedResult('INHERIT_CONTEXT_UNSUPPORTED', 'inheritContext is not supported: pass a complete self-contained task; no conversation history is copied')
    }
    if (args.description !== undefined && typeof args.description !== 'string') {
      return failedResult('INVALID_ARGUMENT', 'description must be a string when supplied')
    }
    let scope
    if (args.scope === undefined) scope = []
    else if (!Array.isArray(args.scope) || args.scope.some(item => typeof item !== 'string')) {
      return failedResult('INVALID_ARGUMENT', 'scope must be an array of strings when supplied')
    } else scope = [...args.scope]
    if (args.childId !== undefined && !isNonEmptyString(args.childId)) {
      return failedResult('INVALID_ARGUMENT', 'childId must be a non-empty string when supplied')
    }

    if (args.pipeline !== undefined) {
      if (!Array.isArray(args.pipeline) || args.pipeline.length === 0) {
        return failedResult('INVALID_ARGUMENT', 'pipeline must be a non-empty array of {role, prompt} stages')
      }
      const stages = []
      for (let index = 0; index < args.pipeline.length; index += 1) {
        const stage = args.pipeline[index]
        if (stage === null || typeof stage !== 'object' || Array.isArray(stage)
          || !isNonEmptyString(stage.role) || !isNonEmptyString(stage.prompt)) {
          return failedResult('INVALID_ARGUMENT', `pipeline stage ${index + 1} must be { role, prompt } with non-empty strings`)
        }
        stages.push({ role: stage.role, prompt: stage.prompt })
      }
      if (args.childId !== undefined) {
        return failedResult('INVALID_ARGUMENT', 'childId continuation cannot be combined with pipeline')
      }
      // Validate every stage prompt/role before the first child starts.
      for (let index = 0; index < stages.length; index += 1) {
        try {
          rolePrompt(stages[index].role, stages[index].prompt)
        } catch (error) {
          return failedResult(errorCode(error) ?? 'INVALID_ARGUMENT', `pipeline stage ${index + 1}: ${errorMessage(error)}`)
        }
      }
      if (signal.aborted) return { status: 'aborted', ...abortInfo(signal) }
      return runPipeline(parent, stages, args, scope, signal, execInfo)
    }

    if (!isNonEmptyString(args.role)) {
      return failedResult('INVALID_ARGUMENT', 'role must be a non-empty string')
    }
    if (!isNonEmptyString(args.prompt)) {
      return failedResult('INVALID_ARGUMENT', args.childId === undefined
        ? 'prompt must be a non-empty complete task'
        : 'prompt must be a non-empty increment for the existing child')
    }

    if (args.childId !== undefined) {
      if (signal.aborted) return { status: 'aborted', role: args.role, childId: args.childId, ...abortInfo(signal) }
      return continueChild(parent, {
        role: args.role,
        prompt: args.prompt,
        childId: args.childId,
        scope,
        signal,
        execInfo,
      })
    }
    if (signal.aborted) {
      const parentId = parent.session.id
      const requestId = requestIdOf(parentId, execInfo, 'spawn')
      const taskId = logicalTaskIdOf(parentId, requestId, 'spawn', args.role)
      emitProgress(parentId, taskId, args.role, 'cancelled', 'aborted')
      return { status: 'aborted', role: args.role, ...abortInfo(signal) }
    }
    return runSpawnStage(parent, {
      role: args.role,
      taskText: args.prompt,
      description: args.description,
      scope,
      signal,
      stage: 'spawn',
      execInfo,
      // Only a direct first dispatch (no pipeline, no childId) may opt into
      // the internal bounded background wait. Continuations and pipeline
      // stages above never receive these fields.
      ...(execInfo.background === true
        ? {
          background: true,
          backgroundWaitMs: execInfo.backgroundWaitMs,
          trackBackground: internal?.trackBackground,
        }
        : {}),
    })
  }

  function execute(parent, args, signal, execInfo) {
    if (disposed) {
      return Promise.resolve(failedResult('DISPATCHER_DISPOSED', 'dispatcher has been disposed'))
    }
    let linked
    try {
      linked = linkSignal(signal)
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
    const publicDone = (async () => {
      try {
        return await executeInner(parent, args, linked.controller.signal, info, { trackBackground })
      } catch (error) {
        return failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error))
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
        retention.dispose()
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
    shutdown = (async () => {
      await Promise.allSettled(pending.map(entry => entry.done))
      waits.push(...drainPending())
      await Promise.allSettled(waits)
      // One final synchronous drain catches a retention added by a terminal
      // callback that ran while the terminal ledger writes were awaited.
      const remaining = drainPending()
      if (remaining.length > 0) await Promise.allSettled(remaining)
      disposeComplete = true
      return undefined
    })()
    return shutdown
  }

  return { execute, dispose }
}
