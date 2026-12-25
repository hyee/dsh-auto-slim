import { createHash } from "node:crypto"

export const AUTO_DECISION_DOMAIN = "dsh_auto_slim_auto_decisions"
export const AUTO_DECISION_TABLE = "owners"
export const AUTO_DECISION_SCHEMA = 1

export const AUTO_DECISION_LIMITS = Object.freeze({
  owners: 64,
  bindings: 512,
  tasks: 1024,
  attempts: 4096,
  rows: 4096,
  recent: 50,
  fallbacks: 64,
  attemptKeyChars: 2300,
  recordChars: 16_000_000,
  replayEvents: 2048,
  ownersPerFlush: 8,
  writeAttempts: 2,
  retryBackoffMs: 100,
  flushDelayMs: 1000,
  flushRounds: 8,
  openTimeoutMs: 5000,
  writeTimeoutMs: 2000,
  disposeTimeoutMs: 3000,
})

export const SCOPES = Object.freeze(["main", "delegation", "council"])
const SCOPE_SET = new Set(SCOPES)
const STATUS_SET = new Set(["explicit", "model-default", "unconfirmed"])
const SUCCESS_LIST = ["local", "judge", "follow-up-reused", "judge-follow-up-reused"]
const FALLBACK_LIST = [
  "local-no-efforts", "local-unclassified", "local-unsupported", "follow-up-default",
  "judge-incompatible", "target-rejected", "decision-failed", "selection-failed",
  "selection-mismatch",
  ...["timeout", "invalid-output", "no-stream", "incomplete", "invalid-finish",
    "request-failed", "judge-failed", "judge-invalid", "judge-pending", "judge-unavailable",
    "closed", "storage-unavailable", "persistence", "budget-used", "budget-capacity", "unknown",
  ].map(reason => `judge-failure:${reason}`),
  ...["no-task", "no-efforts", "judge-route", "llm-unavailable", "no-summary"].map(reason => `judge-skip:${reason}`),
]
export const SUCCESS_REASONS = new Set(SUCCESS_LIST)
export const FALLBACK_REASONS = new Set(FALLBACK_LIST)
export const UNKNOWN_REASON = "decision-unconfirmed"
export const MISSING_REQUEST_REASON = "request-config-unavailable"
const REASON_SET = new Set([...SUCCESS_LIST, ...FALLBACK_LIST, UNKNOWN_REASON, MISSING_REQUEST_REASON])

const TOP_KEYS = new Set([
  "schema", "sessionId", "firstObservedAt", "updatedAt", "clean", "incomplete", "truncated",
  "attempts", "rows", "matches", "tasks", "recent",
])
const ROUTE_KEYS = new Set(["provider", "model", "effort"])
const TASK_KEYS = new Set(["scope", "taskId", "applied", "fallbacks", "decision", "synthesis"])
const SYNTHESIS_KEYS = new Set(["applied", "fallbacks", "decision"])
const ROW_KEYS = new Set(["status", "effort", "requests", "byReason"])
const REASON_COUNT_KEYS = new Set(["reason", "requests"])
const MATCH_KEYS = new Set(["matched", "mismatched", "unverified"])
const RECENT_KEYS = new Set([
  "scope", "taskId", "requestSessionId", "attemptId", "epoch", "turn", "step", "status", "reason",
  "provider", "model", "effort", "adapterEffort", "phase",
])

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function safeField(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined
}

export function readRoute(config) {
  if (config === null || typeof config !== "object") return undefined
  const provider = safeField(config.provider)
  const model = safeField(config.model)
  if (provider === undefined || model === undefined) return undefined
  const effort = safeField(config.reasoningEffort)
  if (config.reasoningEffort !== undefined && effort === undefined) return undefined
  return { provider, model, ...(effort === undefined ? {} : { effort }) }
}

export function isFallbackReason(reason) {
  return FALLBACK_REASONS.has(reason)
}

export function reasonOf(reason) {
  return SUCCESS_REASONS.has(reason) || FALLBACK_REASONS.has(reason) ? reason : UNKNOWN_REASON
}

export function taskKeyOf(scope, taskId) {
  return JSON.stringify([scope, taskId])
}

export function attemptKeyOf(requestSessionId, turn, step, attemptId, epoch) {
  return JSON.stringify([requestSessionId, turn, step, attemptId, epoch])
}

export function rowKeyOf(status, effort) {
  return JSON.stringify([status, effort === undefined ? null : effort])
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

export function storageKeyOf(sessionId) {
  return `a_${sha256(sessionId)}`
}

export function resolveAutoDecisionLimits(overrides) {
  if (overrides === undefined || overrides === null) return AUTO_DECISION_LIMITS
  if (!isPlainObject(overrides)) throw new TypeError("auto-decision: limits must be an object")
  const limits = { ...AUTO_DECISION_LIMITS }
  for (const key of Object.keys(overrides)) {
    if (!Object.prototype.hasOwnProperty.call(AUTO_DECISION_LIMITS, key)) {
      throw new TypeError(`auto-decision: unknown limit ${key}`)
    }
    const value = overrides[key]
    if (key === "retryBackoffMs" || key === "flushDelayMs") {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`auto-decision: invalid limit ${key}`)
    } else if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`auto-decision: invalid limit ${key}`)
    }
    limits[key] = value
  }
  return Object.freeze(limits)
}

function fail(message) {
  throw new Error(`invalid auto decision record: ${message}`)
}

function checkKeys(value, allowed, label) {
  if (!isPlainObject(value)) fail(`${label} must be an object`)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label} has an unrecognized field`)
  }
}

function requireKey(value, key, label) {
  if (!Object.prototype.hasOwnProperty.call(value, key)) fail(`${label} is missing ${key}`)
}

function parseIso(value, label) {
  if (typeof value !== "string" || value.length < 20 || value.length > 40) fail(`${label} must be an ISO timestamp`)
  if (!Number.isFinite(Date.parse(value))) fail(`${label} must be an ISO timestamp`)
  return value
}

function parseAttemptKey(key, limits) {
  if (typeof key !== "string" || key.length === 0 || key.length > limits.attemptKeyChars) {
    fail("attempt key is invalid")
  }
  let parsed
  try {
    parsed = JSON.parse(key)
  } catch {
    fail("attempt key is not JSON")
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) fail("attempt key has the wrong shape")
  const [requestSessionId, turn, step, attemptId, epoch] = parsed
  if (safeField(requestSessionId) === undefined || safeField(attemptId) === undefined
    || safeField(epoch) === undefined || epoch.length > 80
    || !Number.isSafeInteger(turn) || turn < 0
    || !Number.isSafeInteger(step) || step < 0) {
    fail("attempt key fields are invalid")
  }
  if (attemptKeyOf(requestSessionId, turn, step, attemptId, epoch) !== key) fail("attempt key is not canonical")
  return key
}

function parseRoute(raw, label) {
  checkKeys(raw, ROUTE_KEYS, label)
  requireKey(raw, "provider", label)
  requireKey(raw, "model", label)
  const provider = safeField(raw.provider)
  const model = safeField(raw.model)
  if (provider === undefined || model === undefined) fail(`${label} provider/model is invalid`)
  const route = { provider, model }
  if (raw.effort !== undefined) {
    const effort = safeField(raw.effort)
    if (effort === undefined) fail(`${label} effort is invalid`)
    route.effort = effort
  }
  return route
}

function parseFallbacks(raw, label, limits) {
  if (!Array.isArray(raw) || raw.length > limits.fallbacks) fail(`${label} fallbacks must be bounded`)
  const seen = new Set()
  for (const reason of raw) {
    if (typeof reason !== "string" || !FALLBACK_REASONS.has(reason) || seen.has(reason)) {
      fail(`${label} fallback reason is invalid`)
    }
    seen.add(reason)
  }
  return [...seen]
}

function parseTask(raw, label, limits) {
  checkKeys(raw, TASK_KEYS, label)
  for (const key of ["scope", "taskId", "applied", "fallbacks"]) requireKey(raw, key, label)
  if (!SCOPE_SET.has(raw.scope)) fail(`${label} scope is invalid`)
  const taskId = safeField(raw.taskId)
  if (taskId === undefined) fail(`${label} taskId is invalid`)
  if (typeof raw.applied !== "boolean") fail(`${label} applied must be boolean`)
  const task = {
    scope: raw.scope,
    taskId,
    applied: raw.applied,
    fallbacks: parseFallbacks(raw.fallbacks, label, limits),
  }
  if (raw.decision !== undefined) task.decision = parseRoute(raw.decision, `${label}.decision`)
  if (raw.synthesis !== undefined) {
    if (raw.scope !== "main") fail(`${label} synthesis requires the main scope`)
    const synthesisRaw = raw.synthesis
    const synthesisLabel = `${label}.synthesis`
    checkKeys(synthesisRaw, SYNTHESIS_KEYS, synthesisLabel)
    for (const key of ["applied", "fallbacks"]) requireKey(synthesisRaw, key, synthesisLabel)
    if (typeof synthesisRaw.applied !== "boolean") fail(`${synthesisLabel} applied must be boolean`)
    const synthesis = {
      applied: synthesisRaw.applied,
      fallbacks: parseFallbacks(synthesisRaw.fallbacks, synthesisLabel, limits),
    }
    if (synthesisRaw.decision !== undefined) {
      synthesis.decision = parseRoute(synthesisRaw.decision, `${synthesisLabel}.decision`)
    }
    task.synthesis = synthesis
  }
  return task
}

function parseRows(raw, attemptCount, limits) {
  if (!Array.isArray(raw) || raw.length > limits.rows) fail("rows must be bounded")
  const rows = []
  const seen = new Set()
  let total = 0
  for (const item of raw) {
    const label = "row"
    checkKeys(item, ROW_KEYS, label)
    for (const key of ["status", "requests", "byReason"]) requireKey(item, key, label)
    if (!STATUS_SET.has(item.status)) fail("row status is invalid")
    let effort
    if (item.status === "explicit") {
      effort = safeField(item.effort)
      if (effort === undefined) fail("explicit row effort is invalid")
    } else if (item.effort !== undefined) {
      fail("non-explicit row must not carry effort")
    }
    if (!Number.isSafeInteger(item.requests) || item.requests < 1) fail("row requests is invalid")
    if (!Array.isArray(item.byReason) || item.byReason.length < 1 || item.byReason.length > limits.fallbacks) {
      fail("row byReason must be bounded")
    }
    const reasons = new Set()
    const byReason = []
    let sum = 0
    for (const entry of item.byReason) {
      checkKeys(entry, REASON_COUNT_KEYS, "row reason")
      requireKey(entry, "reason", "row reason")
      requireKey(entry, "requests", "row reason")
      if (!REASON_SET.has(entry.reason) || reasons.has(entry.reason)) fail("row reason is invalid")
      if (!Number.isSafeInteger(entry.requests) || entry.requests < 1) fail("row reason requests is invalid")
      reasons.add(entry.reason)
      sum += entry.requests
      byReason.push({ reason: entry.reason, requests: entry.requests })
    }
    if (sum !== item.requests) fail("row reason counts do not match row requests")
    const rowKey = rowKeyOf(item.status, effort)
    if (seen.has(rowKey)) fail("duplicate row")
    seen.add(rowKey)
    total += item.requests
    rows.push({
      status: item.status,
      ...(effort === undefined ? {} : { effort }),
      requests: item.requests,
      byReason,
    })
  }
  if (total !== attemptCount) fail("row requests do not match attempts")
  return rows
}

function parseMatches(raw, attemptCount) {
  checkKeys(raw, MATCH_KEYS, "matches")
  const matches = {}
  let total = 0
  for (const key of ["matched", "mismatched", "unverified"]) {
    requireKey(raw, key, "matches")
    if (!Number.isSafeInteger(raw[key]) || raw[key] < 0) fail("match counter is invalid")
    matches[key] = raw[key]
    total += raw[key]
  }
  if (total !== attemptCount) fail("match counters do not match attempts")
  return matches
}

function parseRecent(raw, attemptKeys, rowIndex, limits) {
  if (!Array.isArray(raw) || raw.length > limits.recent || raw.length > attemptKeys.size) {
    fail("recent requests must be bounded")
  }
  const recent = []
  for (const item of raw) {
    const label = "recent request"
    checkKeys(item, RECENT_KEYS, label)
    for (const key of ["scope", "taskId", "requestSessionId", "attemptId", "epoch", "turn", "step", "status", "reason"]) {
      requireKey(item, key, label)
    }
    if (!SCOPE_SET.has(item.scope)) fail(`${label} scope is invalid`)
    const taskId = safeField(item.taskId)
    const requestSessionId = safeField(item.requestSessionId)
    const attemptId = safeField(item.attemptId)
    const epoch = safeField(item.epoch)
    if (taskId === undefined || requestSessionId === undefined || attemptId === undefined || epoch === undefined || epoch.length > 80) {
      fail(`${label} identity is invalid`)
    }
    if (!Number.isSafeInteger(item.turn) || item.turn < 0
      || !Number.isSafeInteger(item.step) || item.step < 0) {
      fail(`${label} turn/step is invalid`)
    }
    if (!STATUS_SET.has(item.status)) fail(`${label} status is invalid`)
    if (!REASON_SET.has(item.reason)) fail(`${label} reason is invalid`)
    const row = {
      scope: item.scope,
      taskId,
      requestSessionId,
      attemptId,
      epoch,
      turn: item.turn,
      step: item.step,
      status: item.status,
      reason: item.reason,
    }
    if (item.provider !== undefined || item.model !== undefined) {
      const provider = safeField(item.provider)
      const model = safeField(item.model)
      if (provider === undefined || model === undefined) fail(`${label} provider/model is invalid`)
      row.provider = provider
      row.model = model
    }
    if (item.status === "explicit") {
      const effort = safeField(item.effort)
      if (effort === undefined) fail(`${label} explicit effort is invalid`)
      row.effort = effort
    } else if (item.effort !== undefined) {
      fail(`${label} non-explicit effort is invalid`)
    }
    if (item.adapterEffort !== undefined) {
      if (item.status !== "model-default") fail(`${label} adapterEffort requires model-default`)
      const adapterEffort = safeField(item.adapterEffort)
      if (adapterEffort === undefined) fail(`${label} adapterEffort is invalid`)
      row.adapterEffort = adapterEffort
    }
    if (item.phase !== undefined) {
      if (item.phase !== "synthesis" || item.scope !== "main") fail(`${label} phase is invalid`)
      row.phase = "synthesis"
    }
    if (!attemptKeys.has(attemptKeyOf(requestSessionId, item.turn, item.step, attemptId, epoch))) {
      fail(`${label} is not backed by a retained attempt`)
    }
    const aggregate = rowIndex.get(rowKeyOf(item.status, row.effort))
    if (aggregate === undefined || !aggregate.reasons.has(item.reason)) {
      fail(`${label} is not backed by retained aggregates`)
    }
    recent.push(row)
  }
  return recent
}

export function parseStoredRecord(raw, limits = AUTO_DECISION_LIMITS) {
  checkKeys(raw, TOP_KEYS, "record")
  for (const key of TOP_KEYS) requireKey(raw, key, "record")
  if (raw.schema !== AUTO_DECISION_SCHEMA) fail("schema version is not supported")
  const sessionId = safeField(raw.sessionId)
  if (sessionId === undefined) fail("sessionId is invalid")
  const firstObservedAt = parseIso(raw.firstObservedAt, "firstObservedAt")
  const updatedAt = parseIso(raw.updatedAt, "updatedAt")
  for (const key of ["clean", "incomplete", "truncated"]) {
    if (typeof raw[key] !== "boolean") fail(`${key} must be boolean`)
  }
  if (!Array.isArray(raw.attempts) || raw.attempts.length > limits.attempts) {
    fail("attempts must be bounded")
  }
  const attemptKeys = new Set()
  for (const item of raw.attempts) {
    const key = parseAttemptKey(item, limits)
    if (attemptKeys.has(key)) fail("duplicate attempt key")
    attemptKeys.add(key)
  }
  const rows = parseRows(raw.rows, attemptKeys.size, limits)
  const rowIndex = new Map(rows.map(row => [rowKeyOf(row.status, row.effort), {
    ...row,
    reasons: new Map(row.byReason.map(entry => [entry.reason, entry.requests])),
  }]))
  const matches = parseMatches(raw.matches, attemptKeys.size)
  if (!Array.isArray(raw.tasks) || raw.tasks.length > limits.tasks) fail("tasks must be bounded")
  const tasks = []
  const taskKeys = new Set()
  for (const item of raw.tasks) {
    const task = parseTask(item, "task", limits)
    const key = taskKeyOf(task.scope, task.taskId)
    if (taskKeys.has(key)) fail("duplicate task")
    taskKeys.add(key)
    tasks.push(task)
  }
  const recent = parseRecent(raw.recent, attemptKeys, rowIndex, limits)
  const record = {
    schema: AUTO_DECISION_SCHEMA,
    sessionId,
    firstObservedAt,
    updatedAt,
    clean: raw.clean,
    incomplete: raw.incomplete,
    truncated: raw.truncated,
    attempts: [...attemptKeys],
    rows,
    matches,
    tasks,
    recent,
  }
  if (JSON.stringify(record).length > limits.recordChars) fail("record exceeds the payload bound")
  return record
}

export const AUTO_DECISION_VALUE_SCHEMA = {
  parse: parseStoredRecord,
  safeParse(value) {
    try {
      return { success: true, data: parseStoredRecord(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

export const AUTO_DECISION_DOMAIN_SPEC = Object.freeze({
  name: AUTO_DECISION_DOMAIN,
  version: AUTO_DECISION_SCHEMA,
  layout: "per-record",
  tables: Object.freeze({
    [AUTO_DECISION_TABLE]: Object.freeze({ valueSchema: AUTO_DECISION_VALUE_SCHEMA }),
  }),
})

function readRecords(table, limits) {
  if (typeof table.entries !== "function") throw new Error("auto decision store lacks entries")
  const records = []
  const seen = new Set()
  for (const entry of table.entries()) {
    if (!Array.isArray(entry) || entry.length < 2) throw new Error("auto decision store entry is invalid")
    const [key, raw] = entry
    const record = parseStoredRecord(raw, limits)
    if (storageKeyOf(record.sessionId) !== key) throw new Error("auto decision store key does not match its record")
    if (seen.has(record.sessionId)) throw new Error("auto decision store contains duplicate owners")
    seen.add(record.sessionId)
    records.push(record)
    if (records.length > limits.owners) throw new Error("auto decision store exceeds the owner limit")
  }
  return records
}

function storageHardFailure(error) {
  let code
  try {
    code = error !== null && (typeof error === "object" || typeof error === "function") ? error.code : undefined
  } catch {
    return false
  }
  return code === "closed" || code === "unknown-state"
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const TIMEOUT = Symbol("auto decision storage timeout")

async function bounded(operation, ms) {
  let timer
  try {
    return await Promise.race([operation, new Promise(resolve => { timer = setTimeout(resolve, ms, TIMEOUT) })])
  } finally {
    clearTimeout(timer)
  }
}

export function createAutoDecisionPersistence(options) {
  const storageDomain = options?.storageDomain
  if (storageDomain === null || (typeof storageDomain !== "object" && typeof storageDomain !== "function")
    || typeof storageDomain.open !== "function") {
    throw new TypeError("createAutoDecisionPersistence: storageDomain must expose open()")
  }
  const limits = resolveAutoDecisionLimits(options?.limits)
  const hydrate = typeof options?.hydrate === "function" ? options.hydrate : undefined
  const snapshot = typeof options?.snapshot === "function" ? options.snapshot : undefined
  const onWriteFailure = typeof options?.onWriteFailure === "function" ? options.onWriteFailure : undefined
  const onUnavailable = typeof options?.onUnavailable === "function" ? options.onUnavailable : undefined

  let status = "opening"
  let domain
  let table
  let timer
  let closing = false
  let disposePromise
  let readyPromise
  let active = null
  let autoQueued = false
  let needsFinalize = new Set()
  const dirty = new Set()
  const failed = new Set()
  const versions = new Map()

  function invoke(fn, ...args) {
    if (fn === undefined) return
    try {
      fn(...args)
    } catch {
    }
  }

  async function closeQuietly(opened) {
    try {
      if (opened === undefined) return true
      return await bounded(Promise.resolve().then(() => opened.close()), limits.disposeTimeoutMs) !== TIMEOUT
    } catch {
      return false
    }
  }

  function scheduleTimer(delay = limits.flushDelayMs) {
    if (timer !== undefined || closing || status !== "persistent" || dirty.size === 0) return
    timer = setTimeout(() => {
      timer = undefined
      if (closing || status !== "persistent") return
      if (active !== null) {
        autoQueued = true
        return
      }
      void drainOnce({ final: false, includeRetry: false }).then(() => {
        if (closing || status !== "persistent") return
        if (dirty.size > 0 && timer === undefined) scheduleTimer()
      })
    }, delay)
    timer.unref?.()
  }

  function schedule(sessionId) {
    if (status !== "persistent") return
    versions.set(sessionId, (versions.get(sessionId) ?? 0) + 1)
    dirty.add(sessionId)
    failed.delete(sessionId)
    if (!closing) scheduleTimer()
  }

  function pickBatch(options) {
    const ids = []
    const add = id => {
      if (ids.length < limits.ownersPerFlush && !ids.includes(id)) ids.push(id)
    }
    for (const id of dirty) add(id)
    if (options.final) {
      for (const id of failed) add(id)
      for (const id of needsFinalize) add(id)
    } else if (options.includeRetry) {
      for (const id of failed) add(id)
    }
    return ids
  }

  async function drainBatch(options) {
    const ids = pickBatch(options)
    const final = options.final === true
    let attempted = 0
    let progressed = false
    for (const id of ids) {
      if (status !== "persistent") break
      attempted += 1
      const versionBefore = versions.get(id) ?? 0
      let record
      let snapshotFailed = false
      try {
        record = snapshot === undefined ? undefined : snapshot(id, final)
      } catch {
        snapshotFailed = true
      }
      if (!snapshotFailed && record === undefined) {
        if ((versions.get(id) ?? 0) === versionBefore) {
          dirty.delete(id)
          failed.delete(id)
          if (final) needsFinalize.delete(id)
        }
        progressed = true
        continue
      }
      let ok = false
      let hard = false
      if (!snapshotFailed) {
        for (let attempt = 0; attempt < limits.writeAttempts; attempt += 1) {
          try {
            const handle = table
            const outcome = await bounded(Promise.resolve().then(() => handle.put(storageKeyOf(id), record)), limits.writeTimeoutMs)
            if (outcome === TIMEOUT || status !== "persistent") {
              hard = true
              break
            }
            ok = true
            break
          } catch (error) {
            if (storageHardFailure(error)) {
              hard = true
              break
            }
            if (attempt + 1 < limits.writeAttempts && limits.retryBackoffMs > 0) {
              await wait(limits.retryBackoffMs)
            }
          }
        }
      }
      if (ok) {
        progressed = true
        if ((versions.get(id) ?? 0) === versionBefore) {
          dirty.delete(id)
          failed.delete(id)
          if (final) needsFinalize.delete(id)
          else needsFinalize.add(id)
        } else {
          failed.delete(id)
        }
        continue
      }
      if (hard) {
        status = "unavailable"
        dirty.clear()
        failed.clear()
        needsFinalize = new Set()
        const dead = domain
        domain = undefined
        table = undefined
        if (dead !== undefined) void closeQuietly(dead)
        invoke(onUnavailable, "storage-unavailable")
        invoke(onWriteFailure, id, "storage-unavailable")
        break
      }
      invoke(onWriteFailure, id, "write-failed")
      if ((versions.get(id) ?? 0) === versionBefore) {
        dirty.delete(id)
        failed.add(id)
        needsFinalize.add(id)
      } else {
        failed.delete(id)
      }
    }
    return { attempted, progressed }
  }

  function drainOnce(options) {
    if (active !== null) return active.then(() => drainOnce(options))
    const run = drainBatch(options)
    const wrapped = run.then(result => {
      if (active === wrapped) {
        active = null
        if (autoQueued && !closing && status === "persistent") {
          autoQueued = false
          if (timer === undefined) scheduleTimer()
        }
      }
      return result
    }, () => {
      if (active === wrapped) active = null
      return { attempted: 0, progressed: false }
    })
    active = wrapped
    return wrapped
  }

  async function initialize() {
    let opened
    let openTimer
    try {
      const openCall = Promise.resolve().then(() => storageDomain.open(AUTO_DECISION_DOMAIN_SPEC))
      let timedOut = false
      let result
      try {
        result = await Promise.race([
          openCall,
          new Promise(resolve => {
            openTimer = setTimeout(() => {
              timedOut = true
              resolve(undefined)
            }, limits.openTimeoutMs)
          }),
        ])
      } finally {
        clearTimeout(openTimer)
      }
      if (timedOut) {
        void openCall.then(value => closeQuietly(value), () => {})
        throw new Error("auto decision storage open timed out")
      }
      opened = result
      const handle = opened?.table?.(AUTO_DECISION_TABLE)
      if (handle === undefined || handle === null
        || typeof handle.get !== "function" || typeof handle.put !== "function"
        || typeof handle.entries !== "function") {
        throw new Error("auto decision storage lacks the owners table")
      }
      const records = readRecords(handle, limits)
      let dirtyIds = []
      if (hydrate !== undefined) {
        const resultIds = hydrate(records)
        if (resultIds === false) {
          await closeQuietly(opened)
          opened = undefined
          status = "unavailable"
          invoke(onUnavailable, "storage-unavailable")
          return
        }
        if (Array.isArray(resultIds)) dirtyIds = resultIds
      }
      domain = opened
      opened = undefined
      table = handle
      for (const record of records) {
        if (record.clean !== true) needsFinalize.add(record.sessionId)
      }
      status = "persistent"
      for (const id of dirtyIds) {
        if (typeof id === "string" && id.length > 0) schedule(id)
      }
    } catch {
      if (opened !== undefined) {
        await closeQuietly(opened)
        opened = undefined
      }
      const dead = domain
      domain = undefined
      table = undefined
      if (dead !== undefined) await closeQuietly(dead)
      status = "unavailable"
      invoke(onUnavailable, "storage-unavailable")
    }
  }

  readyPromise = initialize().catch(() => {
    status = "unavailable"
    invoke(onUnavailable, "storage-unavailable")
  })

  function ready() {
    return readyPromise.then(() => undefined, () => undefined)
  }

  async function flush() {
    await ready()
    if (status !== "persistent" || closing) return
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    let rounds = 0
    while (status === "persistent" && !closing && rounds < limits.flushRounds) {
      if (dirty.size === 0 && failed.size === 0) break
      const result = await drainOnce({ final: false, includeRetry: true })
      rounds += 1
      if (result.attempted === 0 || !result.progressed) break
    }
    if (status === "persistent" && !closing && dirty.size > 0 && timer === undefined) scheduleTimer()
  }

  function dispose() {
    if (disposePromise !== undefined) return disposePromise
    closing = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    autoQueued = false
    disposePromise = (async () => {
      await readyPromise
      const flushed = await bounded((async () => {
        for (let rounds = 0; status === "persistent" && rounds < limits.flushRounds; rounds += 1) {
          if (dirty.size === 0 && failed.size === 0 && needsFinalize.size === 0) break
          const result = await drainOnce({ final: true, includeRetry: true })
          if (result.attempted === 0 || !result.progressed) break
        }
        return status === "persistent" && dirty.size === 0 && failed.size === 0 && needsFinalize.size === 0
      })(), limits.disposeTimeoutMs)
      const dead = domain
      domain = undefined
      table = undefined
      status = "unavailable"
      const released = await closeQuietly(dead)
      if (flushed === true && released) status = "closed"
      else {
        invoke(onUnavailable, "storage-unavailable")
      }
      return status === "closed"
    })()
    return disposePromise
  }

  return {
    status: () => status,
    ready,
    schedule,
    flush,
    dispose,
  }
}
