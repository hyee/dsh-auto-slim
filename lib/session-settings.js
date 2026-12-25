// Per-session settings layered over the plugin's global configuration store.
//
// The session menu owns only two fields: the plugin switch (`enabled`) and
// the main-session effort (`mainEffort`). They are kept in a Map owned by one
// plugin instance and overlaid lazily on the current global snapshot, so the
// global store stays the single source for every other setting. Entries are
// never evicted by reads or global updates; `disposeSessions()` is the
// lifecycle cleanup called by the host entry on teardown.
//
// A host-side manual effort selection is recorded with `setManual()`. It
// forces `mainEffort: 'follow'` for that session but deliberately does not
// notify session subscribers, because a notification would restart the main
// controller. Tuning judge parameters, changing roles/council options, other
// sessions and global defaults do not lift it; only an explicit write for that
// same session (selecting an effort, or switching it on) clears the takeover.
//
// Explicit adapter efforts are validated by a hook registered by the mounted
// main-effort controller (which owns the live Agent and host `llm`). Plugin
// policy tokens (`dynamic`, `default`, `follow`) are never sent to that hook.
// Known-unsupported levels are rejected before a write; unverifiable levels are
// rejected with a distinct error; only a not-yet-loaded session may be stored
// as `pending` and is re-validated before its next request.
// Each POST holds a per-session write-intent token across that validation; a
// newer POST, any session write, or a host manual takeover clears it, and the
// superseded request returns `stale_selection` without writing.

import { isValidSessionId } from './usage-api.js'
import { isPlainObject } from './runtime-contract.js'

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

function isValidMainEffort(value) {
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
  if (raw.mainEffort !== undefined) {
    if (!isValidMainEffort(raw.mainEffort)) throw new TypeError('session-settings: stored mainEffort is invalid')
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
  if (isValidMainEffort(entry?.mainEffort)) record.mainEffort = entry.mainEffort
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

/**
 * Strict patch validation: exactly one of the two menu fields, with the
 * declared type. Unknown or missing fields are rejected rather than ignored.
 * @param {unknown} patch - candidate patch.
 * @returns {{ enabled: boolean } | { mainEffort: string }} normalized copy.
 */
function sessionPatchOf(patch) {
  if (!isPlainObject(patch)) throw new TypeError('session-settings: patch must be an object')
  const keys = Object.keys(patch)
  if (keys.length !== 1) throw new TypeError('session-settings: patch must name exactly one field')
  if (keys[0] === 'enabled') {
    if (typeof patch.enabled !== 'boolean') throw new TypeError('session-settings: enabled must be a boolean')
    return { enabled: patch.enabled }
  }
  if (keys[0] === 'mainEffort') {
    if (typeof patch.mainEffort !== 'string' || patch.mainEffort.length === 0
      || patch.mainEffort.trim() !== patch.mainEffort
      || /[\u0000-\u001f\u007f]/.test(patch.mainEffort)) {
      throw new TypeError('session-settings: mainEffort must be a non-empty string')
    }
    return { mainEffort: patch.mainEffort }
  }
  throw new TypeError('session-settings: patch may only contain enabled or mainEffort')
}

function globalEnabled(global) {
  return typeof global?.enabled === 'boolean' ? global.enabled : true
}

function globalMainEffort(global) {
  const value = global?.mainEffort
  return typeof value === 'string' && value.length > 0 ? value : DYNAMIC
}

function valuesOf(entry, global) {
  const enabled = typeof entry?.enabled === 'boolean' ? entry.enabled : globalEnabled(global)
  const mainEffort = entry?.manual === true
    ? FOLLOW
    : (typeof entry?.mainEffort === 'string' && entry.mainEffort.length > 0
      ? entry.mainEffort
      : globalMainEffort(global))
  return { enabled, mainEffort }
}

function entryState(entry) {
  if (entry === undefined) return ''
  return JSON.stringify([
    typeof entry.enabled === 'boolean' ? entry.enabled : null,
    typeof entry.mainEffort === 'string' ? entry.mainEffort : null,
    entry.manual === true,
  ])
}

/**
 * Extend one global config store with per-session overrides.
 * @param {object} store - store exposing current(); all other members are preserved.
 * @returns {object} the extended store with the session methods below.
 */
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

  /**
   * Open the optional durable session-override table. A missing storage
   * facility keeps the old process-local mode; a failed open degrades to it
   * without preventing the plugin from mounting.
   */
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
    try { await opened?.close?.() } catch { /* An unusable domain is never reused. */ }
  }

  function readGlobal() {
    const value = store.current()
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  function entryFor(id) {
    // A present undefined entry is a confirmed view with no overrides.
    if (sessions.has(id)) return sessions.get(id)
    if (table === undefined) return undefined
    let raw
    try {
      raw = table.get(id)
    } catch {
      return undefined
    }
    if (raw === undefined) return undefined
    try {
      const entry = storedEntryOf(raw, id)
      sessions.set(id, entry)
      return entry
    } catch {
      return undefined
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
        // A failing subscriber must not undo a committed session write or
        // prevent other subscribers from observing it.
      }
    }
  }

  /** Begin one session-scoped write intent; a newer intent supersedes older ones. */
  function beginSessionWrite(id) {
    const sessionId = requireSessionId(id)
    const token = {}
    // Teardown drains only writes accepted before it began. An intent started
    // while disposing must not supersede one of those in-flight writes.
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
    const values = valuesOf(entryFor(sessionId), global)
    return { ...global, enabled: values.enabled, mainEffort: values.mainEffort }
  }

  function planSessionChange(sessionId, nextPatch) {
    const global = readGlobal()
    const entry = entryFor(sessionId)
    const before = valuesOf(entry, global)
    const beforeState = entryState(entry)
    const next = entry === undefined ? {} : { ...entry }

    if ('enabled' in nextPatch) {
      next.enabled = nextPatch.enabled
      if (nextPatch.enabled === true) {
        // Every explicit enable starts dynamic Auto and clears any manual
        // takeover. Disabling only flips the switch; it keeps the rest.
        next.mainEffort = DYNAMIC
        next.manual = false
      }
    } else {
      next.mainEffort = nextPatch.mainEffort
      next.manual = false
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

  /**
   * Best-effort, non-blocking observation for durable session writes that
   * could not be confirmed. Only a fixed event type and the session id leave
   * this helper: raw errors, storage handles and setting values never do.
   */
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
      // Observability must never change the session write outcome.
    }
  }

  function staleView(sessionId) {
    const view = { ...getSession(sessionId) }
    return Object.defineProperty(view, STALE_WRITE, { value: true })
  }

  /**
   * Durable HTTP-path write: persist the record before committing it to the
   * visible session state, so a rejected backend write cannot flip the switch.
   * The caller may pass the write intent it captured before validation; when
   * omitted, this call owns a fresh intent for the session. A newer intent,
   * explicit session write or manual takeover invalidates the token even while
   * `table.put` is in flight. The stale write then refuses to commit, restores
   * the durable row to the latest in-memory state, and returns a marked view so
   * the HTTP handler can answer `stale_selection`. The memory-only setSession
   * above remains synchronous for existing callers.
   */
  function setSessionPersisted(id, patch, intent) {
    const sessionId = requireSessionId(id)
    const nextPatch = sessionPatchOf(patch)
    // Do not queue new durable work behind teardown's drain. Writes accepted
    // earlier still finish; a caller arriving now gets the ordinary stale
    // marker so the HTTP path answers 409 without changing disk or memory.
    if (disposing) return Promise.resolve(staleView(sessionId))
    if (table === undefined) return setSession(sessionId, nextPatch)
    const writeIntent = intent === undefined ? beginSessionWrite(sessionId) : intent
    return queuePersist(async () => {
      if (table === undefined) return setSession(sessionId, nextPatch)
      if (!isSessionWriteCurrent(sessionId, writeIntent)) return staleView(sessionId)
      const plan = planSessionChange(sessionId, nextPatch)
      // Pin even an absent confirmed row before the backend can expose the
      // candidate. Keep the pin if a write or compensation cannot be confirmed.
      if (!sessions.has(sessionId)) sessions.set(sessionId, plan.entry)
      await table.put(sessionId, sessionRecordOf(sessionId, plan.next))
      if (!isSessionWriteCurrent(sessionId, writeIntent)) {
        // A newer write/takeover won while the durable write was in flight.
        // Never clear its manual flag. Restore the row to the current memory
        // state; the newer queued write (if any) persists its own state after
        // this job returns. Failure here is contained so the stale caller still
        // receives its explicit stale result.
        try {
          await table.put(sessionId, sessionRecordOf(sessionId, sessions.get(sessionId) ?? {}))
        } catch {
          reportPersistenceIssue(STALE_REPAIR_FAILURE_EVENT, sessionId)
        }
        return staleView(sessionId)
      }
      // Recompute against the latest in-memory entry after the await.
      return commitSessionChange(sessionId, planSessionChange(sessionId, nextPatch))
    })
  }

  function setManual(id) {
    const sessionId = requireSessionId(id)
    if (disposing) return
    // Load any cold durable row before merging: a manual takeover only sets
    // `manual` and must carry the session's existing overrides into the write.
    const entry = { ...(entryFor(sessionId) ?? {}), manual: true }
    sessions.set(sessionId, entry)
    effortStatuses.delete(sessionId)
    writeIntents.delete(sessionId)
    if (table !== undefined) {
      // Best-effort durability for the manual takeover flag; it never blocks
      // the host's model-selection event path. A failure is not allowed to
      // change delivery, but it is counted and reported through the optional
      // failure-contained observation hook instead of disappearing entirely.
      const persisted = queuePersist(async () => {
        if (table === undefined) return
        await table.put(sessionId, sessionRecordOf(sessionId, sessions.get(sessionId) ?? entry))
      })
      void persisted.then(undefined, () => {
        reportPersistenceIssue(MANUAL_PERSIST_FAILURE_EVENT, sessionId)
      })
    }
    // Deliberately no publish(): subscribers must not restart the main
    // controller for a manual takeover.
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
    // A late application result for a level that is no longer selected must
    // not overwrite the status of the current selection.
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

  /** Observe a committed session change as `(id, effectiveView, explicitPatch)`. */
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
    // Without a storage domain disposal is entirely synchronous, as before.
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
        // Keep sessions and write intents intact while writes drain. An
        // in-flight stale write can then restore the latest full entry instead
        // of observing cleared state and overwriting disk with an empty row.
        clearSessionState()
        const current = domain
        domain = undefined
        table = undefined
        if (current !== undefined) {
          try {
            await current.close()
          } catch {
            // Closing is best effort; the in-memory state is already cleared.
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

/** Reject explicit cross-site writes; absent Origin is allowed for owner tools. */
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
  return { enabled, mainEffort }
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

/** Read at most the route budget; the HTTP bridge closes unread requests after replying. */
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
    // Releasing bookkeeping must not alter the response already committed.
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

/**
 * Build the Fetch handler for the exact session route.
 * @param {{ getSession(sessionId: string): object, setSession(sessionId: string, patch: object): object }} settings - session store.
 * @returns {(request: Request) => Promise<Response>} route handler.
 */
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
    // Capture the intent before any asynchronous validation. A newer write or
    // host takeover clears it, so this request cannot overwrite after resolving.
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
            // The write itself is committed; status reporting is best effort.
          }
        }
        const view = written ?? projectView(await settings.getSession(sessionId))
        if (view === undefined) return jsonResponse({ error: 'session_unavailable' }, 500)
        return jsonResponse(withEffortStatus(view, pendingStatus ?? sessionEffortStatus(settings, sessionId)))
      } catch {
        return jsonResponse({ error: 'session_unavailable' }, 500)
      }
    } finally {
      releaseWriteIntent(settings, sessionId, writeIntent)
    }
  }
}

/**
 * Register the owner-only session settings route on the Host connection.
 * @param {{ fetch: { register(route: object): unknown } }} connection - Host connection service.
 * @param {object} settings - store returned by createSessionSettings().
 * @returns {unknown} the connection registration disposer.
 */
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
