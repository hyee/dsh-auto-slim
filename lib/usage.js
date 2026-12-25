
import { createHash } from 'node:crypto'
import { createAuxiliaryUsageStore, isAuxiliaryUsageKind } from './usage-auxiliary.js'

export const USAGE_REPORT_TTL_MS = 15_000
export const USAGE_SESSION_CACHE_LIMIT = 512
export const USAGE_JUDGE_SESSION_LIMIT = 512
export const USAGE_ROLE_LIMIT = 1024
const USAGE_IO_CONCURRENCY = 8

const ROOT_LABEL = 'main'
const DEFAULT_EFFORT = 'default'
const SUBAGENT_LABEL = 'subagent'
const ROOT_AGENT_TYPE = 'main'
const OTHER_AGENT_TYPE = 'other'
const USAGE_SCHEMA_VERSION = 2
const AGENT_ROLE_NAMES = Object.freeze([
  'council',
  'councillor-alpha',
  'councillor-beta',
  'councillor-gamma',
  'councillor-delta',
  'councillor-epsilon',
  'designer',
  'explorer',
  'fixer',
  'librarian',
  'observer',
  'oracle',
])
const CANONICAL_ROLES = new Set(AGENT_ROLE_NAMES)
const ROLE_SOURCE_RANK = Object.freeze({ unknown: 1, derived: 2, registered: 3 })
const COUNCIL_ROLES = new Set([
  'councillor-alpha',
  'councillor-beta',
  'councillor-gamma',
  'councillor-delta',
  'councillor-epsilon',
  'council',
])

const WARNINGS = Object.freeze({
  SUBTREE_INCOMPLETE: 'SUBTREE_INCOMPLETE',
  SESSION_UNREADABLE: 'SESSION_UNREADABLE',
  ROLE_UNKNOWN: 'SUBAGENT_ROLE_UNKNOWN',
  UNATTRIBUTED: 'USAGE_UNATTRIBUTED',
  INVALID_USAGE: 'USAGE_INVALID',
  AUXILIARY_STORAGE_UNAVAILABLE: 'USAGE_AUXILIARY_STORAGE_UNAVAILABLE',
  AUXILIARY_UNRECONCILED: 'USAGE_AUXILIARY_UNRECONCILED',
  AUTO_DECISIONS_UNAVAILABLE: 'USAGE_AUTO_DECISIONS_UNAVAILABLE',
})

const CHILD_ORIGIN = 'subagent'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isName(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function readField(value, key) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  try {
    return value[key]
  } catch {
    return undefined
  }
}

function emptyAccumulator() {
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

function addCall(target, values) {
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

function addBucket(target, source) {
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

function finalizeBucket(acc) {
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

function deriveAgentRoleFromName(name) {
  if (!isName(name)) return null
  const trimmed = name.trim()
  for (const role of AGENT_ROLE_NAMES) {
    if (trimmed === role) return role
    if (trimmed.length > role.length + 1 && trimmed.startsWith(`${role}-`)) return role
  }
  return null
}

function classifyAgentType(id, state, isRoot, roles, catalogMeta) {
  if (isRoot) return { type: ROOT_AGENT_TYPE, source: 'registered' }
  const registered = roles.get(id)
  if (registered !== undefined && registered.parentId === state.link.parentSession) {
    if (CANONICAL_ROLES.has(registered.role)) {
      return { type: registered.role, source: 'registered' }
    }
    return { type: OTHER_AGENT_TYPE, source: 'unknown' }
  }
  const derived = deriveAgentRoleFromName(catalogMeta.get(id)?.name)
  if (derived !== null) return { type: derived, source: 'derived' }
  return { type: OTHER_AGENT_TYPE, source: 'unknown' }
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item === undefined ? null : item)).join(',')}]`
  }
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort(compareLabels)
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

function semanticDataVersion(report) {
  const semantic = {}
  for (const key of Object.keys(report)) {
    if (key === 'sessionId' || key === 'generatedAt' || key === 'dataVersion') continue
    semantic[key] = report[key]
  }
  return createHash('sha256').update(canonicalJson(semantic)).digest('hex')
}

function readUsage(raw) {
  if (raw === undefined || raw === null) return { kind: 'none' }
  if (!isRecord(raw)) return { kind: 'invalid' }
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

function streamUsage(stream) {
  if (!Array.isArray(stream)) return { kind: 'none' }
  let sawInvalid = false
  try {
    for (let index = stream.length - 1; index >= 0; index -= 1) {
      const record = stream[index]
      if (!isRecord(record) || readField(record, 'type') !== 'chunk') continue
      const chunk = readField(record, 'chunk')
      if (!isRecord(chunk) || readField(chunk, 'type') !== 'usage') continue
      const parsed = readUsage(readField(chunk, 'usage'))
      if (parsed.kind === 'ok') return parsed
      if (parsed.kind === 'invalid') sawInvalid = true
    }
  } catch {
  }
  return sawInvalid ? { kind: 'invalid' } : { kind: 'none' }
}

function usageOfAssistantMessage(event) {
  const data = readField(event, 'data')
  if (!isRecord(data)) return { kind: 'none' }
  const direct = readUsage(readField(data, 'usage'))
  if (direct.kind === 'ok') return direct
  if (direct.kind === 'invalid') return direct
  const embedded = streamUsage(readField(data, 'stream'))
  if (embedded.kind === 'ok') return embedded
  if (embedded.kind === 'invalid') return embedded
  return { kind: 'none' }
}

function usageOfAttempt(event) {
  const data = readField(event, 'data')
  if (!isRecord(data)) return { kind: 'none' }
  const direct = readUsage(readField(data, 'usage'))
  if (direct.kind === 'ok') return direct
  if (direct.kind === 'invalid') return direct
  const embedded = streamUsage(readField(data, 'stream'))
  if (embedded.kind === 'ok') return embedded
  if (embedded.kind === 'invalid') return embedded
  return { kind: 'none' }
}

function routeOf(config) {
  if (!isRecord(config)) return null
  const provider = readField(config, 'provider')
  const model = readField(config, 'model')
  const reasoningEffort = readField(config, 'reasoningEffort')
  if (!isName(provider) || !isName(model)) return null
  return {
    provider: provider.trim(),
    model: model.trim(),
    effort: isName(reasoningEffort) ? reasoningEffort.trim() : DEFAULT_EFFORT,
  }
}

function headerLinkOf(header) {
  if (!isRecord(header)) return null
  const id = readField(header, 'id')
  if (!isName(id)) return null
  const createdAt = readField(header, 'createdAt')
  const isSeeded = readField(header, 'isSeeded')
  const origin = readField(header, 'origin')
  const parentSession = readField(header, 'parentSession')
  return {
    id,
    createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null,
    isSeeded: isSeeded === true,
    origin: isName(origin) ? origin : null,
    parentSession: isName(parentSession) ? parentSession : null,
  }
}

function identityKey(link, inheritedEventCount) {
  return JSON.stringify([
    link.id,
    link.createdAt,
    link.isSeeded,
    link.origin,
    link.parentSession,
    inheritedEventCount,
  ])
}

function isRealChild(link, parentSessionId) {
  return link.origin === CHILD_ORIGIN && link.parentSession === parentSessionId
}

function inheritedCut(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function compareLabels(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function serviceOf(ctx, name) {
  try {
    const service = ctx?.[name]
    if (service !== undefined && service !== null) return service
  } catch {
  }
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get(name)
      if (service !== undefined && service !== null) return service
    }
  } catch {
  }
  return undefined
}

function errorCode(error) {
  const code = readField(error, 'code')
  return typeof code === 'string' ? code : undefined
}

function isNotFoundError(error) {
  const code = errorCode(error)
  return code === 'SESSION_QUERY_SESSION_NOT_FOUND'
    || code === 'SESSION_DATA_NOT_FOUND'
    || code === 'SESSION_NOT_FOUND'
    || code === 'ENOENT'
    || readField(error, 'name') === 'SessionPersistenceNotFoundError'
}

function abortError() {
  const error = new Error('usage report aborted')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal) {
  if (signal === undefined) return
  if (readField(signal, 'aborted') !== true) return
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  const reason = readField(signal, 'reason')
  if (reason instanceof Error) throw reason
  throw abortError()
}

function isAbortFailure(error, signal) {
  return readField(signal, 'aborted') === true || readField(error, 'name') === 'AbortError'
}

function reasonForAbort(signal) {
  try {
    throwIfAborted(signal)
  } catch (error) {
    return error
  }
  return abortError()
}

function canListenForAbort(signal) {
  return typeof readField(signal, 'addEventListener') === 'function'
    && typeof readField(signal, 'removeEventListener') === 'function'
}

function waitForTurn(waiters, signal) {
  return new Promise((resolve, reject) => {
    const listen = canListenForAbort(signal)
    function grant() {
      if (listen) signal.removeEventListener('abort', onAbort)
      resolve()
    }
    function onAbort() {
      waiters.delete(grant)
      reject(reasonForAbort(signal))
    }
    waiters.add(grant)
    if (!listen) return
    try {
      signal.addEventListener('abort', onAbort, { once: true })
    } catch (error) {
      waiters.delete(grant)
      reject(error)
    }
  })
}

function grantNext(waiters) {
  const grant = waiters.values().next().value
  if (grant === undefined) return false
  waiters.delete(grant)
  grant()
  return true
}

function abandonOnAbort(pending, signal) {
  if (!canListenForAbort(signal)) return pending
  return new Promise((resolve, reject) => {
    const unlisten = () => signal.removeEventListener('abort', onAbort)
    function onAbort() {
      unlisten()
      reject(reasonForAbort(signal))
    }
    pending.then(value => { unlisten(); resolve(value) }, error => { unlisten(); reject(error) })
    signal.addEventListener('abort', onAbort, { once: true })
    if (readField(signal, 'aborted') === true) onAbort()
  })
}

function mergeChildMeta(target, id, patch) {
  let meta = target.get(id)
  if (meta === undefined) {
    meta = { name: null, label: null, mode: null, createdAt: null, parentId: null }
    target.set(id, meta)
  }
  if (patch.name !== undefined && patch.name !== null && isName(patch.name)) meta.name = patch.name.trim()
  if (patch.label !== undefined && patch.label !== null && isName(patch.label)) meta.label = patch.label.trim()
  if (patch.mode !== undefined && patch.mode !== null && isName(patch.mode)) meta.mode = patch.mode
  if (patch.createdAt !== undefined && typeof patch.createdAt === 'number' && Number.isFinite(patch.createdAt)) meta.createdAt = patch.createdAt
  if (patch.parentId !== undefined && patch.parentId !== null && isName(patch.parentId)) meta.parentId = patch.parentId
  return meta
}

function createSessionState(link, inheritedEventCount, now) {
  return {
    link,
    key: identityKey(link, inheritedEventCount),
    cut: inheritedEventCount,
    nextSeq: inheritedEventCount,
    route: null,
    totals: emptyAccumulator(),
    byModel: new Map(),
    byModelEffort: new Map(),
    byEffort: new Map(),
    catalogs: new Map(),
    descriptorLabel: null,
    eventKinds: { assistant: 0, attempt: 0, compaction: 0, other: 0 },
    assistantWithoutUsage: 0,
    invalidUsageCalls: 0,
    unattributedUsageCalls: 0,
    warnings: new Set(),
    coldRevision: null,
    checkedAt: now,
  }
}

function addUsageToState(state, kind, provider, model, effort, values) {
  addCall(state.totals, values)
  const modelLabel = `${provider}/${model}`
  let modelAcc = state.byModel.get(modelLabel)
  if (modelAcc === undefined) {
    modelAcc = emptyAccumulator()
    state.byModel.set(modelLabel, modelAcc)
  }
  addCall(modelAcc, values)

  let modelEfforts = state.byModelEffort.get(modelLabel)
  if (modelEfforts === undefined) {
    modelEfforts = new Map()
    state.byModelEffort.set(modelLabel, modelEfforts)
  }
  let modelEffortAcc = modelEfforts.get(effort)
  if (modelEffortAcc === undefined) {
    modelEffortAcc = emptyAccumulator()
    modelEfforts.set(effort, modelEffortAcc)
  }
  addCall(modelEffortAcc, values)

  let effortAcc = state.byEffort.get(effort)
  if (effortAcc === undefined) {
    effortAcc = emptyAccumulator()
    state.byEffort.set(effort, effortAcc)
  }
  addCall(effortAcc, values)

  if (kind !== undefined) state.eventKinds[kind] += 1
}

function recordedEffortOf(data) {
  const effort = readField(data, 'reasoningEffort')
  return isName(effort) ? effort.trim() : DEFAULT_EFFORT
}

function applyEvent(state, event) {
  if (!isRecord(event) || typeof event.type !== 'string') return
  const type = event.type
  const data = readField(event, 'data')

  if (type === 'request/header') {
    const header = isRecord(data) ? readField(data, 'header') : undefined
    state.route = routeOf(isRecord(header) ? readField(header, 'config') : undefined)
    return
  }

  if (type === 'subagent/catalog' && isRecord(data)) {
    const childId = readField(data, 'childId')
    if (isName(childId)) {
      const mode = readField(data, 'mode')
      const name = readField(data, 'name')
      const label = readField(data, 'label')
      const createdAt = readField(data, 'childCreatedAt')
      state.catalogs.set(childId, {
        childId,
        name: isName(name) ? name.trim() : null,
        label: isName(label) ? label.trim() : null,
        mode: typeof mode === 'string' && mode.length > 0 ? mode : null,
        createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null,
      })
    }
  } else if (type === 'subagent/descriptor' && isRecord(data)) {
    const label = readField(data, 'label')
    if (isName(label)) state.descriptorLabel = label.trim()
  }

  if (type === 'assistant/message') {
    const parsed = usageOfAssistantMessage(event)
    if (parsed.kind === 'none') {
      state.assistantWithoutUsage += 1
      return
    }
    if (parsed.kind === 'invalid') {
      state.assistantWithoutUsage += 1
      state.invalidUsageCalls += 1
      state.warnings.add(WARNINGS.INVALID_USAGE)
      return
    }
    const message = isRecord(data) ? readField(data, 'message') : undefined
    const source = isRecord(message) ? readField(message, 'source') : undefined
    let provider = readField(source, 'provider')
    let model = readField(source, 'model')
    if (!isName(provider) || !isName(model)) {
      provider = isRecord(data) ? readField(data, 'provider') : undefined
      model = isRecord(data) ? readField(data, 'model') : undefined
    }
    if ((!isName(provider) || !isName(model)) && state.route !== null) {
      provider = state.route.provider
      model = state.route.model
    }
    if (!isName(provider) || !isName(model)) {
      state.unattributedUsageCalls += 1
      state.warnings.add(WARNINGS.UNATTRIBUTED)
      return
    }
    const providerName = provider.trim()
    const modelName = model.trim()
    const route = state.route
    const effort = route !== null && route.provider === providerName && route.model === modelName
      ? route.effort
      : DEFAULT_EFFORT
    addUsageToState(state, 'assistant', providerName, modelName, effort, parsed.value)
    return
  }

  if (type === 'assistant/attempt') {
    const parsed = usageOfAttempt(event)
    if (parsed.kind === 'invalid') {
      state.invalidUsageCalls += 1
      state.warnings.add(WARNINGS.INVALID_USAGE)
      return
    }
    if (parsed.kind !== 'ok' || parsed.total <= 0) return
    let provider = isRecord(data) ? readField(data, 'provider') : undefined
    let model = isRecord(data) ? readField(data, 'model') : undefined
    if ((!isName(provider) || !isName(model)) && state.route !== null) {
      provider = state.route.provider
      model = state.route.model
    }
    if (!isName(provider) || !isName(model)) {
      state.unattributedUsageCalls += 1
      state.warnings.add(WARNINGS.UNATTRIBUTED)
      return
    }
    const providerName = provider.trim()
    const modelName = model.trim()
    const route = state.route
    const effort = route !== null && route.provider === providerName && route.model === modelName
      ? route.effort
      : DEFAULT_EFFORT
    addUsageToState(state, 'attempt', providerName, modelName, effort, parsed.value)
    return
  }

  if (!isRecord(data)) return
  const parsed = readUsage(readField(data, 'usage'))
  if (parsed.kind === 'none') return
  if (parsed.kind === 'invalid') {
    state.invalidUsageCalls += 1
    state.warnings.add(WARNINGS.INVALID_USAGE)
    return
  }
  const directCall = type === 'compaction/summary'
  let provider = readField(data, 'provider')
  let model = readField(data, 'model')
  if (!isName(provider) || !isName(model)) {
    if (directCall || state.route === null) {
      state.unattributedUsageCalls += 1
      state.warnings.add(WARNINGS.UNATTRIBUTED)
      return
    }
    provider = state.route.provider
    model = state.route.model
  }
  const effort = recordedEffortOf(data)
  addUsageToState(
    state,
    directCall ? 'compaction' : 'other',
    provider.trim(),
    model.trim(),
    effort,
    parsed.value,
  )
}

function applyEvents(state, events) {
  for (const event of events) {
    if (!isRecord(event)) continue
    const seq = readField(event, 'seq')
    if (typeof seq !== 'number' || seq < state.cut) continue
    if (seq < state.nextSeq) continue
    state.nextSeq = seq + 1
    try {
      applyEvent(state, event)
    } catch {
    }
  }
}

export function createUsageTracker(ctx, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    throw new TypeError('createUsageTracker: ctx must be an object')
  }
  if (!isRecord(options)) {
    throw new TypeError('createUsageTracker: options must be an object when supplied')
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw new TypeError('createUsageTracker: options.now must be a function when supplied')
  }
  const reportAuto = options.reportAuto
  if (reportAuto !== undefined && typeof reportAuto !== 'function') {
    throw new TypeError('createUsageTracker: options.reportAuto must be a function when supplied')
  }
  const auxiliary = createAuxiliaryUsageStore(serviceOf(ctx, 'storageDomain'))
  const now = options.now === undefined ? () => Date.now() : options.now
  const ttlMs = options.ttlMs === undefined ? USAGE_REPORT_TTL_MS : options.ttlMs
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new TypeError('createUsageTracker: options.ttlMs must be a non-negative number')
  }
  const maxSessions = options.maxSessions === undefined ? USAGE_SESSION_CACHE_LIMIT : options.maxSessions
  const maxJudgeSessions = options.maxJudgeSessions === undefined ? USAGE_JUDGE_SESSION_LIMIT : options.maxJudgeSessions
  const maxRoles = options.maxRoles === undefined ? USAGE_ROLE_LIMIT : options.maxRoles
  for (const [name, value] of [['maxSessions', maxSessions], ['maxJudgeSessions', maxJudgeSessions], ['maxRoles', maxRoles]]) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`createUsageTracker: options.${name} must be a positive integer when supplied`)
    }
  }

  const states = new Map()
  const roles = new Map()
  const judges = new Map()
  const locks = new Map()
  const ioWaiters = new Set()
  let activeIo = 0
  let disposed = false

  function touch(map, key, value) {
    if (map.has(key)) map.delete(key)
    map.set(key, value)
  }

  function trimToLimit(map, limit) {
    while (map.size > limit) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  function trimStates() {
    trimToLimit(states, maxSessions)
  }

  async function withLock(key, signal, operation) {
    throwIfAborted(signal)
    let waiters = locks.get(key)
    if (waiters === undefined) {
      waiters = new Set()
      locks.set(key, waiters)
    } else {
      await waitForTurn(waiters, signal)
    }
    try {
      throwIfAborted(signal)
      return await operation()
    } finally {
      if (!grantNext(waiters)) locks.delete(key)
    }
  }

  async function runIo(signal, operation) {
    throwIfAborted(signal)
    if (activeIo >= USAGE_IO_CONCURRENCY) await waitForTurn(ioWaiters, signal)
    else activeIo += 1
    try {
      throwIfAborted(signal)
      return await operation()
    } finally {
      if (!grantNext(ioWaiters)) activeIo -= 1
    }
  }

  function judgeRecordOf(sessionId) {
    let record = judges.get(sessionId)
    if (record === undefined) {
      record = { rows: new Map(), invalid: false }
      judges.set(sessionId, record)
    } else {
      touch(judges, sessionId, record)
    }
    return record
  }

  function onJudge(info) {
    if (disposed) return
    if (!isRecord(info)) throw new TypeError('onJudge: info must be an object')
    const sessionId = readField(info, 'sessionId')
    const provider = readField(info, 'provider')
    const model = readField(info, 'model')
    if (!isName(sessionId)) throw new TypeError('onJudge: sessionId must be a non-empty string')
    if (!isName(provider)) throw new TypeError('onJudge: provider must be a non-empty string')
    if (!isName(model)) throw new TypeError('onJudge: model must be a non-empty string')
    const kind = readField(info, 'kind')
    const rawUsage = readField(info, 'usage')
    const parsed = readUsage(rawUsage)
    if (isAuxiliaryUsageKind(kind)) {
      return auxiliary.record({
        kind, sessionId, provider: provider.trim(), model: model.trim(),
        callId: readField(info, 'callId'), phase: readField(info, 'phase'), parsed,
      })
    }
    const label = `${provider.trim()}/${model.trim()}`
    const record = judgeRecordOf(sessionId)
    let row = record.rows.get(label)
    if (row === undefined) {
      row = { acc: emptyAccumulator(), unreported: 0 }
      record.rows.set(label, row)
    }
    if (parsed.kind === 'none') {
      row.unreported += 1
    } else if (parsed.kind === 'invalid') {
      row.unreported += 1
      record.invalid = true
    } else {
      addCall(row.acc, parsed.value)
    }
    trimToLimit(judges, maxJudgeSessions)
  }

  function onRole(info) {
    if (disposed) return
    if (!isRecord(info)) throw new TypeError('onRole: info must be an object')
    const childId = readField(info, 'childId')
    const role = readField(info, 'role')
    const parentId = readField(info, 'parentId')
    if (!isName(childId)) throw new TypeError('onRole: childId must be a non-empty string')
    if (!isName(role)) throw new TypeError('onRole: role must be a non-empty string')
    if (!isName(parentId)) throw new TypeError('onRole: parentId must be a non-empty string')
    touch(roles, childId, { role: role.trim(), parentId })
    trimToLimit(roles, maxRoles)
  }

  async function report(sessionId, reportOptions = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('report: sessionId must be a non-empty string')
    }
    if (!isRecord(reportOptions)) {
      throw new TypeError('report: options must be an object when supplied')
    }
    const refresh = readField(reportOptions, 'refresh')
    if (refresh !== undefined && typeof refresh !== 'boolean') {
      throw new TypeError('report: options.refresh must be a boolean when supplied')
    }
    const signal = readField(reportOptions, 'signal')
    if (signal !== undefined && (signal === null || typeof signal !== 'object' || typeof readField(signal, 'aborted') !== 'boolean')) {
      throw new TypeError('report: options.signal must be an AbortSignal when supplied')
    }
    throwIfAborted(signal)

    const pending = withLock(`report:${sessionId}`, signal, () => collect().finally(trimStates))
    return abandonOnAbort(pending, signal)

    async function collect() {
      throwIfAborted(signal)
      const nowMs = now()
      const force = refresh === true
      const warnings = new Set()

      const sessionsService = serviceOf(ctx, 'sessions')
      const queryService = serviceOf(ctx, 'sessionQuery')
      const subagentsService = serviceOf(ctx, 'subagents')
      const persistenceService = serviceOf(ctx, 'sessionPersistence')

      const unreadableRoot = () => {
        const error = new Error('usage report: session log is unreadable')
        error.code = 'USAGE_SESSION_UNREADABLE'
        return error
      }

      let fallbackHeaders
      let fallbackChildren
      let coldListingComplete = false
      let headerDiscovery
      let useHeaderChildren = false

      async function buildHeaderMap() {
        if (fallbackHeaders !== undefined) return
        const headers = new Map()
        let complete = false
        if (queryService !== undefined && typeof queryService.listSessions === 'function') {
          try {
            const records = await runIo(signal, () => queryService.listSessions(signal))
            throwIfAborted(signal)
            if (Array.isArray(records)) {
              complete = true
              for (const record of records) {
                const link = headerLinkOf(readField(record, 'header'))
                if (link === null) complete = false
                else headers.set(link.id, link)
              }
            } else {
              warnings.add(WARNINGS.SUBTREE_INCOMPLETE)
            }
          } catch (error) {
            if (isAbortFailure(error, signal)) throw error
            warnings.add(WARNINGS.SUBTREE_INCOMPLETE)
          }
        }
        if (sessionsService !== undefined && typeof sessionsService.list === 'function') {
          try {
            const liveSessions = sessionsService.list()
            if (Array.isArray(liveSessions)) {
              for (const session of liveSessions) {
                const link = headerLinkOf(readField(session, 'header'))
                if (link !== null) headers.set(link.id, link)
              }
            }
          } catch {
          }
        }
        headers.set(root.link.id, root.link)
        fallbackHeaders = headers
        fallbackChildren = new Map()
        for (const link of headers.values()) {
          if (link.origin !== CHILD_ORIGIN || link.parentSession === null) continue
          let children = fallbackChildren.get(link.parentSession)
          if (children === undefined) {
            children = []
            fallbackChildren.set(link.parentSession, children)
          }
          children.push(link)
        }
        coldListingComplete = complete
      }

      const peekCache = new Map()
      const statMetaCache = new Map()
      async function statMeta(id) {
        if (statMetaCache.has(id)) return statMetaCache.get(id)
        let result = { status: 'unknown' }
        if (persistenceService !== undefined && typeof persistenceService.stat === 'function') {
          try {
            const snapshot = await runIo(signal, () => persistenceService.stat(id, signal === undefined ? undefined : { signal }))
            throwIfAborted(signal)
            if (snapshot === undefined || snapshot === null) {
              result = { status: 'absent' }
            } else {
              const link = headerLinkOf(readField(snapshot, 'header'))
              if (link === null || link.id !== id) {
                result = { status: 'unknown' }
              } else {
                const revision = readField(snapshot, 'revision')
                result = {
                  status: 'found',
                  link,
                  ...(typeof revision === 'string' && revision.length > 0 ? { revision } : {}),
                }
              }
            }
          } catch (error) {
            if (isAbortFailure(error, signal)) throw error
            result = { status: 'unknown' }
          }
        }
        statMetaCache.set(id, result)
        return result
      }

      async function peekHeader(id) {
        if (peekCache.has(id)) return peekCache.get(id)
        let result = { status: 'unknown' }
        let live
        if (sessionsService !== undefined && typeof sessionsService.get === 'function') {
          try {
            live = sessionsService.get(id)
          } catch {
            live = undefined
          }
        }
        if (live !== undefined && live !== null) {
          const link = headerLinkOf(readField(live, 'header'))
          result = link === null || link.id !== id
            ? { status: 'unknown' }
            : { status: 'found', link, live }
          peekCache.set(id, result)
          return result
        }
        if (fallbackHeaders !== undefined && fallbackHeaders.has(id)) {
          result = { status: 'found', link: fallbackHeaders.get(id), source: 'listing' }
          peekCache.set(id, result)
          return result
        }
        if (persistenceService !== undefined && typeof persistenceService.stat === 'function') {
          const meta = await statMeta(id)
          result = meta.status === 'found'
            ? {
              status: 'found',
              link: meta.link,
              ...(meta.revision === undefined ? {} : { revision: meta.revision }),
            }
            : { status: meta.status }
        } else {
          await (headerDiscovery ??= buildHeaderMap())
          if (fallbackHeaders.has(id)) {
            result = { status: 'found', link: fallbackHeaders.get(id) }
          } else if (coldListingComplete) {
            result = { status: 'absent' }
          }
          result.source = 'listing'
        }
        peekCache.set(id, result)
        return result
      }

      async function loadMember(id, item) {
        return withLock(`session:${id}`, signal, async () => {
          throwIfAborted(signal)
          let durable
          let activateHeaders = false
          if (item !== undefined) {
            durable = await peekHeader(id)
            throwIfAborted(signal)
            activateHeaders = durable.source === 'listing'
            if (durable.status !== 'found') {
              return { reason: durable.status === 'absent' ? 'missing-log' : 'unreadable', activateHeaders }
            }
            if (!isRealChild(durable.link, item.parentId)) return { excluded: true, activateHeaders }
          }
          let live
          let liveError
          if (sessionsService !== undefined && typeof sessionsService.get === 'function') {
            try {
              live = sessionsService.get(id)
            } catch (error) {
              liveError = error
            }
          }
          try {
            if (live !== undefined && live !== null) {
              const link = headerLinkOf(readField(live, 'header'))
              if (link === null || link.id !== id) return { reason: 'unreadable', activateHeaders }
              if (item !== undefined && !isRealChild(link, item.parentId)) return { excluded: true, activateHeaders }
              return { ok: true, state: await readLive(id, live, nowMs, link), activateHeaders }
            }
            if (durable?.live !== undefined) {
              let link = fallbackHeaders?.get(id)
              if (link === undefined) {
                const meta = await statMeta(id)
                throwIfAborted(signal)
                if (meta.status !== 'found') {
                  return { reason: meta.status === 'absent' ? 'missing-log' : 'unreadable' }
                }
                link = meta.link
              }
              if (!isRealChild(link, item.parentId)) return { excluded: true }
            }
            const coldConfirmed = sessionsService !== undefined
              && typeof sessionsService.get === 'function'
              && liveError === undefined
            return { ok: true, state: await readCold(id, force, nowMs, coldConfirmed, item?.parentId), activateHeaders }
          } catch (error) {
            if (isAbortFailure(error, signal)) throw error
            return { ok: false, error: liveError ?? error, activateHeaders }
          }
        })
      }

      function commitState(id, state) {
        if (!disposed) touch(states, id, state)
      }

      async function readLive(id, live, checkedAt, link) {
        const cut = inheritedCut(readField(live, 'inheritedEventCount'))
        const cached = states.get(id)
        let state
        if (cached !== undefined && cached.key === identityKey(link, cut)) {
          state = cached
          commitState(id, state)
        } else {
          if (cached !== undefined) states.delete(id)
          state = createSessionState(link, cut, checkedAt)
        }

        const seqValue = readField(live, 'seq')
        const knownEnd = typeof seqValue === 'number' && Number.isSafeInteger(seqValue) && seqValue >= cut

        if (knownEnd && state.nextSeq > seqValue) {
          states.delete(id)
          state = createSessionState(link, cut, checkedAt)
        }

        if (knownEnd) {
          if (state.nextSeq < seqValue) {
            try {
              const events = await readLiveRange(id, live, state.nextSeq, seqValue)
              throwIfAborted(signal)
              applyEvents(state, events)
              if (state.nextSeq < seqValue) throw new Error('live session read was incomplete')
            } catch (error) {
              if (isAbortFailure(error, signal)) throw error
              if (state.nextSeq === cut) throw error
              states.delete(id)
              state = createSessionState(link, cut, checkedAt)
              const events = await readLiveRange(id, live, cut, seqValue)
              throwIfAborted(signal)
              applyEvents(state, events)
              if (state.nextSeq < seqValue) throw new Error('live session read was incomplete')
            }
          }
        } else if (typeof live.readEvents === 'function') {
          let raw
          try {
            raw = await runIo(signal, () => live.readEvents(state.nextSeq))
            throwIfAborted(signal)
          } catch (error) {
            if (isAbortFailure(error, signal)) throw error
            if (state.nextSeq === cut) throw error
            states.delete(id)
            state = createSessionState(link, cut, checkedAt)
            raw = await runIo(signal, () => live.readEvents(cut))
            throwIfAborted(signal)
          }
          if (!Array.isArray(raw)) throw new Error('live session read did not return events')
          const events = raw
            .filter(event => isRecord(event) && typeof readField(event, 'seq') === 'number' && readField(event, 'seq') >= state.nextSeq)
            .sort((left, right) => readField(left, 'seq') - readField(right, 'seq'))
          for (let index = 0; index < events.length; index += 1) {
            if (readField(events[index], 'seq') !== state.nextSeq + index) {
              throw new Error('live session read was not contiguous')
            }
          }
          applyEvents(state, events)
        } else {
          throw new Error('live session cannot be read')
        }

        state.coldRevision = null
        state.checkedAt = checkedAt
        commitState(id, state)
        return state
      }

      async function readLiveRange(id, live, fromSeq, toSeq) {
        if (typeof live.readEvents !== 'function') throw new Error('live session cannot be read')
        const raw = await runIo(signal, () => live.readEvents(fromSeq, toSeq))
        throwIfAborted(signal)
        if (!Array.isArray(raw)) throw new Error('live session read did not return events')
        const events = raw.filter(event => {
          if (!isRecord(event)) return false
          const seq = readField(event, 'seq')
          return typeof seq === 'number' && seq >= fromSeq && seq < toSeq
        })
        if (events.length !== toSeq - fromSeq) {
          throw new Error('live session read did not cover the requested range')
        }
        for (let index = 0; index < events.length; index += 1) {
          if (readField(events[index], 'seq') !== fromSeq + index) {
            throw new Error('live session read was not contiguous')
          }
        }
        void id
        return events
      }

      async function readColdSnapshot(id) {
        if (queryService === undefined) throw new Error('no session query service')
        return runIo(signal, async () => {
          if (typeof queryService.observeSession === 'function') {
            const observation = await queryService.observeSession(id, {
              projectionMode: 'none',
              ...(signal === undefined ? {} : { signal }),
            })
            try {
              throwIfAborted(signal)
              if (!isRecord(observation)
                || !isRecord(readField(observation, 'header'))
                || !Array.isArray(readField(observation, 'events'))) {
                throw new Error('session query did not return a readable observation')
              }
              return {
                header: readField(observation, 'header'),
                inheritedEventCount: inheritedCut(readField(observation, 'inheritedEventCount')),
                events: readField(observation, 'events'),
              }
            } finally {
              try {
                observation?.dispose?.()
              } catch {
              }
            }
          }
          if (typeof queryService.readSession === 'function') {
            const snapshot = await queryService.readSession(id)
            throwIfAborted(signal)
            if (!isRecord(snapshot) || !isRecord(readField(snapshot, 'session')) || !Array.isArray(readField(snapshot, 'events'))) {
              throw new Error('session query did not return a readable log')
            }
            return {
              header: readField(snapshot, 'session'),
              inheritedEventCount: inheritedCut(readField(snapshot, 'inheritedEventCount')),
              events: readField(snapshot, 'events'),
            }
          }
          throw new Error('session query cannot read sessions')
        })
      }

      async function readCold(id, coldRefresh, checkedAt, coldConfirmed, parentId) {
        const cached = states.get(id)
        if (coldConfirmed && !coldRefresh && cached !== undefined
          && (parentId === undefined || isRealChild(cached.link, parentId))) {
          const age = checkedAt - cached.checkedAt
          if (age >= 0 && age < ttlMs) {
            commitState(id, cached)
            return cached
          }
          if (cached.coldRevision !== null && cached.coldRevision !== undefined) {
            const meta = await statMeta(id)
            throwIfAborted(signal)
            if (meta.status === 'found'
              && meta.revision !== undefined
              && meta.revision === cached.coldRevision
              && identityKey(meta.link, cached.cut) === cached.key) {
              cached.checkedAt = checkedAt
              commitState(id, cached)
              return cached
            }
          }
        }
        let revision = null
        if (persistenceService !== undefined && typeof persistenceService.stat === 'function') {
          const meta = await statMeta(id)
          throwIfAborted(signal)
          if (meta.status === 'found' && meta.revision !== undefined) revision = meta.revision
        }
        const snapshot = await readColdSnapshot(id)
        throwIfAborted(signal)
        const link = headerLinkOf(snapshot.header)
        if (link === null || link.id !== id) throw new Error('cold session has no matching header')
        const state = createSessionState(link, snapshot.inheritedEventCount, checkedAt)
        if (parentId !== undefined && !isRealChild(link, parentId)) return state
        const seen = new Set()
        const events = snapshot.events
          .filter(event => {
            if (!isRecord(event)) return false
            const seq = readField(event, 'seq')
            if (typeof seq !== 'number' || seq < state.cut || seen.has(seq)) return false
            seen.add(seq)
            return true
          })
          .sort((left, right) => readField(left, 'seq') - readField(right, 'seq'))
        applyEvents(state, events)
        state.coldRevision = revision
        state.checkedAt = checkedAt
        commitState(id, state)
        return state
      }

      let root
      try {
        const loaded = await loadMember(sessionId)
        if (!loaded.ok) throw loaded.error
        root = loaded.state
      } catch (error) {
        if (isAbortFailure(error, signal)) throw error
        throw unreadableRoot()
      }
      throwIfAborted(signal)

      let walker = null
      if (subagentsService !== undefined && typeof subagentsService.listDescendants === 'function') {
        let entries
        try {
          entries = await runIo(signal, () => subagentsService.listDescendants(sessionId, signal))
          throwIfAborted(signal)
        } catch (error) {
          if (isAbortFailure(error, signal)) throw error
          entries = undefined
        }
        if (entries !== undefined) walker = parseWalkerEntries(entries)
      }

      if (walker === null) {
        await buildHeaderMap()
        useHeaderChildren = true
      }

      const included = new Map([[sessionId, root]])
      const includedOrder = [sessionId]
      const unavailable = new Map()
      const catalogMeta = new Map()
      const excludedIds = new Set()
      const processed = new Set()
      const queued = new Set()
      const queue = []
      let excludedCount = 0

      function plan(item) {
        if (item.id === sessionId) return
        if (queued.has(item.id) || processed.has(item.id) || included.has(item.id)
          || unavailable.has(item.id) || excludedIds.has(item.id)) return
        queued.add(item.id)
        queue.push(item)
      }

      function absorbCatalogs(state) {
        for (const [childId, meta] of state.catalogs) {
          mergeChildMeta(catalogMeta, childId, meta)
          plan({ id: childId, parentId: state.link.id, source: 'catalog', mode: meta.mode })
        }
      }

      function enqueueHeaderChildren(parentId) {
        if (!useHeaderChildren || fallbackChildren === undefined) return
        const children = fallbackChildren.get(parentId)
        if (children === undefined) return
        for (const link of children) {
          const id = link.id
          if (id === parentId || id === sessionId) continue
          if (link.origin !== CHILD_ORIGIN || link.parentSession !== parentId) continue
          plan({ id, parentId, source: 'header' })
        }
      }

      function recordUnavailable(id, parentId, reason, item) {
        if (included.has(id) || unavailable.has(id) || excludedIds.has(id)) return
        const meta = catalogMeta.get(id)
        const name = pickName(meta?.name, item?.name)
        const label = pickName(meta?.label, item?.label)
        const mode = pickName(meta?.mode, item?.mode)
        unavailable.set(id, {
          sessionId: id,
          parentSessionId: parentId,
          name,
          label,
          mode,
          reason,
        })
      }

      function exclude(id) {
        if (included.has(id) || excludedIds.has(id)) return
        excludedIds.add(id)
        excludedCount += 1
      }

      function includeState(id, state) {
        if (included.has(id)) return
        included.set(id, state)
        includedOrder.push(id)
        absorbCatalogs(state)
        enqueueHeaderChildren(id)
      }

      if (walker !== null) {
        for (const entry of walker) {
          mergeChildMeta(catalogMeta, entry.id, {
            name: entry.name,
            label: entry.label,
            mode: entry.mode,
            parentId: entry.parentId,
          })
          plan({
            id: entry.id,
            parentId: entry.parentId,
            source: entry.kind === 'diagnostic' ? 'diagnostic' : 'walker',
            mode: entry.mode,
            name: entry.name,
            label: entry.label,
            reason: entry.reason,
          })
        }
      }
      absorbCatalogs(root)
      enqueueHeaderChildren(sessionId)

      const prefetch = new Map()
      try {
        for (let index = 0; index < queue.length; index += 1) {
          throwIfAborted(signal)
          const item = queue[index]
          if (processed.has(item.id)) continue
          processed.add(item.id)
          if (!included.has(item.parentId)) continue

          if (item.mode === 'external') {
            recordUnavailable(item.id, item.parentId, 'external', item)
            continue
          }

          const end = Math.min(queue.length, index + USAGE_IO_CONCURRENCY)
          for (let next = index; next < end; next += 1) {
            const candidate = queue[next]
            if (prefetch.has(next) || !included.has(candidate.parentId) || candidate.mode === 'external') continue
            const pending = loadMember(candidate.id, candidate).then(
              result => ({ result }),
              error => ({ failed: true, error }),
            )
            prefetch.set(next, pending)
          }
          const outcome = await prefetch.get(index)
          prefetch.delete(index)
          throwIfAborted(signal)
          if (outcome.failed) throw outcome.error
          const loaded = outcome.result
          if (loaded.activateHeaders && !useHeaderChildren) {
            useHeaderChildren = true
            for (const includedId of included.keys()) enqueueHeaderChildren(includedId)
          }
          if (loaded.excluded || (loaded.ok && !isRealChild(loaded.state.link, item.parentId))) {
            if (item.source !== 'header') exclude(item.id)
            continue
          }
          if (!loaded.ok) {
            if (isAbortFailure(loaded.error, signal)) throw loaded.error
            const reason = loaded.reason ?? (isNotFoundError(loaded.error) ? 'missing-log' : 'unreadable')
            recordUnavailable(item.id, item.parentId, reason, item)
            continue
          }
          includeState(item.id, loaded.state)
        }
      } finally {
        if (prefetch.size > 0) await Promise.all(prefetch.values())
      }

      for (const row of unavailable.values()) {
        const meta = catalogMeta.get(row.sessionId)
        if (meta === undefined) continue
        if (row.name === null) row.name = meta.name
        if (row.label === null) row.label = meta.label
        if (row.mode === null) row.mode = meta.mode
      }
      for (const row of unavailable.values()) {
        if (row.reason !== 'external') warnings.add(WARNINGS.SESSION_UNREADABLE)
      }

      const rootAcc = emptyAccumulator()
      const subagentAcc = emptyAccumulator()
      const byModel = new Map()
      const modelEfforts = new Map()
      const byEffort = new Map()
      const byAgent = new Map()
      const agentEfforts = new Map()
      const agentTypes = new Map()
      const agentTypeEfforts = new Map()
      const agentTypeSources = new Map()
      const councilRows = new Map()
      const councilEfforts = new Map()
      const eventKinds = { assistant: 0, attempt: 0, compaction: 0, other: 0 }
      let assistantWithoutUsage = 0
      let invalidUsageCalls = 0
      let unattributedUsageCalls = 0
      let activeSessions = 0

      for (const id of includedOrder) {
        const state = included.get(id)
        if (state === undefined) continue
        const isRoot = id === sessionId
        addBucket(isRoot ? rootAcc : subagentAcc, state.totals)
        mergeAccumulatorMap(byModel, state.byModel)
        mergeNestedAccumulatorMap(modelEfforts, state.byModelEffort)
        mergeAccumulatorMap(byEffort, state.byEffort)
        eventKinds.assistant += state.eventKinds.assistant
        eventKinds.attempt += state.eventKinds.attempt
        eventKinds.compaction += state.eventKinds.compaction
        eventKinds.other += state.eventKinds.other
        assistantWithoutUsage += state.assistantWithoutUsage
        invalidUsageCalls += state.invalidUsageCalls
        unattributedUsageCalls += state.unattributedUsageCalls
        if (state.totals.calls > 0) activeSessions += 1
        for (const code of state.warnings) warnings.add(code)

        const { type: agentType, source: roleSource } = classifyAgentType(
          id,
          state,
          isRoot,
          roles,
          catalogMeta,
        )
        let typeRow = agentTypes.get(agentType)
        if (typeRow === undefined) {
          typeRow = { acc: emptyAccumulator(), unreported: 0 }
          agentTypes.set(agentType, typeRow)
          agentTypeEfforts.set(agentType, new Map())
        }
        addBucket(typeRow.acc, state.totals)
        typeRow.unreported += state.assistantWithoutUsage
        mergeAccumulatorMap(agentTypeEfforts.get(agentType), state.byEffort)
        const previousSource = agentTypeSources.get(agentType)
        if (previousSource === undefined
          || ROLE_SOURCE_RANK[roleSource] > ROLE_SOURCE_RANK[previousSource]) {
          agentTypeSources.set(agentType, roleSource)
        }

        if (!isRoot) {
          const registered = roles.get(id)
          const actualParent = state.link.parentSession
          if (registered !== undefined
            && COUNCIL_ROLES.has(registered.role)
            && registered.parentId === actualParent
            && actualParent !== null
            && included.has(actualParent)
            && (state.totals.calls > 0 || state.assistantWithoutUsage > 0)) {
            let row = councilRows.get(registered.role)
            if (row === undefined) {
              row = { acc: emptyAccumulator(), unreported: 0 }
              councilRows.set(registered.role, row)
              councilEfforts.set(registered.role, new Map())
            }
            addBucket(row.acc, state.totals)
            row.unreported += state.assistantWithoutUsage
            mergeAccumulatorMap(councilEfforts.get(registered.role), state.byEffort)
          }
        }

        if (state.totals.calls === 0) continue
        let label
        if (isRoot) {
          label = ROOT_LABEL
        } else {
          const registered = roles.get(id)
          const actualParent = state.link.parentSession
          const meta = catalogMeta.get(id)
          if (registered !== undefined && registered.parentId === actualParent) {
            label = registered.role
          } else if (meta !== undefined && meta.name !== null) {
            label = meta.name
          } else if (state.descriptorLabel !== null) {
            label = state.descriptorLabel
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
        addBucket(agentAcc, state.totals)

        let effortAccs = agentEfforts.get(label)
        if (effortAccs === undefined) {
          effortAccs = new Map()
          agentEfforts.set(label, effortAccs)
        }
        mergeAccumulatorMap(effortAccs, state.byEffort)
      }

      const judgeRows = new Map()
      const treeIds = new Set([...included.keys(), ...unavailable.keys()])
      for (const id of treeIds) {
        const record = judges.get(id)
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

      const auxiliaryTreeIds = new Set(included.keys())
      for (const [id, { parentSessionId }] of unavailable) {
        const link = peekCache.get(id)?.link
        if (link !== undefined && isRealChild(link, parentSessionId)) auxiliaryTreeIds.add(id)
      }
      const supplemental = await runIo(signal, () => auxiliary.snapshot(auxiliaryTreeIds))
      throwIfAborted(signal)
      const auxiliaryRows = new Map()
      if (supplemental.storage === 'unavailable') warnings.add(WARNINGS.AUXILIARY_STORAGE_UNAVAILABLE)
      if (supplemental.unreconciled > 0) warnings.add(WARNINGS.AUXILIARY_UNRECONCILED)
      for (const record of supplemental.records) {
        const { kind, provider, model, status } = record
        const label = `${provider}/${model}`
        const key = JSON.stringify([kind, label])
        let row = auxiliaryRows.get(key)
        if (row === undefined) {
          row = { kind, label, acc: emptyAccumulator(), unreported: 0, pending: 0 }
          auxiliaryRows.set(key, row)
        }
        if (status === 'pending') {
          row.pending += 1
        } else if (status === 'unreported' || status === 'invalid') {
          row.unreported += 1
          if (status === 'invalid') warnings.add(WARNINGS.INVALID_USAGE)
        } else {
          addCall(row.acc, readUsage(record.usage).value)
        }
      }
      const sumByKind = new Map()
      for (const row of auxiliaryRows.values()) {
        let total = sumByKind.get(row.kind)
        if (total === undefined) {
          total = { kind: row.kind, label: row.kind, acc: emptyAccumulator(), unreported: 0, pending: 0 }
          sumByKind.set(row.kind, total)
        }
        addBucket(total.acc, row.acc)
        total.unreported += row.unreported
        total.pending += row.pending
      }
      const finishAuxiliaryRows = rows => [...rows]
        .sort((a, b) => compareLabels(a.kind, b.kind) || compareLabels(a.label, b.label))
        .map(({ kind, label, acc, unreported, pending }) => ({ kind, label, ...finalizeBucket(acc), unreported, pending }))
      const auxiliaryCalls = {
        history: 'untraceable',
        storage: supplemental.storage,
        unreconciled: supplemental.unreconciled,
        byKind: finishAuxiliaryRows(sumByKind.values()),
        byModel: finishAuxiliaryRows(auxiliaryRows.values()),
      }
      let auto
      if (reportAuto !== undefined) {
        try {
          auto = (await runIo(signal, () => reportAuto(sessionId))) ?? null
        } catch (error) {
          if (isAbortFailure(error, signal)) throw error
          warnings.add(WARNINGS.AUTO_DECISIONS_UNAVAILABLE)
          auto = null
        }
        throwIfAborted(signal)
      }

      const totalsAcc = emptyAccumulator()
      addBucket(totalsAcc, rootAcc)
      addBucket(totalsAcc, subagentAcc)

      const judgeList = [...judgeRows.keys()].sort(compareLabels).map(label => {
        const row = judgeRows.get(label)
        return {
          label,
          ...finalizeBucket(row.acc),
          unreported: row.unreported,
        }
      })

      const councilList = [...councilRows.keys()].sort(compareLabels).map(label => {
        const row = councilRows.get(label)
        return {
          label,
          ...finalizeBucket(row.acc),
          efforts: bucketRows(councilEfforts.get(label) ?? new Map()),
          unreported: row.unreported,
        }
      })

      const agentTypeList = [...agentTypes.keys()].sort(compareLabels)
        .filter(label => agentTypes.get(label).acc.calls > 0 || agentTypes.get(label).unreported > 0)
        .map(label => {
          const row = agentTypes.get(label)
          return {
            label,
            ...finalizeBucket(row.acc),
            efforts: bucketRows(agentTypeEfforts.get(label) ?? new Map()),
            unreported: row.unreported,
            roleSource: agentTypeSources.get(label) ?? 'unknown',
          }
        })

      const unavailableList = [...unavailable.values()]
        .sort((left, right) => compareLabels(left.sessionId, right.sessionId))

      trimToLimit(judges, maxJudgeSessions)
      trimToLimit(roles, maxRoles)

      const report = {
        totals: finalizeBucket(totalsAcc),
        rootTotals: finalizeBucket(rootAcc),
        subagentTotals: finalizeBucket(subagentAcc),
        byModel: nestedBucketRows(byModel, modelEfforts),
        byEffort: bucketRows(byEffort),
        byAgent: nestedBucketRows(byAgent, agentEfforts),
        byAgentType: agentTypeList,
        council: councilList,
        judges: judgeList,
        auxiliaryCalls,
        ...(reportAuto === undefined ? {} : { auto }),
        unavailable: unavailableList,
        range: {
          sessionCount: included.size,
          subagentCount: Math.max(0, included.size - 1),
          excludedNonSubagentCount: excludedCount,
          activeSessionCount: activeSessions,
          idleSessionCount: included.size - activeSessions,
          calls: totalsAcc.calls,
          assistantCalls: eventKinds.assistant,
          attemptCalls: eventKinds.attempt,
          compactionCalls: eventKinds.compaction,
          otherCalls: eventKinds.other,
          assistantWithoutUsage,
          unattributedUsageCalls,
          invalidUsageCalls,
        },
        warnings: [...warnings].sort(compareLabels),
      }
      const withMetadata = {
        schemaVersion: USAGE_SCHEMA_VERSION,
        sessionId,
        generatedAt: nowMs,
        ...report,
      }
      return {
        schemaVersion: USAGE_SCHEMA_VERSION,
        sessionId,
        generatedAt: nowMs,
        dataVersion: semanticDataVersion(withMetadata),
        ...report,
      }
    }
  }

  function dispose() {
    disposed = true
    states.clear()
    roles.clear()
    judges.clear()
    return auxiliary.close()
  }

  return { onJudge, onRole, report, dispose }
}

function parseWalkerEntries(entries) {
  if (!Array.isArray(entries)) return null
  const parsed = []
  for (const entry of entries) {
    if (!isRecord(entry)) return null
    const kind = readField(entry, 'kind')
    const id = readField(entry, 'id')
    const parentId = readField(entry, 'parentId')
    if (!isName(id) || !isName(parentId)) return null
    if (kind === 'child') {
      const mode = readField(entry, 'mode')
      if (!isName(mode)) return null
      const name = readField(entry, 'name')
      const label = readField(entry, 'label')
      parsed.push({
        kind: 'child',
        id,
        parentId,
        mode,
        name: isName(name) ? name.trim() : null,
        label: isName(label) ? label.trim() : null,
      })
    } else if (kind === 'diagnostic') {
      const reason = readField(entry, 'reason')
      if (!isName(reason)) return null
      parsed.push({ kind: 'diagnostic', id, parentId, mode: null, name: null, label: null, reason })
    } else {
      return null
    }
  }
  return parsed
}

function pickName(primary, secondary) {
  if (isName(primary)) return primary
  if (isName(secondary)) return secondary
  return null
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

function mergeNestedAccumulatorMap(target, source) {
  for (const [label, efforts] of source) {
    let existing = target.get(label)
    if (existing === undefined) {
      existing = new Map()
      target.set(label, existing)
    }
    mergeAccumulatorMap(existing, efforts)
  }
}

function nestedBucketRows(map, effortMap) {
  return [...map.keys()].sort(compareLabels).map(label => {
    const efforts = effortMap.get(label)
    return {
      label,
      ...finalizeBucket(map.get(label)),
      efforts: efforts === undefined ? [] : bucketRows(efforts),
    }
  })
}
