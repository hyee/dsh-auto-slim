// Tests for lib/request-events.js.
//
// Evidence boundary: these tests replay the three DSH 0.3.0-rc.4 payload
// shapes against a fake Cordis context (listener ownership and a waterfall
// chain only). They do not run the real LLM runtime, session store, or a
// live scoped dispatch. Real Cordis registration, waterfall, and scope
// dispatch are verified separately against a live Cordis context.
import assert from 'node:assert/strict'
import test from 'node:test'
import { watchRequests } from '../lib/request-events.js'

function frozen(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value)) frozen(inner)
  }
  return value
}

/** Minimal stand-in for the parts of Cordis the watcher relies on. */
function createHost() {
  const listeners = new Map()
  return {
    ctx: {
      on(name, listener) {
        const set = listeners.get(name) ?? new Set()
        set.add(listener)
        listeners.set(name, set)
        return () => set.delete(listener)
      },
    },
    /** Run the registered llm/stream waterfall hooks around one terminal. */
    stream(options, terminal) {
      const hooks = [...(listeners.get('llm/stream') ?? [])]
      let index = 0
      const next = () => {
        const listener = hooks[index++]
        return listener === undefined ? terminal() : listener(options, next)
      }
      return next()
    },
    /** Dispatch one session log event to the registered listeners. */
    sessionEvent(session, event) {
      for (const listener of [...(listeners.get('session/event') ?? [])]) listener(session, event)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
    names() {
      return [...listeners.keys()].sort()
    },
    /** What Cordis does to `ctx.on` hooks when the owning plugin fiber disposes. */
    unloadFiber() {
      for (const set of listeners.values()) set.clear()
    },
  }
}

/** A model stream that would notice if the observer consumed it. */
function createStreamSpy() {
  const spy = {
    iterated: 0,
    [Symbol.asyncIterator]() {
      spy.iterated += 1
      return { next: async () => ({ done: true, value: undefined }) }
    },
  }
  return spy
}

function modelSelection(data = {}, overrides = {}) {
  return {
    type: 'model/selection',
    seq: 11,
    time: 1_700_000_000_000,
    data: { provider: 'provider-selection', model: 'model-selection', ...data },
    ...overrides,
  }
}

function requestHeader(config = {}, overrides = {}) {
  return {
    type: 'request/header',
    seq: 12,
    time: 1_700_000_000_001,
    data: {
      reason: 'initial',
      header: {
        config: { provider: 'provider-header', model: 'model-header', ...config },
        adapterDefaults: { reasoningEffort: true },
        tools: [{ name: 'TOOL_SECRET', description: 'TOOL_DESCRIPTION_SECRET' }],
        system: 'SYSTEM_SECRET',
      },
      ...overrides,
    },
  }
}

test('llm/stream relays the route while returning next()\'s stream untouched', () => {
  const host = createHost()
  const seen = []
  watchRequests(host.ctx, event => seen.push(event))

  const options = frozen({
    provider: 'provider-stream',
    model: 'model-stream',
    reasoningEffort: 'high',
    sessionId: 'session-stream',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'MESSAGE_SECRET' }] }],
    tools: [{ name: 'TOOL_SECRET', description: 'TOOL_DESCRIPTION_SECRET' }],
    system: 'SYSTEM_SECRET',
    apiKey: 'API_KEY_SECRET',
    headers: { authorization: 'BEARER_SECRET' },
    temperature: 0.7,
    maxTokens: 4096,
    stop: ['STOP_SECRET'],
  })

  const stream = createStreamSpy()
  let terminalCalls = 0
  const result = host.stream(options, () => {
    terminalCalls += 1
    return stream
  })

  assert.equal(result, stream)
  assert.equal(terminalCalls, 1)
  assert.equal(stream.iterated, 0)
  assert.deepEqual(seen, [{
    event: 'llm/stream',
    sessionId: 'session-stream',
    provider: 'provider-stream',
    model: 'model-stream',
    reasoningEffort: 'high',
  }])
  assert.deepEqual(Object.keys(seen[0]), ['event', 'sessionId', 'provider', 'model', 'reasoningEffort'])
  const serialized = JSON.stringify(seen)
  for (const secret of ['MESSAGE_SECRET', 'TOOL_SECRET', 'TOOL_DESCRIPTION_SECRET', 'SYSTEM_SECRET', 'API_KEY_SECRET', 'BEARER_SECRET', 'STOP_SECRET']) {
    assert.equal(serialized.includes(secret), false, secret)
  }
})

test('llm/stream omits absent sessionId and reasoningEffort and emits every call', () => {
  const host = createHost()
  const seen = []
  watchRequests(host.ctx, event => seen.push(event))
  let terminalCalls = 0
  const terminal = () => {
    terminalCalls += 1
    return createStreamSpy()
  }

  // A hand-built call without sessionId and without an effort.
  host.stream({ provider: 'p1', model: 'm1', messages: [] }, terminal)
  // Blank strings are "not provided", not data to forward.
  host.stream({ provider: 'p2', model: 'm2', sessionId: '', reasoningEffort: '' }, terminal)
  // The same route called twice is two actual calls, so two observations.
  host.stream({ provider: 'p1', model: 'm1', sessionId: 's1' }, terminal)

  assert.equal(terminalCalls, 3)
  assert.deepEqual(seen, [
    { event: 'llm/stream', provider: 'p1', model: 'm1' },
    { event: 'llm/stream', provider: 'p2', model: 'm2' },
    { event: 'llm/stream', sessionId: 's1', provider: 'p1', model: 'm1' },
  ])
  assert.deepEqual(Object.keys(seen[0]), ['event', 'provider', 'model'])
  assert.deepEqual(Object.keys(seen[1]), ['event', 'provider', 'model'])
  assert.deepEqual(Object.keys(seen[2]), ['event', 'sessionId', 'provider', 'model'])
})

test('llm/stream observation failures never change next() or the returned stream', () => {
  const host = createHost()
  const seen = []
  watchRequests(host.ctx, event => {
    seen.push(event)
    throw new Error('consumer failed')
  })
  const stream = createStreamSpy()
  let terminalCalls = 0
  const result = host.stream(
    { provider: 'p1', model: 'm1', sessionId: 's1' },
    () => {
      terminalCalls += 1
      return stream
    },
  )
  assert.equal(result, stream)
  assert.equal(terminalCalls, 1)
  assert.equal(seen.length, 1)

  // A hostile options object is contained before next() as well.
  const throwing = { get provider() { throw new Error('hostile getter') }, model: 'm2' }
  const stream2 = createStreamSpy()
  let terminalCalls2 = 0
  const result2 = host.stream(throwing, () => {
    terminalCalls2 += 1
    return stream2
  })
  assert.equal(result2, stream2)
  assert.equal(terminalCalls2, 1)
  assert.equal(seen.length, 1)

  // A malformed route still reaches the adapter, and nothing is emitted.
  let terminalCalls3 = 0
  host.stream({ provider: '', model: 'm3' }, () => {
    terminalCalls3 += 1
    return createStreamSpy()
  })
  assert.equal(terminalCalls3, 1)
  assert.equal(seen.length, 1)
})

test('rejected emit promises are contained and the warning is generic and rate-limited', async () => {
  const host = createHost()
  const warnings = []
  host.ctx.logger = { warn: message => warnings.push(message) }
  const seen = []
  const rejected = []
  const onUnhandled = reason => rejected.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    watchRequests(host.ctx, event => {
      seen.push(event)
      if (event.event === 'llm/stream') return Promise.reject(new Error('STREAM_REJECT_SECRET'))
      throw new Error('SESSION_SYNC_SECRET')
    })

    const stream = createStreamSpy()
    let terminalCalls = 0
    const result = host.stream(
      { provider: 'p1', model: 'm1' },
      () => {
        terminalCalls += 1
        return stream
      },
    )
    assert.equal(result, stream)
    assert.equal(terminalCalls, 1)
    assert.doesNotThrow(() => host.sessionEvent({ id: 'session-log' }, modelSelection()))
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(seen.length, 2)
    assert.equal(rejected.length, 0)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].includes('auto-slim: request-events'), true)
    assert.equal(warnings[0].includes('SECRET'), false)
    assert.equal(JSON.stringify(warnings).includes('STREAM_REJECT_SECRET'), false)
    assert.equal(JSON.stringify(warnings).includes('SESSION_SYNC_SECRET'), false)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('session log selection and header events map to their route fields only', () => {
  const host = createHost()
  const seen = []
  watchRequests(host.ctx, event => seen.push(event))

  const session = frozen({ id: 'session-log', secret: 'SESSION_SECRET' })
  host.sessionEvent(session, frozen(modelSelection({ reasoningEffort: 'high', note: 'SELECTION_SECRET' })))
  host.sessionEvent(session, frozen(requestHeader({ reasoningEffort: 'low', temperature: 0.2, stop: ['STOP_SECRET'] })))
  host.sessionEvent(session, frozen(modelSelection({ session: 'x' }, { data: { provider: 'p3', model: 'm3' } })))
  host.sessionEvent(session, frozen({
    type: 'user/message',
    seq: 13,
    time: 1_700_000_000_002,
    data: { content: [{ type: 'text', text: 'MESSAGE_SECRET' }], source: { kind: 'user' } },
  }))

  assert.deepEqual(seen, [
    {
      event: 'model/selection',
      sessionId: 'session-log',
      provider: 'provider-selection',
      model: 'model-selection',
      reasoningEffort: 'high',
    },
    {
      event: 'request/header',
      sessionId: 'session-log',
      provider: 'provider-header',
      model: 'model-header',
      reasoningEffort: 'low',
    },
    {
      event: 'model/selection',
      sessionId: 'session-log',
      provider: 'p3',
      model: 'm3',
    },
  ])
  assert.deepEqual(Object.keys(seen[0]), ['event', 'sessionId', 'provider', 'model', 'reasoningEffort'])
  assert.deepEqual(Object.keys(seen[1]), ['event', 'sessionId', 'provider', 'model', 'reasoningEffort'])
  assert.deepEqual(Object.keys(seen[2]), ['event', 'sessionId', 'provider', 'model'])
  const serialized = JSON.stringify(seen)
  for (const secret of ['SELECTION_SECRET', 'SESSION_SECRET', 'STOP_SECRET', 'TOOL_SECRET', 'TOOL_DESCRIPTION_SECRET', 'SYSTEM_SECRET', 'MESSAGE_SECRET']) {
    assert.equal(serialized.includes(secret), false, secret)
  }
})

test('session log events with malformed or unknown payloads are ignored', () => {
  const host = createHost()
  const seen = []
  watchRequests(host.ctx, event => seen.push(event))

  const session = { id: 'session-log' }
  const header = requestHeader()
  const cases = [
    [null, modelSelection()],
    [session, null],
    [session, { type: 'model/selection' }],
    [session, { type: 'model/selection', data: { provider: '', model: 'm' } }],
    [session, { type: 'model/selection', data: { provider: 'p', model: 9 } }],
    [session, { type: 'request/header' }],
    [session, { type: 'request/header', data: { header: {} } }],
    [session, { type: 'request/header', data: { header: { config: { provider: 'p' } } } }],
    [session, { type: 'request/header', data: { header: { config: { provider: 'p', model: '' } } } }],
    [{}, modelSelection()],
    [null, header],
    [session, { type: 'turn/start', data: { turn: 1 } }],
  ]
  for (const [eventSession, event] of cases) host.sessionEvent(eventSession, event)
  assert.deepEqual(seen, [])

  // A non-string effort is omitted rather than forwarded.
  host.sessionEvent(session, { type: 'model/selection', data: { provider: 'p', model: 'm', reasoningEffort: 7 } })
  assert.deepEqual(seen, [{ event: 'model/selection', sessionId: 'session-log', provider: 'p', model: 'm' }])
})

test('removes both listeners on explicit dispose and on fiber unload', () => {
  const host = createHost()
  const seen = []
  const dispose = watchRequests(host.ctx, event => seen.push(event))
  assert.deepEqual(host.names(), ['llm/stream', 'session/event'])
  assert.equal(host.count('llm/stream'), 1)
  assert.equal(host.count('session/event'), 1)

  dispose()
  dispose()
  assert.equal(host.count('llm/stream'), 0)
  assert.equal(host.count('session/event'), 0)
  let terminalCalls = 0
  host.stream({ provider: 'p', model: 'm' }, () => {
    terminalCalls += 1
    return createStreamSpy()
  })
  host.sessionEvent({ id: 'session-log' }, modelSelection())
  assert.equal(terminalCalls, 1)
  assert.deepEqual(seen, [])

  const host2 = createHost()
  const seen2 = []
  watchRequests(host2.ctx, event => seen2.push(event))
  host2.unloadFiber()
  host2.stream({ provider: 'p', model: 'm' }, () => createStreamSpy())
  host2.sessionEvent({ id: 'session-log' }, modelSelection())
  assert.deepEqual(seen2, [])
})

test('validates its inputs', () => {
  const host = createHost()
  assert.throws(() => watchRequests(null, () => {}), TypeError)
  assert.throws(() => watchRequests({}, () => {}), TypeError)
  assert.throws(() => watchRequests(host.ctx, null), TypeError)
  assert.deepEqual(host.names(), [])
})
