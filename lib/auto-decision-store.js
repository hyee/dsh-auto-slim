import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

export const AUTO_DECISION_DOMAIN = "dsh_auto_slim_auto_aggregates"
export const AUTO_DECISION_LEGACY_DOMAIN = "dsh_auto_slim_auto_decisions"
export const AUTO_DECISION_TABLE = "owners"
export const AUTO_DECISION_SCHEMA = 2

export const AUTO_DECISION_LIMITS = Object.freeze({
  aggregates: 1024,
  buckets: 64,
  levelChars: 128,
  recordChars: 65536,
  ownersPerFlush: 64,
  writeAttempts: 2,
  retryBackoffMs: 100,
  flushDelayMs: 1000,
  flushRounds: 16,
  openTimeoutMs: 5000,
  writeTimeoutMs: 2000,
  disposeTimeoutMs: 15_000,
})

const MAX_AT = 8_640_000_000_000_000
// ponytail: one fixed retry cadence for failed records; add per-record backoff if 30s retries prove costly.
const FAILED_RETRY_MS = 30_000

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function safeField(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined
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
  const aliases = { sessions: "aggregates", slots: "aggregates" }
  for (const key of Object.keys(overrides)) {
    const target = Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : key
    if (!Object.prototype.hasOwnProperty.call(AUTO_DECISION_LIMITS, key)) {
      if (target === key || !Object.prototype.hasOwnProperty.call(AUTO_DECISION_LIMITS, target)) {
        throw new TypeError(`auto-decision: unknown limit ${key}`)
      }
    }
    const value = overrides[key]
    if (key === "retryBackoffMs" || key === "flushDelayMs") {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`auto-decision: invalid limit ${key}`)
    } else if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`auto-decision: invalid limit ${key}`)
    }
    limits[target] = value
  }
  return Object.freeze(limits)
}

function fail(message) {
  throw new Error(`invalid auto decision record: ${message}`)
}

export function bucketKeyOf(source, level) {
  return `${source}\u0000${level === null ? "" : level}`
}

export function compareAggregateBuckets(left, right) {
  if (left.source !== right.source) return left.source < right.source ? -1 : 1
  if (left.level === right.level) return 0
  if (left.level === null) return -1
  if (right.level === null) return 1
  return left.level < right.level ? -1 : left.level > right.level ? 1 : 0
}

export function parseDecisionStats(raw, limits = AUTO_DECISION_LIMITS) {
  if (!isPlainObject(raw)) return undefined
  const source = raw.source
  if (source !== "local" && source !== "model") return undefined
  let level
  if (raw.level === null) {
    level = null
  } else {
    if (typeof raw.level !== "string" || raw.level.length === 0 || raw.level.length > limits.levelChars) return undefined
    if (safeField(raw.level) === undefined) return undefined
    level = raw.level
  }
  if (!Number.isSafeInteger(raw.at) || raw.at <= 0 || raw.at > MAX_AT) return undefined
  return { source, level, at: raw.at }
}

export function parseAggregateRecord(raw, limits = AUTO_DECISION_LIMITS) {
  if (!isPlainObject(raw)) fail("aggregate must be an object")
  if (raw.schema !== 1 && raw.schema !== AUTO_DECISION_SCHEMA) fail("schema version is not supported")
  if (!Array.isArray(raw.buckets) || raw.buckets.length > limits.buckets) fail("buckets must be bounded")
  const buckets = []
  const seen = new Set()
  for (const item of raw.buckets) {
    if (!isPlainObject(item)) fail("bucket must be an object")
    if (item.source !== "local" && item.source !== "model") fail("bucket source is invalid")
    let level
    if (item.level === null) {
      level = null
    } else {
      if (typeof item.level !== "string" || item.level.length === 0 || item.level.length > limits.levelChars
        || safeField(item.level) === undefined) fail("bucket level is invalid")
      level = item.level
    }
    if (!Number.isSafeInteger(item.count) || item.count < 1) fail("bucket count is invalid")
    if (raw.schema === 1 && (!Number.isSafeInteger(item.totalMs) || item.totalMs < 0)) fail("bucket totalMs is invalid")
    if (!Number.isSafeInteger(item.lastAt) || item.lastAt <= 0 || item.lastAt > MAX_AT) fail("bucket lastAt is invalid")
    const key = bucketKeyOf(item.source, level)
    if (seen.has(key)) fail("duplicate bucket")
    seen.add(key)
    buckets.push({ source: item.source, level, count: item.count, lastAt: item.lastAt })
  }
  buckets.sort(compareAggregateBuckets)
  const record = { schema: AUTO_DECISION_SCHEMA, buckets }
  if (raw.schema === 1 || raw.legacyCounts === true) record.legacyCounts = true
  if (JSON.stringify(record).length > limits.recordChars) fail("record exceeds the payload bound")
  return record
}

export const AUTO_DECISION_VALUE_SCHEMA = {
  parse(value) {
    return parseAggregateRecord(value)
  },
  safeParse(value) {
    try {
      return { success: true, data: parseAggregateRecord(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

const GAP_KEY = /^a_[0-9a-f]{64}$/

export function parseAutoDecisionMarker(raw) {
  if (!isPlainObject(raw) || (raw.schema !== 1 && raw.schema !== AUTO_DECISION_SCHEMA)
    || typeof raw.dirty !== "boolean" || typeof raw.overflow !== "boolean") {
    return { schema: AUTO_DECISION_SCHEMA, dirty: true, overflow: true }
  }
  return {
    schema: AUTO_DECISION_SCHEMA, dirty: raw.dirty, overflow: raw.overflow,
    ...(raw.uninitialized === true ? { uninitialized: true } : {}),
  }
}

function parseMarkerSchemaValue(value) {
  if (value === null) throw new TypeError("auto decision marker cannot be null")
  return parseAutoDecisionMarker(value)
}

export const AUTO_DECISION_MARKER_SCHEMA = {
  parse(value) {
    return parseMarkerSchemaValue(value)
  },
  safeParse(value) {
    try {
      return { success: true, data: parseMarkerSchemaValue(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

export const AUTO_DECISION_MARKER_INITIAL = Object.freeze({
  schema: AUTO_DECISION_SCHEMA,
  dirty: true,
  overflow: true,
  uninitialized: true,
})

export const AUTO_DECISION_DOMAIN_SPEC = Object.freeze({
  name: AUTO_DECISION_DOMAIN,
  version: AUTO_DECISION_SCHEMA,
  compatibleVersions: Object.freeze([1]),
  layout: "per-record",
  global: Object.freeze({
    schema: AUTO_DECISION_MARKER_SCHEMA,
    initial: AUTO_DECISION_MARKER_INITIAL,
  }),
  tables: Object.freeze({
    [AUTO_DECISION_TABLE]: Object.freeze({ valueSchema: AUTO_DECISION_VALUE_SCHEMA }),
  }),
})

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

function normalizeHydration(result) {
  if (Array.isArray(result)) return { dirty: result, evict: [], overflow: false }
  if (result === null || typeof result !== "object") return { dirty: [], evict: [], overflow: false }
  return {
    dirty: Array.isArray(result.dirty) ? result.dirty : [],
    evict: Array.isArray(result.evict) ? result.evict : [],
    overflow: result.overflow === true,
  }
}

export function createAutoDecisionPersistence(options) {
  const storageDomain = options?.storageDomain
  if (storageDomain === null || (typeof storageDomain !== "object" && typeof storageDomain !== "function")
    || typeof storageDomain.open !== "function") {
    throw new TypeError("createAutoDecisionPersistence: storageDomain must expose open()")
  }
  const limits = resolveAutoDecisionLimits(options?.limits)
  const spec = options.domainSpec ?? AUTO_DECISION_DOMAIN_SPEC
  const parse = options.parseRecord ?? parseAggregateRecord
  let markerFields = {}
  const hydrate = typeof options?.hydrate === "function" ? options.hydrate : undefined
  const snapshot = typeof options?.snapshot === "function" ? options.snapshot : undefined
  const onWriteFailure = typeof options?.onWriteFailure === "function" ? options.onWriteFailure : undefined
  const onUnavailable = typeof options?.onUnavailable === "function" ? options.onUnavailable : undefined

  let status = "opening"
  let domain
  let table
  let markerHandle
  let canDelete = false
  let timer
  let retryTimer
  let closing = false
  let disposePromise
  let readyPromise
  let active = null
  let autoQueued = false
  let retryQueued = false
  let serial = 0
  let inflight = null
  const dirty = new Set()
  const failed = new Set()
  const tokens = new Map()
  const persisted = new Set()
  const evicting = new Set()
  const evictRetry = new Set()
  let markerOverflow = false
  let markerWrittenOverflow = false
  let initialMarkerWritten = false
  let durableOverflow = false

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

  function markerWork() {
    return markerHandle !== undefined && (!initialMarkerWritten || markerWrittenOverflow !== markerOverflow)
  }

  function hasPending(sessionId) {
    return dirty.has(sessionId) || failed.has(sessionId)
      || evicting.has(sessionId) || evictRetry.has(sessionId)
      || (inflight !== null && inflight.sessionId === sessionId)
  }

  function releaseIfIdle(sessionId) {
    if (!hasPending(sessionId)) tokens.delete(sessionId)
  }

  function pruneMissingRecord(sessionId) {
    if (!persisted.has(sessionId)) {
      evicting.delete(sessionId)
      evictRetry.delete(sessionId)
    }
  }

  function putInFlight(sessionId) {
    return inflight !== null && inflight.kind === "put" && inflight.sessionId === sessionId
  }

  function hasFlushWork() {
    return dirty.size > 0 || evicting.size > 0 || markerWork()
  }

  function scheduleTimer(delay = limits.flushDelayMs) {
    if (timer !== undefined || closing || status !== "persistent" || !hasFlushWork()) return
    timer = setTimeout(() => {
      timer = undefined
      if (closing || status !== "persistent") return
      if (active !== null) {
        autoQueued = true
        return
      }
      // An update can keep its place in dirty, but belongs to the next merge window.
      const cutoff = serial
      runAuto(id => tokens.get(id) <= cutoff, limits.flushRounds)
    }, delay)
    timer.unref?.()
  }

  function runAuto(eligible, rounds) {
    void drainOnce({ final: false, includeRetry: false, eligible }).then(result => {
      if (closing || status !== "persistent") return
      scheduleRetry()
      if (result.wroteDirty && rounds > 1 && active === null
        && !markerWork() && evicting.size === 0 && dirty.values().some(eligible)) {
        runAuto(eligible, rounds - 1)
      } else if (result.progressed || dirty.size > 0) scheduleTimer()
    })
  }

  function hasRetryWork() {
    return failed.size > 0 || evictRetry.size > 0 || evicting.size > 0 || markerWork()
  }

  function runRetry() {
    if (closing || status !== "persistent" || !hasRetryWork()) return
    void drainOnce({ final: false, includeRetry: true, retryOnly: true }).then(scheduleRetry)
  }

  function scheduleRetry() {
    if (closing || status !== "persistent" || active !== null
      || retryTimer !== undefined || retryQueued || !hasRetryWork()) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (closing || status !== "persistent" || !hasRetryWork()) return
      if (active !== null) {
        retryQueued = true
        return
      }
      runRetry()
    }, FAILED_RETRY_MS)
    retryTimer.unref?.()
  }

  function schedule(sessionId) {
    if (status === "unavailable" || status === "closed") return
    tokens.set(sessionId, ++serial)
    dirty.add(sessionId)
    failed.delete(sessionId)
    evicting.delete(sessionId)
    evictRetry.delete(sessionId)
    if (!closing && status === "persistent") scheduleTimer()
  }

  function setOverflow(value) {
    if (value !== true || markerOverflow) return
    markerOverflow = true
    if (status === "persistent" && !closing && markerWork()) scheduleTimer()
  }

  function evict(sessionId) {
    if (status === "unavailable" || status === "closed") return
    tokens.set(sessionId, ++serial)
    dirty.delete(sessionId)
    failed.delete(sessionId)
    evicting.delete(sessionId)
    evictRetry.delete(sessionId)
    if (!canDelete || markerHandle === undefined || (!persisted.has(sessionId) && !putInFlight(sessionId))) {
      releaseIfIdle(sessionId)
      return
    }
    evicting.add(sessionId)
    if (status === "persistent" && !closing) scheduleTimer()
  }

  function canEvict(sessionId) {
    if (status === "unavailable" || status === "closed") return true
    if (sessionId === undefined) return canDelete && markerHandle !== undefined
    if (putInFlight(sessionId)) return false
    if (!persisted.has(sessionId)) return true
    return canDelete && markerHandle !== undefined
  }

  function failStorage(sessionId) {
    if (status !== "persistent") return
    status = "unavailable"
    if (timer !== undefined) clearTimeout(timer)
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    timer = undefined
    retryTimer = undefined
    autoQueued = false
    retryQueued = false
    dirty.clear()
    failed.clear()
    tokens.clear()
    evicting.clear()
    evictRetry.clear()
    durableOverflow = false
    inflight = null
    markerHandle = undefined
    const dead = domain
    domain = undefined
    table = undefined
    if (dead !== undefined) void closeQuietly(dead)
    invoke(onUnavailable, "storage-unavailable")
    if (sessionId !== undefined) invoke(onWriteFailure, sessionId, "storage-unavailable")
  }

  function pickBatch(...queues) {
    const ids = []
    for (const queue of queues) {
      for (const id of queue) {
        ids.push(id)
        if (ids.length === limits.ownersPerFlush) return ids
      }
    }
    return ids
  }

  async function writeMarker(value) {
    const handle = markerHandle
    if (handle === undefined) return "ok"
    for (let attempt = 0; attempt < limits.writeAttempts; attempt += 1) {
      try {
        const outcome = await bounded(Promise.resolve().then(() => handle.set({ ...value, ...markerFields })), limits.writeTimeoutMs)
        if (outcome === TIMEOUT || status === "unavailable" || status === "closed") return "hard"
        return "ok"
      } catch (error) {
        if (storageHardFailure(error)) return "hard"
        if (attempt + 1 < limits.writeAttempts && limits.retryBackoffMs > 0) {
          await wait(limits.retryBackoffMs)
        }
      }
    }
    return "failed"
  }

  async function putRecord(sessionId, value, token) {
    const handle = table
    if (handle === undefined) return "hard"
    inflight = { kind: "put", sessionId }
    try {
      for (let attempt = 0; attempt < limits.writeAttempts; attempt += 1) {
        if (tokens.get(sessionId) !== token) return "stale"
        try {
          const outcome = await bounded(Promise.resolve().then(() => handle.put(sessionId, value)), limits.writeTimeoutMs)
          if (outcome === TIMEOUT || status !== "persistent") return "hard"
          return "ok"
        } catch (error) {
          if (storageHardFailure(error)) return "hard"
          if (attempt + 1 < limits.writeAttempts && limits.retryBackoffMs > 0) {
            await wait(limits.retryBackoffMs)
          }
        }
      }
      return tokens.get(sessionId) === token ? "failed" : "stale"
    } finally {
      inflight = null
    }
  }

  async function deleteRecord(sessionId) {
    const handle = table
    if (handle === undefined) return "hard"
    inflight = { kind: "delete", sessionId }
    try {
      for (let attempt = 0; attempt < limits.writeAttempts; attempt += 1) {
        try {
          const outcome = await bounded(Promise.resolve().then(() => handle.delete(sessionId)), limits.writeTimeoutMs)
          if (outcome === TIMEOUT || status !== "persistent") return "hard"
          if (handle.get(sessionId) !== undefined) throw new Error("aggregate deletion not confirmed")
          return "ok"
        } catch (error) {
          if (storageHardFailure(error)) return "hard"
          if (attempt + 1 < limits.writeAttempts && limits.retryBackoffMs > 0) {
            await wait(limits.retryBackoffMs)
          }
        }
      }
      return "failed"
    } finally {
      inflight = null
    }
  }

  function markFailed(id) {
    failed.delete(id)
    failed.add(id)
  }

  async function drainBatch(options) {
    const final = options.final === true
    const retryOnly = options.retryOnly === true
    let attempted = 0
    let progressed = false
    let wroteDirty = false
    if (markerWork()) {
      attempted += 1
      const sentOverflow = markerOverflow
      const result = await writeMarker({ schema: AUTO_DECISION_SCHEMA, dirty: true, overflow: sentOverflow })
      if (result === "hard") {
        failStorage()
        return { attempted, progressed }
      }
      if (result === "ok") {
        markerWrittenOverflow = sentOverflow
        initialMarkerWritten = true
        durableOverflow = sentOverflow
        progressed = true
      }
    }
    const evictions = retryOnly ? pickBatch(evictRetry, evicting) : pickBatch(evicting, options.includeRetry ? evictRetry : [])
    for (const id of evictions) {
      if (status !== "persistent") break
      if (!persisted.has(id) || markerHandle === undefined) {
        evicting.delete(id)
        evictRetry.delete(id)
        releaseIfIdle(id)
        continue
      }
      if (!durableOverflow) continue
      attempted += 1
      const tokenBefore = tokens.get(id)
      const result = await deleteRecord(id)
      if (result === "hard") {
        failStorage()
        return { attempted, progressed }
      }
      if (result === "ok") {
        evicting.delete(id)
        evictRetry.delete(id)
        persisted.delete(id)
        progressed = true
      } else if (tokens.get(id) === tokenBefore || (!dirty.has(id) && evicting.has(id))) {
        evicting.delete(id)
        evictRetry.delete(id)
        evictRetry.add(id)
      }
      releaseIfIdle(id)
    }
    const pending = options.eligible ? dirty.values().filter(options.eligible) : dirty
    const writes = retryOnly ? pickBatch(failed) : pickBatch(pending, options.includeRetry ? failed : [])
    for (const id of writes) {
      if (status !== "persistent") break
      if (options.eligible && !options.eligible(id)) continue
      attempted += 1
      const tokenBefore = tokens.get(id)
      if (evicting.has(id) || evictRetry.has(id)) {
        invoke(onWriteFailure, id, "capacity-blocked")
        if (tokens.get(id) === tokenBefore) {
          dirty.delete(id)
          markFailed(id)
        }
        releaseIfIdle(id)
        continue
      }
      let record
      let snapshotFailed = false
      try {
        record = snapshot === undefined ? undefined : snapshot(id, final)
      } catch {
        snapshotFailed = true
      }
      if (!snapshotFailed && record === undefined) {
        if (tokens.get(id) === tokenBefore) {
          dirty.delete(id)
          failed.delete(id)
        }
        progressed = true
        releaseIfIdle(id)
        continue
      }
      if (!snapshotFailed && !persisted.has(id) && persisted.size >= limits.aggregates) {
        invoke(onWriteFailure, id, "capacity-blocked")
        if (tokens.get(id) === tokenBefore) {
          dirty.delete(id)
          markFailed(id)
        }
        releaseIfIdle(id)
        continue
      }
      if (snapshotFailed) {
        invoke(onWriteFailure, id, "write-failed")
        if (tokens.get(id) === tokenBefore) {
          dirty.delete(id)
          markFailed(id)
        } else {
          failed.delete(id)
          pruneMissingRecord(id)
        }
        releaseIfIdle(id)
        continue
      }
      const result = await putRecord(id, record, tokenBefore)
      if (result === "hard") {
        failStorage(id)
        return { attempted, progressed }
      }
      if (result === "stale") {
        failed.delete(id)
        if (!dirty.has(id)) pruneMissingRecord(id)
        releaseIfIdle(id)
        continue
      }
      if (result === "ok") {
        persisted.add(id)
        progressed = true
        if (tokens.get(id) === tokenBefore) {
          if (dirty.delete(id)) wroteDirty = true
          failed.delete(id)
        } else {
          failed.delete(id)
        }
        releaseIfIdle(id)
        continue
      }
      invoke(onWriteFailure, id, "write-failed")
      if (tokens.get(id) === tokenBefore) {
        dirty.delete(id)
        markFailed(id)
      } else {
        failed.delete(id)
        if (!dirty.has(id)) pruneMissingRecord(id)
      }
      releaseIfIdle(id)
    }
    return { attempted, progressed, wroteDirty }
  }

  function drainOnce(options) {
    if (active !== null) return active.then(() => drainOnce(options))
    const run = drainBatch(options)
    const wrapped = run.then(result => {
      if (active === wrapped) {
        active = null
        if (!closing && status === "persistent") {
          if (autoQueued) {
            autoQueued = false
            scheduleTimer()
          }
          if (retryQueued) {
            retryQueued = false
            runRetry()
          }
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

  async function openDomain(attempt) {
    if (spec !== AUTO_DECISION_DOMAIN_SPEC) return storageDomain.open(spec)
    // Per-record backends hide unsupported stamps instead of rejecting open.
    const { compatibleVersions, ...legacy } = spec
    attempt.opening = true
    const prior = await storageDomain.open({ ...legacy, version: compatibleVersions[0] })
    attempt.opening = false
    let rows, marker
    try {
      if (attempt.timedOut) return
      rows = [...prior.table(AUTO_DECISION_TABLE).entries()]
      marker = prior.global?.get()
    } finally {
      await prior.close()
    }
    if (attempt.timedOut) return
    attempt.opening = true
    const current = await storageDomain.open(spec)
    attempt.opening = false
    if (attempt.timedOut) return current // The timeout handler closes late handles.
    try {
      const table = current.table(AUTO_DECISION_TABLE)
      for (const [key, value] of rows) {
        if (!isDeepStrictEqual(parse(value), parse(table.get(key)))) throw new Error('incompatible aggregate record')
      }
      if (marker && !marker.uninitialized && !isDeepStrictEqual(parseAutoDecisionMarker(marker), parseAutoDecisionMarker(current.global?.get()))) {
        throw new Error('incompatible aggregate marker')
      }
      return current
    } catch (error) {
      await closeQuietly(current)
      throw error
    }
  }

  async function initialize() {
    let opened
    let openTimer
    const attempt = { opening: false, timedOut: false }
    try {
      const openCall = Promise.resolve().then(() => openDomain(attempt))
      let result
      try {
        result = await Promise.race([
          openCall,
          new Promise(resolve => {
            openTimer = setTimeout(() => {
              attempt.timedOut = true
              resolve(undefined)
            }, limits.openTimeoutMs)
          }),
        ])
      } finally {
        clearTimeout(openTimer)
      }
      if (attempt.timedOut) {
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
      if (options.prepare) {
        const step = async (operation, opening = false) => {
          const value = await bounded(operation, opening ? limits.openTimeoutMs : limits.writeTimeoutMs)
          if (value !== TIMEOUT) return value
          if (opening) void Promise.resolve(operation).then(closeQuietly, () => {})
          throw new Error("auxiliary migration step timed out")
        }
        markerFields = await options.prepare(opened, step)
      }
      canDelete = typeof handle.delete === "function"
      let markerAbsent = true
      let previous = { schema: AUTO_DECISION_SCHEMA, dirty: true, overflow: true }
      const global = opened?.global
      if (global !== null && global !== undefined
        && (typeof global === "object" || typeof global === "function")
        && typeof global.get === "function" && typeof global.set === "function") {
        markerHandle = global
        const rawMarker = global.get()
        previous = parseAutoDecisionMarker(rawMarker)
        markerAbsent = previous.uninitialized === true || rawMarker === null || rawMarker === undefined
      }
      const entries = []
      const seen = new Set()
      for (const entry of handle.entries()) {
        if (!Array.isArray(entry) || entry.length < 2) throw new Error("auto decision store entry is invalid")
        const [key, raw] = entry
        if (typeof key !== "string" || !GAP_KEY.test(key)) throw new Error("auto decision store key is invalid")
        if (seen.has(key)) throw new Error("auto decision store contains a duplicate key")
        seen.add(key)
        const record = parse(raw, limits)
        entries.push({ key, record })
        persisted.add(key)
      }
      if (markerAbsent && entries.length === 0) {
        previous = { schema: AUTO_DECISION_SCHEMA, dirty: false, overflow: false }
      }
      let hydrated = { dirty: [], evict: [], overflow: false }
      if (hydrate !== undefined) {
        const resultIds = hydrate(entries, { dirty: previous.dirty, overflow: previous.overflow })
        if (resultIds === false) {
          await closeQuietly(opened)
          opened = undefined
          markerHandle = undefined
          persisted.clear()
          status = "unavailable"
          invoke(onUnavailable, "storage-unavailable")
          return
        }
        hydrated = normalizeHydration(resultIds)
      }
      if (previous.overflow || hydrated.overflow) markerOverflow = true
      if (markerHandle !== undefined) {
        const sentOverflow = markerOverflow
        const written = await writeMarker({ schema: AUTO_DECISION_SCHEMA, dirty: true, overflow: sentOverflow })
        if (written !== "ok") throw new Error("auto decision storage marker is unavailable")
        markerWrittenOverflow = sentOverflow
        initialMarkerWritten = true
        durableOverflow = sentOverflow
      }
      domain = opened
      opened = undefined
      table = handle
      status = "persistent"
      for (const id of hydrated.dirty) {
        if (typeof id === "string" && id.length > 0) schedule(id)
      }
      for (const id of hydrated.evict) {
        if (typeof id === "string" && id.length > 0) evict(id)
      }
      if (dirty.size > 0 || evicting.size > 0 || markerWork()) scheduleTimer()
    } catch (error) {
      if (opened !== undefined) {
        await closeQuietly(opened)
        opened = undefined
      }
      const dead = domain
      domain = undefined
      table = undefined
      markerHandle = undefined
      if (dead !== undefined) await closeQuietly(dead)
      status = "unavailable"
      persisted.clear()
      dirty.clear()
      failed.clear()
      tokens.clear()
      evicting.clear()
      evictRetry.clear()
      durableOverflow = false
      initialMarkerWritten = false
      inflight = null
      const retryable = spec === AUTO_DECISION_DOMAIN_SPEC
        ? !attempt.timedOut && attempt.opening && ["already-open", "backend-not-found"].includes(error?.code)
        : !storageHardFailure(error) && error?.code !== "version-mismatch"
      invoke(onUnavailable, "storage-unavailable", retryable)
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
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    retryQueued = false
    let rounds = 0
    while (status === "persistent" && !closing && rounds < limits.flushRounds) {
      if (dirty.size === 0 && failed.size === 0 && evicting.size === 0 && evictRetry.size === 0 && !markerWork()) break
      const result = await drainOnce({ final: false, includeRetry: true })
      rounds += 1
      if (result.attempted === 0 || !result.progressed) break
    }
    if (status === "persistent" && !closing) {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      retryQueued = false
      scheduleRetry()
      if (hasFlushWork() && timer === undefined) scheduleTimer()
    }
  }

  function dispose() {
    if (disposePromise !== undefined) return disposePromise
    closing = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    autoQueued = false
    retryQueued = false
    disposePromise = (async () => {
      await readyPromise
      let clean = false
      if (status === "persistent") {
        const finalized = bounded((async () => {
          for (let rounds = 0; status === "persistent" && rounds < limits.flushRounds; rounds += 1) {
            if (dirty.size === 0 && failed.size === 0 && evicting.size === 0 && evictRetry.size === 0) break
            const result = await drainOnce({ final: true, includeRetry: true })
            if (result.attempted === 0 || !result.progressed) break
          }
          if (status !== "persistent" || dirty.size > 0 || failed.size > 0
            || evicting.size > 0 || evictRetry.size > 0) return false
          if (markerHandle !== undefined) {
            const written = await writeMarker({ schema: AUTO_DECISION_SCHEMA, dirty: false, overflow: markerOverflow })
            if (written !== "ok") return false
          }
          return true
        })(), limits.disposeTimeoutMs)
        clean = (await finalized) === true
      }
      const dead = domain
      domain = undefined
      table = undefined
      markerHandle = undefined
      status = "unavailable"
      const released = await closeQuietly(dead)
      if (clean && released) status = "closed"
      else invoke(onUnavailable, "storage-unavailable")
      return status === "closed"
    })()
    return disposePromise
  }

  async function clear(key) {
    await ready()
    if (status !== "persistent" || closing || !canDelete || !markerHandle) return false
    setOverflow(true)
    evict(key)
    await flush()
    return status === "persistent" && !hasPending(key) && !persisted.has(key) && table.get(key) === undefined
  }

  return {
    clear,
    status: () => status,
    unconfirmed: key => failed.has(key) || evictRetry.has(key),
    ready,
    schedule,
    flush,
    dispose,
    evict,
    canEvict,
    setOverflow,
  }
}
