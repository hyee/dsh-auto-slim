import { randomUUID } from "node:crypto"
import {
  AUTO_DECISION_SCHEMA, SCOPES, MISSING_REQUEST_REASON,
  attemptKeyOf, createAutoDecisionPersistence, isFallbackReason, readRoute,
  reasonOf, resolveAutoDecisionLimits, rowKeyOf, safeField, taskKeyOf,
} from "./auto-decision-store.js"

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

function phaseFromRecord(record) {
  return { applied: record.applied, fallbacks: new Set(record.fallbacks), decision: record.decision }
}

function phaseRecord(state) {
  return { applied: state.applied, fallbacks: [...state.fallbacks],
    ...(state.decision === undefined ? {} : { decision: { ...state.decision } }) }
}

function mergePhase(current, saved) {
  current.applied ||= saved.applied
  current.decision ??= saved.decision
  for (const reason of saved.fallbacks) current.fallbacks.add(reason)
}

function phaseFits(current, saved, limit) {
  return current === undefined || saved === undefined
    || new Set([...current.fallbacks, ...saved.fallbacks]).size <= limit
}

function newOwner(now) {
  return { firstObservedAt: now, updatedAt: now, tasks: new Map(), attempts: new Set(),
    rows: new Map(), recent: [], matches: { matched: 0, mismatched: 0, unverified: 0 },
    truncated: false, incomplete: false }
}

function rowFromRecord(row) {
  return { status: row.status, effort: row.effort, requests: row.requests,
    reasons: new Map(row.byReason.map(({ reason, requests }) => [reason, requests])) }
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
  const mountId = randomUUID()
  let nextEpoch = 0
  let closed = false
  let capacityReached = false
  let unavailable = false
  let store
  let closing
  const compare = (left, right) => left.localeCompare(right, "en")
  const now = () => new Date().toISOString()

  function ownerOf(sessionId) {
    let owner = owners.get(sessionId)
    if (owner === undefined) {
      if (owners.size >= limits.owners) {
        capacityReached = true
        return undefined
      }
      owner = newOwner(now())
      owners.set(sessionId, owner)
    }
    return owner
  }

  function changed(sessionId, owner) {
    owner.updatedAt = now()
    store?.schedule(sessionId)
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
    if (owner.recent.length > limits.recent) owner.recent.shift()
    changed(sessionId, owner)
  }

  function snapshot(sessionId, clean) {
    const owner = owners.get(sessionId)
    if (owner === undefined) return undefined
    return { schema: AUTO_DECISION_SCHEMA, sessionId, firstObservedAt: owner.firstObservedAt,
      updatedAt: owner.updatedAt, clean, incomplete: owner.incomplete, truncated: owner.truncated,
      attempts: [...owner.attempts], rows: rowsFor(owner, compare), matches: { ...owner.matches },
      recent: owner.recent.slice(), tasks: [...owner.tasks.values()].map(task => ({
        scope: task.scope, taskId: task.taskId, ...phaseRecord(task),
        ...(task.synthesis === undefined ? {} : { synthesis: phaseRecord(task.synthesis) }),
      })) }
  }

  function hydrate(records) {
    if (new Set([...owners.keys(), ...records.map(record => record.sessionId)]).size > limits.owners) return false
    for (const saved of records) {
      const owner = owners.get(saved.sessionId)
      if (owner === undefined) continue
      const newTasks = saved.tasks.filter(task => !owner.tasks.has(taskKeyOf(task.scope, task.taskId))).length
      const newRows = saved.rows.filter(row => !owner.rows.has(rowKeyOf(row.status, row.effort))).length
      if (owner.tasks.size + newTasks > limits.tasks || owner.rows.size + newRows > limits.rows
        || owner.attempts.size + saved.attempts.length > limits.attempts
        || saved.attempts.some(key => owner.attempts.has(key))) return false
      for (const item of saved.tasks) {
        const current = owner.tasks.get(taskKeyOf(item.scope, item.taskId))
        if (!phaseFits(current, item, limits.fallbacks) || !phaseFits(current?.synthesis, item.synthesis, limits.fallbacks)) return false
      }
      for (const item of saved.rows) {
        const current = owner.rows.get(rowKeyOf(item.status, item.effort))
        if (current !== undefined && new Set([...current.reasons.keys(), ...item.byReason.map(entry => entry.reason)]).size > limits.fallbacks) {
          return false
        }
      }
    }
    const dirty = new Set(owners.keys())
    for (const saved of records) {
      const { sessionId } = saved
      const owner = ownerOf(sessionId)
      owner.firstObservedAt = saved.firstObservedAt
      if (saved.updatedAt > owner.updatedAt || !dirty.has(sessionId)) owner.updatedAt = saved.updatedAt
      owner.incomplete ||= saved.incomplete || !saved.clean
      owner.truncated ||= saved.truncated
      for (const item of saved.tasks) {
        const key = taskKeyOf(item.scope, item.taskId)
        const current = owner.tasks.get(key)
        if (current === undefined) {
          owner.tasks.set(key, { scope: item.scope, taskId: item.taskId, ...phaseFromRecord(item),
            ...(item.synthesis === undefined ? {} : { synthesis: phaseFromRecord(item.synthesis) }) })
        } else {
          mergePhase(current, item)
          if (item.synthesis !== undefined) {
            current.synthesis ??= phaseState()
            mergePhase(current.synthesis, item.synthesis)
          }
        }
      }
      for (const attempt of saved.attempts) owner.attempts.add(attempt)
      for (const key of Object.keys(owner.matches)) owner.matches[key] += saved.matches[key]
      for (const item of saved.rows) {
        const key = rowKeyOf(item.status, item.effort)
        const current = owner.rows.get(key)
        if (current === undefined) owner.rows.set(key, rowFromRecord(item))
        else {
          current.requests += item.requests
          for (const { reason, requests } of item.byReason) {
            current.reasons.set(reason, (current.reasons.get(reason) ?? 0) + requests)
          }
        }
      }
      owner.recent = [...saved.recent, ...owner.recent].slice(-limits.recent)
    }
    return [...dirty]
  }

  const off = ctx.on("agent/assistant-stream", payload => {
    try { observe(payload) } catch {}
  })

  if (typeof options.storageDomain?.open === "function") {
    store = createAutoDecisionPersistence({ storageDomain: options.storageDomain, limits, hydrate, snapshot,
      onWriteFailure(sessionId) {
        const owner = owners.get(sessionId)
        if (owner !== undefined) owner.incomplete = true
      },
      onUnavailable() { unavailable = true },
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
    const storage = unavailable ? "unavailable" : store?.status() === "persistent" ? "persistent" : "memory"
    const truncated = owner?.truncated === true || (owner === undefined && capacityReached)
    return {
      history: storage === "persistent" ? "retained" : "live-only", storage, coverage: coverage.slice(),
      ...(owner === undefined ? {} : { coverageSince: owner.firstObservedAt }),
      incomplete: unavailable || truncated || owner?.incomplete === true,
      logicalTasks, applied, unconfirmed: logicalTasks - applied, fallbacks,
      byFallback: [...fallbackReasons].sort(([a], [b]) => compare(a, b)).map(([reason, tasks]) => ({ reason, tasks })),
      byDecisionEffort: levels(decisionLevels), bySynthesisEffort: levels(synthesisLevels),
      requests: owner?.attempts.size ?? 0,
      matchedRequests: owner?.matches.matched ?? 0, mismatchedRequests: owner?.matches.mismatched ?? 0,
      unverifiedRequests: owner?.matches.unverified ?? 0, byEffort: rowsFor(owner, compare),
      recentRequests: owner?.recent.map(({ epoch: _epoch, ...row }) => row) ?? [], truncated,
    }
  }

  async function readReport(sessionId) {
    await store?.ready()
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
    closing = Promise.resolve(store?.dispose()).finally(() => owners.clear())
    return closing
  }
  return { trigger, noteDecision, bindSession, markIncomplete, report, readReport, dispose }
}
