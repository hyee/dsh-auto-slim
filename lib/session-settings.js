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

export const SESSION_API_PATH = '/api/dsh-auto-slim/session'
export const SESSION_API_MAX_BODY_BYTES = 4096

const DYNAMIC = 'dynamic'
const DEFAULT = 'default'
const FOLLOW = 'follow'
const EFFORT_POLICIES = new Set([DYNAMIC, DEFAULT, FOLLOW])
const EFFORT_VALIDATION_STATUSES = new Set(['supported', 'unsupported', 'unavailable', 'pending'])
const EFFORT_STATUSES = new Set(['pending', 'failed'])
const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
})

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function requireSessionId(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('session-settings: session id must be a non-empty string')
  }
  return value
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
export function createSessionSettings(store) {
  if (store === null || typeof store !== 'object' || typeof store.current !== 'function') {
    throw new TypeError('createSessionSettings: store must expose current()')
  }

  const sessions = new Map()
  const listeners = new Set()
  const effortStatuses = new Map()
  const writeIntents = new Map()
  let effortValidator

  function readGlobal() {
    const value = store.current()
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  function entryFor(id) {
    return sessions.get(id)
  }

  function publish(id, values) {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue
      try {
        const result = listener(id, { enabled: values.enabled, mainEffort: values.mainEffort })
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

  function setSession(id, patch) {
    const sessionId = requireSessionId(id)
    const nextPatch = sessionPatchOf(patch)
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

    sessions.set(sessionId, next)
    effortStatuses.delete(sessionId)
    writeIntents.delete(sessionId)
    const after = valuesOf(next, global)
    if (beforeState !== entryState(next)
      || before.enabled !== after.enabled
      || before.mainEffort !== after.mainEffort) {
      publish(sessionId, after)
    }
    return { ...after }
  }

  function setManual(id) {
    const sessionId = requireSessionId(id)
    const entry = sessions.get(sessionId) ?? {}
    entry.manual = true
    sessions.set(sessionId, entry)
    effortStatuses.delete(sessionId)
    writeIntents.delete(sessionId)
    // Deliberately no publish(): subscribers must not restart the main
    // controller for a manual takeover.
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

  async function validateMainEffort(id, value) {
    const sessionId = requireSessionId(id)
    if (typeof value !== 'string' || value.length === 0) return 'unsupported'
    if (EFFORT_POLICIES.has(value)) return 'supported'
    if (typeof effortValidator !== 'function') return 'unavailable'
    let result
    try {
      result = await effortValidator(sessionId, value)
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

  function subscribeSession(fn) {
    if (typeof fn !== 'function') throw new TypeError('session-settings: subscribeSession expects a function')
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  }

  function disposeSessions() {
    sessions.clear()
    listeners.clear()
    effortStatuses.clear()
    writeIntents.clear()
    effortValidator = undefined
  }

  return {
    ...store,
    effectiveConfig,
    subscribeSession,
    getSession,
    setSession,
    setManual,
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
function isSameOriginWrite(request, url) {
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

async function readJsonPatch(request) {
  const declared = headerOf(request, 'content-length')
  if (declared !== null && declared !== undefined) {
    const text = declared.trim()
    if (!/^\d+$/.test(text)) return { error: 'bad_request' }
    if (Number(text) > SESSION_API_MAX_BODY_BYTES) return { error: 'payload_too_large' }
  }
  if (typeof request.text !== 'function') return { error: 'bad_request' }
  let body
  try {
    body = await request.text()
  } catch {
    return { error: 'bad_request' }
  }
  if (Buffer.byteLength(body, 'utf8') > SESSION_API_MAX_BODY_BYTES) return { error: 'payload_too_large' }
  try {
    return { value: JSON.parse(body) }
  } catch {
    return { error: 'invalid_json' }
  }
}

function normalizeEffortVerdict(value) {
  if (value !== null && typeof value === 'object') value = value.status
  return EFFORT_VALIDATION_STATUSES.has(value) ? value : 'unavailable'
}

async function validateRequestedEffort(settings, sessionId, value) {
  if (EFFORT_POLICIES.has(value)) return 'supported'
  if (typeof settings.validateMainEffort !== 'function') return 'unavailable'
  try {
    return normalizeEffortVerdict(await settings.validateMainEffort(sessionId, value))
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
    const body = await readJsonPatch(request)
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
    const writeIntent = beginWriteIntent(settings, sessionId)
    try {
      let pendingStatus
      if ('mainEffort' in patch) {
        const validation = await validateRequestedEffort(settings, sessionId, patch.mainEffort)
        if (!writeIntentCurrent(settings, sessionId, writeIntent)) {
          return jsonResponse({ error: 'stale_selection' }, 409)
        }
        if (validation === 'unsupported') return jsonResponse({ error: 'unsupported_effort' }, 400)
        if (validation === 'unavailable') return jsonResponse({ error: 'effort_unavailable' }, 503)
        if (validation === 'pending') pendingStatus = 'pending'
      }
      if (!writeIntentCurrent(settings, sessionId, writeIntent)) {
        return jsonResponse({ error: 'stale_selection' }, 409)
      }
      try {
        const written = projectView(await settings.setSession(sessionId, patch))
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
    requestBody: 'buffered',
    fetch: createSessionHandler(settings),
  })
}
