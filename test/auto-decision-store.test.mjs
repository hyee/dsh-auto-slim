import assert from "node:assert/strict"
import test from "node:test"
import {
  AUTO_DECISION_DOMAIN, AUTO_DECISION_DOMAIN_SPEC, AUTO_DECISION_LEGACY_DOMAIN, AUTO_DECISION_LIMITS,
  AUTO_DECISION_SCHEMA, AUTO_DECISION_VALUE_SCHEMA, createAutoDecisionPersistence, parseAggregateRecord,
  parseAutoDecisionMarker, parseDecisionStats, storageKeyOf,
} from "../lib/auto-decision-store.js"

const keyA = `a_${"1".repeat(64)}`
const bucket = (source, level, count, totalMs, lastAt) => ({ source, level, count, totalMs, lastAt })

test("aggregate records keep only sorted bounded numeric buckets and reject unsafe fields", () => {
  const raw = {
    schema: 1,
    sessionId: "must-not-survive",
    taskId: "must-not-survive",
    buckets: [
      bucket("model", "high", 2, 20, 200),
      bucket("local", null, 1, 5, 100),
      bucket("local", "high", 3, 30, 300),
    ],
  }
  const parsed = parseAggregateRecord(raw)
  assert.deepEqual(parsed, {
    schema: 2, legacyCounts: true,
    buckets: [
      { source: "local", level: null, count: 1, lastAt: 100 },
      { source: "local", level: "high", count: 3, lastAt: 300 },
      { source: "model", level: "high", count: 2, lastAt: 200 },
    ],
  })
  assert.deepEqual(Object.keys(parsed), ["schema", "buckets", "legacyCounts"])
  assert.equal(JSON.stringify(parsed).includes("must-not-survive"), false)
  assert.deepEqual(AUTO_DECISION_VALUE_SCHEMA.parse(parsed), parsed)

  const rejects = [
    { schema: 3, buckets: [] },
    { schema: 2, buckets: [{ source: "local", count: 1, lastAt: 2 }] },
    { schema: 1, buckets: "x" },
    { schema: 1, buckets: [bucket("other", "high", 1, 1, 1)] },
    { schema: 1, buckets: [bucket("local", "", 1, 1, 1)] },
    { schema: 1, buckets: [bucket("local", "x".repeat(AUTO_DECISION_LIMITS.levelChars + 1), 1, 1, 1)] },
    { schema: 1, buckets: [bucket("local", "high", 0, 1, 1)] },
    { schema: 1, buckets: [bucket("local", "high", 1.5, 1, 1)] },
    { schema: 1, buckets: [bucket("local", "high", 1, -1, 1)] },
    { schema: 1, buckets: [bucket("local", "high", 1, Number.MAX_SAFE_INTEGER + 1, 1)] },
    { schema: 1, buckets: [bucket("local", "high", 1, 1, 1.5)] },
    { schema: 1, buckets: [bucket("local", "high", 1, 1, 1), bucket("local", "high", 2, 2, 2)] },
    { schema: 1, buckets: Array.from({ length: AUTO_DECISION_LIMITS.buckets + 1 }, (_, index) =>
      bucket("local", `l${index}`, 1, 1, index)) },
  ]
  for (const invalid of rejects) {
    assert.equal(AUTO_DECISION_VALUE_SCHEMA.safeParse(invalid).success, false)
    assert.throws(() => parseAggregateRecord(invalid), /invalid auto decision record/)
  }
  assert.throws(() => parseAggregateRecord({ schema: 1, buckets: [bucket("local", "high", 1, 1, 1)] },
    { ...AUTO_DECISION_LIMITS, recordChars: 10 }), /record exceeds the payload bound/)
})

test("decision stats validation accepts only safe local/model samples", () => {
  assert.deepEqual(parseDecisionStats({ source: "local", level: null, durationMs: 0, at: 1 }),
    { source: "local", level: null, at: 1 })
  assert.deepEqual(parseDecisionStats({ source: "model", level: "high", durationMs: 12, at: 1700000000000, extra: true }),
    { source: "model", level: "high", at: 1700000000000 })
  for (const invalid of [
    null, undefined, "stats", [],
    { source: "other", level: "high", durationMs: 1, at: 1 },
    { source: "local", level: "", durationMs: 1, at: 1 },
    { source: "local", level: 7, durationMs: 1, at: 1 },
    { source: "local", level: "bad\u0000level", durationMs: 1, at: 1 },
    { source: "local", level: "x".repeat(AUTO_DECISION_LIMITS.levelChars + 1), durationMs: 1, at: 1 },
    { source: "local", at: 1 },
    { source: "local", level: undefined, at: 1 },
    { source: "local", level: "high", durationMs: 1, at: -1 },
    { source: "local", level: "high", durationMs: 1, at: 0 },
    { source: "local", level: "high", durationMs: 1, at: 8_640_000_000_000_001 },
    { source: "local", level: "high", durationMs: 1, at: 1.5 },
    { source: "local", level: "high", at: Number.MAX_SAFE_INTEGER + 1 },
  ]) assert.equal(parseDecisionStats(invalid), undefined)
})

test("the marker is only dirty/overflow and malformed markers fail safe", () => {
  assert.deepEqual(parseAutoDecisionMarker({ schema: 1, dirty: false, overflow: false, future: true }),
    { schema: 2, dirty: false, overflow: false })
  assert.deepEqual(parseAutoDecisionMarker({ schema: 1, dirty: true, overflow: true }),
    { schema: 2, dirty: true, overflow: true })
  assert.deepEqual(parseAutoDecisionMarker({ schema: 1, dirty: true, overflow: false, gaps: [keyA] }),
    { schema: 2, dirty: true, overflow: false })
  for (const malformed of [null, undefined, [], "marker", {}, { schema: 1, dirty: false },
    { schema: 1, dirty: false, overflow: "no" }, { schema: 3, dirty: false, overflow: false }]) {
    assert.deepEqual(parseAutoDecisionMarker(malformed), { schema: 2, dirty: true, overflow: true })
  }
})

test("the new aggregate domain has its own name, version, schema and marker global", () => {
  assert.equal(AUTO_DECISION_DOMAIN, "dsh_auto_slim_auto_aggregates")
  assert.equal(AUTO_DECISION_LEGACY_DOMAIN, "dsh_auto_slim_auto_decisions")
  assert.equal(AUTO_DECISION_DOMAIN_SPEC.name, AUTO_DECISION_DOMAIN)
  assert.equal(AUTO_DECISION_DOMAIN_SPEC.version, AUTO_DECISION_SCHEMA)
  assert.equal(AUTO_DECISION_DOMAIN_SPEC.version, 2)
  assert.deepEqual(AUTO_DECISION_DOMAIN_SPEC.compatibleVersions, [1])
  assert.equal(AUTO_DECISION_DOMAIN_SPEC.layout, "per-record")
  assert.deepEqual(Object.keys(AUTO_DECISION_DOMAIN_SPEC.tables), ["owners"])
  assert.deepEqual(AUTO_DECISION_DOMAIN_SPEC.global.initial,
    { schema: 2, dirty: true, overflow: true, uninitialized: true })
  assert.deepEqual(parseAutoDecisionMarker(AUTO_DECISION_DOMAIN_SPEC.global.initial),
    { schema: 2, dirty: true, overflow: true, uninitialized: true })
  assert.equal(AUTO_DECISION_DOMAIN_SPEC.global.schema.safeParse(null).success, false)
  assert.equal(AUTO_DECISION_DOMAIN_SPEC.global.schema.parse({ schema: 99, dirty: false, overflow: false }).overflow, true)
  assert.equal(AUTO_DECISION_LIMITS.aggregates, 1024)
})

test("aggregate persistence reads keyed entries, passes marker state, and never puts raw session ids", async () => {
  const state = { records: new Map(), global: null, puts: [], deletes: [], markers: [] }
  const storageDomain = { async open(spec) {
    return {
      global: {
        get: () => state.global ?? spec.global.initial,
        async set(value) {
          const parsed = spec.global.schema.parse(value)
          state.markers.push(parsed)
          state.global = structuredClone(parsed)
        },
      },
      table: () => ({
        get: key => state.records.get(key),
        entries: () => [...state.records.entries()][Symbol.iterator](),
        async put(key, value) {
          state.puts.push(key)
          state.records.set(key, spec.tables.owners.valueSchema.parse(value))
        },
        async delete(key) {
          state.deletes.push(key)
          return state.records.delete(key)
        },
      }),
      close: async () => {},
    }
  } }
  const sessionId = "raw-session-id-must-not-persist"
  const key = storageKeyOf(sessionId)
  state.records.set(key, { schema: 1, buckets: [bucket("model", "low", 3, 9, 900)] })
  state.global = { schema: 1, dirty: true, overflow: true }
  const contexts = []
  const persistence = createAutoDecisionPersistence({
    storageDomain,
    limits: { aggregates: 2, flushDelayMs: 60000, retryBackoffMs: 0, writeTimeoutMs: 50, disposeTimeoutMs: 500 },
    hydrate(entries, context) {
      contexts.push({ entries, context })
      return { dirty: [], evict: [], overflow: context.overflow }
    },
    snapshot(sessionKey) {
      if (sessionKey !== key) return undefined
      return { schema: 2, buckets: [{ source: "local", level: null, count: 1, lastAt: 1000 }] }
    },
  })
  await persistence.ready()
  assert.deepEqual(contexts[0].context, { dirty: true, overflow: true })
  assert.deepEqual(contexts[0].entries, [{ key, record: { schema: 2, buckets: [{ source: "model", level: "low", count: 3, lastAt: 900 }], legacyCounts: true } }])
  assert.equal(persistence.status(), "persistent")
  assert.equal(persistence.canEvict(key), true)
  persistence.schedule(key)
  await persistence.flush()
  assert.deepEqual(state.puts, [key])
  assert.deepEqual(state.records.get(key), { schema: 2, buckets: [{ source: "local", level: null, count: 1, lastAt: 1000 }] })
  persistence.schedule(key)
  assert.equal(await persistence.dispose(), true)
  assert.equal(state.global.dirty, false)
  assert.equal(state.global.overflow, true)
  assert.equal(JSON.stringify([...state.records.keys(), ...state.records.values()]).includes(sessionId), false)
  await persistence.ready()

  const noDeleteState = { records: new Map(), global: null }
  let openedSpec
  const withoutDelete = createAutoDecisionPersistence({
    storageDomain: { async open(spec) {
      openedSpec = spec
      return {
        global: { get: () => noDeleteState.global ?? spec.global.initial, set: async value => { noDeleteState.global = value } },
        table: () => ({
          get: () => undefined,
          entries: () => [][Symbol.iterator](),
          put: async () => {},
        }),
        close: async () => {},
      }
    } },
    limits: { aggregates: 2, flushDelayMs: 60000, retryBackoffMs: 0, writeTimeoutMs: 50, disposeTimeoutMs: 500 },
    hydrate() { return [] },
    snapshot() { return undefined },
  })
  await withoutDelete.ready()
  assert.equal(openedSpec.name, "dsh_auto_slim_auto_aggregates")
  assert.equal(withoutDelete.canEvict(), false)
  assert.equal(await withoutDelete.dispose(), true)
})

test("a failed aggregate write retries at its first deadline despite unrelated ordinary writes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const key = storageKeyOf("root")
  const otherKey = storageKeyOf("other")
  const state = {
    records: new Map(), global: { schema: 1, dirty: false, overflow: false }, puts: [], fail: true,
  }
  const putsOf = id => state.puts.filter(item => item === id).length
  const persistence = createAutoDecisionPersistence({
    storageDomain: { async open(spec) {
      return {
        global: {
          get: () => state.global,
          async set(value) {
            state.global = spec.global.schema.parse(value)
          },
        },
        table: () => ({
          get: id => state.records.get(id),
          entries: () => state.records.entries(),
          async put(id, value) {
            state.puts.push(id)
            if (state.fail) {
              const error = new Error("EIO")
              error.code = "EIO"
              throw error
            }
            state.records.set(id, spec.tables.owners.valueSchema.parse(value))
          },
        }),
        close: async () => {},
      }
    } },
    limits: { flushDelayMs: 1000, retryBackoffMs: 0, writeTimeoutMs: 50, disposeTimeoutMs: 500 },
    hydrate() { return [] },
    snapshot() { return { schema: 2, buckets: [{ source: "local", level: "low", count: 1, lastAt: 100 }] } },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await persistence.ready()
  persistence.schedule(key)
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(putsOf(key), AUTO_DECISION_LIMITS.writeAttempts)
  assert.equal(state.records.size, 0)
  assert.equal(state.global.dirty, true)

  state.fail = false
  for (let index = 0; index < 3; index += 1) {
    persistence.schedule(otherKey)
    t.mock.timers.tick(1000)
    await settle()
    assert.equal(state.records.has(otherKey), true, "ordinary writes keep succeeding while the retry is pending")
  }
  assert.equal(putsOf(otherKey), 3)
  assert.equal(state.records.has(key), false)

  t.mock.timers.tick(26_999)
  await settle()
  assert.equal(putsOf(key), AUTO_DECISION_LIMITS.writeAttempts, "ordinary traffic must not reset the failed record's deadline")
  assert.equal(state.records.has(key), false)

  t.mock.timers.tick(1)
  await settle()
  assert.equal(putsOf(key), AUTO_DECISION_LIMITS.writeAttempts + 1)
  assert.deepEqual(state.records.get(key), { schema: 2, buckets: [{ source: "local", level: "low", count: 1, lastAt: 100 }] })
  assert.equal(state.global.dirty, true, "the dirty marker is left for explicit finalization")
})

test('per-record stores silently hiding v1 rows or the marker cannot accept a v2 write', async () => {
  for (const hidden of ['owners', 'marker']) {
    const row = { schema: 1, buckets: [bucket('local', 'high', 1, 50, 100)] }
    const marker = { schema: 1, dirty: false, overflow: false }
    const opened = [], mutations = []
    const storageDomain = { async open(spec) {
      opened.push(spec.version)
      const records = new Map(spec.version === 2 && hidden === 'owners' ? [] : [[keyA, row]])
      return {
        global: { get: () => spec.version === 2 && hidden === 'marker' ? spec.global.initial : marker, set: v => mutations.push(v) },
        table: () => ({ entries: () => records.entries(), get: id => records.get(id),
          put: id => mutations.push(id), delete: id => mutations.push(id) }),
        close() {},
      }
    } }
    const persistence = createAutoDecisionPersistence({ storageDomain, snapshot: () => ({ schema: 2, buckets: [] }) })
    persistence.schedule(keyA)
    await persistence.flush()
    assert.deepEqual(opened, [1, 2])
    assert.equal(persistence.status(), 'unavailable')
    assert.equal(await persistence.dispose(), false)
    assert.deepEqual(mutations, [])
  }
})
