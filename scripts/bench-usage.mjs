// Synthetic report benchmark: no filesystem, network, host or real sessions.
// Run with: node scripts/bench-usage.mjs
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { createUsageTracker, USAGE_REPORT_TTL_MS } from '../lib/usage.js'

const BRANCHES = 24
const LEAVES_PER_BRANCH = 5
const DESCENDANTS = BRANCHES * (1 + LEAVES_PER_BRANCH)
const SAMPLES = 20
const WARMUPS = 2
const ROOT = 'bench-root'
const T0 = 1_700_000_000_000
const PHASES = ['cold', 'expiredUnchanged', 'refresh']

function makeFixture(delays) {
  let now = T0
  let calls
  let inFlight = 0
  const records = new Map()
  const walker = []

  function addSession(id, parentSession) {
    const header = { version: 4, id, createdAt: T0, isSeeded: false,
      ...(parentSession === undefined ? {} : { origin: 'subagent', parentSession }),
    }
    const events = [
      { type: 'request/header', seq: 0, data: { header: { config: { provider: 'synthetic', model: 'fixed', reasoningEffort: 'low' } } } },
      { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 11, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 0, reasoningTokens: 1 } } },
    ]
    records.set(id, { header, events })
    if (parentSession !== undefined) {
      walker.push({ kind: 'child', id, parentId: parentSession, mode: 'continuable', name: 'fixer-bench' })
      const parent = records.get(parentSession)
      parent.events.push({ type: 'subagent/catalog', seq: parent.events.length, data: {
        version: 3, childId: id, childCreatedAt: T0, mode: 'continuable', name: 'fixer-bench',
      } })
    }
  }

  addSession(ROOT)
  for (let branch = 0; branch < BRANCHES; branch += 1) {
    const id = `bench-branch-${branch}`
    addSession(id, ROOT)
    for (let leaf = 0; leaf < LEAVES_PER_BRANCH; leaf += 1) addSession(`${id}-${leaf}`, id)
  }

  function resetCounts() {
    assert.equal(inFlight, 0)
    calls = { stat: 0, readSession: 0, readEvents: 0, listDescendants: 0, listSessions: 0, peakStatOrRead: 0 }
  }

  async function countIo(kind, value) {
    calls[kind] += 1
    inFlight += 1
    calls.peakStatOrRead = Math.max(calls.peakStatOrRead, inFlight)
    try {
      if (delays[kind] > 0) await delay(delays[kind])
      else await Promise.resolve()
      return value
    } finally {
      inFlight -= 1
    }
  }

  const root = records.get(ROOT)
  const live = {
    header: root.header,
    inheritedEventCount: 0,
    get seq() { return root.events.length },
    async readEvents(from, to) {
      calls.readEvents += 1
      return root.events.slice(from, to)
    },
  }
  const tracker = createUsageTracker({
    sessions: { get: id => id === ROOT ? live : undefined },
    subagents: { async listDescendants() { calls.listDescendants += 1; return walker } },
    sessionPersistence: {
      async stat(id) { return countIo('stat', { header: records.get(id).header, revision: 'r1' }) },
    },
    sessionQuery: {
      async listSessions() { calls.listSessions += 1; return [...records.values()].map(({ header }) => ({ header })) },
      async readSession(id) {
        const { header, events } = records.get(id)
        return countIo('readSession', { session: header, inheritedEventCount: 0, events })
      },
    },
  }, { now: () => now })

  return {
    async measure(phase) {
      if (phase === 'expiredUnchanged') now += USAGE_REPORT_TTL_MS + 1
      resetCounts()
      const started = performance.now()
      const report = await tracker.report(ROOT, { refresh: phase === 'refresh' })
      const elapsed = performance.now() - started
      assert.equal(report.range.subagentCount, DESCENDANTS)
      assert.equal(report.totals.totalTokens, (1 + DESCENDANTS) * 19)
      assert.equal(report.unavailable.length, 0)
      assert.equal(calls.stat, DESCENDANTS)
      assert.equal(calls.readSession, phase === 'expiredUnchanged' ? 0 : DESCENDANTS)
      assert.equal(calls.readEvents, phase === 'cold' ? 1 : 0)
      assert.equal(calls.listDescendants, 1)
      assert.equal(calls.listSessions, 0)
      return { elapsed, calls, dataVersion: report.dataVersion }
    },
    dispose: () => tracker.dispose(),
  }
}

function percentile(sorted, fraction) {
  return Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2))
}

let expectedVersion
const modes = {
  noAddedDelay: { stat: 0, readSession: 0 },
  controlledDelay: { stat: 2, readSession: 3 },
}
const results = {}
for (const [mode, delays] of Object.entries(modes)) {
  const measurements = Object.fromEntries(PHASES.map(phase => [phase, []]))
  for (let i = -WARMUPS; i < SAMPLES; i += 1) {
    const fixture = makeFixture(delays)
    try {
      for (const phase of PHASES) {
        const sample = await fixture.measure(phase)
        expectedVersion ??= sample.dataVersion
        assert.equal(sample.dataVersion, expectedVersion)
        if (i >= 0) measurements[phase].push(sample)
      }
    } finally {
      fixture.dispose()
    }
  }
  results[mode] = Object.fromEntries(PHASES.map(phase => {
    const samples = measurements[phase]
    const sorted = samples.map(sample => sample.elapsed).sort((left, right) => left - right)
    const { peakStatOrRead, ...perReportCalls } = samples[0].calls
    return [phase, {
      p50Ms: percentile(sorted, 0.50), p95Ms: percentile(sorted, 0.95), perReportCalls,
      peakStatOrRead: Math.max(peakStatOrRead, ...samples.map(sample => sample.calls.peakStatOrRead)),
    }]
  }))
}

process.stdout.write(`${JSON.stringify({
  node: process.version, samples: SAMPLES, warmups: WARMUPS, descendants: DESCENDANTS,
  branches: BRANCHES, leavesPerBranch: LEAVES_PER_BRANCH, syntheticDelayMs: modes,
  percentile: 'nearest rank', dataVersion: expectedVersion, results,
}, null, 2)}\n`)
