import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { AUXILIARY_USAGE_DOMAIN, createAuxiliaryUsageStore } from '../lib/usage-auxiliary.js'
import { createUsageTracker } from '../lib/usage.js'

function context(facility) {
  const live = [
    { id: 'root' },
    { id: 'child', origin: 'subagent', parentSession: 'root' },
    { id: 'side', origin: 'side', parentSession: 'root' },
  ].map(header => ({
    header, seq: 0, inheritedEventCount: 0,
    async readEvents() { return [] },
  }))
  return {
    get storageDomain() { throw new Error('storageDomain is not a required inject') },
    get: name => name === 'storageDomain' ? facility : undefined,
    sessions: { get: id => live.find(s => s.header.id === id), list: () => live },
    subagents: { listDescendants: id => id !== 'root' ? [] : [
      { kind: 'child', id: 'child', parentId: 'root', mode: 'continuable' },
      { kind: 'child', id: 'side', parentId: 'root', mode: 'external' },
    ] },
  }
}

function call(patch = {}) {
  return { kind: 'auto-judge', callId: 'private/call:雪', sessionId: 'root',
    provider: 'provider', model: 'model', rawPrompt: 'private raw prompt', ...patch }
}

function mockStorage() {
  const store = { data: new Map(), puts: 0, reads: 0, opens: 0, closes: 0, scans: 0, fail: undefined,
    entriesFailures: 0, deleteFailures: 0, closeFailures: 0, entriesError: undefined }
  store.open = async spec => {
    assert.equal(spec.name, AUXILIARY_USAGE_DOMAIN)
    assert.equal(spec.layout, 'per-record')
    const schema = spec.tables.calls.valueSchema
    store.opens++
    return {
      table(name) {
        assert.equal(name, 'calls')
        return {
          get(key) { store.reads++; return store.data.get(key) },
          async put(key, value) {
            assert.match(key, /^[0-9a-f]{64}$/)
            if (store.fail !== undefined) throw store.fail
            store.puts++
            store.data.set(key, structuredClone(schema.parse(value)))
          },
          async delete(key) {
            if (store.deleteFailures > 0) {
              store.deleteFailures--
              throw new Error('trim failed')
            }
            return store.data.delete(key)
          },
          entries() {
            store.scans++
            if (store.entriesFailures > 0) {
              store.entriesFailures--
              throw store.entriesError ?? new Error('scan failed')
            }
            return store.data.entries()
          },
        }
      },
      async close() {
        store.closes++
        if (store.closeFailures > 0) {
          store.closeFailures--
          throw new Error('close failed')
        }
      },
    }
  }
  return store
}

const summarize = report => report.auxiliaryCalls.byModel.map(row => [
  row.kind, row.label, row.calls, row.totalTokens, row.unreported, row.pending,
])

test('auxiliary usage retries transient open and bounds failures and retained rows', async () => {
  const storage = mockStorage()
  const open = storage.open
  let now = 1000, failures = 0
  storage.open = spec => { if (++failures === 1) throw new Error('busy'); return open(spec) }
  const options = { maxRecords: 2, now: () => now }
  let aux = createAuxiliaryUsageStore(storage, options)
  const put = (callId, model = callId) => aux.record(call({ callId, model, parsed: { kind: 'none' } }))
  for (const id of ['f-1', 'f-2', 'f-3']) assert.equal(await put(id), false)
  assert.equal((await aux.snapshot(['root'])).unreconciled, 2)
  assert.equal(failures, 1)
  now += 300
  for (const id of ['record-1', 'record-2', 'record-3']) assert.equal(await put(id), true)
  assert.equal(storage.data.size, 2)
  await aux.close()
  aux = createAuxiliaryUsageStore(storage, options)
  assert.deepEqual((await aux.snapshot(['root'])).records.map(row => row.model), ['record-2', 'record-3'])
  await aux.close()
})

test('typed calls reconcile by stable ID across reopens, isolated kinds and verified session roots', async () => {
  const storage = mockStorage()
  const ctx = context(storage)
  let tracker = createUsageTracker(ctx)
  assert.equal(storage.opens, 0)
  assert.equal(await tracker.onJudge(call({ phase: 'started' })), true)
  const pending = await tracker.report('root')
  assert.deepEqual(summarize(pending), [['auto-judge', 'provider/model', 0, 0, 0, 1]])
  assert.equal(pending.auxiliaryCalls.history, 'untraceable')
  assert.equal(pending.auxiliaryCalls.storage, 'persistent')
  await tracker.dispose()
  tracker = createUsageTracker(ctx)
  const usage = { inputTokens: 3, outputTokens: 6, cacheReadTokens: 2, cacheWriteTokens: 1,
    reasoningTokens: 4, totalTokens: 9000, rawPrompt: 'secret fields' }
  const judge = call({ usage })
  const note = call({ kind: 'task-card', sessionId: 'child' })
  const laterNote = call({ kind: 'task-card', callId: 'other-turn', sessionId: 'child',
    usage: { inputTokens: 0, outputTokens: 0 } })
  await Promise.all([tracker.onJudge(judge), tracker.onJudge(judge), tracker.onJudge(note),
    tracker.onJudge(laterNote), tracker.onJudge(call({ callId: 'side', sessionId: 'side', usage }))])
  const report = await tracker.report('root')
  assert.deepEqual(summarize(report), [
    ['auto-judge', 'provider/model', 1, 12, 0, 0],
    ['task-card', 'provider/model', 1, 0, 1, 0],
  ])
  assert.equal(report.auxiliaryCalls.byKind[0].cacheHitRate, 2 / 6)
  assert.equal(report.auxiliaryCalls.byKind[0].cacheHitRateReportedCalls, 1)
  assert.equal(report.auxiliaryCalls.byKind[0].reasoningTokens, 4)
  assert.equal(report.totals.totalTokens, 0)
  assert.deepEqual(report.judges, [])
  assert.notEqual(report.dataVersion, pending.dataVersion)
  assert.equal(storage.puts, 5, 'duplicate callbacks must not rewrite storage')
  const forChild = await tracker.report('child')
  assert.deepEqual(summarize(forChild), [['task-card', 'provider/model', 1, 0, 1, 0]])
  assert.equal(storage.scans, 2, 'reports must not rescan unrelated auxiliary history')
  assert.doesNotMatch(JSON.stringify([...storage.data.values()]), /private|secret fields|9000/)
  assert.doesNotMatch(JSON.stringify(report), /private|secret fields|9000/)
  await tracker.dispose()
  tracker = createUsageTracker(ctx)
  assert.equal((await tracker.report('root')).dataVersion, report.dataVersion)
  await tracker.dispose()
  assert.equal(storage.closes, 3)
})

test('storage uncertainty and conflicting settlements do not fabricate or overwrite totals', async () => {
  const storage = mockStorage()
  const tracker = createUsageTracker(context(storage))
  const missing = call({ kind: 'task-card', callId: 'missing', usage: { inputTokens: -1, outputTokens: 3 } })
  const settled = call({ usage: { inputTokens: 2, outputTokens: 1 } })
  await tracker.onJudge(missing)
  storage.fail = new Error('sensitive transient error')
  assert.equal(await tracker.onJudge(settled), false)
  const failed = await tracker.report('root')
  assert.equal(failed.auxiliaryCalls.storage, 'persistent')
  assert.equal(failed.auxiliaryCalls.unreconciled, 1)
  assert.deepEqual(failed.warnings, ['USAGE_AUXILIARY_UNRECONCILED', 'USAGE_INVALID'])
  assert.deepEqual(summarize(failed), [['task-card', 'provider/model', 0, 0, 1, 0]])
  assert.doesNotMatch(JSON.stringify(failed), /sensitive/)
  storage.fail = undefined
  assert.equal(await tracker.onJudge(settled), true)
  const recovered = await tracker.report('root')
  assert.equal(recovered.auxiliaryCalls.unreconciled, 0)
  assert.equal(await tracker.onJudge(call({ usage: { inputTokens: 200, outputTokens: 1 } })), false)
  assert.equal(await tracker.onJudge(call({ sessionId: 'child' })), false)
  const conflict = await tracker.report('root')
  assert.equal(conflict.auxiliaryCalls.unreconciled, 1, 'one stable ID, even across two affected sessions')
  assert.deepEqual(summarize(conflict), summarize(recovered))
  storage.fail = Object.assign(new Error('sensitive quarantine'), { code: 'unknown-state' })
  assert.equal(await tracker.onJudge(call({ callId: 'other' })), false)
  const quarantined = await tracker.report('root')
  assert.equal(quarantined.auxiliaryCalls.storage, 'unavailable')
  assert.deepEqual(quarantined.auxiliaryCalls.byKind, [])
  assert.ok(quarantined.warnings.includes('USAGE_AUXILIARY_STORAGE_UNAVAILABLE'))
  assert.equal(quarantined.totals.calls, 0)
  assert.doesNotMatch(JSON.stringify(quarantined), /sensitive/)
  await tracker.dispose()
})

test('auxiliary totals sum all models once per kind without mixing cache samples', async () => {
  const tracker = createUsageTracker(context())
  await tracker.onJudge(call({ model: 'a', callId: 'a', usage: { inputTokens: 50, outputTokens: 1, cacheReadTokens: 50, cacheWriteTokens: 0 } }))
  await tracker.onJudge(call({ model: 'b', callId: 'b', usage: { inputTokens: 900, outputTokens: 1 } }))
  await tracker.onJudge(call({ model: 'b', callId: 'unknown' }))
  await tracker.onJudge(call({ kind: 'task-card', model: 'b', callId: 'card', phase: 'started' }))
  const { byKind, byModel } = (await tracker.report('root')).auxiliaryCalls
  assert.equal(byKind.length, 2)
  assert.equal(byModel.length, 3)
  assert.deepEqual(byKind.map(row => [row.kind, row.calls, row.unreported, row.pending]),
    [['auto-judge', 2, 1, 0], ['task-card', 0, 0, 1]])
  assert.equal(byKind[0].totalTokens, 1002)
  assert.equal(byKind[0].cacheHitRate, 0.5)
  assert.equal(byKind[0].cacheHitRateReportedCalls, 1)
  await tracker.dispose()
})

test('cache rates include read-only samples but exclude calls with no reported read', async () => {
  const tracker = createUsageTracker(context())
  for (const [callId, usage] of [
    ['read-only', { inputTokens: 100, cacheReadTokens: 200, outputTokens: 1 }],
    ['write-only', { inputTokens: 300, cacheWriteTokens: 400, outputTokens: 1 }],
    ['both', { inputTokens: 6, cacheReadTokens: 1, cacheWriteTokens: 2, outputTokens: 1 }],
  ]) await tracker.onJudge(call({ callId, usage }))
  const [row] = (await tracker.report('root')).auxiliaryCalls.byKind
  assert.equal(row.promptTokens, 1009)
  assert.equal(row.cacheRead, 201)
  assert.equal(row.cacheReadReportedCalls, 2)
  assert.equal(row.cacheWriteReportedCalls, 2)
  assert.equal(row.cacheHitRateReportedCalls, 2)
  assert.equal(row.cacheHitRate, 201 / 309)
  assert.equal(row.cacheHitRateComplete, false)
  await tracker.dispose()
})

test('Auto decision report is metadata-only and participates in semantic dataVersion', async () => {
  const seen = []
  let count = 1
  let now = 123
  const tracker = createUsageTracker(context(), { now: () => now, reportAuto(id) {
    seen.push(id)
    if (count < 0) throw new Error('sensitive report error')
    return { decided: count }
  } })
  const first = await tracker.report('root')
  assert.deepEqual(first.auto, { decided: 1 })
  now++
  assert.equal((await tracker.report('root')).dataVersion, first.dataVersion)
  count++
  assert.notEqual((await tracker.report('root')).dataVersion, first.dataVersion)
  count = -1
  const failed = await tracker.report('root')
  assert.equal(failed.auto, null)
  assert.ok(failed.warnings.includes('USAGE_AUTO_DECISIONS_UNAVAILABLE'))
  assert.doesNotMatch(JSON.stringify(failed), /sensitive/)
  assert.deepEqual(seen, ['root', 'root', 'root', 'root'])
  await tracker.dispose()
})

async function seedAuxiliaryRows(storage, now) {
  const seed = createAuxiliaryUsageStore(storage, { maxRecords: 8, now: () => now })
  for (const callId of ['old-1', 'old-2', 'old-3']) {
    assert.equal(await seed.record(call({ callId, model: callId, parsed: { kind: 'none' } })), true)
  }
  await seed.close()
}

test('auxiliary usage recovers from a transient initialization scan failure on the next eligible operation', async () => {
  const storage = mockStorage()
  let now = 1000
  await seedAuxiliaryRows(storage, now)
  const seeded = { opens: storage.opens, closes: storage.closes, scans: storage.scans }
  storage.entriesFailures = 1
  const aux = createAuxiliaryUsageStore(storage, { maxRecords: 2, now: () => now })
  const pending = call({ callId: 'after-scan', model: 'after-scan', parsed: { kind: 'none' } })
  assert.equal(await aux.record(pending), false)
  assert.equal(storage.opens, seeded.opens + 1)
  assert.equal(storage.closes, seeded.closes + 1, 'the failed initialization handle must be closed exactly once')
  assert.equal(storage.scans, seeded.scans + 1)
  const failed = await aux.snapshot(['root'])
  assert.equal(failed.storage, 'unavailable')
  assert.deepEqual(failed.records, [])
  assert.equal(failed.unreconciled, 1)
  assert.equal(storage.opens, seeded.opens + 1, 'the backoff forbids an immediate reopen')
  now += 250
  assert.equal(await aux.record(pending), true)
  assert.equal(storage.opens, seeded.opens + 2)
  const recovered = await aux.snapshot(['root'])
  assert.equal(recovered.storage, 'persistent')
  assert.equal(recovered.unreconciled, 0)
  assert.deepEqual(recovered.records.map(row => row.model), ['old-3', 'after-scan'])
  await aux.close()
  assert.equal(storage.closes, seeded.closes + 2)
})

test('auxiliary usage recovers from a transient trim failure without replaying the failed record', async () => {
  const storage = mockStorage()
  let now = 1000
  await seedAuxiliaryRows(storage, now)
  const seeded = { opens: storage.opens, closes: storage.closes, scans: storage.scans }
  storage.deleteFailures = 1
  const aux = createAuxiliaryUsageStore(storage, { maxRecords: 1, now: () => now })
  assert.equal(await aux.record(call({ callId: 'failed-write', model: 'failed-write', parsed: { kind: 'none' } })), false)
  assert.equal(storage.opens, seeded.opens + 1)
  assert.equal(storage.closes, seeded.closes + 1)
  assert.equal(storage.scans, seeded.scans + 1)
  assert.equal(storage.data.size, 3)
  const failed = await aux.snapshot(['root'])
  assert.equal(failed.storage, 'unavailable')
  assert.deepEqual(failed.records, [])
  assert.equal(failed.unreconciled, 1)
  now += 250
  assert.equal(await aux.record(call({ callId: 'ok-write', model: 'ok-write', parsed: { kind: 'none' } })), true)
  assert.equal(storage.opens, seeded.opens + 2)
  const recovered = await aux.snapshot(['root'])
  assert.equal(recovered.storage, 'persistent')
  assert.deepEqual(recovered.records.map(row => row.model), ['ok-write'])
  assert.equal(recovered.unreconciled, 1, 'the failed record stays unreconciled and is not replayed from cache')
  await aux.close()
  assert.equal(storage.closes, seeded.closes + 2)
})

test('a failed cleanup close does not poison the serialized retry or the final close', async () => {
  const storage = mockStorage()
  let now = 1000
  storage.entriesFailures = 1
  storage.closeFailures = 1
  const aux = createAuxiliaryUsageStore(storage, { now: () => now })
  const pending = call({ callId: 'retry-close', model: 'retry-close', parsed: { kind: 'none' } })
  assert.equal(await aux.record(pending), false)
  assert.equal(storage.opens, 1)
  assert.equal(storage.closes, 1)
  assert.equal((await aux.snapshot(['root'])).unreconciled, 1)
  now += 250
  assert.equal(await aux.record(pending), true)
  assert.equal(storage.opens, 2)
  const recovered = await aux.snapshot(['root'])
  assert.equal(recovered.storage, 'persistent')
  assert.equal(recovered.unreconciled, 0)
  assert.deepEqual(recovered.records.map(row => row.model), ['retry-close'])
  await aux.close()
  assert.equal(storage.closes, 2, 'the released initialization handle is never closed twice')
})

test('a terminal initialization error stays quarantined and keeps unreconciled markers', async () => {
  const storage = mockStorage()
  let now = 1000
  storage.entriesFailures = 1
  storage.entriesError = Object.assign(new Error('sensitive quarantine'), { code: 'unknown-state' })
  const aux = createAuxiliaryUsageStore(storage, { now: () => now })
  assert.equal(await aux.record(call({ callId: 'terminal', parsed: { kind: 'none' } })), false)
  assert.equal(storage.opens, 1)
  assert.equal(storage.closes, 1)
  assert.equal(storage.scans, 1)
  now += 1_000_000
  const quarantined = await aux.snapshot(['root'])
  assert.equal(quarantined.storage, 'unavailable')
  assert.deepEqual(quarantined.records, [])
  assert.equal(quarantined.unreconciled, 1)
  assert.equal(await aux.record(call({ callId: 'still-terminal', parsed: { kind: 'none' } })), false)
  assert.equal(storage.opens, 1, 'terminal errors must not be retried')
  assert.equal(storage.scans, 1)
  assert.doesNotMatch(JSON.stringify(quarantined), /sensitive/)
  await aux.close()
  assert.equal(storage.closes, 1)
})

const hostRoot = process.env.DSH_HOST_ROOT?.trim()
test('installed rc.4 JSON domain persists safe typed usage files over a fresh backend',
  { skip: !hostRoot && 'set DSH_HOST_ROOT to enable the installed-host probe' }, async () => {
    const requireHost = createRequire(join(resolve(hostRoot), 'node_modules/@deepseek-ai/dsh/package.json'))
    for (const name of ['dsh', 'dsh-storage-domain', 'dsh-storage-json']) {
      assert.equal(requireHost(`@deepseek-ai/${name}/package.json`).version, '0.3.0-rc.4')
    }
    const [{ JsonStorageBackend }, { DomainFacility }] = await Promise.all([
      import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-storage-json')).href),
      import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-storage-domain')).href),
    ])
    const root = await mkdtemp(join(tmpdir(), 'dsh-auto-slim-usage-'))
    async function withTracker(use) {
      const backend = new JsonStorageBackend(root)
      const facilities = new Map([['storage.backend.json', backend]])
      const facility = new DomainFacility({ storage: { backend: { get: () => backend } },
        emit() {}, get: name => facilities.get(name) }, { backend: 'json' })
      const tracker = createUsageTracker(context(facility))
      try {
        return await use(tracker)
      } finally {
        await tracker.dispose()
        await facility.closeAll()
        await backend.close()
      }
    }
    const settled = call({ usage: { inputTokens: 8, cacheReadTokens: 2, outputTokens: 3 } })
    const note = call({ kind: 'task-card' })
    const before = await withTracker(async tracker => {
      assert.ok(await tracker.onJudge(settled))
      assert.ok(await tracker.onJudge(note))
      return await tracker.report('root')
    })
    const files = await readdir(join(root, AUXILIARY_USAGE_DOMAIN, 'calls'))
    assert.equal(files.length, 2)
    for (const file of files) {
      assert.match(file, /^[0-9a-f]{64}.json$/)
      assert.doesNotMatch(await readFile(join(root, AUXILIARY_USAGE_DOMAIN, 'calls', file), 'utf8'), /private/)
    }
    const after = await withTracker(async tracker => {
      assert.ok(await tracker.onJudge(settled))
      return await tracker.report('root')
    })
    assert.deepEqual(summarize(after), [
      ['auto-judge', 'provider/model', 1, 13, 0, 0],
      ['task-card', 'provider/model', 0, 0, 1, 0],
    ])
    assert.equal(after.dataVersion, before.dataVersion)
  })
