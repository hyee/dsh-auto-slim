import { randomUUID } from "node:crypto"
import {
  AUTO_DECISION_SCHEMA, SCOPES, MISSING_REQUEST_REASON,
  attemptKeyOf, compareAggregateBuckets, createAutoDecisionPersistence, isFallbackReason, parseDecisionStats,
  readRoute, reasonOf, resolveAutoDecisionLimits, rowKeyOf, safeField, storageKeyOf, taskKeyOf,
} from "./auto-decision-store.js"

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

function observedConfig(agent) {
  try {
    const header = agent.session.requestHeader()
    const route = readRoute(header?.config)
    if (route === undefined) return undefined
    const status = route.effort === undefined || header.adapterDefaults?.reasoningEffort === true
      ? "model-default" : "explicit"
    return { ...route, status }
  } catch {
    return undefined
  }
}

function phaseState() {
  return { applied: false, fallbacks: new Set(), decision: undefined }
}

function newOwner(now) {
  return { firstObservedAt: now, updatedAt: now, tasks: new Map(), attempts: new Set(),
    rows: new Map(), recent: [], matches: { matched: 0, mismatched: 0, unverified: 0 },
    truncated: false, incomplete: false }
}

function rowsFor(owner, compare) {
  return [...(owner?.rows.values() ?? [])]
    .sort((a, b) => compare(a.status, b.status) || compare(a.effort ?? "", b.effort ?? ""))
    .map(({ status, effort, requests, reasons }) => ({
      status, ...(effort === undefined ? {} : { effort }), requests,
      byReason: [...reasons].sort(([a], [b]) => compare(a, b)).map(([reason, requests]) => ({ reason, requests })),
    }))
}

export function createAutoDecisionTracker(ctx, options = {}) {
  const coverage = [...new Set(options.coverage ?? ["main"])].filter(scope => SCOPES.includes(scope))
  const covered = new Set(coverage)
  const limits = resolveAutoDecisionLimits(options.limits)
  const owners = new Map()
  const bindings = new Map()
  const epochs = new WeakMap()
  const aggregates = new Map()
  const countedDecisionStats = new WeakSet()
  const bridge = bridgeFor(options.storageDomain)
  const mountId = randomUUID()
  let nextEpoch = 0
  let closed = false
  let capacityReached = false
  let unavailable = false
  let detailedGap = false
  let aggregateGap = false
  let aggregateStore
  let closing
  const compare = (left, right) => left.localeCompare(right, "en")
  const now = () => new Date().toISOString()

  function protectedSessions() {
    const ids = new Set()
    const seen = new Set()
    for (let binding of bindings.values()) {
      while (binding !== undefined && !seen.has(binding)) {
        seen.add(binding)
        ids.add(binding.sessionId)
        binding = binding.previous
      }
    }
    return ids
  }

  function pickVictim() {
    const protectedIds = protectedSessions()
    let victimId
    let victimUpdatedAt
    for (const [sessionId, owner] of owners) {
      if (protectedIds.has(sessionId)) continue
      if (victimId === undefined || owner.updatedAt < victimUpdatedAt) {
        victimId = sessionId
        victimUpdatedAt = owner.updatedAt
      }
    }
    return victimId
  }

  function evictOwner(sessionId) {
    if (!owners.delete(sessionId)) return
    detailedGap = true
  }

  function ownerOf(sessionId) {
    let owner = owners.get(sessionId)
    if (owner === undefined) {
      if (owners.size >= limits.owners) {
        const victimId = pickVictim()
        if (victimId === undefined) {
          capacityReached = true
          detailedGap = true
          return undefined
        }
        evictOwner(victimId)
      }
      owner = newOwner(now())
      owners.set(sessionId, owner)
    }
    return owner
  }

  function changed(sessionId, owner) {
    owner.updatedAt = now()
  }

  function markIncomplete(value) {
    const sessionId = safeField(value)
    if (closed || sessionId === undefined) return
    const owner = ownerOf(sessionId)
    if (owner === undefined || owner.incomplete) return
    owner.incomplete = true
    changed(sessionId, owner)
  }

  function truncate(sessionId, owner) {
    if (owner.truncated) return
    owner.truncated = true
    changed(sessionId, owner)
  }

  function taskOf(info) {
    if (closed || !covered.has(info?.scope)) return undefined
    const sessionId = safeField(info.sessionId)
    const taskId = safeField(info.taskId)
    if (sessionId === undefined || taskId === undefined) {
      if (sessionId !== undefined) markIncomplete(sessionId)
      return undefined
    }
    const owner = ownerOf(sessionId)
    if (owner === undefined) return undefined
    const key = taskKeyOf(info.scope, taskId)
    let task = owner.tasks.get(key)
    if (task === undefined) {
      if (owner.tasks.size >= limits.tasks) {
        truncate(sessionId, owner)
        return undefined
      }
      task = { scope: info.scope, taskId, ...phaseState() }
      owner.tasks.set(key, task)
      changed(sessionId, owner)
    }
    const synthesis = info.scope === "main" && info.phase === "synthesis"
    if (synthesis && task.synthesis === undefined) {
      task.synthesis = phaseState()
      changed(sessionId, owner)
    }
    return { owner, task, phase: synthesis ? task.synthesis : task, sessionId }
  }

  function trigger(info) {
    taskOf(info)
  }

  function addFallback(entry, reason) {
    const fallbacks = entry.phase.fallbacks
    if (!isFallbackReason(reason) || fallbacks.has(reason)) return false
    if (fallbacks.size >= limits.fallbacks) {
      truncate(entry.sessionId, entry.owner)
      return false
    }
    fallbacks.add(reason)
    return true
  }

  function noteDecision(info) {
    if (!closed && info !== null && typeof info === "object" && covered.has(info.scope)) {
      const sessionId = safeField(info.sessionId)
      if (sessionId !== undefined) recordDecisionStats(sessionId, info.decisionStats)
    }
    const entry = taskOf(info)
    if (entry === undefined) return
    const added = addFallback(entry, reasonOf(info.reason))
    const decision = readRoute(info.selection)
    if (decision !== undefined) entry.phase.decision = decision
    if (added || decision !== undefined) changed(entry.sessionId, entry.owner)
  }

  function bindSession(requestSessionId, info) {
    if (safeField(requestSessionId) === undefined) return () => {}
    const entry = taskOf(info)
    if (entry === undefined) return () => {}
    if (!bindings.has(requestSessionId) && bindings.size >= limits.bindings) {
      truncate(entry.sessionId, entry.owner)
      return () => {}
    }
    const reason = reasonOf(info.reason)
    if (addFallback(entry, reason)) changed(entry.sessionId, entry.owner)
    const binding = {
      ...entry, reason, selection: readRoute(info.selection), agent: info.agent,
      synth: info.scope === "main" && info.phase === "synthesis",
      previous: bindings.get(requestSessionId), released: false,
    }
    bindings.set(requestSessionId, binding)
    return () => {
      binding.released = true
      if (bindings.get(requestSessionId) !== binding) return
      let previous = binding.previous
      while (previous?.released) previous = previous.previous
      if (previous === undefined) bindings.delete(requestSessionId)
      else bindings.set(requestSessionId, previous)
    }
  }

  function observe({ agent, frame } = {}) {
    if (closed || frame?.type !== "start") return
    const requestSessionId = safeField(agent?.session?.id)
    const binding = bindings.get(requestSessionId)
    if (binding === undefined || (binding.agent !== undefined && binding.agent !== agent)) return
    const { owner, phase, task, selection, sessionId } = binding
    const attemptId = safeField(frame.attemptId)
    const { turn, step } = frame
    if (attemptId === undefined || !Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || turn < 0 || step < 0) {
      markIncomplete(sessionId)
      return
    }
    let epoch = epochs.get(agent)
    if (epoch === undefined) {
      epoch = `${mountId}:${++nextEpoch}`
      epochs.set(agent, epoch)
    }
    const key = attemptKeyOf(requestSessionId, turn, step, attemptId, epoch)
    if (owner.attempts.has(key)) return
    if (owner.attempts.size >= limits.attempts || key.length > limits.attemptKeyChars) {
      truncate(sessionId, owner)
      return
    }
    const actual = observedConfig(agent)
    const status = actual?.status ?? "unconfirmed"
    const effort = status === "explicit" ? actual.effort : undefined
    const adapterEffort = status === "model-default" ? actual.effort : undefined
    const matches = actual === undefined || selection === undefined ? "unverified"
      : selection.provider === actual.provider && selection.model === actual.model
        && (selection.effort === undefined ? status === "model-default"
          : status === "explicit" && selection.effort === actual.effort) ? "matched" : "mismatched"
    const reason = actual === undefined ? MISSING_REQUEST_REASON : matches === "mismatched" ? "selection-mismatch" : binding.reason
    const rowKey = rowKeyOf(status, effort)
    let row = owner.rows.get(rowKey)
    if ((row === undefined && owner.rows.size >= limits.rows)
      || (row !== undefined && !row.reasons.has(reason) && row.reasons.size >= limits.fallbacks)) {
      truncate(sessionId, owner)
      return
    }
    if (row === undefined) {
      row = { status, effort, requests: 0, reasons: new Map() }
      owner.rows.set(rowKey, row)
    }
    if (actual !== undefined) phase.applied = true
    if (matches === "mismatched") addFallback(binding, reason)
    owner.attempts.add(key)
    owner.matches[matches] += 1
    row.requests += 1
    row.reasons.set(reason, (row.reasons.get(reason) ?? 0) + 1)
    owner.recent.push({ scope: task.scope, taskId: task.taskId, requestSessionId, attemptId, epoch, turn, step, status, reason,
      ...(binding.synth ? { phase: "synthesis" } : {}),
      ...(actual === undefined ? {} : { provider: actual.provider, model: actual.model }),
      ...(effort === undefined ? {} : { effort }),
      ...(adapterEffort === undefined ? {} : { adapterEffort }) })
    if (owner.recent.length > limits.recent) {
      owner.recent.shift()
      truncate(sessionId, owner)
    }
    changed(sessionId, owner)
  }

  function bucketKey(source, level) {
    return `${source}\u0000${level === null ? "" : level}`
  }

  function newAggregateEntry() {
    return { buckets: new Map(), lastAt: 0 }
  }

  function noteAggregateGap() {
    aggregateGap = true
    if (bridge !== undefined) bridge.overflow = true
    aggregateStore?.setOverflow(true)
  }

  function trimAggregateBuckets(entry) {
    while (entry.buckets.size > limits.buckets) {
      let victimKey
      let victim
      for (const [key, bucket] of entry.buckets) {
        if (victim === undefined || bucket.lastAt < victim.lastAt
          || (bucket.lastAt === victim.lastAt && key < victimKey)) {
          victimKey = key
          victim = bucket
        }
      }
      entry.buckets.delete(victimKey)
    }
  }

  function addAggregateSample(entry, stats) {
    const key = bucketKey(stats.source, stats.level)
    let bucket = entry.buckets.get(key)
    let overflow = false
    if (bucket === undefined) {
      bucket = { source: stats.source, level: stats.level, count: 0, totalMs: 0, lastAt: stats.at }
      entry.buckets.set(key, bucket)
    }
    if (bucket.count < Number.MAX_SAFE_INTEGER) bucket.count += 1
    else overflow = true
    if (stats.durationMs <= Number.MAX_SAFE_INTEGER - bucket.totalMs) bucket.totalMs += stats.durationMs
    else {
      bucket.totalMs = Number.MAX_SAFE_INTEGER
      overflow = true
    }
    if (stats.at > bucket.lastAt) bucket.lastAt = stats.at
    if (stats.at > entry.lastAt) entry.lastAt = stats.at
    if (entry.buckets.size > limits.buckets) {
      trimAggregateBuckets(entry)
      overflow = true
    }
    if (overflow) noteAggregateGap()
  }

  function mergeAggregateRecord(key, record) {
    let entry = aggregates.get(key)
    if (entry === undefined) {
      entry = newAggregateEntry()
      aggregates.set(key, entry)
    }
    let overflow = false
    for (const item of record.buckets) {
      const bkey = bucketKey(item.source, item.level)
      let bucket = entry.buckets.get(bkey)
      if (bucket === undefined) {
        bucket = { source: item.source, level: item.level, count: 0, totalMs: 0, lastAt: 0 }
        entry.buckets.set(bkey, bucket)
      }
      if (bucket.count <= Number.MAX_SAFE_INTEGER - item.count) bucket.count += item.count
      else {
        bucket.count = Number.MAX_SAFE_INTEGER
        overflow = true
      }
      if (bucket.totalMs <= Number.MAX_SAFE_INTEGER - item.totalMs) bucket.totalMs += item.totalMs
      else {
        bucket.totalMs = Number.MAX_SAFE_INTEGER
        overflow = true
      }
      if (item.lastAt > bucket.lastAt) bucket.lastAt = item.lastAt
      if (item.lastAt > entry.lastAt) entry.lastAt = item.lastAt
    }
    if (entry.buckets.size > limits.buckets) {
      trimAggregateBuckets(entry)
      overflow = true
    }
    if (overflow) noteAggregateGap()
  }

  function pickOldestEvictableAggregate() {
    let victim
    let victimAt
    for (const [key, entry] of aggregates) {
      if (aggregateStore !== undefined && !aggregateStore.canEvict(key)) continue
      if (victim === undefined || entry.lastAt < victimAt || (entry.lastAt === victimAt && key < victim)) {
        victim = key
        victimAt = entry.lastAt
      }
    }
    return victim
  }

  function dropAggregateKey(key) {
    aggregates.delete(key)
    noteAggregateGap()
    aggregateStore?.evict(key)
  }

  function recordAggregateSample(sessionId, stats) {
    const key = storageKeyOf(sessionId)
    const existing = aggregates.get(key)
    if (existing === undefined && aggregates.size >= limits.aggregates
      && pickOldestEvictableAggregate() === undefined) {
      noteAggregateGap()
      return
    }
    let entry = existing
    if (entry === undefined) {
      entry = newAggregateEntry()
      aggregates.set(key, entry)
    }
    addAggregateSample(entry, stats)
    while (aggregates.size > limits.aggregates) {
      const victim = pickOldestEvictableAggregate()
      if (victim === undefined) {
        if (aggregates.has(key)) aggregates.delete(key)
        noteAggregateGap()
        break
      }
      dropAggregateKey(victim)
    }
    if (aggregates.has(key)) aggregateStore?.schedule(key)
  }

  function hydrateAggregates(entries, context = {}) {
    if (context?.overflow === true || context?.dirty === true) aggregateGap = true
    if (bridge?.overflow === true) aggregateGap = true
    const persistedKeys = new Set()
    for (const entry of entries) {
      persistedKeys.add(entry.key)
      mergeAggregateRecord(entry.key, entry.record)
    }
    const evict = []
    while (aggregates.size > limits.aggregates) {
      const victim = pickOldestEvictableAggregate()
      if (victim === undefined) {
        aggregates.clear()
        return false
      }
      aggregates.delete(victim)
      if (persistedKeys.has(victim)) evict.push(victim)
      noteAggregateGap()
    }
    if (aggregateGap) {
      if (bridge !== undefined) bridge.overflow = true
      aggregateStore?.setOverflow(true)
    }
    return { dirty: [], evict, overflow: aggregateGap }
  }

  function snapshotAggregate(key) {
    const entry = aggregates.get(key)
    if (entry === undefined) return undefined
    const buckets = [...entry.buckets.values()].sort(compareAggregateBuckets).map(bucket => ({
      source: bucket.source, level: bucket.level, count: bucket.count, totalMs: bucket.totalMs, lastAt: bucket.lastAt,
    }))
    return { schema: AUTO_DECISION_SCHEMA, buckets }
  }

  function recordDecisionStats(sessionId, raw) {
    if (raw === null || (typeof raw !== "object" && typeof raw !== "function")) return
    if (countedDecisionStats.has(raw)) return
    let stats
    try {
      stats = parseDecisionStats(raw, limits)
    } catch {
      return
    }
    if (stats === undefined) return
    countedDecisionStats.add(raw)
    recordAggregateSample(sessionId, stats)
  }

  function aggregateSummary(sessionId) {
    if (typeof sessionId !== "string") return []
    const entry = aggregates.get(storageKeyOf(sessionId))
    if (entry === undefined) return []
    return [...entry.buckets.values()].sort(compareAggregateBuckets).map(bucket => ({
      source: bucket.source, level: bucket.level, count: bucket.count, totalMs: bucket.totalMs, lastAt: bucket.lastAt,
    }))
  }

  const off = ctx.on("agent/assistant-stream", payload => {
    try { observe(payload) } catch {}
  })

  if (typeof options.storageDomain?.open === "function") {
    aggregateStore = createAutoDecisionPersistence({
      storageDomain: options.storageDomain, limits, hydrate: hydrateAggregates, snapshot: snapshotAggregate,
      onWriteFailure() {
        noteAggregateGap()
      },
      onUnavailable() {
        unavailable = true
        noteAggregateGap()
      },
    })
  }

  function report(sessionId) {
    const owner = owners.get(sessionId)
    const logicalTasks = owner?.tasks.size ?? 0
    let applied = 0
    let fallbacks = 0
    const fallbackReasons = new Map()
    const decisionLevels = new Map()
    const synthesisLevels = new Map()
    const countLevel = (levels, decision) => {
      if (decision === undefined) return
      const effort = decision.effort ?? null
      levels.set(effort, (levels.get(effort) ?? 0) + 1)
    }
    for (const task of owner?.tasks.values() ?? []) {
      countLevel(decisionLevels, task.decision)
      countLevel(synthesisLevels, task.synthesis?.decision)
      if (task.applied || task.synthesis?.applied) applied += 1
      const reasons = new Set([...task.fallbacks, ...(task.synthesis?.fallbacks ?? [])])
      if (reasons.size > 0) fallbacks += 1
      for (const reason of reasons) fallbackReasons.set(reason, (fallbackReasons.get(reason) ?? 0) + 1)
    }
    const levels = counts => [...counts].sort(([a], [b]) => a === null ? 1 : b === null ? -1 : compare(a, b))
      .map(([effort, tasks]) => effort === null ? { status: "model-default", tasks } : { status: "explicit", effort, tasks })
    const storage = unavailable ? "unavailable" : aggregateStore?.status() === "persistent" ? "persistent" : "memory"
    const aggregateEntry = typeof sessionId === "string" ? aggregates.get(storageKeyOf(sessionId)) : undefined
    const unknownAggregate = aggregateGap && aggregateEntry === undefined
    const truncated = owner?.truncated === true || (owner === undefined && (capacityReached || detailedGap)) || unknownAggregate
    return {
      history: storage === "persistent" && !unknownAggregate ? "retained" : "live-only",
      storage, coverage: coverage.slice(),
      ...(owner === undefined ? {} : { coverageSince: owner.firstObservedAt }),
      incomplete: unavailable || aggregateGap || truncated || owner?.incomplete === true,
      logicalTasks, applied, unconfirmed: logicalTasks - applied, fallbacks,
      byFallback: [...fallbackReasons].sort(([a], [b]) => compare(a, b)).map(([reason, tasks]) => ({ reason, tasks })),
      byDecisionEffort: levels(decisionLevels), bySynthesisEffort: levels(synthesisLevels),
      requests: owner?.attempts.size ?? 0,
      matchedRequests: owner?.matches.matched ?? 0, mismatchedRequests: owner?.matches.mismatched ?? 0,
      unverifiedRequests: owner?.matches.unverified ?? 0, byEffort: rowsFor(owner, compare),
      recentRequests: owner?.recent.map(({ epoch: _epoch, ...row }) => row) ?? [], truncated,
      decisionSummary: aggregateSummary(sessionId),
    }
  }

  async function readReport(sessionId) {
    await aggregateStore?.ready()
    return report(sessionId)
  }

  function dispose() {
    if (closing !== undefined) return closing
    for (let binding of bindings.values()) {
      while (binding !== undefined) {
        if (!binding.released) markIncomplete(binding.sessionId)
        binding = binding.previous
      }
    }
    closed = true
    bindings.clear()
    try { if (typeof off === "function") off() } catch {}
    closing = Promise.resolve(aggregateStore?.dispose()).finally(() => owners.clear())
    return closing
  }

  return { trigger, noteDecision, bindSession, markIncomplete, report, readReport, dispose }
}
