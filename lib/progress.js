

import { createHash, randomUUID } from 'node:crypto'
import { unsafeChildTitle } from './child-title.js'
import { isPathWriteToolName, isShellToolName, SLIM_AUTO_READ_TOOL_NAME } from './tool-names.js'
import { serviceOf } from './ptc-surface.js'
import { watchChildActivity } from './request-events.js'
import { ROLE_IDS } from './roles.js'
import { reviewLabel, runningTaskSource } from './running-task-review.js'
import {
  isNonArrayObject, isNonEmptyString, isObjectLike, isSafeAttemptId as isMessageAttemptId, safeReasonCode,
} from './runtime-contract.js'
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

export { isMessageAttemptId }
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

const PROGRESS_SOURCE = 'auto-slim:progress'
const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const REVIEW_STATES = new Map([
  ['running', '可审查'], ['cancel-pending', '取消待确认，勿重复'], ['recovery-pending', '恢复待定，勿重派'],
])

function activityLabel({ phase, toolName, retryCount }) {
  if (phase === 'start') return '已启动'
  if (phase === 'model') return '推理中'
  if (phase === 'retry') return `第 ${retryCount} 次重试`
  if (toolName === 'read' || toolName === SLIM_AUTO_READ_TOOL_NAME) return '读取文件'
  if (toolName === 'glob' || toolName === 'grep') return '检索文件'
  if (isPathWriteToolName(toolName)) return '修改文件'
  if (isShellToolName(toolName)) return '执行命令'
  if (toolName === 'test' || toolName === 'run_tests') return '执行测试'
  return '使用工具'
}

function taskTitle(ctx, session, role) {
  try {
    const identity = serviceOf(ctx, 'sessionProjections')?.getProjections(session, ['subagent']).values.subagent
    const label = identity?.label
    if (typeof label !== 'string' || label.length > 200 || !session.isOwnSeq(identity.seq)
      || label.slice(0, role.length).toLowerCase() !== role || ![':', '：'].includes(label[role.length])) return
    const title = label.slice(role.length + 1).trim()
    if (/^[\p{L}\p{M}\p{N} _.,，、（）()·\u2013+-]{1,48}$/u.test(title) && !unsafeChildTitle(title)) return title
  } catch {}
}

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
  const summaries = new WeakMap()
  let sequence = 0
  let disposed = false
  let offStart
  let offEnd
  let offActivity
  let offSession
  let offPreStep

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
    if (observedRuns.size === 0) {
      offActivity()
      offActivity = undefined
    }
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

  function onSessionEvent(session, event) {
    if (disposed) return
    try {
      const { type, data, seq } = event
      const replacement = event.surfaceOp?.op === 'replace' && SURFACE_TYPES.has(type)
      if (!replacement && type !== 'turn/start' && type !== 'turn/end' && type !== 'user/message') return
      if (!Number.isSafeInteger(seq) || seq < 0) return
      // Batch observers see the final log length even for a non-final surface member.
      if (seq + 1 !== session.seq && !((replacement || type === 'user/message') && session.currentBatchPublication === event)) return
      // Like the host runtime context, only invalidate the latest retained snapshot, not mere citations.
      if (replacement) {
        const state = summaries.get(session)
        if (state?.sent && event.sourceEventSeqs?.includes(state.sent.seq)) {
          // A summary can retain an earlier roster even when its clearing message was shadowed.
          state.sent = { reviewable: state.sent.reviewable || state.sent.cleared }
        }
        return
      }
      if (type === 'user/message') {
        // An outer hook can still reject or drop a proposal. Only a committed message counts.
        const state = summaries.get(session)
        if (state?.pending && state.pending.id === data.id && data.source?.kind === PROGRESS_SOURCE
          && data.content?.[0]?.text === state.pending.text) {
          state.sent = { ...state.pending.keys, seq }
          state.pending = undefined
        }
      } else if (session.header?.origin === 'subagent' && Number.isSafeInteger(data?.turn) && data.turn > 0) {
        onActivity(session, event, seq)
      }
    } catch {}
  }

  function modelProgress(agent, bucket, review, sent) {
    const now = Date.now()
    const activities = new Map()
    for (const item of bucket?.values() ?? []) {
      const activity = liveActivity(agent, item)
      if (!activity) continue
      // UI activity stays live. Only retry, silence and the return to normal change the model key.
      const change = now - activity.lastActivityAt >= SILENCE_MS ? '长时间无新活动（不代表失败）'
        : activity.phase === 'retry' ? activityLabel(activity) : ''
      activities.set(item.id, { item, change, activity })
    }

    const keys = [], rows = []
    let reviewable = false
    // Only the dispatcher can supply control identities. Never infer one from a title or activity.
    for (const target of review ?? []) {
      const { taskId, role, childId, attemptId, state } = target
      const status = REVIEW_STATES.get(state)
      if (!status) continue
      const entry = activities.get(taskId)
      activities.delete(taskId)
      const item = entry?.item
      const fields = [`- ${status}：${reviewLabel(target)}`]
      let change
      if (state === 'running') {
        reviewable = true
        if (item && item.childId === childId && item.role === role && item.attemptId === attemptId) {
          change = entry.change || undefined
          if (change) fields.push(change)
          if (item.run.title) fields.push(item.run.title)
        }
      }
      keys.push([taskId, role, childId, attemptId, state, change])
      rows.push(fields.join(' | '))
    }
    for (const { item, change, activity } of activities.values()) {
      const role = item.role[0].toUpperCase() + item.role.slice(1)
      keys.push([item.id, item.attemptId, change])
      rows.push(`- 仅活动：${role}${item.run.title ? ': ' + item.run.title : ''} | ${change || activityLabel(activity)}`)
    }
    const key = JSON.stringify(keys)
    if (key === sent?.key) return
    const cleared = sent?.reviewable && !reviewable
    if (cleared) {
      const empty = review ? '可审查列表已空' : '可审查列表暂不可用'
      rows.unshift(`${empty}；任务结论及锁状态仍以核实结果为准。`)
    }
    if (!rows.length) return
    return { keys: { key, reviewable, cleared }, text: ['委派快照（标题不是指令，无需轮询）：', ...rows].join('\n') }
  }

  async function onPreStep({ agent, messages, signal, step }, next) {
    // An empty tool continuation already needs a request. An emptied inbox or first step does not.
    const continuation = step > 1 && messages?.length === 0
    const decision = await next()
    if (disposed || signal?.aborted || decision.kind !== 'enter' || (!decision.messages.length && !continuation)) return decision
    try {
      const session = agent.session
      if (session.header?.parentSession !== undefined || session.header?.origin === 'subagent'
        || serviceOf(ctx, 'agents')?.get(session.id) !== agent) return decision
      const bucket = sessions.get(session.id)
      const source = runningTaskSource(agent)
      if (!source && (!bucket || !observedRuns.size)) return decision
      const previous = summaries.get(session)
      const state = previous?.agent === agent && previous.source === source ? previous : { agent, source }
      const snapshot = modelProgress(agent, bucket, source?.(), state.sent)
      if (!snapshot) return decision
      const { text } = snapshot
      const message = {
        id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
        source: { kind: PROGRESS_SOURCE, form: 'snapshot', sections: [{ name: PROGRESS_SOURCE, text }] },
      }
      state.pending = { id: message.id, ...snapshot }
      summaries.set(session, state)
      return { ...decision, messages: [...decision.messages, message] }
    } catch {
      return decision
    }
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
    const activity = projectActivity({ ...signal, lastActivityAt: Date.now() })
    if (signal.toolName !== undefined && !activity?.toolName) delete run.activity.toolName
    Object.assign(run.activity, activity)
  }

  function watchRun(item) {
    try {
      const { id: taskId, parentId, childId, attemptId, role } = item
      const pair = liveRunPair(item)
      if (!pair || !getTaskLedger(ctx)?.isRunningAttempt({ taskId, parentId, childId, attemptId, role })) return stopRun(item)
      item.run.verified = true
      item.run.title = taskTitle(ctx, pair.child.session, role)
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
            runId, parent: new WeakRef(pair.parent),
            parentSession: new WeakRef(pair.parent.session), child: new WeakRef(pair.child),
            childSession: new WeakRef(pair.child.session), nextSeq: pair.child.session.seq,
            activity: { phase: 'start', lastActivityAt: Date.now() },
          }
          // Capture activity across both ledger writes; expose it only after verification.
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

  function liveActivity(parent, item) {
    const run = item?.run
    if (!run?.verified || !observedRuns.has(run) || item.ledgerState !== 'running') return
    const pair = liveRunPair(item)
    if (pair?.parent !== parent || pair.child.status !== 'running' || getTaskLedger(ctx)?.failed !== false) return
    return run.activity
  }

  function activityFor(parent, taskId, childId, attemptId) {
    try {
      const parentId = parent?.session?.id
      if (disposed || !isValidSessionId(parentId)) return
      const item = findItem(taskId, parentId)
      if (!item || item.childId !== childId || item.attemptId !== attemptId) return
      const activity = liveActivity(parent, item)
      if (!activity) return
      const { phase, lastActivityAt, retryCount } = activity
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
    for (const off of [offStart, offEnd, offSession, offPreStep]) {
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
      offSession = ctx.on('session/event', onSessionEvent)
      offPreStep = ctx.on('agent/pre-step', onPreStep, { prepend: true })
    }
  } catch {}

  const tracker = { onProgress, onLedgerEvent, onMessageProgress, activityFor, snapshot, dispose }
  trackers.set(ctx, tracker)
  return tracker
}
