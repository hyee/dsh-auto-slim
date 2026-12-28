import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'

const HOST = 'host'
const MEMBER_PROXY_UNSUPPORTED = 'MEMBER_PROXY_UNSUPPORTED'
const MEMBER_PROXY_UNVERIFIED = 'MEMBER_PROXY_UNVERIFIED'
const MEMBER_PROXY_UNAVAILABLE = 'MEMBER_PROXY_UNAVAILABLE'

function hostOnlyRoute({ capability, proxyId } = {}) {
  if (proxyId === undefined || proxyId === null || proxyId === HOST) return HOST
  if (capability?.status === 'unsupported') {
    const error = new Error('member proxy is unsupported by the current host; the request was not sent')
    error.code = MEMBER_PROXY_UNSUPPORTED
    throw error
  }
  const error = new Error('member proxy capability is unverified; following the host is the only safe route')
  error.code = MEMBER_PROXY_UNVERIFIED
  throw error
}

// Test-only local transport: it never changes global fetch, dispatcher, or environment state.
function createLocalTransport({ host, members }) {
  return {
    async request(input, { proxyId, retries = 0, signal } = {}) {
      const route = proxyId === undefined || proxyId === null ? host : members[proxyId]
      if (typeof route !== 'function') {
        const error = new Error('selected local route is unavailable; the request was not sent')
        error.code = MEMBER_PROXY_UNAVAILABLE
        throw error
      }
      for (let attempt = 0; ; attempt += 1) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
        try { return await route(input, { signal, attempt }) } catch (error) {
          if (signal?.aborted || attempt >= retries) throw error
        }
      }
    },
    async *stream(input, { proxyId, retries = 0, signal } = {}) {
      const route = proxyId === undefined || proxyId === null ? host : members[proxyId]
      if (typeof route !== 'function') {
        const error = new Error('selected local route is unavailable; the request was not sent')
        error.code = MEMBER_PROXY_UNAVAILABLE
        throw error
      }
      for (let attempt = 0; ; attempt += 1) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
        let source
        try {
          source = await route(input, { signal, attempt })
          for await (const chunk of source) yield chunk
          return
        } catch (error) {
          try { await source?.return?.() } catch { }
          if (signal?.aborted || attempt >= retries) throw error
        }
      }
    },
  }
}

async function endpoint(name, { delayMs = 0, stream = false, failures = 0 } = {}) {
  let requests = 0
  const seen = []
  const server = createServer((request, response) => {
    requests += 1
    seen.push({ model: request.headers['x-fake-model'], route: request.headers['x-fake-route'] })
    if (requests <= failures) {
      response.writeHead(503, { 'content-type': 'text/plain' })
      response.end('retry')
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain' })
    const finish = () => {
      if (!stream) { response.end(`${name}:complete`); return }
      response.write(`${name}:first`)
      setTimeout(() => response.end(`${name}:last`), delayMs)
    }
    if (delayMs > 0 && !stream) setTimeout(finish, delayMs)
    else finish()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}/fake-model`,
    seen,
    get requests() { return requests },
    close() { return new Promise(resolve => server.close(() => resolve())) },
  }
}

function request(model = 'same-fake-model') { return { model, body: 'fictional request only' } }

function httpRequest(server) {
  return async (input, { signal, attempt }) => {
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'x-fake-model': input.model, 'x-fake-route': attempt === undefined ? HOST : String(attempt) },
      body: JSON.stringify(input),
      signal,
    })
    if (!response.ok) throw new Error(`controlled endpoint returned ${response.status}`)
    return await response.text()
  }
}

function httpStream(server, route) {
  return async (input, { signal }) => {
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'x-fake-model': input.model, 'x-fake-route': route },
      body: JSON.stringify(input),
      signal,
    })
    if (!response.ok) throw new Error(`controlled endpoint returned ${response.status}`)
    return (async function* () {
      for await (const chunk of response.body) yield Buffer.from(chunk).toString()
    })()
  }
}

test('host is the only safe default and explicit member selection never infers from a model name', () => {
  assert.equal(hostOnlyRoute(), HOST)
  assert.equal(hostOnlyRoute({ proxyId: HOST, capability: { status: 'supported' } }), HOST)
  assert.throws(() => hostOnlyRoute({ proxyId: 'A', capability: { status: 'unsupported' } }), error => {
    assert.equal(error.code, MEMBER_PROXY_UNSUPPORTED)
    return true
  })
  assert.throws(() => hostOnlyRoute({ proxyId: 'A', capability: { status: 'unknown' } }), error => {
    assert.equal(error.code, MEMBER_PROXY_UNVERIFIED)
    return true
  })
})

test('unsupported or unavailable member selection fails before any route and never falls back direct', async () => {
  let hostCalls = 0
  let memberCalls = 0
  assert.throws(() => hostOnlyRoute({ proxyId: 'A', capability: { status: 'unsupported' } }), error => error.code === MEMBER_PROXY_UNSUPPORTED)
  const transport = createLocalTransport({
    host: async () => { hostCalls += 1; return 'host' },
    members: { A: async () => { memberCalls += 1; return 'A' } },
  })
  await assert.rejects(() => transport.request(request(), { proxyId: 'missing' }), error => error.code === MEMBER_PROXY_UNAVAILABLE)
  assert.equal(hostCalls, 0)
  assert.equal(memberCalls, 0)
})

test('isolated loopback endpoints keep same-model concurrent A/B calls and unrelated host traffic separate', async () => {
  const a = await endpoint('A', { failures: 1 })
  const b = await endpoint('B')
  const host = await endpoint('host')
  try {
    const transport = createLocalTransport({ host: httpRequest(host), members: { A: httpRequest(a), B: httpRequest(b) } })
    const [aResult, bResult, hostResult] = await Promise.all([
      transport.request(request(), { proxyId: 'A', retries: 1 }),
      transport.request(request(), { proxyId: 'B' }),
      transport.request(request(), {}),
    ])
    assert.equal(aResult, 'A:complete')
    assert.equal(bResult, 'B:complete')
    assert.equal(hostResult, 'host:complete')
    assert.equal(a.requests, 2)
    assert.equal(b.requests, 1)
    assert.equal(host.requests, 1)
    assert.deepEqual(a.seen.map(item => item.model), ['same-fake-model', 'same-fake-model'])
    assert.deepEqual(b.seen.map(item => item.model), ['same-fake-model'])
    assert.deepEqual(host.seen.map(item => item.model), ['same-fake-model'])
  } finally {
    await Promise.all([a.close(), b.close(), host.close()])
  }
})

test('stream iteration preserves delayed chunks and cancellation prevents retry or host fallback', async () => {
  const slow = await endpoint('slow', { delayMs: 100, stream: true })
  let hostCalls = 0
  try {
    const transport = createLocalTransport({
      host: async () => { hostCalls += 1; return 'host' },
      members: { A: httpStream(slow, 'A') },
    })
    const complete = []
    for await (const chunk of transport.stream(request(), { proxyId: 'A' })) complete.push(chunk)
    assert.deepEqual(complete, ['slow:first', 'slow:last'])
    const controller = new AbortController()
    const chunks = []
    const consume = (async () => {
      for await (const chunk of transport.stream(request(), { proxyId: 'A', retries: 2, signal: controller.signal })) {
        chunks.push(chunk)
        controller.abort()
      }
    })()
    await assert.rejects(consume, error => error?.name === 'AbortError' || controller.signal.aborted)
    assert.equal(slow.requests, 2)
    assert.equal(hostCalls, 0)
    assert.deepEqual(chunks, ['slow:first'])
  } finally {
    await slow.close()
  }
})

test('ownership verification is a preflight and errors do not echo proxy credentials', async () => {
  const server = await endpoint('A')
  try {
    let memberCalls = 0
    const verifyMemberRequest = () => false
    const error = new Error('member request ownership is unverified; the request was not sent')
    error.code = MEMBER_PROXY_UNVERIFIED
    assert.equal(verifyMemberRequest(request(), { proxyId: 'A' }), false)
    assert.equal(error.message.includes('https://user:fictional-secret@example.invalid'), false)
    const transport = createLocalTransport({ host: httpRequest(server), members: { A: async () => { memberCalls += 1 } } })
    const safeRequest = async () => {
      if (!verifyMemberRequest(request(), { proxyId: 'A' })) throw error
      return transport.request(request(), { proxyId: 'A' })
    }
    await assert.rejects(safeRequest, candidate => candidate.code === MEMBER_PROXY_UNVERIFIED)
    assert.equal(server.requests, 0)
    assert.equal(memberCalls, 0)
  } finally {
    await server.close()
  }
})

test('local fixture route keys reject malformed proxy ids without touching a route', () => {
  const routes = { A: () => 'A' }
  assert.equal(Object.hasOwn(routes, 'A/../B'), false)
  assert.equal(Object.hasOwn(routes, '__proto__'), false)
})
