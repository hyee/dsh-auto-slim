
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isTransientProviderFailure } from './recovery-eligibility.js'
import { isAttemptId, isShortReason, isTaskId as isId, RUNTIME_REASONS, temperatureOf } from './runtime-contract.js'

export { isAttemptId, storageKeyOf as taskLedgerStorageKey, parseStoredRecord as parseTaskLedgerRecord }

export const TASK_LEDGER_DOMAIN = 'dsh_auto_slim_tasks'

const TABLE = 'tasks'
const SCHEMA_VERSION = 1
const EFFORT_MAX = 64
export const MAX_ATTEMPTS_PER_TASK = 256
export const MAX_LOCAL_FAILED_TASKS = 1024
export const MAX_IDENTITY_TASK_IDS = 8
export const MAX_RETAINED_TASKS = 2048
const RETENTION_RETRY_DELAYS_MS = [100, 200, 400]
const RETENTION_RECOVERY_MS = 60_000
const SAFE_STORAGE_KEY_RE = /^[A-Za-z0-9_-]+$/
const MAX_RAW_STORAGE_KEY_LENGTH = 200
const STATES = new Set([
  'planned',
  'admitted',
  'dispatched',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'unreconciled',
])
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])
const OBSERVABLE = new Set(['admitted', 'dispatched', 'running', 'succeeded', 'failed', 'cancelled', 'unreconciled'])
const judged = new Set(['done', 'failed', 'pending'])
const NOTIFICATION_TRANSITIONS = {
  unconfirmed: ['queued', 'delivered', 'acknowledged', 'not_delivered'],
  queued: ['delivered', 'acknowledged', 'not_delivered'],
  delivered: ['acknowledged'],
  acknowledged: [],
  not_delivered: [],
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseTaskReference(value, allowSummary = false) {
  if (!isObject(value) || !Object.hasOwn(value, 'taskId') || !Object.hasOwn(value, 'attemptId')) return undefined
  const hasSummary = allowSummary && Object.hasOwn(value, 'summary')
  if (Reflect.ownKeys(value).length !== (hasSummary ? 3 : 2)) return undefined
  const { taskId, attemptId } = value
  if (!isId(taskId) || taskId.trim() !== taskId || !isAttemptId(attemptId)) return undefined
  if (!hasSummary) return { taskId, attemptId }
  const { summary } = value
  if (typeof summary !== 'string' || !summary.trim()) return undefined
  return { taskId, attemptId, summary }
}

export function parseTaskSource(value, field) {
  if (field !== 'failureSource' && field !== 'handoff') return undefined
  return parseTaskReference(value, field === 'handoff')
}

export function parseTaskDependencies(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return undefined
  const seen = new Set()
  const dependencies = []
  for (const entry of value) {
    const reference = parseTaskReference(entry)
    if (!reference || seen.has(reference.taskId)) return undefined
    seen.add(reference.taskId)
    dependencies.push(reference)
  }
  return dependencies
}

function isRevision(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isEffort(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= EFFORT_MAX
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function storageKeyOf(taskId) {
  const deviceName = process.platform === 'win32' && /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(taskId)
  if (!deviceName && taskId.length <= MAX_RAW_STORAGE_KEY_LENGTH && SAFE_STORAGE_KEY_RE.test(taskId)) return taskId
  return `t_${sha256(taskId)}`
}

function digestScope(scopeKeys) {
  let serialized
  try {
    serialized = JSON.stringify(scopeKeys ?? [])
  } catch {
    return undefined
  }
  if (typeof serialized !== 'string') return undefined
  return sha256(serialized)
}

export function stableTaskId(...parts) {
  return sha256(JSON.stringify(parts))
}

export const VERIFIED_CHILD_FAILURE = 'child-error-verified'
export const VERIFIED_CONTINUATION_FAILURE = 'child-error-verified-continuation'
// A classified continuation alone, including legacy records, does not prove safe tool outcomes or a local stop.
export const VERIFIED_RESUMABLE_CONTINUATION = 'child-error-verified-continuation-safe'
export const VERIFIED_INTERRUPTED_FAILURE = 'child-error-verified-after-interrupt'
export const VERIFIED_MULTITURN_FAILURE = 'child-error-verified-multiple-turns'
export const VERIFIED_NOT_COMPLETED = 'not-completed-verified'

const FAILURE_CLASSES = new Set(['denied', 'delivery-unknown', 'transient-provider', 'provider-transport', 'unknown'])

function verifiedFailure(attempt) {
  return attempt.state === 'failed' && (attempt.reason === VERIFIED_CHILD_FAILURE
    || attempt.reason === VERIFIED_CONTINUATION_FAILURE || attempt.reason === VERIFIED_RESUMABLE_CONTINUATION
    || attempt.reason === VERIFIED_INTERRUPTED_FAILURE
    || attempt.reason === VERIFIED_MULTITURN_FAILURE || attempt.reason === VERIFIED_NOT_COMPLETED
    || (attempt.reason === 'ambiguous-delivery' && attempt.failureClass === 'delivery-unknown'))
}

function resumableFailure(attempt) {
  if (attempt?.state !== 'failed' || attempt.noSend || !attempt.childId) return false
  if (attempt.stage === 'continue') {
    return attempt.reason === VERIFIED_RESUMABLE_CONTINUATION && isTransientProviderFailure(attempt.failureClass)
  }
  return attempt.reason === VERIFIED_CHILD_FAILURE
    && attempt.failureClass !== 'denied' && attempt.failureClass !== 'delivery-unknown'
}

function pluginReloadCancellation(attempt) {
  return attempt?.state === 'cancelled' && attempt.reason === RUNTIME_REASONS.PLUGIN_RELOAD
}

export function isNoSendRejectedAttempt(attempt) {
  return isObject(attempt) && attempt.state === 'failed' && attempt.noSend === true
}

export function logicalTaskAttempt(attempts) {
  if (!Array.isArray(attempts)) return undefined
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    if (!isNoSendRejectedAttempt(attempts[index])) return attempts[index]
  }
  return undefined
}

// A rejected continuation never superseded the interrupted turn it provisionally closed.
function rejectedInterruption(attempts) {
  const last = attempts?.at(-1)
  if (!isNoSendRejectedAttempt(last) || last.stage !== 'continue' || last.childId !== undefined) return
  const previous = logicalTaskAttempt(attempts)
  if (previous?.state === 'failed' && previous.reason === VERIFIED_INTERRUPTED_FAILURE && previous.recoveryKey
    && previous.parentId === last.parentId && previous.role === last.role) return previous
}

function copyRecovery(target, source) {
  if (!isDigest(source.recoveryKey)) return
  target.recoveryKey = source.recoveryKey
  if (source.recoveryTemperature === null || temperatureOf(source.recoveryTemperature) !== undefined) {
    target.recoveryTemperature = source.recoveryTemperature
  }
}

function sanitizeReason(reason) {
  return isShortReason(reason) ? reason : 'redacted'
}

function normalizeAttemptInput(input) {
  if (!isObject(input) || !isId(input.taskId)) return undefined
  const normalized = {
    taskId: input.taskId,
    retry: input.retry === true,
    continuation: input.continuation === true,
    includeState: input.includeState === true,
  }
  for (const field of ['requestId', 'parentId', 'role', 'councilRunId', 'stage', 'continuationChildId', 'resumeFromAttemptId', 'resumeChildId']) {
    if (input[field] !== undefined && input[field] !== null) {
      if (!isId(input[field])) return undefined
      normalized[field] = input[field]
    }
  }
  if ((normalized.resumeFromAttemptId !== undefined || normalized.resumeChildId !== undefined)
    && (!normalized.continuation || normalized.retry || normalized.requestId === undefined
      || normalized.resumeFromAttemptId === undefined || normalized.resumeChildId === undefined
      || normalized.parentId === undefined || normalized.role === undefined)) return undefined
  if (input.expectedAttemptId !== undefined) {
    if (!isAttemptId(input.expectedAttemptId) || !normalized.continuation || normalized.retry
      || normalized.requestId === undefined || normalized.parentId === undefined || normalized.role === undefined
      || normalized.continuationChildId === undefined
      || (input.verifyCurrent !== undefined && typeof input.verifyCurrent !== 'function')) return undefined
    normalized.expectedAttemptId = input.expectedAttemptId
    normalized.verifyCurrent = input.verifyCurrent
  }
  if (input.resumeInterrupted === true) {
    if (normalized.resumeFromAttemptId === undefined || normalized.stage !== 'continue' || normalized.councilRunId !== undefined
      || (normalized.expectedAttemptId !== undefined && !normalized.verifyCurrent)
      || (normalized.continuationChildId !== undefined && normalized.continuationChildId !== normalized.resumeChildId)) return undefined
    normalized.resumeInterrupted = true
  }
  if (input.dependsOn !== undefined) {
    const dependencies = parseTaskDependencies(input.dependsOn)
    if (!dependencies || normalized.parentId === undefined || normalized.continuation
      || dependencies.some(dep => dep.taskId === input.taskId) || typeof input.verifyDependencies !== 'function') return undefined
    normalized.dependsOn = dependencies
    normalized.verifyDependencies = input.verifyDependencies
  }
  if (input.revision !== undefined && input.revision !== null) {
    if (!isRevision(input.revision)) return undefined
    normalized.revision = input.revision
  }
  if (input.identityTaskIds !== undefined) {
    if (!Array.isArray(input.identityTaskIds) || input.identityTaskIds.length > MAX_IDENTITY_TASK_IDS) return undefined
    const peers = []
    for (const peerId of input.identityTaskIds) {
      if (!isId(peerId)) return undefined
      if (peerId !== input.taskId && !peers.includes(peerId)) peers.push(peerId)
    }
    if (peers.length > 0) normalized.identityTaskIds = peers
  }
  const scopeDigest = digestScope(input.scopeKeys)
  if (scopeDigest === undefined) return undefined
  normalized.scopeDigest = scopeDigest
  return normalized
}

function normalizeObserveInput(input) {
  if (!isObject(input)) return undefined
  if (!isId(input.taskId) || !isId(input.attemptId) || !OBSERVABLE.has(input.state)) return undefined
  const normalized = { taskId: input.taskId, attemptId: input.attemptId, state: input.state }
  if (input.state === 'dispatched') copyRecovery(normalized, input)
  if (input.state === 'unreconciled' && isShortReason(input.reloadRefusal)) normalized.reloadRefusal = input.reloadRefusal
  if (input.childId !== undefined && input.childId !== null) {
    if (!isId(input.childId)) return undefined
    normalized.childId = input.childId
  }
  if (input.reason !== undefined && input.reason !== null) {
    normalized.reason = sanitizeReason(input.reason)
  }
  if (FAILURE_CLASSES.has(input.failureClass) && verifiedFailure({ ...normalized, failureClass: input.failureClass })) {
    normalized.failureClass = input.failureClass
  }
  if (input.noSend === true) normalized.noSend = true
  if (input.scopeKeys !== undefined) {
    if (input.state !== 'admitted') return undefined
    normalized.scopeDigest = digestScope(input.scopeKeys)
    if (normalized.scopeDigest === undefined) return undefined
  }
  if (input.revision !== undefined && input.revision !== null) {
    if (!isRevision(input.revision)) return undefined
    normalized.revision = input.revision
  }
  if (input.councilRunId !== undefined && input.councilRunId !== null) {
    if (!isId(input.councilRunId)) return undefined
    normalized.councilRunId = input.councilRunId
  }
  return normalized
}

function schemaError(message) {
  throw new Error(`invalid task ledger record: ${message}`)
}

function parseOutcome(raw) {
  if (!isObject(raw)) schemaError('judgement outcome must be an object')
  if (raw.ok === true) {
    if (!isEffort(raw.effort)) schemaError('judgement effort must be a short string')
    return { ok: true, effort: raw.effort }
  }
  if (raw.ok === false) {
    if (!isShortReason(raw.reason)) schemaError('judgement reason must be a short code')
    return { ok: false, reason: raw.reason }
  }
  schemaError('judgement outcome must carry a boolean ok')
}

function parseJudgement(raw) {
  if (!isObject(raw)) schemaError('judgement must be an object')
  if (!judged.has(raw.status)) schemaError('judgement status is not recognized')
  const judgement = { status: raw.status }
  if (raw.revision !== undefined) {
    if (!isRevision(raw.revision)) schemaError('judgement revision is invalid')
    judgement.revision = raw.revision
  }
  if (raw.sessionId !== undefined) {
    if (!isId(raw.sessionId)) schemaError('judgement sessionId is invalid')
    judgement.sessionId = raw.sessionId
  }
  if (raw.status === 'done') {
    judgement.outcome = parseOutcome(raw.outcome)
  } else if (raw.outcome !== undefined) {
    schemaError('only a done judgement may carry an outcome')
  }
  if (raw.status === 'failed') {
    if (raw.failure !== 'judge-failed' && raw.failure !== 'judge-invalid') {
      schemaError('failed judgement must carry a known failure code')
    }
    judgement.failure = raw.failure
  } else if (raw.failure !== undefined) {
    schemaError('only a failed judgement may carry a failure code')
  }
  return judgement
}

function notificationFact(input) {
  if (!isObject(input)) return
  const { messageId, kind, state } = input
  if (isId(messageId) && messageId.trim() === messageId && isShortReason(kind)
    && typeof state === 'string' && Object.hasOwn(NOTIFICATION_TRANSITIONS, state)) {
    return { messageId, kind, state }
  }
}

function parseAttemptRecord(raw, index) {
  if (!isObject(raw)) schemaError('attempt must be an object')
  const expectedId = `a${index + 1}`
  if (raw.attemptId !== expectedId) schemaError('attemptId must increase monotonically')
  if (!isDigest(raw.scopeDigest)) schemaError('scopeDigest must be a sha256 hex digest')
  if (!STATES.has(raw.state)) schemaError('attempt state is not recognized')
  const attempt = { attemptId: raw.attemptId, scopeDigest: raw.scopeDigest, state: raw.state }
  copyRecovery(attempt, raw)
  for (const field of ['requestId', 'parentId', 'role', 'councilRunId', 'stage', 'childId']) {
    if (raw[field] !== undefined) {
      if (!isId(raw[field])) schemaError(`attempt ${field} is invalid`)
      attempt[field] = raw[field]
    }
  }
  if (raw.revision !== undefined) {
    if (!isRevision(raw.revision)) schemaError('attempt revision is invalid')
    attempt.revision = raw.revision
  }
  if (raw.reason !== undefined) {
    if (!isShortReason(raw.reason)) schemaError('attempt reason must be a short code')
    attempt.reason = raw.reason
  }
  if (attempt.state === 'unreconciled' && attempt.reason === RUNTIME_REASONS.PLUGIN_RELOAD
    && isShortReason(raw.reloadRefusal)) attempt.reloadRefusal = raw.reloadRefusal
  if (raw.noSend !== undefined) {
    if (raw.noSend !== true) schemaError('attempt noSend must be true when present')
    attempt.noSend = true
  }
  if (attempt.childId !== undefined && attempt.noSend !== true && FAILURE_CLASSES.has(raw.failureClass)
    && verifiedFailure({ ...attempt, failureClass: raw.failureClass })) attempt.failureClass = raw.failureClass
  if (raw.notifications !== undefined) {
    if (!Array.isArray(raw.notifications) || !attempt.parentId || !attempt.childId || attempt.noSend) schemaError('invalid notification owner')
    const kinds = new Set()
    attempt.notifications = raw.notifications.map(entry => {
      const fact = notificationFact(entry)
      if (!fact || kinds.has(fact.kind)) schemaError('invalid or duplicate notification')
      kinds.add(fact.kind)
      return fact
    })
  }
  if ((attempt.state === 'dispatched' || attempt.state === 'running' || attempt.state === 'succeeded')
    && attempt.childId === undefined) {
    schemaError(`attempt state ${attempt.state} requires a real childId`)
  }
  return attempt
}

function parseStoredRecord(raw) {
  if (!isObject(raw)) schemaError('record must be an object')
  if (raw.schema !== SCHEMA_VERSION) schemaError('record schema version is not supported')
  if (!isId(raw.taskId)) schemaError('taskId is invalid')
  if (!Number.isInteger(raw.attemptSeq) || raw.attemptSeq < 0) schemaError('attemptSeq is invalid')
  if (!Array.isArray(raw.attempts)) schemaError('attempts must be an array')
  if (raw.attempts.length !== raw.attemptSeq) schemaError('attemptSeq must match the attempt history')
  const attempts = raw.attempts.map(parseAttemptRecord)
  const record = {
    schema: SCHEMA_VERSION,
    taskId: raw.taskId,
    attemptSeq: raw.attemptSeq,
    attempts,
  }
  if (raw.judgement !== undefined) record.judgement = parseJudgement(raw.judgement)
  return record
}

const TASK_VALUE_SCHEMA = {
  parse: parseStoredRecord,
  safeParse(value) {
    try {
      return { success: true, data: parseStoredRecord(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

const DOMAIN_SPEC = Object.freeze({
  name: TASK_LEDGER_DOMAIN,
  version: SCHEMA_VERSION,
  layout: 'per-record',
  tables: Object.freeze({
    [TABLE]: Object.freeze({ valueSchema: TASK_VALUE_SCHEMA }),
  }),
})

async function ledgerPathStatus(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function requiresOfflineMigration(ctx, facility) {
  const config = facility.config
  if ((config?.routes?.[TASK_LEDGER_DOMAIN] ?? config?.backend) !== 'json') return false
  const backend = ctx.get?.('storage.backend.json')
  if (typeof backend?.root !== 'string' || backend.root.length === 0) {
    throw new Error('task ledger could not verify the JSON storage root')
  }
  const publishedTree = await ledgerPathStatus(join(backend.root, TASK_LEDGER_DOMAIN))
  if (publishedTree !== undefined && !publishedTree.isDirectory()) {
    throw new Error('task ledger per-record tree is not a directory')
  }
  const tasks = publishedTree === undefined
    ? undefined
    : await ledgerPathStatus(join(backend.root, TASK_LEDGER_DOMAIN, TABLE))
  if (tasks !== undefined && !tasks.isDirectory()) {
    throw new Error('task ledger per-record table is not a directory')
  }
  return tasks === undefined && await ledgerPathStatus(join(backend.root, `${TASK_LEDGER_DOMAIN}.json`)) !== undefined
}

export function getTaskLedger(ctx) {
  const scope = scopeOf(ctx)
  return scope === undefined ? undefined : ledgers.get(scope)
}

const ledgers = new WeakMap()
const listeners = new WeakMap()
const progressSinks = new WeakMap()

function readFacility(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get('storageDomain')
      return value === null ? undefined : value
    } catch {
    }
  }
  try {
    const value = ctx.storageDomain
    return value === null ? undefined : value
  } catch {
    return undefined
  }
}

function scopeOf(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  const facility = readFacility(ctx)
  if (facility !== null && (typeof facility === 'object' || typeof facility === 'function')) return facility
  return ctx
}

function addListener(ledger, recordEvent) {
  let set = listeners.get(ledger)
  if (set === undefined) {
    set = new Set()
    listeners.set(ledger, set)
  }
  set.add(recordEvent)
}

function emit(ledger, event) {
  const set = listeners.get(ledger)
  if (set === undefined) return
  for (const listener of [...set]) {
    try {
      const result = listener(event)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).then(undefined, () => {})
      }
    } catch {
    }
  }
}

function addProgressSink(ledger, sink) {
  let set = progressSinks.get(ledger)
  if (set === undefined) {
    set = new Set()
    progressSinks.set(ledger, set)
  }
  set.add(sink)
}

function emitProgress(ledger, event) {
  const set = progressSinks.get(ledger)
  if (set === undefined) return
  for (const sink of [...set]) {
    try {
      const result = sink(event)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).then(undefined, () => {})
      }
    } catch {
    }
  }
}

function now() {
  return new Date().toISOString()
}

export function createTaskLedger(ctx, options = {}) {
  const scope = scopeOf(ctx)
  if (scope === undefined) throw new TypeError('createTaskLedger: ctx must be an object')
  const opts = isObject(options) ? options : {}
  const recordEvent = opts.recordEvent
  if (recordEvent !== undefined && typeof recordEvent !== 'function') {
    throw new TypeError('createTaskLedger: recordEvent must be a function')
  }
  const onProgress = opts.onProgress
  if (onProgress !== undefined && typeof onProgress !== 'function') {
    throw new TypeError('createTaskLedger: onProgress must be a function')
  }
  let maxRetainedTasks = MAX_RETAINED_TASKS
  if (opts.maxRetainedTasks !== undefined) {
    if (!Number.isInteger(opts.maxRetainedTasks) || opts.maxRetainedTasks < 0) {
      throw new TypeError('createTaskLedger: maxRetainedTasks must be a non-negative integer')
    }
    maxRetainedTasks = opts.maxRetainedTasks
  }
  const existing = ledgers.get(scope)
  if (existing !== undefined) {
    if (recordEvent !== undefined) addListener(existing, recordEvent)
    if (onProgress !== undefined) addProgressSink(existing, onProgress)
    return existing
  }

  let facility = readFacility(ctx)
  if (facility !== null && (typeof facility === 'object' || typeof facility === 'function')
    && typeof facility.open !== 'function') {
    facility = undefined
  }
  const memoryMode = facility === undefined
  const mode = memoryMode ? 'memory' : 'persistent'

  let state = memoryMode ? 'active' : 'idle'
  let closing = false
  let openPromise
  let closePromise
  let domain
  let table = memoryMode ? memoryTable() : undefined
  const inflight = new Map()
  const activeLocalAttempts = new Map()
  const recentlyFailedAttempts = new Map()
  const chains = new Map()
  const pendingWrites = new Map()
  const pendingSerials = new Set()
  const retentionQueue = new Map()
  const retentionGuards = new Map()
  let interruptedIds
  let retentionRun
  let retentionRequested = false
  let retentionTimer
  let retentionRetryIndex = 0
  let deletingTaskId
  let stalledReason = null
  let deleteAttempts = 0
  let deleteFailures = 0
  let pendingJudgements = memoryMode ? 0 : null
  let recoveredPendingJudgements = pendingJudgements

  function memoryTable() {
    const records = new Map()
    return {
      get(key) {
        return records.get(key)
      },
      async put(key, value) {
        records.set(key, structuredClone(value))
      },
      async delete(key) {
        return records.delete(key)
      },
      entries() {
        return [...records.entries()][Symbol.iterator]()
      },
    }
  }

  function serial(taskId, job, writes = true) {
    const previous = chains.get(taskId) ?? Promise.resolve()
    const run = previous.then(job, job)
    const settled = run.then(() => undefined, () => undefined)
    chains.set(taskId, settled)
    if (writes) pendingWrites.set(taskId, settled)
    pendingSerials.add(run)
    void settled.then(() => {
      pendingSerials.delete(run)
      if (chains.get(taskId) === settled) chains.delete(taskId)
      if (pendingWrites.get(taskId) === settled) pendingWrites.delete(taskId)
    })
    return run
  }

  function serialMany(taskIds, writeTaskId, job) {
    const ordered = [...taskIds].sort()
    const acquire = index => index >= ordered.length
      ? job()
      : serial(ordered[index], () => acquire(index + 1), ordered[index] === writeTaskId)
    return acquire(0)
  }

  function markUnavailable() {
    if (state !== 'closed') state = 'unavailable'
    cancelRetentionRetry()
  }

  function classifyStorageFailure(error) {
    let code
    try {
      code = error !== null && (typeof error === 'object' || typeof error === 'function')
        ? error.code
        : undefined
    } catch {
      return 'transient'
    }
    if (code === 'unknown-state') return 'unknown-state'
    if (code === 'closed') return 'closed'
    return 'transient'
  }

  function markPersistenceFailure(error) {
    const kind = classifyStorageFailure(error)
    if (state !== 'closed' && !closing) {
      if (kind === 'unknown-state') state = 'persistence-failed'
      else if (kind === 'closed') state = 'closed'
    }
    if (state !== 'active') cancelRetentionRetry()
    return kind === 'closed' ? 'closed' : 'persistence'
  }

  function stateReason() {
    if (closing || state === 'closed') return 'closed'
    if (state === 'unavailable') return 'storage-unavailable'
    if (state === 'persistence-failed') return 'persistence'
    return 'storage-unavailable'
  }

  async function ensureReady() {
    if (memoryMode) return
    if (openPromise !== undefined) return openPromise
    openPromise = (async () => {
      let opened
      try {
        if (await requiresOfflineMigration(ctx, facility)) {
          markUnavailable()
          emit(ledger, { type: 'ledger.open.failed', at: now(), reason: RUNTIME_REASONS.LEDGER_MIGRATION_REQUIRED })
          return
        }
        opened = await facility.open(DOMAIN_SPEC)
        const handle = opened?.table?.(TABLE)
        if (handle === undefined || typeof handle.get !== 'function' || typeof handle.put !== 'function') {
          throw new Error('task ledger domain lacks the tasks table')
        }
        domain = opened
        table = handle
        if (state === 'idle') state = 'active'
      } catch {
        if (opened !== undefined) {
          try {
            await opened.close?.()
          } catch {
          }
        }
        markUnavailable()
      }
      if (!closing && state === 'active') {
        try {
          await discoverRetained()
          await retainCompleted()
        } catch {
        }
      }
    })()
    return openPromise
  }

  function readRecord(taskId) {
    let raw
    try {
      raw = table.get(storageKeyOf(taskId))
    } catch (error) {
      markPersistenceFailure(error)
      throw new Error('task ledger read failed')
    }
    if (raw === undefined) return undefined
    let record
    try {
      record = parseStoredRecord(raw)
      if (record.taskId !== taskId) throw new Error('taskId does not match its key')
    } catch {
      markUnavailable()
      throw new Error('task ledger record is invalid')
    }
    return record
  }

  function emptyRecord(taskId) {
    return { schema: SCHEMA_VERSION, taskId, attemptSeq: 0, attempts: [] }
  }

  function taskInspection(record) {
    const latest = logicalTaskAttempt(record.attempts)
    const interrupted = rejectedInterruption(record.attempts)
    return {
      taskId: record.taskId,
      attemptSeq: record.attemptSeq,
      attempts: record.attempts.map(attempt => ({
        attemptId: attempt.attemptId,
        state: attempt.state,
        ...(attempt.childId === undefined ? {} : { childId: attempt.childId }),
        ...(attempt.parentId === undefined ? {} : { parentId: attempt.parentId }),
        ...(attempt.role === undefined ? {} : { role: attempt.role }),
        ...(attempt.notifications ? { notifications: attempt.notifications } : {}),
        ...(attempt !== interrupted && verifiedFailure(attempt) ? { verifiedFailure: true } : {}),
        ...(resumableFailure(attempt) ? { resumableFailure: true } : {}),
        ...(mode === 'persistent' && attempt === latest
          && ['planned', 'admitted', 'dispatched', 'running'].includes(attempt.state)
          && !isLocallyCreated(record.taskId, attempt.attemptId)
          ? { localOwnershipUnverified: true } : {}),
        ...(mode === 'persistent' && attempt === latest && attempt.failureClass !== undefined
          ? { failureClass: attempt.failureClass } : {}),
        ...(attempt.state === 'failed' && attempt.noSend === true
          ? { noSend: true } : {}),
        ...(attempt.state === 'cancelled' && attempt.reason === RUNTIME_REASONS.VERIFIED_CANCELLATION
          ? { verifiedCancellation: true } : {}),
        ...(pluginReloadCancellation(attempt) ? { recoverableCancellation: true } : {}),
      })),
    }
  }

  async function inspectTask(taskId, evidence) {
    if (!isId(taskId)) return { ok: false, reason: 'invalid' }
    if (closing || state === 'closed') return { ok: false, reason: 'closed' }
    await ensureReady()
    if (closing || state === 'closed') return { ok: false, reason: 'closed' }
    if (state !== 'active') return { ok: false, reason: stateReason() }
    holdRetentionGuard(taskId)
    try {
      return await serial(taskId, async () => {
        if (state !== 'active') return { ok: false, reason: stateReason() }
        let record
        try {
          record = readRecord(taskId)
        } catch {
          return { ok: false, reason: 'storage-unavailable' }
        }
        if (record === undefined) return { ok: true, found: false }
        const result = { ok: true, found: true, task: taskInspection(record) }
        if (evidence) {
          const last = record.attempts.at(-1)
          result.evidenceMatches = !!last && !last.noSend && last.reason === evidence.reason && last.failureClass === evidence.failureClass
        }
        return result
      }, false)
    } finally {
      releaseRetentionGuard(taskId)
    }
  }

  // Receipts can arrive after a newer attempt starts. Update only the original
  // message, never the current task state or the evidence for another delivery.
  async function recordNotification(input) {
    const fact = notificationFact(input)
    if (!fact || !isId(input.taskId) || !isAttemptId(input.attemptId) || closing) return false
    const { taskId, attemptId, parentId, childId } = input
    await ensureReady()
    if (closing || state !== 'active') return false
    return serial(taskId, async () => {
      if (state !== 'active') return false
      let record
      try { record = readRecord(taskId) } catch { return false }
      const attempt = record?.attempts.find(item => item.attemptId === attemptId)
      if (!attempt?.parentId || !attempt.childId || attempt.noSend) return false
      if ((parentId !== undefined && parentId !== attempt.parentId) || (childId !== undefined && childId !== attempt.childId)) return false
      const notifications = attempt.notifications ??= []
      const previous = notifications.find(item => item.kind === fact.kind)
      if (previous) {
        if (previous.messageId !== fact.messageId) return false
        if (previous.state === fact.state) return true
        if (!NOTIFICATION_TRANSITIONS[previous.state].includes(fact.state)) return false
        previous.state = fact.state
      } else notifications.push(fact)
      try {
        await table.put(storageKeyOf(taskId), record)
        return true
      } catch (error) {
        markPersistenceFailure(error)
        return false
      }
    }, false) // Serialize with task writes, but a receipt cannot change prerequisite readiness.
  }

  async function listNotifications(parentId) {
    if (!isId(parentId) || closing) return
    await ensureReady()
    if (closing || state !== 'active' || typeof table.entries !== 'function') return
    const result = []
    try {
      for (const [key, record] of table.entries()) {
        if (storageKeyOf(record.taskId) !== key) continue
        for (const attempt of record.attempts) {
          if (attempt.parentId !== parentId || !attempt.notifications) continue
          for (const { messageId, kind, state } of attempt.notifications) {
            result.push({ taskId: record.taskId, attemptId: attempt.attemptId, childId: attempt.childId, messageId, kind, state })
          }
        }
      }
      return result
    } catch (error) {
      markPersistenceFailure(error)
    }
  }

  function coldCandidate(attempts) {
    const last = attempts?.at(-1)
    const effective = logicalTaskAttempt(attempts)
    const providerFailure = effective?.recoveryKey && isTransientProviderFailure(effective.failureClass) && resumableFailure(effective)
    if (pluginReloadCancellation(effective) || (providerFailure && effective.stage === 'continue')) {
      // A rejected increment with a proven no-send did not supersede the interrupted run.
      for (let i = attempts.length - 1; attempts[i] !== effective; --i) {
        const rejected = attempts[i]
        if (rejected.stage !== 'continue' || rejected.childId !== undefined || rejected.councilRunId
          || rejected.parentId !== effective.parentId || rejected.role !== effective.role) return
      }
      return effective
    }
    if (!TERMINAL.has(last?.state)) return last
    const first = effective
    if (providerFailure && first.stage === 'spawn') {
      // Same-request preflights may fail before delivery; only unsent continuations may follow it.
      const delivery = attempts.indexOf(first)
      for (const [i, a] of attempts.entries()) {
        if (i === delivery) continue
        if (hasStartup(a) || a.councilRunId || a.parentId !== first.parentId || a.role !== first.role) return
        if (i < delivery) {
          if (a.stage !== 'spawn' || a.state !== 'failed' || a.requestId !== first.requestId) return
        } else if (a.stage !== 'continue' || !isNoSendRejectedAttempt(a)) return
      }
      return first
    }
    return rejectedInterruption(attempts)
  }

  function indexInterrupted(ids, record) {
    const candidate = coldCandidate(record.attempts)
    if (!candidate?.childId) return
    for (const id of [record.taskId, candidate.childId]) {
      ids.set(id, ids.has(id) && ids.get(id) !== record.taskId ? null : record.taskId)
    }
  }

  function coldAttempt(record, parentId, pendingStop, inspect = false) {
    const last = coldCandidate(record?.attempts)
    if (!last || last.parentId !== parentId || !last.role || !last.requestId || last.revision === undefined
      || !last.childId || last.noSend || last.councilRunId !== undefined || !['spawn', 'continue'].includes(last.stage)
      || isLocallyCreated(record.taskId, last.attemptId) || interruptedIds?.get(record.taskId) !== record.taskId
      || interruptedIds.get(last.childId) !== record.taskId) return
    if (pendingStop !== undefined) {
      return last.attemptId === pendingStop && last.state === 'unreconciled' && last.reason === RUNTIME_REASONS.PLUGIN_RELOAD
        ? last : undefined
    }
    // A verified late stop can explain a refusal, never authorize beginDecision.
    if (inspect && last.reloadRefusal) return last
    if (last.state === 'failed' || pluginReloadCancellation(last)) return last
    if (last.state === 'unreconciled' ? last.reason === RUNTIME_REASONS.STOP_UNCONFIRMED
      : last.state === 'running' || last.state === 'dispatched') return last
  }

  async function findInterrupted(parentId, id, pendingStop) {
    if (memoryMode || closing || state === 'closed' || !isId(parentId) || !isId(id)) return
    await ensureReady()
    const taskId = interruptedIds?.get(id)
    if (!taskId || closing || state !== 'active') return
    return serial(taskId, () => {
      if (closing || state !== 'active') return
      try {
        const last = coldAttempt(readRecord(taskId), parentId, pendingStop, true)
        if (last && (id === taskId || id === last.childId)) {
          // A concurrent receipt update does not change the recovery identity.
          const { notifications, ...attempt } = last
          return { taskId, ...attempt }
        }
      } catch {}
    }, false)
  }

  function dependenciesReady(dependsOn, parentId, verify) {
    if (closing || state !== 'active' || mode !== 'persistent') return false
    try {
      const completed = []
      for (const { taskId, attemptId } of dependsOn) {
        if (deletingTaskId === taskId) return false
        const attempt = logicalTaskAttempt(readRecord(taskId)?.attempts)
        if (attempt?.attemptId !== attemptId || attempt.state !== 'succeeded' || attempt.parentId !== parentId
          || attempt.childId === undefined || attempt.role === undefined) return false
        completed.push({ taskId, attemptId, childId: attempt.childId, role: attempt.role })
      }
      return completed.every(attempt => verify(attempt) === true)
    } catch {
      return false
    }
  }

  function checkDependencies(dependsOn, parentId, verify) {
    if (closing || state !== 'active' || mode !== 'persistent' || !isId(parentId) || typeof verify !== 'function') return false
    const dependencies = parseTaskDependencies(dependsOn)
    // The initial check must not wait for an uncommitted prerequisite to become ready.
    if (!dependencies || dependencies.some(dep => pendingWrites.has(dep.taskId))) return false
    return dependenciesReady(dependencies, parentId, verify)
  }

  // A live steer must check its already-admitted task without yielding between lock lookup and send.
  function hasRequest(taskId, requestId) {
    if (closing || state !== 'active' || !isId(taskId) || !isId(requestId)) return undefined
    try {
      return readRecord(taskId)?.attempts.some(attempt => attempt.requestId === requestId)
    } catch {
      return undefined
    }
  }

  // Like a steer, an interrupt must recheck the current local attempt without yielding.
  function isRunningAttempt({ taskId, attemptId, childId, parentId, role }) {
    if (closing || state !== 'active' || activeLocalAttempts.get(taskId) !== attemptId) return false
    try {
      const last = readRecord(taskId)?.attempts.at(-1)
      return last?.state === 'running' && last.attemptId === attemptId && last.childId === childId
        && last.parentId === parentId && last.role === role && last.councilRunId === undefined
    } catch {
      return false
    }
  }

  function holdRetentionGuard(taskId) {
    retentionGuards.set(taskId, (retentionGuards.get(taskId) ?? 0) + 1)
  }

  function releaseRetentionGuard(taskId) {
    const count = retentionGuards.get(taskId) ?? 0
    if (count <= 1) retentionGuards.delete(taskId)
    else retentionGuards.set(taskId, count - 1)
  }

  function markLocallyCreated(taskId, attemptId) {
    activeLocalAttempts.set(taskId, attemptId)
    recentlyFailedAttempts.delete(taskId)
    retentionQueue.delete(taskId)
  }

  function isLocallyCreated(taskId, attemptId) {
    return activeLocalAttempts.get(taskId) === attemptId
      || recentlyFailedAttempts.get(taskId) === attemptId
  }

  function settleLocalAttempt(taskId, attemptId, state) {
    if (activeLocalAttempts.get(taskId) !== attemptId) return
    activeLocalAttempts.delete(taskId)
    if (state !== 'failed') {
      if (recentlyFailedAttempts.get(taskId) === attemptId) recentlyFailedAttempts.delete(taskId)
      return
    }
    recentlyFailedAttempts.delete(taskId)
    recentlyFailedAttempts.set(taskId, attemptId)
    while (recentlyFailedAttempts.size > MAX_LOCAL_FAILED_TASKS) {
      const evicted = recentlyFailedAttempts.keys().next().value
      recentlyFailedAttempts.delete(evicted)
      if (maxRetainedTasks !== 0 && typeof evicted === 'string') retentionQueue.set(evicted, true)
    }
  }

  function cleanupEligible(record, taskId) {
    if (record === undefined || record.taskId !== taskId || activeLocalAttempts.has(taskId)) return false
    const judgement = record.judgement
    if (judgement !== undefined && judgement.status === 'pending') return false
    const attempts = record.attempts
    if (attempts.length === 0) {
      return judgement !== undefined && (judgement.status === 'done' || judgement.status === 'failed')
    }
    const last = attempts[attempts.length - 1]
    if (!TERMINAL.has(last.state) || rejectedInterruption(attempts)) return false
    if (last.state === 'failed' && isLocallyCreated(taskId, last.attemptId)) return false
    return true
  }

  function refreshCleanupCandidate(taskId, record) {
    if (maxRetainedTasks === 0) return
    if (cleanupEligible(record, taskId)) {
      if (!retentionQueue.has(taskId)) retentionQueue.set(taskId, true)
    } else {
      retentionQueue.delete(taskId)
    }
  }

  async function discoverRetained() {
    if (closing || state !== 'active' || typeof table?.entries !== 'function') return
    const ids = new Map()
    let pending = 0
    let complete = true
    try {
      for (const [key, raw] of table.entries()) {
        let record
        try {
          record = parseStoredRecord(raw)
          if (storageKeyOf(record.taskId) !== key) {
            complete = false
            continue
          }
        } catch {
          complete = false
          continue
        }
        if (record.judgement?.status === 'pending') pending += 1
        indexInterrupted(ids, record)
        refreshCleanupCandidate(record.taskId, record)
      }
    } catch (error) {
      markPersistenceFailure(error)
      return
    }
    if (complete) {
      interruptedIds = ids
      recoveredPendingJudgements = pending
      pendingJudgements = pending
    }
  }

  function hasRetentionOverflow() {
    return maxRetainedTasks !== 0 && retentionQueue.size > maxRetainedTasks
  }

  function getRetentionStats() {
    return Object.freeze({
      queuedCompletions: retentionQueue.size,
      excessCompletions: Math.max(0, retentionQueue.size - maxRetainedTasks),
      pendingJudgements,
      recoveredPendingJudgements,
      deleteAttempts,
      deleteFailures,
      retryScheduled: retentionTimer !== undefined,
      stalledReason,
    })
  }

  function cancelRetentionRetry() {
    if (retentionTimer === undefined) return
    clearTimeout(retentionTimer)
    retentionTimer = undefined
  }

  function reportRetentionStall(reason) {
    if (!hasRetentionOverflow() || stalledReason !== null) return
    stalledReason = reason
    emit(ledger, { type: 'ledger.retention.stalled', at: now(), reason })
  }

  function scheduleRetentionRetry() {
    if (closing || state !== 'active' || !hasRetentionOverflow() || retentionTimer !== undefined) return
    const fastDelay = RETENTION_RETRY_DELAYS_MS[retentionRetryIndex]
    if (fastDelay === undefined) reportRetentionStall('retry-exhausted')
    else retentionRetryIndex += 1
    const timer = setTimeout(() => {
      if (retentionTimer !== timer) return
      retentionTimer = undefined
      if (fastDelay === undefined) stalledReason = null
      void retainCompleted()
    }, fastDelay ?? RETENTION_RECOVERY_MS)
    retentionTimer = timer
    timer.unref?.()
  }

  async function runRetention() {
    while (!closing && state === 'active' && hasRetentionOverflow()) {
      if (typeof table?.delete !== 'function') return 'delete-unavailable'
      const taskId = retentionQueue.keys().next().value
      const outcome = await serial(taskId, async () => {
        if (closing || state !== 'active' || !hasRetentionOverflow()) return 'stop'
        if (retentionQueue.keys().next().value !== taskId) return 'continue'
        if (retentionGuards.has(taskId)) return 'protected'
        let record
        try {
          record = readRecord(taskId)
        } catch {
          return state === 'active' ? 'transient' : 'storage-unavailable'
        }
        if (!cleanupEligible(record, taskId)) {
          retentionQueue.delete(taskId)
          return 'continue'
        }
        if (retentionGuards.has(taskId)) return 'protected'
        deletingTaskId = taskId
        deleteAttempts += 1
        try {
          await table.delete(storageKeyOf(taskId))
          retentionQueue.delete(taskId)
          retentionRetryIndex = 0
          return 'continue'
        } catch (error) {
          deleteFailures += 1
          markPersistenceFailure(error)
          if (state === 'persistence-failed') return 'unknown-state'
          if (state === 'closed') return 'closed'
          return 'transient'
        } finally {
          deletingTaskId = undefined
        }
      })
      if (outcome !== 'continue') return outcome
    }
  }

  function retainCompleted() {
    if (!hasRetentionOverflow()) {
      cancelRetentionRetry()
      retentionRetryIndex = 0
      stalledReason = null
      return
    }
    if (closing || state !== 'active' || retentionTimer !== undefined || stalledReason !== null) return
    if (retentionRun !== undefined) {
      retentionRequested = true
      return
    }
    retentionRun = Promise.resolve().then(runRetention).then(outcome => {
      if (closing) return
      if (outcome === 'transient') scheduleRetentionRetry()
      else if (outcome !== undefined && outcome !== 'stop' && outcome !== 'protected') {
        reportRetentionStall(outcome)
      }
    }).catch(() => {
      if (!closing) reportRetentionStall('cleanup-failed')
    }).finally(() => {
      retentionRun = undefined
      if (retentionRequested) {
        retentionRequested = false
        if (!closing) void retainCompleted()
      }
    })
    return retentionRun
  }

  function hasStartup(attempt) {
    if (attempt.state === 'dispatched' || attempt.state === 'running' || attempt.state === 'succeeded') return true
    if (attempt.state === 'planned' || attempt.state === 'admitted') return false
    return attempt.childId !== undefined
  }

  function publicOutcome(outcome) {
    return outcome.ok ? { ok: true, effort: outcome.effort } : { ok: false, reason: outcome.reason }
  }

  function normalizeJudgeInput(input) {
    if (!isObject(input)) return undefined
    if (!isId(input.taskId)) return undefined
    const normalized = { taskId: input.taskId }
    if (input.revision !== undefined) {
      if (!isRevision(input.revision)) return undefined
      normalized.revision = input.revision
    }
    if (input.sessionId !== undefined && input.sessionId !== null) {
      if (!isId(input.sessionId)) return undefined
      normalized.sessionId = input.sessionId
    }
    return normalized
  }

  function normalizeJudgeOutcome(raw) {
    if (!isObject(raw)) return undefined
    if (raw.ok === true && isEffort(raw.effort)) return { ok: true, effort: raw.effort }
    if (raw.ok === false && isShortReason(raw.reason)) return { ok: false, reason: raw.reason }
    return undefined
  }

  function cachedJudgement(record) {
    const judgement = record?.judgement
    if (judgement === undefined) return undefined
    if (judgement.status === 'done') {
      const outcome = publicOutcome(judgement.outcome)
      return { result: outcome, eventReason: outcome.ok ? 'cached' : outcome.reason }
    }
    if (judgement.status === 'pending') {
      return {
        result: { ok: false, reason: RUNTIME_REASONS.JUDGE_PENDING },
        eventReason: RUNTIME_REASONS.JUDGE_PENDING,
      }
    }
    const reason = judgement.failure
    return { result: { ok: false, reason }, eventReason: reason }
  }

  function emitJudgeSkipped(request, reason) {
    const event = { type: 'auto.judge.skipped', taskId: request.taskId, at: now(), reason }
    if (request.revision !== undefined) event.revision = request.revision
    emit(ledger, event)
  }

  async function runJudge(request, fn) {
    const claim = await serial(request.taskId, async () => {
      if (state !== 'active') return { kind: 'refuse', result: { ok: false, reason: stateReason() } }
      let record
      try {
        record = readRecord(request.taskId)
      } catch {
        return { kind: 'refuse', result: { ok: false, reason: 'storage-unavailable' } }
      }
      const prior = cachedJudgement(record)
      if (prior !== undefined) return { kind: 'prior', ...prior }
      const judgement = { status: 'pending' }
      if (request.revision !== undefined) judgement.revision = request.revision
      if (request.sessionId !== undefined) judgement.sessionId = request.sessionId
      const next = { ...(record ?? emptyRecord(request.taskId)), judgement }
      try {
        await table.put(storageKeyOf(request.taskId), next)
      } catch (error) {
        const reason = markPersistenceFailure(error)
        return { kind: 'refuse', result: { ok: false, reason } }
      }
      if (pendingJudgements !== null) pendingJudgements += 1
      refreshCleanupCandidate(request.taskId, next)
      const attempts = record?.attempts
      const target = Array.isArray(attempts) && attempts.length > 0 ? attempts[attempts.length - 1] : undefined
      return {
        kind: 'claimed',
        attemptId: target?.attemptId,
        parentId: target?.parentId,
      }
    })

    if (claim.kind === 'refuse') {
      emitJudgeSkipped(request, claim.result.reason)
      return claim.result
    }
    if (claim.kind === 'prior') {
      emitJudgeSkipped(request, claim.eventReason)
      return claim.result
    }

    const usedEvent = { type: 'auto.judge.used', taskId: request.taskId, at: now() }
    if (request.revision !== undefined) usedEvent.revision = request.revision
    emit(ledger, usedEvent)
    if (claim.attemptId !== undefined) {
      emitProgress(ledger, {
        type: 'attempt.judge',
        taskId: request.taskId,
        attemptId: claim.attemptId,
        ...(claim.parentId === undefined ? {} : { parentId: claim.parentId }),
      })
    }

    try {
      let raw
      try {
        raw = await fn()
      } catch (error) {
        await serial(request.taskId, async () => {
          if (state !== 'active') return
          let record
          try {
            record = readRecord(request.taskId)
          } catch {
            return
          }
          if (record?.judgement?.status !== 'pending') return
          const judgement = { status: 'failed' }
          if (request.revision !== undefined) judgement.revision = request.revision
          if (request.sessionId !== undefined) judgement.sessionId = request.sessionId
          judgement.failure = 'judge-failed'
          const next = { ...record, judgement }
          try {
            await table.put(storageKeyOf(request.taskId), next)
          } catch (error) {
            markPersistenceFailure(error)
            return
          }
          if (pendingJudgements !== null) pendingJudgements -= 1
          refreshCleanupCandidate(request.taskId, next)
        })
        throw error
      }

      const outcome = normalizeJudgeOutcome(raw)
      const persisted = await serial(request.taskId, async () => {
        if (state !== 'active') return { ok: false, reason: stateReason() }
        let record
        try {
          record = readRecord(request.taskId)
        } catch {
          return { ok: false, reason: 'storage-unavailable' }
        }
        const judgement = { status: outcome === undefined ? 'failed' : 'done' }
        if (request.revision !== undefined) judgement.revision = request.revision
        if (request.sessionId !== undefined) judgement.sessionId = request.sessionId
        if (outcome === undefined) judgement.failure = 'judge-invalid'
        else judgement.outcome = outcome
        const next = { ...(record ?? emptyRecord(request.taskId)), judgement }
        try {
          await table.put(storageKeyOf(request.taskId), next)
        } catch (error) {
          const reason = markPersistenceFailure(error)
          return { ok: false, reason }
        }
        if (pendingJudgements !== null && record?.judgement?.status === 'pending') pendingJudgements -= 1
        refreshCleanupCandidate(request.taskId, next)
        return outcome === undefined ? { ok: false, reason: 'judge-invalid' } : publicOutcome(outcome)
      })
      return persisted
    } finally {
      if (claim.attemptId !== undefined) {
        emitProgress(ledger, {
          type: 'attempt.judge-end',
          taskId: request.taskId,
          attemptId: claim.attemptId,
          ...(claim.parentId === undefined ? {} : { parentId: claim.parentId }),
        })
      }
    }
  }

  async function judgeOnce(input, fn) {
    const request = normalizeJudgeInput(input)
    if (request === undefined || typeof fn !== 'function') return { ok: false, reason: 'invalid' }
    if (closing || state === 'closed') return { ok: false, reason: 'closed' }
    if (deletingTaskId === request.taskId) {
      emitJudgeSkipped(request, 'persistence')
      return { ok: false, reason: 'persistence' }
    }
    holdRetentionGuard(request.taskId)
    try {
      await ensureReady()
      if (closing || state === 'closed') return { ok: false, reason: 'closed' }
      if (state !== 'active') return { ok: false, reason: stateReason() }

      const existing = inflight.get(request.taskId)
      if (existing !== undefined) return await existing

      try {
        const record = readRecord(request.taskId)
        const prior = cachedJudgement(record)
        if (prior !== undefined) {
          emitJudgeSkipped(request, prior.eventReason)
          return prior.result
        }
      } catch {
        return { ok: false, reason: 'storage-unavailable' }
      }

      const promise = runJudge(request, fn)
      inflight.set(request.taskId, promise)
      try {
        return await promise
      } finally {
        if (inflight.get(request.taskId) === promise) inflight.delete(request.taskId)
      }
    } finally {
      releaseRetentionGuard(request.taskId)
      await retainCompleted()
    }
  }

  function beginDecision(record, request) {
    const last = record?.attempts.at(-1)
    const effective = logicalTaskAttempt(record?.attempts)
    if (request.resumeInterrupted && (resumableFailure(effective) || !coldAttempt(record, request.parentId))) {
      return { ok: false, reason: request.expectedAttemptId === undefined ? 'continuation-denied' : 'attempt-changed' }
    }
    if (request.expectedAttemptId !== undefined
      && ((!request.resumeInterrupted && !TERMINAL.has(last?.state)) || effective?.attemptId !== request.expectedAttemptId
        || effective.childId !== request.continuationChildId || effective.parentId !== request.parentId
        || effective.role !== request.role)) return { ok: false, reason: 'attempt-changed' }
    if (record === undefined || record.attempts.length === 0) {
      return request.resumeFromAttemptId === undefined ? { ok: true } : { ok: false, reason: 'continuation-denied' }
    }
    if (!request.resumeInterrupted && rejectedInterruption(record.attempts)) return { ok: false, reason: 'unreconciled' }
    if (!request.resumeInterrupted && !TERMINAL.has(last.state)) {
      if (last.state === 'unreconciled' || !isLocallyCreated(request.taskId, last.attemptId)) {
        return { ok: false, reason: 'unreconciled', state: last.state }
      }
      return { ok: false, reason: 'attempt-active', state: last.state }
    }
    const sameIdentity = request.requestId === undefined ? true : request.requestId === last.requestId
    if (sameIdentity) {
      if (request.retry) {
        if (last.state === 'failed' && isLocallyCreated(request.taskId, last.attemptId)) return { ok: true }
        return { ok: false, reason: 'retry-denied', state: last.state }
      }
      return { ok: false, reason: 'duplicate', state: last.state }
    }
    const seenBefore = record.attempts.some(attempt => attempt.requestId === request.requestId)
    if (seenBefore) {
      return { ok: false, reason: request.retry ? 'retry-denied' : 'duplicate', state: last.state }
    }
    if (effective === undefined) {
      return { ok: false, reason: request.retry ? 'retry-denied' : 'continuation-denied', state: last.state }
    }
    if (request.continuation) {
      if (request.resumeFromAttemptId !== undefined) {
        if (effective.attemptId === request.resumeFromAttemptId && effective.childId === request.resumeChildId
          && effective.parentId === request.parentId && effective.role === request.role
          && (request.resumeInterrupted || effective.state === 'succeeded' || resumableFailure(effective))) {
          return { ok: true }
        }
        return { ok: false, reason: 'continuation-denied', state: effective.state }
      }
      if (effective.state === 'succeeded'
        && (request.continuationChildId === undefined || request.continuationChildId === effective.childId)) return { ok: true }
      return { ok: false, reason: 'continuation-denied', state: effective.state }
    }
    if (request.retry) return { ok: false, reason: 'retry-denied', state: effective.state }
    return { ok: false, reason: 'continuation-denied', state: effective.state }
  }

  function observeEvent(type, attempt, request, childId, reason, state) {
    const event = { type, taskId: request.taskId, attemptId: attempt.attemptId, state, at: now() }
    if (childId !== undefined) event.childId = childId
    const revision = request.revision !== undefined ? request.revision : attempt.revision
    if (revision !== undefined) event.revision = revision
    const councilRunId = request.councilRunId !== undefined ? request.councilRunId : attempt.councilRunId
    if (councilRunId !== undefined) event.councilRunId = councilRunId
    if (reason !== undefined) event.reason = reason
    return event
  }

  function emitGated(request, reason, state) {
    const event = { type: 'dispatch.gated', taskId: request.taskId, at: now(), reason }
    if (request.revision !== undefined) event.revision = request.revision
    if (request.councilRunId !== undefined) event.councilRunId = request.councilRunId
    if (state !== undefined) event.state = state
    emit(ledger, event)
  }

  function emitProgressGate(request, reason, outcome = {}) {
    const fromPersisted = reason === 'unreconciled'
    const parentId = fromPersisted ? outcome.lastParentId : request.parentId
    const role = fromPersisted ? outcome.lastRole : request.role
    const event = {
      type: 'attempt.gate',
      taskId: request.taskId,
      ...(parentId === undefined ? {} : { parentId }),
      ...(role === undefined ? {} : { role }),
      reason,
    }
    if (fromPersisted && outcome.lastAttemptId !== undefined) event.attemptId = outcome.lastAttemptId
    if (Number.isInteger(outcome.attemptSeq) && outcome.attemptSeq > 0) event.attempt = outcome.attemptSeq
    if (Number.isInteger(outcome.nextAttempt) && outcome.nextAttempt > 0) event.nextAttempt = outcome.nextAttempt
    if (outcome.state !== undefined) event.state = outcome.state
    if (outcome.lastReason !== undefined) event.lastReason = outcome.lastReason
    emitProgress(ledger, event)
  }

  function emitWriteFailure(request, cause, extra = {}) {
    emitProgress(ledger, {
      type: 'attempt.write-failure',
      taskId: request.taskId,
      attemptId: request.attemptId,
      ...(extra.attempt === undefined ? {} : { attempt: extra.attempt }),
      ...(extra.parentId === undefined ? {} : { parentId: extra.parentId }),
      ...(extra.role === undefined ? {} : { role: extra.role }),
      state: request.state,
      ...(extra.childId === undefined ? {} : { childId: extra.childId }),
      cause,
    })
  }

  function transitionAttempt(attempt, request) {
    const current = attempt.state
    if (TERMINAL.has(current)) return { ok: false }
    if (request.childId !== undefined && attempt.childId !== undefined && request.childId !== attempt.childId) {
      return { ok: false }
    }
    const storedChild = attempt.childId
    const recovered = !isLocallyCreated(request.taskId, attempt.attemptId)

    if (request.state === 'unreconciled') {
      if (current === 'unreconciled') {
        if (recovered && attempt.reason === RUNTIME_REASONS.PLUGIN_RELOAD && storedChild && request.childId === storedChild
          && request.reloadRefusal && !attempt.reloadRefusal) {
          return { ok: true, changed: true, attempt: { ...attempt, reloadRefusal: request.reloadRefusal } }
        }
        if (request.childId !== undefined && storedChild === undefined) {
          return { ok: true, changed: true, attempt: { ...attempt, childId: request.childId } }
        }
        return { ok: true, changed: false }
      }
      const next = { ...attempt, state: 'unreconciled' }
      if (request.childId !== undefined) next.childId = request.childId
      if (request.reason !== undefined) next.reason = request.reason
      return { ok: true, changed: true, attempt: next }
    }

    if (recovered) {
      if (request.state !== 'succeeded' && request.state !== 'failed' && request.state !== 'cancelled') {
        return { ok: false }
      }
      if (!hasStartup(attempt) || storedChild === undefined) return { ok: false }
      const next = { ...attempt, state: request.state }
      delete next.reloadRefusal
      if (request.reason !== undefined) next.reason = request.reason
      if (request.failureClass !== undefined) next.failureClass = request.failureClass
      return {
        ok: true,
        changed: true,
        attempt: next,
        event: observeEvent('attempt.terminal', attempt, request, storedChild, request.reason, request.state),
      }
    }

    if (request.state === 'admitted') {
      if (current === 'admitted') {
        if (request.childId !== undefined && storedChild === undefined) {
          return { ok: true, changed: true, attempt: { ...attempt, childId: request.childId } }
        }
        return { ok: true, changed: false }
      }
      if (current !== 'planned') return { ok: false }
      const next = { ...attempt, state: 'admitted' }
      if (request.scopeDigest !== undefined) next.scopeDigest = request.scopeDigest
      if (request.childId !== undefined) next.childId = request.childId
      return { ok: true, changed: true, attempt: next }
    }
    if (request.state === 'dispatched') {
      if (current === 'dispatched') {
        return { ok: true, changed: false }
      }
      if (current !== 'planned' && current !== 'admitted') return { ok: false }
      const childId = request.childId !== undefined ? request.childId : storedChild
      if (childId === undefined) return { ok: false }
      const next = { ...attempt, state: 'dispatched', childId }
      copyRecovery(next, request)
      return {
        ok: true,
        changed: true,
        attempt: next,
        event: observeEvent('child.started', attempt, request, childId, undefined, 'dispatched'),
      }
    }
    if (request.state === 'running') {
      if (current === 'running') return { ok: true, changed: false }
      if (current !== 'dispatched' || storedChild === undefined) return { ok: false }
      return { ok: true, changed: true, attempt: { ...attempt, state: 'running' } }
    }
    if (request.state === 'succeeded') {
      if (!hasStartup(attempt) || storedChild === undefined) return { ok: false }
      const next = { ...attempt, state: 'succeeded' }
      if (request.reason !== undefined) next.reason = request.reason
      return {
        ok: true,
        changed: true,
        attempt: next,
        event: observeEvent('attempt.terminal', attempt, request, storedChild, request.reason, 'succeeded'),
      }
    }
    if (hasStartup(attempt) && storedChild !== undefined) {
      const next = { ...attempt, state: request.state }
      if (request.reason !== undefined) next.reason = request.reason
      if (request.failureClass !== undefined) next.failureClass = request.failureClass
      return {
        ok: true,
        changed: true,
        attempt: next,
        event: observeEvent('attempt.terminal', attempt, request, storedChild, request.reason, request.state),
      }
    }
    const reason = request.reason !== undefined
      ? request.reason
      : (request.state === 'failed' ? 'failed-before-dispatch' : 'cancelled-before-dispatch')
    const next = { ...attempt, state: request.state, reason }
    if (request.state === 'failed' && request.noSend === true) next.noSend = true
    return {
      ok: true,
      changed: true,
      attempt: next,
      event: observeEvent('dispatch.gated', attempt, request, undefined, reason, request.state),
    }
  }

  async function beginAttempt(input) {
    const request = normalizeAttemptInput(input)
    if (request === undefined) return { ok: false, reason: 'invalid' }
    if (closing || state === 'closed') {
      emitProgressGate(request, 'closed')
      return { ok: false, reason: 'closed' }
    }
    const guardIds = [...new Set([request.taskId, ...(request.identityTaskIds ?? []),
      ...(request.dependsOn ?? []).map(dep => dep.taskId)])].sort()
    if (deletingTaskId !== undefined && guardIds.includes(deletingTaskId)) {
      if (request.dependsOn?.some(dep => dep.taskId === deletingTaskId)) return { ok: false, reason: 'dependency-not-ready' }
      emitGated(request, 'persistence')
      emitProgressGate(request, 'persistence')
      return { ok: false, reason: 'persistence' }
    }
    for (const guardId of guardIds) holdRetentionGuard(guardId)
    let guarded = true
    const releaseGuard = () => {
      if (!guarded) return
      guarded = false
      for (const guardId of guardIds) releaseRetentionGuard(guardId)
    }
    try {
      await ensureReady()
      if (closing || state === 'closed') {
        emitProgressGate(request, 'closed')
        return { ok: false, reason: 'closed' }
      }
    if (state !== 'active') {
      if (request.dependsOn !== undefined) return { ok: false, reason: 'dependency-not-ready' }
      const refused = { ok: false, reason: stateReason() }
      emitGated(request, refused.reason)
        emitProgressGate(request, refused.reason)
        return refused
      }

      const run = async () => {
      if (request.dependsOn !== undefined && !dependenciesReady(request.dependsOn, request.parentId, request.verifyDependencies)) {
        return { result: { ok: false, reason: 'dependency-not-ready' } }
      }
      if (state !== 'active') return { result: { ok: false, reason: stateReason() } }
      let record
      try {
        record = readRecord(request.taskId)
      } catch {
        return { result: { ok: false, reason: 'storage-unavailable' } }
      }
      const decision = beginDecision(record, request)
      if (!decision.ok) {
        const attempts = record?.attempts
        const last = Array.isArray(attempts) && attempts.length > 0 ? attempts[attempts.length - 1] : undefined
        return {
          result: { ok: false, reason: decision.reason },
          state: decision.state,
          attemptSeq: record?.attemptSeq,
          lastReason: last?.reason,
          lastAttemptId: last?.attemptId,
          lastParentId: last?.parentId,
          lastRole: last?.role,
        }
      }
      if ((record === undefined || record.attempts.length === 0)
        && request.requestId !== undefined
        && request.identityTaskIds !== undefined) {
        for (const peerTaskId of request.identityTaskIds) {
          let peer
          try {
            peer = readRecord(peerTaskId)
          } catch {
            return { result: { ok: false, reason: 'storage-unavailable' } }
          }
          if (peer === undefined) continue
          const conflicting = peer.attempts.find(attempt => attempt.requestId === request.requestId)
          if (conflicting === undefined) continue
          return {
            result: {
              ok: false,
              reason: 'identity-conflict',
              conflict: {
                taskId: peerTaskId,
                ...(conflicting.role === undefined ? {} : { role: conflicting.role }),
                attemptId: conflicting.attemptId,
              },
            },
            state: conflicting.state,
          }
        }
      }
      if ((record?.attemptSeq ?? 0) >= MAX_ATTEMPTS_PER_TASK) {
        const attempts = record?.attempts
        const last = Array.isArray(attempts) && attempts.length > 0 ? attempts[attempts.length - 1] : undefined
        return {
          result: { ok: false, reason: 'attempt-limit' },
          state: last?.state,
          attemptSeq: record?.attemptSeq,
          nextAttempt: (record?.attemptSeq ?? 0) + 1,
          lastReason: last?.reason,
          lastAttemptId: last?.attemptId,
          lastParentId: last?.parentId,
          lastRole: last?.role,
        }
      }
      if (request.expectedAttemptId !== undefined && (closing || (request.verifyCurrent && request.verifyCurrent() !== true))) {
        return { result: { ok: false, reason: 'attempt-changed' } }
      }
      const attemptSeq = (record?.attemptSeq ?? 0) + 1
      const attemptId = `a${attemptSeq}`
      const attempt = { attemptId, scopeDigest: request.scopeDigest, state: 'planned' }
      for (const field of ['requestId', 'parentId', 'role', 'revision', 'councilRunId', 'stage']) {
        if (request[field] !== undefined) attempt[field] = request[field]
      }
      const next = {
        schema: SCHEMA_VERSION,
        taskId: request.taskId,
        attemptSeq,
        attempts: [...(record?.attempts ?? []), attempt],
      }
      if (request.resumeInterrupted && !TERMINAL.has(record.attempts.at(-1).state)) {
        next.attempts[record.attemptSeq - 1] = { ...record.attempts.at(-1), state: 'failed', reason: VERIFIED_INTERRUPTED_FAILURE }
      }
      if (record?.judgement !== undefined) next.judgement = record.judgement
      try {
        await table.put(storageKeyOf(request.taskId), next)
      } catch (error) {
        const reason = markPersistenceFailure(error)
        const attempts = record?.attempts
        const last = Array.isArray(attempts) && attempts.length > 0 ? attempts[attempts.length - 1] : undefined
        return {
          result: { ok: false, reason },
          attemptSeq: record?.attemptSeq,
          nextAttempt: (record?.attemptSeq ?? 0) + 1,
          state: last?.state,
          lastReason: last?.reason,
        }
      }
      markLocallyCreated(request.taskId, attemptId)
      return { result: { ok: true, attemptId }, attemptSeq }
      }
      const outcome = await (guardIds.length === 1
        ? serial(request.taskId, run)
        : serialMany(guardIds, request.taskId, run))
    releaseGuard()

    const result = outcome.result
    if (result.ok) {
      const event = {
        type: 'task.recorded',
        taskId: request.taskId,
        attemptId: result.attemptId,
        state: 'planned',
        at: now(),
      }
      if (request.revision !== undefined) event.revision = request.revision
      if (request.councilRunId !== undefined) event.councilRunId = request.councilRunId
      emit(ledger, event)
      emitProgress(ledger, {
        type: 'attempt.begin',
        taskId: request.taskId,
        attemptId: result.attemptId,
        attempt: outcome.attemptSeq,
        ...(request.parentId === undefined ? {} : { parentId: request.parentId }),
        ...(request.role === undefined ? {} : { role: request.role }),
        retry: request.retry === true,
        continuation: request.continuation === true,
      })
    } else {
      emitGated(request, result.reason, outcome.state)
      emitProgressGate(request, result.reason, outcome)
    }
    if (result.reason !== 'dependency-not-ready') await retainCompleted()
    if (request.includeState && !result.ok && OBSERVABLE.has(outcome.state)) {
      return { ...result, state: outcome.state }
    }
    if (request.includeState && !result.ok && outcome.state === 'planned') {
      return { ...result, state: 'planned' }
    }
    return result
    } finally {
      releaseGuard()
    }
  }

  async function observe(input) {
    const request = normalizeObserveInput(input)
    if (request === undefined) return false
    if (closing || state === 'closed') {
      emitWriteFailure(request, 'closed')
      return false
    }
    await ensureReady()
    if (closing || state === 'closed' || state !== 'active') {
      emitWriteFailure(request, stateReason())
      return false
    }

    const result = await serial(request.taskId, async () => {
      if (state !== 'active') return { ok: false, cause: stateReason() }
      let record
      try {
        record = readRecord(request.taskId)
      } catch {
        return { ok: false, cause: 'storage-unavailable' }
      }
      if (record === undefined || record.attempts.length === 0) return { ok: false }
      const index = record.attempts.length - 1
      const last = record.attempts[index]
      if (last.attemptId !== request.attemptId) return { ok: false }
      const transition = transitionAttempt(last, request)
      if (!transition.ok) return { ok: false }
      if (!transition.changed) return { ok: true }
      const next = {
        ...record,
        attempts: [...record.attempts.slice(0, index), transition.attempt],
      }
      try {
        await table.put(storageKeyOf(request.taskId), next)
      } catch (error) {
        const cause = markPersistenceFailure(error)
        return {
          ok: false,
          cause,
          extra: {
            attempt: index + 1,
            ...(transition.attempt.parentId === undefined ? {} : { parentId: transition.attempt.parentId }),
            ...(transition.attempt.role === undefined ? {} : { role: transition.attempt.role }),
            ...(transition.attempt.childId === undefined ? {} : { childId: transition.attempt.childId }),
          },
        }
      }
      if (request.state === 'succeeded' || request.state === 'failed'
        || request.state === 'cancelled' || request.state === 'unreconciled') {
        settleLocalAttempt(request.taskId, request.attemptId, request.state)
        if ((request.state === 'unreconciled' || pluginReloadCancellation(transition.attempt)) && interruptedIds) {
          indexInterrupted(interruptedIds, next)
        }
      }
      refreshCleanupCandidate(request.taskId, next)
      return {
        ok: true,
        event: transition.event,
        progressEvent: {
          type: 'attempt.state',
          taskId: request.taskId,
          attemptId: request.attemptId,
          attempt: index + 1,
          ...(transition.attempt.parentId === undefined ? {} : { parentId: transition.attempt.parentId }),
          ...(transition.attempt.role === undefined ? {} : { role: transition.attempt.role }),
          state: request.state,
          ...(transition.attempt.childId === undefined ? {} : { childId: transition.attempt.childId }),
          ...(transition.attempt.reason === undefined ? {} : { reason: transition.attempt.reason }),
        },
      }
    })

    if (!result.ok) {
      if (result.cause !== undefined) emitWriteFailure(request, result.cause, result.extra)
      return false
    }
    if (result.event !== undefined) emit(ledger, result.event)
    if (result.progressEvent !== undefined) emitProgress(ledger, result.progressEvent)
    await retainCompleted()
    return true
  }

  async function close() {
    if (closePromise !== undefined) return closePromise
    closePromise = (async () => {
      closing = true
      cancelRetentionRetry()
      if (openPromise !== undefined) await openPromise
      if (retentionRun !== undefined) await retentionRun
      for (;;) {
        const work = [...inflight.values(), ...pendingSerials]
        if (work.length === 0) break
        await Promise.allSettled(work)
        await Promise.resolve()
      }
      if (domain !== undefined) {
        try {
          await domain.close()
        } catch {
        }
      }
      domain = undefined
      table = undefined
      state = 'closed'
      if (ledgers.get(scope) === ledger) ledgers.delete(scope)
    })()
    return closePromise
  }

  const ledger = {
    judgeOnce,
    beginAttempt,
    observe,
    inspectTask,
    recordNotification,
    listNotifications,
    findInterrupted,
    checkDependencies,
    hasRequest,
    isRunningAttempt,
    close,
    getRetentionStats,
    get mode() {
      return mode
    },
    get degraded() {
      return memoryMode
    },
    get failed() {
      return state === 'unavailable' || state === 'persistence-failed'
    },
  }
  if (recordEvent !== undefined) addListener(ledger, recordEvent)
  if (onProgress !== undefined) addProgressSink(ledger, onProgress)
  ledgers.set(scope, ledger)
  return ledger
}
