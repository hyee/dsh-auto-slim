

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createPublisher } from './evidence.js'
import { serviceOf } from './ptc-surface.js'
import { watchChildActivity } from './request-events.js'
import { ROLE_IDS } from './roles.js'
import { isNonArrayObject, isNonEmptyString, isObjectLike, safeReasonCode } from './runtime-contract.js'
import { getTaskLedger } from './task-ledger.js'
import { isValidSessionId } from './usage-api.js'

export const PROGRESS_STAGES = Object.freeze([
  'waiting', 'judging', 'starting', 'running', 'retrying', 'fallback',
  'completed', 'failed', 'cancelled', 'unreconciled',
])

export const PROGRESS_MESSAGE_STATES = Object.freeze([
  'queued', 'delivered', 'not_delivered', 'unconfirmed', 'acknowledged',
])

export const PROGRESS_ROLES = Object.freeze([
  ...ROLE_IDS,
  'councillor-alpha', 'councillor-beta', 'councillor-gamma',
  'councillor-delta', 'councillor-epsilon', 'council',
])

export { SAFE_REASON_CODES } from './runtime-contract.js'

export const MAX_PROGRESS_ITEMS = 24
export const MAX_PROGRESS_MESSAGES = 24
export const MAX_PROGRESS_SESSIONS = 64

const ROLE_SET = new Set(PROGRESS_ROLES)
const MESSAGE_STATE_SET = new Set(PROGRESS_MESSAGE_STATES)
const TERMINAL_MESSAGE_STATES = new Set(['delivered', 'not_delivered', 'acknowledged'])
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
const SILENCE_MS = 10 * 60 * 1000
const ACTIVITY_PHASES = new Set(['start', 'model', 'tool', 'retry'])
const ACTIVITY_NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_.:+-]{0,127}$/

const trackers = new WeakMap()

function isValidTaskId(value) {
  return isNonEmptyString(value) && value.length <= 512
}

function isValidReceiptId(value) {
  return isNonEmptyString(value) && value.length <= 512
}

export function isMessageDirection(value) {
  return value === 'to-parent' || value === 'to-child'
}

export function isMessageAttemptId(value) {
  return typeof value === 'string' && /^a[1-9][0-9]{0,15}$/.test(value)
    && Number.isSafeInteger(Number(value.slice(1)))
}

function safeEpochMs(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function projectActivity(raw) {
  const lastActivityAt = safeEpochMs(raw.lastActivityAt)
  if (lastActivityAt === undefined) return
  const out = { lastActivityAt }
  const { phase, retryCount } = raw
  if (ACTIVITY_PHASES.has(phase)) out.phase = phase
  for (const key of ['model', 'toolName']) {
    const value = raw[key]
    if (typeof value === 'string' && ACTIVITY_NAME.test(value)) out[key] = value
  }
  if (safeAttempt(retryCount) !== undefined) out.retryCount = retryCount
  return out
}

function messageTransitionAllowed(previous, next) {
  if (next === 'acknowledged') return previous === 'delivered'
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

export function getProgressTracker(ctx) {
  if (!isObjectLike(ctx)) return undefined
  return trackers.get(ctx)
}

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

  const sessions = new Map()
  const messageSessions = new Map()
  const messageOwners = new Map()
  const childIndex = new Map()
  const pendingStarts = new Map()
  const seenRuns = new Map()
  const observedRuns = new Set()
  const silenceMarkers = new Map()
  let parentTurns = new WeakMap()
  let sequence = 0
  let disposed = false
  let offStart
  let offEnd
  let offActivity
  let offClaim
  let offTurn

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
      degradedRecoverable: false,
      updated: 0,
    }
    bucket.set(taskId, item)
    return item
  }

  function dropItem(item) {
    stopRun(item)
    const bucket = sessions.get(item.parentId)
    if (bucket !== undefined) {
      bucket.delete(item.id)
      if (bucket.size === 0) sessions.delete(item.parentId)
    }
    if (item.childId !== undefined) {
      const key = childKey(item.parentId, item.childId)
      if (childIndex.get(key) === item) childIndex.delete(key)
      dropPending(key)
    }
  }

  function clearSessionKeys(parentId) {
    const prefix = `${parentId}\u0000`
    for (const key of pendingStarts.keys()) {
      if (key.startsWith(prefix)) dropPending(key)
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
      for (const item of oldBucket.values()) dropItem(item)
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
    if (item.run) {
      if (visibleStage(item) !== 'running') stopRun(item)
      else if (item.ledgerState === 'running' && !item.run.verified) watchRun(item)
    }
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
    const message = {
      messageId: record.messageId,
      itemId: record.itemId,
      childId: record.childId,
      state: record.state,
      at: record.at,
    }
    if (record.direction !== undefined) message.direction = record.direction
    if (record.attemptId !== undefined) message.attemptId = record.attemptId
    return message
  }

  function project(item) {
    const stage = visibleStage(item)
    const out = { id: item.publicId, role: item.role, stage }
    if (item.run?.verified) Object.assign(out, item.run.activity)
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

  function releaseRun(run) {
    if (!observedRuns.delete(run)) return
    clearTimeout(run.timer)
    if (observedRuns.size === 0) {
      offActivity()
      offActivity = undefined
    }
    clearSilence(run)
  }

  function dropPending(key) {
    releaseRun(pendingStarts.get(key))
    pendingStarts.delete(key)
  }

  function stopRun(item) {
    const run = item.run
    item.run = undefined
    releaseRun(run)
  }

  function livePair(parentId, childId) {
    const agents = serviceOf(ctx, 'agents')
    const parent = agents?.get(parentId)
    const child = agents?.get(childId)
    const root = parent?.session?.header
    const header = child?.session?.header
    if (parent?.id !== parentId || parent.session?.id !== parentId || !root
      || (root.id !== undefined && root.id !== parentId)
      || root.parentSession !== undefined || root.origin === 'subagent'
      || child?.id !== childId || child.session?.id !== childId
      || header?.origin !== 'subagent' || header.parentSession !== parentId
      || (header.id !== undefined && header.id !== childId)) return
    return { parent, child }
  }

  function liveRunPair(item) {
    const { parentId, childId, run } = item
    const pair = livePair(parentId, childId)
    if (!pair || pair.parent !== run.parent.deref() || pair.child !== run.child.deref()
      || pair.parent.session !== run.parentSession.deref()
      || pair.child.session !== run.childSession.deref()
      || childIndex.get(childKey(parentId, childId)) !== item) return
    return pair
  }

  function verifiedParent(item) {
    const { id: taskId, parentId, childId, attemptId, role } = item
    const pair = liveRunPair(item)
    if (pair && getTaskLedger(ctx)?.isRunningAttempt({ taskId, parentId, childId, attemptId, role })) return pair.parent
  }

  function silenceParent(run) {
    const parent = run.parent.deref()
    const session = run.parentSession.deref()
    if (session && parent?.id === run.parentId && parent.session === session
      && serviceOf(ctx, 'agents')?.get(run.parentId) === parent) return parent
  }

  function removeSilence(marker) {
    try {
      const { message, returned, run } = marker
      const inbox = silenceParent(run)?.inbox
      if (typeof inbox?.remove !== 'function') return
      const matchesId = pending => pending.id === message.id
      const pending = inbox.nextTurn?.find(matchesId) ?? inbox.nextStep?.find(matchesId)
      if (pending === undefined) return 'not-pending'
      if ((returned === undefined || pending === returned) && isDeepStrictEqual(pending, message)) inbox.remove(message.id)
    } catch {}
  }

  function clearSilence(run) {
    const marker = run.silence
    if (marker === undefined) return
    marker.stale = true
    if (marker.submitting) return
    run.silence = undefined
    const id = marker.message.id
    if (!marker.claimed && removeSilence(marker) === 'not-pending' && !disposed) {
      // The synchronous claim notification follows removal from the public queues.
      queueMicrotask(() => silenceMarkers.delete(id))
    } else silenceMarkers.delete(id)
  }

  function onSilenceClaim(payload) {
    if (disposed) return
    try {
      const { agent, message, turn } = payload
      const marker = silenceMarkers.get(message?.id)
      if (!marker || marker.claimed || !agent || silenceParent(marker.run) !== agent) return
      const episode = parentTurns.get(agent.session)
      marker.claimed = true
      if (!episode || episode.ended || episode.turn !== turn || episode.parent.deref() !== agent
        || (marker.returned && marker.returned !== message) || !isDeepStrictEqual(marker.message, message)) {
        silenceMarkers.delete(message.id)
        return
      }
      marker.returned = undefined
      episode.claims.set(message.id, marker)
    } catch {}
  }

  function settleSilenceClaims(session, episode, mayReturn) {
    for (const [id, marker] of episode.claims) {
      if (mayReturn && marker.returned) {
        // The Session rejects another append while publishing turn/end.
        queueMicrotask(() => {
          if (disposed) return
          if (parentTurns.get(session) !== episode) silenceMarkers.delete(id)
          else if (marker.stale) removeSilence(marker)
          else marker.claimed = false
        })
      } else silenceMarkers.delete(id)
    }
    episode.claims.clear()
  }

  function onSilenceTurn(session, event) {
    if (disposed) return
    try {
      const { type, data, seq } = event
      if (type !== 'turn/start' && type !== 'step/start' && type !== 'turn/end' && type !== 'agent/inbox/spliced') return
      if (!Number.isSafeInteger(seq) || seq < 0 || seq + 1 !== session?.seq) return
      if (session.header?.origin === 'subagent') {
        if ((type === 'turn/start' || type === 'turn/end') && Number.isSafeInteger(data?.turn) && data.turn > 0) {
          onActivity(session, event, seq)
        }
        return
      }
      const episode = parentTurns.get(session)
      if (type !== 'turn/start' && (!episode || episode.ended)) return
      const parent = serviceOf(ctx, 'agents')?.get(session.id)
      if (parent?.id !== session.id || parent.session !== session || session.header?.parentSession !== undefined) return
      if (type === 'turn/start') {
        if (!Number.isSafeInteger(data.turn) || data.turn < 1) return
        if (episode) settleSilenceClaims(session, episode, false)
        parentTurns.set(session, { parent: new WeakRef(parent), turn: data.turn, claims: new Map() })
      } else if (episode.parent.deref() === parent) {
        if (type === 'agent/inbox/spliced') {
          if (data.target !== 'next-turn' || data.start !== 0 || (data.removedCount ?? 0) !== 0 || data.outcome !== undefined) return
          for (const message of data.inserted) {
            const marker = episode.claims.get(message.id)
            if (marker && isDeepStrictEqual(marker.message, message)) marker.returned ??= message
          }
        } else if (data.turn === episode.turn) {
          const ended = type === 'turn/end'
          if (ended) episode.ended = true
          settleSilenceClaims(session, episode, ended && (data.reason?.kind === 'aborted' || data.reason?.kind === 'error'))
        }
      }
    } catch {}
  }

  const remind = createPublisher(ctx, item => {
    const parent = verifiedParent(item)
    if (!parent) return stopRun(item)
    const run = item.run
    if (run.silence !== undefined || run.child.deref()?.status !== 'running') return
    const text = `No observed activity for ${SILENCE_MS / 60_000} minutes from ${item.role} `
      + `(child ${item.childId}, task ${item.publicId}, attempt ${item.confirmedAttempt}). `
      + 'Please assess; this is not a failure or completion.'
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: item.childId, reportKind: 'silence' },
    }
    // Synchronous callbacks and throws can occur during inbox submission.
    const marker = { run, message: structuredClone(message), submitting: true }
    run.silence = marker
    silenceMarkers.set(message.id, marker)
    try {
      return parent.steer(message)
    } finally {
      marker.submitting = false
      if (marker.stale) clearSilence(run)
    }
  }, 'child silence')

  function arm(item, delay) {
    const run = item.run
    clearTimeout(run.timer)
    const timer = setTimeout(() => {
      if (disposed || item.run !== run || run.timer !== timer) return
      run.timer = undefined
      remind(item)
    }, delay)
    run.timer = timer
    timer.unref?.()
  }

  function onActivity(session, signal, seq) {
    if (disposed) return
    const key = childKey(session?.header?.parentSession, session?.id)
    const item = childIndex.get(key)
    const run = item?.run ?? pendingStarts.get(key)
    // Session events have no runId: require the original live session and a post-start log offset.
    if (!run?.activity || run.childSession.deref() !== session || run.child.deref()?.session !== session) return
    if (seq !== undefined) {
      if (seq < run.nextSeq) return
      run.nextSeq = seq + 1
    }
    if (signal.type === 'turn/start') {
      run.turn = signal.data.turn
      return
    }
    if (signal.type === 'turn/end') {
      if ((run.turn !== undefined && run.turn !== signal.data.turn) || !isNonEmptyString(signal.data.reason?.kind)) return
      if (item?.run) return stopRun(item)
      // Dispatch may still need the host start, but a later turn can share its runId.
      pendingStarts.set(key, { runId: run.runId })
      return releaseRun(run)
    }
    Object.assign(run.activity, projectActivity({ ...signal, lastActivityAt: Date.now() }))
    if (run.verified) {
      arm(item, SILENCE_MS)
      clearSilence(run)
    }
  }

  function watchRun(item) {
    try {
      if (!verifiedParent(item)) return stopRun(item)
      item.run.verified = true
      const elapsed = Math.max(0, Date.now() - item.run.activity.lastActivityAt)
      arm(item, Math.max(0, SILENCE_MS - elapsed))
    } catch {
      stopRun(item)
    }
  }

  function captureStart(info) {
    const { id, runId, parentSessionId } = info
    try {
      if (offEnd && info.provider === 'spawn' && info.local === true
        && isValidSessionId(id) && isValidSessionId(parentSessionId)) {
        const pair = livePair(parentSessionId, id)
        if (pair) {
          const run = {
            runId, parentId: parentSessionId, parent: new WeakRef(pair.parent),
            parentSession: new WeakRef(pair.parent.session), child: new WeakRef(pair.child),
            childSession: new WeakRef(pair.child.session), nextSeq: pair.child.session.seq,
            activity: { phase: 'start', lastActivityAt: Date.now() },
          }
          // Observe across both ledger writes, but only arm and project after verification.
          offActivity ??= watchChildActivity(ctx, onActivity)
          observedRuns.add(run)
          return run
        }
      }
    } catch {}
    return { runId }
  }

  function bindStart(item, start) {
    item.hostStarted = true
    if (start.activity && ROLE_IDS.includes(item.role)) item.run = start
    else releaseRun(start)
  }

  function onHostEnd(info) {
    try {
      if (disposed || info?.local !== true || info.provider !== 'spawn' || !isNonEmptyString(info.runId)) return
      const key = childKey(info.parentSessionId, info.id)
      if (pendingStarts.get(key)?.runId === info.runId) dropPending(key)
      const item = childIndex.get(key)
      if (item?.run?.runId === info.runId) stopRun(item)
    } catch {}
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
        if (!pendingStarts.has(key)) pendingStarts.set(key, captureStart(info))
        if (pendingStarts.size > MAX_PENDING_STARTS) dropPending(pendingStarts.keys().next().value)
        return
      }
      if (item.degraded || item.hostStarted) return
      if (item.overlay !== undefined && item.overlay.attempt !== undefined
        && item.overlay.attempt > item.confirmedAttempt) return
      if (item.ledgerState === 'succeeded' || item.ledgerState === 'failed'
        || item.ledgerState === 'cancelled' || item.ledgerState === 'unreconciled') return
      bindStart(item, captureStart(info))
      if (item.ledgerState === 'dispatched' || item.ledgerState === 'running') {
        item.confirmedStage = 'running'
        item.confirmedReasonCode = undefined
      }
      markUpdated(item)
    } catch {
    }
  }

  function setChildId(item, childId) {
    if (!isNonEmptyString(childId)) return
    if (item.childId === childId) return
    if (item.childId !== undefined) {
      stopRun(item)
      item.hostStarted = false
      const oldKey = childKey(item.parentId, item.childId)
      if (childIndex.get(oldKey) === item) childIndex.delete(oldKey)
      dropPending(oldKey)
    }
    item.childId = childId
    const key = childKey(item.parentId, childId)
    const previous = childIndex.get(key)
    if (previous) stopRun(previous)
    childIndex.set(key, item)
    const start = pendingStarts.get(key)
    if (start) {
      pendingStarts.delete(key)
      bindStart(item, start)
    }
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
      stopRun(item)
      const oldKey = childKey(parentId, item.childId)
      if (childIndex.get(oldKey) === item) childIndex.delete(oldKey)
      dropPending(oldKey)
      item.childId = undefined
    }
    item.overlay = undefined
    item.confirmedAttempt = attempt
    item.attemptId = attemptId
    item.ledgerState = 'planned'
    item.hostStarted = false
    item.degraded = false
    item.degradedRecoverable = false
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
    const childId = isNonEmptyString(event.childId) ? event.childId : undefined
    const terminal = state === 'succeeded' || state === 'failed' || state === 'cancelled'
    const recovering = item.degraded && terminal && item.degradedRecoverable === true
    if (item.degraded && !recovering) return
    if (recovering && item.childId !== undefined && childId !== item.childId) return
    if (item.overlay !== undefined && item.overlay.attempt !== undefined
      && item.overlay.attempt > item.confirmedAttempt) return
    const reconciling = item.ledgerState === 'unreconciled' || recovering
    if (reconciling) {
      if (state !== 'succeeded' && state !== 'failed' && state !== 'cancelled') return
    } else if (TERMINAL_LEDGER_STATES.has(item.ledgerState)) {
      return
    }
    if (recovering) {
      item.degraded = false
      item.degradedRecoverable = false
    }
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
      if (childId !== undefined) setChildId(item, childId)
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
    if (key !== undefined) dropPending(key)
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

    if (reason === 'duplicate' || reason === 'attempt-active' || reason === 'identity-conflict') {
      const item = sessions.get(parent)?.get(taskId)
      if (item?.confirmedAttempt === 0 && item.role === role
        && item.overlay?.stage === 'waiting' && item.overlay.attempt === undefined) dropItem(item)
      return
    }

    if (reason === 'unreconciled') {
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
      item.degradedRecoverable = false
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
    if (eventChild !== undefined) dropPending(childKey(item.parentId, eventChild))
    const hasChild = item.childId !== undefined || item.hostStarted || eventChild !== undefined
      || item.ledgerState === 'dispatched' || item.ledgerState === 'running'
      || attemptedState === 'dispatched' || attemptedState === 'running' || attemptedState === 'succeeded'
      || attemptedState === 'unreconciled'
    const cause = safeReasonCode(event.cause) ?? 'persistence'
    item.degraded = true
    item.degradedRecoverable = event.cause === undefined || event.cause === 'persistence'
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
    }
  }

  function onMessageProgress(event) {
    try {
      if (disposed || !isNonArrayObject(event)) return
      const { parentId, taskId, childId, messageId, state, direction, attemptId } = event
      if (!isValidReceiptId(parentId) || !isValidTaskId(taskId)
        || !isValidReceiptId(childId) || !isValidReceiptId(messageId)
        || !MESSAGE_STATE_SET.has(state)
        || (direction !== undefined && !isMessageDirection(direction))
        || (attemptId !== undefined && !isMessageAttemptId(attemptId))) return
      const at = safeEpochMs(event.at)
      if (at === undefined) return
      const existing = messageOwners.get(messageId)
      // Upstream verifies the receiver; a legacy or unseen delivery cannot prove this binding.
      if (state === 'acknowledged' && (!existing || direction === undefined || attemptId === undefined)) return
      if (existing !== undefined) {
        if (existing.parentId !== parentId || existing.taskId !== taskId
          || existing.childId !== childId || existing.direction !== direction
          || existing.attemptId !== attemptId) return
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
        direction,
        attemptId,
        itemId: publicIdOf(taskId),
        state,
        at,
      }
      bucket.set(messageId, record)
      messageOwners.set(messageId, record)
      while (bucket.size > maxMessages) evictOldestMessage(bucket)
    } catch {
    }
  }

  function activityFor(parent, taskId, childId, attemptId) {
    try {
      const parentId = parent?.session?.id
      if (disposed || !isValidSessionId(parentId)) return
      const item = findItem(taskId, parentId)
      const run = item?.run
      if (!run?.verified || !observedRuns.has(run) || item.ledgerState !== 'running'
        || item.childId !== childId || item.attemptId !== attemptId) return
      const pair = liveRunPair(item)
      if (pair?.parent !== parent || pair.child.status !== 'running' || getTaskLedger(ctx)?.failed !== false) return
      const { phase, lastActivityAt, retryCount } = run.activity
      return projectActivity({ phase, lastActivityAt, retryCount })
    } catch {}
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
    for (const run of observedRuns) releaseRun(run)
    sessions.clear()
    messageSessions.clear()
    messageOwners.clear()
    childIndex.clear()
    pendingStarts.clear()
    seenRuns.clear()
    silenceMarkers.clear()
    parentTurns = new WeakMap()
    for (const off of [offStart, offEnd, offClaim, offTurn]) {
      try { if (typeof off === 'function') off() } catch {}
    }
    if (trackers.get(ctx) === tracker) trackers.delete(ctx)
  }

  try {
    if (typeof ctx.on === 'function') {
      const disposeListener = ctx.on('subagent/start', onHostStart)
      if (typeof disposeListener === 'function') offStart = disposeListener
      const disposeEnd = ctx.on('subagent/end', onHostEnd)
      if (typeof disposeEnd === 'function') offEnd = disposeEnd
      offClaim = ctx.on('agent/inbox/claimed', onSilenceClaim)
      offTurn = ctx.on('session/event', onSilenceTurn)
    }
  } catch {}

  const tracker = { onProgress, onLedgerEvent, onMessageProgress, activityFor, snapshot, dispose }
  trackers.set(ctx, tracker)
  return tracker
}
