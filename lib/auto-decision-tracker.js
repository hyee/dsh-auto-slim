/** Bounded, live-only Auto decisions and real host request evidence. */
const SCOPES = new Set(["main", "delegation", "council"])
const SUCCESS = new Set(["local", "judge", "follow-up-reused", "judge-follow-up-reused"])
const FALLBACK = new Set([
  "local-no-efforts", "local-unclassified", "local-unsupported", "follow-up-default",
  "judge-incompatible", "target-rejected", "decision-failed", "selection-failed",
  "selection-mismatch",
  ...["timeout", "invalid-output", "no-stream", "incomplete", "invalid-finish",
    "request-failed", "judge-failed", "judge-invalid", "judge-pending", "judge-unavailable",
    "closed", "storage-unavailable", "persistence", "budget-used", "budget-capacity", "unknown",
  ].map(reason => `judge-failure:${reason}`),
  ...["no-task", "no-efforts", "judge-route", "llm-unavailable", "no-summary"].map(reason => `judge-skip:${reason}`),
])
const UNKNOWN = "decision-unconfirmed"
const MISSING_REQUEST = "request-config-unavailable"

function safeField(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined
}

function reasonOf(reason) {
  return SUCCESS.has(reason) || FALLBACK.has(reason) ? reason : UNKNOWN
}

function readRoute(config) {
  const provider = safeField(config?.provider)
  const model = safeField(config?.model)
  if (provider === undefined || model === undefined) return undefined
  const effort = safeField(config.reasoningEffort)
  if (config.reasoningEffort !== undefined && effort === undefined) return undefined
  return { provider, model, effort }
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

/**
 * A header is only a route snapshot, not evidence of a request: the host
 * reuses it across steps and retries. Assistant stream start happens after
 * the host resolves/logs that snapshot and starts a separate stream attempt.
 * No prompt/stream contents or untrusted reason strings are retained.
 *
 * `sessionId` in a binding is the report owner; `requestSessionId` is the
 * host stream owner. Bind before the host can start and release at settlement.
 * Reports cover this mount only; durable history cannot infer Auto intent.
 */
export function createAutoDecisionTracker(ctx, options = {}) {
  const coverage = [...new Set(options.coverage ?? ["main"])].filter(scope => SCOPES.has(scope))
  const covered = new Set(coverage)
  const owners = new Map()
  const bindings = new Map()
  let closed = false
  let capacityReached = false
  const limits = { owners: 64, bindings: 512, tasks: 1024, attempts: 4096, recent: 50 }
  const compare = (left, right) => left.localeCompare(right, "en")

  function ownerOf(sessionId) {
    let owner = owners.get(sessionId)
    if (owner === undefined) {
      if (owners.size >= limits.owners) {
        capacityReached = true
        return undefined
      }
      owner = { tasks: new Map(), attempts: new Set(), rows: new Map(), recent: [], truncated: false }
      owners.set(sessionId, owner)
    }
    return owner
  }

  function taskOf(info) {
    if (closed || !covered.has(info?.scope)) return undefined
    const sessionId = safeField(info.sessionId)
    const taskId = safeField(info.taskId)
    if (sessionId === undefined || taskId === undefined) return undefined
    const owner = ownerOf(sessionId)
    if (owner === undefined) return undefined
    let task = owner.tasks.get(taskId)
    if (task === undefined) {
      if (owner.tasks.size >= limits.tasks) {
        owner.truncated = true
        return undefined
      }
      task = { applied: false, fallbacks: new Set() }
      owner.tasks.set(taskId, task)
    }
    return { owner, task }
  }

  function trigger(info) {
    taskOf(info)
  }

  function noteDecision(info) {
    const entry = taskOf(info)
    const reason = reasonOf(info?.reason)
    if (entry === undefined) return
    if (FALLBACK.has(reason)) entry.task.fallbacks.add(reason)
    const decision = readRoute(info.selection)
    if (decision !== undefined) entry.task.decision = decision
  }

  function bindSession(requestSessionId, info) {
    if (safeField(requestSessionId) === undefined) return () => {}
    const entry = taskOf(info)
    if (entry === undefined) return () => {}
    if (!bindings.has(requestSessionId) && bindings.size >= limits.bindings) {
      entry.owner.truncated = true
      return () => {}
    }
    const reason = reasonOf(info.reason)
    if (FALLBACK.has(reason)) entry.task.fallbacks.add(reason)
    const binding = {
      ...entry, reason, scope: info.scope, taskId: info.taskId, selection: readRoute(info.selection),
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
    const attemptId = safeField(frame.attemptId)
    const { turn, step } = frame
    if (binding === undefined || attemptId === undefined
      || !Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || turn < 0 || step < 0) return
    const { owner, task, selection, scope, taskId } = binding
    const key = JSON.stringify([requestSessionId, turn, step, attemptId])
    if (owner.attempts.has(key)) return
    if (owner.attempts.size >= limits.attempts) {
      owner.truncated = true
      return
    }
    owner.attempts.add(key)
    const actual = observedConfig(agent)
    const status = actual?.status ?? "unconfirmed"
    let reason = binding.reason
    if (actual === undefined) {
      reason = MISSING_REQUEST
    } else {
      task.applied = true
      if (selection !== undefined && (selection.provider !== actual.provider || selection.model !== actual.model
        || (selection.effort === undefined ? status !== "model-default"
          : status !== "explicit" || selection.effort !== actual.effort))) {
        reason = "selection-mismatch"
        task.fallbacks.add(reason)
      }
    }
    const effort = status === "explicit" ? actual.effort : undefined
    const adapterEffort = status === "model-default" ? actual.effort : undefined
    const rowKey = JSON.stringify([status, effort])
    let row = owner.rows.get(rowKey)
    if (row === undefined) {
      row = { status, effort, requests: 0, reasons: new Map() }
      owner.rows.set(rowKey, row)
    }
    row.requests += 1
    row.reasons.set(reason, (row.reasons.get(reason) ?? 0) + 1)
    owner.recent.push({
      scope, taskId, requestSessionId, attemptId, turn, step, status, reason,
      ...(actual === undefined ? {} : { provider: actual.provider, model: actual.model }),
      ...(effort === undefined ? {} : { effort }),
      ...(adapterEffort === undefined ? {} : { adapterEffort }),
    })
    if (owner.recent.length > limits.recent) owner.recent.shift()
  }

  function report(sessionId) {
    const owner = owners.get(sessionId)
    const logicalTasks = owner?.tasks.size ?? 0
    let applied = 0
    let fallbacks = 0
    const fallbackReasons = new Map()
    const decisionLevels = new Map()
    for (const task of owner?.tasks.values() ?? []) {
      if (task.decision !== undefined) {
        const effort = task.decision.effort ?? null
        decisionLevels.set(effort, (decisionLevels.get(effort) ?? 0) + 1)
      }
      if (task.applied) applied += 1
      if (task.fallbacks.size > 0) fallbacks += 1
      for (const reason of task.fallbacks) fallbackReasons.set(reason, (fallbackReasons.get(reason) ?? 0) + 1)
    }
    const byEffort = [...(owner?.rows.values() ?? [])]
      .sort((a, b) => compare(a.status, b.status) || compare(a.effort ?? "", b.effort ?? ""))
      .map(({ status, effort, requests, reasons }) => ({
        status, ...(effort === undefined ? {} : { effort }), requests,
        byReason: [...reasons].sort(([a], [b]) => compare(a, b)).map(([reason, requests]) => ({ reason, requests })),
      }))
    return {
      history: "live-only", coverage: coverage.slice(),
      logicalTasks, applied, unconfirmed: logicalTasks - applied, fallbacks,
      byFallback: [...fallbackReasons].sort(([a], [b]) => compare(a, b)).map(([reason, tasks]) => ({ reason, tasks })),
      byDecisionEffort: [...decisionLevels].sort(([a], [b]) => a === null ? 1 : b === null ? -1 : compare(a, b))
        .map(([effort, tasks]) => effort === null ? { status: "model-default", tasks } : { status: "explicit", effort, tasks }),
      requests: owner?.attempts.size ?? 0, byEffort,
      recentRequests: owner?.recent.map(row => ({ ...row })) ?? [],
      truncated: owner?.truncated === true || (owner === undefined && capacityReached),
    }
  }

  const off = ctx.on("agent/assistant-stream", payload => {
    try { observe(payload) } catch { /* Observation never affects requests. */ }
  })
  function dispose() {
    if (closed) return
    closed = true
    bindings.clear()
    owners.clear()
    try { if (typeof off === "function") off() } catch { /* Scope is already closing. */ }
  }

  return { trigger, noteDecision, bindSession, report, dispose }
}
