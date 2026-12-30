
import { isValidSessionId } from './usage-api.js'
import { isPlainObject } from './runtime-contract.js'
import { sessionSchemeWork } from './normalize-config.js'

export const SESSION_API_PATH = '/api/dsh-auto-slim/session'
export const SESSION_API_MAX_BODY_BYTES = 4096
export const SESSION_SETTINGS_DOMAIN = 'dsh_auto_slim_sessions'
export const SESSION_SETTINGS_TABLE = 'sessions'
const SESSION_SETTINGS_SCHEMA = 1
const STORAGE_OPEN_TIMEOUT_MS = 5_000
const EFFORT_VALIDATION_TIMEOUT_MS = 8_000

const DYNAMIC = 'dynamic'
const DEFAULT = 'default'
const FOLLOW = 'follow'
const EFFORT_POLICIES = new Set([DYNAMIC, DEFAULT, FOLLOW])
const STALE_WRITE = Symbol('session-settings.stale-write')
class InvalidSchemeError extends TypeError {}
const MANUAL_PERSIST_FAILURE_EVENT = 'session.manual.persist-failed'
const STALE_REPAIR_FAILURE_EVENT = 'session.stale-write-restore-failed'
const EFFORT_VALIDATION_STATUSES = new Set(['supported', 'unsupported', 'unavailable', 'pending'])
const EFFORT_STATUSES = new Set(['pending', 'failed'])
const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
})

function requireSessionId(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('session-settings: session id must be a non-empty string')
  }
  return value
}

function isValidSelection(value) {
  return typeof value === 'string' && value.length > 0
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function storedEntryOf(raw, sessionId) {
  if (!isPlainObject(raw) || raw.schema !== SESSION_SETTINGS_SCHEMA || raw.sessionId !== sessionId) {
    throw new TypeError('session-settings: stored record is invalid')
  }
  const entry = {}
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') throw new TypeError('session-settings: stored enabled is invalid')
    entry.enabled = raw.enabled
  }
  if (raw.schemeId !== undefined) {
    if (raw.schemeId !== null && !isValidSelection(raw.schemeId)) {
      throw new TypeError('session-settings: stored schemeId is invalid')
    }
    entry.schemeId = raw.schemeId
    entry.enabled = raw.schemeId !== null && raw.enabled !== false
  }
  if (raw.mainEffort !== undefined) {
    if (!isValidSelection(raw.mainEffort)) throw new TypeError('session-settings: stored mainEffort is invalid')
    entry.mainEffort = raw.mainEffort
  }
  if (raw.manual !== undefined) {
    if (typeof raw.manual !== 'boolean') throw new TypeError('session-settings: stored manual is invalid')
    entry.manual = raw.manual
  }
  return entry
}

function parseStoredRecord(raw) {
  if (!isPlainObject(raw) || typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) {
    throw new TypeError('session-settings: stored record needs a sessionId')
  }
  return { schema: SESSION_SETTINGS_SCHEMA, sessionId: raw.sessionId, ...storedEntryOf(raw, raw.sessionId) }
}

function sessionRecordOf(sessionId, entry) {
  const record = { schema: SESSION_SETTINGS_SCHEMA, sessionId }
  if (typeof entry?.enabled === 'boolean') record.enabled = entry.enabled
  if (entry?.schemeId === null || isValidSelection(entry?.schemeId)) record.schemeId = entry.schemeId
  if (isValidSelection(entry?.mainEffort)) record.mainEffort = entry.mainEffort
  if (typeof entry?.manual === 'boolean') record.manual = entry.manual
  return record
}

const SESSION_VALUE_SCHEMA = {
  parse: parseStoredRecord,
  safeParse(value) {
    try {
      return { success: true, data: parseStoredRecord(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

const SESSION_DOMAIN_SPEC = Object.freeze({
  name: SESSION_SETTINGS_DOMAIN,
  version: SESSION_SETTINGS_SCHEMA,
  layout: 'single',
  tables: Object.freeze({
    [SESSION_SETTINGS_TABLE]: Object.freeze({ valueSchema: SESSION_VALUE_SCHEMA }),
  }),
})

function storageDomainOf(options) {
  if (options === null || typeof options !== 'object') return undefined
  const storage = options.storageDomain
  return storage !== null && typeof storage === 'object' && typeof storage.open === 'function'
    ? storage
    : undefined
}

function sessionPatchOf(patch) {
  if (!isPlainObject(patch)) throw new TypeError('session-settings: patch must be an object')
  const keys = Object.keys(patch)
  if (keys.length !== 1) throw new TypeError('session-settings: patch must name exactly one field')
  if (keys[0] === 'enabled') {
    if (typeof patch.enabled !== 'boolean') throw new TypeError('session-settings: enabled must be a boolean')
    return { enabled: patch.enabled }
  }
  if (keys[0] === 'schemeId') {
    if (patch.schemeId !== null && !isValidSelection(patch.schemeId)) {
      throw new TypeError('session-settings: schemeId must be a non-empty string or null')
    }
    return { schemeId: patch.schemeId }
  }
  if (keys[0] === 'mainEffort') {
    if (!isValidSelection(patch.mainEffort)) {
      throw new TypeError('session-settings: mainEffort must be a non-empty string')
    }
    return { mainEffort: patch.mainEffort }
  }
  throw new TypeError('session-settings: patch may only contain enabled, schemeId or mainEffort')
}

function globalEnabled(global) {
  return typeof global?.enabled === 'boolean' ? global.enabled : true
}

function globalMainEffort(global) {
  const value = global?.mainEffort
  return typeof value === 'string' && value.length > 0 ? value : DYNAMIC
}

const schemesBySnapshot = new WeakMap()

function sessionSchemes(global) {
  if (!Array.isArray(global.schemes)) return undefined
  const cached = schemesBySnapshot.get(global)
  if (cached) return cached
  const byId = new Map()
  const schemes = []
  for (const scheme of global.schemes) {
    if (!isPlainObject(scheme) || !isValidSelection(scheme.id) || byId.has(scheme.id)) continue
    try {
      byId.set(scheme.id, sessionSchemeWork(scheme, global))
    } catch (error) {
      if (error instanceof TypeError) continue
      throw error
    }
    schemes.push(Object.freeze({ id: scheme.id, name: typeof scheme.name === 'string' ? scheme.name : '' }))
  }
  const result = { byId, schemes: Object.freeze(schemes) }
  if (Object.isFrozen(global)) schemesBySnapshot.set(global, result)
  return result
}

function valuesOf(entry, global, options = sessionSchemes(global)) {
  const enabled = typeof entry?.enabled === 'boolean' ? entry.enabled : globalEnabled(global)
  const schemeId = enabled ? entry?.schemeId ?? global.activeScheme : null
  const work = options?.byId.get(schemeId)
  const mainEffort = entry?.manual === true
    ? FOLLOW
    : entry?.mainEffort ?? globalMainEffort(work ?? global)
  if ((!options || global.activeScheme === undefined) && !entry?.schemeId) return { enabled, mainEffort }
  const schemes = options?.schemes ?? []
  if (entry?.schemeInvalid || (enabled && !work)) {
    return { enabled: false, mainEffort, schemes, schemeId: null, schemeInvalid: true }
  }
  return { enabled, mainEffort, schemes, schemeId }
}

function entryState(entry) {
  if (entry === undefined) return ''
  return JSON.stringify([
    typeof entry.enabled === 'boolean' ? entry.enabled : null,
    entry.schemeId,
    typeof entry.mainEffort === 'string' ? entry.mainEffort : null,
    entry.manual === true,
  ])
}

export function createSessionSettings(store, options = {}) {
  if (store === null || typeof store !== 'object' || typeof store.current !== 'function') {
    throw new TypeError('createSessionSettings: store must expose current()')
  }

  const sessions = new Map()
  const listeners = new Set()
  const effortStatuses = new Map()
  const writeIntents = new Map()
  const manualPersistenceFailures = new Map()
  const storageDomain = storageDomainOf(options)
  const onPersistenceIssue = options !== null && typeof options === 'object'
    && typeof options.onPersistenceIssue === 'function'
    ? options.onPersistenceIssue
    : undefined
  let effortValidator
  let domain
  let table
  let readyPromise
  let persistChain = Promise.resolve()
  let disposing = false
  let disposalPromise

  function ready() {
    if (storageDomain === undefined) return Promise.resolve()
    if (readyPromise !== undefined) return readyPromise
    readyPromise = (async () => {
      let opened, timer
      let expired = false
      try {
        const timeoutMs = Number.isSafeInteger(options?.storageOpenTimeoutMs) && options.storageOpenTimeoutMs > 0
          ? options.storageOpenTimeoutMs : STORAGE_OPEN_TIMEOUT_MS
        const opening = Promise.resolve().then(() => storageDomain.open(SESSION_DOMAIN_SPEC)).then(value => {
          if (expired) void closeQuietly(value)
          return value
        })
        opened = await Promise.race([opening, new Promise(resolve => {
          timer = setTimeout(() => { expired = true; resolve(undefined) }, timeoutMs)
        })])
        const candidate = typeof opened?.table === 'function' ? opened.table(SESSION_SETTINGS_TABLE) : undefined
        if (candidate === undefined || typeof candidate.get !== 'function' || typeof candidate.put !== 'function') {
          throw new Error('session-settings: storage domain lacks the sessions table')
        }
        domain = opened
        table = candidate
      } catch {
        if (opened !== undefined) void closeQuietly(opened)
        domain = undefined
        table = undefined
      } finally {
        clearTimeout(timer)
      }
    })()
    return readyPromise
  }

  async function closeQuietly(opened) {
    try { await opened?.close?.() } catch {  }
  }

  function readGlobal() {
    const value = store.current()
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  function entryFor(id, strict = false) {
    if (sessions.has(id)) return sessions.get(id)
    if (table === undefined) return undefined
    try {
      const raw = table.get(id)
      if (raw === undefined) return undefined
      const entry = storedEntryOf(raw, id)
      sessions.set(id, entry)
      return entry
    } catch (error) {
      if (strict) throw error
      // An unreadable override must not inherit a potentially broader global scheme.
      return { schemeInvalid: true }
    }
  }

  function publish(id, values, patch) {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue
      try {
        const result = listener(id, { enabled: values.enabled, mainEffort: values.mainEffort }, { ...patch })
        if (result !== null
          && (typeof result === 'object' || typeof result === 'function')
          && typeof result.then === 'function') {
          void Promise.resolve(result).then(undefined, () => {})
        }
      } catch {
      }
    }
  }

  function beginSessionWrite(id) {
    const sessionId = requireSessionId(id)
    const token = {}
    if (disposing) return token
    writeIntents.set(sessionId, token)
    return token
  }

  function isSessionWriteCurrent(id, token) {
    const sessionId = requireSessionId(id)
    return writeIntents.get(sessionId) === token
  }

  function releaseSessionWrite(id, token) {
    const sessionId = requireSessionId(id)
    if (writeIntents.get(sessionId) === token) writeIntents.delete(sessionId)
  }

  function getSession(id) {
    const sessionId = requireSessionId(id)
    const global = readGlobal()
    return valuesOf(entryFor(sessionId), global)
  }

  function effectiveConfig(id) {
    const sessionId = requireSessionId(id)
    const global = readGlobal()
    const options = sessionSchemes(global)
    const { enabled, mainEffort, schemeId, schemeInvalid } = valuesOf(entryFor(sessionId), global, options)
    if (schemeId) return { ...global, ...options.byId.get(schemeId), activeScheme: schemeId, enabled, mainEffort }
    return { ...global, enabled, mainEffort, ...(schemeInvalid && { activeScheme: null }) }
  }

  function planSessionChange(sessionId, nextPatch) {
    const global = readGlobal()
    const entry = entryFor(sessionId, true)
    const options = sessionSchemes(global)
    const before = valuesOf(entry, global, options)
    const beforeState = entryState(entry)
    const next = entry === undefined ? {} : { ...entry }

    if ('mainEffort' in nextPatch) {
      next.mainEffort = nextPatch.mainEffort
      next.manual = false
    } else {
      if ('schemeId' in nextPatch) {
        const { schemeId } = nextPatch
        if (schemeId !== null && !options?.byId.has(schemeId)) {
          throw new InvalidSchemeError('session-settings: unknown or invalid scheme')
        }
        next.schemeId = schemeId
        next.enabled = schemeId !== null
        if (next.enabled && before.enabled && !next.manual) next.mainEffort ??= before.mainEffort
        if (next.enabled && !before.enabled) nextPatch = { schemeId, enabled: true }
      } else {
        next.enabled = nextPatch.enabled
        delete next.schemeId
      }
      if (next.enabled && !before.enabled) {
        next.mainEffort = DYNAMIC
        next.manual = false
      }
    }
    return { global, entry, before, beforeState, next, patch: nextPatch }
  }

  function commitSessionChange(sessionId, plan) {
    const { global, before, beforeState, next, patch } = plan
    sessions.set(sessionId, next)
    effortStatuses.delete(sessionId)
    writeIntents.delete(sessionId)
    const after = valuesOf(next, global)
    if (beforeState !== entryState(next)
      || before.enabled !== after.enabled
      || before.mainEffort !== after.mainEffort) {
      publish(sessionId, after, patch)
    }
    return { ...after }
  }

  function setSession(id, patch) {
    const sessionId = requireSessionId(id)
    const nextPatch = sessionPatchOf(patch)
    return commitSessionChange(sessionId, planSessionChange(sessionId, nextPatch))
  }

  function queuePersist(operation) {
    const result = persistChain.then(operation, operation)
    persistChain = result.then(() => undefined, () => undefined)
    return result
  }

  function reportPersistenceIssue(type, sessionId) {
    if (type === MANUAL_PERSIST_FAILURE_EVENT) {
      manualPersistenceFailures.set(sessionId, (manualPersistenceFailures.get(sessionId) ?? 0) + 1)
    }
    if (onPersistenceIssue === undefined) return
    try {
      const result = onPersistenceIssue({ type, sessionId })
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).then(undefined, () => {})
      }
    } catch {
    }
  }

  function staleView(sessionId) {
    const view = { ...getSession(sessionId) }
    return Object.defineProperty(view, STALE_WRITE, { value: true })
  }

  function setSessionPersisted(id, patch, intent) {
    const sessionId = requireSessionId(id)
    const nextPatch = sessionPatchOf(patch)
    if (disposing) return Promise.resolve(staleView(sessionId))
    if (table === undefined) return setSession(sessionId, nextPatch)
    const ownsIntent = intent === undefined
    const writeIntent = ownsIntent ? beginSessionWrite(sessionId) : intent
    return queuePersist(async () => {
      let placeholder = false
      let restore = false
      try {
        if (table === undefined) return setSession(sessionId, nextPatch)
        if (!isSessionWriteCurrent(sessionId, writeIntent)) return staleView(sessionId)
        const plan = planSessionChange(sessionId, nextPatch)
        if (!sessions.has(sessionId)) {
          sessions.set(sessionId, plan.entry)
          placeholder = plan.entry === undefined
        }
        await table.put(sessionId, sessionRecordOf(sessionId, plan.next))
        // Selection validity and the enable transition can change while the row is being written.
        restore = true
        if (!isSessionWriteCurrent(sessionId, writeIntent)) return staleView(sessionId)
        const confirmed = planSessionChange(sessionId, nextPatch)
        if (entryState(confirmed.next) !== entryState(plan.next)) return staleView(sessionId)
        restore = false
        return commitSessionChange(sessionId, confirmed)
      } finally {
        if (restore) {
          try {
            await table.put(sessionId, sessionRecordOf(sessionId, sessions.get(sessionId) ?? {}))
          } catch {
            // Keep the cold placeholder so a failed repair cannot expose the unconfirmed row.
            placeholder = false
            reportPersistenceIssue(STALE_REPAIR_FAILURE_EVENT, sessionId)
          }
        }
        if (placeholder && sessions.get(sessionId) === undefined) sessions.delete(sessionId)
        if (ownsIntent) releaseSessionWrite(sessionId, writeIntent)
      }
    })
  }

  function setManual(id) {
    const sessionId = requireSessionId(id)
    if (disposing) return
    let current
    try {
      current = entryFor(sessionId, true)
    } catch {
      writeIntents.delete(sessionId)
      reportPersistenceIssue(MANUAL_PERSIST_FAILURE_EVENT, sessionId)
      return
    }
    const entry = { ...(current ?? {}), manual: true }
    sessions.set(sessionId, entry)
    effortStatuses.delete(sessionId)
    writeIntents.delete(sessionId)
    if (table !== undefined) {
      const persisted = queuePersist(async () => {
        if (table === undefined) return
        await table.put(sessionId, sessionRecordOf(sessionId, sessions.get(sessionId) ?? entry))
      })
      void persisted.then(undefined, () => {
        reportPersistenceIssue(MANUAL_PERSIST_FAILURE_EVENT, sessionId)
      })
    }
  }

  function manualPersistenceFailureCount(id) {
    const sessionId = requireSessionId(id)
    return manualPersistenceFailures.get(sessionId) ?? 0
  }

  function registerEffortValidator(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('session-settings: effort validator must be a function')
    }
    effortValidator = fn
    return () => {
      if (effortValidator === fn) effortValidator = undefined
    }
  }

  async function validateMainEffort(id, value, signal) {
    const sessionId = requireSessionId(id)
    if (typeof value !== 'string' || value.length === 0) return 'unsupported'
    if (EFFORT_POLICIES.has(value)) return 'supported'
    if (typeof effortValidator !== 'function') return 'unavailable'
    let result
    try {
      result = await effortValidator(sessionId, value, signal)
    } catch {
      return 'unavailable'
    }
    if (result !== null && typeof result === 'object') result = result.status
    return EFFORT_VALIDATION_STATUSES.has(result) ? result : 'unavailable'
  }

  function reportEffortStatus(id, value, status) {
    const sessionId = requireSessionId(id)
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError('session-settings: effort status needs a value')
    }
    const values = valuesOf(entryFor(sessionId), readGlobal())
    if (values.mainEffort !== value) return
    if (status === undefined || status === null || status === 'ok') {
      effortStatuses.delete(sessionId)
      return
    }
    if (!EFFORT_STATUSES.has(status)) {
      throw new TypeError('session-settings: effort status must be pending, failed or ok')
    }
    effortStatuses.set(sessionId, { value, status })
  }

  function effortStatusOf(id) {
    const sessionId = requireSessionId(id)
    const record = effortStatuses.get(sessionId)
    if (record === undefined) return undefined
    const global = readGlobal()
    const values = valuesOf(entryFor(sessionId), global)
    if (values.mainEffort !== record.value || EFFORT_POLICIES.has(record.value)) {
      if (values.mainEffort !== record.value) effortStatuses.delete(sessionId)
      return undefined
    }
    return record.status
  }

  function subscribeSession(fn) {
    if (typeof fn !== 'function') throw new TypeError('session-settings: subscribeSession expects a function')
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  }

  function clearSessionState() {
    sessions.clear()
    listeners.clear()
    effortStatuses.clear()
    writeIntents.clear()
    manualPersistenceFailures.clear()
    effortValidator = undefined
  }

  function disposeSessions() {
    if (storageDomain === undefined) {
      clearSessionState()
      return undefined
    }
    if (disposalPromise !== undefined) return disposalPromise
    disposing = true
    const disposal = (async () => {
      try {
        if (readyPromise !== undefined) await readyPromise
        await persistChain
        clearSessionState()
        const current = domain
        domain = undefined
        table = undefined
        if (current !== undefined) {
          try {
            await current.close()
          } catch {
          }
        }
      } finally {
        disposing = false
        if (disposalPromise === disposal) disposalPromise = undefined
      }
    })()
    disposalPromise = disposal
    return disposal
  }

  return {
    ...store,
    ready,
    effectiveConfig,
    subscribeSession,
    getSession,
    setSession,
    setSessionPersisted,
    setManual,
    manualPersistenceFailureCount,
    beginSessionWrite,
    isSessionWriteCurrent,
    releaseSessionWrite,
    registerEffortValidator,
    validateMainEffort,
    reportEffortStatus,
    effortStatusOf,
    disposeSessions,
  }
}

function headerOf(request, name) {
  const headers = request?.headers
  if (headers === null || headers === undefined || typeof headers.get !== 'function') return null
  try {
    return headers.get(name)
  } catch {
    return null
  }
}

function mediaTypeOf(request) {
  const value = headerOf(request, 'content-type')
  if (typeof value !== 'string') return ''
  return value.split(';', 1)[0].trim().toLowerCase()
}

export function isSameOriginWrite(request, url) {
  const site = headerOf(request, 'sec-fetch-site')
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return false
  const originHeader = headerOf(request, 'origin')
  if (originHeader === null || originHeader === undefined) return true
  let origin
  try {
    origin = new URL(originHeader)
  } catch {
    return false
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false
  const host = headerOf(request, 'host') ?? url.host
  try {
    return new URL(`${origin.protocol}//${host}`).host === origin.host
  } catch {
    return false
  }
}

function projectView(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { enabled, mainEffort } = value
  if (typeof enabled !== 'boolean' || typeof mainEffort !== 'string' || mainEffort.length === 0) return undefined
  const view = { enabled, mainEffort }
  if (Array.isArray(value.schemes)) {
    view.schemes = value.schemes.filter(s => isValidSelection(s?.id) && typeof s.name === 'string')
      .map(({ id, name }) => ({ id, name }))
    view.schemeId = enabled && isValidSelection(value.schemeId) ? value.schemeId : null
    if (value.schemeInvalid === true) view.schemeInvalid = true
  }
  return view
}

function jsonResponse(body, status = 200, headers = undefined) {
  return new Response(JSON.stringify(body ?? null), {
    status,
    headers: headers === undefined ? JSON_HEADERS : { ...JSON_HEADERS, ...headers },
  })
}

function untilAborted(signal, operation) {
  if (!signal) return Promise.resolve().then(operation)
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => { signal.throwIfAborted(); return operation() }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

export async function readBoundedJson(request, limit) {
  const declared = headerOf(request, 'content-length')
  if (declared !== null && declared !== undefined) {
    const text = declared.trim()
    if (!/^\d+$/.test(text)) return { error: 'bad_request' }
    if (Number(text) > limit) return { error: 'payload_too_large' }
  }
  const timeout = AbortSignal.timeout(EFFORT_VALIDATION_TIMEOUT_MS)
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
  let reader, text = "", bytes = 0
  try {
    reader = request.body?.getReader()
    const decoder = new TextDecoder()
    while (reader) {
      const { done, value } = await untilAborted(signal, () => reader.read())
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) return { error: 'payload_too_large' }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } catch {
    return { error: 'bad_request' }
  } finally {
    reader?.releaseLock()
  }
  try {
    return { value: JSON.parse(text) }
  } catch {
    return { error: 'invalid_json' }
  }
}

function normalizeEffortVerdict(value) {
  if (value !== null && typeof value === 'object') value = value.status
  return EFFORT_VALIDATION_STATUSES.has(value) ? value : 'unavailable'
}

async function validateRequestedEffort(settings, sessionId, value, signal) {
  if (EFFORT_POLICIES.has(value)) return 'supported'
  if (typeof settings.validateMainEffort !== 'function') return 'unavailable'
  try {
    return normalizeEffortVerdict(await untilAborted(signal, () => settings.validateMainEffort(sessionId, value, signal)))
  } catch {
    return 'unavailable'
  }
}

function beginWriteIntent(settings, sessionId) {
  if (typeof settings.beginSessionWrite !== 'function') return undefined
  try {
    return settings.beginSessionWrite(sessionId)
  } catch {
    return undefined
  }
}

function writeIntentCurrent(settings, sessionId, intent) {
  if (intent === undefined) return true
  if (typeof settings.isSessionWriteCurrent !== 'function') return true
  try {
    return settings.isSessionWriteCurrent(sessionId, intent) === true
  } catch {
    return false
  }
}

function releaseWriteIntent(settings, sessionId, intent) {
  if (intent === undefined || typeof settings.releaseSessionWrite !== 'function') return
  try {
    settings.releaseSessionWrite(sessionId, intent)
  } catch {
  }
}

function sessionEffortStatus(settings, sessionId) {
  if (typeof settings.effortStatusOf !== 'function') return undefined
  try {
    const status = settings.effortStatusOf(sessionId)
    return status === 'pending' || status === 'failed' ? status : undefined
  } catch {
    return undefined
  }
}

function withEffortStatus(view, status) {
  return status === undefined ? view : { ...view, effortStatus: status }
}

export function createSessionHandler(settings) {
  if (settings === null || typeof settings !== 'object'
    || typeof settings.getSession !== 'function'
    || typeof settings.setSession !== 'function') {
    throw new TypeError('session-settings: settings must expose getSession(id) and setSession(id, patch)')
  }

  return async function handleSessionRequest(request) {
    if (request === null || typeof request !== 'object' || typeof request.url !== 'string') {
      return jsonResponse({ error: 'bad_request' }, 400)
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' })
    }
    let url
    try {
      url = new URL(request.url)
    } catch {
      return jsonResponse({ error: 'bad_request' }, 400)
    }
    if (url.pathname !== SESSION_API_PATH) return jsonResponse({ error: 'not_found' }, 404)
    const ids = url.searchParams.getAll('sessionId')
    if (ids.length !== 1 || !isValidSessionId(ids[0])) {
      return jsonResponse({ error: 'invalid_session_id' }, 400)
    }
    const sessionId = ids[0]

    if (request.method === 'GET') {
      try {
        const view = projectView(await settings.getSession(sessionId))
        if (view === undefined) return jsonResponse({ error: 'session_unavailable' }, 500)
        return jsonResponse(withEffortStatus(view, sessionEffortStatus(settings, sessionId)))
      } catch {
        return jsonResponse({ error: 'session_unavailable' }, 500)
      }
    }

    if (!isSameOriginWrite(request, url)) return jsonResponse({ error: 'forbidden' }, 403)
    if (mediaTypeOf(request) !== 'application/json') {
      return jsonResponse({ error: 'unsupported_media_type' }, 415)
    }
    const body = await readBoundedJson(request, SESSION_API_MAX_BODY_BYTES)
    if (body.error !== undefined) {
      return jsonResponse({ error: body.error }, body.error === 'payload_too_large' ? 413 : 400)
    }
    let patch
    try {
      patch = sessionPatchOf(body.value)
    } catch {
      return jsonResponse({ error: 'invalid_patch' }, 400)
    }
    if (request.signal?.aborted) return jsonResponse({ error: 'request_cancelled' }, 408)
    const writeIntent = beginWriteIntent(settings, sessionId)
    try {
      let pendingStatus
      if ('mainEffort' in patch) {
        const deadline = AbortSignal.timeout(EFFORT_VALIDATION_TIMEOUT_MS)
        const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline
        const validation = await validateRequestedEffort(settings, sessionId, patch.mainEffort, signal)
        if (!writeIntentCurrent(settings, sessionId, writeIntent)) {
          return jsonResponse({ error: 'stale_selection' }, 409)
        }
        if (request.signal?.aborted) return jsonResponse({ error: 'request_cancelled' }, 408)
        if (validation === 'unsupported') return jsonResponse({ error: 'unsupported_effort' }, 400)
        if (validation === 'unavailable') return jsonResponse({ error: 'effort_unavailable' }, 503)
        if (validation === 'pending') pendingStatus = 'pending'
      }
      if (request.signal?.aborted) return jsonResponse({ error: 'request_cancelled' }, 408)
      if (!writeIntentCurrent(settings, sessionId, writeIntent)) {
        return jsonResponse({ error: 'stale_selection' }, 409)
      }
      try {
        const write = typeof settings.setSessionPersisted === 'function'
          ? settings.setSessionPersisted(sessionId, patch, writeIntent)
          : settings.setSession(sessionId, patch)
        const rawWritten = await write
        if (rawWritten !== null && typeof rawWritten === 'object' && rawWritten[STALE_WRITE] === true) {
          return jsonResponse({ error: 'stale_selection' }, 409)
        }
        const written = projectView(rawWritten)
        if (pendingStatus === 'pending' && typeof settings.reportEffortStatus === 'function') {
          try {
            await settings.reportEffortStatus(sessionId, patch.mainEffort, 'pending')
          } catch {
          }
        }
        const view = written ?? projectView(await settings.getSession(sessionId))
        if (view === undefined) return jsonResponse({ error: 'session_unavailable' }, 500)
        return jsonResponse(withEffortStatus(view, pendingStatus ?? sessionEffortStatus(settings, sessionId)))
      } catch (error) {
        if (error instanceof InvalidSchemeError) return jsonResponse({ error: 'invalid_scheme' }, 400)
        return jsonResponse({ error: 'session_unavailable' }, 500)
      }
    } finally {
      releaseWriteIntent(settings, sessionId, writeIntent)
    }
  }
}

export function mountSessionApi(connection, settings) {
  if (connection === null || typeof connection !== 'object'
    || connection.fetch === null || typeof connection.fetch !== 'object'
    || typeof connection.fetch.register !== 'function') {
    throw new TypeError('session-settings: connection.fetch.register() is required')
  }
  return connection.fetch.register({
    path: SESSION_API_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'streaming',
    fetch: createSessionHandler(settings),
  })
}
