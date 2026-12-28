import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_ID_MAX_LENGTH,
  USAGE_API_PATH,
  createUsageHandler,
  isValidSessionId,
  mountUsageApi,
} from '../lib/usage-api.js'
import { createUsageTracker } from '../lib/usage.js'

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

  const firstRequest = request(`/api/dsh-auto-slim/usage?sessionId=${longId}`)
  const first = await handle(firstRequest)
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
  assert.equal(tracker.calls[0].sessionId, longId)
  assert.equal(tracker.calls[0].options.refresh, false)
  assert.equal(tracker.calls[0].options.signal, firstRequest.signal)

  const refreshRequest = request('/api/dsh-auto-slim/usage?sessionId=session-1&refresh=1')
  const refreshed = await handle(refreshRequest)
  assert.equal(refreshed.status, 200)
  assert.equal(tracker.calls[1].sessionId, 'session-1')
  assert.equal(tracker.calls[1].options.refresh, true)
  assert.equal(tracker.calls[1].options.signal, refreshRequest.signal)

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

test('forwards the real request signal so a client abort cancels a pending report', async () => {
  const calls = []
  const tracker = {
    report(sessionId, reportOptions) {
      calls.push({ sessionId, options: reportOptions })
      const signal = reportOptions?.signal
      return new Promise((resolve, reject) => {
        const abort = () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        }
        if (signal?.aborted === true) {
          abort()
          return
        }
        signal?.addEventListener('abort', abort, { once: true })
      })
    },
  }
  const handle = createUsageHandler(tracker)
  const controller = new AbortController()
  const pendingRequest = new Request(
    'http://localhost/api/dsh-auto-slim/usage?sessionId=session-1',
    { signal: controller.signal },
  )
  const pending = handle(pendingRequest)
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'session-1')
  assert.equal(calls[0].options.refresh, false)
  assert.equal(calls[0].options.signal, pendingRequest.signal)
  assert.equal(calls[0].options.signal.aborted, false)

  controller.abort()
  const response = await pending
  assert.equal(calls[0].options.signal.aborted, true)
  assert.equal(response.status, 500)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { error: 'usage_unavailable' })
})

test('a client abort reaches a real tracker report and leaves no partial usage', async () => {
  const controller = new AbortController()
  const events = [
    {
      type: 'request/header',
      seq: 0,
      time: 1_000,
      data: {
        header: { config: { provider: 'p', model: 'm', reasoningEffort: 'high' } },
        reason: 'initial',
      },
    },
    {
      type: 'assistant/message',
      seq: 1,
      time: 1_001,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [],
          source: { kind: 'model', provider: 'p', model: 'm' },
        },
        stream: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    },
  ]
  const session = {
    header: { version: 4, id: 'session-abort', createdAt: 1_000, isSeeded: false },
    inheritedEventCount: 0,
    get seq() { return events.length },
    async readEvents(fromSeq, toSeqExclusive) {
      const slice = events.filter(event => event.seq >= fromSeq && event.seq < toSeqExclusive)
      controller.abort()
      return slice
    },
  }
  const tracker = createUsageTracker({
    sessions: {
      get: id => id === 'session-abort' ? session : undefined,
      list: () => [session],
    },
    sessionQuery: {
      listSessions: async () => [{ header: session.header, live: true, persisted: true }],
      readSession: async () => { throw new Error('live session must not use readSession') },
    },
  })
  const handle = createUsageHandler(tracker)
  const abortedRequest = new Request(
    'http://localhost/api/dsh-auto-slim/usage?sessionId=session-abort',
    { signal: controller.signal },
  )

  const aborted = await handle(abortedRequest)
  assert.equal(aborted.status, 500)
  assert.equal(aborted.headers.get('cache-control'), 'no-store')
  const abortedText = await aborted.text()
  assert.deepEqual(JSON.parse(abortedText), { error: 'usage_unavailable' })
  assert.equal(abortedText.includes('session-abort'), false)
  assert.equal(abortedText.includes('aborted'), false)

  const report = await tracker.report('session-abort')
  assert.equal(report.totals.totalTokens, 2)
  assert.equal(report.totals.calls, 1)
})

test('a root read failure returns a short code without leaking the error or session id', async () => {
  const sessionId = 'session-root-fail'
  const secret = 'SECRET_ROOT_LOG_PATH_42'
  const tracker = createUsageTracker({
    sessions: { get: () => undefined, list: () => [] },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => {
        throw new Error(`cannot read ${secret} for ${sessionId}`)
      },
    },
  })
  const handle = createUsageHandler(tracker)

  const failed = await handle(request(`/api/dsh-auto-slim/usage?sessionId=${sessionId}`))
  assert.equal(failed.status, 500)
  assert.equal(failed.headers.get('cache-control'), 'no-store')
  const text = await failed.text()
  assert.deepEqual(JSON.parse(text), { error: 'usage_unavailable' })
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes(sessionId), false)
  assert.equal(text.includes('USAGE_SESSION_UNREADABLE'), false)
  assert.equal(text.includes('session log is unreadable'), false)
})

test('requires a report-capable tracker and a connection fetch registry', () => {
  assert.throws(() => createUsageHandler({}), /report/)
  assert.throws(() => mountUsageApi({}, makeTracker()), /connection\.fetch\.register/)
  assert.throws(() => mountUsageApi({ fetch: {} }, makeTracker()), /connection\.fetch\.register/)
})

test('only an explicit confirmed result is gone; offline, disposal and generic read failures are not', async () => {
  const req = () => request(`${USAGE_API_PATH}?sessionId=root`)
  for (const reason of ['session_deleted', 'usage_cleared']) {
    const tracker = createUsageTracker({})
    const handle = createUsageHandler(tracker)
    assert.equal(await tracker.clearConfirmed('root', 'session/disposed'), false)
    assert.equal(await tracker.clearConfirmed('root', 'api-session/removed'), false)
    assert.equal((await handle(req())).status, 500)
    assert.equal(await tracker.clearConfirmed('root', reason), true)
    const response = await handle(req())
    assert.equal(response.status, 410)
    assert.deepEqual(await response.json(), { error: reason })
    await tracker.dispose()
  }
  const outage = createUsageHandler({ report() { throw Object.assign(new Error(), { code: 'session_deleted' }) } })
  assert.equal((await outage(req())).status, 500)
})
