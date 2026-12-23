// Tests for lib/usage.js.
//
// Evidence boundary: these tests build synthetic session logs shaped like the
// DSH 0.3.0-rc.4 public contracts (`Session`, `SessionStore`, `SessionQuery`,
// `request/header`, `assistant/message`, `assistant/attempt`,
// `compaction/summary`, `subagent/catalog`). They use a fake host context and
// never start a real harness, read real sessions, or reach the network.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createUsageTracker } from '../lib/usage.js'

const T0 = 1_700_000_000_000

function header(id, extra = {}) {
  return { version: 4, id, createdAt: T0, isSeeded: false, ...extra }
}

function event(seq, type, data, extra = {}) {
  return { type, seq, time: T0 + seq, data, ...extra }
}

function requestHeader(seq, config) {
  return event(seq, 'request/header', { header: { config }, reason: 'change' })
}

function assistantMessage(seq, usage, text = 'raw-secret-assistant-text') {
  return event(seq, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: `assistant-${seq}`,
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
    // The embedded stream is replay data. A misleading usage chunk here must
    // never be counted in addition to the message's own reported usage.
    stream: [{ type: 'chunk', time: T0 + seq, chunk: { type: 'usage', usage: { inputTokens: 9999, outputTokens: 9999 } } }],
    ...(usage === undefined ? {} : { usage }),
  }, { surfaceOp: 'append' })
}

function usageChunk(seq, usage) {
  return { type: 'chunk', time: T0 + seq, chunk: { type: 'usage', usage } }
}

function assistantAttempt(seq, usages, extraChunks = []) {
  return event(seq, 'assistant/attempt', {
    turn: 1,
    step: 1,
    stream: [
      { type: 'text-chunks', time0: T0 + seq, index: 0, dt: [1], texts: ['raw-secret-attempt-text'] },
      ...usages.map((usage, index) => usageChunk(seq + index, usage)),
      ...extraChunks,
      { type: 'chunk', time: T0 + seq + 99, chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'TEST_FAILURE' } } } },
    ],
  })
}

function compactionSummary(seq, { provider = 'acme', model = 'alpha-model', usage } = {}, extra = {}) {
  return event(seq, 'compaction/summary', {
    compactionId: `compaction-${seq}`,
    shadowedRange: { start: 0, end: 0 },
    shadowedSeqs: [],
    shadowedTokenCount: 999_999_999,
    provider,
    model,
    ...(usage === undefined ? {} : { usage }),
    summary: [{ type: 'text', text: 'raw-secret-summary' }],
    ...extra,
  })
}

function catalog(seq, childId, name) {
  return event(seq, 'subagent/catalog', {
    version: 3,
    childId,
    childCreatedAt: T0 + seq,
    mode: 'continuable',
    label: 'raw-secret-task-label',
    name,
  })
}

function liveSession(sessionHeader, events, inheritedEventCount = 0) {
  const reads = []
  return {
    id: sessionHeader.id,
    header: sessionHeader,
    inheritedEventCount,
    reads,
    rawEvents: events,
    get seq() { return events.length },
    async readEvents(fromSeq = 0, toSeqExclusive = events.length) {
      reads.push(fromSeq)
      return events.filter(item => item.seq >= fromSeq && item.seq < toSeqExclusive)
    },
  }
}

function coldRecord(sessionHeader, events, inheritedEventCount = 0) {
  return { header: sessionHeader, events, inheritedEventCount }
}

function makeHost({ live = [], cold = [] } = {}) {
  const liveSessions = new Map(live.map(session => [session.header.id, session]))
  const coldRecords = new Map(cold.map(record => [record.header.id, record]))
  const calls = { get: 0, list: 0, listSessions: 0, readSession: 0, readEvents: 0 }
  for (const session of live) {
    const original = session.readEvents
    session.readEvents = async (fromSeq = 0) => {
      calls.readEvents += 1
      return original(fromSeq)
    }
  }
  const ctx = {
    sessions: {
      get(id) {
        calls.get += 1
        return liveSessions.get(id)
      },
      list() {
        calls.list += 1
        return [...liveSessions.values()]
      },
    },
    sessionQuery: {
      async listSessions() {
        calls.listSessions += 1
        return [
          ...[...liveSessions.values()].map(session => ({ header: session.header, live: true, persisted: true })),
          ...[...coldRecords.values()].map(record => ({ header: record.header, live: false, persisted: true })),
        ]
      },
      async readSession(id) {
        calls.readSession += 1
        const record = coldRecords.get(id)
        if (record === undefined) {
          const error = new Error('session not found')
          error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
          throw error
        }
        return {
          session: record.header,
          inheritedEventCount: record.inheritedEventCount,
          events: record.events,
        }
      },
    },
  }
  // The rc.4 trusted header source: metadata only, never a log body.
  ctx.sessionPersistence = {
    async stat(id) {
      const live = liveSessions.get(id)
      if (live !== undefined) return { header: live.header, revision: 'test' }
      const record = coldRecords.get(id)
      if (record !== undefined) return { header: record.header, revision: 'test' }
      return undefined
    },
  }
  return { ctx, calls, liveSessions, coldRecords }
}

/**
 * Attach the DSH 0.3.0-rc.4 `ctx.subagents.listDescendants` contract to a
 * fake host. Like the host walker it reads only parent-owned
 * `subagent/catalog` facts from each parent's own log suffix (live or cold)
 * and never lists the session corpus. `failure` and `entries` let a test
 * simulate an unavailable, diagnostic or malformed listing.
 */
function attachDescendantLister(host, { failure = false, entries = undefined } = {}) {
  const calls = { listDescendants: 0 }
  const ownEvents = id => {
    const live = host.liveSessions.get(id)
    if (live !== undefined) {
      const cut = live.inheritedEventCount ?? 0
      return (live.rawEvents ?? []).filter(item => item.seq >= cut)
    }
    const record = host.coldRecords.get(id)
    if (record !== undefined) {
      const cut = record.inheritedEventCount ?? 0
      return record.events.filter(item => item.seq >= cut)
    }
    return undefined
  }
  async function listDescendants(rootId) {
    calls.listDescendants += 1
    if (failure) throw new Error('descendants unavailable')
    if (entries !== undefined) return entries
    const result = []
    const visited = new Set([rootId])
    const walk = async (parentId, depth) => {
      const events = ownEvents(parentId)
      if (events === undefined) {
        result.push({ kind: 'diagnostic', id: parentId, parentId, depth, reason: 'unavailable' })
        return
      }
      for (const item of events) {
        if (item.type !== 'subagent/catalog' || item.data === null || typeof item.data !== 'object') continue
        const childId = item.data.childId
        if (typeof childId !== 'string' || visited.has(childId)) continue
        visited.add(childId)
        if (item.data.mode === 'unknown') {
          result.push({ kind: 'diagnostic', id: childId, parentId, depth: depth + 1, reason: 'unsupported' })
          continue
        }
        result.push({
          kind: 'child',
          id: childId,
          parentId,
          depth: depth + 1,
          mode: item.data.mode,
          ...(item.data.label === undefined ? {} : { label: item.data.label }),
          ...(item.data.name === undefined ? {} : { name: item.data.name }),
          hasChildren: false,
          activity: 'inactive',
        })
        if (item.data.mode === 'continuable' || item.data.mode === 'one-shot') {
          await walk(childId, depth + 1)
        }
      }
    }
    await walk(rootId, 0)
    return result
  }
  host.ctx.subagents = { listDescendants }
  return calls
}

function sumRows(rows) {
  const total = { inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0, totalTokens: 0, calls: 0 }
  for (const row of rows) {
    total.inputTokens += row.inputTokens
    total.cacheRead += row.cacheRead
    total.cacheWrite += row.cacheWrite
    total.outputTokens += row.outputTokens
    total.totalTokens += row.totalTokens
    total.calls += row.calls
  }
  return total
}

const BUCKET_KEYS = [
  'inputTokens', 'cacheRead', 'cacheWrite', 'outputTokens',
  'reasoningTokens', 'reasoningReportedCalls',
  'cacheReadReportedCalls', 'cacheWriteReportedCalls',
  'totalTokens', 'cacheHitRate', 'calls',
]

/** The standalone fixture for the documented 470 + 402 = 872 accounting. */
function mainFixture() {
  const rootHeader = header('root-1')
  const rootEvents = [
    requestHeader(0, { provider: 'acme', model: 'alpha-model', reasoningEffort: 'high' }),
    event(1, 'tool/call', {
      turn: 1,
      step: 1,
      callId: 'call-1',
      name: 'secret_tool',
      arguments: '{"apiKey":"sk-secret-raw-argument"}',
    }),
    assistantMessage(2, {
      inputTokens: 60,
      outputTokens: 40,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      reasoningTokens: 15,
      totalTokens: 9999,
    }),
    requestHeader(3, { provider: 'acme', model: 'beta-model', reasoningEffort: 'low' }),
    assistantMessage(4, { inputTokens: 40, outputTokens: 30, cacheReadTokens: 10 }),
    assistantAttempt(5, [{ inputTokens: 50, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 5 }]),
    compactionSummary(6, {
      provider: 'acme',
      model: 'alpha-model',
      usage: { inputTokens: 110, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 20, reasoningTokens: 25 },
    }),
    event(7, 'tool/result', {
      turn: 1,
      step: 1,
      message: { role: 'tool', content: [{ type: 'text', text: 'raw-secret-tool-result' }] },
    }, { surfaceOp: 'append' }),
    // Durable parent catalog fact; the registry-supplied role still wins.
    catalog(8, 'child-a', 'explorer'),
  ]

  const childEvents = [
    // Inherited fork prefix: its request header and usage must be ignored.
    requestHeader(0, { provider: 'acme', model: 'inherited-model', reasoningEffort: 'none' }),
    assistantMessage(1, { inputTokens: 900, outputTokens: 99 }),
    // Child-owned suffix starts at seq 2.
    requestHeader(2, { provider: 'acme', model: 'branch-model', reasoningEffort: 'medium' }),
    assistantMessage(3, {
      inputTokens: 100,
      outputTokens: 80,
      cacheReadTokens: 60,
      cacheWriteTokens: 20,
      reasoningTokens: 25,
    }),
    assistantAttempt(4, [{ inputTokens: 40, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 2 }]),
    compactionSummary(5, {
      provider: 'acme',
      model: 'alpha-model',
      usage: { inputTokens: 50, outputTokens: 20 },
    }),
  ]

  const root = liveSession(rootHeader, rootEvents)
  const cold = [
    coldRecord(header('child-a', { origin: 'subagent', parentSession: 'root-1', isSeeded: true, delegationDepth: 1 }), childEvents, 2),
    coldRecord(header('side-1', { origin: 'side', parentSession: 'root-1', isSeeded: true }), [
      requestHeader(0, { provider: 'acme', model: 'side-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 800, outputTokens: 88 }),
    ]),
    coldRecord(header('rewind-1', { origin: 'rewind', parentSession: 'root-1', isSeeded: true }), [
      requestHeader(0, { provider: 'acme', model: 'rewind-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 700, outputTokens: 77 }),
    ]),
    coldRecord(header('fork-1', { parentSession: 'root-1', isSeeded: true }), [
      requestHeader(0, { provider: 'acme', model: 'fork-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 600, outputTokens: 66 }),
    ]),
    // A real subagent of the excluded side conversation is not on the
    // root's origin=subagent chain and must not enter the tree.
    coldRecord(header('side-child', { origin: 'subagent', parentSession: 'side-1', isSeeded: false }), [
      requestHeader(0, { provider: 'acme', model: 'side-child-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 300, outputTokens: 33 }),
    ]),
    coldRecord(header('unrelated-1', { origin: 'subagent', parentSession: 'other-root', isSeeded: false }), [
      requestHeader(0, { provider: 'acme', model: 'unrelated-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 200, outputTokens: 22 }),
    ]),
  ]
  return { root, cold }
}

/** Role and judge registrations shared by the documented 872 fixture. */
function registerMainCallbacks(tracker) {
  tracker.onRole({ childId: 'child-a', role: 'explorer', parentId: 'root-1' })
  tracker.onJudge({
    sessionId: 'root-1',
    provider: 'judge-co',
    model: 'judge-small',
    usage: { inputTokens: 30, outputTokens: 10, cacheReadTokens: 5, reasoningTokens: 4 },
    taskId: 'raw-secret-task-id',
  })
  tracker.onJudge({ sessionId: 'root-1', provider: 'judge-co', model: 'judge-small', taskId: 'raw-secret-task-id-2' })
  tracker.onJudge({
    sessionId: 'child-a',
    provider: 'judge-co',
    model: 'judge-large',
    usage: { inputTokens: 20, outputTokens: 5 },
  })
  // Judge usage tied to an excluded (side) session must not leak into the report.
  tracker.onJudge({
    sessionId: 'side-1',
    provider: 'judge-co',
    model: 'side-only',
    usage: { inputTokens: 100, outputTokens: 100 },
  })
}

test('root 470 + subagent 402 = 872, with failed retry, compaction, unreported judge and excluded origins', async () => {
  const { root, cold } = mainFixture()
  const host = makeHost({ live: [root], cold })
  const tracker = createUsageTracker(host.ctx)

  // No work happens at construction or registration time.
  assert.deepEqual(host.calls, { get: 0, list: 0, listSessions: 0, readSession: 0, readEvents: 0 })
  tracker.onRole({ childId: 'child-a', role: 'explorer', parentId: 'root-1' })
  tracker.onJudge({
    sessionId: 'root-1',
    provider: 'judge-co',
    model: 'judge-small',
    usage: { inputTokens: 30, outputTokens: 10, cacheReadTokens: 5, reasoningTokens: 4 },
    taskId: 'raw-secret-task-id',
  })
  tracker.onJudge({ sessionId: 'root-1', provider: 'judge-co', model: 'judge-small', taskId: 'raw-secret-task-id-2' })
  tracker.onJudge({
    sessionId: 'child-a',
    provider: 'judge-co',
    model: 'judge-large',
    usage: { inputTokens: 20, outputTokens: 5 },
  })
  // Judge usage tied to an excluded (side) session must not leak into the report.
  tracker.onJudge({
    sessionId: 'side-1',
    provider: 'judge-co',
    model: 'side-only',
    usage: { inputTokens: 100, outputTokens: 100 },
  })
  assert.deepEqual(host.calls, { get: 0, list: 0, listSessions: 0, readSession: 0, readEvents: 0 })

  const report = await tracker.report('root-1')
  assert.deepEqual(Object.keys(report), [
    'totals', 'rootTotals', 'subagentTotals', 'byModel', 'byEffort', 'byAgent',
    'council', 'judges', 'unavailable', 'range', 'warnings',
  ])

  const rootExpected = {
    inputTokens: 260,
    cacheRead: 35,
    cacheWrite: 35,
    outputTokens: 140,
    reasoningTokens: 40,
    reasoningReportedCalls: 2,
    cacheReadReportedCalls: 4,
    cacheWriteReportedCalls: 3,
    totalTokens: 470,
    cacheHitRate: 35 / 330,
    calls: 4,
  }
  const childExpected = {
    inputTokens: 190,
    cacheRead: 70,
    cacheWrite: 22,
    outputTokens: 120,
    reasoningTokens: 25,
    reasoningReportedCalls: 1,
    cacheReadReportedCalls: 2,
    cacheWriteReportedCalls: 2,
    totalTokens: 402,
    cacheHitRate: 70 / 282,
    calls: 3,
  }
  assert.deepEqual(report.rootTotals, rootExpected)
  assert.deepEqual(report.subagentTotals, childExpected)
  assert.deepEqual(report.totals, {
    inputTokens: 450,
    cacheRead: 105,
    cacheWrite: 57,
    outputTokens: 260,
    reasoningTokens: 65,
    reasoningReportedCalls: 3,
    cacheReadReportedCalls: 6,
    cacheWriteReportedCalls: 5,
    totalTokens: 872,
    cacheHitRate: 105 / 612,
    calls: 7,
  })
  assert.equal(report.rootTotals.totalTokens + report.subagentTotals.totalTokens, 872)
  assert.equal(report.totals.totalTokens, 872)

  // Attribution uses the real request header config; inherited prefix,
  // side, rewind, ordinary fork and unrelated subagents are excluded.
  assert.deepEqual(report.byModel.map(row => row.label), [
    'acme/alpha-model', 'acme/beta-model', 'acme/branch-model',
  ])
  assert.deepEqual(report.byModel[0], {
    label: 'acme/alpha-model',
    inputTokens: 220,
    cacheRead: 20,
    cacheWrite: 30,
    outputTokens: 110,
    reasoningTokens: 40,
    reasoningReportedCalls: 2,
    cacheReadReportedCalls: 2,
    cacheWriteReportedCalls: 2,
    totalTokens: 380,
    cacheHitRate: 20 / 270,
    calls: 3,
  })
  assert.deepEqual(report.byModel[1], {
    label: 'acme/beta-model',
    inputTokens: 90,
    cacheRead: 15,
    cacheWrite: 5,
    outputTokens: 50,
    reasoningTokens: 0,
    reasoningReportedCalls: 0,
    cacheReadReportedCalls: 2,
    cacheWriteReportedCalls: 1,
    totalTokens: 160,
    cacheHitRate: 15 / 110,
    calls: 2,
  })
  assert.deepEqual(report.byModel[2], {
    label: 'acme/branch-model',
    inputTokens: 140,
    cacheRead: 70,
    cacheWrite: 22,
    outputTokens: 100,
    reasoningTokens: 25,
    reasoningReportedCalls: 1,
    cacheReadReportedCalls: 2,
    cacheWriteReportedCalls: 2,
    totalTokens: 332,
    cacheHitRate: 70 / 232,
    calls: 2,
  })

  assert.deepEqual(report.byEffort.map(row => row.label), ['default', 'high', 'low', 'medium'])
  assert.deepEqual(report.byEffort.map(row => row.totalTokens), [250, 130, 160, 332])
  assert.equal(report.byEffort[0].calls, 2)
  assert.equal(report.byEffort[0].cacheHitRate, 0)

  assert.deepEqual(report.byAgent.map(row => row.label), ['explorer', 'main'])
  assert.deepEqual(report.byAgent[0], { label: 'explorer', ...childExpected })
  assert.deepEqual(report.byAgent[1], { label: 'main', ...rootExpected })

  // Judges are independent rows: their tokens never enter totals or groups.
  assert.deepEqual(report.judges.map(row => row.label), ['judge-co/judge-large', 'judge-co/judge-small'])
  assert.deepEqual(report.judges[0], {
    label: 'judge-co/judge-large',
    inputTokens: 20,
    cacheRead: 0,
    cacheWrite: 0,
    outputTokens: 5,
    reasoningTokens: 0,
    reasoningReportedCalls: 0,
    cacheReadReportedCalls: 0,
    cacheWriteReportedCalls: 0,
    totalTokens: 25,
    cacheHitRate: 0,
    calls: 1,
    unreported: 0,
  })
  assert.deepEqual(report.judges[1], {
    label: 'judge-co/judge-small',
    inputTokens: 30,
    cacheRead: 5,
    cacheWrite: 0,
    outputTokens: 10,
    reasoningTokens: 4,
    reasoningReportedCalls: 1,
    cacheReadReportedCalls: 1,
    cacheWriteReportedCalls: 0,
    totalTokens: 45,
    cacheHitRate: 5 / 35,
    calls: 1,
    unreported: 1,
  })
  assert.equal(report.judges.some(row => row.label === 'judge-co/side-only'), false)
  assert.equal(report.warnings.length, 0)

  // Every group is a regroup of the same raw data, never an extra sum.
  for (const rows of [report.byModel, report.byEffort, report.byAgent]) {
    const sums = sumRows(rows)
    assert.equal(sums.totalTokens, 872)
    assert.equal(sums.calls, 7)
    assert.equal(sums.inputTokens, 450)
    assert.equal(sums.cacheRead, 105)
    assert.equal(sums.cacheWrite, 57)
    assert.equal(sums.outputTokens, 260)
  }
  for (const row of [...report.byModel, ...report.byEffort, ...report.byAgent]) {
    assert.deepEqual(Object.keys(row), ['label', ...BUCKET_KEYS])
  }
  for (const row of report.judges) {
    assert.deepEqual(Object.keys(row), ['label', ...BUCKET_KEYS, 'unreported'])
  }

  // Only the tree's own events were opened: root live + child-a cold.
  assert.equal(host.calls.readSession, 1)
  assert.equal(root.reads.length, 1)
  assert.equal(root.reads[0], 0)

  // The result never carries raw message, tool, task, key, or shadow-price data.
  const serialized = JSON.stringify(report)
  for (const secret of [
    'raw-secret', 'secret_tool', 'sk-secret', 'inherited-model', 'side-model', 'rewind-model',
    'fork-model', 'side-child-model', 'unrelated-model', '9999', '999999', '123456',
  ]) {
    assert.equal(serialized.includes(secret), false, `report leaked ${secret}`)
  }

  // Manual refresh re-reads current logs; it returns the same current state.
  const again = await tracker.report('root-1', { refresh: true })
  assert.deepEqual(again, report)
  assert.equal(host.calls.readSession, 2)
  // A live session has no new tail; refresh only bypasses the cold child cache.
  assert.equal(root.reads.length, 1)
  tracker.dispose()
})

test('rc.4 descendant listing avoids whole-corpus enumeration and stays fresh as unrelated sessions grow', async () => {
  const build = unrelatedCount => {
    const root = liveSession(header('flat-root'), [
      requestHeader(0, { provider: 'acme', model: 'flat-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 5, outputTokens: 5 }),
      catalog(2, 'flat-child', 'explorer'),
    ])
    const child = coldRecord(header('flat-child', { origin: 'subagent', parentSession: 'flat-root' }), [
      requestHeader(0, { provider: 'acme', model: 'flat-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 7, outputTokens: 3 }),
    ])
    const unrelated = Array.from({ length: unrelatedCount }, (_, index) => coldRecord(
      header(`outside-${index}`, { origin: 'subagent', parentSession: `outside-root-${index}` }),
      [
        requestHeader(0, { provider: 'acme', model: 'outside-model', reasoningEffort: 'high' }),
        assistantMessage(1, { inputTokens: 1000, outputTokens: 1000 }),
      ],
    ))
    const host = makeHost({ live: [root], cold: [child, ...unrelated] })
    const descendants = attachDescendantLister(host)
    return { host, descendants, root }
  }

  const small = build(0)
  const large = build(5000)

  // No traversal work happens before the report is requested.
  const smallTracker = createUsageTracker(small.host.ctx)
  assert.equal(small.descendants.listDescendants, 0)
  const smallReport = await smallTracker.report('flat-root')
  const largeTracker = createUsageTracker(large.host.ctx)
  assert.equal(large.descendants.listDescendants, 0)
  const largeReport = await largeTracker.report('flat-root')

  assert.deepEqual(largeReport, smallReport)
  assert.equal(smallReport.totals.totalTokens, 20)
  assert.deepEqual(smallReport.byAgent.map(row => [row.label, row.totalTokens]), [
    ['explorer', 10],
    ['main', 10],
  ])
  assert.deepEqual(smallReport.warnings, [])
  for (const { host, descendants } of [small, large]) {
    // Neither the cold nor the live corpus listing is needed, and unrelated
    // sessions are never opened, no matter how many of them exist.
    assert.equal(host.calls.listSessions, 0)
    assert.equal(host.calls.list, 0)
    assert.equal(host.calls.readSession, 1)
    assert.equal(host.calls.readEvents, 1)
    // One live lookup for the root, one header peek and one load for the child.
    assert.equal(host.calls.get, 3)
    assert.equal(descendants.listDescendants, 1)
  }

  // The next report observes a newly added descendant; the tree is not cached.
  large.root.rawEvents.push(catalog(3, 'late-child', 'reviewer'))
  large.host.coldRecords.set('late-child', coldRecord(
    header('late-child', { origin: 'subagent', parentSession: 'flat-root' }),
    [
      requestHeader(0, { provider: 'acme', model: 'flat-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 2, outputTokens: 1 }),
    ],
  ))
  const refreshed = await largeTracker.report('flat-root', { refresh: true })
  assert.equal(refreshed.totals.totalTokens, 23)
  assert.deepEqual(refreshed.byAgent.map(row => [row.label, row.totalTokens]), [
    ['explorer', 10],
    ['main', 10],
    ['reviewer', 3],
  ])
  // Both cold children are read afresh for the new report; nothing is cached.
  assert.equal(large.host.calls.readSession, 3)
  assert.equal(large.descendants.listDescendants, 2)
  assert.deepEqual(refreshed.warnings, [])
})

test('descendant listing preserves 470 + 402 = 872, exclusions, retries, cold reads and judge separation', async () => {
  const expectedFixture = mainFixture()
  const expectedHost = makeHost({ live: [expectedFixture.root], cold: expectedFixture.cold })
  const expectedTracker = createUsageTracker(expectedHost.ctx)
  registerMainCallbacks(expectedTracker)
  const expected = await expectedTracker.report('root-1')

  const actualFixture = mainFixture()
  const actualHost = makeHost({ live: [actualFixture.root], cold: actualFixture.cold })
  const descendants = attachDescendantLister(actualHost)
  const actualTracker = createUsageTracker(actualHost.ctx)
  registerMainCallbacks(actualTracker)
  const actual = await actualTracker.report('root-1')

  assert.deepEqual(actual, expected)
  assert.equal(actual.rootTotals.totalTokens, 470)
  assert.equal(actual.subagentTotals.totalTokens, 402)
  assert.equal(actual.totals.totalTokens, 872)
  assert.deepEqual(actual.byAgent.map(row => [row.label, row.totalTokens]), [
    ['explorer', 402],
    ['main', 470],
  ])
  assert.deepEqual(actual.byEffort.map(row => row.label), ['default', 'high', 'low', 'medium'])
  assert.equal(actual.judges.some(row => row.label === 'judge-co/side-only'), false)
  assert.deepEqual(actual.warnings, [])

  // Only the root live log and the catalog-reachable cold child were opened;
  // side, rewind, fork, unrelated and side-child sessions were not.
  assert.equal(actualHost.calls.listSessions, 0)
  assert.equal(actualHost.calls.list, 0)
  assert.equal(actualHost.calls.readSession, 1)
  assert.equal(actualHost.calls.readEvents, 1)
  assert.equal(actualHost.calls.get, 3)
  assert.equal(actualFixture.root.reads.length, 1)
  assert.equal(descendants.listDescendants, 1)
})

test('unusable listings fall back, while valid diagnostics and spoofed links keep the catalog path', async () => {
  const build = () => {
    const root = liveSession(header('fallback-root'), [
      requestHeader(0, { provider: 'acme', model: 'fallback-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 4, outputTokens: 2 }),
      catalog(2, 'fallback-child', 'fixer'),
    ])
    const child = liveSession(header('fallback-child', { origin: 'subagent', parentSession: 'fallback-root' }), [
      requestHeader(0, { provider: 'acme', model: 'fallback-model', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 3, outputTokens: 1 }),
    ])
    const host = makeHost({ live: [root, child] })
    return { host, root, child }
  }

  const cases = [
    { name: 'a throwing walker', options: { failure: true } },
    {
      name: 'a malformed child row',
      options: { entries: [{ kind: 'child', id: 'fallback-child', mode: 'continuable' }] },
    },
  ]
  for (const { name, options } of cases) {
    const { host } = build()
    const descendants = attachDescendantLister(host, options)
    const report = await createUsageTracker(host.ctx).report('fallback-root')
    assert.equal(descendants.listDescendants, 1, name)
    assert.equal(report.totals.totalTokens, 10, name)
    assert.deepEqual(report.byAgent.map(row => [row.label, row.totalTokens]), [
      ['fixer', 4],
      ['main', 6],
    ], name)
    assert.deepEqual(report.warnings, [], name)
    // Header discovery read only the two-tree headers; live logs were read once each.
    assert.equal(host.calls.listSessions, 1, name)
    assert.equal(host.calls.readEvents, 2, name)
  }

  // A valid diagnostic row does not force a corpus listing: the real child is
  // still verified from its durable header and joined normally.
  const diagnostic = build()
  const diagnosticDescendants = attachDescendantLister(diagnostic.host, {
    entries: [{ kind: 'diagnostic', id: 'fallback-child', parentId: 'fallback-root', depth: 1, reason: 'unavailable' }],
  })
  const diagnosticReport = await createUsageTracker(diagnostic.host.ctx).report('fallback-root')
  assert.equal(diagnosticDescendants.listDescendants, 1)
  assert.equal(diagnosticReport.totals.totalTokens, 10)
  assert.deepEqual(diagnosticReport.unavailable, [])
  assert.equal(diagnostic.host.calls.listSessions, 0)

  // A catalog row never overrides a durable header that says the session is a
  // side conversation rather than a real subagent child.
  const spoofed = build()
  spoofed.child.header = header('fallback-child', { origin: 'side', parentSession: 'fallback-root' })
  const spoofedDescendants = attachDescendantLister(spoofed.host)
  const spoofedReport = await createUsageTracker(spoofed.host.ctx).report('fallback-root')
  assert.equal(spoofedDescendants.listDescendants, 1)
  assert.equal(spoofedReport.totals.totalTokens, 6)
  assert.deepEqual(spoofedReport.byAgent.map(row => [row.label, row.totalTokens]), [['main', 6]])
  assert.deepEqual(spoofedReport.warnings, [])
  assert.equal(spoofedReport.range.excludedNonSubagentCount, 1)
  assert.equal(spoofed.host.calls.listSessions, 0)
  assert.deepEqual(spoofed.child.reads, [])

  // External executions hold no local Session: the walker reports them as
  // leaves and the report skips them without reading or warning.
  const external = build()
  const externalDescendants = attachDescendantLister(external.host, {
    entries: [
      { kind: 'child', id: 'external-1', parentId: 'fallback-root', depth: 1, mode: 'external', name: 'remote' },
      { kind: 'child', id: 'fallback-child', parentId: 'fallback-root', depth: 1, mode: 'continuable', name: 'fixer' },
    ],
  })
  const externalReport = await createUsageTracker(external.host.ctx).report('fallback-root')
  assert.equal(externalDescendants.listDescendants, 1)
  assert.equal(externalReport.totals.totalTokens, 10)
  assert.equal(external.host.calls.listSessions, 0)
  assert.equal(external.host.calls.list, 0)
  assert.equal(external.host.calls.readEvents, 2)
  assert.equal(external.host.calls.get, 3)
  assert.deepEqual(externalReport.warnings, [])
})

test('log-derived roles, nested descendants, detached callbacks and per-session scope', async () => {
  const rootHeader = header('S-root')
  const root = coldRecord(rootHeader, [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 15, outputTokens: 5 }),
    catalog(2, 'child-alpha', 'councillor-alpha'),
    catalog(3, 'child-beta', 'councillor-beta'),
  ])
  const alpha = liveSession(
    header('child-alpha', { origin: 'subagent', parentSession: 'S-root' }),
    [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'medium' }),
      assistantMessage(1, { inputTokens: 40, outputTokens: 20 }),
      catalog(2, 'grand-1', 'explorer'),
      catalog(3, 'grand-2', 'explorer'),
    ],
  )
  const cold = [
    root,
    coldRecord(header('child-beta', { origin: 'subagent', parentSession: 'S-root' }), [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'medium' }),
      assistantMessage(1, { inputTokens: 25, outputTokens: 25 }),
    ]),
    coldRecord(header('grand-1', { origin: 'subagent', parentSession: 'child-alpha' }), [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
      assistantMessage(1, { inputTokens: 20, outputTokens: 10 }),
    ]),
    coldRecord(header('side-1', { origin: 'side', parentSession: 'S-root', isSeeded: true }), [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 500, outputTokens: 100 }),
    ]),
  ]
  const host = makeHost({
    live: [
      alpha,
      liveSession(
        header('grand-2', { origin: 'subagent', parentSession: 'child-alpha' }),
        [
          requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
          assistantMessage(1, { inputTokens: 30, outputTokens: 10 }),
        ],
      ),
    ],
    cold,
  })
  const tracker = createUsageTracker(host.ctx)
  // Detached callbacks (no `this`) must work.
  const { onRole, onJudge, report, dispose } = tracker

  // Registered role overrides the catalog name when the parent actually matches.
  onRole({ childId: 'child-beta', role: 'reviewer', parentId: 'S-root' })
  // A role registered for the wrong parent is ignored; the catalog name stays.
  onRole({ childId: 'grand-1', role: 'fixer', parentId: 'wrong-parent' })

  onJudge({
    sessionId: 'S-root',
    provider: 'judge',
    model: 'small',
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 5 },
  })
  onJudge({ sessionId: 'grand-1', provider: 'judge', model: 'tiny' })

  const full = await report('S-root', { refresh: false })
  assert.equal(full.rootTotals.totalTokens, 20)
  assert.equal(full.subagentTotals.totalTokens, 180)
  assert.equal(full.totals.totalTokens, 200)

  // Council seat labels are the actual role labels; they already include
  // their own usage and there is no separate council aggregate.
  assert.deepEqual(full.byAgent.map(row => [row.label, row.totalTokens]), [
    ['councillor-alpha', 60],
    ['explorer', 70],
    ['main', 20],
    ['reviewer', 50],
  ])
  assert.deepEqual(full.byEffort.map(row => [row.label, row.totalTokens]), [
    ['high', 20],
    ['low', 70],
    ['medium', 110],
  ])
  assert.deepEqual(full.byModel.map(row => [row.label, row.totalTokens]), [['p/m', 200]])
  assert.equal(sumRows(full.byAgent).totalTokens, 200)
  assert.equal(full.byAgent.some(row => /council(?!lor)/.test(row.label) || row.label === 'synth'), false)

  assert.deepEqual(full.judges.map(row => [row.label, row.totalTokens, row.unreported]), [
    ['judge/small', 20, 0],
    ['judge/tiny', 0, 1],
  ])
  assert.equal(full.totals.totalTokens + full.judges.reduce((sum, row) => sum + row.totalTokens, 0), 220)

  // Only tree sessions (root cold, child-beta cold, grand-1 cold) were read.
  assert.equal(host.calls.readSession, 3)
  assert.equal(full.warnings.length, 0)

  // Reporting a descendant treats it as the root of its own subtree and only
  // includes judge usage tied to that subtree.
  const subtree = await report('child-alpha')
  assert.equal(subtree.rootTotals.totalTokens, 60)
  assert.equal(subtree.subagentTotals.totalTokens, 70)
  assert.equal(subtree.totals.totalTokens, 130)
  assert.deepEqual(subtree.byAgent.map(row => [row.label, row.totalTokens]), [
    ['explorer', 70],
    ['main', 60],
  ])
  assert.deepEqual(subtree.judges.map(row => row.label), ['judge/tiny'])
  assert.equal(subtree.judges[0].unreported, 1)
  assert.equal(subtree.judges[0].calls, 0)
  assert.equal(subtree.warnings.length, 0)

  // The same council-shared tree through the rc.4 catalog walker: identical
  // seat/effort/judge attribution without another whole-corpus listing.
  const listSessionsBefore = host.calls.listSessions
  const liveListBefore = host.calls.list
  const descendants = attachDescendantLister(host)
  const fastFull = await report('S-root', { refresh: true })
  assert.deepEqual(fastFull, full)
  assert.deepEqual(fastFull.byAgent.map(row => [row.label, row.totalTokens]), [
    ['councillor-alpha', 60],
    ['explorer', 70],
    ['main', 20],
    ['reviewer', 50],
  ])
  assert.equal(host.calls.listSessions, listSessionsBefore)
  assert.equal(host.calls.list, liveListBefore)
  assert.equal(descendants.listDescendants, 1)
  assert.equal(fastFull.warnings.length, 0)

  dispose()
})

test('attribution gaps, invalid usage, unreadable sessions and unknown roles produce warnings without fabrication', async () => {
  const root = coldRecord(header('root-edge'), [
    // No preceding header: reported positive usage cannot be attributed.
    assistantMessage(0, { inputTokens: 10, outputTokens: 5 }),
    requestHeader(1, { provider: 'p' }),
    assistantMessage(2, { inputTokens: 5, outputTokens: 5 }),
    requestHeader(3, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    // Multiple usage chunks in one attempt: the last chunk is the settlement,
    // not a sum of both.
    assistantAttempt(4, [
      { inputTokens: 1, outputTokens: 1 },
      { inputTokens: 3, outputTokens: 2 },
    ]),
    // Invalid usage: missing required counter, then a negative count.
    assistantAttempt(5, [{ outputTokens: 10 }]),
    assistantMessage(6, { inputTokens: -1, outputTokens: 10 }),
    assistantMessage(7, { inputTokens: 0, outputTokens: 10 }),
    // Compaction summary without a usable route is skipped with a warning.
    compactionSummary(8, { provider: 'p', model: '', usage: { inputTokens: 5, outputTokens: 5 } }),
    compactionSummary(9, { provider: 'p', model: 'cm', usage: { inputTokens: 5, outputTokens: 5 } }),
  ])
  const cold = [
    root,
    coldRecord(header('child-noname', { origin: 'subagent', parentSession: 'root-edge' }), [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 1, outputTokens: 1 }),
    ]),
    // Present in the lineage headers but unreadable: warning, no usage, and
    // the rest of the report still succeeds.
    coldRecord(header('child-missing', { origin: 'subagent', parentSession: 'root-edge' }), []),
  ]
  const host = makeHost({ cold })
  const readSession = host.ctx.sessionQuery.readSession
  host.ctx.sessionQuery.readSession = async id => {
    if (id === 'child-missing') {
      host.calls.readSession += 1
      const error = new Error('corrupt log')
      error.code = 'SESSION_QUERY_CORRUPT_SESSION'
      throw error
    }
    return readSession(id)
  }

  const tracker = createUsageTracker(host.ctx)
  tracker.onJudge({
    sessionId: 'root-edge',
    provider: 'jp',
    model: 'jm',
    usage: { inputTokens: -5, outputTokens: 1 },
    taskId: 'secret-judge-task',
  })

  const report = await tracker.report('root-edge')
  assert.equal(report.rootTotals.totalTokens, 25)
  assert.equal(report.rootTotals.inputTokens, 8)
  assert.equal(report.rootTotals.outputTokens, 17)
  assert.equal(report.rootTotals.calls, 3)
  assert.equal(report.subagentTotals.totalTokens, 2)
  assert.equal(report.totals.totalTokens, 27)

  assert.deepEqual(report.byModel.map(row => [row.label, row.totalTokens, row.cacheHitRate]), [
    ['p/cm', 10, 0],
    ['p/m', 17, 0],
  ])
  assert.deepEqual(report.byEffort.map(row => [row.label, row.totalTokens]), [
    ['default', 10],
    ['high', 17],
  ])
  assert.deepEqual(report.byAgent.map(row => [row.label, row.totalTokens]), [
    ['main', 25],
    ['subagent', 2],
  ])

  assert.deepEqual(report.judges, [{
    label: 'jp/jm',
    inputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    reasoningReportedCalls: 0,
    cacheReadReportedCalls: 0,
    cacheWriteReportedCalls: 0,
    totalTokens: 0,
    cacheHitRate: null,
    calls: 0,
    unreported: 1,
  }])
  assert.deepEqual(report.warnings, [
    'SESSION_UNREADABLE',
    'SUBAGENT_ROLE_UNKNOWN',
    'USAGE_INVALID',
    'USAGE_UNATTRIBUTED',
  ])
  assert.equal(JSON.stringify(report).includes('secret-judge-task'), false)
  assert.equal(JSON.stringify(report).includes('corrupt log'), false)

  // Output-only usage yields a null cache-hit rate instead of 0/0.
  const onlyOutput = makeHost({
    live: [liveSession(header('only-output'), [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 0, outputTokens: 10 }),
    ])],
  })
  const onlyOutputReport = await createUsageTracker(onlyOutput.ctx).report('only-output')
  assert.equal(onlyOutputReport.totals.totalTokens, 10)
  assert.equal(onlyOutputReport.totals.cacheHitRate, null)
  assert.equal(onlyOutputReport.byModel[0].cacheHitRate, null)
  assert.equal(onlyOutputReport.totals.calls, 1)

  // A genuinely empty session reports zero buckets and no rows.
  const empty = makeHost({ live: [liveSession(header('empty'), [])] })
  const emptyReport = await createUsageTracker(empty.ctx).report('empty')
  assert.deepEqual(emptyReport, {
    totals: {
      inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0,
      reasoningTokens: 0, reasoningReportedCalls: 0,
      cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0,
      totalTokens: 0, cacheHitRate: null, calls: 0,
    },
    rootTotals: {
      inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0,
      reasoningTokens: 0, reasoningReportedCalls: 0,
      cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0,
      totalTokens: 0, cacheHitRate: null, calls: 0,
    },
    subagentTotals: {
      inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0,
      reasoningTokens: 0, reasoningReportedCalls: 0,
      cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0,
      totalTokens: 0, cacheHitRate: null, calls: 0,
    },
    byModel: [],
    byEffort: [],
    byAgent: [],
    council: [],
    judges: [],
    unavailable: [],
    range: {
      sessionCount: 1,
      subagentCount: 0,
      excludedNonSubagentCount: 0,
      activeSessionCount: 0,
      idleSessionCount: 1,
      calls: 0,
      assistantCalls: 0,
      attemptCalls: 0,
      compactionCalls: 0,
      otherCalls: 0,
      assistantWithoutUsage: 0,
    },
    warnings: [],
  })
})

test('a failing session listing keeps live-readable usage and warns instead of throwing', async () => {
  const root = liveSession(header('live-root'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 5, outputTokens: 5 }),
  ])
  const child = liveSession(header('live-child', { origin: 'subagent', parentSession: 'live-root' }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 10 }),
  ])
  const ctx = {
    sessions: {
      get: id => [root, child].find(session => session.header.id === id),
      list: () => [root, child],
    },
    sessionQuery: {
      listSessions: async () => { throw new Error('listing failed') },
      readSession: async () => { throw new Error('should not be called for live sessions') },
    },
  }
  const tracker = createUsageTracker(ctx)
  tracker.onRole({ childId: 'live-child', role: 'fixer', parentId: 'live-root' })
  const report = await tracker.report('live-root')
  assert.equal(report.totals.totalTokens, 30)
  assert.equal(report.totals.calls, 2)
  assert.deepEqual(report.byAgent.map(row => [row.label, row.totalTokens]), [
    ['fixer', 20],
    ['main', 10],
  ])
  assert.deepEqual(report.warnings, ['SUBTREE_INCOMPLETE'])

  // No sessionQuery mounted at all: live sessions still work without inventing
  // an incompleteness warning (a live-only composition has no cold corpus).
  const liveOnlyCtx = { sessions: ctx.sessions }
  const liveOnlyTracker = createUsageTracker(liveOnlyCtx)
  liveOnlyTracker.onRole({ childId: 'live-child', role: 'fixer', parentId: 'live-root' })
  const liveOnly = await liveOnlyTracker.report('live-root')
  assert.equal(liveOnly.totals.totalTokens, 30)
  assert.deepEqual(liveOnly.warnings, [])
})

test('invalid calls throw before reads; feedback stays detached, bounded and safe after dispose', async () => {
  const root = liveSession(header('root-v'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 5, outputTokens: 5 }),
  ])
  const child = liveSession(header('child-v', { origin: 'subagent', parentSession: 'root-v' }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 2, outputTokens: 2 }),
  ])
  const host = makeHost({ live: [root, child] })
  const zeroCalls = { get: 0, list: 0, listSessions: 0, readSession: 0, readEvents: 0 }

  assert.throws(() => createUsageTracker(null), TypeError)
  const tracker = createUsageTracker(host.ctx)
  const { onRole, onJudge, report, dispose } = tracker
  assert.deepEqual(host.calls, zeroCalls)

  assert.throws(() => onJudge(null), TypeError)
  assert.throws(() => onJudge({ sessionId: 'root-v', provider: '', model: 'm' }), TypeError)
  assert.throws(() => onRole(null), TypeError)
  assert.throws(() => onRole({ childId: 'c', role: 'fixer' }), TypeError)
  await assert.rejects(report(''), TypeError)
  await assert.rejects(report('root-v', null), TypeError)
  await assert.rejects(report('root-v', { refresh: 'yes' }), TypeError)
  assert.deepEqual(host.calls, zeroCalls)

  onRole({ childId: 'child-v', role: 'fixer', parentId: 'root-v' })
  onJudge({
    sessionId: 'root-v',
    provider: 'j',
    model: 'm',
    usage: { inputTokens: 1, outputTokens: 1 },
    taskId: 'secret-task-id',
    rawPrompt: 'secret-task-text',
  })
  assert.deepEqual(host.calls, zeroCalls)

  const first = await report('root-v')
  assert.equal(first.totals.totalTokens, 14)
  assert.deepEqual(first.byAgent.map(row => [row.label, row.totalTokens]), [['fixer', 4], ['main', 10]])
  assert.deepEqual(first.judges.map(row => [row.label, row.totalTokens, row.calls]), [['j/m', 2, 1]])
  const firstJson = JSON.stringify(first)
  assert.equal(firstJson.includes('secret-task-id'), false)
  assert.equal(firstJson.includes('secret-task-text'), false)
  assert.equal(firstJson.includes('rawPrompt'), false)

  // Result objects are detached snapshots; mutating one changes nothing.
  first.totals.totalTokens = 999
  first.byAgent.length = 0
  const second = await report('root-v')
  assert.equal(second.totals.totalTokens, 14)
  assert.equal(second.byAgent.length, 2)

  // Dispose clears in-memory role and judge records and makes late callbacks
  // harmless. Session logs remain readable for a stateless report.
  dispose()
  dispose()
  assert.equal(onJudge({ bad: true }), undefined)
  assert.equal(onRole({ bad: true }), undefined)
  const after = await report('root-v', { refresh: true })
  assert.equal(after.totals.totalTokens, 14)
  assert.deepEqual(after.judges, [])
  assert.deepEqual(after.byAgent.map(row => [row.label, row.totalTokens]), [['main', 10], ['subagent', 4]])
  assert.deepEqual(after.warnings, ['SUBAGENT_ROLE_UNKNOWN'])
})
