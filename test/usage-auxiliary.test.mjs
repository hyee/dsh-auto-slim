import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { AUXILIARY_USAGE_DOMAIN } from '../lib/usage-auxiliary.js'
import { createUsageTracker } from '../lib/usage.js'
import { createAutoDecisionTracker } from '../lib/auto-decision-tracker.js'
import { storageKeyOf, AUTO_DECISION_DOMAIN_SPEC } from '../lib/auto-decision-store.js'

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

const summarize = report => report.auxiliaryCalls.byKind.map(row => [row.kind, row.calls, row.totalTokens, row.unreported, row.pending])

test('typed calls settle once without retaining identities or recovering individual calls', async () => {
  const tracker = createUsageTracker(context())
  const flight = {}
  assert.equal(tracker.onJudge(call({ flight, phase: 'started' })), true)
  const pending = await tracker.report('root')
  assert.deepEqual(summarize(pending), [['auto-judge', 0, 0, 0, 1]])
  assert.equal(pending.auxiliaryCalls.history, 'untraceable')
  assert.equal(pending.auxiliaryCalls.storage, 'memory')
  const usage = { inputTokens: 3, outputTokens: 6, cacheReadTokens: 2, cacheWriteTokens: 1,
    reasoningTokens: 4, totalTokens: 9000, rawPrompt: 'secret fields' }
  const judge = call({ flight, phase: 'settled', usage, durationMs: 25.5 })
  assert.equal(tracker.onJudge({ ...judge, sessionId: 'child' }), false)
  assert.equal(tracker.onJudge({ ...judge, kind: 'task-card' }), false)
  assert.equal(tracker.onJudge(judge), true)
  assert.equal(tracker.onJudge({ ...judge, durationMs: 50 }), false)
  assert.equal(tracker.onJudge({ ...judge, usage: { inputTokens: 100, outputTokens: 1 } }), false)
  assert.equal(tracker.onJudge({ ...judge, phase: 'started' }), false)
  const note = call({ kind: 'task-card', sessionId: 'child' })
  const laterNote = call({ kind: 'task-card', callId: 'other-turn', sessionId: 'child',
    usage: { inputTokens: 0, outputTokens: 0 } })
  tracker.onJudge(note)
  tracker.onJudge(laterNote)
  tracker.onJudge(call({ sessionId: 'side', usage }))
  const report = await tracker.report('root')
  assert.deepEqual(summarize(report), [['auto-judge', 1, 12, 0, 0], ['task-card', 1, 0, 1, 0]])
  assert.equal(report.auxiliaryCalls.byKind[0].cacheHitRate, 2 / 6)
  assert.equal(report.auxiliaryCalls.byKind[0].cacheHitRateReportedCalls, 1)
  assert.equal(report.auxiliaryCalls.byKind[0].reasoningTokens, 4)
  assert.equal(report.totals.totalTokens, 0)
  assert.deepEqual(report.judges, [])
  assert.notEqual(report.dataVersion, pending.dataVersion)
  assert.equal(report.auxiliaryCalls.byKind[0].totalDurationMs, 25.5)
  assert.deepEqual(summarize(await tracker.report('child')), [['task-card', 1, 0, 1, 0]])
  assert.doesNotMatch(JSON.stringify(report), /private|secret fields|9000/)
  await tracker.dispose()
})

test('invalid tokens, unknown timing and explicit zero retain independent coverage', async () => {
  const tracker = createUsageTracker(context())
  for (const durationMs of [undefined, NaN, Infinity, -1, 0]) tracker.onJudge(call({ durationMs }))
  tracker.onJudge(call({ usage: { inputTokens: -1, outputTokens: 0 }, durationMs: 75 }))
  const report = await tracker.report('root')
  const [row] = report.auxiliaryCalls.byKind
  assert.equal(row.calls, 0)
  assert.equal(row.unreported, 6)
  assert.equal(row.timedCalls, 2)
  assert.equal(row.totalDurationMs, 75)
  assert.ok(report.warnings.includes('USAGE_INVALID'))
  assert.equal(report.totals.totalTokens, 0)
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
  assert.equal(byModel, undefined)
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

test('one verified subtree: six suggestions and weighted judge timing, no tokens added to execution', async () => {
  const auto = createAutoDecisionTracker({})
  const ctx = context()
  const execution = (id, tokens) => {
    const session = ctx.sessions.get(id)
    session.seq = 1
    session.readEvents = async (from = 0, to = 1) => from === 0 && to > 0 ? [{
      type: 'assistant/message', seq: 0, time: 100, surfaceOp: 'append',
      data: { turn: 1, step: 1, stream: [], usage: { inputTokens: tokens, outputTokens: 0 },
        message: { id: `msg-${id}`, role: 'assistant', content: [], source: { kind: 'model', provider: 'p', model: 'm' } } },
    }] : []
  }
  execution('root', 14_200)
  execution('child', 4_200)
  for (const origin of ['fork', 'rewind', 'subagent']) ctx.sessions.list().push({ header: { id: origin, origin, parentSession: 'unverified' }, seq: 0 })
  const other = ['side', 'fork', 'rewind', 'subagent', 'missing']
  ctx.subagents.listDescendants = id => id === 'root' ? ['child', 'child', ...other].map(id => ({ kind: 'child', id, parentId: 'root', mode: 'continuable' })) : []
  let now = 123
  const tracker = createUsageTracker(ctx, { now: () => now, reportAuto: auto.readReport, clearAuto: auto.clear })
  const initial = await tracker.report('root')
  assert.deepEqual(initial.auto.decisionSummary, [])
  assert.equal(initial.immediateDeletionSupported, false)
  for (const [sessionId, source, level] of [['root', 'local', 'low'], ['root', 'local', 'high'], ['child', 'local', 'low'],
    ['root', 'model', 'max'], ['root', 'local', 'high'], ['child', 'local', 'low'], ...other.map(id => [id, 'local', 'excluded'])]) {
    auto.noteDecision({ sessionId, decisionStats: { source, level, at: now++ } })
  }
  for (const [sessionId, durationMs] of [['root', 500], ['root', 700], ['child', 900], ...other.map(id => [id, 5000])]) {
    tracker.onJudge(call({ sessionId, durationMs, usage: { inputTokens: 50, outputTokens: 30 } }))
  }
  tracker.onJudge(call({ kind: 'task-card', durationMs: 350, usage: { inputTokens: 60, outputTokens: 20 } }))
  const report = await tracker.report('root')
  assert.equal(report.schemaVersion, 3)
  assert.deepEqual(report.auto.decisionSummary.map(({ source, level, count }) => [source, level, count]),
    [['local', 'high', 2], ['local', 'low', 3], ['model', 'max', 1]])
  const { byKind: [tree, card], rootByKind: [local] } = report.auxiliaryCalls
  assert.deepEqual([local.totalDurationMs, local.timedCalls], [1200, 2])
  assert.deepEqual([tree.totalDurationMs, tree.timedCalls], [2100, 3])
  assert.deepEqual([card.totalDurationMs, card.timedCalls], [350, 1])
  assert.equal(tree.totalTokens + card.totalTokens, 320)
  assert.equal(report.totals.totalTokens, 18400)
  assert.deepEqual([report.rootTotals.totalTokens, report.subagentTotals.totalTokens], [14200, 4200])
  assert.notEqual(report.dataVersion, initial.dataVersion)
  assert.equal((await tracker.report('root', { refresh: true })).dataVersion, report.dataVersion)
  assert.equal(await tracker.clearConfirmed('child', 'session_deleted'), true)
  const after = await tracker.report('root')
  assert.notEqual(after.dataVersion, report.dataVersion)
  assert.deepEqual(after.auxiliaryCalls.byKind, after.auxiliaryCalls.rootByKind)
  assert.equal(after.auto.decisionSummary.reduce((sum, row) => sum + row.count, 0), 4)
  await tracker.dispose()
  await auto.dispose()
})

test('Auto decision report is metadata-only and participates in semantic dataVersion', async () => {
  const seen = []
  let count = 1
  let now = 123
  const tracker = createUsageTracker(context(), { now: () => now, reportAuto(ids) {
    seen.push([...ids])
    if (count < 0) throw new Error('sensitive report error')
    return { storage: 'memory', history: 'live-only', incomplete: false, truncated: false,
      recentRequests: [{ taskId: 'sensitive' }], byEffort: [{ reason: 'sensitive' }],
      decisionSummary: [{ source: 'model', count, level: 'low', lastAt: 123, totalMs: now, detail: 'sensitive' }] }
  } })
  const first = await tracker.report('root')
  assert.deepEqual(first.auto, { storage: 'memory', history: 'live-only', incomplete: false, truncated: false,
    decisionSummary: [{ source: 'model', level: 'low', count: 1, lastAt: 123 }] })
  assert.doesNotMatch(JSON.stringify(first.auto), /totalMs|recentRequests|sensitive/)
  now++
  assert.equal((await tracker.report('root')).dataVersion, first.dataVersion)
  count++
  assert.notEqual((await tracker.report('root')).dataVersion, first.dataVersion)
  count = -1
  const failed = await tracker.report('root')
  assert.equal(failed.auto, null)
  assert.ok(failed.warnings.includes('USAGE_AUTO_DECISIONS_UNAVAILABLE'))
  assert.doesNotMatch(JSON.stringify(failed), /sensitive/)
  assert.deepEqual(seen, Array(4).fill(['root', 'child']))
  await tracker.dispose()
})
test('unknown and corrupt Auto histograms never project as a verified zero', async () => {
  for (const decisionSummary of [undefined, null, [], [{ source: 'local', count: 1, lastAt: 123 }]]) {
    const tracker = createUsageTracker(context(), { reportAuto: () => ({ decisionSummary, storage: 'persistent',
      history: 'retained', incomplete: false, truncated: false }) })
    const { auto } = await tracker.report('root')
    const known = Array.isArray(decisionSummary) && !decisionSummary.length
    assert.equal(auto.incomplete, !known)
    assert.deepEqual(auto.decisionSummary, known ? [] : undefined)
    await tracker.dispose()
  }
})


const hostRoot = process.env.DSH_HOST_ROOT?.trim()
test('installed JSON domain persists one typed aggregate and reads v1 decisions in a fresh temporary backend',
  { skip: !hostRoot && 'set DSH_HOST_ROOT to enable the installed-host probe' }, async () => {
    const requireHost = createRequire(join(resolve(hostRoot), 'node_modules/@deepseek-ai/dsh/package.json'))
    for (const name of ['dsh', 'dsh-storage-domain', 'dsh-storage-json']) {
      assert.match(requireHost(`@deepseek-ai/${name}/package.json`).version, /^0\.(3|4)\./)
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
      const auto = createAutoDecisionTracker({}, { storageDomain: facility })
      const tracker = createUsageTracker(context(facility), { reportAuto: auto.readReport })
      try { return await use(tracker, auto) } finally {
        await auto.dispose()
        await tracker.dispose()
        await facility.closeAll()
        await backend.close()
      }
    }
    const backend = new JsonStorageBackend(root)
    const legacy = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {} }, { backend: 'json' })
    const { compatibleVersions, ...spec } = AUTO_DECISION_DOMAIN_SPEC
    const raw = { parse: value => value, safeParse: value => ({ success: true, data: value }) }
    const v1 = await legacy.open({ ...spec, version: 1, tables: { owners: { valueSchema: raw } },
      global: { schema: raw, initial: { schema: 1, dirty: true, overflow: true } } })
    await v1.table('owners').put(storageKeyOf('root'), { schema: 1, buckets: [{ source: 'model', level: 'high', count: 2, lastAt: 200, totalMs: 6 }] })
    await v1.global.set({ schema: 1, dirty: false, overflow: false })
    await v1.close()
    const legacyFile = join(root, spec.name, 'owners', storageKeyOf('root') + '.json')
    assert.match(await readFile(legacyFile, 'utf8'), /totalMs/)
    await legacy.closeAll()
    await backend.close()
    const settled = call({ usage: { inputTokens: 8, cacheReadTokens: 2, outputTokens: 3 } })
    const note = call({ kind: 'task-card' })
    const before = await withTracker(async (tracker, auto) => {
      assert.equal((await auto.readReport('root')).decisionSummary[0].count, 2)
      auto.noteDecision({ sessionId: 'root', decisionStats: { source: 'model', level: 'high', at: 500 } })
      assert.ok(await tracker.onJudge(settled))
      assert.ok(await tracker.onJudge(note))
      return await tracker.report('root')
    })
    assert.equal(before.auto.legacyCounts, true)
    assert.doesNotMatch(await readFile(legacyFile, 'utf8'), /totalMs/)
    assert.equal(before.auto.storage, 'persistent')
    assert.equal(before.auxiliaryCalls.storage, 'persistent')
    const files = await readdir(join(root, AUXILIARY_USAGE_DOMAIN, 'owners'))
    assert.equal(files.length, 1)
    for (const file of files) {
      assert.match(file, /^a_[0-9a-f]{64}\.json$/)
      assert.doesNotMatch(await readFile(join(root, AUXILIARY_USAGE_DOMAIN, 'owners', file), 'utf8'), /private|callId|sessionId|model|provider/)
    }
    const after = await withTracker(tracker => tracker.report('root'))
    assert.deepEqual(after.auto.decisionSummary, [{ source: 'model', level: 'high', lastAt: 500, count: 3 }])
    assert.deepEqual(summarize(after), [['auto-judge', 1, 13, 0, 0], ['task-card', 0, 0, 1, 0]])
    assert.equal(after.dataVersion, before.dataVersion)
  })
