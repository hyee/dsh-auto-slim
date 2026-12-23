import assert from 'node:assert/strict'
import test from 'node:test'
import { createConfigSnapshot } from '../lib/config-snapshot.js'
import * as entry from '../index.js'

test('reads volatile config lazily once for 10 roles and shares one deep-frozen snapshot', () => {
  let reads = 0
  const source = {
    roles: Array.from({ length: 10 }, (_, index) => ({ id: `role-${index}`, model: `model-${index}` })),
  }
  const snapshot = createConfigSnapshot(() => {
    reads += 1
    return source
  })
  assert.equal(reads, 0)

  const perRole = Array.from({ length: 10 }, () =>
    Array.from({ length: 25 }, () => snapshot.read()))
  assert.equal(reads, 1)
  const shared = perRole[0][0]
  assert.equal(perRole.flat().every(value => value === shared), true)
  assert.equal(Object.isFrozen(shared), true)
  assert.equal(Object.isFrozen(shared.roles), true)
  assert.equal(Object.isFrozen(shared.roles[0]), true)

  source.roles[0].model = 'CHANGED_AT_SOURCE'
  assert.equal(shared.roles[0].model, 'model-0')
  assert.throws(() => { shared.roles[0].model = 'CHANGED_IN_SNAPSHOT' }, TypeError)
})

test('invalidate refreshes on the next read and existing references stay unchanged', () => {
  let reads = 0
  let source = { generation: 1, nested: { enabled: true } }
  const snapshot = createConfigSnapshot(() => {
    reads += 1
    return source
  })
  const first = snapshot.read()

  snapshot.invalidate()
  snapshot.invalidate()
  source = { generation: 2, nested: { enabled: false } }
  const second = snapshot.read()

  assert.equal(reads, 2)
  assert.notEqual(second, first)
  assert.deepEqual(second, { generation: 2, nested: { enabled: false } })
  assert.deepEqual(first, { generation: 1, nested: { enabled: true } })
  assert.equal(snapshot.read(), second)
  assert.equal(reads, 2)
})

test('a failed refresh keeps the last valid snapshot and is not reported as success', () => {
  let reads = 0
  let mode = 'ok'
  const snapshot = createConfigSnapshot(() => {
    reads += 1
    if (mode === 'throw') throw new Error('config read failed')
    if (mode === 'json') return { bad: 1n }
    return { generation: reads }
  })
  const first = snapshot.read()
  assert.equal(reads, 1)

  snapshot.invalidate()
  mode = 'throw'
  assert.throws(() => snapshot.read(), /config read failed/)
  assert.equal(reads, 2)
  assert.deepEqual(first, { generation: 1 })

  mode = 'json'
  assert.throws(() => snapshot.read(), TypeError)
  assert.equal(reads, 3)
  assert.deepEqual(first, { generation: 1 })

  mode = 'ok'
  const second = snapshot.read()
  assert.equal(reads, 4)
  assert.notEqual(second, first)
  assert.deepEqual(second, { generation: 4 })
})

test('createConfigSnapshot unwraps volatile refs without freezing the source', () => {
  const raw = { nested: { mode: 'auto' } }
  const snapshot = createConfigSnapshot(() => ({
    enabled: Object.freeze({ get: () => true }),
    nested: Object.freeze({ get: () => raw.nested }),
  }))
  const value = snapshot.read()
  assert.deepEqual(value, { enabled: true, nested: { mode: 'auto' } })
  assert.notEqual(value.nested, raw.nested)
  assert.equal(Object.isFrozen(value.nested), true)
  assert.equal(Object.isFrozen(raw.nested), false)
})

test('entry startup never reads settings/configEditor and does not hook agent/request', async () => {
  const listeners = new Map()
  const forbidden = []
  const ctx = {
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    emit() {},
    settings: {
      describe() {
        forbidden.push('settings.describe')
        throw new Error('settings.describe called at startup')
      },
    },
    configEditor: {
      load() {
        forbidden.push('configEditor.load')
        throw new Error('configEditor.load called at startup')
      },
    },
  }

  const dispose = entry.apply(ctx, {})
  await Promise.resolve()
  assert.equal(entry.createConfigSnapshot, createConfigSnapshot)
  assert.deepEqual(forbidden, [])
  assert.equal(listeners.has('agent/request'), false)
  dispose()
})
