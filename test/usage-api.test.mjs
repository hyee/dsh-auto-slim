// Unit tests for lib/usage-api.js: fake fetch-route registration, query
// validation, error sanitization, refresh forwarding, no-store headers, and
// disposal. They touch no network, host, or real session data.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_ID_MAX_LENGTH,
  USAGE_API_PATH,
  createUsageHandler,
  isValidSessionId,
  mountUsageApi,
} from '../lib/usage-api.js'

const longId = 'a'.repeat(SESSION_ID_MAX_LENGTH)
const tooLongId = 'a'.repeat(SESSION_ID_MAX_LENGTH + 1)

function makeTracker(options = {}) {
  const calls = []
  return {
    calls,
    report(sessionId, reportOptions) {
      calls.push({ sessionId, options: reportOptions })
      if (options.fail !== undefined) throw new Error(options.fail)
      return options.report ?? {
        totals: { totalTokens: 3 },
        rootTotals: { totalTokens: 1 },
        subagentTotals: { totalTokens: 2 },
        byModel: [],
        byEffort: [],
        byAgent: [],
        judges: [],
        warnings: [],
      }
    },
  }
}

function request(path, init = {}) {
  return new Request(`http://localhost${path}`, init)
}

test('registers one owner-only GET fetch route on the optional connection service', async () => {
  const tracker = makeTracker()
  const registrations = []
  const disposed = []
  const connection = {
    fetch: {
      register(route) {
        registrations.push(route)
        return async () => { disposed.push(route.path) }
      },
    },
  }

  const dispose = mountUsageApi(connection, tracker)
  assert.equal(registrations.length, 1)
  const [route] = registrations
  assert.equal(route.path, USAGE_API_PATH)
  assert.equal(USAGE_API_PATH, '/api/dsh-auto-slim/usage')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')
  assert.equal(typeof route.fetch, 'function')
  assert.equal(tracker.calls.length, 0)

  await dispose()
  assert.deepEqual(disposed, ['/api/dsh-auto-slim/usage'])
})

test('validates sessionId strictly, forwards refresh, and never caches a report', async () => {
  const tracker = makeTracker()
  const handle = createUsageHandler(tracker)

  assert.equal(isValidSessionId('session-1'), true)
  assert.equal(isValidSessionId('session_a.b-c'), true)
  assert.equal(isValidSessionId(longId), true)
  assert.equal(isValidSessionId(tooLongId), false)
  assert.equal(isValidSessionId(''), false)
  assert.equal(isValidSessionId(' session-1'), false)
  assert.equal(isValidSessionId('session/1'), false)
  assert.equal(isValidSessionId('session\n1'), false)
  assert.equal(isValidSessionId('-session'), false)

  for (const path of [
    '/api/dsh-auto-slim/usage',
    '/api/dsh-auto-slim/usage?sessionId=',
    `/api/dsh-auto-slim/usage?sessionId=${tooLongId}`,
    '/api/dsh-auto-slim/usage?sessionId=session%2F1',
    '/api/dsh-auto-slim/usage?sessionId=session-1&sessionId=session-2',
    '/api/dsh-auto-slim/usage?sessionId=bad%20id',
    '/api/dsh-auto-slim/usage?sessionId=bad%0Aid',
    '/api/dsh-auto-slim/usage?sessionId=-session',
  ]) {
    const response = await handle(request(path))
    assert.equal(response.status, 400, path)
    assert.equal(response.headers.get('cache-control'), 'no-store', path)
    assert.deepEqual(await response.json(), { error: 'invalid_session_id' }, path)
  }
  assert.equal(tracker.calls.length, 0)

  const first = await handle(request(`/api/dsh-auto-slim/usage?sessionId=${longId}`))
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('cache-control'), 'no-store')
  assert.match(first.headers.get('content-type') ?? '', /^application\/json/)
  assert.deepEqual(await first.json(), {
    totals: { totalTokens: 3 },
    rootTotals: { totalTokens: 1 },
    subagentTotals: { totalTokens: 2 },
    byModel: [],
    byEffort: [],
    byAgent: [],
    judges: [],
    warnings: [],
  })
  assert.deepEqual(tracker.calls[0], { sessionId: longId, options: { refresh: false } })

  const refreshed = await handle(request('/api/dsh-auto-slim/usage?sessionId=session-1&refresh=1'))
  assert.equal(refreshed.status, 200)
  assert.deepEqual(tracker.calls[1], { sessionId: 'session-1', options: { refresh: true } })

  await handle(request('/api/dsh-auto-slim/usage?sessionId=session-1&refresh=1'))
  assert.equal(tracker.calls.length, 3)
})

test('sanitizes report failures and rejects other methods or paths without caching', async () => {
  const secret = 'SECRET_TOKEN_123'
  const tracker = makeTracker({ fail: `failed token ${secret}` })
  const handle = createUsageHandler(tracker)

  const failed = await handle(request('/api/dsh-auto-slim/usage?sessionId=session-1'))
  assert.equal(failed.status, 500)
  assert.equal(failed.headers.get('cache-control'), 'no-store')
  const text = await failed.text()
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('failed token'), false)
  assert.deepEqual(JSON.parse(text), { error: 'usage_unavailable' })
  assert.equal(tracker.calls.length, 1)

  const wrongMethod = await handle(request('/api/dsh-auto-slim/usage?sessionId=session-1', { method: 'POST' }))
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET')
  assert.equal(wrongMethod.headers.get('cache-control'), 'no-store')
  assert.equal(tracker.calls.length, 1)

  const wrongPath = await handle(request('/api/other?sessionId=session-1'))
  assert.equal(wrongPath.status, 404)
  assert.equal(wrongPath.headers.get('cache-control'), 'no-store')
  assert.equal(tracker.calls.length, 1)
})

test('requires a report-capable tracker and a connection fetch registry', () => {
  assert.throws(() => createUsageHandler({}), /report/)
  assert.throws(() => mountUsageApi({}, makeTracker()), /connection\.fetch\.register/)
  assert.throws(() => mountUsageApi({ fetch: {} }, makeTracker()), /connection\.fetch\.register/)
})
