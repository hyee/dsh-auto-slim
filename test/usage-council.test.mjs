// Council drill-down tests for lib/usage.js through the public usage route.
//
// Evidence boundary: synthetic logs shaped like the DSH 0.3.0-rc.4 public
// contracts only (`Session` headers, `request/header`, `assistant/message`,
// `subagent/catalog`). No real session, host, model or network is touched.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createUsageTracker } from '../lib/usage.js'
import { createUsageHandler } from '../lib/usage-api.js'

const T0 = 1_700_000_000_000
const BUCKET_KEYS = [
  'inputTokens', 'cacheRead', 'cacheWrite', 'outputTokens',
  'reasoningTokens', 'reasoningReportedCalls',
  'cacheReadReportedCalls', 'cacheWriteReportedCalls', 'cacheHitRateReportedCalls',
  'totalTokens', 'cacheHitRate', 'calls',
  'promptTokens', 'cacheHitRateComplete', 'reasoningComplete',
]

function header(id, extra = {}) {
  return { version: 4, id, createdAt: T0, isSeeded: false, ...extra }
}

function event(seq, type, data) {
  return { type, seq, time: T0 + seq, data }
}

function requestHeader(seq, config) {
  return event(seq, 'request/header', { header: { config }, reason: 'change' })
}

function assistantMessage(seq, usage) {
  return event(seq, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: `assistant-${seq}`,
      role: 'assistant',
      content: [{ type: 'text', text: 'raw-secret-assistant' }],
    },
    stream: [],
    ...(usage === undefined ? {} : { usage }),
  })
}

function missingUsageMessage(seq) {
  return assistantMessage(seq, undefined)
}

function catalog(seq, childId, name) {
  return event(seq, 'subagent/catalog', {
    version: 3,
    childId,
    childCreatedAt: T0 + seq,
    mode: 'continuable',
    label: 'raw-secret-label',
    name,
  })
}

function childRecord(id, parentSession, events) {
  return {
    header: header(id, { origin: 'subagent', parentSession }),
    events,
  }
}

function makeHost(records, { unreadable = [] } = {}) {
  const byId = new Map(records.map(record => [record.header.id, record]))
  const broken = new Set(unreadable)
  const calls = { listSessions: 0, readSession: 0, readIds: [] }
  const ctx = {
    sessions: { get: () => undefined, list: () => [] },
    sessionQuery: {
      async listSessions() {
        calls.listSessions += 1
        return records.map(record => ({ header: record.header }))
      },
      async readSession(id) {
        calls.readSession += 1
        calls.readIds.push(id)
        if (broken.has(id)) {
          const error = new Error('corrupt log raw-secret-error')
          error.code = 'SESSION_QUERY_CORRUPT_SESSION'
          throw error
        }
        const record = byId.get(id)
        if (record === undefined) {
          const error = new Error('session not found')
          error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
          throw error
        }
        return { session: record.header, inheritedEventCount: 0, events: record.events }
      },
    },
  }
  return { ctx, calls }
}

function buildCouncilFixture() {
  const rootId = 'council-root'
  const root = {
    header: header(rootId),
    events: [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 10, outputTokens: 5 }),
      catalog(2, 'seat-a', 'councillor-alpha'),
      catalog(3, 'seat-a2', 'spoof-name'),
      catalog(4, 'seat-b', 'councillor-beta'),
      catalog(5, 'fake-gamma', 'councillor-gamma'),
      catalog(6, 'wrong-parent-delta', 'councillor-delta'),
      catalog(7, 'fake-council', 'council'),
      catalog(8, 'plain-fixer', 'fixer'),
      catalog(9, 'empty-seat', 'councillor-epsilon'),
      catalog(10, 'synth', 'helper'),
      catalog(11, 'zeta', 'councillor-zeta'),
    ],
  }
  const records = [
    root,
    // Same trusted role across a retry: the two real children aggregate.
    childRecord('seat-a', rootId, [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'medium' }),
      assistantMessage(1, { inputTokens: 40, outputTokens: 20 }),
      missingUsageMessage(2),
    ]),
    // Reported zero usage is a real report (calls > 0), distinct from a gap.
    childRecord('seat-a2', rootId, [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'medium' }),
      assistantMessage(1, { inputTokens: 0, outputTokens: 0 }),
    ]),
    // Only a missing-usage assistant message: zero calls but an observed gap.
    childRecord('seat-b', rootId, [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
      missingUsageMessage(1),
    ]),
    // Display-name impostors without a trusted registration, plus one wrong
    // registration per forged category.
    childRecord('fake-gamma', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 7, outputTokens: 3 }),
    ]),
    childRecord('wrong-parent-delta', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 5, outputTokens: 5 }),
    ]),
    childRecord('fake-council', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 4, outputTokens: 4 }),
    ]),
    childRecord('plain-fixer', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 3, outputTokens: 3 }),
    ]),
    // Registered but with no events at all: no report and no gap, so no row.
    childRecord('empty-seat', rootId, []),
    childRecord('synth', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 2, outputTokens: 1 }),
    ]),
    childRecord('zeta', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 1, outputTokens: 1 }),
    ]),
  ]
  const host = makeHost(records)
  const tracker = createUsageTracker(host.ctx)
  tracker.onRole({ childId: 'seat-a', role: 'councillor-alpha', parentId: rootId })
  tracker.onRole({ childId: 'seat-a2', role: 'councillor-alpha', parentId: rootId })
  tracker.onRole({ childId: 'seat-b', role: 'councillor-beta', parentId: rootId })
  tracker.onRole({ childId: 'wrong-parent-delta', role: 'councillor-delta', parentId: 'other-root' })
  tracker.onRole({ childId: 'fake-council', role: 'council', parentId: 'other-root' })
  tracker.onRole({ childId: 'plain-fixer', role: 'fixer', parentId: rootId })
  tracker.onRole({ childId: 'empty-seat', role: 'councillor-epsilon', parentId: rootId })
  tracker.onRole({ childId: 'synth', role: 'council', parentId: rootId })
  tracker.onRole({ childId: 'zeta', role: 'councillor-zeta', parentId: rootId })
  // Judge rows are tied to the same tree but must stay out of council buckets
  // and out of the seats' unreported counters.
  tracker.onJudge({
    sessionId: 'seat-a',
    provider: 'judge-p',
    model: 'judge-m',
    usage: { inputTokens: 100, outputTokens: 50 },
  })
  tracker.onJudge({ sessionId: 'seat-b', provider: 'judge-p', model: 'judge-m' })
  tracker.onJudge({
    sessionId: rootId,
    provider: 'judge-p',
    model: 'judge-m',
    usage: { inputTokens: 1, outputTokens: 1 },
  })
  return { rootId, host, tracker }
}

test('council rows trust only registered roles whose parent matches the durable tree', async () => {
  const { rootId, host, tracker } = buildCouncilFixture()

  const report = await tracker.report(rootId)

  // Only registered trusted roles are grouped: forged catalog names, a wrong
  // parent registration, ordinary roles, an unknown councillor seat and a
  // registered seat with no events never fabricate a council row.
  assert.deepEqual(report.council, [
    {
      label: 'council',
      inputTokens: 2,
      cacheRead: 0,
      cacheWrite: 0,
      outputTokens: 1,
      reasoningTokens: 0,
      reasoningReportedCalls: 0,
      cacheReadReportedCalls: 0,
      cacheWriteReportedCalls: 0,
      cacheHitRateReportedCalls: 0,
      totalTokens: 3,
      cacheHitRate: null,
      calls: 1,
      promptTokens: 2,
      cacheHitRateComplete: false,
      reasoningComplete: false,
      efforts: [{
        label: 'default',
        inputTokens: 2,
        cacheRead: 0,
        cacheWrite: 0,
        outputTokens: 1,
        reasoningTokens: 0,
        reasoningReportedCalls: 0,
        cacheReadReportedCalls: 0,
        cacheWriteReportedCalls: 0,
        cacheHitRateReportedCalls: 0,
        totalTokens: 3,
        cacheHitRate: null,
        calls: 1,
        promptTokens: 2,
        cacheHitRateComplete: false,
        reasoningComplete: false,
      }],
      unreported: 0,
    },
    {
      label: 'councillor-alpha',
      inputTokens: 40,
      cacheRead: 0,
      cacheWrite: 0,
      outputTokens: 20,
      reasoningTokens: 0,
      reasoningReportedCalls: 0,
      cacheReadReportedCalls: 0,
      cacheWriteReportedCalls: 0,
      cacheHitRateReportedCalls: 0,
      totalTokens: 60,
      cacheHitRate: null,
      calls: 2,
      promptTokens: 40,
      cacheHitRateComplete: false,
      reasoningComplete: false,
      efforts: [{
        label: 'medium',
        inputTokens: 40,
        cacheRead: 0,
        cacheWrite: 0,
        outputTokens: 20,
        reasoningTokens: 0,
        reasoningReportedCalls: 0,
        cacheReadReportedCalls: 0,
        cacheWriteReportedCalls: 0,
        cacheHitRateReportedCalls: 0,
        totalTokens: 60,
        cacheHitRate: null,
        calls: 2,
        promptTokens: 40,
        cacheHitRateComplete: false,
        reasoningComplete: false,
      }],
      unreported: 1,
    },
    {
      label: 'councillor-beta',
      inputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      reasoningReportedCalls: 0,
      cacheReadReportedCalls: 0,
      cacheWriteReportedCalls: 0,
      cacheHitRateReportedCalls: 0,
      totalTokens: 0,
      cacheHitRate: null,
      calls: 0,
      promptTokens: 0,
      cacheHitRateComplete: false,
      reasoningComplete: false,
      efforts: [],
      unreported: 1,
    },
  ])
  const additiveKeys = [
    'inputTokens', 'cacheRead', 'cacheWrite', 'outputTokens',
    'reasoningTokens', 'reasoningReportedCalls',
    'cacheReadReportedCalls', 'cacheWriteReportedCalls', 'cacheHitRateReportedCalls',
    'totalTokens', 'calls', 'promptTokens',
  ]
  for (const row of report.council) {
    assert.deepEqual(Object.keys(row), ['label', ...BUCKET_KEYS, 'efforts', 'unreported'])
    for (const key of additiveKeys) {
      const summed = row.efforts.reduce((sum, effort) => sum + effort[key], 0)
      assert.equal(summed, row[key], `council:${row.label}:efforts:${key}`)
    }
  }

  // byAgent keeps its existing label rules (display names still fall back),
  // which is exactly why council cannot be inferred from those labels. The
  // spoofed names produce byAgent rows with the same strings but no council
  // attribution, while trusted roles win for registered children.
  assert.deepEqual(report.byAgent.map(row => [row.label, row.totalTokens, row.calls]), [
    ['council', 11, 2],
    ['councillor-alpha', 60, 2],
    ['councillor-delta', 10, 1],
    ['councillor-gamma', 10, 1],
    ['councillor-zeta', 2, 1],
    ['fixer', 6, 1],
    ['main', 15, 1],
  ])

  // byAgentType uses only canonical trusted roles or canonical catalog names.
  // The forged council name derives `council`; the real registered synthesizer
  // upgrades that row's source to registered. The non-canonical zeta role and
  // non-canonical catalog names fall into the single additive `other` row.
  assert.deepEqual(report.byAgentType.map(row => [
    row.label, row.roleSource, row.calls, row.totalTokens, row.unreported,
  ]), [
    ['council', 'registered', 2, 11, 0],
    ['councillor-alpha', 'registered', 2, 60, 1],
    ['councillor-beta', 'registered', 0, 0, 1],
    ['councillor-delta', 'derived', 1, 10, 0],
    ['councillor-gamma', 'derived', 1, 10, 0],
    ['fixer', 'registered', 1, 6, 0],
    ['main', 'registered', 1, 15, 0],
    ['other', 'unknown', 1, 2, 0],
  ])
  assert.equal(report.byAgentType.some(row => row.label === 'unknown'), false)
  assert.equal(report.byAgentType.some(row => row.label === 'councillor-zeta'), false)
  for (const row of report.byAgentType) {
    assert.deepEqual(Object.keys(row), ['label', ...BUCKET_KEYS, 'efforts', 'unreported', 'roleSource'])
    for (const key of additiveKeys) {
      const summed = row.efforts.reduce((sum, effort) => sum + effort[key], 0)
      assert.equal(summed, row[key], `${row.label}:efforts:${key}`)
    }
  }
  for (const key of additiveKeys) {
    const summed = report.byAgentType.reduce((sum, row) => sum + row[key], 0)
    assert.equal(summed, report.totals[key], `byAgentType:${key}`)
  }

  // Council is a drill-down over already counted session usage: it never adds
  // to the totals, and byAgent still sums to the same bucket.
  assert.equal(report.rootTotals.totalTokens, 15)
  assert.equal(report.subagentTotals.totalTokens, 99)
  assert.equal(report.totals.totalTokens, 114)
  assert.equal(report.totals.calls, 9)
  const agentSum = report.byAgent.reduce((sum, row) => sum + row.totalTokens, 0)
  assert.equal(agentSum, report.totals.totalTokens)
  const councilSum = report.council.reduce((sum, row) => sum + row.totalTokens, 0)
  assert.equal(councilSum, 63)
  assert.equal(report.totals.totalTokens + councilSum, 177)

  // Judges remain separate: same tree, different totals, own unreported count.
  assert.deepEqual(report.judges.map(row => [row.label, row.totalTokens, row.calls, row.unreported]), [
    ['judge-p/judge-m', 152, 2, 1],
  ])
  assert.equal(report.council.find(row => row.label === 'councillor-alpha').unreported, 1)
  assert.equal(report.council.find(row => row.label === 'councillor-beta').unreported, 1)

  // Read scope did not grow: root + ten included children (beta included with
  // its gap, empty-seat included with no events), one header listing.
  assert.equal(host.calls.listSessions, 1)
  assert.equal(host.calls.readSession, 11)
  assert.equal(host.calls.readIds.includes('fake-gamma'), true)
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes('raw-secret-error'), false)
  assert.equal(serialized.includes('raw-secret-assistant'), false)
  tracker.dispose()
})

test('public usage route forwards council rows without a field whitelist', async () => {
  const { rootId, tracker } = buildCouncilFixture()
  const handle = createUsageHandler(tracker)

  const response = await handle(new Request(
    `http://localhost/api/dsh-auto-slim/usage?sessionId=${rootId}&refresh=1`,
  ))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()

  assert.deepEqual(body.council.map(row => [row.label, row.totalTokens, row.calls, row.unreported]), [
    ['council', 3, 1, 0],
    ['councillor-alpha', 60, 2, 1],
    ['councillor-beta', 0, 0, 1],
  ])
  assert.equal(body.totals.totalTokens, 114)
  tracker.dispose()
})

test('registered seats with missing or unreadable logs stay safely classified', async () => {
  const rootId = 'unreadable-root'
  const root = {
    header: header(rootId),
    events: [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 10, outputTokens: 5 }),
      catalog(2, 'seat-missing', 'missing-seat'),
      catalog(3, 'seat-unreadable', 'unreadable-seat'),
    ],
  }
  const unreadable = childRecord('seat-unreadable', rootId, [
    requestHeader(0, { provider: 'p', model: 'm' }),
    assistantMessage(1, { inputTokens: 90, outputTokens: 90 }),
  ])
  const host = makeHost([root, unreadable], { unreadable: ['seat-unreadable'] })
  const tracker = createUsageTracker(host.ctx)
  tracker.onRole({ childId: 'seat-missing', role: 'councillor-alpha', parentId: rootId })
  tracker.onRole({ childId: 'seat-unreadable', role: 'councillor-beta', parentId: rootId })

  const report = await tracker.report(rootId)

  // A registration never fabricates zero-usage council rows; the existing
  // safe classification (unavailable reasons + warning) carries the evidence.
  assert.deepEqual(report.council, [])
  assert.deepEqual(report.unavailable, [
    {
      sessionId: 'seat-missing',
      parentSessionId: rootId,
      name: 'missing-seat',
      label: 'raw-secret-label',
      mode: 'continuable',
      reason: 'missing-log',
    },
    {
      sessionId: 'seat-unreadable',
      parentSessionId: rootId,
      name: 'unreadable-seat',
      label: 'raw-secret-label',
      mode: 'continuable',
      reason: 'unreadable',
    },
  ])
  assert.equal(report.totals.totalTokens, 15)
  assert.equal(report.totals.calls, 1)
  assert.deepEqual(report.byAgent.map(row => [row.label, row.totalTokens]), [['main', 15]])
  assert.equal(report.range.assistantWithoutUsage, 0)
  assert.deepEqual(report.warnings, ['SESSION_UNREADABLE'])
  // The missing log is never opened and the corrupt one only once.
  assert.deepEqual(host.calls.readIds, [rootId, 'seat-unreadable'])
  assert.equal(host.calls.listSessions, 1)
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes('raw-secret-error'), false)
  assert.equal(serialized.includes('raw-secret-assistant'), false)
  tracker.dispose()
})

test('evicted role registrations are not reused as stale council attribution', async () => {
  const rootId = 'evict-root'
  const root = {
    header: header(rootId),
    events: [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 1, outputTokens: 1 }),
      catalog(2, 'seat-a', 'councillor-alpha'),
      catalog(3, 'seat-b', 'councillor-beta'),
    ],
  }
  const host = makeHost([
    root,
    childRecord('seat-a', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 5, outputTokens: 5 }),
    ]),
    childRecord('seat-b', rootId, [
      requestHeader(0, { provider: 'p', model: 'm' }),
      assistantMessage(1, { inputTokens: 4, outputTokens: 4 }),
    ]),
  ])
  const tracker = createUsageTracker(host.ctx, { maxRoles: 1 })
  tracker.onRole({ childId: 'seat-a', role: 'councillor-alpha', parentId: rootId })
  tracker.onRole({ childId: 'seat-b', role: 'councillor-beta', parentId: rootId })

  const report = await tracker.report(rootId)

  // seat-a still falls back to its catalog display name in byAgent, but its
  // evicted registration cannot produce a council row.
  assert.deepEqual(report.byAgent.map(row => [row.label, row.totalTokens]), [
    ['councillor-alpha', 10],
    ['councillor-beta', 8],
    ['main', 2],
  ])
  assert.deepEqual(report.council.map(row => [row.label, row.totalTokens, row.calls]), [
    ['councillor-beta', 8, 1],
  ])
  assert.equal(report.totals.totalTokens, 20)
  tracker.dispose()
})

test('cache reporting counts distinguish explicit zero, partial and missing usage in every bucket', async () => {
  const rootId = 'cache-root'
  const bucket = ({
    inputTokens = 0,
    cacheRead = 0,
    cacheWrite = 0,
    outputTokens = 0,
    reasoningTokens = 0,
    reasoningReportedCalls = 0,
    cacheReadReportedCalls = 0,
    cacheWriteReportedCalls = 0,
    cacheHitRateReportedCalls = 0,
    cacheHitRate = null,
    calls = 0,
  }) => {
    const promptTokens = inputTokens + cacheRead + cacheWrite
    return {
      inputTokens,
      cacheRead,
      cacheWrite,
      outputTokens,
      reasoningTokens,
      reasoningReportedCalls,
      cacheReadReportedCalls,
      cacheWriteReportedCalls,
      cacheHitRateReportedCalls,
      totalTokens: promptTokens + outputTokens,
      cacheHitRate,
      calls,
      promptTokens,
      cacheHitRateComplete: cacheHitRateReportedCalls === calls && cacheWriteReportedCalls === calls && cacheHitRate !== null,
      reasoningComplete: calls > 0 && reasoningReportedCalls === calls,
    }
  }
  const host = makeHost([
    {
      header: header(rootId),
      events: [
        requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
        // Explicit zero cache fields are reported values.
        assistantMessage(1, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }),
        // Partial: cacheRead explicit zero, cacheWrite absent.
        assistantMessage(2, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }),
        catalog(3, 'seat-cache', 'councillor-alpha'),
        catalog(4, 'seat-cache-2', 'spoof-alpha'),
      ],
    },
    childRecord('seat-cache', rootId, [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      // Like the independent synthesizer example: only input/output reported.
      assistantMessage(1, { inputTokens: 2, outputTokens: 1 }),
      // Partial: cacheRead reported, cacheWrite absent.
      assistantMessage(2, { inputTokens: 3, outputTokens: 2, cacheReadTokens: 4 }),
      missingUsageMessage(3),
    ]),
    childRecord('seat-cache-2', rootId, [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    ]),
  ])
  const tracker = createUsageTracker(host.ctx)
  tracker.onRole({ childId: 'seat-cache', role: 'councillor-alpha', parentId: rootId })
  tracker.onRole({ childId: 'seat-cache-2', role: 'councillor-alpha', parentId: rootId })
  tracker.onJudge({
    sessionId: rootId,
    provider: 'j',
    model: 'm',
    usage: { inputTokens: 1, outputTokens: 1 },
  })
  tracker.onJudge({
    sessionId: 'seat-cache',
    provider: 'j',
    model: 'm',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  })
  tracker.onJudge({ sessionId: 'seat-cache-2', provider: 'j', model: 'm' })

  const handle = createUsageHandler(tracker)
  const response = await handle(new Request(
    `http://localhost/api/dsh-auto-slim/usage?sessionId=${rootId}`,
  ))
  assert.equal(response.status, 200)
  const body = await response.json()

  const rootBucket = bucket({
    inputTokens: 10,
    outputTokens: 5,
    cacheReadReportedCalls: 2,
    cacheWriteReportedCalls: 1,
    cacheHitRateReportedCalls: 2,
    cacheHitRate: 0,
    calls: 2,
  })
  const seatBucket = bucket({
    inputTokens: 6,
    cacheRead: 4,
    outputTokens: 3,
    cacheReadReportedCalls: 2,
    cacheWriteReportedCalls: 1,
    cacheHitRateReportedCalls: 2,
    cacheHitRate: 4 / 8,
    calls: 3,
  })
  const totalBucket = bucket({
    inputTokens: 16,
    cacheRead: 4,
    outputTokens: 8,
    cacheReadReportedCalls: 4,
    cacheWriteReportedCalls: 2,
    calls: 5,
    cacheHitRateReportedCalls: 4,
    cacheHitRate: 4 / 18,
  })

  assert.deepEqual(body.rootTotals, rootBucket)
  assert.deepEqual(body.subagentTotals, seatBucket)
  assert.deepEqual(body.totals, totalBucket)
  // Without a reported read, the call contributes to totals but not to the ratio.
  assert.equal(body.rootTotals.cacheHitRate, 0)
  assert.equal(body.rootTotals.cacheReadReportedCalls, 2)
  assert.equal(body.rootTotals.cacheWriteReportedCalls, 1)
  assert.equal(body.totals.cacheHitRate, 4 / 18)

  assert.deepEqual(body.byModel, [{
    label: 'p/m', ...totalBucket, efforts: [{ label: 'high', ...totalBucket }],
  }])
  assert.deepEqual(body.byEffort, [{ label: 'high', ...totalBucket }])
  assert.deepEqual(body.byAgent, [
    { label: 'councillor-alpha', ...seatBucket, efforts: [{ label: 'high', ...seatBucket }] },
    { label: 'main', ...rootBucket, efforts: [{ label: 'high', ...rootBucket }] },
  ])
  assert.deepEqual(body.council, [
    {
      label: 'councillor-alpha',
      ...seatBucket,
      efforts: [{ label: 'high', ...seatBucket }],
      unreported: 1,
    },
  ])
  assert.deepEqual(body.judges, [{
    label: 'j/m',
    ...bucket({
      inputTokens: 2,
      outputTokens: 2,
      cacheReadReportedCalls: 1,
      cacheWriteReportedCalls: 1,
      calls: 2,
      cacheHitRateReportedCalls: 1,
      cacheHitRate: 0,
    }),
    unreported: 1,
  }])

  // Every group row carries both counts; explicit zeros counted, omissions not.
  for (const row of [
    body.byModel[0],
    ...body.byModel[0].efforts,
    body.byEffort[0],
    ...body.byAgent,
    ...body.byAgent.flatMap(row => row.efforts),
    ...body.council,
    ...body.judges,
  ]) {
    assert.equal(typeof row.cacheReadReportedCalls, 'number')
    assert.equal(typeof row.cacheWriteReportedCalls, 'number')
  }
  assert.equal(body.council[0].cacheReadReportedCalls, 2)
  assert.equal(body.council[0].cacheWriteReportedCalls, 1)
  assert.equal(body.council[0].calls, 3)
  tracker.dispose()
})
