import { createAutoDecisionPersistence, resolveAutoDecisionLimits, storageKeyOf } from './auto-decision-store.js'
import { activity, expirySweep, oldest } from './usage-retention.js'
import { isAuxiliaryUsageKind, migrateAuxiliary } from './usage-migration.js'

export { isAuxiliaryUsageKind }
export const AUXILIARY_USAGE_DOMAIN = 'dsh_auto_slim_aux_aggregates'

function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function emptyAccumulator() {
  return {
    inputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    reasoningReportedCalls: 0,
    cacheReadReportedCalls: 0,
    cacheWriteReportedCalls: 0,
    cacheHitRateReportedCalls: 0,
    cacheHitReadTokens: 0,
    cacheHitPromptTokens: 0,
    calls: 0,
  }
}

export function addCall(target, values) {
  target.inputTokens += values.inputTokens
  target.cacheRead += values.cacheRead
  target.cacheWrite += values.cacheWrite
  target.outputTokens += values.outputTokens
  if (values.reasoningReported) {
    target.reasoningTokens += values.reasoningTokens
    target.reasoningReportedCalls += 1
  }
  if (values.cacheReadReported) target.cacheReadReportedCalls += 1
  if (values.cacheWriteReported) target.cacheWriteReportedCalls += 1
  if (values.cacheReadReported) {
    target.cacheHitRateReportedCalls += 1
    target.cacheHitReadTokens += values.cacheRead
    target.cacheHitPromptTokens += values.inputTokens + values.cacheRead + values.cacheWrite
  }
  target.calls += 1
}

export function addBucket(target, source) {
  target.inputTokens += source.inputTokens
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
  target.outputTokens += source.outputTokens
  target.reasoningTokens += source.reasoningTokens
  target.reasoningReportedCalls += source.reasoningReportedCalls
  target.cacheReadReportedCalls += source.cacheReadReportedCalls
  target.cacheWriteReportedCalls += source.cacheWriteReportedCalls
  target.cacheHitRateReportedCalls += source.cacheHitRateReportedCalls
  target.cacheHitReadTokens += source.cacheHitReadTokens
  target.cacheHitPromptTokens += source.cacheHitPromptTokens
  target.calls += source.calls
}

export function finalizeBucket(acc) {
  const inputTokens = acc.inputTokens
  const cacheRead = acc.cacheRead
  const cacheWrite = acc.cacheWrite
  const outputTokens = acc.outputTokens
  const promptTokens = inputTokens + cacheRead + cacheWrite
  const calls = acc.calls
  return {
    inputTokens,
    cacheRead,
    cacheWrite,
    outputTokens,
    reasoningTokens: acc.reasoningTokens,
    reasoningReportedCalls: acc.reasoningReportedCalls,
    cacheReadReportedCalls: acc.cacheReadReportedCalls,
    cacheWriteReportedCalls: acc.cacheWriteReportedCalls,
    cacheHitRateReportedCalls: acc.cacheHitRateReportedCalls,
    totalTokens: promptTokens + outputTokens,
    cacheHitRate: acc.cacheHitPromptTokens > 0 ? acc.cacheHitReadTokens / acc.cacheHitPromptTokens : null,
    calls,
    promptTokens,
    cacheHitRateComplete: acc.cacheHitRateReportedCalls === calls && acc.cacheWriteReportedCalls === calls && acc.cacheHitPromptTokens > 0,
    reasoningComplete: calls > 0 && acc.reasoningReportedCalls === calls,
  }
}

export function readUsage(raw) {
  if (raw === undefined || raw === null) return { kind: 'none' }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'invalid' }
  let inputTokens
  let outputTokens
  let cacheReadTokens
  let cacheWriteTokens
  let reasoningTokens
  try {
    inputTokens = raw.inputTokens
    outputTokens = raw.outputTokens
    cacheReadTokens = raw.cacheReadTokens
    cacheWriteTokens = raw.cacheWriteTokens
    reasoningTokens = raw.reasoningTokens
  } catch {
    return { kind: 'invalid' }
  }
  if (!isCount(inputTokens) || !isCount(outputTokens)) return { kind: 'invalid' }
  const cacheRead = cacheReadTokens === undefined ? 0 : cacheReadTokens
  const cacheWrite = cacheWriteTokens === undefined ? 0 : cacheWriteTokens
  if (!isCount(cacheRead) || !isCount(cacheWrite)) return { kind: 'invalid' }
  const cacheReadReported = cacheReadTokens !== undefined
  const cacheWriteReported = cacheWriteTokens !== undefined
  const reasoningReported = isCount(reasoningTokens)
  const value = {
    inputTokens,
    cacheRead,
    cacheWrite,
    outputTokens,
    reasoningTokens: reasoningReported ? reasoningTokens : 0,
    reasoningReported,
    cacheReadReported,
    cacheWriteReported,
  }
  return {
    kind: 'ok',
    value,
    total: inputTokens + cacheRead + cacheWrite + outputTokens,
  }
}

function newRow(kind) {
  return { kind, ...emptyAccumulator(), pending: 0, unreported: 0, timedCalls: 0, totalDurationMs: 0, invalid: false }
}

function addRow(row, other) {
  addBucket(row, other)
  row.pending += other.pending
  row.unreported += other.unreported
  row.totalDurationMs += other.totalDurationMs
  row.timedCalls += other.timedCalls
  row.invalid ||= other.invalid
}

function settle(row, parsed, durationMs) {
  if (parsed.kind === 'ok' && Number.isFinite(parsed.total)) addCall(row, parsed.value)
  else {
    row.unreported++
    if (parsed.kind !== 'none') row.invalid = true
  }
  if (isCount(durationMs) && Number.isFinite(row.totalDurationMs + durationMs)) {
    row.totalDurationMs += durationMs
    row.timedCalls++
  }
}

function fold(owner, record, baseline) {
  const { kind, status } = record
  if (!owner.buckets.has(kind)) owner.buckets.set(kind, { ...newRow(kind), migratedAt: baseline })
  const row = owner.buckets.get(kind)
  if (status === 'pending') row.pending++
  else settle(row, status === 'invalid' ? { kind: 'invalid' } : readUsage(record.usage))
}

function snapshot(owner) {
  const buckets = [...owner.buckets.values()].sort((a, b) => a.kind.localeCompare(b.kind)).map(row => ({ ...row }))
  return { schema: 2, buckets }
}

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
}

function parseRecord(value) {
  if (value?.schema !== 2 || !Array.isArray(value.buckets) || value.buckets.length > 2) throw new TypeError('invalid auxiliary record')
  const seen = new Set()
  const buckets = value.buckets.map(raw => {
    if (!isAuxiliaryUsageKind(raw?.kind) || seen.has(raw.kind)) throw new TypeError('invalid auxiliary kind')
    seen.add(raw.kind)
    const row = newRow(raw.kind)
    for (const field of Object.keys(row)) {
      if (typeof row[field] !== 'number') continue
      const n = raw[field]
      if (!isCount(n) || (/(?:Calls|calls|unreported|pending)$/.test(field) && !Number.isSafeInteger(n))) throw new TypeError('invalid counter')
      row[field] = n
    }
    if (typeof raw.invalid !== 'boolean' || !Number.isSafeInteger(row.calls + row.unreported + row.pending)
      || row.timedCalls > row.calls + row.unreported || (!row.timedCalls && row.totalDurationMs !== 0)
      || row.cacheReadReportedCalls > row.calls || row.cacheWriteReportedCalls > row.calls
      || row.reasoningReportedCalls > row.calls || row.cacheHitRateReportedCalls !== row.cacheReadReportedCalls
      || row.cacheHitReadTokens !== row.cacheRead || row.cacheHitPromptTokens < row.cacheHitReadTokens
      || !Number.isFinite(finalizeBucket(row).totalTokens)) throw new TypeError('invalid coverage')
    row.invalid = raw.invalid
    const field = raw.lastAt === undefined ? 'migratedAt' : 'lastAt'
    if (!validTime(raw[field])) throw new TypeError('invalid activity time')
    row[field] = raw[field]
    return row
  })
  return { schema: 2, buckets }
}

function parseMarker(value) {
  if (value?.schema !== 2 || typeof value.complete !== 'boolean' || typeof value.dirty !== 'boolean'
    || typeof value.overflow !== 'boolean' || ((value.complete || value.baseline !== undefined) && !validTime(value.baseline))) {
    throw new TypeError('invalid auxiliary migration marker')
  }
  return value
}

function schema(parse) {
  return { parse, safeParse(value) {
    try { return { success: true, data: parse(value) } } catch (error) { return { success: false, error } }
  } }
}

const domainSpec = {
  name: AUXILIARY_USAGE_DOMAIN, version: 2, layout: 'per-record',
  global: { schema: schema(parseMarker), initial: { schema: 2, complete: false, dirty: true, overflow: false } },
  tables: { owners: { valueSchema: schema(parseRecord) } },
}

export function createAuxiliaryUsageStore(facility, options = {}) {
  const { now = Date.now } = options
  const limits = resolveAutoDecisionLimits(options.limits)
  const owners = new Map()
  const cleared = new Set()
  const flights = new WeakMap()
  const finished = new WeakSet()
  let persistence, closing, incomplete = false, truncated = false, retryAt = 0, backoff = 250

  function gap() {
    incomplete = true
    persistence?.setOverflow(true)
  }

  function remove(key) {
    owners.delete(key)
    truncated = true
    gap()
    persistence?.evict(key)
  }

  const sweep = expirySweep(options, owners, remove, key => {
    truncated = true
    gap()
    persistence?.schedule(key)
  })

  function trim() {
    while (owners.size > limits.aggregates) {
      const key = oldest(owners, id => !owners.get(id).active && (persistence?.canEvict(id) ?? true))
      if (key === undefined) return false
      remove(key)
    }
    return true
  }

  function open() {
    if (facility === undefined || closing || (persistence && (persistence.status() !== 'unavailable' || now() < retryAt))) return
    retryAt = Infinity
    let hydrated = false
    persistence = createAutoDecisionPersistence({
      storageDomain: facility, domainSpec, limits, parseRecord,
      prepare: (domain, step) => migrateAuxiliary(facility, domain, { now, limit: limits.aggregates, fold, snapshot, step }),
      hydrate(entries, marker) {
        hydrated = true
        if (marker.overflow || marker.dirty) { truncated = true; gap() }
        const dirty = [...owners.keys()]
        for (const { key, record } of entries) {
          if (cleared.has(key)) { remove(key); continue }
          if (!owners.has(key)) owners.set(key, { buckets: new Map(), lastAt: 0 })
          const owner = owners.get(key)
          for (const row of record.buckets) {
            const live = owner.buckets.get(row.kind)
            if (!live) owner.buckets.set(row.kind, { ...row })
            else {
              addRow(live, row)
              live.lastAt = Math.max(live.lastAt, row.lastAt ?? 0)
            }
            owner.lastAt = Math.max(owner.lastAt, activity(row))
            if (row.pending) gap()
          }
        }
        sweep(true)
        if (!trim()) return false
        return { dirty: dirty.filter(key => owners.has(key)), overflow: incomplete }
      },
      snapshot: key => owners.has(key) ? snapshot(owners.get(key)) : undefined,
      onWriteFailure: gap,
      onUnavailable(_, retryable) {
        gap()
        if (!hydrated && retryable) {
          retryAt = now() + backoff
          backoff = Math.min(30_000, backoff * 2)
        }
      },
    })
  }

  function record(info, parsed) {
    const { sessionId, kind, phase, flight, durationMs } = info
    if (!isAuxiliaryUsageKind(kind) || typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 512)
      throw new TypeError('invalid auxiliary owner or kind')
    if (phase !== undefined && !['started', 'settled'].includes(phase)) throw new TypeError('invalid auxiliary phase')
    const token = flight ?? info
    if (!token || typeof token !== 'object') throw new TypeError('invalid auxiliary flight')
    const key = storageKeyOf(sessionId)
    if (closing || cleared.has(key) || finished.has(token)) return false
    open()
    sweep()
    let owner = owners.get(key)
    let row = owner?.buckets.get(kind)
    if (phase === 'settled') {
      if (!row || flights.get(token) !== row) return false
      flights.delete(token)
      row.pending--
      owner.active--
    } else if (flights.has(token)) return false
    if (!owner) {
      owner = { buckets: new Map(), lastAt: 0 }
      owners.set(key, owner)
    }
    if (!row) {
      row = newRow(kind)
      owner.buckets.set(kind, row)
    }
    if (phase === 'started') {
      flights.set(token, row)
      owner.active = (owner.active ?? 0) + 1
      row.pending++
    } else {
      finished.add(token)
      settle(row, parsed, durationMs)
    }
    row.lastAt = Math.max(row.lastAt ?? 0, now())
    delete row.migratedAt
    owner.lastAt = Math.max(owner.lastAt, row.lastAt)
    if (owners.size > limits.aggregates && !trim()) remove(key)
    if (!owners.has(key)) return false
    persistence?.schedule(key)
    return true
  }

  async function read(sessionIds, root) {
    open()
    await persistence?.ready()
    sweep()
    const storage = persistence?.status() ?? 'memory'
    let unreconciled = 0
    const sums = new Map()
    let invalid = false
    for (const id of new Set(sessionIds)) {
      const key = storageKeyOf(id)
      const owner = owners.get(key)
      if (persistence?.unconfirmed(key)) unreconciled++
      if (!owner) continue
      for (const row of owner.buckets.values()) {
        if (!sums.has(row.kind)) sums.set(row.kind, newRow(row.kind))
        addRow(sums.get(row.kind), row)
        invalid ||= row.invalid
      }
    }
    const finish = buckets => [...buckets.values()].sort((a, b) => a.kind.localeCompare(b.kind))
      .map(row => ({ kind: row.kind, label: row.kind, ...finalizeBucket(row), unreported: row.unreported,
        pending: row.pending, totalDurationMs: row.totalDurationMs, timedCalls: row.timedCalls }))
    const local = owners.get(storageKeyOf(root))
    return { invalid, auxiliaryCalls: { history: 'untraceable', storage, unreconciled,
      incomplete, truncated, byKind: finish(sums), rootByKind: local ? finish(local.buckets) : [] } }
  }

  async function clear(sessionId) {
    open()
    const key = storageKeyOf(sessionId)
    cleared.add(key)
    remove(key)
    return persistence ? persistence.clear(key) : true
  }

  function close() {
    return closing ??= Promise.resolve(persistence?.dispose()).finally(() => owners.clear())
  }

  return { record, snapshot: read, clear, close, flush: async () => persistence?.flush() }
}
