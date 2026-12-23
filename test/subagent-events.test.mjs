// Tests for lib/subagent-events.js.
//
// Evidence boundary: these tests replay payloads shaped like the lifecycle
// events published by `@deepseek-ai/dsh-subagent` 0.3.0-rc.4 into a fake Cordis
// context (listener ownership only). They do not start a real DSH host, a real
// subagent, or the host's scope-filtered dispatch; the host-side dispatch
// itself is verified separately against a live Cordis context.
import assert from 'node:assert/strict'
import test from 'node:test'
import { watchSubagents } from '../lib/subagent-events.js'

/** A run payload with the real host's start/end shape. */
function run(overrides = {}) {
  return {
    runId: 'run-1',
    provider: 'in-process',
    parentSessionId: 'session-root',
    id: 'session-child',
    local: true,
    ...overrides,
  }
}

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
    /** Dispatch one filtered event; listeners receive only the payload. */
    dispatch(name, info) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(info)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
    /** What Cordis does to `ctx.on` hooks when the owning plugin fiber disposes. */
    unloadFiber() {
      for (const set of listeners.values()) set.clear()
    },
  }
}

test('relays only the observed lifecycle fields on the happy path', () => {
  const host = createHost()
  const seen = []
  const dispose = watchSubagents(host.ctx, event => seen.push(event))

  host.dispatch('subagent/start', frozen(run({
    prompt: [{ type: 'text', text: 'PROMPT_SECRET' }],
    label: 'LABEL_SECRET',
    outputSchema: { type: 'object', properties: { secret: { const: 'SCHEMA_SECRET' } } },
    tools: ['TOOL_SECRET'],
  })))
  host.dispatch('subagent/end', frozen(run({
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'REPLY_SECRET' }],
    diagnostic: 'DIAGNOSTIC_SECRET',
    error: { message: 'ERROR_SECRET' },
    apiKey: 'API_KEY_SECRET',
  })))

  assert.deepEqual(seen, [
    {
      event: 'subagent/start',
      runId: 'run-1',
      parentSessionId: 'session-root',
      childId: 'session-child',
      provider: 'in-process',
      local: true,
    },
    {
      event: 'subagent/end',
      runId: 'run-1',
      parentSessionId: 'session-root',
      childId: 'session-child',
      provider: 'in-process',
      local: true,
      stopReason: 'completed',
    },
  ])
  assert.deepEqual(Object.keys(seen[0]), ['event', 'runId', 'parentSessionId', 'childId', 'provider', 'local'])
  assert.deepEqual(Object.keys(seen[1]), ['event', 'runId', 'parentSessionId', 'childId', 'provider', 'local', 'stopReason'])
  const serialized = JSON.stringify(seen)
  for (const secret of ['PROMPT_SECRET', 'LABEL_SECRET', 'SCHEMA_SECRET', 'TOOL_SECRET', 'REPLY_SECRET', 'DIAGNOSTIC_SECRET', 'ERROR_SECRET', 'API_KEY_SECRET']) {
    assert.equal(serialized.includes(secret), false, secret)
  }
  dispose()
})

test('pairs concurrent parent/child runs by runId and admits a later residency epoch', () => {
  const host = createHost()
  const seen = []
  watchSubagents(host.ctx, event => seen.push(event))

  const a = run({ runId: 'run-a', parentSessionId: 'root', id: 'child-a' })
  const b = run({ runId: 'run-b', parentSessionId: 'root', id: 'child-b', provider: 'acp', local: false })
  const c = run({ runId: 'run-c', parentSessionId: 'child-a', id: 'child-c' })
  host.dispatch('subagent/start', a)
  host.dispatch('subagent/start', b)
  host.dispatch('subagent/start', c)
  host.dispatch('subagent/end', { ...b, stopReason: 'error' })
  host.dispatch('subagent/end', { ...c, stopReason: 'aborted' })
  host.dispatch('subagent/end', { ...a, stopReason: 'completed' })

  // A resumed child has the same child id but a fresh runId: a new paired edge.
  const a2 = run({ runId: 'run-a2', parentSessionId: 'root', id: 'child-a' })
  host.dispatch('subagent/start', a2)
  host.dispatch('subagent/end', { ...a2, stopReason: 'max-tokens' })

  assert.deepEqual(seen, [
    { event: 'subagent/start', runId: 'run-a', parentSessionId: 'root', childId: 'child-a', provider: 'in-process', local: true },
    { event: 'subagent/start', runId: 'run-b', parentSessionId: 'root', childId: 'child-b', provider: 'acp', local: false },
    { event: 'subagent/start', runId: 'run-c', parentSessionId: 'child-a', childId: 'child-c', provider: 'in-process', local: true },
    { event: 'subagent/end', runId: 'run-b', parentSessionId: 'root', childId: 'child-b', provider: 'acp', local: false, stopReason: 'error' },
    { event: 'subagent/end', runId: 'run-c', parentSessionId: 'child-a', childId: 'child-c', provider: 'in-process', local: true, stopReason: 'aborted' },
    { event: 'subagent/end', runId: 'run-a', parentSessionId: 'root', childId: 'child-a', provider: 'in-process', local: true, stopReason: 'completed' },
    { event: 'subagent/start', runId: 'run-a2', parentSessionId: 'root', childId: 'child-a', provider: 'in-process', local: true },
    { event: 'subagent/end', runId: 'run-a2', parentSessionId: 'root', childId: 'child-a', provider: 'in-process', local: true, stopReason: 'max-tokens' },
  ])
})

test('duplicates and late results never overwrite an aborted outcome', () => {
  const host = createHost()
  const seen = []
  watchSubagents(host.ctx, event => seen.push(event))

  const cancelled = run({ runId: 'run-cancel' })
  host.dispatch('subagent/start', cancelled)
  host.dispatch('subagent/start', { ...cancelled, provider: 'replacement' })
  host.dispatch('subagent/end', { ...cancelled, stopReason: 'aborted' })
  host.dispatch('subagent/end', { ...cancelled, stopReason: 'completed' })
  host.dispatch('subagent/start', cancelled)
  host.dispatch('subagent/end', { ...cancelled, stopReason: 'error' })

  assert.deepEqual(seen, [
    { event: 'subagent/start', runId: 'run-cancel', parentSessionId: 'session-root', childId: 'session-child', provider: 'in-process', local: true },
    { event: 'subagent/end', runId: 'run-cancel', parentSessionId: 'session-root', childId: 'session-child', provider: 'in-process', local: true, stopReason: 'aborted' },
  ])
})

test('drops malformed, mismatched, and orphan lifecycle payloads', () => {
  const host = createHost()
  const seen = []
  watchSubagents(host.ctx, event => seen.push(event))

  const valid = run({ runId: 'run-valid' })
  for (const bad of [
    null, undefined, 'start', 42, [], {},
    { ...valid, runId: '' },
    { ...valid, runId: 7 },
    { ...valid, parentSessionId: '' },
    { ...valid, id: '' },
    { ...valid, provider: '' },
    { ...valid, local: 'yes' },
    { ...valid, local: 1 },
  ]) host.dispatch('subagent/start', bad)
  assert.equal(seen.length, 0)

  host.dispatch('subagent/start', valid)
  assert.equal(seen.length, 1)
  for (const bad of [
    { ...valid, id: 'another-child', stopReason: 'completed' },
    { ...valid, parentSessionId: 'another-parent', stopReason: 'completed' },
    { ...valid, provider: 'another-provider', stopReason: 'completed' },
    { ...valid, local: false, stopReason: 'completed' },
    { ...valid, runId: 'never-started', stopReason: 'completed' },
    null,
  ]) host.dispatch('subagent/end', bad)
  assert.equal(seen.length, 1)

  host.dispatch('subagent/end', { ...valid, stopReason: 'completed' })
  assert.equal(seen.length, 2)
  assert.equal(seen[1].stopReason, 'completed')
})

test('omits an unrecognized stop reason instead of forwarding free text', () => {
  const host = createHost()
  const seen = []
  watchSubagents(host.ctx, event => seen.push(event))

  const valid = run({ runId: 'run-reason' })
  host.dispatch('subagent/start', valid)
  host.dispatch('subagent/end', {
    ...valid,
    stopReason: 'PROVIDER_SECRET_REASON',
    diagnostic: 'DIAGNOSTIC_SECRET',
    lastAssistantMessage: [{ type: 'text', text: 'REPLY_SECRET' }],
  })

  assert.equal(seen.length, 2)
  assert.equal(Object.hasOwn(seen[1], 'stopReason'), false)
  assert.deepEqual(Object.keys(seen[1]), ['event', 'runId', 'parentSessionId', 'childId', 'provider', 'local'])
  for (const secret of ['PROVIDER_SECRET_REASON', 'DIAGNOSTIC_SECRET', 'REPLY_SECRET']) {
    assert.equal(JSON.stringify(seen).includes(secret), false, secret)
  }

  host.dispatch('subagent/end', { ...valid, stopReason: 'completed' })
  assert.equal(seen.length, 2)
})

test('maxRuns bounds completed history only and never evicts live runs', () => {
  const host = createHost()
  const seen = []
  watchSubagents(host.ctx, event => seen.push(event), { maxRuns: 2 })

  // Three live runs exceed the history bound while all are still unfinished.
  for (const runId of ['run-1', 'run-2', 'run-3']) {
    host.dispatch('subagent/start', run({ runId }))
  }
  assert.equal(seen.length, 3)
  for (const runId of ['run-1', 'run-2', 'run-3']) {
    host.dispatch('subagent/end', { ...run({ runId }), stopReason: 'completed' })
  }
  // All three ends survive even though completed history holds only two ids.
  assert.equal(seen.filter(event => event.event === 'subagent/end').length, 3)
  assert.equal(seen.length, 6)

  // Completed ids still inside the FIFO stay deduplicated.
  for (const runId of ['run-2', 'run-3']) {
    host.dispatch('subagent/start', run({ runId }))
  }
  assert.equal(seen.length, 6)

  // Evicted history is forgotten: the oldest completed id is accepted again.
  host.dispatch('subagent/start', run({ runId: 'run-1' }))
  assert.equal(seen.length, 7)
  assert.equal(seen.at(-1).event, 'subagent/start')
  assert.equal(seen.at(-1).runId, 'run-1')
})

test('keeps every end for 1025 concurrently live runs under the default history bound', () => {
  const host = createHost()
  const seen = []
  watchSubagents(host.ctx, event => seen.push(event))
  const count = 1025
  for (let index = 0; index < count; index += 1) {
    host.dispatch('subagent/start', run({ runId: `live-${index}`, id: `child-${index}` }))
  }
  assert.equal(seen.length, count)
  // Finish in reverse order: the oldest live run ends last and must still pair.
  for (let index = count - 1; index >= 0; index -= 1) {
    host.dispatch('subagent/end', {
      ...run({ runId: `live-${index}`, id: `child-${index}` }),
      stopReason: 'completed',
    })
  }
  const ends = seen.filter(event => event.event === 'subagent/end')
  assert.equal(ends.length, count)
  assert.equal(seen.length, count * 2)
  assert.equal(ends[0].runId, `live-${count - 1}`)
  assert.equal(ends.at(-1).runId, 'live-0')
})

test('keeps every end for concurrent live runs when maxRuns is 1', () => {
  const host = createHost()
  const seen = []
  watchSubagents(host.ctx, event => seen.push(event), { maxRuns: 1 })
  const first = run({ runId: 'run-a', id: 'child-a' })
  const second = run({ runId: 'run-b', id: 'child-b' })

  host.dispatch('subagent/start', first)
  host.dispatch('subagent/start', second)
  host.dispatch('subagent/end', { ...first, stopReason: 'aborted' })
  host.dispatch('subagent/end', { ...second, stopReason: 'completed' })

  assert.deepEqual(seen.map(event => [event.event, event.runId, event.stopReason]), [
    ['subagent/start', 'run-a', undefined],
    ['subagent/start', 'run-b', undefined],
    ['subagent/end', 'run-a', 'aborted'],
    ['subagent/end', 'run-b', 'completed'],
  ])

  // The one retained completed id still deduplicates; the evicted one is accepted again.
  host.dispatch('subagent/start', second)
  assert.equal(seen.length, 4)
  host.dispatch('subagent/start', first)
  assert.equal(seen.length, 5)
})

test('contains synchronous and rejected emit failures without changing lifecycle state', async () => {
  const host = createHost()
  const warnings = []
  // Cordis's logger service is callable (a function object with warn on it).
  const logger = () => {}
  logger.warn = message => warnings.push(message)
  host.ctx.logger = logger
  const rejected = []
  const onUnhandled = reason => rejected.push(reason)
  process.on('unhandledRejection', onUnhandled)
  let calls = 0
  const dispose = watchSubagents(host.ctx, event => {
    calls += 1
    if (event.event === 'subagent/start') throw new Error('EMIT_SYNC_SECRET')
    return Promise.reject(new Error('EMIT_REJECT_SECRET'))
  })
  try {
    const first = run({ runId: 'run-emit' })
    assert.doesNotThrow(() => host.dispatch('subagent/start', first))
    assert.doesNotThrow(() => host.dispatch('subagent/end', { ...first, stopReason: 'aborted' }))
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(calls, 2)
    assert.equal(rejected.length, 0)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].includes('SECRET'), false)

    // The aborted end was recorded even though its emit failed: a late completion is ignored.
    host.dispatch('subagent/end', { ...first, stopReason: 'completed' })
    assert.equal(calls, 2)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    dispose()
  }
})

test('removes listeners on fiber unload and on explicit dispose', () => {
  const host = createHost()
  const seen = []
  const dispose = watchSubagents(host.ctx, event => seen.push(event))
  assert.equal(host.count('subagent/start'), 1)
  assert.equal(host.count('subagent/end'), 1)

  host.unloadFiber()
  host.dispatch('subagent/start', run({ runId: 'after-unload' }))
  host.dispatch('subagent/end', run({ runId: 'after-unload', stopReason: 'completed' }))
  assert.deepEqual(seen, [])
  dispose()
  dispose()

  const host2 = createHost()
  const seen2 = []
  const dispose2 = watchSubagents(host2.ctx, event => seen2.push(event))
  dispose2()
  dispose2()
  assert.equal(host2.count('subagent/start'), 0)
  assert.equal(host2.count('subagent/end'), 0)
  host2.dispatch('subagent/start', run({ runId: 'after-dispose' }))
  assert.deepEqual(seen2, [])
})

test('validates its inputs', () => {
  const host = createHost()
  assert.throws(() => watchSubagents(null, () => {}), TypeError)
  assert.throws(() => watchSubagents({}, () => {}), TypeError)
  assert.throws(() => watchSubagents(host.ctx, null), TypeError)
  assert.throws(() => watchSubagents(host.ctx, () => {}, { maxRuns: 0 }), TypeError)
  assert.throws(() => watchSubagents(host.ctx, () => {}, { maxRuns: 1.5 }), TypeError)
})
