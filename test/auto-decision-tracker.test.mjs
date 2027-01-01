import assert from "node:assert/strict"
import test from "node:test"
import { createAutoDecisionTracker } from "../lib/auto-decision-tracker.js"
import { AUTO_DECISION_LIMITS, storageKeyOf } from "../lib/auto-decision-store.js"

function hostFixture(t, _coverage, options = {}) {
  const tracker = createAutoDecisionTracker({ on: () => assert.fail("no stream subscription") }, options)
  t.after(tracker.dispose)
  return { tracker }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function until(condition, timeout = 2000) {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error("condition was not met in time")
    await sleep(2)
  }
}

function info(sessionId, taskId = `task-${sessionId}`, scope = "main") {
  return { scope, sessionId, taskId }
}

function sample(source, level, durationMs, at) {
  return { source, level, durationMs, at }
}

function withStats(entry, decisionStats) {
  return { ...entry, decisionStats }
}

function persistentDomain({ withDelete = true, withMarker = true, state } = {}) {
  const shared = state ?? {
    records: new Map(), global: null, writes: [], deletes: [], markerWrites: [], ops: [], specs: [],
    maxRecords: 0, faults: {}, closes: 0,
  }
  return { state: shared, async open(spec) {
    shared.specs.push(spec.name)
    const valueSchema = spec.tables.owners.valueSchema
    const table = {
      get(key) { return shared.records.get(key) },
      entries: () => [...shared.records.entries()][Symbol.iterator](),
      async put(key, value) {
        await shared.faults.put?.({ key, value })
        const record = valueSchema.parse(value)
        shared.writes.push({ key, record })
        shared.records.set(key, structuredClone(record))
        shared.ops.push({ type: "put", key })
        shared.maxRecords = Math.max(shared.maxRecords, shared.records.size)
      },
      async delete(key) {
        await shared.faults.delete?.({ key })
        const existed = shared.records.delete(key)
        shared.deletes.push(key)
        shared.ops.push({ type: "delete", key })
        return existed
      },
    }
    if (!withDelete) delete table.delete
    const global = !withMarker ? undefined : {
      get: () => shared.global === null ? spec.global.initial : shared.global,
      async set(value) {
        await shared.faults.marker?.({ value })
        const parsed = spec.global.schema.parse(value)
        shared.markerWrites.push(parsed)
        shared.global = structuredClone(parsed)
        shared.ops.push({ type: "marker", dirty: parsed.dirty, overflow: parsed.overflow })
      },
    }
    return { table: () => table, global, close: async () => { shared.closes += 1 } }
  } }
}

test("100 independent suggestions stay in one bucket; no matching or replay surface", t => {
  const { tracker } = hostFixture(t)
  for (let at = 100; at > 0; at--) {
    const decisionStats = { source: "model", level: "high", at }
    tracker.noteDecision({ sessionId: "root", decisionStats })
    tracker.noteDecision({ sessionId: "root", decisionStats })
  }
  const root = tracker.report("root")
  assert.deepEqual(root.decisionSummary, [{ source: "model", level: "high", count: 100, lastAt: 100 }])
  assert.equal(root.storage, "memory")
  assert.equal(root.history, "live-only")
  assert.deepEqual(Object.keys(tracker).sort(), ["clear", "dispose", "noteDecision", "readReport", "report"])
  tracker.noteDecision({ sessionId: "child", decisionStats: { source: "model", level: "high", at: 101 } })
  assert.deepEqual(tracker.report(["root", "child", "child"]).decisionSummary,
    [{ source: "model", level: "high", count: 101, lastAt: 101 }])
  assert.deepEqual(tracker.report("root"), root)
})

test("decisionSummary aggregates only well-formed provided local and model decisions", t => {
  const { tracker } = hostFixture(t, ["main"])
  const sessionId = "root"
  const base = info(sessionId)
  tracker.noteDecision(base)
  assert.deepEqual(tracker.report(sessionId).decisionSummary, [])

  tracker.noteDecision(withStats(base, sample("local", null, 3, 100)))
  tracker.noteDecision(withStats(base, sample("local", null, 4, 150)))
  tracker.noteDecision(withStats(base, sample("model", "high", 12, 200)))
  tracker.noteDecision(withStats(base, sample("model", "high", 8, 180)))
  for (const invalid of [
    null, 7, "stats", {},
    { ...sample("local", "low", 1, 1), source: "other" },
    { source: "local", at: 2 },
    { source: "model", level: undefined, at: 2 },
    { ...sample("local", "low", 1, 1), at: 1.5 },
    { ...sample("local", "", 1, 1) },
    { ...sample("local", "x".repeat(129), 1, 1) },
    { ...sample("local", "bad\u0000level", 1, 1) },
  ]) tracker.noteDecision(withStats(base, invalid))
  tracker.noteDecision(withStats({ sessionId: "" }, sample("local", "ignored", 5, 1)))

  assert.deepEqual(tracker.report(sessionId).decisionSummary, [
    { source: "local", level: null, count: 2, lastAt: 150 },
    { source: "model", level: "high", count: 2, lastAt: 200 },
  ])
  assert.deepEqual(tracker.report("other").decisionSummary, [])
})

test("identical decisionStats objects count once while separate actual decisions count independently", t => {
  const { tracker } = hostFixture(t, ["main"])
  const base = info("root")
  const shared = sample("local", "high", 5, 100)
  tracker.noteDecision(withStats(base, shared))
  tracker.noteDecision(withStats(base, shared))
  tracker.noteDecision(withStats({ ...base, taskId: "another" }, shared))
  assert.deepEqual(tracker.report("root").decisionSummary, [
    { source: "local", level: "high", count: 1, lastAt: 100 },
  ])
  tracker.noteDecision(withStats(base, sample("local", "high", 5, 100)))
  assert.deepEqual(tracker.report("root").decisionSummary, [
    { source: "local", level: "high", count: 2, lastAt: 100 },
  ])
})

test("bucket overflow drops the oldest bucket and numeric accumulation stays a safe integer", t => {
  const { tracker } = hostFixture(t, ["main"], { limits: { buckets: 2 } })
  const base = info("root")
  tracker.noteDecision(withStats(base, sample("local", "a", 1, 100)))
  tracker.noteDecision(withStats(base, sample("local", "b", 1, 200)))
  tracker.noteDecision(withStats(base, sample("local", "c", 1, 300)))
  assert.deepEqual(tracker.report("root").decisionSummary, [
    { source: "local", level: "b", count: 1, lastAt: 200 },
    { source: "local", level: "c", count: 1, lastAt: 300 },
  ])
  assert.equal(tracker.report("root").incomplete, true)

  tracker.noteDecision(withStats(base, sample("model", "max", Number.MAX_SAFE_INTEGER, 400)))
  tracker.noteDecision(withStats(base, sample("model", "max", 1, 401)))
  const row = tracker.report("root").decisionSummary.find(item => item.source === "model")
  assert.equal("totalMs" in row, false)
  assert.equal(row.count, 2)
  assert.equal(row.lastAt, 401)
})

test("aggregate persistence stores hashed keys and numeric buckets without raw identities", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 4, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  const sessionId = "session-secret-raw-id"
  const taskId = "task-secret-raw-id"
  const provider = "provider-secret-raw-id"
  const model = "model-secret-raw-id"
  first.tracker.noteDecision({
    ...info(sessionId, taskId), reason: "local",
    selection: { provider, model, reasoningEffort: "high" },
    decisionStats: sample("local", "high", 7, 1000),
  })
  const live = first.tracker.report(sessionId)
  assert.deepEqual(live.decisionSummary, [{ source: "local", level: "high", count: 1, lastAt: 1000 }])
  assert.deepEqual(Object.keys(live).sort(), ["decisionSummary", "history", "incomplete", "storage", "truncated"])
  await until(() => backend.state.records.has(storageKeyOf(sessionId)))
  const key = storageKeyOf(sessionId)
  assert.equal(key.includes(sessionId), false)
  const stored = JSON.stringify([...backend.state.records.entries()])
  for (const secret of [sessionId, taskId, provider, model, "provider-secret", "model-secret"]) {
    assert.equal(stored.includes(secret), false)
  }
  assert.deepEqual(backend.state.records.get(key), {
    schema: 2, buckets: [{ source: "local", level: "high", count: 1, lastAt: 1000 }],
  })
  assert.deepEqual([...new Set(backend.state.specs)], ["dsh_auto_slim_auto_aggregates"])
  assert.equal(await first.tracker.dispose(), true)
  assert.equal(backend.state.global.dirty, false)
  assert.equal(backend.state.global.overflow, false)

  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  const reopened = await second.tracker.readReport(sessionId)
  assert.deepEqual([reopened.storage, reopened.history, reopened.incomplete, reopened.truncated], ["persistent", "retained", false, false])
  assert.deepEqual(reopened.decisionSummary, [{ source: "local", level: "high", count: 1, lastAt: 1000 }])
  assert.deepEqual(reopened, live)
})

test("aggregate cap evicts the oldest lastAt; reports do not refresh ordering and reload keeps the gap", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 2, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("old"), sample("local", "low", 1, 100)))
  first.tracker.noteDecision(withStats(info("middle"), sample("model", "high", 2, 200)))
  await until(() => backend.state.records.size === 2)
  assert.equal(backend.state.global.overflow, false)
  await first.tracker.readReport("old")
  first.tracker.report("old")
  first.tracker.noteDecision(withStats(info("new"), sample("local", null, 3, 300)))
  await until(() => backend.state.records.has(storageKeyOf("new"))
    && !backend.state.records.has(storageKeyOf("old")))
  assert.equal(backend.state.records.size, 2)
  assert.equal(backend.state.deletes.includes(storageKeyOf("old")), true)
  const ops = backend.state.ops
  const deletedOld = ops.findIndex(op => op.type === "delete" && op.key === storageKeyOf("old"))
  const wroteNew = ops.findIndex(op => op.type === "put" && op.key === storageKeyOf("new"))
  assert.ok(deletedOld >= 0 && wroteNew > deletedOld, "the old row is confirmed deleted before the replacement row is written")
  assert.equal(backend.state.maxRecords <= 2, true)
  assert.equal(backend.state.global.overflow, true)
  const evicted = first.tracker.report("old")
  assert.deepEqual([evicted.decisionSummary, evicted.incomplete, evicted.truncated, evicted.history],
    [[], true, true, "live-only"])
  assert.deepEqual(first.tracker.report("middle").decisionSummary,
    [{ source: "model", level: "high", count: 1, lastAt: 200 }])
  assert.equal(first.tracker.report("middle").incomplete, true)
  assert.equal(await first.tracker.dispose(), true)

  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  await second.tracker.readReport("unused")
  assert.deepEqual(second.tracker.report("old").decisionSummary, [])
  assert.deepEqual([second.tracker.report("old").incomplete, second.tracker.report("old").truncated, second.tracker.report("old").history],
    [true, true, "live-only"])
  assert.deepEqual(second.tracker.report("new").decisionSummary,
    [{ source: "local", level: null, count: 1, lastAt: 300 }])
  assert.equal(second.tracker.report("new").incomplete, true)
})

test("a clean summary survives reload while detailed in-memory fields start empty", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 4, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("root"), sample("model", "low", 9, 500)))
  assert.equal(await first.tracker.dispose(), true)
  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  const report = await second.tracker.readReport("root")
  assert.deepEqual(report.decisionSummary, [{ source: "model", level: "low", count: 1, lastAt: 500 }])
  assert.equal("recentRequests" in report || "byEffort" in report || "logicalTasks" in report, false)
  assert.deepEqual([report.storage, report.history, report.incomplete, report.truncated], ["persistent", "retained", false, false])
})

test("early hydration observations merge into persisted aggregates and determine LRU order", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 2, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("a"), sample("local", "low", 1, 100)))
  first.tracker.noteDecision(withStats(info("b"), sample("local", "low", 2, 200)))
  assert.equal(await first.tracker.dispose(), true)
  let releaseOpen
  const gate = new Promise(resolve => { releaseOpen = resolve })
  const gated = { async open(spec) { await gate; return backend.open(spec) } }
  const second = hostFixture(t, ["main"], { storageDomain: gated, limits })
  second.tracker.noteDecision(withStats(info("a"), sample("model", "high", 5, 400)))
  second.tracker.noteDecision(withStats(info("c"), sample("local", "max", 3, 300)))
  assert.deepEqual(second.tracker.report("c").decisionSummary,
    [{ source: "local", level: "max", count: 1, lastAt: 300 }])
  releaseOpen()
  const summary = (await second.tracker.readReport("a")).decisionSummary
  assert.deepEqual(summary, [
    { source: "local", level: "low", count: 1, lastAt: 100 },
    { source: "model", level: "high", count: 1, lastAt: 400 },
  ])
  await until(() => backend.state.records.has(storageKeyOf("c"))
    && !backend.state.records.has(storageKeyOf("b")) && backend.state.records.has(storageKeyOf("a")))
  assert.equal(backend.state.records.size, 2)
  assert.equal(backend.state.deletes.includes(storageKeyOf("b")), true)
  assert.equal(second.tracker.report("b").incomplete, true)
  assert.equal(second.tracker.report("c").incomplete, true)
  assert.equal(await second.tracker.dispose(), true)
})

test("a transient initial open backs off and persists surviving live decisions once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const backend = persistentDomain()
  const { records } = backend.state
  const root = storageKeyOf("root"), cleared = storageKeyOf("cleared"), live = storageKeyOf("live")
  const history = { schema: 2, buckets: [{ source: "local", level: "low", count: 1, lastAt: 100 }] }
  records.set(root, history)
  records.set(cleared, history)
  backend.state.global = { schema: 2, dirty: false, overflow: false }
  let now = 1000, opens = 0
  const storageDomain = { async open(spec) {
    if (++opens === 1) throw Object.assign(new Error("backend unavailable"), { code: "backend-not-found" })
    return backend.open(spec)
  } }
  const { tracker } = hostFixture(t, [], { storageDomain, now: () => now })
  assert.equal((await tracker.readReport("root")).storage, "unavailable")
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 1, 200)))
  tracker.noteDecision(withStats(info("live"), sample("model", "high", 1, 300)))
  assert.equal(await tracker.clear("cleared"), false)
  tracker.noteDecision(withStats(info("cleared"), sample("local", "low", 1, 400)))
  now += 249
  const before = await tracker.readReport("root")
  assert.equal(before.storage, "unavailable")
  assert.deepEqual(before.decisionSummary, [{ source: "local", level: "low", count: 1, lastAt: 200 }])
  assert.equal(opens, 1)

  now++
  t.mock.timers.tick(250)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(opens, 1)
  const [recovered, concurrent] = await Promise.all([tracker.readReport("root"), tracker.readReport("root")])
  assert.deepEqual([recovered.storage, recovered.incomplete], ["persistent", true])
  assert.deepEqual(concurrent, recovered)
  assert.equal(opens, 3, "one failed open plus one v1/v2 initialization")
  const rootBuckets = [{ source: "local", level: "low", count: 2, lastAt: 200 }]
  const liveBuckets = [{ source: "model", level: "high", count: 1, lastAt: 300 }]
  assert.deepEqual(recovered.decisionSummary, rootBuckets)
  assert.deepEqual(tracker.report("live").decisionSummary, liveBuckets)
  assert.deepEqual(tracker.report("cleared").decisionSummary, [])
  assert.equal(tracker.report("cleared").truncated, true)

  t.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(records.get(root), { schema: 2, buckets: rootBuckets })
  assert.deepEqual(records.get(live), { schema: 2, buckets: liveBuckets })
  assert.equal(records.has(cleared), false)
  assert.equal(backend.state.global.overflow, true)
})

test("request-driven retries cap the delay and recover after the old domain closes", async t => {
  const backend = persistentDomain()
  let now = 1000, opens = 0, held = true
  const storageDomain = { open(spec) {
    opens++
    if (held) throw Object.assign(new Error("busy"), { code: "already-open" })
    return backend.open(spec)
  } }
  const { tracker } = hostFixture(t, [], { storageDomain, now: () => now })
  assert.equal((await tracker.readReport("root")).storage, "unavailable")
  const delays = [250, 500, 1000, 2000, 4000, 8000, 16_000, 30_000]
  for (const [index, delay] of delays.entries()) {
    now += delay - 1
    assert.equal((await tracker.readReport("root")).storage, "unavailable")
    assert.equal(opens, index + 1)
    now++
    assert.equal((await tracker.readReport("root")).storage, "unavailable")
    assert.equal(opens, index + 2)
  }
  held = false
  now += 29_999
  assert.equal((await tracker.readReport("root")).storage, "unavailable")
  assert.equal(opens, delays.length + 1)
  now++
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 1, now)))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(opens, delays.length + 3)
  assert.equal((await tracker.readReport("root")).storage, "persistent")
})

test("disposal stops pending initialization retries", async t => {
  let now = 1000, opens = 0
  const storageDomain = { open() { opens++; throw Object.assign(new Error("busy"), { code: "already-open" }) } }
  const { tracker } = hostFixture(t, [], { storageDomain, now: () => now })
  assert.equal((await tracker.readReport("root")).storage, "unavailable")
  assert.equal(await tracker.dispose(), false)
  now += 30_000
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 1, now)))
  assert.equal((await tracker.readReport("root")).storage, "unavailable")
  assert.equal(opens, 1)
})

test("terminal and unclassified initial open failures are never retried", async t => {
  for (const code of ["closed", "unknown-state", "version-mismatch", "invalid-record", "malformed-medium", undefined]) {
    let now = 1000, opens = 0
    const storageDomain = { open() { opens++; throw Object.assign(new Error("busy"), { code }) } }
    const { tracker } = hostFixture(t, [], { storageDomain, now: () => now })
    assert.equal((await tracker.readReport("root")).storage, "unavailable")
    now += 10_000
    assert.equal((await tracker.readReport("root")).storage, "unavailable")
    assert.equal(opens, 1, code ?? "uncoded error")
  }
})

test("a retryable open code from a handle is not retried", async t => {
  const backend = persistentDomain()
  let now = 1000
  const storageDomain = { async open(spec) {
    const handle = await backend.open(spec)
    return { ...handle, table() { throw Object.assign(new Error("busy"), { code: "already-open" }) } }
  } }
  const { tracker } = hostFixture(t, [], { storageDomain, now: () => now })
  assert.equal((await tracker.readReport("root")).storage, "unavailable")
  now += 10_000
  assert.equal((await tracker.readReport("root")).storage, "unavailable")
  assert.equal(backend.state.specs.length, 1)
  assert.equal(backend.state.closes, 1)
})

for (const [blocked, before, after] of [
  ["open 1", ["open 1"], ["close 1"]],
  ["close 1", ["open 1", "table 1", "marker 1", "close 1"], []],
  ["open 2", ["open 1", "table 1", "marker 1", "close 1", "open 2"], ["close 2"]],
]) {
  test(`an initialization timeout at ${blocked} only closes late handles`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const backend = persistentDomain()
    backend.state.global = { schema: 2, dirty: false, overflow: false }
    const gate = Promise.withResolvers()
    const calls = []
    const storageDomain = { async open(spec) {
      const { version } = spec
      calls.push(`open ${version}`)
      if (blocked === `open ${version}`) await gate.promise
      const handle = await backend.open(spec)
      return {
        table(name) { calls.push(`table ${version}`); return handle.table(name) },
        get global() { calls.push(`marker ${version}`); return handle.global },
        async close() {
          calls.push(`close ${version}`)
          if (blocked === `close ${version}`) await gate.promise
          await handle.close()
        },
      }
    } }
    let now = 1000
    const limits = { openTimeoutMs: 50 }
    const { tracker } = hostFixture(t, [], { storageDomain, limits, now: () => now })
    tracker.noteDecision(withStats(info("root"), sample("local", "low", 1, 200)))
    const opening = tracker.readReport("root")
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(limits.openTimeoutMs)
    const report = await opening
    assert.deepEqual([report.storage, report.history, report.incomplete], ["unavailable", "live-only", true])
    assert.deepEqual(report.decisionSummary, [{ source: "local", level: "low", count: 1, lastAt: 200 }])
    now += 30_000
    const expired = tracker.readReport("root")
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(limits.openTimeoutMs)
    assert.deepEqual(await expired, report)
    assert.equal(await tracker.dispose(), false)
    const beforeRelease = [...calls]
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual({ beforeRelease, calls }, { beforeRelease: before, calls: [...before, ...after] })
    assert.deepEqual(backend.state.ops, [])
  })
}

test("disposal drains live decisions after initialization finishes in time", async t => {
  const backend = persistentDomain()
  const gate = Promise.withResolvers()
  const storageDomain = { async open(spec) {
    if (spec.version === 1) await gate.promise
    return backend.open(spec)
  } }
  const { tracker } = hostFixture(t, [], { storageDomain })
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 1, 200)))
  const disposing = tracker.dispose()
  gate.resolve()
  assert.equal(await disposing, true)
  assert.deepEqual(backend.state.records.get(storageKeyOf("root"))?.buckets, [
    { source: "local", level: "low", count: 1, lastAt: 200 },
  ])
})

test("a failed initial marker after hydration cannot reopen and merge history again", async t => {
  const backend = persistentDomain()
  const buckets = [{ source: "local", level: "low", count: 1, lastAt: 100 }]
  backend.state.records.set(storageKeyOf("root"), { schema: 2, buckets })
  backend.state.global = { schema: 2, dirty: false, overflow: false }
  backend.state.faults.marker = () => { throw new Error("EIO") }
  let now = 1000
  const { tracker } = hostFixture(t, [], { storageDomain: backend, now: () => now, limits: { writeAttempts: 1 } })
  const failed = await tracker.readReport("root")
  assert.equal(failed.storage, "unavailable")
  assert.deepEqual(failed.decisionSummary, buckets)
  backend.state.faults.marker = undefined
  now += 10_000
  assert.deepEqual(await tracker.readReport("root"), failed)
  assert.equal(backend.state.specs.length, 2)
})

test("reopening with a smaller aggregate cap trims the oldest persisted slots after confirming overflow", async t => {
  const backend = persistentDomain()
  const wide = { aggregates: 3, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits: wide })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("oldest"), sample("local", "low", 1, 100)))
  first.tracker.noteDecision(withStats(info("middle"), sample("local", "low", 1, 200)))
  first.tracker.noteDecision(withStats(info("newest"), sample("local", "low", 1, 300)))
  assert.equal(await first.tracker.dispose(), true)
  assert.equal(backend.state.records.size, 3)
  const narrow = { ...wide, aggregates: 2 }
  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits: narrow })
  await second.tracker.readReport("unused")
  await until(() => backend.state.records.size === 2)
  assert.equal(backend.state.records.has(storageKeyOf("oldest")), false)
  assert.equal(backend.state.records.has(storageKeyOf("middle")), true)
  assert.equal(backend.state.records.has(storageKeyOf("newest")), true)
  assert.equal(second.tracker.report("oldest").incomplete, true)
  assert.equal(second.tracker.report("oldest").history, "live-only")
  assert.equal(backend.state.global.overflow, true)
  assert.equal(await second.tracker.dispose(), true)
})

test("a failed final write and an unclean reopen surface incomplete history without a fabricated complete summary", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 3, flushDelayMs: 60000, retryBackoffMs: 0, writeTimeoutMs: 50, disposeTimeoutMs: 500 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("root"), sample("local", "low", 2, 100)))
  assert.equal(await first.tracker.dispose(), true)
  const key = storageKeyOf("root")
  assert.equal(backend.state.global.dirty, false)

  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  await second.tracker.readReport("root")
  assert.equal(backend.state.global.dirty, true)
  second.tracker.noteDecision(withStats(info("root"), sample("local", "low", 3, 200)))
  backend.state.faults.put = async () => {
    const error = new Error("EIO")
    error.code = "EIO"
    throw error
  }
  assert.equal(await second.tracker.dispose(), false)
  assert.deepEqual(backend.state.records.get(key).buckets, [{ source: "local", level: "low", count: 1, lastAt: 100 }])
  assert.equal(backend.state.global.dirty, true)

  const third = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  const recovered = await third.tracker.readReport("root")
  assert.deepEqual(recovered.decisionSummary, [{ source: "local", level: "low", count: 1, lastAt: 100 }])
  assert.deepEqual([recovered.storage, recovered.incomplete], ["persistent", true])
  assert.equal(backend.state.global.overflow, true)
  backend.state.faults.put = undefined
  assert.equal(await third.tracker.dispose(), true)
  assert.equal(backend.state.global.dirty, false)
  assert.equal(backend.state.global.overflow, true)
})

test("an abrupt exit after a clean save is detected by the dirty marker on the next open", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 2, flushDelayMs: 60000, retryBackoffMs: 0, writeTimeoutMs: 50, disposeTimeoutMs: 500 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("root"), sample("local", "low", 2, 100)))
  assert.equal(await first.tracker.dispose(), true)
  const key = storageKeyOf("root")
  assert.equal(backend.state.records.get(key).buckets[0].count, 1)
  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  await second.tracker.readReport("root")
  assert.equal(backend.state.global.dirty, true)
  second.tracker.noteDecision(withStats(info("root"), sample("local", "low", 3, 200)))
  const third = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  const recovered = await third.tracker.readReport("root")
  assert.deepEqual(recovered.decisionSummary, [{ source: "local", level: "low", count: 1, lastAt: 100 }])
  assert.deepEqual([recovered.storage, recovered.incomplete], ["persistent", true])
  assert.equal(backend.state.global.overflow, true)
  assert.equal(await third.tracker.dispose(), true)
  await second.tracker.dispose()
})

test("saved aggregate rows without a written marker are not treated as complete history", async t => {
  const backend = persistentDomain()
  backend.state.records.set(storageKeyOf("orphan"), {
    schema: 1, buckets: [{ source: "local", level: "high", count: 2, totalMs: 10, lastAt: 500 }],
  })
  const limits = { aggregates: 2, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 50, disposeTimeoutMs: 500 }
  const { tracker } = hostFixture(t, ["main"], { storageDomain: backend, limits })
  const report = await tracker.readReport("orphan")
  assert.deepEqual(report.decisionSummary, [{ source: "local", level: "high", count: 2, lastAt: 500 }])
  assert.deepEqual([report.storage, report.history, report.incomplete, report.truncated],
    ["persistent", "retained", true, false])
  assert.equal(backend.state.global.dirty, true)
  assert.equal(backend.state.global.overflow, true)
})

test("a retryable aggregate write failure is retried on a later sample and persists both counts", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 2, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 50, disposeTimeoutMs: 500 }
  const { tracker } = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await tracker.readReport("unused")
  backend.state.faults.put = async () => {
    const error = new Error("EIO")
    error.code = "EIO"
    throw error
  }
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 2, 100)))
  await until(() => tracker.report("root").incomplete === true)
  const afterFailure = tracker.report("root")
  assert.deepEqual(afterFailure.decisionSummary, [{ source: "local", level: "low", count: 1, lastAt: 100 }])
  assert.equal(backend.state.records.size, 0)
  backend.state.faults.put = undefined
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 4, 200)))
  await until(() => backend.state.records.has(storageKeyOf("root")))
  assert.deepEqual(backend.state.records.get(storageKeyOf("root")).buckets,
    [{ source: "local", level: "low", count: 2, lastAt: 200 }])
  assert.equal(await tracker.dispose(), true)
  assert.equal(backend.state.global.dirty, false)
  assert.equal(backend.state.global.overflow, true, "the known failure remains flagged")
})

test("rapid aggregate churn before any flush queues no deletes and persists only surviving slots", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 3, flushDelayMs: 60000, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const { tracker } = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await tracker.readReport("unused")
  for (let index = 0; index < 60; index += 1) {
    tracker.noteDecision(withStats(info(`churn-${index}`), sample("model", "high", 1, index + 1)))
  }
  assert.equal(backend.state.writes.length, 0)
  assert.equal(backend.state.deletes.length, 0)
  assert.equal(backend.state.ops.filter(op => op.type === "put" || op.type === "delete").length, 0)
  assert.deepEqual(tracker.report("churn-0").decisionSummary, [])
  assert.deepEqual(tracker.report("churn-59").decisionSummary,
    [{ source: "model", level: "high", count: 1, lastAt: 60 }])
  assert.equal(tracker.report("churn-0").incomplete, true)
  assert.equal(await tracker.dispose(), true)
  assert.equal(backend.state.deletes.length, 0)
  assert.equal(backend.state.records.size, 3)
  assert.deepEqual([...backend.state.records.values()].map(record => record.buckets[0].lastAt).sort((a, b) => a - b), [58, 59, 60])
  assert.ok(backend.state.maxRecords <= 3)
  assert.equal(backend.state.global.overflow, true)
  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  assert.equal((await second.tracker.readReport("churn-59")).decisionSummary[0].count, 1)
  assert.equal(second.tracker.report("churn-0").incomplete, true)
  assert.equal(second.tracker.report("churn-0").history, "live-only")
})

test("eviction waits for the durable overflow marker and deletes before writing the replacement", async t => {
  const backend = persistentDomain()
  const limits = { aggregates: 2, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("a"), sample("local", "low", 1, 100)))
  first.tracker.noteDecision(withStats(info("b"), sample("local", "low", 1, 200)))
  assert.equal(await first.tracker.dispose(), true)
  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }), limits })
  await second.tracker.readReport("unused")
  let releaseMarker
  let markerGateHit = false
  backend.state.faults.marker = async ({ value }) => {
    if (!markerGateHit && value.dirty === true && value.overflow === true) {
      markerGateHit = true
      await new Promise(resolve => { releaseMarker = resolve })
    }
  }
  second.tracker.noteDecision(withStats(info("c"), sample("local", "low", 1, 300)))
  await until(() => markerGateHit)
  assert.equal(backend.state.records.has(storageKeyOf("a")), true)
  assert.equal(backend.state.deletes.length, 0)
  releaseMarker()
  await until(() => !backend.state.records.has(storageKeyOf("a"))
    && backend.state.records.has(storageKeyOf("c")))
  const markerIndex = backend.state.ops.findIndex(op => op.type === "marker" && op.overflow === true)
  const deleteIndex = backend.state.ops.findIndex(op => op.type === "delete" && op.key === storageKeyOf("a"))
  const putIndex = backend.state.ops.findIndex(op => op.type === "put" && op.key === storageKeyOf("c"))
  assert.ok(markerIndex >= 0 && deleteIndex > markerIndex && putIndex > deleteIndex)
  assert.equal(backend.state.records.size, 2)
  assert.equal(backend.state.global.overflow, true)
  assert.equal(await second.tracker.dispose(), true)
})

async function advance(t, ms) {
  t.mock.timers.tick(ms)
  await new Promise(resolve => setImmediate(resolve))
}

test("automatic batches share one merge window up to the round limit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const backend = persistentDomain()
  const { writes } = backend.state
  const limits = { ownersPerFlush: 2, flushRounds: 3 }
  const { tracker } = hostFixture(t, [], { storageDomain: backend, limits })
  await tracker.readReport("unused")
  const ids = ["a", "b", "c", "d", "e", "f", "g"]
  for (const id of ids) tracker.noteDecision(withStats(info(id), sample("local", "low", 1, 100)))

  await advance(t, 999)
  assert.equal(writes.length, 0)
  await advance(t, 1)
  assert.equal(writes.length, 6)
  await advance(t, 999)
  assert.equal(writes.length, 6)
  await advance(t, 1)
  assert.deepEqual(writes.map(write => write.key), ids.map(storageKeyOf))
  await advance(t, 1000)
  assert.equal(await tracker.dispose(), true)
  assert.equal(writes.length, 7)
})

test("automatic batches skip new owners and updates even inside a selected batch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const backend = persistentDomain()
  const { faults, writes, records } = backend.state
  const { tracker } = hostFixture(t, [], { storageDomain: backend, limits: { ownersPerFlush: 3 } })
  await tracker.readReport("unused")
  const gate = Promise.withResolvers()
  let started = 0
  faults.put = () => { if (++started === 1) return gate.promise }
  for (const id of ["inflight", "stable", "selected", "queued", "tail"]) {
    tracker.noteDecision(withStats(info(id), sample("local", "low", 1, 100)))
  }
  await advance(t, 1000)
  const beforeRelease = started
  for (const id of ["inflight", "selected", "queued", "new"]) {
    tracker.noteDecision(withStats(info(id), sample("local", "low", 1, 200)))
  }
  gate.resolve()
  await advance(t, 0)
  assert.equal(beforeRelease, 1)
  assert.deepEqual(writes.map(write => write.key), ["inflight", "stable", "tail"].map(storageKeyOf))
  assert.equal(records.get(storageKeyOf("inflight")).buckets[0].count, 1)
  await advance(t, 999)
  assert.equal(writes.length, 3)
  await advance(t, 1)
  assert.equal(writes.length, 7)
  for (const id of ["inflight", "selected", "queued", "new"]) {
    assert.equal(records.get(storageKeyOf(id)).buckets[0].count, id === "new" ? 1 : 2)
  }
})

test("marker and stale put success do not accelerate a failed batch or its retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const backend = persistentDomain()
  const { faults, writes } = backend.state
  const limits = { aggregates: 3, ownersPerFlush: 2, writeAttempts: 1 }
  const { tracker } = hostFixture(t, [], { storageDomain: backend, limits })
  await tracker.readReport("unused")
  for (const id of ["evicted", "changed", "failed", "pending"]) {
    tracker.noteDecision(withStats(info(id), sample("local", "low", 1, 100)))
  }
  faults.put = ({ key }) => {
    if (key === storageKeyOf("failed")) throw new Error("EIO")
    if (key === storageKeyOf("changed")) tracker.noteDecision(withStats(info("changed"), sample("local", "low", 1, 200)))
  }
  await advance(t, 1000)
  faults.put = undefined
  assert.equal(backend.state.global.overflow, true)
  assert.deepEqual(writes.map(write => write.key), [storageKeyOf("changed")])
  await advance(t, 1000)
  assert.deepEqual(writes.map(write => write.key), ["changed", "changed", "pending"].map(storageKeyOf))
  await advance(t, 28_999)
  assert.equal(writes.length, 3)
  await advance(t, 1)
  assert.equal(writes[3].key, storageKeyOf("failed"))
  assert.equal(await tracker.dispose(), true)
  assert.equal(backend.state.global.dirty, false)
})

test("a full failed batch does not strand the next pending aggregate", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const backend = persistentDomain()
  const { records, faults } = backend.state
  backend.state.global = { schema: 1, dirty: false, overflow: true }
  const limits = { ownersPerFlush: 1, retryBackoffMs: 0, flushDelayMs: 1000 }
  const { tracker } = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await tracker.readReport("first")
  faults.put = ({ key }) => { if (key === storageKeyOf("first")) throw new Error("EIO") }
  for (const id of ["first", "second"]) tracker.noteDecision(withStats(info(id), sample("local", "low", 1, 100)))
  t.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(records.size, 0)
  faults.put = undefined
  t.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([...records.keys()], [storageKeyOf("second")])
})

for (const [failure, replace] of [["delete", true], ["delete", false], ["marker", true]]) {
  test(`failed ${failure} retries at 30s ${replace ? "before a blocked replacement" : "without pending writes"}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const advance = async ms => {
      t.mock.timers.tick(ms)
      await new Promise(resolve => setImmediate(resolve))
    }
    const backend = persistentDomain()
    const { records, faults, ops } = backend.state
    const oldKey = storageKeyOf("old"), newKey = storageKeyOf("new")
    const record = lastAt => ({ schema: 1, buckets: [{ source: "local", level: null, count: 1, totalMs: 1, lastAt }] })
    backend.state.global = { schema: 1, dirty: false, overflow: false }
    records.set(oldKey, record(100))
    if (!replace) records.set(newKey, record(200))
    const limits = { aggregates: 1, retryBackoffMs: 0, flushDelayMs: 1000 }
    const { tracker } = hostFixture(t, ["main"], { storageDomain: backend, limits })
    await tracker.readReport("old")
    let attempts = 0
    faults[failure] = () => { attempts++; throw new Error("EIO") }
    if (replace) tracker.noteDecision(withStats(info("new"), sample("local", null, 1, 200)))
    await advance(1000)
    assert.equal(attempts, AUTO_DECISION_LIMITS.writeAttempts)
    faults[failure] = undefined
    await advance(29_999)
    assert.equal(records.has(oldKey), true)
    assert.equal(records.has(newKey), !replace)
    await advance(1)
    assert.deepEqual([...records], [[newKey, replace ? { schema: 2, buckets: [{ source: "local", level: null, count: 1, lastAt: 200 }] } : record(200)]])
    assert.equal(backend.state.global.overflow, true)
    assert.deepEqual(ops.filter(op => op.type !== "marker").map(op => op.type), replace ? ["delete", "put"] : ["delete"])
  })
}

test("without delete support persisted aggregate slots are not evicted or overwritten", async t => {
  const backend = persistentDomain({ withDelete: false })
  const limits = { aggregates: 2, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const first = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await first.tracker.readReport("unused")
  first.tracker.noteDecision(withStats(info("a"), sample("local", "low", 1, 100)))
  first.tracker.noteDecision(withStats(info("b"), sample("local", "low", 1, 200)))
  await until(() => backend.state.records.size === 2)
  first.tracker.noteDecision(withStats(info("c"), sample("local", "low", 1, 300)))
  await sleep(20)
  assert.equal(backend.state.deletes.length, 0)
  assert.equal(backend.state.records.has(storageKeyOf("c")), false)
  assert.equal(backend.state.records.size, 2)
  assert.equal(backend.state.maxRecords, 2)
  assert.deepEqual(first.tracker.report("c").decisionSummary, [])
  assert.equal(first.tracker.report("c").incomplete, true)
  assert.equal(await first.tracker.dispose(), true)
  assert.equal(backend.state.records.size, 2)
  assert.equal(backend.state.global.overflow, true)
})

test("the legacy detailed domain is never opened or modified", async t => {
  const backend = persistentDomain()
  const legacyKey = storageKeyOf("legacy-session")
  const legacyRecord = { schema: 1, sessionId: "legacy-session", tasks: ["legacy-task"] }
  backend.state.global = { schema: 1, dirty: false, overflow: false }
  const limits = { aggregates: 2, flushDelayMs: 0, retryBackoffMs: 0, writeTimeoutMs: 100, disposeTimeoutMs: 1000 }
  const { tracker } = hostFixture(t, ["main"], { storageDomain: backend, limits })
  await tracker.readReport("unused")
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 1, 100)))
  assert.equal(await tracker.dispose(), true)
  assert.deepEqual([...new Set(backend.state.specs)], ["dsh_auto_slim_auto_aggregates"])
  assert.equal(backend.state.specs.includes("dsh_auto_slim_auto_decisions"), false)
  assert.equal(legacyRecord.sessionId, "legacy-session")
  assert.deepEqual(legacyRecord.tasks, ["legacy-task"])
  assert.equal(backend.state.records.has(legacyKey), false)
})

test("an unresolved storage write does not block the live agent or indefinitely hold teardown", async t => {
  const backend = persistentDomain()
  backend.state.faults.put = () => new Promise(() => {})
  const { tracker } = hostFixture(t, ["main"], { storageDomain: backend,
    limits: { flushDelayMs: 0, writeTimeoutMs: 10, disposeTimeoutMs: 25 } })
  await tracker.readReport("root")
  tracker.noteDecision(withStats(info("root"), sample("local", "low", 1, 100)))
  assert.equal(tracker.report("root").decisionSummary.length, 1)
  let watchdog
  try {
    await Promise.race([tracker.dispose(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("teardown waited for a stuck put")), 1000)
    })])
  } finally { clearTimeout(watchdog) }
  assert.equal(tracker.report("root").storage, "unavailable")
  assert.equal(tracker.report("root").incomplete, true)
})

test("the default 1024-slot aggregate capacity flushes and reloads", async t => {
  assert.equal(AUTO_DECISION_LIMITS.aggregates, 1024)
  const backend = persistentDomain()
  const { tracker } = hostFixture(t, ["main"], { storageDomain: backend })
  await tracker.readReport("unused")
  for (let index = 0; index < 1024; index += 1) {
    tracker.noteDecision(withStats(info(`full-${index}`), sample("model", "high", 1, 1000 + index)))
  }
  const started = Date.now()
  assert.equal(await tracker.dispose(), true)
  assert.ok(Date.now() - started < 5000)
  assert.equal(backend.state.records.size, 1024)
  assert.equal(backend.state.global.overflow, false)
  assert.equal(backend.state.global.dirty, false)
  const second = hostFixture(t, ["main"], { storageDomain: persistentDomain({ state: backend.state }) })
  const first = await second.tracker.readReport("full-0")
  const last = await second.tracker.readReport("full-1023")
  assert.deepEqual(first.decisionSummary, [{ source: "model", level: "high", count: 1, lastAt: 1000 }])
  assert.deepEqual(last.decisionSummary, [{ source: "model", level: "high", count: 1, lastAt: 2023 }])
  assert.equal(first.incomplete, false)
})

test("mixed generations preserve legacy counts after updates", async t => {
  const backend = persistentDomain()
  const key = storageKeyOf("root")
  backend.state.records.set(key, { schema: 1, buckets: [{ source: "local", level: "low", count: 2, totalMs: 99, lastAt: 500 }] })
  backend.state.records.set(storageKeyOf("child"), { schema: 2, buckets: [{ source: "local", level: "low", count: 3, lastAt: 400 }] })
  backend.state.global = { schema: 1, dirty: false, overflow: false }
  const { tracker } = hostFixture(t, [], { storageDomain: backend })
  const report = await tracker.readReport(["root", "child"])
  assert.equal(report.legacyCounts, true)
  assert.deepEqual(report.decisionSummary, [{ source: "local", level: "low", count: 5, lastAt: 500 }])
  tracker.noteDecision({ sessionId: "root", decisionStats: { source: "local", level: "low", at: 200 } })
  await tracker.dispose()
  assert.deepEqual(backend.state.records.get(key), { schema: 2, legacyCounts: true, buckets: [{ source: "local", level: "low", count: 3, lastAt: 500 }] })
})
