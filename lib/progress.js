// Session-scoped delegation progress snapshots.
//
// The tracker is an in-memory, read-only projection for the host UI. It never
// persists, never starts or retries a child, and never feeds a scheduling
// decision. Snapshots are isolated by parent session and bounded in memory.
//
// Two trusted inputs feed one item per logical task:
//   - `onProgress(event)` receives the dispatcher/council pre-attempt signal
//     contract ({ parentId, taskId, role, stage, reasonCode?, attempt? }).
//     It is only a queue/admission layer; it can never overwrite a confirmed
//     run, judgement, terminal state, or unreconciled ledger state.
//   - `onLedgerEvent(event)` receives private task-ledger facts emitted only
//     after a real durable write (or a real refusal/persistence failure).
//     These are authoritative for attempt numbers and confirmations.
//
// "running" requires both a persisted ledger dispatched/running state for the
// exact attempt and a real host `subagent/start` whose child and parent match
// that attempt's recorded childId. Activation handles, accepted receipts,
// admitted/dispatched states, and pre-attempt signals never prove a start.
// A continuation that reuses a childId must observe a fresh, unseen run start.

import { createHash } from 'node:crypto'
import { ROLE_IDS } from './roles.js'

/** Allowed snapshot stages, in the order used by the contract. */
export const PROGRESS_STAGES = Object.freeze([
  'waiting', 'judging', 'starting', 'running', 'retrying', 'fallback',
  'completed', 'failed', 'cancelled', 'unreconciled',
])

/** Allowed roles: real specialist roles plus council seats and synthesis. */
export const PROGRESS_ROLES = Object.freeze([
  ...ROLE_IDS,
  'councillor-alpha', 'councillor-beta', 'councillor-gamma',
  'councillor-delta', 'councillor-epsilon', 'council',
])

/**
 * Known safe short reason codes. Anything outside this set is omitted from a
 * snapshot; raw exceptions, arguments, paths, prompts and secrets never pass.
 */
export const SAFE_REASON_CODES = Object.freeze([
  // Lower-case runtime reasons produced by the dispatcher, council and ledger.
  'aborted', 'activation-rejected', 'attempt-active', 'cancel-unconfirmed', 'cancelled',
  'cancelled-before-dispatch', 'capacity-unavailable', 'child-error', 'child-id-mismatch',
  'closed', 'completion-unverified', 'continuation-denied', 'duplicate', 'failed-before-dispatch',
  'invalid', 'invalid-activation', 'invalid-selection', 'ledger-error', 'no-capacity',
  'not-completed', 'observation-unavailable', 'persistence', 'preflight-failed', 'redacted',
  'registry-claim-failed', 'retry-denied', 'start-failed', 'started-before-reject',
  'storage-unavailable', 'unreconciled',
  // Upper-case operation codes that may be persisted as an attempt reason.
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
  'TASK_GATED', 'TASK_IN_PROGRESS', 'TASK_LEDGER_CLOSED', 'TASK_LEDGER_PERSISTENCE',
  'TASK_LEDGER_UNAVAILABLE', 'TASK_MISMATCH', 'TASK_NOT_ACTIVE', 'TASK_REQUEST_INVALID',
  'TASK_RETRY_DENIED', 'TASK_UNRECONCILED', 'TERMINAL_UNVERIFIED', 'UNKNOWN_MODEL', 'UNKNOWN_ROLE',
  'UNSUPPORTED_REASONING_EFFORT', 'USAGE_SESSION_UNREADABLE',
])

/** Default item cap per parent session. */
export const MAX_PROGRESS_ITEMS = 24
/** Default parent-session bucket cap. */
export const MAX_PROGRESS_SESSIONS = 64

const ROLE_SET = new Set(PROGRESS_ROLES)
const REASON_SET = new Set(SAFE_REASON_CODES)
const AUXILIARY_STAGES = new Set(['waiting', 'starting', 'failed', 'cancelled', 'unreconciled'])
const ACTIVE_STAGES = new Set(['waiting', 'judging', 'starting', 'running', 'retrying', 'fallback'])
const TERMINAL_STAGES = new Set(['completed', 'failed', 'cancelled', 'unreconciled'])
const STATE_STAGE = new Map([
  ['succeeded', 'completed'],
  ['failed', 'failed'],
  ['cancelled', 'cancelled'],
  ['unreconciled', 'unreconciled'],
])
const TERMINAL_LEDGER_STATES = new Set(['succeeded', 'failed', 'cancelled', 'unreconciled'])
const HEX_DIGEST = /^[0-9a-f]{64}$/
const MAX_PENDING_STARTS = 128
const MAX_SEEN_CHILDREN = 128
const MAX_SEEN_RUNS_PER_CHILD = 8

const trackers = new WeakMap()

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function isValidTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}

function safeAttempt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function safeReason(value) {
  return typeof value === 'string' && REASON_SET.has(value) ? value : undefined
}

function publicIdOf(taskId) {
  if (HEX_DIGEST.test(taskId)) return taskId
  return createHash('sha256').update(`dsh-auto-slim/progress-task\n${taskId}`).digest('hex')
}

function childKey(parentId, childId) {
  return `${parentId}\u0000${childId}`
}

/** The progress tracker owned by ctx (for isolated host probes), or undefined. */
export function getProgressTracker(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  return trackers.get(ctx)
}

/**
 * Create the in-memory progress tracker bound to one plugin ctx.
 * @param {object} ctx - Cordis context exposing `on()` for host start events.
 * @param {{ maxItems?: number, maxSessions?: number }} [options]
 * @returns {{ onProgress: Function, onLedgerEvent: Function, snapshot: Function, dispose: Function }}
 */
export function createProgressTracker(ctx, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    throw new TypeError('createProgressTracker: ctx must be an object')
  }
  const existing = trackers.get(ctx)
  if (existing !== undefined) return existing
  const optionsObject = isObject(options) ? options : {}
  const maxItems = Number.isSafeInteger(optionsObject.maxItems) && optionsObject.maxItems > 0
    ? optionsObject.maxItems
    : MAX_PROGRESS_ITEMS
  const maxSessions = Number.isSafeInteger(optionsObject.maxSessions) && optionsObject.maxSessions > 0
    ? optionsObject.maxSessions
    : MAX_PROGRESS_SESSIONS

  /** parentId -> Map(taskId -> item); Map insertion order is the session LRU. */
  const sessions = new Map()
  /** parentId\0childId -> item for the current attempt's recorded child. */
  const childIndex = new Map()
  /** parentId\0childId keys whose unseen starts arrived before child mapping. */
  const pendingStarts = new Set()
  /** parentId\0childId -> bounded Set of run ids already observed for the child. */
  const seenRuns = new Map()
  let sequence = 0
  let disposed = false
  let offStart

  function createItem(taskId, parentId, role, bucket) {
    const item = {
      id: taskId,
      publicId: publicIdOf(taskId),
      parentId,
      role,
      overlay: undefined,
      confirmedAttempt: 0,
      attemptId: undefined,
      ledgerState: undefined,
      baseStage: undefined,
      confirmedStage: undefined,
      confirmedReasonCode: undefined,
      fallbackIndex: undefined,
      childId: undefined,
      hostStarted: false,
      judged: false,
      waited: false,
      degraded: false,
      updated: 0,
    }
    bucket.set(taskId, item)
    return item
  }

  function dropItem(item) {
    const bucket = sessions.get(item.parentId)
    if (bucket !== undefined) {
      bucket.delete(item.id)
      if (bucket.size === 0) sessions.delete(item.parentId)
    }
    if (item.childId !== undefined) {
      const key = childKey(item.parentId, item.childId)
      if (childIndex.get(key) === item) childIndex.delete(key)
      pendingStarts.delete(key)
    }
  }

  function clearSessionKeys(parentId) {
    const prefix = `${parentId}\u0000`
    for (const key of [...pendingStarts]) {
      if (key.startsWith(prefix)) pendingStarts.delete(key)
    }
    for (const key of [...seenRuns.keys()]) {
      if (key.startsWith(prefix)) seenRuns.delete(key)
    }
  }

  function ensureBucket(parentId) {
    let bucket = sessions.get(parentId)
    if (bucket === undefined) bucket = new Map()
    sessions.delete(parentId)
    sessions.set(parentId, bucket)
    while (sessions.size > maxSessions) {
      const [oldParent, oldBucket] = sessions.entries().next().value
      sessions.delete(oldParent)
      for (const item of oldBucket.values()) {
        if (item.childId !== undefined) {
          const key = childKey(oldParent, item.childId)
          if (childIndex.get(key) === item) childIndex.delete(key)
        }
      }
      clearSessionKeys(oldParent)
    }
    return bucket
  }

  function touch(item) {
    const bucket = sessions.get(item.parentId)
    if (bucket !== undefined) {
      sessions.delete(item.parentId)
      sessions.set(item.parentId, bucket)
    }
  }

  function markUpdated(item) {
    sequence += 1
    item.updated = sequence
    touch(item)
  }

  function visibleStage(item) {
    if (item.overlay !== undefined) return item.overlay.stage
    return item.confirmedStage
  }

  function visibleReason(item) {
    if (item.overlay !== undefined) {
      return item.overlay.stage === 'failed' || item.overlay.stage === 'cancelled'
        || item.overlay.stage === 'unreconciled'
        ? item.overlay.reasonCode
        : undefined
    }
    if (item.confirmedStage === 'failed' || item.confirmedStage === 'cancelled'
      || item.confirmedStage === 'unreconciled') {
      return item.confirmedReasonCode
    }
    return undefined
  }

  function visibleAttempt(item) {
    const confirmed = item.confirmedAttempt > 0 ? item.confirmedAttempt : undefined
    const overlay = item.overlay?.attempt
    if (overlay === undefined) return confirmed
    if (confirmed === undefined) return overlay
    return Math.max(overlay, confirmed)
  }

  function evictionRank(item) {
    const stage = visibleStage(item)
    if (stage === 'completed' || stage === 'failed' || stage === 'cancelled') return 0
    if (stage === 'unreconciled') return 1
    return 2
  }

  function trimBucket(bucket) {
    while (bucket.size > maxItems) {
      let candidate
      let candidateRank = Infinity
      for (const item of bucket.values()) {
        const rank = evictionRank(item)
        if (candidate === undefined || rank < candidateRank
          || (rank === candidateRank && item.updated < candidate.updated)) {
          candidate = item
          candidateRank = rank
        }
      }
      dropItem(candidate)
    }
  }

  function project(item) {
    const stage = visibleStage(item)
    const out = { id: item.publicId, role: item.role, stage }
    const attempt = visibleAttempt(item)
    if (attempt !== undefined) out.attempt = attempt
    if (Number.isSafeInteger(item.fallbackIndex) && item.fallbackIndex > 0) {
      out.fallbackIndex = item.fallbackIndex
    }
    if (stage === 'failed' || stage === 'cancelled' || stage === 'unreconciled') {
      const reason = visibleReason(item)
      if (reason !== undefined) out.reasonCode = reason
    }
    if (item.judged) out.judged = true
    if (item.waited) out.waited = true
    return out
  }

  function stageRank(stage) {
    if (ACTIVE_STAGES.has(stage)) return 0
    if (stage === 'unreconciled') return 1
    if (stage === 'failed' || stage === 'cancelled') return 2
    return 3
  }

  function overlayAllowed(item, stage, attempt) {
    if (item.confirmedAttempt === 0) return true
    if (item.confirmedStage === 'unreconciled') return false
    const terminal = TERMINAL_STAGES.has(item.confirmedStage)
    if (terminal) {
      if (attempt === undefined) return false
      return attempt > item.confirmedAttempt
    }
    if (item.ledgerState === 'planned' && (attempt === undefined || attempt === item.confirmedAttempt)) {
      return stage === 'waiting' || stage === 'starting'
    }
    return false
  }

  function recordSeenRun(key, runId) {
    let runs = seenRuns.get(key)
    if (runs === undefined) runs = new Set()
    else seenRuns.delete(key)
    seenRuns.set(key, runs)
    runs.add(runId)
    while (runs.size > MAX_SEEN_RUNS_PER_CHILD) runs.delete(runs.values().next().value)
    while (seenRuns.size > MAX_SEEN_CHILDREN) seenRuns.delete(seenRuns.keys().next().value)
  }

  function rememberPending(key) {
    if (pendingStarts.has(key)) return
    pendingStarts.add(key)
    while (pendingStarts.size > MAX_PENDING_STARTS) {
      pendingStarts.delete(pendingStarts.values().next().value)
    }
  }

  function consumePending(item, childId) {
    const key = childKey(item.parentId, childId)
    if (!pendingStarts.has(key)) return
    pendingStarts.delete(key)
    item.hostStarted = true
  }

  function onHostStart(info) {
    try {
      if (disposed || !isObject(info)) return
      const parentId = info.parentSessionId
      const childId = info.id
      const runId = info.runId
      if (!isNonEmptyString(parentId) || !isNonEmptyString(childId) || !isNonEmptyString(runId)) return
      const key = childKey(parentId, childId)
      const seen = seenRuns.get(key)
      if (seen?.has(runId) === true) return
      recordSeenRun(key, runId)
      const item = childIndex.get(key)
      if (item === undefined || item.childId !== childId) {
        rememberPending(key)
        return
      }
      if (item.degraded) return
      if (item.overlay !== undefined && item.overlay.attempt !== undefined
        && item.overlay.attempt > item.confirmedAttempt) return
      if (item.ledgerState === 'succeeded' || item.ledgerState === 'failed'
        || item.ledgerState === 'cancelled' || item.ledgerState === 'unreconciled') return
      item.hostStarted = true
      if (item.ledgerState === 'dispatched' || item.ledgerState === 'running') {
        item.confirmedStage = 'running'
        item.confirmedReasonCode = undefined
      }
      markUpdated(item)
    } catch {
      // Host observation must never affect scheduling.
    }
  }

  function setChildId(item, childId) {
    if (!isNonEmptyString(childId)) return
    if (item.childId === childId) return
    if (item.childId !== undefined) {
      const oldKey = childKey(item.parentId, item.childId)
      if (childIndex.get(oldKey) === item) childIndex.delete(oldKey)
      pendingStarts.delete(oldKey)
    }
    item.childId = childId
    childIndex.set(childKey(item.parentId, childId), item)
  }

  function findItem(taskId, parentId) {
    if (typeof parentId === 'string') {
      return sessions.get(parentId)?.get(taskId)
    }
    if (parentId === undefined) {
      for (const bucket of sessions.values()) {
        const item = bucket.get(taskId)
        if (item !== undefined) return item
      }
    }
    return undefined
  }

  function onProgress(event) {
    try {
      if (disposed || !isObject(event)) return
      const { parentId, taskId, role, stage } = event
      if (!isNonEmptyString(parentId) || !isValidTaskId(taskId)
        || !ROLE_SET.has(role) || !AUXILIARY_STAGES.has(stage)) return
      const attempt = safeAttempt(event.attempt)
      const reasonCode = stage === 'failed' || stage === 'cancelled' || stage === 'unreconciled'
        ? safeReason(event.reasonCode)
        : undefined
      const existing = sessions.get(parentId)?.get(taskId)
      if (existing !== undefined && !overlayAllowed(existing, stage, attempt)) return
      let item = existing
      if (item === undefined) {
        const bucket = ensureBucket(parentId)
        item = createItem(taskId, parentId, role, bucket)
      }
      item.overlay = {
        stage,
        ...(attempt === undefined ? {} : { attempt }),
        ...(reasonCode === undefined ? {} : { reasonCode }),
      }
      if (stage === 'waiting') item.waited = true
      markUpdated(item)
      if (existing === undefined) trimBucket(sessions.get(parentId))
    } catch {
      // Signals must never change a dispatch outcome.
    }
  }

  function onLedgerBegin(event) {
    const { parentId, taskId, role, attemptId } = event
    if (!isNonEmptyString(parentId) || !isValidTaskId(taskId) || !ROLE_SET.has(role)
      || !isNonEmptyString(attemptId)) return
    const attempt = safeAttempt(event.attempt)
    if (attempt === undefined) return
    let bucket = sessions.get(parentId)
    let item = bucket?.get(taskId)
    if (item !== undefined) {
      if (attempt < item.confirmedAttempt) return
      if (attempt === item.confirmedAttempt) return
      if (item.overlay !== undefined && item.overlay.attempt !== undefined
        && item.overlay.attempt > attempt) return
    } else {
      bucket = ensureBucket(parentId)
      item = createItem(taskId, parentId, role, bucket)
    }
    item.role = role
    if (item.childId !== undefined) {
      const oldKey = childKey(parentId, item.childId)
      if (childIndex.get(oldKey) === item) childIndex.delete(oldKey)
      pendingStarts.delete(oldKey)
      item.childId = undefined
    }
    item.overlay = undefined
    item.confirmedAttempt = attempt
    item.attemptId = attemptId
    item.ledgerState = 'planned'
    item.hostStarted = false
    item.degraded = false
    item.confirmedReasonCode = undefined
    let stage = 'starting'
    if (event.retry === true && event.continuation !== true) {
      if (role.startsWith('councillor-') || role === 'council') {
        stage = 'retrying'
      } else {
        const previous = Number.isSafeInteger(item.fallbackIndex) && item.fallbackIndex > 0
          ? item.fallbackIndex
          : 0
        item.fallbackIndex = previous + 1
        stage = 'fallback'
      }
    }
    item.baseStage = stage
    item.confirmedStage = stage
    markUpdated(item)
    trimBucket(bucket)
  }

  function onLedgerState(event) {
    const { parentId, taskId, attemptId, state } = event
    if (!isValidTaskId(taskId) || !isNonEmptyString(attemptId) || !isNonEmptyString(state)) return
    const item = findItem(taskId, isNonEmptyString(parentId) ? parentId : undefined)
    if (item === undefined || item.confirmedAttempt === 0 || item.attemptId !== attemptId) return
    if (event.attempt !== undefined && safeAttempt(event.attempt) !== item.confirmedAttempt) return
    if (item.degraded) return
    if (item.overlay !== undefined && item.overlay.attempt !== undefined
      && item.overlay.attempt > item.confirmedAttempt) return
    const reconciling = item.ledgerState === 'unreconciled'
    if (reconciling) {
      if (state !== 'succeeded' && state !== 'failed' && state !== 'cancelled') return
    } else if (TERMINAL_LEDGER_STATES.has(item.ledgerState)) {
      return
    }
    const childId = isNonEmptyString(event.childId) ? event.childId : undefined
    if (state === 'admitted') {
      item.ledgerState = 'admitted'
      item.overlay = undefined
      item.confirmedStage = item.baseStage
      item.confirmedReasonCode = undefined
      markUpdated(item)
      return
    }
    if (state === 'dispatched' || state === 'running') {
      item.ledgerState = state
      item.overlay = undefined
      if (childId !== undefined) {
        setChildId(item, childId)
        consumePending(item, childId)
      }
      item.confirmedStage = item.hostStarted ? 'running' : item.baseStage
      item.confirmedReasonCode = undefined
      markUpdated(item)
      return
    }
    const mapped = STATE_STAGE.get(state)
    if (mapped === undefined) return
    item.ledgerState = state
    item.overlay = undefined
    item.confirmedStage = mapped
    if (state === 'succeeded') {
      item.confirmedReasonCode = undefined
    } else {
      item.confirmedReasonCode = safeReason(event.reason)
      if (state === 'unreconciled' && item.confirmedReasonCode === undefined) {
        item.confirmedReasonCode = 'unreconciled'
      }
    }
    const key = childId !== undefined
      ? childKey(item.parentId, childId)
      : item.childId !== undefined ? childKey(item.parentId, item.childId) : undefined
    if (key !== undefined) pendingStarts.delete(key)
    markUpdated(item)
  }

  function onLedgerJudge(event) {
    const { parentId, taskId, attemptId } = event
    if (!isValidTaskId(taskId) || !isNonEmptyString(attemptId)) return
    const item = findItem(taskId, isNonEmptyString(parentId) ? parentId : undefined)
    if (item === undefined || item.confirmedAttempt === 0 || item.attemptId !== attemptId) return
    if (item.degraded) return
    if (item.overlay !== undefined && item.overlay.attempt !== undefined
      && item.overlay.attempt > item.confirmedAttempt) return
    if (item.ledgerState !== 'planned' && item.ledgerState !== 'admitted') return
    item.judged = true
    item.overlay = undefined
    item.confirmedStage = 'judging'
    item.confirmedReasonCode = undefined
    markUpdated(item)
  }

  function onLedgerJudgeEnd(event) {
    const { parentId, taskId, attemptId } = event
    if (!isValidTaskId(taskId) || !isNonEmptyString(attemptId)) return
    const item = findItem(taskId, isNonEmptyString(parentId) ? parentId : undefined)
    if (item === undefined || item.confirmedAttempt === 0 || item.attemptId !== attemptId) return
    if (item.degraded) return
    if (item.confirmedStage !== 'judging') return
    if (item.ledgerState !== 'planned' && item.ledgerState !== 'admitted') return
    if (item.overlay !== undefined && item.overlay.attempt !== undefined
      && item.overlay.attempt > item.confirmedAttempt) return
    item.confirmedStage = item.baseStage
    item.confirmedReasonCode = undefined
    markUpdated(item)
  }

  function onLedgerGate(event) {
    const { parentId, taskId, role, reason, attemptId } = event
    if (!isValidTaskId(taskId) || !isNonEmptyString(reason)) return
    const parent = isNonEmptyString(parentId) ? parentId : undefined
    const gateAttempt = event.attempt === undefined ? undefined : safeAttempt(event.attempt)

    if (reason === 'unreconciled') {
      // The ledger supplies only the persisted last attempt's identity here.
      if (gateAttempt === undefined || parent === undefined || !ROLE_SET.has(role)) return
      let item = findItem(taskId, parent)
      if (item !== undefined) {
        if (item.confirmedAttempt > gateAttempt) return
        if (item.confirmedAttempt === gateAttempt && item.confirmedStage !== undefined
          && item.confirmedStage !== 'unreconciled') return
        if (item.overlay !== undefined && item.overlay.attempt !== undefined
          && item.overlay.attempt > gateAttempt) return
      } else {
        item = createItem(taskId, parent, role, ensureBucket(parent))
      }
      item.role = role
      item.confirmedAttempt = gateAttempt
      if (isNonEmptyString(attemptId)) item.attemptId = attemptId
      item.ledgerState = 'unreconciled'
      item.baseStage = undefined
      item.confirmedStage = 'unreconciled'
      item.confirmedReasonCode = safeReason(event.lastReason) ?? 'unreconciled'
      item.overlay = undefined
      item.degraded = false
      item.hostStarted = false
      markUpdated(item)
      trimBucket(sessions.get(item.parentId))
      return
    }

    if (reason === 'persistence' || reason === 'storage-unavailable' || reason === 'closed') {
      const nextAttempt = event.nextAttempt === undefined
        ? (gateAttempt === undefined ? undefined : gateAttempt + 1)
        : safeAttempt(event.nextAttempt)
      let item = findItem(taskId, parent)
      if (item === undefined) {
        if (parent === undefined || !ROLE_SET.has(role)) return
        item = createItem(taskId, parent, role, ensureBucket(parent))
      }
      if (item.confirmedStage === 'unreconciled') return
      if (item.confirmedAttempt > 0 && nextAttempt !== undefined && nextAttempt <= item.confirmedAttempt) return
      if (item.overlay !== undefined && item.overlay.attempt !== undefined
        && nextAttempt !== undefined && item.overlay.attempt > nextAttempt) return
      if (ROLE_SET.has(role)) item.role = role
      item.overlay = {
        stage: 'failed',
        ...(nextAttempt === undefined ? {} : { attempt: nextAttempt }),
        ...(safeReason(reason) === undefined ? {} : { reasonCode: reason }),
      }
      markUpdated(item)
      trimBucket(sessions.get(item.parentId))
      return
    }
    // Duplicate/replay/active refusals are not progress facts: leave any real
    // waiting layer and the confirmed active or terminal state untouched.
  }

  function onLedgerWriteFailure(event) {
    const { parentId, taskId, attemptId } = event
    if (!isValidTaskId(taskId) || !isNonEmptyString(attemptId)) return
    const item = findItem(taskId, isNonEmptyString(parentId) ? parentId : undefined)
    if (item === undefined || item.confirmedAttempt === 0 || item.attemptId !== attemptId) return
    if (item.degraded) return
    if (item.overlay !== undefined && item.overlay.attempt !== undefined
      && item.overlay.attempt > item.confirmedAttempt) return
    const attemptedState = isNonEmptyString(event.state) ? event.state : undefined
    const eventChild = isNonEmptyString(event.childId) ? event.childId : undefined
    const hasChild = item.childId !== undefined || item.hostStarted || eventChild !== undefined
      || item.ledgerState === 'dispatched' || item.ledgerState === 'running'
      || attemptedState === 'dispatched' || attemptedState === 'running' || attemptedState === 'succeeded'
    const cause = safeReason(event.cause) ?? 'persistence'
    item.degraded = true
    item.overlay = undefined
    item.baseStage = undefined
    item.ledgerState = hasChild ? 'unreconciled' : 'failed'
    item.confirmedStage = hasChild ? 'unreconciled' : 'failed'
    item.confirmedReasonCode = cause
    markUpdated(item)
  }

  function onLedgerEvent(event) {
    try {
      if (disposed || !isObject(event)) return
      switch (event.type) {
        case 'attempt.begin':
          onLedgerBegin(event)
          break
        case 'attempt.state':
          onLedgerState(event)
          break
        case 'attempt.judge':
          onLedgerJudge(event)
          break
        case 'attempt.judge-end':
          onLedgerJudgeEnd(event)
          break
        case 'attempt.gate':
          onLedgerGate(event)
          break
        case 'attempt.write-failure':
          onLedgerWriteFailure(event)
          break
        default:
          break
      }
    } catch {
      // Progress must never change a ledger outcome.
    }
  }

  function snapshot(sessionId) {
    if (typeof sessionId !== 'string') {
      throw new TypeError('progress snapshot: sessionId must be a string')
    }
    const bucket = sessions.get(sessionId)
    if (bucket === undefined) return { sessionId, items: [] }
    const items = [...bucket.values()]
      .sort((a, b) => {
        const rank = stageRank(visibleStage(a)) - stageRank(visibleStage(b))
        if (rank !== 0) return rank
        if (a.updated !== b.updated) return b.updated - a.updated
        return a.publicId < b.publicId ? -1 : a.publicId > b.publicId ? 1 : 0
      })
      .map(item => project(item))
    return { sessionId, items }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    sessions.clear()
    childIndex.clear()
    pendingStarts.clear()
    seenRuns.clear()
    try {
      if (typeof offStart === 'function') offStart()
    } catch {
      // Listener teardown is best effort.
    }
    if (trackers.get(ctx) === tracker) trackers.delete(ctx)
  }

  try {
    if (typeof ctx.on === 'function') {
      const disposeListener = ctx.on('subagent/start', onHostStart)
      if (typeof disposeListener === 'function') offStart = disposeListener
    }
  } catch {
    offStart = undefined
  }

  const tracker = { onProgress, onLedgerEvent, snapshot, dispose }
  trackers.set(ctx, tracker)
  return tracker
}
