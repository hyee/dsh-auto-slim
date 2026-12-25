/**
 * Host read-only progress diagnostics route for delegation.
 *
 * Registered through the optional `connection` service with the same
 * owner-authenticated Fetch route and request fence used by the usage and
 * session routes. The handler is read-only: it accepts exactly one GET with a
 * strictly validated session id, calls `progress.snapshot(sessionId)`, and
 * projects the result back onto the public contract. It never persists,
 * controls a task, or accepts writes, and every response is marked
 * `Cache-Control: no-store`.
 */

import { PROGRESS_MESSAGE_STATES, PROGRESS_ROLES, PROGRESS_STAGES, SAFE_REASON_CODES } from './progress.js'
import { isValidSessionId } from './usage-api.js'

export const PROGRESS_API_PATH = '/api/dsh-auto-slim/progress'

const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
})
const ITEM_ID = /^[0-9a-f]{64}$/
const ROLE_SET = new Set(PROGRESS_ROLES)
const STAGE_SET = new Set(PROGRESS_STAGES)
const REASON_SET = new Set(SAFE_REASON_CODES)
const MESSAGE_STATE_SET = new Set(PROGRESS_MESSAGE_STATES)
const MAX_MESSAGE_ID_LENGTH = 512

function jsonResponse(body, status = 200, extraHeaders = undefined) {
  return new Response(JSON.stringify(body === undefined ? null : body), {
    status,
    headers: extraHeaders === undefined ? JSON_HEADERS : { ...JSON_HEADERS, ...extraHeaders },
  })
}

function positiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** Copy only the public progress fields of one item, or undefined when unusable. */
function projectItem(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { id, role, stage } = raw
  if (typeof id !== 'string' || !ITEM_ID.test(id)) return undefined
  if (typeof role !== 'string' || !ROLE_SET.has(role)) return undefined
  if (typeof stage !== 'string' || !STAGE_SET.has(stage)) return undefined
  const item = { id, role, stage }
  if (positiveInteger(raw.attempt)) item.attempt = raw.attempt
  if (positiveInteger(raw.fallbackIndex)) item.fallbackIndex = raw.fallbackIndex
  if (stage === 'failed' || stage === 'cancelled' || stage === 'unreconciled') {
    if (typeof raw.reasonCode === 'string' && REASON_SET.has(raw.reasonCode)) {
      item.reasonCode = raw.reasonCode
    }
  }
  if (raw.judged === true) item.judged = true
  if (raw.waited === true) item.waited = true
  return item
}

/** Copy only the public receipt fields (ids, fixed state, epoch ms), or undefined. */
function projectMessage(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { messageId, state, at } = raw
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > MAX_MESSAGE_ID_LENGTH) {
    return undefined
  }
  if (typeof state !== 'string' || !MESSAGE_STATE_SET.has(state)) return undefined
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return undefined
  const message = { messageId, state, at }
  if (typeof raw.itemId === 'string' && ITEM_ID.test(raw.itemId)) message.itemId = raw.itemId
  if (typeof raw.childId === 'string' && raw.childId.length > 0
    && raw.childId.length <= MAX_MESSAGE_ID_LENGTH) message.childId = raw.childId
  return message
}

/**
 * Build the GET handler for `/api/dsh-auto-slim/progress`.
 * The snapshot is validated and reprojected so a malformed tracker result or
 * an unexpected extra field can never reach the browser. Failures use one
 * fixed short code and never expose the underlying exception or data.
 */
export function createProgressHandler(progress) {
  if (progress === null || typeof progress !== 'object' || typeof progress.snapshot !== 'function') {
    throw new TypeError('progress-api: tracker must expose snapshot(sessionId)')
  }
  return async function handleProgressRequest(request) {
    if (request === null || typeof request !== 'object' || typeof request.url !== 'string') {
      return jsonResponse({ error: 'bad_request' }, 400)
    }
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
    }
    let url
    try {
      url = new URL(request.url)
    } catch {
      return jsonResponse({ error: 'bad_request' }, 400)
    }
    if (url.pathname !== PROGRESS_API_PATH) return jsonResponse({ error: 'not_found' }, 404)
    const sessionIds = url.searchParams.getAll('sessionId')
    if (sessionIds.length !== 1 || !isValidSessionId(sessionIds[0])) {
      return jsonResponse({ error: 'invalid_session_id' }, 400)
    }
    const sessionId = sessionIds[0]
    let raw
    try {
      raw = await progress.snapshot(sessionId)
    } catch {
      return jsonResponse({ error: 'progress_unavailable' }, 500)
    }
    try {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)
        || raw.sessionId !== sessionId || !Array.isArray(raw.items)
        || (raw.messages !== undefined && !Array.isArray(raw.messages))) {
        return jsonResponse({ error: 'progress_unavailable' }, 500)
      }
      const seen = new Set()
      const items = []
      for (const entry of raw.items) {
        const item = projectItem(entry)
        if (item === undefined || seen.has(item.id)) continue
        seen.add(item.id)
        items.push(item)
      }
      const seenMessages = new Set()
      const messages = []
      for (const entry of raw.messages ?? []) {
        const message = projectMessage(entry)
        if (message === undefined || seenMessages.has(message.messageId)) continue
        seenMessages.add(message.messageId)
        messages.push(message)
      }
      const body = { sessionId, items }
      if (messages.length > 0) body.messages = messages
      return jsonResponse(body, 200)
    } catch {
      return jsonResponse({ error: 'progress_unavailable' }, 500)
    }
  }
}

/**
 * Register the owner-only progress route on a Connection fetch registry.
 * Returns Connection's route disposer.
 */
export function mountProgressApi(connection, progress) {
  if (connection === null
    || typeof connection !== 'object'
    || connection.fetch === null
    || typeof connection.fetch !== 'object'
    || typeof connection.fetch.register !== 'function') {
    throw new TypeError('progress-api: connection.fetch.register() is required')
  }
  const fetch = createProgressHandler(progress)
  return connection.fetch.register({
    path: PROGRESS_API_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch,
  })
}
