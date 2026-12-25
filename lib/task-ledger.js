// Persistent task ledger: one-shot Auto judgement budget and task/attempt
// scheduling fences, stored in the DSH storage-domain scoped KV form.
//
// Public surface (stable for callers):
//   createTaskLedger(ctx, { recordEvent, onProgress } = {}) -> singleton ledger
//     for the storage service on ctx (or for ctx itself in memory mode).
//   ledger.judgeOnce({ taskId, revision, sessionId }, fn)
//   ledger.beginAttempt({ taskId, requestId, parentId, role, revision,
//                         scopeKeys, councilRunId, stage, continuation, retry,
//                         identityTaskIds })
//   ledger.observe({ taskId, attemptId, state, childId, reason, revision,
//                    councilRunId })
//   ledger.close()
//   ledger.getRetentionStats() -> frozen aggregate snapshot; no I/O
//   stableTaskId(...parts) -> sha256 hex of JSON.stringify(parts)
//
// Persistence: domain `dsh_auto_slim_tasks`, layout `per-record`, table
// `tasks`, one record per taskId. Records hold the minimal task/attempt
// metadata and the judgement slot only. scopeKeys are stored as a sha256
// digest, never as paths; raw error text, prompts, logs, and secrets are never
// persisted, logged, or placed in events. A corrupt stored record makes domain
// open fail (the default storage-domain policy), and the ledger then refuses
// to judge or schedule rather than falling back to memory.
//
// Storage keys: short path-safe ids stay raw for compatibility, except for
// device names on Windows. Other ids use `t_<sha256(taskId)>`; the record
// always preserves the original taskId. Existing per-record trees remain
// authoritative. An untouched rc.4 JSON single-layout archive must be migrated
// offline before the ledger opens; rc.4's own bootstrap writes raw legacy keys.
//
// Retention: at most `maxRetainedTasks` completed task records (default 2048,
// 0 disables cleanup) are kept in cleanup-queue order. Only terminal records
// with no pending judgement are candidates; unreconciled/non-terminal tasks
// and same-process retryable failures are never deleted. Cleanup uses the
// table's optional `delete` after a serialized fresh read. Transient failures
// schedule one bounded backoff sequence, without waiting for more traffic.
// Deletion failures never reverse an already committed observe/begin/judge.
// A restart scans the remaining records anew; a stalled overflow can be
// retried then. Pending claims have no TTL and never authorize another judge.
// This is not infinite-history deduplication: a capacity-evicted completion
// no longer has a stored judge outcome or attempt history.
//
// Degradation: only when the host provides no `ctx.storageDomain.open` at all
// does the ledger run in an explicitly marked in-memory mode (`ledger.mode ===
// 'memory'`, `ledger.degraded === true`). It never silently falls back when a
// storage service exists but fails.
//
// recordEvent receives sanitized diagnostics: `{ type, taskId?, attemptId?,
// childId?, councilRunId?, revision?, at, reason? }`, with `at` an ISO-8601
// string. Exceptions and rejected promises from recordEvent are contained.
//
// onProgress is a private, failure-contained sink for the session progress
// projection. It receives only already-decided facts about persisted writes:
// `attempt.begin`, `attempt.state`, `attempt.judge`, `attempt.judge-end`,
// `attempt.gate` and `attempt.write-failure`, with the attempt's parentId/role
// where the ledger already stores them. It never widens `recordEvent`, never
// runs before a durable write, and cannot alter any ledger result.
//
// `close()` waits for this ledger's in-flight operations and queued writes,
// closes the opened domain, and frees the singleton slot. The ledger is single
// process and serializes every record mutation.

import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isShortReason, RUNTIME_REASONS } from './runtime-contract.js'

export { storageKeyOf as taskLedgerStorageKey, parseStoredRecord as parseTaskLedgerRecord }

/** Domain name used by this ledger. */
export const TASK_LEDGER_DOMAIN = 'dsh_auto_slim_tasks'

const TABLE = 'tasks'
const SCHEMA_VERSION = 1
const ID_MAX = 512
const EFFORT_MAX = 64
/** Hard per-task attempt cap: keeps one record and every rewrite bounded. */
export const MAX_ATTEMPTS_PER_TASK = 256
/** Bounded LRU of terminal failed attempts created in this instance; older failures lose automatic retry. */
export const MAX_LOCAL_FAILED_TASKS = 1024
/** Hard bound on optional same-request peer task ids read by one beginAttempt fence. */
export const MAX_IDENTITY_TASK_IDS = 8
/** Default number of completed task records kept before oldest cleanup-queue entries are deleted. */
export const MAX_RETAINED_TASKS = 2048
const RETENTION_RETRY_DELAYS_MS = [100, 200, 400]
const RETENTION_RECOVERY_MS = 60_000
/** Host per-record keys become path segments; keep a conservative file-name budget (including staging suffixes). */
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

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= ID_MAX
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

/**
 * Map a public taskId to the host-safe table key. Short safe ids stay raw for
 * legacy compatibility; everything else (separators, ':', unicode, long ids)
 * uses a deterministic prefixed sha256 digest. The record keeps the original.
 */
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

/** Stable logical task id: sha256 hex of JSON.stringify(parts). */
export function stableTaskId(...parts) {
  return sha256(JSON.stringify(parts))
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
  for (const field of ['requestId', 'parentId', 'role', 'councilRunId', 'stage']) {
    if (input[field] !== undefined && input[field] !== null) {
      if (!isId(input[field])) return undefined
      normalized[field] = input[field]
    }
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
  if (input.childId !== undefined && input.childId !== null) {
    if (!isId(input.childId)) return undefined
    normalized.childId = input.childId
  }
  if (input.reason !== undefined && input.reason !== null) {
    normalized.reason = sanitizeReason(input.reason)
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

function parseAttemptRecord(raw, index) {
  if (!isObject(raw)) schemaError('attempt must be an object')
  const expectedId = `a${index + 1}`
  if (raw.attemptId !== expectedId) schemaError('attemptId must increase monotonically')
  if (!isDigest(raw.scopeDigest)) schemaError('scopeDigest must be a sha256 hex digest')
  if (!STATES.has(raw.state)) schemaError('attempt state is not recognized')
  const attempt = { attemptId: raw.attemptId, scopeDigest: raw.scopeDigest, state: raw.state }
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
  // The explicit offline migrator validates keys before publishing a tree.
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

/** rc.4 supplies its actual selected backend root through the JSON service. */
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
  // Never re-import the old archive into an existing tree: records may have
  // changed or been intentionally retired since that archive was written.
  return tasks === undefined && await ledgerPathStatus(join(backend.root, `${TASK_LEDGER_DOMAIN}.json`)) !== undefined
}

/** Existing ledger for ctx's storage service, without creating one. */
export function getTaskLedger(ctx) {
  const scope = scopeOf(ctx)
  return scope === undefined ? undefined : ledgers.get(scope)
}

const ledgers = new WeakMap()
const listeners = new WeakMap()
const progressSinks = new WeakMap()

/**
 * Resolve the optional storage-domain service. A real Cordis context exposes
 * it through `ctx.get('storageDomain')`; reading `ctx.storageDomain` directly
 * throws unless the service was declared as a required inject. A plain test
 * context without `get` keeps the direct-property path.
 */
function readFacility(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get('storageDomain')
      return value === null ? undefined : value
    } catch {
      // Fall through to the direct property only when get itself is unusable.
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
      // Diagnostics must never change ledger outcomes.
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
      // A progress observer must never change a ledger outcome.
    }
  }
}

function now() {
  return new Date().toISOString()
}

/** Create (or return) the ledger singleton for ctx's storage service. */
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

  let state = memoryMode ? 'active' : 'idle' // idle | active | unavailable | persistence-failed | closed
  let closing = false
  let openPromise
  let closePromise
  let domain
  let table = memoryMode ? memoryTable() : undefined
  const inflight = new Map()
  /**
   * Runtime-only provenance for the current attempt created by this instance:
   * taskId -> attemptId. Nonterminal attempts live here only while active;
   * terminal provenance is dropped or moved to the bounded failed-retry LRU.
   */
  const activeLocalAttempts = new Map()
  /** Bounded taskId -> attemptId LRU for same-process failed attempts that may be retried. */
  const recentlyFailedAttempts = new Map()
  /** Per-task serial chains keep one task ordered without blocking unrelated tasks on a slow storage write. */
  const chains = new Map()
  /** Every queued serial job, so close() can drain work across all per-task chains. */
  const pendingSerials = new Set()
  /** Completed taskIds eligible for bounded deletion, in enqueue order. */
  const retentionQueue = new Map()
  /** Task claims and cached reads queued before a delete must win over cleanup. */
  const retentionGuards = new Map()
  let retentionRun
  let retentionRequested = false
  let retentionTimer
  let retentionRetryIndex = 0
  let deletingTaskId
  let stalledReason = null
  let deleteAttempts = 0
  let deleteFailures = 0
  // Null means there was no complete startup census. Count only confirmed writes.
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

  function serial(taskId, job) {
    const previous = chains.get(taskId) ?? Promise.resolve()
    const run = previous.then(job, job)
    const settled = run.then(() => undefined, () => undefined)
    chains.set(taskId, settled)
    pendingSerials.add(run)
    void settled.then(() => {
      pendingSerials.delete(run)
      if (chains.get(taskId) === settled) chains.delete(taskId)
    })
    return run
  }

  /**
   * Serialize one operation across several task records in a stable key order.
   * The identity fence must hold every candidate role-derived task id at once
   * so two roles sharing one trusted request cannot both begin; sorting avoids
   * lock-order cycles with ordinary single-task serialization.
   */
  function serialMany(taskIds, job) {
    const ordered = [...taskIds].sort()
    const acquire = index => index >= ordered.length
      ? job()
      : serial(ordered[index], () => acquire(index + 1))
    return acquire(0)
  }

  function markUnavailable() {
    if (state !== 'closed') state = 'unavailable'
    cancelRetentionRetry()
  }

  /**
   * Classify a storage failure by the host's stable error-code contract.
   * Only `unknown-state` means the domain can no longer vouch for durable
   * state (the host quarantines it); `closed` is terminal for this ledger
   * instance; every other error is an operation-local failure and leaves the
   * ledger usable. Unknown shapes or codes never qualify as `unknown-state`.
   */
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

  /**
   * Apply a failed persistence operation's effect to ledger state and return
   * the public refusal reason for that call. A transient failure only refuses
   * the operation that observed it and is never cached into ledger-wide state,
   * so later calls may succeed.
   */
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
            // The failed open is not reused either way.
          }
        }
        markUnavailable()
      }
      if (!closing && state === 'active') {
        try {
          await discoverRetained()
          await retainCompleted()
        } catch {
          // Discovery/retention failures are contained; open stays usable
          // unless the failure itself conservatively changed the ledger state.
        }
      }
    })()
    return openPromise
  }

  /** Read and validate one record; throws a storage error after marking the ledger unavailable. */
  function readRecord(taskId) {
    let raw
    try {
      raw = table.get(storageKeyOf(taskId))
    } catch {
      markUnavailable()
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

  /**
   * Keep runtime provenance bounded once an attempt reaches a terminal state.
   * Success/cancel/unreconciled provenance is dropped immediately; only a
   * failed attempt stays eligible for same-process automatic retry, in a
   * bounded LRU. An evicted failure is treated conservatively as not locally
   * created (retry refused), never as an active attempt.
   */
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
      // A failure evicted from the bounded retry LRU is no longer locally
      // retryable, so its completed record becomes a cleanup candidate.
      if (maxRetainedTasks !== 0 && typeof evicted === 'string') retentionQueue.set(evicted, true)
    }
  }

  /**
   * A record is a cleanup candidate only when it has a final judgement (or no
   * pending claim) and its latest attempt is terminal without local retry
   * provenance. With no attempts, only a final done/failed judgement qualifies.
   */
  function cleanupEligible(record, taskId) {
    if (record === undefined || record.taskId !== taskId || activeLocalAttempts.has(taskId)) return false
    const judgement = record.judgement
    if (judgement !== undefined && judgement.status === 'pending') return false
    const attempts = record.attempts
    if (attempts.length === 0) {
      return judgement !== undefined && (judgement.status === 'done' || judgement.status === 'failed')
    }
    const last = attempts[attempts.length - 1]
    if (!TERMINAL.has(last.state)) return false
    if (last.state === 'failed' && isLocallyCreated(taskId, last.attemptId)) return false
    return true
  }

  /**
   * Refresh this task's cleanup candidacy from a just-read/just-written record.
   * Existing queue positions are kept for stable FIFO order.
   */
  function refreshCleanupCandidate(taskId, record) {
    if (maxRetainedTasks === 0) return
    if (cleanupEligible(record, taskId)) {
      if (!retentionQueue.has(taskId)) retentionQueue.set(taskId, true)
    } else {
      retentionQueue.delete(taskId)
    }
  }

  /** Discover FIFO candidates and count pending claims without aging them out. */
  async function discoverRetained() {
    if (closing || state !== 'active' || typeof table?.entries !== 'function') return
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
        refreshCleanupCandidate(record.taskId, record)
      }
    } catch (error) {
      markPersistenceFailure(error)
      return
    }
    if (complete) {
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

  /** Re-read the FIFO head under its own serial chain immediately before deleting. */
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
          return 'storage-unavailable'
        }
        if (!cleanupEligible(record, taskId)) {
          retentionQueue.delete(taskId)
          return 'continue'
        }
        if (retentionGuards.has(taskId)) return 'protected'
        // An already-issued delete cannot be cancelled. Refuse overlapping
        // claims rather than queueing one to treat an evicted id as a new task.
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
      // An unexpected cleanup error must not change a primary ledger result.
      if (!closing) reportRetentionStall('cleanup-failed')
    }).finally(() => {
      retentionRun = undefined
      if (retentionRequested) {
        retentionRequested = false
        // Recheck after a guard release that overlapped a protected pass.
        if (!closing) void retainCompleted()
      }
    })
    return retentionRun
  }

  /**
   * Startup evidence exists only after a real child was observed at dispatch.
   * A pre-dispatch terminal state (planned/admitted, or a failed/cancelled state
   * without a recorded child) never counts as one.
   */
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

  /** Returns the sanitized outcome, or undefined when the judge output is invalid. */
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
    // Startup cleanup and already-queued deletions must not erase a paid
    // claim or cached result that this caller has arrived to use.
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
    if (record === undefined || record.attempts.length === 0) return { ok: true }
    const last = record.attempts[record.attempts.length - 1]
    if (last.state === 'unreconciled') return { ok: false, reason: 'unreconciled', state: last.state }
    if (!TERMINAL.has(last.state)) {
      // A non-terminal attempt loaded from an earlier process is not active here:
      // it was never observed by this ledger instance and must be reconciled first.
      if (!isLocallyCreated(request.taskId, last.attemptId)) {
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
    // A requestId seen anywhere in this task's history is a replay, never a new request.
    const seenBefore = record.attempts.some(attempt => attempt.requestId === request.requestId)
    if (seenBefore) {
      return { ok: false, reason: request.retry ? 'retry-denied' : 'duplicate', state: last.state }
    }
    if (request.continuation) {
      if (last.state === 'succeeded') return { ok: true }
      return { ok: false, reason: 'continuation-denied', state: last.state }
    }
    if (request.retry) return { ok: false, reason: 'retry-denied', state: last.state }
    return { ok: false, reason: 'continuation-denied', state: last.state }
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

  /** Private gate fact: no new attempt was created, or creation failed. */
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

  /** Private fact: a real observation was refused by persistence or availability. */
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

    if (recovered) {
      // Attempts from an earlier process may only be marked unreconciled or
      // reconciled to a terminal state backed by an already-recorded startup.
      if (request.state === 'unreconciled') {
        if (current === 'unreconciled') return { ok: true, changed: false }
        const next = { ...attempt, state: 'unreconciled' }
        if (request.reason !== undefined) next.reason = request.reason
        return { ok: true, changed: true, attempt: next }
      }
      if (request.state !== 'succeeded' && request.state !== 'failed' && request.state !== 'cancelled') {
        return { ok: false }
      }
      if (!hasStartup(attempt) || storedChild === undefined) return { ok: false }
      const next = { ...attempt, state: request.state }
      if (request.reason !== undefined) next.reason = request.reason
      return {
        ok: true,
        changed: true,
        attempt: next,
        event: observeEvent('attempt.terminal', attempt, request, storedChild, request.reason, request.state),
      }
    }

    if (request.state === 'unreconciled') {
      if (current === 'unreconciled') return { ok: true, changed: false }
      const next = { ...attempt, state: 'unreconciled' }
      if (request.reason !== undefined) next.reason = request.reason
      return { ok: true, changed: true, attempt: next }
    }
    if (request.state === 'admitted') {
      if (current === 'admitted') {
        if (request.childId !== undefined && storedChild === undefined) {
          return { ok: true, changed: true, attempt: { ...attempt, childId: request.childId } }
        }
        return { ok: true, changed: false }
      }
      if (current !== 'planned') return { ok: false }
      // A childId recorded at admission is kept for the later dispatch record,
      // but the admitted state itself never counts as startup evidence.
      const next = { ...attempt, state: 'admitted' }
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
    // failed or cancelled after a real startup: genuine terminal evidence
    if (hasStartup(attempt) && storedChild !== undefined) {
      const next = { ...attempt, state: request.state }
      if (request.reason !== undefined) next.reason = request.reason
      return {
        ok: true,
        changed: true,
        attempt: next,
        event: observeEvent('attempt.terminal', attempt, request, storedChild, request.reason, request.state),
      }
    }
    // Pre-dispatch failure/cancellation is a gated disposition, not terminal child evidence.
    const reason = request.reason !== undefined
      ? request.reason
      : (request.state === 'failed' ? 'failed-before-dispatch' : 'cancelled-before-dispatch')
    const next = { ...attempt, state: request.state, reason }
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
    // Guard ids are known before any await. A delete already issued for the
    // primary task or any identity-fence peer must refuse this begin right
    // away: the record could disappear mid-delete, so the fence could miss a
    // prior replay/conflict and must not fall through to a fresh write.
    const guardIds = [...new Set([request.taskId, ...(request.identityTaskIds ?? [])])].sort()
    if (deletingTaskId !== undefined && guardIds.includes(deletingTaskId)) {
      emitGated(request, 'persistence')
      emitProgressGate(request, 'persistence')
      return { ok: false, reason: 'persistence' }
    }
    // Guard before any await: a queued deletion cannot overtake this claim.
    // Identity-fence peers are guarded too so retention cannot erase the
    // conflicting record this begin is about to inspect.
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
        const refused = { ok: false, reason: stateReason() }
        emitGated(request, refused.reason)
        emitProgressGate(request, refused.reason)
        return refused
      }

      const run = async () => {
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
      // Optional bounded identity fence: when this task record has no history,
      // a trusted request id already recorded under another role-derived task
      // id is a conflicting actor role, never a new dispatch. Read-only: the
      // prior record is not migrated, rewritten, or deleted here.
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
      // A trusted direct spawn fences across every candidate role-derived task
      // id under one shared, stable lock order; ordinary calls keep the
      // existing single-task serialization.
      const outcome = await (request.identityTaskIds === undefined
        ? serial(request.taskId, run)
        : serialMany(guardIds, run))
    // Release the guard before emissions/retention: a refused begin must not
    // keep blocking cleanup, and the caller sees the same result either way.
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
    await retainCompleted()
    // The optional scalar describes durable ledger state, not current host liveness.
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
      // Settle provenance and cleanup candidacy inside the task chain, so
      // cleanup can never observe a terminal write before recent-failure
      // protection is in place or delete a freshly active attempt.
      if (request.state === 'succeeded' || request.state === 'failed'
        || request.state === 'cancelled' || request.state === 'unreconciled') {
        settleLocalAttempt(request.taskId, request.attemptId, request.state)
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
    // The observation is already committed: cleanup failures are contained in
    // retainCompleted and can never turn this true into a false refusal.
    await retainCompleted()
    return true
  }

  async function close() {
    if (closePromise !== undefined) return closePromise
    closePromise = (async () => {
      closing = true
      cancelRetentionRetry()
      if (openPromise !== undefined) await openPromise
      // A timer is cancellable, but a delete already issued to storage is not.
      if (retentionRun !== undefined) await retentionRun
      // Drain every in-flight judge and queued per-task job. In-flight judges
      // may schedule one final persistence step, so re-check until both sets
      // stay empty; new calls are already refused by the closing flag.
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
          // Closing is best effort; the singleton is released either way.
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
