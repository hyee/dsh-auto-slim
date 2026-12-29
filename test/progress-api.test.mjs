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

test('running activity allowlist drops invalid times, unsafe names, raw data and internal run identity', async () => {
  const base = { role: 'fixer', stage: 'running' }
  const good = { lastActivityAt: 0, phase: 'retry', model: 'model-1.0', toolName: 'run_code', retryCount: 2 }
  const handle = createProgressHandler(makeTracker(sessionId => ({ sessionId, items: [
    { id: 'a'.repeat(64), ...base, ...good, runId: 'SECRET', arguments: 'SECRET', updated: 55, text: 'SECRET' },
    { id: 'b'.repeat(64), ...base, ...good, lastActivityAt: -1 },
    { id: 'c'.repeat(64), ...base, ...good, stage: 'failed' },
    { id: 'd'.repeat(64), ...base, lastActivityAt: 15, phase: 'SECRET', model: '/SECRET', toolName: 'read SECRET', retryCount: 1.5 },
  ] })))
  const response = await handle(request('/api/dsh-auto-slim/progress?sessionId=s1'))
  assert.deepEqual((await response.json()).items, [
    { id: 'a'.repeat(64), ...base, ...good },
    { id: 'b'.repeat(64), ...base },
    { id: 'c'.repeat(64), ...base, stage: 'failed' },
    { id: 'd'.repeat(64), ...base, lastActivityAt: 15 },
  ])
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

test('projects additive quiet receipt messages and never forwards message text, paths or extra fields', async () => {
  const itemId = 'a'.repeat(64)
  const tracker = makeTracker(sessionId => ({
    sessionId,
    items: [{ id: itemId, role: 'fixer', stage: 'running' }],
    messages: [
      {
        messageId: 'm1', itemId, childId: 'child-1', state: 'queued', at: 1700000000000,
        text: 'SECRET_MESSAGE', path: 'C:/secret', rolePrompt: 'SECRET_PROMPT', message: 'SECRET_ALT',
      },
      { messageId: 'm1', state: 'delivered', at: 1 },
      {
        messageId: 'm2', itemId: 'bad-item', childId: 'child-2', state: 'unconfirmed', at: 0,
        direction: 'SECRET_DIRECTION', attemptId: 'SECRET_ATTEMPT', extra: 'SECRET_EXTRA',
      },
      { messageId: 'm3', itemId, childId: '', state: 'not_delivered', at: 7 },
      { messageId: 'm4', state: 'read', at: 1 },
      { messageId: '', state: 'queued', at: 1 },
      { messageId: 'x'.repeat(513), state: 'queued', at: 1 },
      { messageId: 'm5', state: 'delivered', at: -1 },
      { messageId: 'm6', state: 'delivered', at: 1.5 },
      { messageId: 'm7', state: 'delivered', at: '1700000000000' },
      { messageId: 'm8', state: 'delivered', at: Number.MAX_SAFE_INTEGER + 1 },
      {
        messageId: 'm9', itemId, childId: 'child-1', state: 'acknowledged', at: 9,
        direction: 'to-parent', attemptId: 'a2', parentId: 'SECRET_PARENT', content: 'SECRET_CONTENT',
      },
      { messageId: 'm10', itemId, childId: 'child-1', state: 'acknowledged', at: 10, direction: 'to-child' },
      { messageId: 'm11', state: 'delivered', at: 11, direction: 'to-child', attemptId: 'a9999999999999999' },
      null, [], 'SECRET_STRING',
    ],
  }))
  const handle = createProgressHandler(tracker)
  const response = await handle(request('/api/dsh-auto-slim/progress?sessionId=session-1'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const text = await response.text()
  for (const secret of ['SECRET_MESSAGE', 'C:/secret', 'SECRET_PROMPT', 'SECRET_ALT', 'SECRET_EXTRA', 'SECRET_STRING']) {
    assert.equal(text.includes(secret), false, secret)
  }
  assert.deepEqual(JSON.parse(text), {
    sessionId: 'session-1',
    items: [{ id: itemId, role: 'fixer', stage: 'running' }],
    messages: [
      { messageId: 'm1', itemId, childId: 'child-1', state: 'queued', at: 1700000000000 },
      { messageId: 'm2', childId: 'child-2', state: 'unconfirmed', at: 0 },
      { messageId: 'm3', itemId, state: 'not_delivered', at: 7 },
      { messageId: 'm9', itemId, childId: 'child-1', state: 'acknowledged', at: 9, direction: 'to-parent', attemptId: 'a2' },
      { messageId: 'm11', state: 'delivered', at: 11, direction: 'to-child' },
    ],
  })
})

test('keeps unreconciled stages and allowlisted reasons without promoting them to terminal', async () => {
  const id = 'a'.repeat(64)
  const tracker = makeTracker(sessionId => ({
    sessionId,
    items: [
      { id, role: 'fixer', stage: 'unreconciled', attempt: 2, reasonCode: 'start-unconfirmed' },
      { id: 'b'.repeat(64), role: 'explorer', stage: 'unreconciled', attempt: 1, reasonCode: 'RAW_REASON' },
    ],
  }))
  const handle = createProgressHandler(tracker)
  const response = await handle(request('/api/dsh-auto-slim/progress?sessionId=session-1'))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    sessionId: 'session-1',
    items: [
      { id, role: 'fixer', stage: 'unreconciled', attempt: 2, reasonCode: 'start-unconfirmed' },
      { id: 'b'.repeat(64), role: 'explorer', stage: 'unreconciled', attempt: 1 },
    ],
  })
})

test('omits empty messages for compatibility and rejects malformed message containers', async () => {
  const empty = createProgressHandler(makeTracker(sessionId => ({ sessionId, items: [], messages: [] })))
  const emptyResponse = await empty(request('/api/dsh-auto-slim/progress?sessionId=session-1'))
  assert.equal(emptyResponse.status, 200)
  const emptyBody = await emptyResponse.json()
  assert.deepEqual(emptyBody, { sessionId: 'session-1', items: [] })
  assert.equal(Object.hasOwn(emptyBody, 'messages'), false)

  const onlyMessages = createProgressHandler(makeTracker(sessionId => ({
    sessionId, items: [], messages: [{ messageId: 'm-only', state: 'queued', at: 5 }],
  })))
  const messagesResponse = await onlyMessages(request('/api/dsh-auto-slim/progress?sessionId=session-1'))
  assert.equal(messagesResponse.status, 200)
  assert.deepEqual(await messagesResponse.json(), {
    sessionId: 'session-1', items: [], messages: [{ messageId: 'm-only', state: 'queued', at: 5 }],
  })

  const malformed = createProgressHandler(makeTracker(sessionId => ({
    sessionId, items: [], messages: { text: 'SECRET_MALFORMED' },
  })))
  const malformedResponse = await malformed(request('/api/dsh-auto-slim/progress?sessionId=session-1'))
  assert.equal(malformedResponse.status, 500)
  const text = await malformedResponse.text()
  assert.deepEqual(JSON.parse(text), { error: 'progress_unavailable' })
  assert.equal(text.includes('SECRET_MALFORMED'), false)
})
