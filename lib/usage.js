/**
 * On-demand token usage aggregation for one session tree.
 *
 * The tracker reads only the requested session and its real subagent
 * descendants. When the host exposes the DSH 0.3.0-rc.4 subtree walker
 * (`ctx.subagents.listDescendants`), the tree is discovered from parent-owned
 * catalogs without listing the whole session corpus; every discovered child is
 * verified against its durable header (`origin === 'subagent'` and
 * `parentSession`) before it is trusted. Hosts without that service, or whose
 * listing is diagnostic or malformed, fall back to corpus-wide header discovery
 * over the same durable link. Every session contributes only its own event
 * suffix after `inheritedEventCount`; fork seeds, rewinds, side conversations
 * and their descendants never enter the tree. Live sessions are read through
 * `ctx.sessions`, cold sessions through `ctx.sessionQuery`. Nothing is scanned
 * at construction, polled, or cached between reports.
 *
 * Usage sources and attribution:
 *   - `request/header` snapshots carry the actual request `config`
 *     (`provider`, `model`, `reasoningEffort`). An `assistant/message` or a
 *     positive-usage `assistant/attempt` is attributed to the latest preceding
 *     own header.
 *   - An `assistant/attempt` reports usage only inside its embedded stream;
 *     the last `usage` chunk is used (the assembler overwrites, never sums).
 *   - `compaction/summary` contributes its own reported `usage` under its own
 *     `provider`/`model`; the summarization call sends no reasoning effort, so
 *     it is grouped under `default`. `shadowedTokenCount` is a heuristic
 *     shadow price, never reported usage, and is ignored.
 *   - `inputTokens` is uncached input; cached input is disjoint. The bucket
 *     total is therefore `inputTokens + cacheRead + cacheWrite + outputTokens`.
 *     `reasoningTokens` is already included in `outputTokens` by the provider
 *     contract and is never read or added. `totalTokens` from a provider is
 *     recomputed from those disjoint counters; costs and prices are absent.
 *   - Usage without a usable route is skipped with a warning, never guessed.
 *
 * Judge usage is optional extra data recorded through `onJudge`; it is listed
 * separately and never folded into session totals. Judge labels are the
 * `provider/model` route; attempts without usable reported usage increment the
 * row's `unreported` counter instead of inventing zero usage.
 *
 * Returned records contain only labels, numeric counters and fixed warning
 * codes. Raw messages, tool calls, arguments, secrets, prices and heuristic
 * prices are never read into the result.
 */

/** Root row label in byAgent. */
const ROOT_LABEL = 'main'
/** Effort label used when a request carried no explicit reasoning effort. */
const DEFAULT_EFFORT = 'default'
/** Fallback row label for a real subagent with no registered or logged name. */
const SUBAGENT_LABEL = 'subagent'

/** Fixed warning codes; warnings never contain observed payload text. */
const WARNINGS = Object.freeze({
  SUBTREE_INCOMPLETE: 'SUBTREE_INCOMPLETE',
  SESSION_UNREADABLE: 'SESSION_UNREADABLE',
  ROLE_UNKNOWN: 'SUBAGENT_ROLE_UNKNOWN',
  UNATTRIBUTED: 'USAGE_UNATTRIBUTED',
  INVALID_USAGE: 'USAGE_INVALID',
})

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isName(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** Non-negative finite token count (providers report whole counts; numbers stay exact). */
function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function emptyAccumulator() {
  return { inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0, calls: 0 }
}

function addBucket(target, source) {
  target.inputTokens += source.inputTokens
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
  target.outputTokens += source.outputTokens
  target.calls += source.calls
}

function finalizeBucket(acc) {
  const inputTokens = acc.inputTokens
  const cacheRead = acc.cacheRead
  const cacheWrite = acc.cacheWrite
  const outputTokens = acc.outputTokens
  const promptTokens = inputTokens + cacheRead + cacheWrite
  return {
    inputTokens,
    cacheRead,
    cacheWrite,
    outputTokens,
    totalTokens: promptTokens + outputTokens,
    cacheHitRate: promptTokens > 0 ? cacheRead / promptTokens : null,
    calls: acc.calls,
  }
}

/**
 * Read only the disjoint token counters of one reported usage value.
 * Provider `totalTokens` and `reasoningTokens` are deliberately not read.
 * @param {unknown} raw - reported usage object, if any.
 * @returns {{kind:'none'} | {kind:'invalid'} | {kind:'ok', value:{inputTokens:number,cacheRead:number,cacheWrite:number,outputTokens:number}, total:number}}
 */
function readUsage(raw) {
  if (raw === undefined || raw === null) return { kind: 'none' }
  if (!isRecord(raw)) return { kind: 'invalid' }
  let inputTokens
  let outputTokens
  let cacheReadTokens
  let cacheWriteTokens
  try {
    inputTokens = raw.inputTokens
    outputTokens = raw.outputTokens
    cacheReadTokens = raw.cacheReadTokens
    cacheWriteTokens = raw.cacheWriteTokens
  } catch {
    return { kind: 'invalid' }
  }
  if (!isCount(inputTokens) || !isCount(outputTokens)) return { kind: 'invalid' }
  const cacheRead = cacheReadTokens === undefined ? 0 : cacheReadTokens
  const cacheWrite = cacheWriteTokens === undefined ? 0 : cacheWriteTokens
  if (!isCount(cacheRead) || !isCount(cacheWrite)) return { kind: 'invalid' }
  const value = { inputTokens, cacheRead, cacheWrite, outputTokens }
  return {
    kind: 'ok',
    value,
    total: inputTokens + cacheRead + cacheWrite + outputTokens,
  }
}

/** Extract only the route fields of one request header config. */
function routeOf(config) {
  if (!isRecord(config)) return null
  let provider
  let model
  let reasoningEffort
  try {
    provider = config.provider
    model = config.model
    reasoningEffort = config.reasoningEffort
  } catch {
    return null
  }
  if (!isName(provider) || !isName(model)) return null
  return {
    provider: provider.trim(),
    model: model.trim(),
    effort: isName(reasoningEffort) ? reasoningEffort.trim() : DEFAULT_EFFORT,
  }
}

/** The last usage chunk in an assistant attempt stream, if one was reported. */
function attemptUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  let usage
  for (const record of stream) {
    if (!isRecord(record) || record.type !== 'chunk') continue
    const chunk = record.chunk
    if (isRecord(chunk) && chunk.type === 'usage') usage = chunk.usage
  }
  return usage
}

/**
 * Aggregate one session's own events.
 * @param {readonly object[]} events - the session's own suffix in seq order.
 * @param {Set<string>} warnings - report warning accumulator.
 * @returns {{usage:{inputTokens:number,cacheRead:number,cacheWrite:number,outputTokens:number,calls:number}, byModel:Map<string,object>, byEffort:Map<string,object>}}
 */
function analyzeEvents(events, warnings) {
  const usage = emptyAccumulator()
  const byModel = new Map()
  const byEffort = new Map()
  let route = null

  function add(label, effort, values) {
    usage.inputTokens += values.inputTokens
    usage.cacheRead += values.cacheRead
    usage.cacheWrite += values.cacheWrite
    usage.outputTokens += values.outputTokens
    usage.calls += 1

    let modelAcc = byModel.get(label)
    if (modelAcc === undefined) {
      modelAcc = emptyAccumulator()
      byModel.set(label, modelAcc)
    }
    modelAcc.inputTokens += values.inputTokens
    modelAcc.cacheRead += values.cacheRead
    modelAcc.cacheWrite += values.cacheWrite
    modelAcc.outputTokens += values.outputTokens
    modelAcc.calls += 1

    let effortAcc = byEffort.get(effort)
    if (effortAcc === undefined) {
      effortAcc = emptyAccumulator()
      byEffort.set(effort, effortAcc)
    }
    effortAcc.inputTokens += values.inputTokens
    effortAcc.cacheRead += values.cacheRead
    effortAcc.cacheWrite += values.cacheWrite
    effortAcc.outputTokens += values.outputTokens
    effortAcc.calls += 1
  }

  /** Attribute one usage value to the latest actual request route. */
  function attribute(raw) {
    const parsed = readUsage(raw)
    if (parsed.kind === 'none') return
    if (parsed.kind === 'invalid') {
      warnings.add(WARNINGS.INVALID_USAGE)
      return
    }
    // Failed retries count only when they reported positive usage.
    if (parsed.total <= 0) return
    if (route === null) {
      warnings.add(WARNINGS.UNATTRIBUTED)
      return
    }
    add(`${route.provider}/${route.model}`, route.effort, parsed.value)
  }

  for (const event of events) {
    if (!isRecord(event)) continue
    switch (event.type) {
      case 'request/header': {
        const header = isRecord(event.data) ? event.data.header : undefined
        route = routeOf(isRecord(header) ? header.config : undefined)
        break
      }
      case 'assistant/message': {
        // Only the message's own usage counts; its embedded stream is replay
        // data and must not double-count the same call.
        attribute(isRecord(event.data) ? event.data.usage : undefined)
        break
      }
      case 'assistant/attempt': {
        attribute(isRecord(event.data) ? attemptUsage(event.data.stream) : undefined)
        break
      }
      case 'compaction/summary': {
        const data = event.data
        if (!isRecord(data) || data.usage === undefined || data.usage === null) break
        const parsed = readUsage(data.usage)
        if (parsed.kind === 'invalid') {
          warnings.add(WARNINGS.INVALID_USAGE)
          break
        }
        if (parsed.kind !== 'ok' || parsed.total <= 0) break
        if (!isName(data.provider) || !isName(data.model)) {
          warnings.add(WARNINGS.UNATTRIBUTED)
          break
        }
        add(`${data.provider.trim()}/${data.model.trim()}`, DEFAULT_EFFORT, parsed.value)
        break
      }
      default:
        break
    }
  }

  return { usage, byModel, byEffort }
}

function mergeAccumulatorMap(target, source) {
  for (const [label, acc] of source) {
    let existing = target.get(label)
    if (existing === undefined) {
      existing = emptyAccumulator()
      target.set(label, existing)
    }
    addBucket(existing, acc)
  }
}

function bucketRows(map) {
  return [...map.keys()].sort(compareLabels).map(label => ({
    label,
    ...finalizeBucket(map.get(label)),
  }))
}

function compareLabels(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function serviceOf(ctx, name) {
  try {
    const service = ctx?.[name]
    if (service !== undefined && service !== null) return service
  } catch {
    // Fall through to ctx.get for Cordis-style contexts.
  }
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get(name)
      if (service !== undefined && service !== null) return service
    }
  } catch {
    // A missing or failing service is reported as an unreadable session.
  }
  return undefined
}

function inheritedCut(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/**
 * Create a usage tracker bound to one plugin context.
 *
 * @param {object} ctx - host context exposing `sessions` and/or `sessionQuery`.
 * @returns {{
 *   onJudge(info: {sessionId:string, provider:string, model:string, usage?:object, taskId?:unknown}): void,
 *   onRole(info: {childId:string, role:string, parentId:string}): void,
 *   report(sessionId: string, options?: {refresh?: boolean}): Promise<object>,
 *   dispose(): void,
 * }}
 */
export function createUsageTracker(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    throw new TypeError('createUsageTracker: ctx must be an object')
  }

  /** childId -> { role, parentId }; bounded by actual delegated children. */
  const roles = new Map()
  /** sessionId -> { rows: Map<label, {acc, unreported}>, invalid: boolean } */
  const judgeRecords = new Map()
  let disposed = false

  function judgeRecordOf(sessionId) {
    let record = judgeRecords.get(sessionId)
    if (record === undefined) {
      record = { rows: new Map(), invalid: false }
      judgeRecords.set(sessionId, record)
    }
    return record
  }

  function onJudge(info) {
    if (disposed) return
    if (!isRecord(info)) throw new TypeError('onJudge: info must be an object')
    const { sessionId, provider, model } = info
    if (!isName(sessionId)) throw new TypeError('onJudge: sessionId must be a non-empty string')
    if (!isName(provider)) throw new TypeError('onJudge: provider must be a non-empty string')
    if (!isName(model)) throw new TypeError('onJudge: model must be a non-empty string')
    let rawUsage
    try {
      rawUsage = info.usage
    } catch {
      rawUsage = undefined
    }
    const label = `${provider.trim()}/${model.trim()}`
    const record = judgeRecordOf(sessionId)
    let row = record.rows.get(label)
    if (row === undefined) {
      row = { acc: emptyAccumulator(), unreported: 0 }
      record.rows.set(label, row)
    }
    const parsed = readUsage(rawUsage)
    if (parsed.kind === 'none') {
      row.unreported += 1
    } else if (parsed.kind === 'invalid') {
      row.unreported += 1
      record.invalid = true
    } else {
      // A reported judge call stays reported even when it consumed zero tokens;
      // callers must not confuse "reported zero" with "not reported".
      addBucket(row.acc, {
        inputTokens: parsed.value.inputTokens,
        cacheRead: parsed.value.cacheRead,
        cacheWrite: parsed.value.cacheWrite,
        outputTokens: parsed.value.outputTokens,
        calls: 1,
      })
    }
    // taskId is intentionally not retained: it is not needed for grouping.
  }

  function onRole(info) {
    if (disposed) return
    if (!isRecord(info)) throw new TypeError('onRole: info must be an object')
    const { childId, role, parentId } = info
    if (!isName(childId)) throw new TypeError('onRole: childId must be a non-empty string')
    if (!isName(role)) throw new TypeError('onRole: role must be a non-empty string')
    if (!isName(parentId)) throw new TypeError('onRole: parentId must be a non-empty string')
    roles.set(childId, { role: role.trim(), parentId })
  }

  async function report(sessionId, options = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('report: sessionId must be a non-empty string')
    }
    if (!isRecord(options)) {
      throw new TypeError('report: options must be an object when supplied')
    }
    const { refresh } = options
    if (refresh !== undefined && typeof refresh !== 'boolean') {
      throw new TypeError('report: options.refresh must be a boolean when supplied')
    }
    // `refresh` records the caller's intent to recompute. Every report call
    // already reads the current logs afresh, so there is no cached snapshot to
    // bypass and no background watcher to update.
    void refresh

    const warnings = new Set()
    const sessionsService = serviceOf(ctx, 'sessions')
    const queryService = serviceOf(ctx, 'sessionQuery')

    /** Read one session's own suffix. */
    async function loadOwn(id) {
      let live
      if (sessionsService !== undefined && typeof sessionsService.get === 'function') {
        live = sessionsService.get(id)
      }
      if (live !== undefined && live !== null) {
        const header = live.header
        if (!isRecord(header)) throw new Error('live session has no header')
        const cut = inheritedCut(live.inheritedEventCount)
        if (typeof live.readEvents !== 'function') throw new Error('live session cannot be read')
        const events = await live.readEvents(cut)
        if (!Array.isArray(events)) throw new Error('live session read did not return events')
        return {
          header,
          events: events.filter(event => isRecord(event) && typeof event.seq === 'number' && event.seq >= cut),
        }
      }
      if (queryService === undefined) throw new Error('no live session and no session query service')
      if (typeof queryService.readSession === 'function') {
        const snapshot = await queryService.readSession(id)
        if (!isRecord(snapshot) || !isRecord(snapshot.session) || !Array.isArray(snapshot.events)) {
          throw new Error('session query did not return a readable log')
        }
        const cut = inheritedCut(snapshot.inheritedEventCount)
        return {
          header: snapshot.session,
          events: snapshot.events.filter(event => isRecord(event) && typeof event.seq === 'number' && event.seq >= cut),
        }
      }
      if (typeof queryService.observeSession === 'function') {
        const observation = await queryService.observeSession(id, { projectionMode: 'none' })
        try {
          if (!isRecord(observation)
            || !isRecord(observation.header)
            || !Array.isArray(observation.events)) {
            throw new Error('session query did not return a readable observation')
          }
          const cut = inheritedCut(observation.inheritedEventCount)
          return {
            header: observation.header,
            events: observation.events.filter(event => isRecord(event) && typeof event.seq === 'number' && event.seq >= cut),
          }
        } finally {
          try {
            observation?.dispose?.()
          } catch {
            // Observation cleanup must not hide the report result.
          }
        }
      }
      throw new Error('session query cannot read sessions')
    }

    const subagentsService = serviceOf(ctx, 'subagents')
    const listDescendants = subagentsService !== undefined
      && typeof subagentsService.listDescendants === 'function'
      ? subagentsService.listDescendants.bind(subagentsService)
      : undefined

    /** Read and validate one session's own suffix. */
    const loaded = new Map()
    const unreadable = new Set()
    async function ensureLoaded(id) {
      if (loaded.has(id)) return loaded.get(id)
      if (unreadable.has(id)) return undefined
      try {
        const data = await loadOwn(id)
        loaded.set(id, data)
        return data
      } catch {
        unreadable.add(id)
        warnings.add(WARNINGS.SESSION_UNREADABLE)
        return undefined
      }
    }

    /**
     * Walk the host's durable subagent catalogs (DSH 0.3.0-rc.4
     * `ctx.subagents.listDescendants`) without enumerating the corpus.
     * Returns undefined when the listing is unavailable, diagnostic or
     * malformed, leaving durable headers as the compatibility authority.
     */
    async function descendantsFromCatalog() {
      let entries
      try {
        entries = await listDescendants(sessionId)
      } catch {
        return undefined
      }
      if (!Array.isArray(entries)) return undefined
      const ids = [sessionId]
      const expectedParents = new Map()
      const seen = new Set([sessionId])
      for (const entry of entries) {
        if (!isRecord(entry) || entry.kind !== 'child') return undefined
        let id
        let parentId
        let mode
        try {
          id = entry.id
          parentId = entry.parentId
          mode = entry.mode
        } catch {
          return undefined
        }
        if (!isName(id) || !isName(parentId)) return undefined
        // External executions own no local Session: leaves, never usage rows.
        if (mode === 'external') continue
        if (mode !== 'one-shot' && mode !== 'continuable') return undefined
        if (seen.has(id) || !seen.has(parentId)) return undefined
        seen.add(id)
        expectedParents.set(id, parentId)
        ids.push(id)
      }
      for (const id of ids) await ensureLoaded(id)
      for (const id of ids.slice(1)) {
        const data = loaded.get(id)
        if (data === undefined) continue
        // A catalog claim is trusted only when the child's own durable header
        // confirms the same real subagent link.
        if (data.header.origin !== 'subagent' || data.header.parentSession !== expectedParents.get(id)) {
          return undefined
        }
      }
      return ids
    }

    // Read the requested session first so its header can supply the tree root
    // even when no listing was available.
    const rootData = await ensureLoaded(sessionId)

    let order
    if (listDescendants !== undefined) order = await descendantsFromCatalog()

    if (order === undefined) {
      // Compatibility path: discover durable headers corpus-wide. Only headers
      // are listed; event bodies are loaded exclusively for the visited tree.
      const headers = new Map()
      if (queryService !== undefined && typeof queryService.listSessions === 'function') {
        try {
          const records = await queryService.listSessions()
          if (Array.isArray(records)) {
            for (const record of records) {
              const header = record?.header
              if (isRecord(header) && isName(header.id)) headers.set(header.id, header)
            }
          } else {
            warnings.add(WARNINGS.SUBTREE_INCOMPLETE)
          }
        } catch {
          warnings.add(WARNINGS.SUBTREE_INCOMPLETE)
        }
      }
      if (sessionsService !== undefined && typeof sessionsService.list === 'function') {
        try {
          const liveSessions = sessionsService.list()
          if (Array.isArray(liveSessions)) {
            for (const session of liveSessions) {
              const header = session?.header
              if (isRecord(header) && isName(header.id)) headers.set(header.id, header)
            }
          }
        } catch {
          // Live headers are an enrichment; the query listing remains usable.
        }
      }
      if (rootData !== undefined) headers.set(sessionId, rootData.header)

      const children = new Map()
      for (const [id, header] of headers) {
        if (header.origin !== 'subagent') continue
        const parent = header.parentSession
        if (!isName(parent)) continue
        let list = children.get(parent)
        if (list === undefined) {
          list = []
          children.set(parent, list)
        }
        list.push(id)
      }

      order = []
      const seen = new Set()
      const queue = [sessionId]
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const id = queue[cursor]
        if (seen.has(id)) continue
        seen.add(id)
        order.push(id)
        for (const child of children.get(id) ?? []) {
          if (!seen.has(child)) queue.push(child)
        }
      }

      for (const id of order) await ensureLoaded(id)
    }

    // Subagent role names recorded in the parent's own catalog log.
    const catalogNames = new Map()
    for (const id of order) {
      const data = loaded.get(id)
      if (data === undefined) continue
      for (const event of data.events) {
        if (event.type !== 'subagent/catalog' || !isRecord(event.data)) continue
        if (isName(event.data.childId) && isName(event.data.name)) {
          catalogNames.set(event.data.childId, event.data.name.trim())
        }
      }
    }

    const rootAcc = emptyAccumulator()
    const subagentAcc = emptyAccumulator()
    const byModel = new Map()
    const byEffort = new Map()
    const byAgent = new Map()

    for (const id of order) {
      const data = loaded.get(id)
      if (data === undefined) continue
      const analysis = analyzeEvents(data.events, warnings)
      const isRoot = id === sessionId
      addBucket(isRoot ? rootAcc : subagentAcc, analysis.usage)
      mergeAccumulatorMap(byModel, analysis.byModel)
      mergeAccumulatorMap(byEffort, analysis.byEffort)
      if (analysis.usage.calls === 0) continue

      let label
      if (isRoot) {
        label = ROOT_LABEL
      } else {
        const registered = roles.get(id)
        const actualParent = data.header.parentSession
        if (registered !== undefined && registered.parentId === actualParent) {
          label = registered.role
        } else if (catalogNames.has(id)) {
          label = catalogNames.get(id)
        } else {
          warnings.add(WARNINGS.ROLE_UNKNOWN)
          label = SUBAGENT_LABEL
        }
      }
      let agentAcc = byAgent.get(label)
      if (agentAcc === undefined) {
        agentAcc = emptyAccumulator()
        byAgent.set(label, agentAcc)
      }
      addBucket(agentAcc, analysis.usage)
    }

    // Judge usage is separate: only attempts tied to a session in this report's
    // visited tree are shown, and none of it enters session totals or groups.
    const judgeRows = new Map()
    for (const id of order) {
      const record = judgeRecords.get(id)
      if (record === undefined) continue
      if (record.invalid) warnings.add(WARNINGS.INVALID_USAGE)
      for (const [label, row] of record.rows) {
        let target = judgeRows.get(label)
        if (target === undefined) {
          target = { acc: emptyAccumulator(), unreported: 0 }
          judgeRows.set(label, target)
        }
        addBucket(target.acc, row.acc)
        target.unreported += row.unreported
      }
    }

    const totalsAcc = emptyAccumulator()
    addBucket(totalsAcc, rootAcc)
    addBucket(totalsAcc, subagentAcc)

    const judges = [...judgeRows.keys()].sort(compareLabels).map(label => {
      const row = judgeRows.get(label)
      return {
        label,
        ...finalizeBucket(row.acc),
        unreported: row.unreported,
      }
    })

    return {
      totals: finalizeBucket(totalsAcc),
      rootTotals: finalizeBucket(rootAcc),
      subagentTotals: finalizeBucket(subagentAcc),
      byModel: bucketRows(byModel),
      byEffort: bucketRows(byEffort),
      byAgent: bucketRows(byAgent),
      judges,
      warnings: [...warnings].sort(compareLabels),
    }
  }

  function dispose() {
    disposed = true
    roles.clear()
    judgeRecords.clear()
  }

  return { onJudge, onRole, report, dispose }
}
