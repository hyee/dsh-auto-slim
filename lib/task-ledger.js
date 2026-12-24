// Persistent task ledger: one-shot Auto judgement budget and task/attempt
// scheduling fences, stored in the DSH storage-domain scoped KV form.
//
// Public surface (stable for callers):
//   createTaskLedger(ctx, { recordEvent, onProgress } = {}) -> singleton ledger
//     for the storage service on ctx (or for ctx itself in memory mode).
//   ledger.judgeOnce({ taskId, revision, sessionId }, fn)
//   ledger.beginAttempt({ taskId, requestId, parentId, role, revision,
//                         scopeKeys, councilRunId, stage, continuation, retry })
//   ledger.observe({ taskId, attemptId, state, childId, reason, revision,
//                    councilRunId })
//   ledger.close()
//   stableTaskId(...parts) -> sha256 hex of JSON.stringify(parts)
//
// Persistence: domain `dsh_auto_slim_tasks`, layout `single`, table `tasks`,
// one record per taskId. Records hold the minimal task/attempt metadata and
// the judgement slot only. scopeKeys are stored as a sha256 digest, never as
// paths; raw error text, prompts, logs, and secrets are never persisted,
// logged, or placed in events. A corrupt stored record makes domain open fail
// (the default storage-domain policy), and the ledger then refuses to judge or
// schedule rather than falling back to memory.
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

/** Domain name used by this ledger. */
export const TASK_LEDGER_DOMAIN = 'dsh_auto_slim_tasks'

const TABLE = 'tasks'
const SCHEMA_VERSION = 1
const ID_MAX = 512
const EFFORT_MAX = 64
const REASON_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
/** Hard per-task attempt cap: keeps one record and every rewrite bounded. */
export const MAX_ATTEMPTS_PER_TASK = 256
/** Bounded LRU of terminal failed attempts created in this instance; older failures lose automatic retry. */
export const MAX_LOCAL_FAILED_TASKS = 1024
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

function isReason(value) {
  return typeof value === 'string' && REASON_RE.test(value)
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
  return isReason(reason) ? reason : 'redacted'
}

function normalizeAttemptInput(input) {
  if (!isObject(input) || !isId(input.taskId)) return undefined
  const normalized = {
    taskId: input.taskId,
    retry: input.retry === true,
    continuation: input.continuation === true,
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
    if (!isReason(raw.reason)) schemaError('judgement reason must be a short code')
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
    if (!isReason(raw.reason)) schemaError('attempt reason must be a short code')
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
  layout: 'single',
  tables: Object.freeze({
    [TABLE]: Object.freeze({ valueSchema: TASK_VALUE_SCHEMA }),
  }),
})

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

  function memoryTable() {
    const records = new Map()
    return {
      get(key) {
        return records.get(key)
      },
      async put(key, value) {
        records.set(key, structuredClone(value))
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

  function markUnavailable() {
    if (state !== 'closed') state = 'unavailable'
  }

  function markPersistenceFailure() {
    if (state !== 'closed') state = 'persistence-failed'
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
    })()
    return openPromise
  }

  /** Read and validate one record; throws a storage error after marking the ledger unavailable. */
  function readRecord(taskId) {
    let raw
    try {
      raw = table.get(taskId)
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

  function markLocallyCreated(taskId, attemptId) {
    activeLocalAttempts.set(taskId, attemptId)
    recentlyFailedAttempts.delete(taskId)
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
      recentlyFailedAttempts.delete(recentlyFailedAttempts.keys().next().value)
    }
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
    if (raw.ok === false && isReason(raw.reason)) return { ok: false, reason: raw.reason }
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
      return { result: { ok: false, reason: 'judge-pending' }, eventReason: 'judge-pending' }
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
        await table.put(request.taskId, next)
      } catch {
        markPersistenceFailure()
        return { kind: 'refuse', result: { ok: false, reason: 'persistence' } }
      }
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
          try {
            await table.put(request.taskId, { ...record, judgement })
          } catch {
            markPersistenceFailure()
          }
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
        try {
          await table.put(request.taskId, { ...(record ?? emptyRecord(request.taskId)), judgement })
        } catch {
          markPersistenceFailure()
          return { ok: false, reason: 'persistence' }
        }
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
    await ensureReady()
    if (closing || state === 'closed') return { ok: false, reason: 'closed' }
    if (state !== 'active') return { ok: false, reason: stateReason() }

    const existing = inflight.get(request.taskId)
    if (existing !== undefined) return existing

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

    const outcome = await serial(request.taskId, async () => {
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
        await table.put(request.taskId, next)
      } catch {
        markPersistenceFailure()
        const attempts = record?.attempts
        const last = Array.isArray(attempts) && attempts.length > 0 ? attempts[attempts.length - 1] : undefined
        return {
          result: { ok: false, reason: 'persistence' },
          attemptSeq: record?.attemptSeq,
          nextAttempt: (record?.attemptSeq ?? 0) + 1,
          state: last?.state,
          lastReason: last?.reason,
        }
      }
      markLocallyCreated(request.taskId, attemptId)
      return { result: { ok: true, attemptId }, attemptSeq }
    })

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
    return result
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
        await table.put(request.taskId, next)
      } catch {
        markPersistenceFailure()
        return {
          ok: false,
          cause: 'persistence',
          extra: {
            attempt: index + 1,
            ...(transition.attempt.parentId === undefined ? {} : { parentId: transition.attempt.parentId }),
            ...(transition.attempt.role === undefined ? {} : { role: transition.attempt.role }),
            ...(transition.attempt.childId === undefined ? {} : { childId: transition.attempt.childId }),
          },
        }
      }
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
    if (request.state === 'succeeded' || request.state === 'failed'
      || request.state === 'cancelled' || request.state === 'unreconciled') {
      settleLocalAttempt(request.taskId, request.attemptId, request.state)
    }
    if (result.event !== undefined) emit(ledger, result.event)
    if (result.progressEvent !== undefined) emitProgress(ledger, result.progressEvent)
    return true
  }

  async function close() {
    if (closePromise !== undefined) return closePromise
    closePromise = (async () => {
      closing = true
      if (openPromise !== undefined) await openPromise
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
