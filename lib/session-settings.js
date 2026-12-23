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
// controller. It expires when a main-effort-relevant global setting changes
// (enabled, mainEffort, or normalized auto settings); unrelated settings,
// other sessions, and council changes do not lift it.

import { normalizeAutoSettings } from './auto.js'
import { isValidSessionId } from './usage-api.js'

export const SESSION_API_PATH = '/api/dsh-auto-slim/session'
export const SESSION_API_MAX_BODY_BYTES = 4096

const DYNAMIC = 'dynamic'
const FOLLOW = 'follow'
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
    if (typeof patch.mainEffort !== 'string' || patch.mainEffort.length === 0) {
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

function judgeModelKey(judgeModel) {
  if (judgeModel !== null && typeof judgeModel === 'object') {
    return [
      typeof judgeModel.provider === 'string' ? judgeModel.provider : '',
      typeof judgeModel.model === 'string' ? judgeModel.model : '',
    ]
  }
  return judgeModel
}

/**
 * The subset of global settings that can change the main-effort controller's
 * behaviour. It mirrors main-effort's config key, so saving unrelated options
 * (roles, schemes, council, delegation, token display, ...) leaves a manual
 * takeover in force.
 */
function mainEffortKey(global) {
  let autoKey = null
  try {
    const auto = normalizeAutoSettings(global?.auto)
    autoKey = [auto.mode, judgeModelKey(auto.judgeModel), auto.timeoutMs, auto.failure]
  } catch {
    autoKey = null
  }
  return JSON.stringify([globalEnabled(global), globalMainEffort(global), autoKey])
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

  function readGlobal() {
    const value = store.current()
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  function settleManual(entry, global) {
    if (entry?.manual !== true) return
    const key = mainEffortKey(global)
    if (entry.manualKey === undefined) {
      entry.manualKey = key
    } else if (entry.manualKey !== key) {
      entry.manual = false
      delete entry.manualKey
    }
  }

  function entryFor(id, global) {
    const entry = sessions.get(id)
    settleManual(entry, global)
    return entry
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

  function getSession(id) {
    const sessionId = requireSessionId(id)
    const global = readGlobal()
    return valuesOf(entryFor(sessionId, global), global)
  }

  function effectiveConfig(id) {
    const sessionId = requireSessionId(id)
    const global = readGlobal()
    const values = valuesOf(entryFor(sessionId, global), global)
    return { ...global, enabled: values.enabled, mainEffort: values.mainEffort }
  }

  function setSession(id, patch) {
    const sessionId = requireSessionId(id)
    const nextPatch = sessionPatchOf(patch)
    const global = readGlobal()
    const entry = entryFor(sessionId, global)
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
        delete next.manualKey
      }
    } else {
      next.mainEffort = nextPatch.mainEffort
      next.manual = false
      delete next.manualKey
    }

    sessions.set(sessionId, next)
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
    let baseline
    try {
      baseline = mainEffortKey(readGlobal())
    } catch {
      baseline = undefined
    }
    const entry = sessions.get(sessionId) ?? {}
    entry.manual = true
    if (baseline === undefined) delete entry.manualKey
    else entry.manualKey = baseline
    sessions.set(sessionId, entry)
    // Deliberately no publish(): subscribers must not restart the main
    // controller for a manual takeover.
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
  }

  return {
    ...store,
    effectiveConfig,
    subscribeSession,
    getSession,
    setSession,
    setManual,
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
        return jsonResponse(view)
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
    try {
      const written = projectView(await settings.setSession(sessionId, patch))
      const view = written ?? projectView(await settings.getSession(sessionId))
      if (view === undefined) return jsonResponse({ error: 'session_unavailable' }, 500)
      return jsonResponse(view)
    } catch {
      return jsonResponse({ error: 'session_unavailable' }, 500)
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
