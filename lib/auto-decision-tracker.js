import {
  AUTO_DECISION_SCHEMA, bucketKeyOf, compareAggregateBuckets, createAutoDecisionPersistence,
  parseDecisionStats, resolveAutoDecisionLimits, safeField, storageKeyOf,
} from "./auto-decision-store.js"
import { expirySweep, oldest } from "./usage-retention.js"

const inProcessAggregateGaps = new WeakMap()

function bridgeFor(storageDomain) {
  if (storageDomain === null || storageDomain === undefined
    || (typeof storageDomain !== "object" && typeof storageDomain !== "function")) return undefined
  let bridge = inProcessAggregateGaps.get(storageDomain)
  if (bridge === undefined) {
    bridge = { overflow: false }
    inProcessAggregateGaps.set(storageDomain, bridge)
  }
  return bridge
}

export function createAutoDecisionTracker(ctx, options = {}) {
  const { storageDomain, now = Date.now } = options
  const canPersist = typeof storageDomain?.open === "function"
  const limits = resolveAutoDecisionLimits(options.limits)
  const aggregates = new Map()
  const counted = new WeakSet()
  const cleared = new Set()
  const bridge = bridgeFor(storageDomain)
  let aggregateGap = bridge?.overflow === true
  let aggregateStore, closing, retryAt, backoff = 250, hydrated = false

  function noteAggregateGap() {
    aggregateGap = true
    if (bridge !== undefined) bridge.overflow = true
    aggregateStore?.setOverflow(true)
  }

  function merge(buckets, row) {
    const id = bucketKeyOf(row.source, row.level)
    const prior = buckets.get(id)
    if (!prior) buckets.set(id, { ...row })
    else {
      prior.count += row.count
      if (!Number.isSafeInteger(prior.count)) {
        prior.count = Number.MAX_SAFE_INTEGER
        noteAggregateGap()
      }
      prior.lastAt = Math.max(prior.lastAt, row.lastAt)
    }
  }

  function add(key, rows, legacyCounts = false) {
    let owner = aggregates.get(key)
    if (!owner) {
      owner = { buckets: new Map(), lastAt: 0, legacyCounts }
      aggregates.set(key, owner)
    }
    owner.legacyCounts ||= legacyCounts
    for (const row of rows) {
      merge(owner.buckets, row)
      owner.lastAt = Math.max(owner.lastAt, row.lastAt)
    }
    while (owner.buckets.size > limits.buckets) {
      owner.buckets.delete(oldest(owner.buckets))
      noteAggregateGap()
    }
  }

  function remove(key) {
    aggregates.delete(key)
    noteAggregateGap()
    aggregateStore?.evict(key)
  }

  const sweep = expirySweep(options, aggregates, remove, key => {
    noteAggregateGap()
    aggregateStore?.schedule(key)
  })

  function trim() {
    while (aggregates.size > limits.aggregates) {
      const key = oldest(aggregates, aggregateStore?.canEvict)
      if (key === undefined) return false
      remove(key)
    }
    return true
  }

  function noteDecision({ sessionId, decisionStats }) {
    if (closing || !safeField(sessionId) || !sessionId.trim()) return
    const stats = parseDecisionStats(decisionStats, limits)
    if (!stats || counted.has(decisionStats)) return
    counted.add(decisionStats)
    const key = storageKeyOf(sessionId)
    if (cleared.has(key)) return
    openStore()
    sweep()
    const { source, level, at } = stats
    add(key, [{ source, level, count: 1, lastAt: at }])
    if (!trim()) remove(key)
    if (aggregates.has(key)) aggregateStore?.schedule(key)
  }

  function hydrate(entries, { dirty, overflow }) {
    hydrated = true
    if (dirty || overflow) noteAggregateGap()
    for (const { key, record } of entries) {
      if (cleared.has(key)) remove(key)
      else add(key, record.buckets, record.legacyCounts)
    }
    sweep(true)
    if (!trim()) return false
    return { overflow: aggregateGap }
  }

  function snapshot(key) {
    const owner = aggregates.get(key)
    if (!owner) return
    const buckets = [...owner.buckets.values()].sort(compareAggregateBuckets).map(row => ({ ...row }))
    return { schema: AUTO_DECISION_SCHEMA, buckets, ...(owner.legacyCounts ? { legacyCounts: true } : {}) }
  }

  function openStore() {
    if (!canPersist || closing) return
    const retry = aggregateStore !== undefined
    if (retry && (aggregateStore.status() !== "unavailable" || retryAt === undefined || now() < retryAt)) return
    retryAt = undefined
    aggregateStore = createAutoDecisionPersistence({
      storageDomain, limits, hydrate, snapshot,
      onWriteFailure: noteAggregateGap,
      onUnavailable(_, retryable) {
        noteAggregateGap()
        if (!hydrated && retryable === true) {
          retryAt = now() + backoff
          backoff = Math.min(30_000, backoff * 2)
        }
      },
    })
    if (retry) {
      // The failed store discarded its pending writes.
      for (const key of aggregates.keys()) aggregateStore.schedule(key)
    }
  }

  openStore()

  function report(sessionIds) {
    sweep()
    const rows = new Map()
    let legacyCounts = false, missing = false
    for (const id of new Set(typeof sessionIds === "string" ? [sessionIds] : sessionIds)) {
      const owner = aggregates.get(storageKeyOf(id))
      if (!owner) { missing = true; continue }
      legacyCounts ||= owner.legacyCounts
      for (const row of owner.buckets.values()) merge(rows, row)
    }
    const status = aggregateStore?.status()
    const storage = status === "persistent" ? status : status === "unavailable" ? status : "memory"
    const truncated = aggregateGap && missing
    return {
      history: storage === "persistent" && !truncated ? "retained" : "live-only",
      storage, incomplete: aggregateGap || storage === "unavailable", truncated,
      ...(legacyCounts ? { legacyCounts: true } : {}),
      ...(storage === "unavailable" && !rows.size ? {} : { decisionSummary: [...rows.values()].sort(compareAggregateBuckets) }),
    }
  }

  async function readReport(ids) {
    openStore()
    await aggregateStore?.ready()
    return report(ids)
  }

  async function clear(sessionId) {
    const key = storageKeyOf(sessionId)
    cleared.add(key)
    remove(key)
    openStore()
    if (!aggregateStore) return true
    return aggregateStore.clear(key)
  }

  function dispose() {
    return closing ??= Promise.resolve(aggregateStore?.dispose()).finally(() => aggregates.clear())
  }

  return { noteDecision, report, readReport, clear, dispose }
}
