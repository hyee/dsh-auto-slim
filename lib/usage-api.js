
export const USAGE_API_PATH = '/api/dsh-auto-slim/usage'

export const SESSION_ID_MAX_LENGTH = 128

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
})

export function isValidSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= SESSION_ID_MAX_LENGTH
    && SESSION_ID_PATTERN.test(value)
}

function jsonResponse(body, status = 200, extraHeaders = undefined) {
  return new Response(JSON.stringify(body === undefined ? null : body), {
    status,
    headers: extraHeaders === undefined ? JSON_HEADERS : { ...JSON_HEADERS, ...extraHeaders },
  })
}

export function createUsageHandler(tracker) {
  if (tracker === null || typeof tracker !== 'object' || typeof tracker.report !== 'function') {
    throw new TypeError('usage-api: tracker must expose report(sessionId, options)')
  }
  return async function handleUsageRequest(request) {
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
    if (url.pathname !== USAGE_API_PATH) return jsonResponse({ error: 'not_found' }, 404)

    const sessionIds = url.searchParams.getAll('sessionId')
    if (sessionIds.length !== 1 || !isValidSessionId(sessionIds[0])) {
      return jsonResponse({ error: 'invalid_session_id' }, 400)
    }
    const refresh = url.searchParams.get('refresh') === '1'
    const signal = request.signal
    try {
      const report = await tracker.report(
        sessionIds[0],
        signal === undefined || signal === null ? { refresh } : { refresh, signal },
      )
      if (report?.error === 'session_deleted' || report?.error === 'usage_cleared') {
        return jsonResponse({ error: report.error }, 410)
      }
      return jsonResponse(report, 200)
    } catch {
      return jsonResponse({ error: 'usage_unavailable' }, 500)
    }
  }
}

export function mountUsageApi(connection, tracker) {
  if (connection === null
    || typeof connection !== 'object'
    || connection.fetch === null
    || typeof connection.fetch !== 'object'
    || typeof connection.fetch.register !== 'function') {
    throw new TypeError('usage-api: connection.fetch.register() is required')
  }
  const fetch = createUsageHandler(tracker)
  return connection.fetch.register({
    path: USAGE_API_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch,
  })
}
