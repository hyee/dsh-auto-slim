// Entry integration tests for the auto-slim host half.
//
// These tests use a fake Cordis context. They verify the entry's wiring: store
// creation and lifecycle, listener ownership, cleanup, and the notification
// order that lets an observed model/selection cancel an in-flight selectRoute
// attempt even when an evidence consumer fails and agent.model.current() has
// returned to its original value (ABA). They do not boot a real DSH host or a
// real Agent/Session.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as entry from '../index.js'

function createHost({ failEvidence = false } = {}) {
  const listeners = new Map()
  const evidence = []
  return {
    ctx: {
      on(name, listener) {
        const set = listeners.get(name) ?? new Set()
        set.add(listener)
        listeners.set(name, set)
        return () => set.delete(listener)
      },
      emit(name, record) {
        assert.equal(name, 'auto-slim/evidence')
        evidence.push(record)
        if (failEvidence) throw new Error('EVIDENCE_CONSUMER_FAILED')
      },
    },
    listeners,
    evidence,
    dispatch(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
    listenerCount() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('exposes the runtime surface, forwards observed evidence, and cleans up', () => {
  assert.equal(entry.name, 'auto-slim')
  assert.equal(typeof entry.apply, 'function')
  assert.equal(typeof entry.createConfigSnapshot, 'function')
  assert.equal(typeof entry.getConfigStore, 'function')
  assert.equal(typeof entry.selectRoute, 'function')

  const host = createHost()
  const dispose = entry.apply(host.ctx)

  assert.deepEqual([...host.listeners.keys()].sort(), [
    'llm/stream',
    'loader/volatile-update',
    'session/event',
    'subagent/end',
    'subagent/start',
  ])
  assert.equal(host.count('agent/request'), 0)

  const start = { runId: 'run-1', provider: 'in-process', parentSessionId: 'session-root', id: 'child-1', local: true, prompt: 'SECRET_PROMPT' }
  host.dispatch('subagent/start', start)

  const options = Object.freeze({ provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
  const stream = { marker: 'stream' }
  let nextCalls = 0
  for (const listener of [...(host.listeners.get('llm/stream') ?? [])]) {
    const result = listener(options, () => {
      nextCalls += 1
      return stream
    })
    assert.equal(result, stream)
  }

  assert.equal(host.evidence.length, 2)
  assert.equal(host.evidence[0].event, 'subagent/start')
  assert.equal(host.evidence[1].event, 'llm/stream')
  assert.equal(JSON.stringify(host.evidence).includes('SECRET_PROMPT'), false)
  assert.equal(nextCalls, 1)

  dispose()
  assert.equal(host.listenerCount(), 0)
  assert.equal(entry.getConfigStore(host.ctx), undefined)
})

test('creates one lazy same-ctx config store, invalidates it, and disposes it with the entry', () => {
  const host = createHost()
  let reads = 0
  let enabled = false
  const config = {
    enabled: { get() { reads += 1; return enabled } },
  }

  const dispose = entry.apply(host.ctx, config)
  assert.equal(reads, 0) // apply() never reads config

  const store = entry.getConfigStore(host.ctx)
  assert.ok(store)
  assert.equal(store.revision(), 0)

  const first = store.current()
  assert.equal(reads, 1)
  assert.equal(first.enabled, false)
  assert.equal(store.revision(), 1)
  assert.equal(store.current(), first) // cached until invalidated
  assert.equal(reads, 1)

  enabled = true
  host.dispatch('loader/volatile-update')
  assert.equal(store.revision(), 1)
  const second = store.current()
  assert.equal(reads, 2)
  assert.equal(second.enabled, true)
  assert.notEqual(second, first)
  assert.equal(store.revision(), 2)

  dispose()
  assert.equal(entry.getConfigStore(host.ctx), undefined)
  assert.throws(() => store.current(), /disposed/)
  assert.equal(host.listenerCount(), 0)

  // After cleanup the same ctx can host a fresh entry and store.
  const disposeAgain = entry.apply(host.ctx, {})
  const nextStore = entry.getConfigStore(host.ctx)
  assert.ok(nextStore)
  assert.notEqual(nextStore, store)
  assert.equal(nextStore.current().enabled, true)
  disposeAgain()
  assert.equal(entry.getConfigStore(host.ctx), undefined)
})

test('partial listener registration failure rolls back the same context for retry', () => {
  const host = createHost()
  const on = host.ctx.on
  host.ctx.on = (name, listener) => { if (name === 'session/event') throw new Error('registration failure'); return on(name, listener) }
  assert.throws(() => entry.apply(host.ctx), /registration failure/)
  assert.equal(host.listenerCount(), 0)
  assert.equal(entry.getConfigStore(host.ctx), undefined)
  host.ctx.on = on
  entry.apply(host.ctx)()
  assert.equal(host.listenerCount(), 0)
})

test('model/selection notification cancels an in-flight route despite evidence failure and ABA', async () => {
  const host = createHost({ failEvidence: true })
  const dispose = entry.apply(host.ctx, {})

  const original = { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }
  let current = original
  const selected = []
  const agent = {
    session: { id: 'session-aba' },
    model: {
      current: () => current,
      select(selection) {
        selected.push(selection)
        current = selection
      },
    },
  }

  const started = deferred()
  const configGate = deferred()
  const llm = {
    async isModelInCatalog(provider, model) {
      return provider === 'provider-a' && model === 'model-a'
    },
    resolveCallConfig() {
      started.resolve()
      return configGate.promise
    },
  }

  const attempt = entry.selectRoute({
    agent,
    llm,
    selection: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
  })
  await started.promise

  // External selection A -> B -> A while validation is still awaiting
  // resolveCallConfig(). The final current() equals the starting snapshot, so
  // only the Session model/selection event can reveal the ABA change.
  current = { provider: 'provider-b', model: 'model-b' }
  assert.doesNotThrow(() => host.dispatch('session/event', { id: 'session-aba' }, {
    type: 'model/selection',
    seq: 1,
    time: 1,
    data: current,
  }))
  current = original
  assert.doesNotThrow(() => host.dispatch('session/event', { id: 'session-aba' }, {
    type: 'model/selection',
    seq: 2,
    time: 2,
    data: current,
  }))
  assert.deepEqual(agent.model.current(), original)

  // Evidence consumers threw for both events, but the notifications ran first
  // and the evidence records were still published before each failure.
  assert.deepEqual(host.evidence.map(record => [record.event, record.sessionId]), [
    ['model/selection', 'session-aba'],
    ['model/selection', 'session-aba'],
  ])

  configGate.resolve({ provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
  await assert.rejects(attempt, (error) => {
    assert.equal(error.code, 'SELECTION_STALE')
    return true
  })
  assert.deepEqual(selected, [])
  dispose()
})
