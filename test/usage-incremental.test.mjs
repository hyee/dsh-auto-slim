// TDD regression slice for the public Token report: per-session incremental
// cursors, per-session/report locks, bounded caches, cold-session TTL and
// explicit refresh, read-failure/abort safety, reset and tree-change
// accounting, missing classifications, unreported assistant calls, extended
// event usage, separate judge accounting, and the original 470 + 402 = 872
// fixture. Synthetic logs shaped like the DSH 0.3.0-rc.4 public contracts;
// no network, host, or real session data is touched.
import assert from 'node:assert/strict'
import test from 'node:test'
import { USAGE_REPORT_TTL_MS, createUsageTracker } from '../lib/usage.js'

const T0 = 1_700_000_000_000

function header(id, extra = {}) {
  return { version: 4, id, createdAt: T0, isSeeded: false, ...extra }
}

function event(seq, type, data, extra = {}) {
  return { type, seq, time: T0 + seq, data, ...extra }
}

function requestHeader(seq, config, reason = 'change') {
  return event(seq, 'request/header', { header: { config }, reason })
}

function modelSelection(seq, config) {
  return event(seq, 'model/selection', config)
}

function assistantMessage(seq, usage, { provider = 'p', model = 'm', viaStream = false, text = 'raw-message-body' } = {}) {
  const stream = viaStream
    ? [{ type: 'chunk', time: T0 + seq, chunk: { type: 'usage', usage } }]
    : []
  return event(seq, 'assistant/message', {
    turn: 1,
    step: seq + 1,
    message: {
      id: `assistant-${seq}`,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider, model },
    },
    stream,
    ...(usage === undefined || viaStream ? {} : { usage }),
  }, { surfaceOp: 'append' })
}

function assistantAttempt(seq, usage) {
  return event(seq, 'assistant/attempt', {
    turn: 1,
    step: seq + 1,
    stream: [{
      type: 'text-chunks',
      time0: T0 + seq,
      index: 0,
      dt: [1],
      texts: ['raw-attempt-body'],
    }, {
      type: 'chunk',
      time: T0 + seq,
      chunk: { type: 'usage', usage },
    }],
  })
}

function compaction(seq, provider, model, usage) {
  return event(seq, 'compaction/summary', {
    compactionId: `compaction-${seq}`,
    shadowedRange: { start: 0, end: 0 },
    shadowedSeqs: [],
    shadowedTokenCount: 999_999,
    provider,
    model,
    ...(usage === undefined ? {} : { usage }),
    summary: [{ type: 'text', text: 'raw-compaction-summary' }],
  })
}

function catalog(seq, childId, name, label = `${name} label`, mode = 'continuable') {
  return event(seq, 'subagent/catalog', {
    version: 3,
    childId,
    childCreatedAt: T0 + seq,
    mode,
    label,
    name,
  })
}

function liveSession(sessionHeader, events, inheritedEventCount = 0) {
  const session = {
    id: sessionHeader.id,
    header: sessionHeader,
    inheritedEventCount,
    events,
    reads: [],
    failRead: undefined,
    revision: 'r1',
    get seq() { return this.events.length },
    async readEvents(fromSeq = 0, toSeq = this.events.length) {
      this.reads.push([fromSeq, toSeq])
      if (this.failRead !== undefined) throw this.failRead
      const end = toSeq === undefined ? this.events.length : toSeq
      return this.events.filter(item => item.seq >= fromSeq && item.seq < end)
    },
  }
  return session
}

function coldRecord(sessionHeader, events, inheritedEventCount = 0) {
  return { header: sessionHeader, events, inheritedEventCount, fail: false, revision: 'r1' }
}

/**
 * Fake rc.4-style host. `walkerEntries` may be an array or a function taking
 * the root id; omitted means no `subagents.listDescendants` service at all.
 */
function makeHost({ live = [], cold = [], walkerEntries, walkerError = false, persistence = true } = {}) {
  const liveSessions = new Map(live.map(session => [session.header.id, session]))
  const coldRecords = new Map(cold.map(record => [record.header.id, record]))
  const calls = { get: 0, list: 0, listDescendants: 0, readSession: 0, listSessions: 0, stat: 0 }
  const readCounts = new Map()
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
          ...[...liveSessions.values()].map(session => ({
            header: session.header,
            live: true,
            persisted: true,
          })),
          ...[...coldRecords.values()].map(record => ({
            header: record.header,
            live: false,
            persisted: true,
          })),
        ]
      },
      async readSession(id) {
        calls.readSession += 1
        readCounts.set(id, (readCounts.get(id) ?? 0) + 1)
        const record = coldRecords.get(id)
        if (record === undefined) {
          const error = new Error(`session ${id} not found`)
          error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
          throw error
        }
        if (record.fail) {
          const error = new Error('corrupt session log')
          error.code = 'SESSION_QUERY_CORRUPT_SESSION'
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
  if (walkerEntries !== undefined || walkerError) {
    ctx.subagents = {
      async listDescendants(rootId) {
        calls.listDescendants += 1
        if (walkerError) throw new Error('descendants unavailable')
        return typeof walkerEntries === 'function' ? walkerEntries(rootId) : walkerEntries
      },
    }
  }
  if (persistence) {
    ctx.sessionPersistence = {
      async stat(id) {
        calls.stat += 1
        const live = liveSessions.get(id)
        if (live !== undefined) {
          return live.revision === null
            ? { header: live.header }
            : { header: live.header, revision: live.revision }
        }
        const record = coldRecords.get(id)
        if (record !== undefined) {
          return record.revision === null
            ? { header: record.header }
            : { header: record.header, revision: record.revision }
        }
        return undefined
      },
    }
  }
  return { ctx, calls, liveSessions, coldRecords, readCounts }
}

function makeClock(start = 1_000) {
  const state = { now: start }
  return {
    state,
    now: () => state.now,
    advance(ms) { state.now += ms },
  }
}

function rows(entries) {
  return Object.fromEntries(entries.map(row => [row.label, row]))
}

// ---------------------------------------------------------------------------
// Slice 1: live increments, persistent attribution, locking, failures, reset
// ---------------------------------------------------------------------------

test('live reports fold only new tails, keep attribution across reports, and skip empty tails', async () => {
  const root = liveSession(header('root-live'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'child-a', 'fixer'),
    requestHeader(3, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
    assistantMessage(4, { inputTokens: 6, outputTokens: 4 }, { provider: 'p', model: 'm' }),
  ])
  const child = coldRecord(header('child-a', { origin: 'subagent', parentSession: 'root-live' }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'medium' }),
    assistantMessage(1, { inputTokens: 20, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'grand-1', 'scout'),
  ])
  const grand = coldRecord(header('grand-1', { origin: 'subagent', parentSession: 'child-a' }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 2, outputTokens: 1 }, { provider: 'p', model: 'm' }),
  ])
  const host = makeHost({
    live: [root],
    cold: [child, grand],
    walkerEntries: [
      { kind: 'child', id: 'child-a', parentId: 'root-live', depth: 1, mode: 'continuable', name: 'fixer' },
      { kind: 'child', id: 'grand-1', parentId: 'child-a', depth: 2, mode: 'continuable', name: 'scout' },
    ],
  })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })

  const first = await tracker.report('root-live')
  assert.equal(first.totals.totalTokens, 53)
  assert.equal(first.totals.calls, 4)
  assert.deepEqual(root.reads, [[0, 5]])
  assert.equal(host.calls.listSessions, 0)
  assert.equal(host.calls.listDescendants, 1)
  assert.deepEqual(first.byEffort, [
    { label: 'high', inputTokens: 12, cacheRead: 0, cacheWrite: 0, outputTokens: 6, reasoningTokens: 0, reasoningReportedCalls: 0, cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0, cacheHitRateReportedCalls: 0, totalTokens: 18, cacheHitRate: null, calls: 2, promptTokens: 12, cacheHitRateComplete: false, reasoningComplete: false },
    { label: 'low', inputTokens: 6, cacheRead: 0, cacheWrite: 0, outputTokens: 4, reasoningTokens: 0, reasoningReportedCalls: 0, cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0, cacheHitRateReportedCalls: 0, totalTokens: 10, cacheHitRate: null, calls: 1, promptTokens: 6, cacheHitRateComplete: false, reasoningComplete: false },
    { label: 'medium', inputTokens: 20, cacheRead: 0, cacheWrite: 0, outputTokens: 5, reasoningTokens: 0, reasoningReportedCalls: 0, cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0, cacheHitRateReportedCalls: 0, totalTokens: 25, cacheHitRate: null, calls: 1, promptTokens: 20, cacheHitRateComplete: false, reasoningComplete: false },
  ])
  // Model and agent rows carry the same effort classification from the first fold.
  assert.deepEqual(rows(rows(first.byModel)['p/m'].efforts).high, first.byEffort[0])
  assert.deepEqual(rows(rows(first.byModel)['p/m'].efforts).low, first.byEffort[1])
  assert.deepEqual(rows(rows(first.byModel)['p/m'].efforts).medium, first.byEffort[2])
  assert.deepEqual(rows(rows(first.byAgent).main.efforts).high,
    { ...first.byEffort[0], inputTokens: 10, outputTokens: 5, totalTokens: 15, promptTokens: 10, calls: 1 })
  assert.deepEqual(rows(rows(first.byAgent).main.efforts).low, first.byEffort[1])
  assert.deepEqual(rows(rows(first.byAgent).fixer.efforts).medium, first.byEffort[2])
  assert.deepEqual(Object.keys(rows(first.byAgent).scout.efforts[0]), ['label', ...Object.keys(first.byEffort[0]).filter(key => key !== 'label')])

  // Only the live tail is requested; the cold child/grandchild stay cached.
  root.events.push(assistantMessage(5, { inputTokens: 2, outputTokens: 1 }, { provider: 'p', model: 'm' }))
  clock.advance(1_000)
  const second = await tracker.report('root-live')
  assert.equal(second.totals.totalTokens, 56)
  assert.equal(second.totals.calls, 5)
  assert.deepEqual(root.reads, [[0, 5], [5, 6]])
  assert.equal(host.readCounts.get('child-a'), 1)
  assert.equal(host.readCounts.get('grand-1'), 1)
  // The new message has no new request header, so it inherits the preceding
  // effective header (`low`) from the cached per-session route.
  assert.equal(rows(second.byEffort).low.totalTokens, 13)
  assert.equal(rows(second.byEffort).high.totalTokens, 18)
  // Only the live tail moved the effort split; cached cold children stay folded once.
  assert.equal(rows(rows(second.byModel)['p/m'].efforts).low.totalTokens, 13)
  assert.equal(rows(rows(second.byAgent).main.efforts).low.totalTokens, 13)
  assert.equal(rows(rows(second.byAgent).fixer.efforts).medium.totalTokens, 25)
  assert.equal(rows(rows(second.byAgent).scout.efforts).high.totalTokens, 3)

  clock.advance(1_000)
  const third = await tracker.report('root-live')
  assert.equal(third.totals.totalTokens, 56)
  assert.deepEqual(root.reads, [[0, 5], [5, 6]])

  // A new effective header changes later calls only.
  root.events.push(
    requestHeader(6, { provider: 'p', model: 'm', reasoningEffort: 'max' }),
    assistantMessage(7, { inputTokens: 1, outputTokens: 1 }, { provider: 'p', model: 'm' }),
  )
  clock.advance(1_000)
  const fourth = await tracker.report('root-live')
  assert.deepEqual(root.reads, [[0, 5], [5, 6], [6, 8]])
  assert.equal(fourth.totals.totalTokens, 58)
  assert.equal(rows(fourth.byEffort).max.totalTokens, 2)
  assert.equal(rows(fourth.byEffort).low.totalTokens, 13)
  assert.equal(rows(fourth.byEffort).high.totalTokens, 18)
  assert.equal(rows(rows(fourth.byModel)['p/m'].efforts).max.totalTokens, 2)
  assert.deepEqual(Object.keys(rows(rows(fourth.byModel)['p/m'].efforts)), ['high', 'low', 'max', 'medium'])
  assert.equal(rows(rows(fourth.byAgent).main.efforts).max.totalTokens, 2)
  assert.deepEqual(Object.keys(rows(rows(fourth.byAgent).main.efforts)), ['high', 'low', 'max'])
  assert.equal(fourth.range.sessionCount, 3)
  assert.equal(fourth.range.subagentCount, 2)
  assert.deepEqual(fourth.unavailable, [])
})

test('concurrent reports for one root share one tail fold', async () => {
  const root = liveSession(header('root-race'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
  ])
  let release
  const gate = new Promise(resolve => { release = resolve })
  const original = root.readEvents.bind(root)
  root.readEvents = async (from, to) => {
    await gate
    return original(from, to)
  }
  const host = makeHost({ live: [root] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })

  const pending = [
    tracker.report('root-race'),
    tracker.report('root-race'),
  ]
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  const [left, right] = await Promise.all(pending)
  for (const report of [left, right]) {
    assert.equal(report.totals.totalTokens, 15)
    assert.equal(report.totals.calls, 1)
  }
  assert.deepEqual(root.reads, [[0, 2]])
  clock.advance(100)
  const later = await tracker.report('root-race')
  assert.equal(later.totals.totalTokens, 15)
  assert.deepEqual(root.reads, [[0, 2]])
})

test('concurrent reports for overlapping trees serialize each shared session read', async () => {
  const shared = liveSession(header('shared-child', { origin: 'subagent', parentSession: 'root-a' }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 20, outputTokens: 10 }, { provider: 'p', model: 'm' }),
  ])
  const parent = liveSession(header('root-a'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'shared-child', 'fixer'),
  ])
  let release
  const gate = new Promise(resolve => { release = resolve })
  const original = shared.readEvents.bind(shared)
  shared.readEvents = async (from, to) => {
    await gate
    return original(from, to)
  }
  const host = makeHost({ live: [parent, shared] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })

  const pending = [
    tracker.report('root-a'),
    tracker.report('shared-child'),
  ]
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  const [parentReport, childReport] = await Promise.all(pending)
  assert.equal(parentReport.totals.totalTokens, 45)
  assert.equal(childReport.totals.totalTokens, 30)
  assert.equal(childReport.rootTotals.totalTokens, 30)
  // The shared session is read exactly once even though both reports needed it.
  assert.deepEqual(shared.reads, [[0, 2]])
})

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

const reachTurn = () => new Promise(resolve => setImmediate(resolve))

test('aborting a queued report settles before the active report, without letting another report overtake it', { timeout: 5000 }, async () => {
  const root = liveSession(header('root-queued-abort'), [])
  const release = deferred()
  const host = makeHost({ live: [root], walkerEntries: async () => {
    if (host.calls.listDescendants === 1) await release.promise
    return []
  } })
  const tracker = createUsageTracker(host.ctx)
  const first = tracker.report(root.id)
  await reachTurn()
  const started = host.calls.listDescendants
  const controller = new AbortController()
  let cancelledBeforeRelease = false
  const cancelled = tracker.report(root.id, { signal: controller.signal }).catch(error => {
    cancelledBeforeRelease = true
    return error
  })
  controller.abort()
  const third = tracker.report(root.id)
  await reachTurn()
  const before = { cancelledBeforeRelease, traversals: host.calls.listDescendants }
  release.resolve()
  const [firstReport, error, thirdReport] = await Promise.all([first, cancelled, third])
  assert.equal(started, 1)
  assert.deepEqual(before, { cancelledBeforeRelease: true, traversals: 1 })
  assert.equal(error.name, 'AbortError')
  assert.equal(firstReport.dataVersion, thirdReport.dataVersion)
  assert.equal(host.calls.listDescendants, 2)
})

test('abandoned legacy cold reads retain real tracker capacity and the session lock until they settle', { timeout: 5000 }, async () => {
  const cap = 8
  const roots = Array.from({ length: cap + 1 }, (_, index) => coldRecord(header(`legacy-${index}`), [
    requestHeader(0, { provider: 'p', model: 'm' }),
    assistantMessage(1, { inputTokens: 1, outputTokens: 1 }),
  ]))
  // Reporting the child directly must share the same lock as a parent report.
  const parent = liveSession(header('legacy-parent'), [catalog(0, 'legacy-0', 'fixer')])
  Object.assign(roots[0].header, { origin: 'subagent', parentSession: parent.id })
  const host = makeHost({ live: [parent], cold: roots, walkerEntries: [] })
  const original = host.ctx.sessionQuery.readSession
  const release = deferred()
  const activeById = new Map()
  let active = 0
  let peak = 0
  let sharedPeak = 0
  let extraArgs = false
  host.ctx.sessionQuery.readSession = async function (id) {
    extraArgs ||= arguments.length !== 1
    active += 1
    peak = Math.max(peak, active)
    const sessionsReads = (activeById.get(id) ?? 0) + 1
    activeById.set(id, sessionsReads)
    if (id === 'legacy-0') sharedPeak = Math.max(sharedPeak, sessionsReads)
    try {
      const snapshot = await original(id)
      await release.promise
      return snapshot
    } finally {
      active -= 1
      activeById.set(id, sessionsReads - 1)
    }
  }

  const tracker = createUsageTracker(host.ctx)
  const controllers = roots.slice(0, cap).map(() => new AbortController())
  let cancelled = 0
  const abandoned = controllers.map((controller, index) => tracker.report(roots[index].header.id, { signal: controller.signal }).catch(error => {
    cancelled += 1
    return error
  }))
  await reachTurn()
  const started = active
  const queuedOther = tracker.report(roots[cap].header.id)
  for (const controller of controllers) controller.abort()
  roots[0].events = [roots[0].events[0], assistantMessage(1, { inputTokens: 7, outputTokens: 1 })]
  const sharedLater = tracker.report(parent.id)
  await reachTurn()
  const before = { cancelled, active, calls: host.calls.readSession }
  release.resolve()
  const [errors, otherReport, sharedReport] = await Promise.all([Promise.all(abandoned), queuedOther, sharedLater])
  assert.equal(started, cap)
  assert.deepEqual(before, { cancelled: cap, active: cap, calls: cap })
  assert.equal(peak, cap)
  assert.equal(sharedPeak, 1)
  assert.equal(extraArgs, false)
  for (const error of errors) assert.equal(error.name, 'AbortError')
  assert.equal(otherReport.totals.totalTokens, 2)
  assert.equal(sharedReport.totals.totalTokens, 8)
  assert.equal(host.readCounts.get('legacy-0'), 2)
})

test('cold observations receive request cancellation, omit projections and dispose even after a late return', { timeout: 5000 }, async () => {
  const cold = coldRecord(header('cold-observe-abort'), [
    requestHeader(0, { provider: 'p', model: 'm' }),
    assistantMessage(1, { inputTokens: 2, outputTokens: 1 }),
  ])
  const host = makeHost({ cold: [cold], walkerEntries: [] })
  const calls = []
  const late = deferred()
  const disposals = []
  host.ctx.sessionQuery.observeSession = async (id, options) => {
    calls.push({ id, options })
    const attempt = calls.length
    const snapshot = {
      header: cold.header,
      inheritedEventCount: cold.inheritedEventCount,
      events: cold.events,
      dispose() { disposals.push(attempt) },
    }
    if (attempt === 1) {
      // The host makes a lease available shortly after the abort. It must
      // still be released without folding/committing the abandoned snapshot.
      await late.promise
    }
    return snapshot
  }
  const tracker = createUsageTracker(host.ctx)
  const controller = new AbortController()
  let cancelledBeforeDisposal = false
  const pending = tracker.report(cold.header.id, { signal: controller.signal }).catch(error => {
    cancelledBeforeDisposal = disposals.length === 0
    return error
  })
  await reachTurn()
  const started = [...calls]
  controller.abort()
  cold.events = [cold.events[0], assistantMessage(1, { inputTokens: 9, outputTokens: 1 })]
  const later = tracker.report(cold.header.id)
  await reachTurn()
  const before = { cancelledBeforeDisposal, attempts: calls.length }
  late.resolve()
  const [error, report] = await Promise.all([pending, later])
  assert.deepEqual(started, [{ id: cold.header.id, options: { projectionMode: 'none', signal: controller.signal } }])
  assert.deepEqual(before, { cancelledBeforeDisposal: true, attempts: 1 })
  assert.equal(error.name, 'AbortError')
  assert.equal(report.totals.totalTokens, 10)
  assert.equal(host.calls.readSession, 0)
  assert.deepEqual(disposals, [1, 2])
})

test('a signal-aware cold observer stops on abort and later refresh can load normally', { timeout: 5000 }, async () => {
  const cold = coldRecord(header('cold-observe-signal'), [])
  const host = makeHost({ cold: [cold], walkerEntries: [] })
  const observing = deferred()
  let hostCancelled = false
  host.ctx.sessionQuery.observeSession = async (id, { signal }) => {
    if (signal === undefined) return { header: cold.header, events: cold.events, dispose() {} }
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        hostCancelled = true
        reject(signal.reason)
      }, { once: true })
      observing.resolve()
    })
  }
  const tracker = createUsageTracker(host.ctx)
  const controller = new AbortController()
  const pending = tracker.report(cold.header.id, { signal: controller.signal })
  const rejection = assert.rejects(pending, { name: 'AbortError' })
  await observing.promise
  controller.abort()
  await rejection
  assert.equal(hostCancelled, true)
  assert.equal((await tracker.report(cold.header.id, { refresh: true })).range.sessionCount, 1)
  assert.equal(host.calls.readSession, 0)
})

test('a late observation releases its lease and cannot repopulate a disposed tracker', { timeout: 5000 }, async () => {
  const cold = coldRecord(header('cold-disposed'), [
    requestHeader(0, { provider: 'p', model: 'm' }),
    assistantMessage(1, { inputTokens: 3, outputTokens: 1 }),
  ])
  const host = makeHost({ cold: [cold], walkerEntries: [] })
  const late = deferred()
  let attempts = 0
  let disposals = 0
  host.ctx.sessionQuery.observeSession = async () => {
    attempts += 1
    const events = cold.events
    if (attempts === 1) await late.promise
    return { header: cold.header, events, dispose() { disposals += 1 } }
  }
  const tracker = createUsageTracker(host.ctx)
  const pending = tracker.report(cold.header.id)
  await reachTurn()
  const started = attempts
  tracker.dispose()
  late.resolve()
  const first = await pending
  cold.events = [cold.events[0], assistantMessage(1, { inputTokens: 5, outputTokens: 1 })]
  const second = await tracker.report(cold.header.id)
  assert.equal(started, 1)
  assert.equal(first.totals.totalTokens, 4)
  assert.equal(second.totals.totalTokens, 6)
  assert.equal(attempts, 2)
  assert.equal(disposals, 2)
})

test('parallel reads merge in walk order and never open unverified or blocked descendants', { timeout: 5000 }, async () => {
  const build = () => {
    const root = liveSession(header('bounded-root'), [])
    const walkerEntries = []
    const add = (id, parentId, inputTokens = 0) => {
      walkerEntries.push({ kind: 'child', id, parentId, name: 'fixer', mode: 'continuable' })
      return coldRecord(header(id, { origin: 'subagent', parentSession: parentId }), [
        requestHeader(0, { provider: 'p', model: 'm' }),
        assistantMessage(1, { inputTokens, outputTokens: 0 }),
      ])
    }
    // A different merge order changes the numerical sum despite equal calls.
    const siblings = Array.from({ length: 10 }, (_, i) => add(`sibling-${i}`, root.id, i === 0 ? 2 ** 53 : i < 3 ? 1 : 0))
    const wronglyOpened = add('mismatch', root.id)
    const neverBelowMismatch = add('under-mismatch', 'mismatch')
    const trustedParent = add('trusted-parent', root.id)
    const trustedGrand = add('trusted-grand', 'trusted-parent')
    const untrusted = add('untrusted-stat', root.id)
    const side = add('side', root.id)
    side.header.origin = 'side'
    const host = makeHost({ live: [root], walkerEntries, cold: [
      ...siblings, wronglyOpened, neverBelowMismatch, trustedParent, trustedGrand, untrusted, side,
    ] })
    const read = host.ctx.sessionQuery.readSession
    host.ctx.sessionQuery.readSession = async id => {
      const snapshot = await read(id)
      if (id === 'mismatch') return { ...snapshot, session: { ...snapshot.session, origin: 'side' } }
      return snapshot
    }
    const stat = host.ctx.sessionPersistence.stat
    const statIds = []
    host.ctx.sessionPersistence.stat = async id => {
      statIds.push(id)
      if (id === 'untrusted-stat') throw new Error('stat not trusted')
      return stat(id)
    }
    return { root, host, statIds }
  }

  const reference = build()
  const first = await createUsageTracker(reference.host.ctx, { now: () => T0 }).report(reference.root.id)
  const { root, host, statIds } = build()
  const gates = Array.from({ length: 8 }, deferred)
  const parentGate = deferred()
  const read = host.ctx.sessionQuery.readSession
  const readIds = []
  const finished = []
  host.ctx.sessionQuery.readSession = async id => {
    readIds.push(id)
    const snapshot = await read(id)
    if (id.startsWith('sibling-')) await gates[Number(id.slice(8))]?.promise
    if (id === 'trusted-parent') await parentGate.promise
    finished.push(id)
    return snapshot
  }
  const pending = createUsageTracker(host.ctx, { now: () => T0 }).report(root.id)
  await reachTurn()
  const firstStarts = [...readIds]
  for (let i = gates.length - 1; i >= 0; i -= 1) {
    gates[i].resolve()
    await reachTurn()
  }
  const grandBlocked = readIds.includes('trusted-parent') && !statIds.includes('trusted-grand')
  parentGate.resolve()
  const concurrent = await pending
  assert.deepEqual(firstStarts, gates.map((_, i) => `sibling-${i}`))
  assert.deepEqual(finished.slice(0, gates.length), [...firstStarts].reverse())
  assert.equal(grandBlocked, true)
  assert.deepEqual(concurrent, first)
  assert.equal(concurrent.totals.inputTokens, 2 ** 53)
  assert.equal(concurrent.range.sessionCount, 13)
  assert.equal(concurrent.range.excludedNonSubagentCount, 2)
  assert.deepEqual(concurrent.unavailable.map(row => [row.sessionId, row.reason]), [['untrusted-stat', 'unreadable']])
  for (const id of ['side', 'untrusted-stat', 'under-mismatch']) assert.equal(readIds.includes(id), false, id)
  assert.equal(statIds.includes('under-mismatch'), false)
  assert.equal(readIds.includes('trusted-grand'), true)
})

test('an aborted live read does not advance the cursor or pollute totals', async () => {
  const root = liveSession(header('root-abort'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 4, outputTokens: 2 }, { provider: 'p', model: 'm' }),
  ])
  const host = makeHost({ live: [root] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })
  const controller = new AbortController()
  const original = root.readEvents.bind(root)
  root.readEvents = async (from, to) => {
    const result = await original(from, to)
    controller.abort()
    return result
  }

  await assert.rejects(
    () => tracker.report('root-abort', { signal: controller.signal }),
    error => error.name === 'AbortError',
  )
  assert.deepEqual(root.reads, [[0, 2]])

  const report = await tracker.report('root-abort')
  assert.equal(report.totals.calls, 1)
  assert.equal(report.totals.totalTokens, 6)
  assert.deepEqual(root.reads, [[0, 2], [0, 2]])
})

test('a failed child read stays listed and a retry folds the child exactly once', async () => {
  const root = liveSession(header('root-child-fail'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 5, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'child-a', 'fixer'),
  ])
  const child = liveSession(header('child-a', { origin: 'subagent', parentSession: 'root-child-fail' }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 3, outputTokens: 2 }, { provider: 'p', model: 'm' }),
  ])
  child.failRead = new Error('transient read failure')
  const host = makeHost({ live: [root, child] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })

  const failed = await tracker.report('root-child-fail')
  assert.equal(failed.totals.totalTokens, 10)
  assert.deepEqual(failed.unavailable.map(row => [row.sessionId, row.reason]), [['child-a', 'unreadable']])
  assert.ok(failed.warnings.includes('SESSION_UNREADABLE'))
  assert.deepEqual(child.reads, [[0, 2]])

  child.failRead = undefined
  clock.advance(100)
  const recovered = await tracker.report('root-child-fail')
  assert.equal(recovered.totals.totalTokens, 15)
  assert.deepEqual(recovered.unavailable, [])
  assert.deepEqual(child.reads, [[0, 2], [0, 2]])
  assert.deepEqual(root.reads, [[0, 3]])
})

test('a reset session identity replaces state; a shortened log resets and is not double counted', async () => {
  const firstHeader = header('root-reset', { createdAt: T0 })
  const first = liveSession(firstHeader, [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
  ])
  const host = makeHost({ live: [first] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })
  assert.equal((await tracker.report('root-reset')).totals.totalTokens, 15)

  const replacement = liveSession(header('root-reset', { createdAt: T0 + 5_000 }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
    assistantMessage(1, { inputTokens: 100, outputTokens: 50 }, { provider: 'p', model: 'm' }),
  ])
  host.liveSessions.set('root-reset', replacement)
  clock.advance(100)
  const replaced = await tracker.report('root-reset')
  assert.equal(replaced.totals.totalTokens, 150)
  assert.equal(replaced.totals.calls, 1)
  assert.deepEqual(replaced.byEffort.map(row => [row.label, row.totalTokens]), [['low', 150]])

  // Grow the cursor once so the following shortened log really falls behind it.
  replacement.events.push(assistantMessage(2, { inputTokens: 2, outputTokens: 0 }, { provider: 'p', model: 'm' }))
  clock.advance(100)
  assert.equal((await tracker.report('root-reset')).totals.totalTokens, 152)

  // Same header, but the log is now shorter than the stored cursor.
  const shorter = liveSession(header('root-reset', { createdAt: T0 + 5_000 }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
    assistantMessage(1, { inputTokens: 1, outputTokens: 1 }, { provider: 'p', model: 'm' }),
  ])
  host.liveSessions.set('root-reset', shorter)
  clock.advance(100)
  const shortened = await tracker.report('root-reset')
  assert.equal(shortened.totals.totalTokens, 2)
  assert.equal(shortened.totals.calls, 1)
  assert.deepEqual(shorter.reads, [[0, 2]])
})

// ---------------------------------------------------------------------------
// Slice 2: cold TTL, refresh bypass, live tail, cache bounds
// ---------------------------------------------------------------------------

test('only cold sessions use the 15s TTL; revision reuse, refresh bypass and live tails', async () => {
  assert.equal(USAGE_REPORT_TTL_MS, 15_000)
  const root = coldRecord(header('root-cold'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'child-a', 'fixer'),
  ])
  const child = coldRecord(header('child-a', { origin: 'subagent', parentSession: 'root-cold' }), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 20, outputTokens: 10 }, { provider: 'p', model: 'm' }),
  ])
  root.revision = 'rev-1'
  child.revision = 'rev-1'
  const host = makeHost({ cold: [root, child] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })

  const first = await tracker.report('root-cold')
  assert.equal(first.totals.totalTokens, 45)
  assert.equal(host.readCounts.get('root-cold'), 1)
  assert.equal(host.readCounts.get('child-a'), 1)

  clock.advance(14_999)
  const cached = await tracker.report('root-cold')
  assert.equal(cached.totals.totalTokens, 45)
  assert.equal(host.readCounts.get('root-cold'), 1)
  assert.equal(host.readCounts.get('child-a'), 1)

  const refreshed = await tracker.report('root-cold', { refresh: true })
  assert.equal(refreshed.totals.totalTokens, 45)
  assert.equal(host.readCounts.get('root-cold'), 2)
  assert.equal(host.readCounts.get('child-a'), 2)

  // Past the TTL, the same durable revision and header identity prove the log
  // unchanged: reuse the cached fold and refresh checkedAt without readSession.
  clock.advance(USAGE_REPORT_TTL_MS)
  const reused = await tracker.report('root-cold')
  assert.equal(reused.totals.totalTokens, 45)
  assert.equal(host.readCounts.get('root-cold'), 2)
  assert.equal(host.readCounts.get('child-a'), 2)
  // Reuse moved checkedAt forward, so the next report inside the new TTL also
  // stays cached without reading either cold log.
  clock.advance(USAGE_REPORT_TTL_MS - 1)
  const reusedAgain = await tracker.report('root-cold')
  assert.equal(reusedAgain.totals.totalTokens, 45)
  assert.equal(host.readCounts.get('root-cold'), 2)
  assert.equal(host.readCounts.get('child-a'), 2)

  // A changed durable revision re-reads only that session; the unchanged cold
  // child keeps reusing its state.
  root.events.push(assistantMessage(3, { inputTokens: 10, outputTokens: 10 }, { provider: 'p', model: 'm' }))
  root.revision = 'rev-2'
  clock.advance(1)
  const changed = await tracker.report('root-cold')
  assert.equal(changed.totals.totalTokens, 65)
  assert.equal(host.readCounts.get('root-cold'), 3)
  assert.equal(host.readCounts.get('child-a'), 2)

  // Explicit refresh still bypasses both TTL and revision reuse.
  const forced = await tracker.report('root-cold', { refresh: true })
  assert.equal(forced.totals.totalTokens, 65)
  assert.equal(host.readCounts.get('root-cold'), 4)
  assert.equal(host.readCounts.get('child-a'), 3)

  child.events.push(assistantMessage(2, { inputTokens: 1, outputTokens: 1 }, { provider: 'p', model: 'm' }))
  clock.advance(100)
  const grown = await tracker.report('root-cold', { refresh: true })
  assert.equal(grown.totals.totalTokens, 67)
  assert.equal(host.readCounts.get('root-cold'), 5)
  assert.equal(host.readCounts.get('child-a'), 4)

  // A cold session resumed live keeps its cursor: only the appended tail is read.
  const liveChild = liveSession(header('child-a', { origin: 'subagent', parentSession: 'root-cold' }), [
    ...child.events,
    assistantMessage(3, { inputTokens: 2, outputTokens: 0 }, { provider: 'p', model: 'm' }),
  ])
  host.liveSessions.set('child-a', liveChild)
  clock.advance(100)
  const resumed = await tracker.report('root-cold')
  assert.equal(resumed.totals.totalTokens, 69)
  assert.deepEqual(liveChild.reads, [[3, 4]])
  assert.equal(host.readCounts.get('root-cold'), 5)
  assert.equal(host.readCounts.get('child-a'), 4)
})

test('cold revision reuse requires a matching identity and valid stat revision', async () => {
  const fixture = () => {
    const root = coldRecord(header('root-revidence'), [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
      catalog(2, 'child-revidence', 'fixer'),
    ])
    const child = coldRecord(header('child-revidence', { origin: 'subagent', parentSession: 'root-revidence' }), [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 20, outputTokens: 10 }, { provider: 'p', model: 'm' }),
    ])
    return { root, child, host: makeHost({ cold: [root, child] }) }
  }

  // Header identity changes make the old revision token unusable even when the
  // revision string is unchanged: only that session is fully re-read.
  {
    const { root, host } = fixture()
    const clock = makeClock()
    const tracker = createUsageTracker(host.ctx, { now: clock.now })
    assert.equal((await tracker.report('root-revidence')).totals.totalTokens, 45)
    root.header.createdAt = T0 + 9_999
    clock.advance(USAGE_REPORT_TTL_MS)
    const report = await tracker.report('root-revidence')
    assert.equal(report.totals.totalTokens, 45)
    assert.equal(host.readCounts.get('root-revidence'), 2)
    assert.equal(host.readCounts.get('child-revidence'), 1)
  }

  // A stat that no longer exposes a usable revision cannot prove the cached
  // cold log unchanged: that session falls back to a full read while an
  // unaffected sibling still reuses its revision.
  {
    const { host } = fixture()
    const clock = makeClock()
    const tracker = createUsageTracker(host.ctx, { now: clock.now })
    assert.equal((await tracker.report('root-revidence')).totals.totalTokens, 45)
    const stat = host.ctx.sessionPersistence.stat
    host.ctx.sessionPersistence.stat = async id => {
      const snapshot = await stat(id)
      if (id !== 'child-revidence') return snapshot
      const { revision: _revision, ...withoutRevision } = snapshot
      return withoutRevision
    }
    clock.advance(USAGE_REPORT_TTL_MS)
    const report = await tracker.report('root-revidence')
    assert.equal(report.totals.totalTokens, 45)
    assert.equal(host.readCounts.get('root-revidence'), 1)
    assert.equal(host.readCounts.get('child-revidence'), 2)
    assert.deepEqual(report.warnings, [])
  }

  // No usable revision (omitted, empty or non-string) means no reuse proof.
  for (const revision of [null, undefined, '', 42]) {
    const { root, child, host } = fixture()
    root.revision = revision
    child.revision = revision
    const clock = makeClock()
    const tracker = createUsageTracker(host.ctx, { now: clock.now })
    assert.equal((await tracker.report('root-revidence')).totals.totalTokens, 45)
    clock.advance(USAGE_REPORT_TTL_MS)
    const report = await tracker.report('root-revidence')
    assert.equal(report.totals.totalTokens, 45)
    assert.equal(host.readCounts.get('root-revidence'), 2)
    assert.equal(host.readCounts.get('child-revidence'), 2)
  }

  // A live read clears the cold revision token: after the session becomes cold
  // again, an unchanged durable revision must still force a full cold read.
  {
    const { root, child, host } = fixture()
    const clock = makeClock()
    const tracker = createUsageTracker(host.ctx, { now: clock.now })
    assert.equal((await tracker.report('root-revidence')).totals.totalTokens, 45)
    host.liveSessions.set('child-revidence', liveSession(child.header, child.events))
    clock.advance(100)
    assert.equal((await tracker.report('root-revidence')).totals.totalTokens, 45)
    assert.equal(host.readCounts.get('child-revidence'), 1)
    host.liveSessions.delete('child-revidence')
    clock.advance(USAGE_REPORT_TTL_MS)
    const report = await tracker.report('root-revidence')
    assert.equal(report.totals.totalTokens, 45)
    // The root's revision is still unchanged, while the child's live read
    // invalidated its cold revision proof.
    assert.equal(host.readCounts.get('root-revidence'), 1)
    assert.equal(host.readCounts.get('child-revidence'), 2)
  }
})

test('the session-state cache is bounded and eviction only forces a recompute', async () => {
  const cold = ['root-a', 'root-b', 'root-c'].map((id, index) => coldRecord(header(id), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10 + index, outputTokens: 5 }, { provider: 'p', model: 'm' }),
  ]))
  const host = makeHost({ cold })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now, maxSessions: 2 })

  await tracker.report('root-a')
  await tracker.report('root-b')
  await tracker.report('root-c')
  assert.equal(host.readCounts.get('root-a'), 1)
  assert.equal(host.readCounts.get('root-b'), 1)
  assert.equal(host.readCounts.get('root-c'), 1)

  clock.advance(100)
  const again = await tracker.report('root-a')
  assert.equal(again.totals.totalTokens, 15)
  assert.equal(host.readCounts.get('root-a'), 2)
  assert.equal(host.readCounts.get('root-b'), 1)
  assert.equal(host.readCounts.get('root-c'), 1)
})

// ---------------------------------------------------------------------------
// Slice 3: missing classifications, external logs, exclusions, tree changes
// ---------------------------------------------------------------------------

test('missing classification lists external/missing/unreadable rows without reading excluded logs', async () => {
  const rootHeader = header('root-gaps')
  const rootEvents = [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'child-ext', 'remote', 'Remote worker', 'external'),
    catalog(3, 'child-missing', 'missing', 'Missing worker'),
    catalog(4, 'child-unreadable', 'broken', 'Broken worker'),
    catalog(5, 'child-fork', 'fork', 'Fork worker'),
    catalog(6, 'child-ok', 'fixer', 'Fixer worker'),
  ]
  const root = coldRecord(rootHeader, rootEvents)
  const okHeader = header('child-ok', { origin: 'subagent', parentSession: 'root-gaps' })
  const ok = coldRecord(okHeader, [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 20, outputTokens: 10 }, { provider: 'p', model: 'm' }),
  ])
  const unreadableHeader = header('child-unreadable', { origin: 'subagent', parentSession: 'root-gaps' })
  const unreadable = coldRecord(unreadableHeader, [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 90, outputTokens: 90 }, { provider: 'p', model: 'm' }),
  ])
  unreadable.fail = true
  const forkHeader = header('child-fork', { origin: 'rewind', parentSession: 'root-gaps', isSeeded: true })
  const fork = coldRecord(forkHeader, [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 900, outputTokens: 900 }, { provider: 'p', model: 'm' }),
  ])

  const walkerEntries = [
    { kind: 'child', id: 'child-ok', parentId: 'root-gaps', depth: 1, mode: 'continuable', name: 'fixer' },
    { kind: 'child', id: 'child-ext', parentId: 'root-gaps', depth: 1, mode: 'external', name: 'remote', label: 'Remote worker' },
    { kind: 'diagnostic', id: 'child-missing', parentId: 'root-gaps', depth: 1, reason: 'unavailable' },
    { kind: 'diagnostic', id: 'child-unreadable', parentId: 'root-gaps', depth: 1, reason: 'corrupt' },
    { kind: 'child', id: 'child-fork', parentId: 'root-gaps', depth: 1, mode: 'continuable', name: 'fork' },
  ]
  const expectedUnavailable = [
    { sessionId: 'child-ext', parentSessionId: 'root-gaps', name: 'remote', label: 'Remote worker', mode: 'external', reason: 'external' },
    { sessionId: 'child-missing', parentSessionId: 'root-gaps', name: 'missing', label: 'Missing worker', mode: 'continuable', reason: 'missing-log' },
    { sessionId: 'child-unreadable', parentSessionId: 'root-gaps', name: 'broken', label: 'Broken worker', mode: 'continuable', reason: 'unreadable' },
  ]

  const withWalker = makeHost({ cold: [root, ok, unreadable, fork], walkerEntries })
  const walkerReport = await createUsageTracker(withWalker.ctx, { now: () => T0 }).report('root-gaps')
  assert.equal(walkerReport.totals.totalTokens, 45)
  assert.equal(walkerReport.totals.calls, 2)
  assert.deepEqual(walkerReport.unavailable, expectedUnavailable)
  assert.deepEqual(walkerReport.byAgent.map(row => [row.label, row.totalTokens]), [['fixer', 30], ['main', 15]])
  assert.equal(walkerReport.range.sessionCount, 2)
  assert.equal(walkerReport.range.subagentCount, 1)
  assert.equal(walkerReport.range.excludedNonSubagentCount, 1)
  assert.ok(walkerReport.warnings.includes('SESSION_UNREADABLE'))
  // The walker path never enumerates the corpus, and no excluded/external log
  // was opened by the tracker.
  assert.equal(withWalker.calls.listSessions, 0)
  assert.equal(withWalker.readCounts.get('root-gaps'), 1)
  assert.equal(withWalker.readCounts.get('child-ok'), 1)
  assert.equal(withWalker.readCounts.get('child-unreadable'), 1)
  assert.equal(withWalker.readCounts.get('child-fork'), undefined)
  assert.equal(withWalker.readCounts.get('child-missing'), undefined)
  assert.equal(withWalker.readCounts.get('child-ext'), undefined)

  // The fallback header path produces the same report and likewise never
  // reads the excluded fork log.
  const fallback = makeHost({ cold: [root, ok, unreadable, fork] })
  const fallbackReport = await createUsageTracker(fallback.ctx, { now: () => T0 }).report('root-gaps')
  assert.deepEqual(fallbackReport, walkerReport)
  assert.equal(fallback.readCounts.get('child-fork'), undefined)
  assert.equal(fallback.readCounts.get('child-missing'), undefined)
  assert.equal(fallback.readCounts.get('child-ext'), undefined)
})

test('a candidate without a trusted header is unreadable and its log is never opened', async () => {
  const root = liveSession(header('root-untrusted'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 5, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'child-ghost', 'ghost'),
    catalog(3, 'child-mismatch', 'mismatch'),
    catalog(4, 'child-noid', 'noid'),
    catalog(5, 'child-ok', 'fixer'),
    catalog(6, 'child-live-side', 'live-side'),
  ])
  const childEvents = (inputTokens, outputTokens) => [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens, outputTokens }, { provider: 'p', model: 'm' }),
  ]
  const ghost = coldRecord(
    header('child-ghost', { origin: 'subagent', parentSession: 'root-untrusted' }),
    childEvents(20, 10),
  )
  const mismatch = coldRecord(
    header('child-mismatch', { origin: 'side', parentSession: 'root-untrusted' }),
    childEvents(90, 90),
  )
  const noid = coldRecord(
    header('child-noid', { origin: 'side', parentSession: 'root-untrusted' }),
    childEvents(80, 80),
  )
  const ok = coldRecord(
    header('child-ok', { origin: 'subagent', parentSession: 'root-untrusted' }),
    childEvents(10, 10),
  )
  const liveSide = liveSession(
    header('child-live-side', { origin: 'side', parentSession: 'root-untrusted' }),
    childEvents(70, 70),
  )
  const host = makeHost({
    live: [root, liveSide],
    cold: [ghost, mismatch, noid, ok],
    walkerEntries: [],
  })
  const defaultStat = host.ctx.sessionPersistence.stat
  host.ctx.sessionPersistence.stat = async id => {
    if (id === 'child-ghost') throw new Error('persistence stat failed')
    if (id === 'child-mismatch') {
      return {
        header: header('other-session', { origin: 'subagent', parentSession: 'root-untrusted' }),
        revision: 'r1',
      }
    }
    if (id === 'child-noid') {
      return { header: { version: 4, createdAt: T0, isSeeded: false }, revision: 'r1' }
    }
    return defaultStat(id)
  }

  const report = await createUsageTracker(host.ctx).report('root-untrusted')
  // Even a record that looks like a real child is not opened when no trusted
  // header can confirm it; stat errors, wrong ids and missing ids all classify
  // as unreadable without touching the log.
  assert.equal(report.totals.totalTokens, 30)
  assert.equal(report.totals.calls, 2)
  assert.deepEqual(report.unavailable, [
    { sessionId: 'child-ghost', parentSessionId: 'root-untrusted', name: 'ghost', label: 'ghost label', mode: 'continuable', reason: 'unreadable' },
    { sessionId: 'child-mismatch', parentSessionId: 'root-untrusted', name: 'mismatch', label: 'mismatch label', mode: 'continuable', reason: 'unreadable' },
    { sessionId: 'child-noid', parentSessionId: 'root-untrusted', name: 'noid', label: 'noid label', mode: 'continuable', reason: 'unreadable' },
  ])
  assert.equal(report.range.excludedNonSubagentCount, 1)
  assert.deepEqual(report.byAgent.map(row => [row.label, row.totalTokens]), [['fixer', 20], ['main', 10]])
  assert.ok(report.warnings.includes('SESSION_UNREADABLE'))
  assert.equal(host.readCounts.get('child-ghost'), undefined)
  assert.equal(host.readCounts.get('child-mismatch'), undefined)
  assert.equal(host.readCounts.get('child-noid'), undefined)
  assert.equal(host.readCounts.get('child-ok'), 1)
  assert.deepEqual(liveSide.reads, [])
  // Only the root (live) and child-ok (cold, trusted header) were opened.
  assert.deepEqual(root.reads, [[0, 7]])
  assert.equal(host.calls.readSession, 1)
  // The stat service exists, so no whole-corpus header listing was needed.
  assert.equal(host.calls.listSessions, 0)
})

test('without a stat service, read-only headers still authorize inclusion and block pseudo-links', async () => {
  const root = liveSession(header('root-no-stat'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 5, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'child-ok', 'fixer'),
    catalog(3, 'child-side', 'side-link'),
    catalog(4, 'child-missing', 'missing-link'),
  ])
  const ok = coldRecord(
    header('child-ok', { origin: 'subagent', parentSession: 'root-no-stat' }),
    [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 10, outputTokens: 10 }, { provider: 'p', model: 'm' }),
    ],
  )
  const side = coldRecord(
    header('child-side', { origin: 'side', parentSession: 'root-no-stat' }),
    [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
      assistantMessage(1, { inputTokens: 90, outputTokens: 90 }, { provider: 'p', model: 'm' }),
    ],
  )
  const host = makeHost({
    live: [root],
    cold: [ok, side],
    walkerEntries: [],
    persistence: false,
  })

  const report = await createUsageTracker(host.ctx).report('root-no-stat')
  assert.equal(report.totals.totalTokens, 30)
  assert.deepEqual(report.unavailable, [
    { sessionId: 'child-missing', parentSessionId: 'root-no-stat', name: 'missing-link', label: 'missing-link label', mode: 'continuable', reason: 'missing-log' },
  ])
  assert.equal(report.range.excludedNonSubagentCount, 1)
  assert.equal(host.calls.listSessions, 1)
  assert.equal(host.calls.list, 1)
  assert.equal(host.calls.readSession, 1)
  assert.deepEqual(root.reads, [[0, 5]])
  assert.equal(host.readCounts.get('child-ok'), 1)
  assert.equal(host.readCounts.get('child-side'), undefined)
  assert.equal(host.readCounts.get('child-missing'), undefined)
})

test('fallback header discovery indexes children by parent once across nested descendants', async () => {
  const usageEvents = (inputTokens, outputTokens) => [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens, outputTokens }, { provider: 'p', model: 'm' }),
  ]
  const root = liveSession(header('root-index'), [
    ...usageEvents(5, 5),
    catalog(2, 'child-a', 'fixer'),
    catalog(3, 'child-b', 'explorer'),
    catalog(4, 'side-branch', 'spy'),
  ])
  const childA = coldRecord(
    header('child-a', { origin: 'subagent', parentSession: 'root-index' }),
    [
      ...usageEvents(10, 10),
      catalog(2, 'grand-a', 'explorer'),
    ],
  )
  const grandA = coldRecord(
    header('grand-a', { origin: 'subagent', parentSession: 'child-a' }),
    usageEvents(2, 1),
  )
  const childB = coldRecord(
    header('child-b', { origin: 'subagent', parentSession: 'root-index' }),
    usageEvents(3, 1),
  )
  const side = coldRecord(
    header('side-branch', { origin: 'side', parentSession: 'root-index' }),
    usageEvents(500, 500),
  )
  const unrelated = Array.from({ length: 100 }, (_, index) => coldRecord(
    header(`unrelated-${index}`, { origin: 'subagent', parentSession: `other-root-${index}` }),
    usageEvents(1000, 1000),
  ))
  const host = makeHost({
    live: [root],
    cold: [childA, grandA, childB, side, ...unrelated],
    persistence: false,
  })
  const tracker = createUsageTracker(host.ctx, { now: makeClock().now })
  const report = await tracker.report('root-index')

  assert.equal(report.totals.totalTokens, 37)
  assert.equal(report.totals.calls, 4)
  assert.deepEqual(report.byAgentType.map(row => [row.label, row.roleSource, row.totalTokens]), [
    ['explorer', 'derived', 7],
    ['fixer', 'derived', 20],
    ['main', 'registered', 10],
  ])
  assert.deepEqual(report.warnings, [])
  // One header listing/build and one live-header enrichment feed the whole
  // nested walk through the parent -> children index.
  assert.equal(host.calls.listSessions, 1)
  assert.equal(host.calls.list, 1)
  assert.deepEqual(root.reads, [[0, 5]])
  assert.equal(host.calls.readSession, 3)
  assert.equal(host.readCounts.get('child-a'), 1)
  assert.equal(host.readCounts.get('grand-a'), 1)
  assert.equal(host.readCounts.get('child-b'), 1)
  assert.equal(host.readCounts.get('side-branch'), undefined)
  assert.equal(host.readCounts.get('unrelated-0'), undefined)
  assert.equal(report.range.excludedNonSubagentCount, 1)
})

test('new children join the tree once and a child that stops being subagent is excluded', async () => {
  const root = liveSession(header('root-tree'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 5, outputTokens: 5 }, { provider: 'p', model: 'm' }),
    catalog(2, 'child-a', 'fixer'),
  ])
  const childHeader = header('child-a', { origin: 'subagent', parentSession: 'root-tree' })
  const child = coldRecord(childHeader, [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 20, outputTokens: 10 }, { provider: 'p', model: 'm' }),
  ])
  const host = makeHost({ live: [root], cold: [child] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })

  const first = await tracker.report('root-tree')
  assert.equal(first.totals.totalTokens, 40)
  assert.equal(first.range.sessionCount, 2)

  root.events.push(catalog(3, 'child-late', 'reviewer'))
  host.coldRecords.set('child-late', coldRecord(
    header('child-late', { origin: 'subagent', parentSession: 'root-tree' }),
    [
      requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
      assistantMessage(1, { inputTokens: 2, outputTokens: 3 }, { provider: 'p', model: 'm' }),
    ],
  ))
  clock.advance(100)
  const added = await tracker.report('root-tree')
  assert.equal(added.totals.totalTokens, 45)
  assert.deepEqual(added.byAgent.map(row => [row.label, row.totalTokens]), [
    ['fixer', 30],
    ['main', 10],
    ['reviewer', 5],
  ])

  // The same catalog child now identifies itself as a rewind branch: it is
  // excluded rather than read, and the previous state is not added.
  child.header.origin = 'rewind'
  clock.advance(100)
  const excluded = await tracker.report('root-tree', { refresh: true })
  assert.equal(excluded.totals.totalTokens, 15)
  assert.equal(excluded.range.excludedNonSubagentCount, 1)
  assert.equal(excluded.unavailable.length, 0)
  assert.equal(host.readCounts.get('child-a'), 1)

  // Restoring the real link includes the child's own log again, once.
  child.header.origin = 'subagent'
  clock.advance(100)
  const restored = await tracker.report('root-tree', { refresh: true })
  assert.equal(restored.totals.totalTokens, 45)
  assert.equal(host.readCounts.get('child-a'), 2)
})

// ---------------------------------------------------------------------------
// Slice 4: unreported assistant gaps, extended usage, reasoning, attribution
// ---------------------------------------------------------------------------

test('unreported assistant messages, embedded usage, attempts, extended events and model selection', async () => {
  const root = liveSession(header('root-shapes'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, undefined),
    assistantMessage(2, { inputTokens: 4, outputTokens: 1 }, { provider: 'p', model: 'm', viaStream: true }),
    assistantAttempt(3, { inputTokens: 0, outputTokens: 0 }),
    assistantAttempt(4, { inputTokens: 3, outputTokens: 2, reasoningTokens: 5 }),
    modelSelection(5, { provider: 'q', model: 'n', reasoningEffort: 'max' }),
    assistantMessage(6, { inputTokens: 2, outputTokens: 1 }, { provider: 'q', model: 'n' }),
    requestHeader(7, { provider: 'q', model: 'n', reasoningEffort: 'low' }),
    assistantMessage(8, { inputTokens: 1, outputTokens: 1 }, { provider: 'q', model: 'n' }),
    event(9, 'other/usage-event', {
      provider: 'p',
      model: 'm',
      reasoningEffort: 'low',
      usage: { inputTokens: 5, outputTokens: 5 },
    }),
    compaction(10, 'p', 'm', { inputTokens: 7, outputTokens: 3 }),
  ])
  const host = makeHost({ live: [root] })
  const tracker = createUsageTracker(host.ctx, { now: makeClock().now })
  const report = await tracker.report('root-shapes')

  assert.equal(report.totals.calls, 6)
  assert.equal(report.totals.totalTokens, 35)
  assert.equal(report.totals.reasoningTokens, 5)
  assert.equal(report.totals.reasoningReportedCalls, 1)
  assert.equal(report.totals.cacheHitRate, null)
  assert.equal(report.range.assistantWithoutUsage, 1)
  assert.equal(report.range.unattributedUsageCalls, 0)
  assert.equal(report.range.invalidUsageCalls, 0)
  assert.equal(report.range.assistantCalls, 3)
  assert.equal(report.range.attemptCalls, 1)
  assert.equal(report.range.compactionCalls, 1)
  assert.equal(report.range.otherCalls, 1)
  assert.equal(report.range.calls, 6)
  assert.deepEqual(report.byModel.map(row => [row.label, row.totalTokens, row.calls]), [
    ['p/m', 30, 4],
    ['q/n', 5, 2],
  ])
  assert.deepEqual(report.byEffort.map(row => [row.label, row.totalTokens, row.calls]), [
    ['default', 13, 2],
    ['high', 10, 2],
    ['low', 12, 2],
  ])
  // model/selection did not relabel the in-flight request: the q/n message at
  // seq 6 is grouped under the unrecorded effort instead of `max`.
  assert.equal(rows(report.byEffort).max, undefined)
  assert.equal(rows(report.byEffort).default.totalTokens, 13)
  assert.deepEqual(report.unavailable, [])
  assert.deepEqual(report.warnings, [])
})

// ---------------------------------------------------------------------------
// Slice 5: separate judge rows, independent of cold report caching
// ---------------------------------------------------------------------------

test('judge usage stays separate and updates while the cold session report is cached', async () => {
  const root = coldRecord(header('root-judge'), [
    requestHeader(0, { provider: 'p', model: 'm', reasoningEffort: 'high' }),
    assistantMessage(1, { inputTokens: 10, outputTokens: 5 }, { provider: 'p', model: 'm' }),
  ])
  const host = makeHost({ cold: [root] })
  const clock = makeClock()
  const tracker = createUsageTracker(host.ctx, { now: clock.now })
  tracker.onJudge({ sessionId: 'root-judge', provider: 'jp', model: 'jm', usage: { inputTokens: 30, outputTokens: 10 } })
  tracker.onJudge({ sessionId: 'root-judge', provider: 'jp', model: 'jm' })
  tracker.onJudge({ sessionId: 'side-1', provider: 'jp', model: 'hidden', usage: { inputTokens: 99, outputTokens: 1 } })

  const first = await tracker.report('root-judge')
  assert.equal(first.totals.totalTokens, 15)
  assert.deepEqual(first.judges.map(row => [row.label, row.totalTokens, row.calls, row.unreported]), [
    ['jp/jm', 40, 1, 1],
  ])

  clock.advance(100)
  tracker.onJudge({ sessionId: 'root-judge', provider: 'jp', model: 'jm', usage: { inputTokens: 5, outputTokens: 5 } })
  const second = await tracker.report('root-judge')
  assert.equal(second.totals.totalTokens, 15)
  assert.deepEqual(second.judges.map(row => [row.label, row.totalTokens, row.calls, row.unreported]), [
    ['jp/jm', 50, 2, 1],
  ])
  assert.equal(host.readCounts.get('root-judge'), 1)
})

// ---------------------------------------------------------------------------
// Original fixture: root 470 + subagent 402 = 872
// ---------------------------------------------------------------------------

function originalFixture() {
  const rootHeader = header('session-root', { createdAt: T0 })
  const rootEvents = [
    requestHeader(0, { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, 'initial'),
    assistantMessage(1, {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      reasoningTokens: 5,
      totalTokens: 999_999,
    }, { provider: 'p1', model: 'm1' }),
    catalog(2, 'child-a', 'alpha', 'Alpha reviewer'),
    catalog(3, 'child-idle', 'idle', 'Idle worker'),
    catalog(4, 'child-fork', 'fork', 'Fork worker'),
    catalog(5, 'child-ext', 'external', 'External worker', 'external'),
    catalog(6, 'child-missing', 'missing', 'Missing worker'),
    event(7, 'session/title', { title: 'Root title' }),
    event(8, 'assistant/message', {
      turn: 1,
      step: 9,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'raw-secret-root-message' }],
        source: { kind: 'model', provider: 'p1', model: 'm1' },
      },
      stream: [],
    }, { surfaceOp: 'append' }),
  ]

  const childAHeader = header('child-a', { origin: 'subagent', parentSession: 'session-root' })
  const childAEvents = [
    event(0, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Alpha reviewer' }),
    modelSelection(1, { provider: 'p2', model: 'm2' }),
    requestHeader(2, { provider: 'p2', model: 'm2', reasoningEffort: 'max' }, 'initial'),
    assistantMessage(3, {
      inputTokens: 200,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 7,
    }, { provider: 'p2', model: 'm2' }),
    compaction(4, 'p2', 'm2', { inputTokens: 50, outputTokens: 10, cacheReadTokens: 100 }),
    requestHeader(5, { provider: 'p3', model: 'm3', reasoningEffort: 'low' }),
    assistantAttempt(6, { inputTokens: 10, outputTokens: 2 }),
    assistantAttempt(7, { inputTokens: 0, outputTokens: 0 }),
    event(8, 'session/title', { title: 'Alpha session' }),
  ]

  const idleHeader = header('child-idle', { origin: 'subagent', parentSession: 'session-root' })
  const forkHeader = header('child-fork', { origin: 'rewind', parentSession: 'session-root', isSeeded: true })
  const sideHeader = header('child-side', { origin: 'side', parentSession: 'session-root', isSeeded: true })
  const sideChildHeader = header('grandchild-side', { origin: 'subagent', parentSession: 'child-side' })

  const root = coldRecord(rootHeader, rootEvents)
  const cold = [
    coldRecord(idleHeader, [
      event(0, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Idle worker' }),
    ]),
    coldRecord(forkHeader, [
      assistantMessage(0, { inputTokens: 999, outputTokens: 999 }, { provider: 'p9', model: 'm9' }),
      assistantMessage(2, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 5 }, { provider: 'p5', model: 'm5' }),
    ]),
    coldRecord(sideHeader, [
      assistantMessage(0, { inputTokens: 1000, outputTokens: 100 }, { provider: 'p6', model: 'm6' }),
      catalog(1, 'grandchild-side', 'nested', 'Nested side worker'),
    ]),
    coldRecord(sideChildHeader, [
      event(0, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'Nested side worker' }),
      assistantMessage(1, { inputTokens: 1000, outputTokens: 100 }, { provider: 'p7', model: 'm7' }),
    ]),
  ]
  const liveChild = liveSession(childAHeader, childAEvents)
  return { root, cold, liveChild, sideHeader }
}

test('the original 470 + 402 = 872 fixture survives cursor/tree accounting and leak checks', async () => {
  const fixture = originalFixture()
  const host = makeHost({ live: [fixture.liveChild], cold: [fixture.root, ...fixture.cold] })
  const tracker = createUsageTracker(host.ctx, { now: makeClock().now })
  const report = await tracker.report('session-root')

  assert.equal(report.rootTotals.totalTokens, 470)
  assert.equal(report.subagentTotals.totalTokens, 402)
  assert.equal(report.totals.totalTokens, 872)
  assert.equal(report.rootTotals.totalTokens + report.subagentTotals.totalTokens, 872)
  assert.equal(report.totals.cacheRead, 400)
  assert.equal(report.totals.reasoningTokens, 12)
  assert.equal(report.totals.reasoningReportedCalls, 2)
  assert.equal(report.totals.calls, 4)
  assert.equal(report.totals.cacheWrite, 50)
  assert.equal(report.totals.outputTokens, 62)
  assert.equal(report.totals.inputTokens, 360)
  assert.equal(report.totals.cacheHitRate, 400 / 800)

  assert.deepEqual(report.byModel.map(row => [row.label, row.calls, row.totalTokens]), [
    ['p1/m1', 1, 470],
    ['p2/m2', 2, 390],
    ['p3/m3', 1, 12],
  ])
  assert.deepEqual(report.byEffort.map(row => [row.label, row.calls, row.totalTokens]), [
    ['default', 1, 160],
    ['high', 1, 470],
    ['low', 1, 12],
    ['max', 1, 230],
  ])
  assert.deepEqual(report.byAgent.map(row => [row.label, row.calls, row.totalTokens]), [
    ['alpha', 3, 402],
    ['main', 1, 470],
  ])

  assert.deepEqual(report.unavailable, [
    { sessionId: 'child-ext', parentSessionId: 'session-root', name: 'external', label: 'External worker', mode: 'external', reason: 'external' },
    { sessionId: 'child-missing', parentSessionId: 'session-root', name: 'missing', label: 'Missing worker', mode: 'continuable', reason: 'missing-log' },
  ])
  // Only catalog-declared non-subagent links are counted; header-only fork or
  // side branches are outside the subagent tree and never enumerated.
  assert.equal(report.range.excludedNonSubagentCount, 1)
  assert.equal(report.range.sessionCount, 3)
  assert.equal(report.range.subagentCount, 2)
  assert.equal(report.range.idleSessionCount, 1)
  assert.equal(report.range.assistantWithoutUsage, 1)
  assert.equal(report.range.assistantCalls, 2)
  assert.equal(report.range.attemptCalls, 1)
  assert.equal(report.range.compactionCalls, 1)
  assert.equal(report.range.otherCalls, 0)
  assert.equal(report.range.calls, 4)

  // The live child's tail is read; the cold root and idle child are read once.
  assert.deepEqual(fixture.liveChild.reads, [[0, 9]])
  assert.equal(host.readCounts.get('session-root'), 1)
  assert.equal(host.readCounts.get('child-idle'), 1)
  assert.equal(host.readCounts.get('child-fork'), undefined)
  assert.equal(host.readCounts.get('child-side'), undefined)
  assert.equal(host.readCounts.get('grandchild-side'), undefined)
  assert.equal(host.readCounts.get('child-ext'), undefined)
  assert.equal(host.readCounts.get('child-missing'), undefined)

  const serialized = JSON.stringify(report)
  for (const secret of [
    'raw-secret', 'raw-message-body', 'raw-attempt-body', 'raw-compaction-summary',
    'Root title', 'Alpha session', 'Alpha reviewer', 'sk-secret', '999999',
  ]) {
    assert.equal(serialized.includes(secret), false, `report leaked ${secret}`)
  }

  // The rc.4 catalog walker reports the same accounts without a corpus listing.
  const second = originalFixture()
  const walkerHost = makeHost({
    live: [second.liveChild],
    cold: [second.root, ...second.cold],
    walkerEntries: [
      { kind: 'child', id: 'child-a', parentId: 'session-root', depth: 1, mode: 'continuable', name: 'alpha' },
      { kind: 'child', id: 'child-idle', parentId: 'session-root', depth: 1, mode: 'continuable', name: 'idle' },
      { kind: 'child', id: 'child-fork', parentId: 'session-root', depth: 1, mode: 'continuable', name: 'fork' },
      { kind: 'child', id: 'child-ext', parentId: 'session-root', depth: 1, mode: 'external', name: 'external', label: 'External worker' },
      { kind: 'diagnostic', id: 'child-missing', parentId: 'session-root', depth: 1, reason: 'unavailable' },
    ],
  })
  const walkerTracker = createUsageTracker(walkerHost.ctx, { now: makeClock().now })
  const walkerReport = await walkerTracker.report('session-root')
  assert.deepEqual(walkerReport, report)
  assert.equal(walkerHost.calls.listSessions, 0)
  assert.equal(walkerHost.readCounts.get('child-fork'), undefined)
  assert.equal(walkerHost.readCounts.get('child-missing'), undefined)
})
