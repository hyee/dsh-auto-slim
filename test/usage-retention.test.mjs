import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAutoDecisionTracker } from '../lib/auto-decision-tracker.js'
import { createAuxiliaryUsageStore, readUsage } from '../lib/usage-auxiliary.js'
import { RETENTION_MS } from '../lib/usage-retention.js'
import { storageKeyOf } from '../lib/auto-decision-store.js'

test('90 day inactivity is opt-in per group, reads never renew, wall-clock rollback cannot age a group', async () => {
  for (const expire of [undefined, true]) {
    let now = 1000
    const options = { now: () => now, expire }
    const auto = createAutoDecisionTracker({}, options)
    const aux = createAuxiliaryUsageStore(undefined, options)
    const add = (kind, level) => {
      auto.noteDecision({ sessionId: 'root', decisionStats: { source: 'local', level, at: now } })
      aux.record({ sessionId: 'root', kind, durationMs: 1 }, readUsage(null))
    }
    const rows = async () => (await aux.snapshot(['root'], 'root')).auxiliaryCalls.byKind
    add('auto-judge', 'high')
    now += RETENTION_MS / 2
    add('task-card', 'low')
    add('task-card', 'low')
    now -= RETENTION_MS / 2
    assert.equal(auto.report('root').decisionSummary.length, 2)
    assert.equal((await rows()).length, 2)
    now += RETENTION_MS
    const summary = auto.report('root').decisionSummary
    assert.equal(summary.length, expire ? 1 : 2)
    assert.equal(summary.at(-1).count, 2)
    assert.equal((await rows()).length, expire ? 1 : 2)
    assert.equal((await rows()).at(-1).totalDurationMs, 2)
    now += RETENTION_MS / 2
    assert.equal(auto.report('root').decisionSummary.length, expire ? 0 : 2)
    assert.equal((await rows()).length, expire ? 0 : 2)
    await aux.close()
    await auto.dispose()
  }
})

test('one in-flight owner is protected at capacity; dropping an unsafe addition reports a gap', async () => {
  const aux = createAuxiliaryUsageStore(undefined, { limits: { aggregates: 1 } })
  const info = { kind: 'auto-judge', sessionId: 'root', flight: {} }
  aux.record({ ...info, phase: 'started' }, readUsage(null))
  assert.equal(aux.record({ ...info, sessionId: 'other', flight: {}, phase: 'started' }, readUsage(null)), false)
  assert.equal(aux.record({ ...info, phase: 'settled', durationMs: 0 }, readUsage(null)), true)
  const { auxiliaryCalls } = await aux.snapshot(['root', 'other'], 'root')
  assert.equal(auxiliaryCalls.incomplete, true)
  assert.equal(auxiliaryCalls.byKind[0].timedCalls, 1)
  assert.equal(auxiliaryCalls.byKind[0].pending, 0)
  assert.equal(auxiliaryCalls.byKind[0].totalDurationMs, 0)
  await aux.close()
})

for (const type of ['advice', 'auxiliary']) test(`${type}: a slow put, failed cleanup and late callbacks cannot resurrect a cleared owner`, async () => {
  const records = new Map(), started = Promise.withResolvers(), finish = Promise.withResolvers()
  let marker, stuck = true, deletes = 0
  const storageDomain = { async open(spec) {
    if (spec.tables.calls) return { table: () => ({ entries: () => [] }), close() {} }
    return { global: { get: () => marker ?? spec.global.initial, set: value => { marker = value } },
      table: () => ({ entries: () => records.entries(), get: key => records.get(key),
        async put(key, row) { started.resolve(); await finish.promise; records.set(key, row) },
        async delete(key) { deletes++; if (stuck) throw new Error('busy'); return records.delete(key) },
      }), close() {} }
  } }
  const limits = { flushDelayMs: 0, retryBackoffMs: 0, flushRounds: 1, writeAttempts: 2 }
  const advice = type === 'advice'
  const tracker = advice ? createAutoDecisionTracker({}, { storageDomain, limits }) : createAuxiliaryUsageStore(storageDomain, { limits })
  const read = () => advice ? tracker.readReport('root') : tracker.snapshot(['root'], 'root').then(r => r.auxiliaryCalls)
  const note = () => advice ? tracker.noteDecision({ sessionId: 'root', decisionStats: { source: 'model', level: 'high', at: 200 } })
    : tracker.record({ sessionId: 'root', kind: 'auto-judge', durationMs: 20 }, readUsage(null))
  await read()
  note()
  const timer = setTimeout(() => started.reject(new Error('flush did not start')), 2000)
  try { await started.promise } finally { clearTimeout(timer) }
  const pending = tracker.clear('root')
  note()
  finish.resolve()
  assert.equal(await pending, false)
  assert.equal(records.has(storageKeyOf('root')), true)
  assert.equal(deletes, 2)
  stuck = false
  assert.equal(await tracker.clear('root'), true)
  note()
  const report = await read()
  assert.deepEqual(advice ? report.decisionSummary : report.byKind, [])
  assert.equal(report.incomplete, true)
  await (advice ? tracker.dispose() : tracker.close())
  assert.equal(records.size, 0)
})

test('opt-in expiry protects a stream until settlement and rejects unrelated late results', async () => {
  let now = 1
  const aux = createAuxiliaryUsageStore(undefined, { expire: true, now: () => now })
  const info = { kind: 'task-card', sessionId: 'root', flight: {} }
  assert.equal(aux.record({ ...info, phase: 'started' }, readUsage(null)), true)
  now += RETENTION_MS
  assert.equal((await aux.snapshot(['root'], 'root')).auxiliaryCalls.byKind[0].pending, 1)
  assert.equal(aux.record({ ...info, phase: 'settled', durationMs: 0 }, readUsage(null)), true)
  now += RETENTION_MS
  assert.deepEqual((await aux.snapshot(['root'], 'root')).auxiliaryCalls.byKind, [])
  assert.equal(aux.record({ ...info, phase: 'settled' }, readUsage(null)), false)
  await aux.close()
})
