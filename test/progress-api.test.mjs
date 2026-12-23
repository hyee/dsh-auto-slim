// Unit tests for lib/progress-api.js: exact GET route registration, strict
// session-id validation, read-only snapshots, no-store responses, field
// projection, sanitized failures and disposal. No host or real data is used.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PROGRESS_API_PATH,
  createProgressHandler,
  mountProgressApi,
} from '../lib/progress-api.js'
import { SESSION_ID_MAX_LENGTH, isValidSessionId } from '../lib/usage-api.js'

function request(path, init = {}) {
  return new Request(`http://localhost${path}`, init)
}

function makeTracker(snapshot = sessionId => ({ sessionId, items: [] })) {
  const calls = []
  return {
    calls,
    snapshot(sessionId) {
      calls.push(sessionId)
      return typeof snapshot === 'function' ? snapshot(sessionId) : snapshot
    },
  }
}

test('registers one owner-only GET fetch route and returns its disposer', async () => {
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
  const dispose = mountProgressApi(connection, tracker)
  assert.equal(registrations.length, 1)
  const [route] = registrations
  assert.equal(route.path, PROGRESS_API_PATH)
  assert.equal(PROGRESS_API_PATH, '/api/dsh-auto-slim/progress')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal(route.requestBody, 'buffered')
  assert.equal(typeof route.fetch, 'function')
  assert.equal(tracker.calls.length, 0)
  await dispose()
  assert.deepEqual(disposed, ['/api/dsh-auto-slim/progress'])

  assert.throws(() => mountProgressApi(null, tracker), /connection\.fetch\.register/)
  assert.throws(() => createProgressHandler(null), /tracker must expose snapshot/)
})

test('returns an empty snapshot for a valid unknown session with strict no-store JSON', async () => {
  const tracker = makeTracker()
  const handle = createProgressHandler(tracker)
  const longId = 'a'.repeat(SESSION_ID_MAX_LENGTH)
  for (const sessionId of ['session-1', 'session_a.b-c', longId]) {
    const response = await handle(request(`/api/dsh-auto-slim/progress?sessionId=${encodeURIComponent(sessionId)}`))
    assert.equal(response.status, 200, sessionId)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    assert.deepEqual(await response.json(), { sessionId, items: [] })
  }
  assert.deepEqual(tracker.calls, ['session-1', 'session_a.b-c', longId])
  assert.equal(isValidSessionId('bad id'), false)
  assert.equal(isValidSessionId('bad/id'), false)
})

test('rejects invalid session ids, methods and paths without calling the tracker', async () => {
  const tracker = makeTracker()
  const handle = createProgressHandler(tracker)
  const tooLong = 'a'.repeat(SESSION_ID_MAX_LENGTH + 1)
  for (const path of [
    '/api/dsh-auto-slim/progress',
    '/api/dsh-auto-slim/progress?sessionId=',
    `/api/dsh-auto-slim/progress?sessionId=${tooLong}`,
    '/api/dsh-auto-slim/progress?sessionId=session%2F1',
    '/api/dsh-auto-slim/progress?sessionId=session-1&sessionId=session-2',
    '/api/dsh-auto-slim/progress?sessionId=bad%20id',
    '/api/dsh-auto-slim/progress?sessionId=bad%0Aid',
    '/api/dsh-auto-slim/progress?sessionId=-session',
  ]) {
    const response = await handle(request(path))
    assert.equal(response.status, 400, path)
    assert.equal(response.headers.get('cache-control'), 'no-store', path)
    assert.deepEqual(await response.json(), { error: 'invalid_session_id' }, path)
  }
  const post = await handle(request('/api/dsh-auto-slim/progress?sessionId=session-1', { method: 'POST' }))
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET')
  assert.deepEqual(await post.json(), { error: 'method_not_allowed' })
  const other = await handle(request('/api/dsh-auto-slim/other?sessionId=session-1'))
  assert.equal(other.status, 404)
  assert.deepEqual(await other.json(), { error: 'not_found' })
  const malformed = await handle({
    url: 'http://[::1', method: 'GET', headers: new Headers(),
  })
  assert.equal(malformed.status, 400)
  assert.deepEqual(await malformed.json(), { error: 'bad_request' })
  assert.equal(tracker.calls.length, 0)
})

test('projects only whitelisted item fields and never forwards tracker extras', async () => {
  const tracker = makeTracker(sessionId => ({
    sessionId,
    items: [
      {
        id: 'a'.repeat(64), role: 'fixer', stage: 'running', attempt: 2, fallbackIndex: 1,
        reasonCode: 'child-error', judged: true, waited: true,
        childId: 'child-secret', message: 'SECRET_MESSAGE', path: 'C:/secret', error: 'SECRET_ERROR',
      },
      { id: 'b'.repeat(64), role: 'councillor-alpha', stage: 'retrying', attempt: 2 },
      { id: 'c'.repeat(64), role: 'explorer', stage: 'failed', reasonCode: 'not-a-known-code' },
      { id: 'd'.repeat(64), role: 'not-a-role', stage: 'running' },
      { id: 'e'.repeat(64), role: 'fixer', stage: 'tool/call' },
      { id: 'not-a-safe-id', role: 'fixer', stage: 'completed' },
      { role: 'fixer', stage: 'completed' },
      null,
    ],
  }))
  const handle = createProgressHandler(tracker)
  const response = await handle(request('/api/dsh-auto-slim/progress?sessionId=session-1'))
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.equal(text.includes('SECRET'), false)
  assert.equal(text.includes('child-secret'), false)
  assert.deepEqual(JSON.parse(text), {
    sessionId: 'session-1',
    items: [
      {
        id: 'a'.repeat(64), role: 'fixer', stage: 'running', attempt: 2, fallbackIndex: 1,
        judged: true, waited: true,
      },
      { id: 'b'.repeat(64), role: 'councillor-alpha', stage: 'retrying', attempt: 2 },
      { id: 'c'.repeat(64), role: 'explorer', stage: 'failed' },
    ],
  })
})

test('sanitizes a failing or malformed tracker without leaking its error', async () => {
  const secret = 'SECRET_INTERNAL_123'
  let mode = 'throw'
  const tracker = {
    snapshot(sessionId) {
      if (mode === 'throw') throw new Error(`failed ${secret}`)
      if (mode === 'reject') return Promise.reject(new Error(secret))
      if (mode === 'wrong-session') return { sessionId: 'other', items: [] }
      if (mode === 'not-items') return { sessionId, items: { 0: 'SECRET' } }
      return { sessionId, items: [] }
    },
  }
  const handle = createProgressHandler(tracker)
  for (const next of ['throw', 'reject', 'wrong-session', 'not-items']) {
    mode = next
    const response = await handle(request('/api/dsh-auto-slim/progress?sessionId=session-1'))
    assert.equal(response.status, 500, next)
    assert.equal(response.headers.get('cache-control'), 'no-store', next)
    const text = await response.text()
    assert.deepEqual(JSON.parse(text), { error: 'progress_unavailable' }, next)
    assert.equal(text.includes(secret), false, next)
  }
})
