import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuxiliaryUsageStore, readUsage } from '../lib/usage-auxiliary.js'
import { storageKeyOf } from '../lib/auto-decision-store.js'

function mockStorage() {
  const state = { data: new Map(), legacy: new Map(), puts: 0, scans: 0, opens: 0, closes: 0, legacyOpens: 0 }
  state.open = async spec => {
    if (spec.name === 'dsh_auto_slim_aux_usage') {
      assert.deepEqual(Object.keys(spec.tables), ['calls'])
      assert.equal(spec.version, 1)
      state.legacyOpens++
      return { table: () => ({ entries: () => state.legacy.entries() }), close: async () => {} }
    }
    assert.equal(spec.layout, 'per-record')
    state.opens++
    const data = state.data
    const global = {
      get: () => state.marker ?? spec.global.initial,
      async set(value) {
        await state.beforeMarker?.(value)
        state.marker = structuredClone(spec.global.schema.parse(value))
      },
    }
    const table = {
      get: key => data.get(key),
      entries() { state.scans++; state.beforeScan?.(); return data.entries() },
      async put(key, value) {
        assert.match(key, /^a_[0-9a-f]{64}$/)
        state.puts++
        await state.beforePut?.(key, value)
        data.set(key, structuredClone(spec.tables.owners.valueSchema.parse(value)))
      },
      async delete(key) { await state.beforeDelete?.(key); return data.delete(key) },
    }
    if (state.noDelete) delete table.delete
    return { global, table(name) { assert.equal(name, 'owners'); return table },
      async close() { state.closes++; await state.beforeClose?.() } }
  }
  return state
}

function seed(storage, id, sessionId, status, kind = 'auto-judge') {
  const key = String(id).padStart(64, '0')
  storage.legacy.set(key, { schema: 1, id: key, kind, sessionId, status, recordedAt: 10,
    provider: 'private-provider', model: 'private-model',
    ...(status === 'reported' ? { usage: { inputTokens: 4, outputTokens: 3, cacheReadTokens: 1, reasoningTokens: 2 } } : {}) })
}

const read = async (aux, ids = ['root', 'child']) => (await aux.snapshot(ids, 'root')).auxiliaryCalls
const note = { sessionId: 'root', kind: 'auto-judge', durationMs: 1.25 }

for (const stop of ['put', 'marker', 'verification']) test(`restart after ${stop} uses the same baseline, exact totals and no reimport`, async () => {
  const db = mockStorage()
  seed(db, 1, 'root', 'reported')
  seed(db, 2, 'child', 'pending')
  seed(db, 3, 'root', 'invalid')
  seed(db, 4, 'root', 'unreported', 'task-card')
  const backup = structuredClone(db.legacy)
  if (stop === 'put') db.beforePut = () => { if (db.puts === 2) throw new Error('interrupted') }
  if (stop === 'marker') db.beforeMarker = value => { if (value.complete) throw new Error('interrupted') }
  if (stop === 'verification') db.beforeScan = () => {
    if (db.data.size > 0) db.data.get(storageKeyOf('root')).buckets[0].calls++
  }
  let aux = createAuxiliaryUsageStore(db, { now: () => 100 })
  const failed = await read(aux)
  assert.equal(failed.storage, 'unavailable')
  assert.equal(failed.incomplete, true)
  assert.equal(db.marker.complete, false)
  assert.equal(db.marker.baseline, 100)
  assert.deepEqual(db.legacy, backup)
  await aux.close()
  db.beforePut = db.beforeMarker = db.beforeScan = undefined
  aux = createAuxiliaryUsageStore(db, { now: () => 200 })
  const snapshot = await aux.snapshot(['root', 'child', 'child'], 'root')
  assert.equal(snapshot.invalid, true)
  assert.equal(snapshot.auxiliaryCalls.incomplete, true)
  assert.equal(db.marker.complete, true)
  assert.equal(db.marker.baseline, 100)
  const [judge, card] = snapshot.auxiliaryCalls.byKind
  assert.deepEqual([judge.calls, judge.pending, judge.unreported, judge.totalTokens, judge.timedCalls], [1, 1, 1, 8, 0])
  assert.deepEqual([judge.reasoningTokens, judge.cacheReadReportedCalls, judge.cacheWriteReportedCalls], [2, 1, 0])
  assert.equal(card.unreported, 1)
  assert.equal(snapshot.auxiliaryCalls.rootByKind[0].pending, 0)
  const stored = db.data.get(storageKeyOf('root'))
  assert.equal(stored.buckets[0].migratedAt, 100)
  assert.doesNotMatch(JSON.stringify(stored), /lastAt|recordedAt|private|sessionId|callId|model|provider/)
  assert.equal(await aux.clear('root'), true)
  await aux.close()
  aux = createAuxiliaryUsageStore(db)
  assert.deepEqual((await read(aux)).rootByKind, [])
  assert.equal(db.legacyOpens, 2)
  assert.deepEqual(db.legacy, backup)
  await aux.close()
})

test('settlements during migration stay staged and are merged once, after verification', async () => {
  const db = mockStorage()
  seed(db, 1, 'root', 'reported')
  const reached = Promise.withResolvers(), resume = Promise.withResolvers()
  db.beforeMarker = async marker => { if (marker.complete) { reached.resolve(); await resume.promise } }
  const aux = createAuxiliaryUsageStore(db, { now: () => 1000 })
  const pending = read(aux)
  await reached.promise
  aux.record(note, readUsage({ inputTokens: 2, outputTokens: 0 }))
  assert.equal(db.data.get(storageKeyOf('root')).buckets[0].calls, 1)
  resume.resolve()
  const [row] = (await pending).byKind
  assert.deepEqual([row.totalTokens, row.calls, row.timedCalls, row.totalDurationMs], [10, 2, 1, 1.25])
  await aux.close()
  const reopened = createAuxiliaryUsageStore(db)
  assert.deepEqual((await read(reopened)).byKind, [row])
  assert.equal(db.legacyOpens, 1)
  await reopened.close()
})

test('key mismatch and invalid legacy values never commit or delete old data', async () => {
  for (const patch of [{ id: '1'.repeat(64) }, { sessionId: '' }, { kind: 'bad' }, { usage: { inputTokens: -1, outputTokens: 1 } }]) {
    const db = mockStorage()
    seed(db, 1, 'root', 'reported')
    Object.assign([...db.legacy.values()][0], patch)
    const backup = structuredClone(db.legacy)
    const aux = createAuxiliaryUsageStore(db)
    assert.equal((await read(aux)).storage, 'unavailable')
    assert.equal(db.marker.complete, false)
    assert.equal(db.puts, 0)
    assert.deepEqual(db.legacy, backup)
    await aux.close()
  }
})

test('migration caps by stable owner key, never trims the read-only source', async () => {
  const db = mockStorage()
  for (const id of [1, 2, 3]) seed(db, id, String(id), 'reported')
  const aux = createAuxiliaryUsageStore(db, { limits: { aggregates: 2 } })
  const report = await read(aux, ['1', '2', '3'])
  assert.equal(report.byKind[0].calls, 2)
  assert.equal(report.truncated, true)
  assert.deepEqual([...db.data.keys()].sort(), ['1', '2', '3'].map(storageKeyOf).sort().slice(1))
  assert.equal(db.legacy.size, 3)
  await aux.close()
})


test('transient initialization and failed handle cleanup back off, preserving staged totals exactly once', async () => {
  for (const point of ['open', 'scan', 'close']) {
    const db = mockStorage()
    let now = 100, attempts = 0
    const original = db.open
    db.open = spec => {
      if (spec.tables.owners && ++attempts === 1 && point === 'open') throw new Error('busy')
      return original(spec)
    }
    db.beforeScan = () => { if (attempts === 1) throw new Error('transient read') }
    db.beforeClose = () => { if (point === 'close' && attempts === 1) throw new Error('close failed') }
    const aux = createAuxiliaryUsageStore(db, { now: () => now })
    assert.equal(aux.record(note, readUsage(null)), true)
    const failed = await read(aux)
    assert.equal(failed.storage, 'unavailable')
    assert.equal(failed.incomplete, true)
    assert.equal(db.closes, point === 'open' ? 0 : 1)
    assert.equal((await read(aux)).storage, 'unavailable')
    assert.equal(attempts, 1)
    now += 250
    const ready = await read(aux)
    assert.equal(attempts, 2)
    assert.equal(ready.storage, 'persistent')
    assert.equal(ready.byKind[0].unreported, 1)
    assert.equal(ready.byKind[0].timedCalls, 1)
    await aux.close()
    assert.equal(db.closes, point === 'open' ? 1 : 2)
    assert.equal(db.data.get(storageKeyOf('root')).buckets[0].unreported, 1)
  }
})

test('terminal initialization failure is not retried or exposed', async () => {
  const db = mockStorage()
  db.beforeScan = () => { throw Object.assign(new Error('sensitive'), { code: 'unknown-state' }) }
  let now = 200
  const aux = createAuxiliaryUsageStore(db, { now: () => now })
  assert.equal((await read(aux)).storage, 'unavailable')
  now += 10_000
  const report = await read(aux)
  assert.equal(report.incomplete, true)
  assert.equal(report.storage, 'unavailable')
  assert.deepEqual(report.byKind, [])
  assert.equal(db.opens, 1)
  assert.equal(db.closes, 1)
  assert.doesNotMatch(JSON.stringify(report), /sensitive/)
  await aux.close()
})

test('a retry replaces a failed snapshot without accumulating twice, hard errors quarantine writes', async () => {
  const db = mockStorage()
  const aux = createAuxiliaryUsageStore(db, { limits: { flushRounds: 1, retryBackoffMs: 0 } })
  await read(aux)
  db.beforePut = () => { throw new Error('transient') }
  aux.record(note, readUsage({ inputTokens: 3, outputTokens: 1 }))
  await aux.flush()
  assert.equal((await read(aux)).unreconciled, 1)
  assert.equal(db.data.size, 0)
  db.beforePut = undefined
  await aux.flush()
  assert.equal((await read(aux)).unreconciled, 0)
  assert.equal(db.data.get(storageKeyOf('root')).buckets[0].calls, 1)
  db.beforePut = () => { throw Object.assign(new Error('sensitive'), { code: 'unknown-state' }) }
  aux.record({ ...note }, readUsage(null))
  await aux.flush()
  const state = await read(aux)
  assert.equal(state.storage, 'unavailable')
  assert.equal(state.incomplete, true)
  assert.doesNotMatch(JSON.stringify(state), /sensitive/)
  assert.equal(await aux.close(), false)
})

test('failed trimming preserves the old rows until retry and persists only the surviving full snapshots', async () => {
  const db = mockStorage()
  let now = 100
  const aux = createAuxiliaryUsageStore(db, { now: () => ++now, limits: { aggregates: 2, writeAttempts: 1, flushRounds: 1 } })
  await read(aux)
  for (const sessionId of ['old', 'root']) aux.record({ ...note, sessionId }, readUsage(null))
  await aux.flush()
  db.beforeDelete = () => { throw new Error('transient trim failure') }
  aux.record({ ...note, sessionId: 'child' }, readUsage(null))
  await aux.flush()
  assert.equal(db.data.size, 2)
  assert.equal(db.data.has(storageKeyOf('old')), true)
  assert.equal((await read(aux)).incomplete, true)
  db.beforeDelete = undefined
  await aux.flush()
  assert.equal(db.data.has(storageKeyOf('old')), false)
  assert.equal(db.data.get(storageKeyOf('child')).buckets[0].timedCalls, 1)
  assert.equal(db.data.size, 2)
  await aux.close()
})

test('new snapshots batch writes and persist unresolved streams as gaps without a replay index', async () => {
  const db = mockStorage()
  const aux = createAuxiliaryUsageStore(db, { limits: { flushDelayMs: 60000 } })
  await read(aux)
  const flight = {}
  for (let i = 0; i < 100; i++) aux.record({ ...note, taskId: 'private' }, readUsage(null))
  aux.record({ ...note, flight, phase: 'started' }, readUsage(null))
  assert.equal(db.puts, 0)
  await aux.close()
  assert.equal(db.puts, 1)
  assert.doesNotMatch(JSON.stringify([...db.data.values()]), /private|flight|taskId|callId|sessionId|provider|model/)
  const restored = createAuxiliaryUsageStore(db)
  assert.equal(restored.record({ ...note, phase: 'settled', flight }, readUsage(null)), false)
  const report = await read(restored)
  assert.equal(report.incomplete, true)
  assert.equal(report.byKind[0].pending, 1)
  assert.equal(report.byKind[0].timedCalls, 100)
  assert.equal(report.byKind[0].unreported, 100)
  assert.equal(report.byKind[0].totalDurationMs, 125)
  await restored.close()
})

test('lack of delete support never certifies a clear or replaces a persistent owner', async () => {
  const db = mockStorage()
  db.noDelete = true
  const aux = createAuxiliaryUsageStore(db, { limits: { aggregates: 1 } })
  await read(aux)
  aux.record({ ...note }, readUsage(null))
  await aux.flush()
  const saved = structuredClone(db.data)
  assert.equal(aux.record({ ...note, sessionId: 'child' }, readUsage(null)), false)
  assert.equal((await read(aux)).incomplete, true)
  assert.equal(await aux.clear('root'), false)
  await aux.close()
  assert.deepEqual(db.data, saved)
})

test('a timed-out migration write cannot finish migration; matching snapshots are not written again', async () => {
  const db = mockStorage()
  seed(db, 1, 'root', 'reported')
  seed(db, 2, 'child', 'reported')
  const paused = Promise.withResolvers(), released = Promise.withResolvers()
  db.beforePut = async () => { if (db.puts === 2) { await paused.promise; released.resolve() } }
  const blocked = createAuxiliaryUsageStore(db, { now: () => 900, limits: { writeTimeoutMs: 25 } })
  const failed = await read(blocked)
  assert.equal(failed.storage, 'unavailable')
  assert.equal(failed.incomplete, true)
  assert.equal(db.marker.complete, false)
  assert.equal(db.data.size, 1)
  await blocked.close()
  paused.resolve()
  await released.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(db.data.size, 2)
  assert.equal(db.marker.complete, false)
  const reopened = createAuxiliaryUsageStore(db, { now: () => 1500 })
  assert.equal((await read(reopened)).byKind[0].totalTokens, 16)
  assert.equal(db.puts, 2)
  assert.equal(db.marker.baseline, 900)
  assert.equal(db.marker.complete, true)
  await reopened.close()
})

test('a missing completion marker beside saved owners quarantines the domain instead of reimporting', async () => {
  const db = mockStorage()
  seed(db, 1, 'root', 'reported')
  const first = createAuxiliaryUsageStore(db)
  await read(first)
  first.record(note, readUsage({ inputTokens: 1, outputTokens: 1 }))
  await first.close()
  const before = structuredClone(db.data)
  db.marker = undefined
  const second = createAuxiliaryUsageStore(db)
  assert.equal((await read(second)).storage, 'unavailable')
  assert.equal(db.legacyOpens, 1)
  assert.deepEqual(db.data, before)
  await second.close()
})
