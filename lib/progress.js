// Session-scoped delegation progress snapshots.
//
// The tracker is an in-memory, read-only projection for the host UI. It never
// persists, never starts or retries a child, and never feeds a scheduling
// decision. Snapshots are isolated by parent session and bounded in memory.
//
// Two trusted inputs feed one item per logical task (plus independent receipts below):
//   - `onProgress(event)` receives the dispatcher/council pre-attempt signal
//     contract ({ parentId, taskId, role, stage, reasonCode?, attempt? }).
//     It is only a queue/admission layer; it can never overwrite a confirmed
//     run, judgement, terminal state, or unreconciled ledger state.
//   - `onLedgerEvent(event)` receives private task-ledger facts emitted only
//     after a real durable write (or a real refusal/persistence failure).
//     These are authoritative for attempt numbers and confirmations.
//
// One independent input feeds quiet delivery receipts:
//   - `onMessageProgress(event)` receives trusted dispatcher metadata
//     ({ parentId, taskId, childId, messageId, state, at }), where state is
//     queued/delivered/not_delivered/unconfirmed and at is epoch milliseconds.
//     Receipts live in their own bounded in-memory session projection: they
//     never create or change task items/stages and task transitions never
//     alter them. Only identifiers, state and timestamp are retained and
//     projected; message text, paths, prompts and other fields are dropped.
//     Same-owner duplicate states are idempotent, other-owner duplicates and
//     malformed events are rejected, terminal states are immutable, and
//     queued/unconfirmed cannot arrive after a terminal receipt. Dispose
//     clears every receipt without claiming any delivery.

// "running" requires both a persisted ledger dispatched/running state for the
// exact attempt and a real host `subagent/start` whose child and parent match
// that attempt's recorded childId. Activation handles, accepted receipts,
// admitted/dispatched states, and pre-attempt signals never prove a start.
// A continuation that reuses a childId must observe a fresh, unseen run start.

import { createHash } from 'node:crypto'
import { ROLE_IDS } from './roles.js'
import { isNonArrayObject, isNonEmptyString, isObjectLike, safeReasonCode } from './runtime-contract.js'

/** Allowed snapshot stages, in the order used by the contract. */
export const PROGRESS_STAGES = Object.freeze([
  'waiting', 'judging', 'starting', 'running', 'retrying', 'fallback',
  'completed', 'failed', 'cancelled', 'unreconciled',
])

/** Allowed quiet delivery receipt states, in lifecycle order. */
export const PROGRESS_MESSAGE_STATES = Object.freeze([
  'queued', 'delivered', 'not_delivered', 'unconfirmed',
])

/** Allowed roles: real specialist roles plus council seats and synthesis. */
export const PROGRESS_ROLES = Object.freeze([
  ...ROLE_IDS,
  'councillor-alpha', 'councillor-beta', 'councillor-gamma',
  'councillor-delta', 'councillor-epsilon', 'council',
])

export { SAFE_REASON_CODES } from './runtime-contract.js'

/** Default item cap per parent session. */
export const MAX_PROGRESS_ITEMS = 24
/** Default quiet delivery receipt cap per parent session. */
export const MAX_PROGRESS_MESSAGES = 24
/** Default parent-session bucket cap. */
export const MAX_PROGRESS_SESSIONS = 64

const ROLE_SET = new Set(PROGRESS_ROLES)
const MESSAGE_STATE_SET = new Set(PROGRESS_MESSAGE_STATES)
const TERMINAL_MESSAGE_STATES = new Set(['delivered', 'not_delivered'])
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

function isValidTaskId(value) {
  return isNonEmptyString(value) && value.length <= 512
}

function isValidReceiptId(value) {
  return isNonEmptyString(value) && value.length <= 512
}

function safeEpochMs(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** A duplicate state is a no-op; terminal states are immutable; no queue revival. */
function messageTransitionAllowed(previous, next) {
  if (previous === next || TERMINAL_MESSAGE_STATES.has(previous)) return false
  if (previous === 'unconfirmed' && next === 'queued') return false
  return MESSAGE_STATE_SET.has(next)
}

function safeAttempt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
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
  if (!isObjectLike(ctx)) return undefined
  return trackers.get(ctx)
}

/**
 * Create the in-memory progress tracker bound to one plugin ctx.
 * @param {object} ctx - Cordis context exposing `on()` for host start events.
 * @param {{ maxItems?: number, maxSessions?: number }} [options]
 * @returns {{ onProgress: Function, onLedgerEvent: Function, snapshot: Function, dispose: Function }}
 */
export function createProgressTracker(ctx, options = {}) {
  if (!isObjectLike(ctx)) {
    throw new TypeError('createProgressTracker: ctx must be an object')
  }
  const existing = trackers.get(ctx)
  if (existing !== undefined) return existing
  const optionsObject = isNonArrayObject(options) ? options : {}
  const maxItems = Number.isSafeInteger(optionsObject.maxItems) && optionsObject.maxItems > 0
    ? optionsObject.maxItems
    : MAX_PROGRESS_ITEMS
  const maxSessions = Number.isSafeInteger(optionsObject.maxSessions) && optionsObject.maxSessions > 0
    ? optionsObject.maxSessions
    : MAX_PROGRESS_SESSIONS
  const maxMessages = Number.isSafeInteger(optionsObject.maxMessages) && optionsObject.maxMessages > 0
    ? optionsObject.maxMessages
    : MAX_PROGRESS_MESSAGES

  /** parentId -> Map(taskId -> item); Map insertion order is the session LRU. */
  const sessions = new Map()
  /** parentId -> Map(messageId -> receipt); independent session LRU. */
  const messageSessions = new Map()
  /** messageId -> receipt, bounded with the buckets, for cross-owner rejection. */
  const messageOwners = new Map()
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

  function dropMessageRecord(record) {
    if (messageOwners.get(record.messageId) === record) messageOwners.delete(record.messageId)
  }

  function ensureMessageBucket(parentId) {
    let bucket = messageSessions.get(parentId)
    if (bucket === undefined) bucket = new Map()
    messageSessions.delete(parentId)
    messageSessions.set(parentId, bucket)
    while (messageSessions.size > maxSessions) {
      const [oldParent, oldBucket] = messageSessions.entries().next().value
      for (const record of oldBucket.values()) dropMessageRecord(record)
      messageSessions.delete(oldParent)
    }
    return bucket
  }

  function evictOldestMessage(bucket) {
    const oldest = bucket.values().next().value
    if (oldest === undefined) return
    bucket.delete(oldest.messageId)
    dropMessageRecord(oldest)
  }

  function projectMessage(record) {
    return {
      messageId: record.messageId,
      itemId: record.itemId,
      childId: record.childId,
      state: record.state,
      at: record.at,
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
      if (disposed || !isNonArrayObject(info)) return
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
      if (disposed || !isNonArrayObject(event)) return
      const { parentId, taskId, role, stage } = event
      if (!isNonEmptyString(parentId) || !isValidTaskId(taskId)
        || !ROLE_SET.has(role) || !AUXILIARY_STAGES.has(stage)) return
      const attempt = safeAttempt(event.attempt)
      const reasonCode = stage === 'failed' || stage === 'cancelled' || stage === 'unreconciled'
        ? safeReasonCode(event.reasonCode)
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
      item.confirmedReasonCode = safeReasonCode(event.reason)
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
      item.confirmedReasonCode = safeReasonCode(event.lastReason) ?? 'unreconciled'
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
        ...(safeReasonCode(reason) === undefined ? {} : { reasonCode: reason }),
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
    const cause = safeReasonCode(event.cause) ?? 'persistence'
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
      if (disposed || !isNonArrayObject(event)) return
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

  function onMessageProgress(event) {
    try {
      if (disposed || !isNonArrayObject(event)) return
      const { parentId, taskId, childId, messageId, state } = event
      if (!isValidReceiptId(parentId) || !isValidTaskId(taskId)
        || !isValidReceiptId(childId) || !isValidReceiptId(messageId)
        || !MESSAGE_STATE_SET.has(state)) return
      const at = safeEpochMs(event.at)
      if (at === undefined) return
      const existing = messageOwners.get(messageId)
      if (existing !== undefined) {
        // A message id belongs to exactly one parent/task/child owner.
        if (existing.parentId !== parentId || existing.taskId !== taskId
          || existing.childId !== childId) return
        if (!messageTransitionAllowed(existing.state, state)) return
        existing.state = state
        existing.at = at
        const bucket = messageSessions.get(parentId)
        if (bucket !== undefined) {
          messageSessions.delete(parentId)
          messageSessions.set(parentId, bucket)
        }
        return
      }
      const bucket = ensureMessageBucket(parentId)
      const record = {
        parentId,
        taskId,
        childId,
        messageId,
        itemId: publicIdOf(taskId),
        state,
        at,
      }
      bucket.set(messageId, record)
      messageOwners.set(messageId, record)
      while (bucket.size > maxMessages) evictOldestMessage(bucket)
    } catch {
      // Receipt signals must never alter a dispatch or task outcome.
    }
  }

  function snapshot(sessionId) {
    if (typeof sessionId !== 'string') {
      throw new TypeError('progress snapshot: sessionId must be a string')
    }
    const bucket = sessions.get(sessionId)
    const items = bucket === undefined
      ? []
      : [...bucket.values()]
        .sort((a, b) => {
          const rank = stageRank(visibleStage(a)) - stageRank(visibleStage(b))
          if (rank !== 0) return rank
          if (a.updated !== b.updated) return b.updated - a.updated
          return a.publicId < b.publicId ? -1 : a.publicId > b.publicId ? 1 : 0
        })
        .map(item => project(item))
    const messageBucket = messageSessions.get(sessionId)
    const out = { sessionId, items }
    if (messageBucket !== undefined && messageBucket.size > 0) {
      out.messages = [...messageBucket.values()].map(record => projectMessage(record))
    }
    return out
  }

  function dispose() {
    if (disposed) return
    disposed = true
    sessions.clear()
    messageSessions.clear()
    messageOwners.clear()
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

  const tracker = { onProgress, onLedgerEvent, onMessageProgress, snapshot, dispose }
  trackers.set(ctx, tracker)
  return tracker
}
