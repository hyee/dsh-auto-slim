import assert from "node:assert/strict"
import test from "node:test"
import { createAutoDecisionTracker } from "../lib/auto-decision-tracker.js"
import { storageKeyOf } from "../lib/auto-decision-store.js"

function hostFixture(t, coverage, options = {}) {
  let listener
  const tracker = createAutoDecisionTracker({
    on(name, fn) {
      assert.equal(name, "agent/assistant-stream")
      listener = fn
      return () => { listener = undefined }
    },
  }, { ...options, coverage })
  t.after(tracker.dispose)
  return { tracker, emit: payload => listener?.(payload) }
}

test("Auto collects true attempts including header reuse, but counts each task once", t => {
  const { tracker, emit } = hostFixture(t, ["main", "delegation"])
  const sessionId = "root"
  const explicit = { provider: "provider", model: "model", reasoningEffort: "high" }
  let header = { config: explicit }
  const agent = { session: { id: sessionId, requestHeader: () => header } }
  const info = { scope: "main", taskId: "one", sessionId }
  tracker.trigger(info)
  tracker.trigger(info)
  const release = tracker.bindSession(sessionId, { ...info, reason: "local", selection: explicit })
  const send = (attemptId, turn = 1, step = 1, type = "start") => emit({ agent, frame: { type, attemptId, turn, step } })
  send("anything", 1, 1, "chunk")
  assert.equal(tracker.report(sessionId).requests, 0, "a header and non-start frame prove no new request")
  send("attempt-1")
  send("attempt-1")
  send("attempt-2")
  send("attempt-3", 1, 2)
  release()
  send("unbound", 2)
  const first = tracker.report(sessionId)
  assert.equal(first.logicalTasks, 1)
  assert.equal(first.applied, 1)
  assert.equal(first.unconfirmed, 0)
  assert.equal(first.requests, 3)
  assert.deepEqual(first.byEffort, [{ status: "explicit", effort: "high", requests: 3, byReason: [{ reason: "local", requests: 3 }] }])
  assert.deepEqual(first.recentRequests.map(row => row.attemptId), ["attempt-1", "attempt-2", "attempt-3"])
  assert.deepEqual(tracker.report(sessionId), first, "no clocks or transient metadata change an unchanged report")

  const child = { session: { id: "child", requestHeader: () => header } }
  const childInfo = { scope: "delegation", taskId: "second", sessionId, reason: "judge-failure:timeout" }
  const stopChild = tracker.bindSession("child", childInfo)
  header = { config: { ...explicit, reasoningEffort: "low" }, adapterDefaults: { reasoningEffort: true } }
  emit({ agent: child, frame: { type: "start", attemptId: "child:1", turn: 1, step: 1 } })
  header = { config: { ...explicit, reasoningEffort: "high" }, adapterDefaults: { reasoningEffort: true } }
  emit({ agent: child, frame: { type: "start", attemptId: "child:2", turn: 1, step: 1 } })
  stopChild()
  tracker.noteDecision({ ...childInfo, reason: "target-rejected" })
  tracker.noteDecision({ ...childInfo, reason: "target-rejected" })
  tracker.trigger({ ...info, taskId: "blocked-before-stream" })
  tracker.bindSession(sessionId, { ...info, taskId: "unknown-config", reason: "sk-private-error-text" })
  header = undefined
  send("no-config", 3)
  const report = tracker.report(sessionId)
  assert.deepEqual([report.logicalTasks, report.applied, report.unconfirmed, report.requests, report.fallbacks], [4, 2, 2, 6, 1])
  assert.deepEqual(report.byFallback, [{ reason: "judge-failure:timeout", tasks: 1 }, { reason: "target-rejected", tasks: 1 }])
  assert.deepEqual(report.byEffort.map(({ status, effort, requests }) => [status, effort, requests]), [
    ["explicit", "high", 3], ["model-default", undefined, 2], ["unconfirmed", undefined, 1],
  ])
  assert.deepEqual(report.recentRequests.slice(-3).map(row => [row.scope, row.adapterEffort, row.reason]), [
    ["delegation", "low", "judge-failure:timeout"], ["delegation", "high", "judge-failure:timeout"],
    ["main", undefined, "request-config-unavailable"],
  ])
  assert.equal(report.history, "live-only")
  assert.deepEqual(report.coverage, ["main", "delegation"])
  assert.equal(JSON.stringify(report).includes("sk-private"), false)
  assert.equal(tracker.report("child").requests, 0, "the result belongs to the parent panel")
})

test('Auto groups returned levels by task, independently of host attempts', t => {
  const { tracker, emit } = hostFixture(t, ['main', 'delegation', 'council'])
  const info = { sessionId: 'root', scope: 'delegation', taskId: 'task' }
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  tracker.noteDecision({ ...info, reason: 'judge', selection })
  tracker.noteDecision({ ...info, reason: 'judge-follow-up-reused', selection })
  tracker.noteDecision({ ...info, reason: 'selection-failed' })
  tracker.noteDecision({ ...info, taskId: 'default', reason: 'local-no-efforts', selection: { provider: 'p', model: 'm' } })
  tracker.trigger({ ...info, taskId: 'pending' })
  tracker.bindSession('child', { ...info, reason: 'judge', selection })
  const agent = { session: { id: 'child', requestHeader: () => ({ config: { ...selection, reasoningEffort: 'low' } }) } }
  emit({ agent, frame: { type: 'start', turn: 1, step: 1, attemptId: 'a' } })
  assert.deepEqual(tracker.report('root').byDecisionEffort, [
    { status: 'explicit', effort: 'high', tasks: 1 }, { status: 'model-default', tasks: 1 },
  ])
  assert.equal(tracker.report('root').byEffort[0].effort, 'low')
  assert.deepEqual(tracker.report('child').byDecisionEffort, [])
})

test("temporary same-session coordinator restores only a still-live binding", t => {
  const { tracker, emit } = hostFixture(t, ["main", "council"])
  const sessionId = "root"
  const config = { provider: "p", model: "m" }
  const agent = { session: { id: sessionId, requestHeader: () => ({ config }) } }
  const fire = id => emit({ agent, frame: { type: "start", attemptId: id, turn: 1, step: 1 } })
  const stopMain = tracker.bindSession(sessionId, { sessionId, taskId: "main", scope: "main" })
  const stopCouncil = tracker.bindSession(sessionId, { sessionId, taskId: "council", scope: "council" })
  fire("one")
  stopCouncil()
  fire("two")
  const stopNew = tracker.bindSession(sessionId, { sessionId, taskId: "next-council", scope: "council" })
  stopMain()
  stopNew()
  fire("ignored")
  assert.deepEqual(tracker.report(sessionId).recentRequests.map(row => row.taskId), ["council", "main"])
})

function memoryDomain({ openGate, put, close } = {}) {
  const records = new Map()
  const writes = []
  return { records, writes, async open(spec) {
    await openGate
    const table = {
      entries: () => records.entries(), get: key => records.get(key),
      async put(key, value) {
        const record = spec.tables.owners.valueSchema.parse(value)
        await put?.(key, record)
        records.set(key, structuredClone(record))
        writes.push(record)
      },
    }
    return { table: () => table, close: () => close?.() }
  } }
}

function startFrame(attemptId = "1", turn = 1, step = 1) {
  return { type: "start", attemptId, turn, step }
}

test("saved statistics merge with early live events after reload without reusing an Agent's attempt IDs", async t => {
  const store = memoryDomain()
  const role = { scope: "main", sessionId: "root", taskId: "task" }
  const selection = { provider: "p", model: "m", reasoningEffort: "high" }
  const legacy = hostFixture(t, ["main"], { storageDomain: store })
  legacy.tracker.trigger(role)
  const release = legacy.tracker.bindSession("root", { ...role, reason: "local", selection })
  const agent = { session: { id: "root", requestHeader: () => ({ config: selection }) } }
  legacy.emit({ agent, frame: startFrame() })
  legacy.emit({ agent, frame: startFrame() })
  release()
  assert.equal(legacy.tracker.report("root").requests, 1)
  assert.equal(store.writes.length, 0)
  await legacy.tracker.dispose()
  assert.equal(store.writes.length, 1)
  assert.equal(store.writes[0].clean, true)
  assert.notEqual(storageKeyOf("a_" + "0".repeat(64)), "a_" + "0".repeat(64))

  let releaseOpen
  const openGate = new Promise(resolve => { releaseOpen = resolve })
  const reopened = hostFixture(t, ["main"], {
    storageDomain: { async open(spec) { await openGate; return store.open(spec) } },
  })
  const current = { ...role, phase: "synthesis" }
  reopened.tracker.noteDecision({ ...current, reason: "local", selection })
  const stop = reopened.tracker.bindSession("root", { ...current, selection, reason: "local" })
  reopened.emit({ agent, frame: startFrame() })
  stop()
  assert.equal(reopened.tracker.report("root").requests, 1)
  releaseOpen()
  const after = await reopened.tracker.readReport("root")
  assert.deepEqual([after.history, after.storage, after.incomplete], ["retained", "persistent", false])
  assert.deepEqual([after.logicalTasks, after.applied, after.requests, after.matchedRequests], [1, 1, 2, 2])
  assert.deepEqual(after.bySynthesisEffort, [{ status: "explicit", effort: "high", tasks: 1 }])
  assert.deepEqual(after.recentRequests.map(row => row.phase), [undefined, "synthesis"])
  assert.equal(after.recentRequests.some(row => Object.hasOwn(row, "epoch")), false)
})

test("synthesis uses the original task while matched, mismatched and unverified requests stay distinct", t => {
  const { tracker, emit } = hostFixture(t, ["main"])
  const task = { scope: "main", sessionId: "root", taskId: "task" }
  const selection = { provider: "p", model: "m", reasoningEffort: "low" }
  const other = { ...selection, reasoningEffort: "high" }
  const lookup = { config: selection }
  const agent = { session: { id: "root", requestHeader: () => lookup } }
  tracker.noteDecision({ ...task, reason: "local", selection })
  const release = tracker.bindSession("root", { ...task, reason: "local", selection })
  emit({ agent, frame: startFrame("main") })
  const synthesis = { ...task, phase: "synthesis", reason: "judge", selection: other }
  tracker.noteDecision(synthesis)
  const end = tracker.bindSession("root", synthesis)
  emit({ agent, frame: startFrame("synth") })
  lookup.config = undefined
  emit({ agent, frame: startFrame("missing") })
  end()
  release()
  tracker.markIncomplete("root")
  const result = tracker.report("root")
  assert.deepEqual([result.logicalTasks, result.applied, result.requests, result.matchedRequests, result.mismatchedRequests, result.unverifiedRequests], [1, 1, 3, 1, 1, 1])
  assert.deepEqual(result.byDecisionEffort.map(row => row.effort), ["low"])
  assert.deepEqual(result.bySynthesisEffort.map(row => row.effort), ["high"])
  assert.equal(result.incomplete, true)
})

test("an unresolved storage write does not block the live agent or indefinitely hold teardown", async t => {
  const store = memoryDomain({ put: () => new Promise(() => {}) })
  const { tracker } = hostFixture(t, ["main"], { storageDomain: store,
    limits: { flushDelayMs: 0, writeTimeoutMs: 10, disposeTimeoutMs: 25 } })
  await tracker.readReport("root")
  tracker.trigger({ scope: "main", sessionId: "root", taskId: "task" })
  assert.equal(tracker.report("root").logicalTasks, 1)
  let watchdog
  try {
    await Promise.race([tracker.dispose(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("teardown waited for a stuck put")), 1000)
    })])
  } finally { clearTimeout(watchdog) }
  assert.equal(tracker.report("root").storage, "unavailable")
  assert.equal(tracker.report("root").incomplete, true)
})
