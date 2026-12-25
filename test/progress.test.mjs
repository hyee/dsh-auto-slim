// Progress snapshot core tests.
//
// The tracker consumes only the dispatcher/council pre-attempt signal contract
// and the task ledger's private progress facts. These tests drive the public
// tracker surface (onProgress, onLedgerEvent, snapshot, getProgressTracker)
// with direct private facts plus the real host event subscription. They never
// boot a host or touch real session data.
import assert from 'node:assert/strict'
import test from 'node:test'
import { SAFE_REASON_CODES, createProgressTracker, getProgressTracker } from '../lib/progress.js'
import { RUNTIME_REASONS, SAFE_REASON_CODES as SHARED_SAFE_REASON_CODES } from '../lib/runtime-contract.js'
import { createTaskLedger, stableTaskId } from '../lib/task-ledger.js'

function createHostContext() {
  const listeners = new Map()
  return {
    ctx: {
      on(name, listener) {
        const set = listeners.get(name) ?? new Set()
        set.add(listener)
        listeners.set(name, set)
        return () => set.delete(listener)
      },
    },
    emit(name, info) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(info)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
  }
}

const digest = label => stableTaskId('progress-test', label)

function begin(taskId, overrides = {}) {
  return {
    type: 'attempt.begin',
    parentId: 's1',
    role: 'fixer',
    taskId,
    attemptId: 'a1',
    attempt: 1,
    retry: false,
    continuation: false,
    ...overrides,
  }
}

function state(taskId, overrides = {}) {
  return {
    type: 'attempt.state',
    parentId: 's1',
    role: 'fixer',
    taskId,
    attemptId: 'a1',
    attempt: 1,
    ...overrides,
  }
}

function judge(taskId, overrides = {}) {
  return {
    type: 'attempt.judge',
    parentId: 's1',
    taskId,
    attemptId: 'a1',
    ...overrides,
  }
}

function itemOf(tracker, sessionId, taskId) {
  return tracker.snapshot(sessionId).items.find(item => item.id === taskId)
}

test('snapshot is session-isolated, read-only, and reports only real queue phases', () => {
  const host = createHostContext()
  assert.equal(getProgressTracker(host.ctx), undefined)
  const tracker = createProgressTracker(host.ctx)
  assert.equal(getProgressTracker(host.ctx), tracker)

  assert.deepEqual(tracker.snapshot('s1'), { sessionId: 's1', items: [] })
  assert.equal(host.count('subagent/start'), 1)

  const id = stableTaskId('task', 'queue')
  tracker.onProgress({ parentId: 's1', taskId: id, role: 'explorer', stage: 'waiting', attempt: 1 })
  assert.deepEqual(tracker.snapshot('s1'), {
    sessionId: 's1',
    items: [{ id, role: 'explorer', stage: 'waiting', attempt: 1, waited: true }],
  })
  assert.deepEqual(tracker.snapshot('s2'), { sessionId: 's2', items: [] })

  tracker.onProgress({ parentId: 's1', taskId: id, role: 'explorer', stage: 'starting', attempt: 1 })
  assert.deepEqual(tracker.snapshot('s1').items, [
    { id, role: 'explorer', stage: 'starting', attempt: 1, waited: true },
  ])

  // A returned snapshot is a copy: mutating it cannot corrupt the tracker.
  const copy = tracker.snapshot('s1')
  copy.items.push({ id: 'forged', role: 'explorer', stage: 'running' })
  copy.items[0].stage = 'completed'
  assert.deepEqual(tracker.snapshot('s1').items, [
    { id, role: 'explorer', stage: 'starting', attempt: 1, waited: true },
  ])

  tracker.dispose()
  assert.equal(getProgressTracker(host.ctx), undefined)
  assert.equal(host.count('subagent/start'), 0)
  assert.deepEqual(tracker.snapshot('s1'), { sessionId: 's1', items: [] })
})

test('ledger states, real judge usage and a matched host start drive the stages', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const taskId = digest('lifecycle')

  tracker.onLedgerEvent(begin(taskId))
  assert.deepEqual(itemOf(tracker, 's1', taskId), {
    id: taskId, role: 'fixer', stage: 'starting', attempt: 1,
  })

  tracker.onLedgerEvent(judge(taskId))
  assert.deepEqual(itemOf(tracker, 's1', taskId), {
    id: taskId, role: 'fixer', stage: 'judging', attempt: 1, judged: true,
  })
  // A judge for an unrelated task never creates a delegation item.
  tracker.onLedgerEvent(judge(digest('not-delegated')))
  assert.equal(tracker.snapshot('s1').items.length, 1)

  tracker.onLedgerEvent(state(taskId, { attemptId: 'a1', attempt: 1, state: 'admitted' }))
  assert.deepEqual(itemOf(tracker, 's1', taskId), {
    id: taskId, role: 'fixer', stage: 'starting', attempt: 1, judged: true,
  })

  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a1', attempt: 1, state: 'dispatched', childId: 'child-1',
  }))
  // The activation handle alone is not startup proof.
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'starting')

  // A start for another parent or another child is not this attempt's proof.
  host.emit('subagent/start', { id: 'child-1', parentSessionId: 'other', runId: 'run-0' })
  host.emit('subagent/start', { id: 'child-2', parentSessionId: 's1', runId: 'run-0' })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'starting')

  host.emit('subagent/start', { id: 'child-1', parentSessionId: 's1', runId: 'run-1' })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'running')

  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a1', attempt: 1, state: 'running', childId: 'child-1',
  }))
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'running')

  // Auxiliary "starting" can never pull a confirmed run backwards.
  tracker.onProgress({ parentId: 's1', taskId, role: 'fixer', stage: 'starting', attempt: 1 })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'running')

  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a1', attempt: 1, state: 'succeeded', childId: 'child-1',
  }))
  assert.deepEqual(itemOf(tracker, 's1', taskId), {
    id: taskId, role: 'fixer', stage: 'completed', attempt: 1, judged: true,
  })

  // A late judge or stale old-attempt state cannot reopen a finished attempt.
  tracker.onLedgerEvent(judge(taskId))
  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a0', attempt: 1, state: 'failed', reason: 'child-error',
  }))
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'completed')
  tracker.dispose()
})

test('continuation is not retry or fallback and never reuses the previous start', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const taskId = digest('continuation')

  tracker.onLedgerEvent(begin(taskId))
  tracker.onLedgerEvent(state(taskId, { state: 'admitted' }))
  tracker.onLedgerEvent(state(taskId, { state: 'dispatched', childId: 'child-x' }))
  host.emit('subagent/start', { id: 'child-x', parentSessionId: 's1', runId: 'run-1' })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'running')
  tracker.onLedgerEvent(state(taskId, { state: 'succeeded', childId: 'child-x' }))

  // The same logical task continues on the same child with a new request.
  tracker.onLedgerEvent(begin(taskId, {
    attemptId: 'a2', attempt: 2, continuation: true,
  }))
  assert.deepEqual(itemOf(tracker, 's1', taskId), {
    id: taskId, role: 'fixer', stage: 'starting', attempt: 2,
  })

  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a2', attempt: 2, state: 'admitted',
  }))
  // The accepted continuation still has no start evidence.
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'starting')
  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a2', attempt: 2, state: 'dispatched', childId: 'child-x',
  }))
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'starting',
    'the earlier run start must not prove the continuation started')

  // Replaying the previous run start is ignored too.
  host.emit('subagent/start', { id: 'child-x', parentSessionId: 's1', runId: 'run-1' })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'starting')

  host.emit('subagent/start', { id: 'child-x', parentSessionId: 's1', runId: 'run-2' })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'running')
  assert.equal(Object.hasOwn(itemOf(tracker, 's1', taskId), 'fallbackIndex'), false)
  tracker.dispose()
})

test('expert retries are fallbacks with a 1-based index while councillor retries are retries', () => {
  const tracker = createProgressTracker(createHostContext().ctx)
  const expertTask = digest('expert-fallback')
  tracker.onLedgerEvent(begin(expertTask))
  tracker.onLedgerEvent(state(expertTask, { state: 'failed', reason: 'preflight-failed' }))
  assert.deepEqual(itemOf(tracker, 's1', expertTask), {
    id: expertTask, role: 'fixer', stage: 'failed', attempt: 1, reasonCode: 'preflight-failed',
  })

  tracker.onLedgerEvent(begin(expertTask, {
    attemptId: 'a2', attempt: 2, retry: true,
  }))
  assert.deepEqual(itemOf(tracker, 's1', expertTask), {
    id: expertTask, role: 'fixer', stage: 'fallback', attempt: 2, fallbackIndex: 1,
  })
  tracker.onLedgerEvent(state(expertTask, {
    attemptId: 'a2', attempt: 2, state: 'failed', reason: 'ambiguous-delivery',
  }))
  assert.equal(itemOf(tracker, 's1', expertTask).reasonCode, 'ambiguous-delivery')
  tracker.onLedgerEvent(begin(expertTask, {
    attemptId: 'a3', attempt: 3, retry: true,
  }))
  assert.deepEqual(itemOf(tracker, 's1', expertTask), {
    id: expertTask, role: 'fixer', stage: 'fallback', attempt: 3, fallbackIndex: 2,
  })
  tracker.onLedgerEvent(state(expertTask, {
    attemptId: 'a3', attempt: 3, state: 'succeeded', childId: 'child-fallback',
  }))
  assert.equal(itemOf(tracker, 's1', expertTask).fallbackIndex, 2)

  // A continuation of that successful fallback keeps the candidate identity.
  tracker.onLedgerEvent(begin(expertTask, {
    attemptId: 'a4', attempt: 4, continuation: true,
  }))
  assert.deepEqual(itemOf(tracker, 's1', expertTask), {
    id: expertTask, role: 'fixer', stage: 'starting', attempt: 4, fallbackIndex: 2,
  })

  const seatTask = digest('councillor-retry')
  tracker.onLedgerEvent(begin(seatTask, { role: 'councillor-alpha' }))
  tracker.onLedgerEvent(state(seatTask, {
    role: 'councillor-alpha', state: 'failed', reason: 'SEAT_FAILED',
  }))
  tracker.onLedgerEvent(begin(seatTask, {
    role: 'councillor-alpha', attemptId: 'a2', attempt: 2, retry: true,
  }))
  assert.deepEqual(itemOf(tracker, 's1', seatTask), {
    id: seatTask, role: 'councillor-alpha', stage: 'retrying', attempt: 2,
  })
  tracker.dispose()
})

test('waiting overlays show for pre-opened attempts and yield to persisted ledger states', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)

  // The council pre-opens the first seat attempt, then that real wait begins.
  const firstSeat = digest('first-seat')
  tracker.onLedgerEvent(begin(firstSeat, { role: 'councillor-beta' }))
  tracker.onProgress({
    parentId: 's1', taskId: firstSeat, role: 'councillor-beta', stage: 'waiting', attempt: 1,
  })
  assert.deepEqual(itemOf(tracker, 's1', firstSeat), {
    id: firstSeat, role: 'councillor-beta', stage: 'waiting', attempt: 1, waited: true,
  })
  tracker.onProgress({
    parentId: 's1', taskId: firstSeat, role: 'councillor-beta', stage: 'starting', attempt: 1,
  })
  assert.deepEqual(itemOf(tracker, 's1', firstSeat), {
    id: firstSeat, role: 'councillor-beta', stage: 'starting', attempt: 1, waited: true,
  })
  // The ledger admission and terminal states end the wait.
  tracker.onLedgerEvent(state(firstSeat, {
    role: 'councillor-beta', state: 'admitted',
  }))
  assert.deepEqual(itemOf(tracker, 's1', firstSeat), {
    id: firstSeat, role: 'councillor-beta', stage: 'starting', attempt: 1, waited: true,
  })

  // The first seat's queue times out; the ledger closes the pre-opened attempt.
  tracker.onProgress({
    parentId: 's1', taskId: firstSeat, role: 'councillor-beta', stage: 'waiting', attempt: 1,
  })
  tracker.onLedgerEvent(state(firstSeat, {
    role: 'councillor-beta', state: 'failed', reason: 'ADMISSION_TIMEOUT',
  }))
  assert.deepEqual(itemOf(tracker, 's1', firstSeat), {
    id: firstSeat,
    role: 'councillor-beta',
    stage: 'failed',
    attempt: 1,
    reasonCode: 'ADMISSION_TIMEOUT',
    waited: true,
  })

  // A failed first attempt, a real second wait, then the second attempt.
  const secondSeat = digest('second-wait')
  tracker.onLedgerEvent(begin(secondSeat, { role: 'councillor-alpha' }))
  tracker.onLedgerEvent(state(secondSeat, {
    role: 'councillor-alpha', state: 'failed', reason: 'SEAT_FAILED',
  }))
  tracker.onProgress({
    parentId: 's1', taskId: secondSeat, role: 'councillor-alpha', stage: 'waiting', attempt: 2,
  })
  assert.deepEqual(itemOf(tracker, 's1', secondSeat), {
    id: secondSeat,
    role: 'councillor-alpha',
    stage: 'waiting',
    attempt: 2,
    waited: true,
  })
  tracker.onProgress({
    parentId: 's1', taskId: secondSeat, role: 'councillor-alpha', stage: 'starting', attempt: 2,
  })
  assert.equal(itemOf(tracker, 's1', secondSeat).stage, 'starting')
  tracker.onLedgerEvent(begin(secondSeat, {
    role: 'councillor-alpha', attemptId: 'a2', attempt: 2, retry: true,
  }))
  assert.deepEqual(itemOf(tracker, 's1', secondSeat), {
    id: secondSeat,
    role: 'councillor-alpha',
    stage: 'retrying',
    attempt: 2,
    waited: true,
  })

  // A pre-attempt admission failure with no ledger attempt is still shown.
  const early = digest('early-failure')
  tracker.onProgress({
    parentId: 's1', taskId: early, role: 'designer', stage: 'failed', reasonCode: 'CAPACITY_UNAVAILABLE',
  })
  assert.deepEqual(itemOf(tracker, 's1', early), {
    id: early, role: 'designer', stage: 'failed', reasonCode: 'CAPACITY_UNAVAILABLE',
  })

  // Auxiliary failure for an already confirmed active attempt is ignored.
  const active = digest('aux-active')
  tracker.onLedgerEvent(begin(active))
  tracker.onLedgerEvent(state(active, { state: 'admitted' }))
  tracker.onProgress({
    parentId: 's1', taskId: active, role: 'fixer', stage: 'failed', attempt: 1, reasonCode: 'NO_CAPACITY',
  })
  assert.equal(itemOf(tracker, 's1', active).stage, 'starting')
  tracker.dispose()
})

test('duplicate refusals keep confirmed state while a reopened unreconciled gate is visible', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const taskId = digest('duplicate')

  tracker.onLedgerEvent(begin(taskId))
  tracker.onLedgerEvent(state(taskId, { state: 'admitted' }))
  tracker.onLedgerEvent(state(taskId, { state: 'dispatched', childId: 'child-d' }))
  host.emit('subagent/start', { id: 'child-d', parentSessionId: 's1', runId: 'run-d' })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'running')

  tracker.onProgress({
    parentId: 's1', taskId, role: 'fixer', stage: 'waiting', attempt: 2,
  })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'running',
    'a duplicate waiting signal cannot replace a confirmed run')
  for (const reason of ['duplicate', 'attempt-active', 'retry-denied', 'continuation-denied']) {
    tracker.onLedgerEvent({
      type: 'attempt.gate',
      parentId: 's1', role: 'fixer', taskId, reason, attempt: 1, state: 'running',
    })
    assert.deepEqual(itemOf(tracker, 's1', taskId), {
      id: taskId, role: 'fixer', stage: 'running', attempt: 1,
    }, reason)
  }

  // After a terminal state the same refusals still cannot overwrite it.
  tracker.onLedgerEvent(state(taskId, { state: 'succeeded', childId: 'child-d' }))
  tracker.onLedgerEvent({
    type: 'attempt.gate',
    parentId: 's1', role: 'fixer', taskId, reason: 'duplicate', attempt: 1, state: 'succeeded',
  })
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'completed')

  // Reopen: the ledger reports a persisted unfinished attempt as unreconciled.
  const reopened = digest('reopened')
  tracker.onLedgerEvent({
    type: 'attempt.gate',
    parentId: 's1',
    role: 'explorer',
    taskId: reopened,
    reason: 'unreconciled',
    attempt: 1,
    state: 'running',
    lastReason: 'started-before-reject',
  })
  assert.deepEqual(itemOf(tracker, 's1', reopened), {
    id: reopened,
    role: 'explorer',
    stage: 'unreconciled',
    attempt: 1,
    reasonCode: 'started-before-reject',
  })
  // A stale unreconciled gate for an older attempt cannot replace a newer one.
  tracker.onLedgerEvent(begin(reopened, {
    attemptId: 'a2', attempt: 2, retry: true, role: 'explorer',
  }))
  tracker.onLedgerEvent({
    type: 'attempt.gate',
    parentId: 's1', role: 'explorer', taskId: reopened, reason: 'unreconciled',
    attempt: 1, state: 'running',
  })
  assert.equal(itemOf(tracker, 's1', reopened).stage, 'fallback')
  tracker.dispose()
})

test('persistence failures degrade conservatively and late writes are ignored', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)

  const notStarted = digest('persist-before-start')
  tracker.onLedgerEvent(begin(notStarted))
  tracker.onLedgerEvent(state(notStarted, { state: 'admitted' }))
  tracker.onLedgerEvent({
    type: 'attempt.write-failure',
    parentId: 's1', role: 'fixer', taskId: notStarted, attemptId: 'a1', attempt: 1,
    state: 'admitted', cause: 'persistence',
  })
  assert.deepEqual(itemOf(tracker, 's1', notStarted), {
    id: notStarted, role: 'fixer', stage: 'failed', attempt: 1, reasonCode: 'persistence',
  })
  // The unpersisted later state never becomes authoritative.
  tracker.onLedgerEvent(state(notStarted, { state: 'succeeded', childId: 'child-n' }))
  assert.equal(itemOf(tracker, 's1', notStarted).stage, 'failed')

  const started = digest('persist-after-start')
  tracker.onLedgerEvent(begin(started))
  tracker.onLedgerEvent(state(started, { state: 'admitted' }))
  tracker.onLedgerEvent(state(started, { state: 'dispatched', childId: 'child-s' }))
  host.emit('subagent/start', { id: 'child-s', parentSessionId: 's1', runId: 'run-s' })
  assert.equal(itemOf(tracker, 's1', started).stage, 'running')
  tracker.onLedgerEvent({
    type: 'attempt.write-failure',
    parentId: 's1', role: 'fixer', taskId: started, attemptId: 'a1', attempt: 1,
    state: 'succeeded', childId: 'child-s', cause: 'persistence',
  })
  assert.deepEqual(itemOf(tracker, 's1', started), {
    id: started, role: 'fixer', stage: 'unreconciled', attempt: 1, reasonCode: 'persistence',
  })
  tracker.onLedgerEvent(state(started, { state: 'succeeded', childId: 'child-s' }))
  assert.equal(itemOf(tracker, 's1', started).stage, 'unreconciled')
  host.emit('subagent/start', { id: 'child-s', parentSessionId: 's1', runId: 'run-s-late' })
  assert.equal(itemOf(tracker, 's1', started).stage, 'unreconciled',
    'a persistence-degraded item is never revived by a host start')

  // An attempt-creation persistence failure degrades to a failed item.
  const neverCreated = digest('persist-create')
  tracker.onLedgerEvent({
    type: 'attempt.gate',
    parentId: 's1', role: 'fixer', taskId: neverCreated,
    reason: 'persistence', attempt: 0, nextAttempt: 1,
  })
  assert.deepEqual(itemOf(tracker, 's1', neverCreated), {
    id: neverCreated, role: 'fixer', stage: 'failed', attempt: 1, reasonCode: 'persistence',
  })
  tracker.dispose()
})

test('late old-attempt events cannot overwrite the next attempt', () => {
  const tracker = createProgressTracker(createHostContext().ctx)
  const taskId = digest('late-events')

  tracker.onLedgerEvent(begin(taskId))
  tracker.onLedgerEvent(state(taskId, { state: 'admitted' }))
  tracker.onLedgerEvent(state(taskId, { state: 'failed', reason: 'preflight-failed' }))
  tracker.onLedgerEvent(begin(taskId, {
    attemptId: 'a2', attempt: 2, retry: true,
  }))
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'fallback')

  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a1', attempt: 1, state: 'succeeded', childId: 'old-child',
  }))
  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a2', attempt: 1, state: 'succeeded', childId: 'old-child',
  }))
  tracker.onLedgerEvent(judge(taskId, { attemptId: 'a1' }))
  tracker.onProgress({
    parentId: 's1', taskId, role: 'fixer', stage: 'waiting', attempt: 1,
  })
  assert.deepEqual(itemOf(tracker, 's1', taskId), {
    id: taskId, role: 'fixer', stage: 'fallback', attempt: 2, fallbackIndex: 1,
  })

  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a2', attempt: 2, state: 'succeeded', childId: 'new-child',
  }))
  tracker.onLedgerEvent(state(taskId, {
    attemptId: 'a1', attempt: 1, state: 'failed', childId: 'old-child', reason: 'child-error',
  }))
  assert.equal(itemOf(tracker, 's1', taskId).stage, 'completed')
  tracker.dispose()
})

test('retention is bounded per session and the whole tracker stays bounded', () => {
  const tracker = createProgressTracker(createHostContext().ctx, { maxItems: 3, maxSessions: 2 })
  const [t1, t2, t3, t4, t5] = ['t1', 't2', 't3', 't4', 't5'].map(digest)

  for (const [index, taskId] of [t1, t2, t3].entries()) {
    tracker.onLedgerEvent(begin(taskId, { attemptId: 'a1', attempt: 1 }))
    tracker.onLedgerEvent(state(taskId, {
      state: 'succeeded', childId: `child-${index}`,
    }))
  }
  tracker.onProgress({ parentId: 's1', taskId: t4, role: 'fixer', stage: 'waiting' })
  let items = tracker.snapshot('s1').items
  assert.equal(items.length, 3)
  assert.deepEqual(items.map(item => item.id), [t4, t3, t2])

  tracker.onProgress({ parentId: 's1', taskId: t5, role: 'fixer', stage: 'waiting' })
  items = tracker.snapshot('s1').items
  assert.deepEqual(items.map(item => item.id), [t5, t4, t3])
  assert.deepEqual(items.map(item => item.stage), ['waiting', 'waiting', 'completed'])

  // Newer sessions evict the least recently updated session bucket.
  tracker.onProgress({ parentId: 's2', taskId: digest('s2-task'), role: 'fixer', stage: 'waiting' })
  assert.equal(tracker.snapshot('s1').items.length, 3)
  tracker.onProgress({ parentId: 's3', taskId: digest('s3-task'), role: 'fixer', stage: 'waiting' })
  assert.deepEqual(tracker.snapshot('s1').items, [])
  assert.equal(tracker.snapshot('s2').items.length, 1)
  assert.equal(tracker.snapshot('s3').items.length, 1)
  tracker.dispose()
})

test('unvalidated raw task ids are never echoed, and unsafe extra fields are dropped', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const raw = 'secret/path?request=raw-id'
  tracker.onProgress({
    parentId: 's1',
    taskId: raw,
    role: 'explorer',
    stage: 'waiting',
    message: 'SECRET_MESSAGE',
    path: 'C:/secret',
    token: 'TOKEN',
    reasonCode: 'SECRET/reason',
  })
  const [item] = tracker.snapshot('s1').items
  assert.match(item.id, /^[0-9a-f]{64}$/)
  assert.notEqual(item.id, raw)
  const serialized = JSON.stringify(tracker.snapshot('s1'))
  assert.equal(serialized.includes('secret'), false)
  assert.equal(serialized.includes('SECRET'), false)
  assert.equal(serialized.includes('TOKEN'), false)

  tracker.onProgress({ parentId: 's1', taskId: raw, role: 'explorer', stage: 'starting' })
  assert.equal(tracker.snapshot('s1').items.length, 1)
  assert.equal(tracker.snapshot('s1').items[0].id, item.id, 'the opaque id is stable')

  // A stable digest id passes through unchanged.
  const hashed = digest('public-id')
  tracker.onLedgerEvent(begin(hashed))
  assert.equal(itemOf(tracker, 's1', hashed).id, hashed)

  // A secret-looking reason code is not a known safe short code.
  const failed = digest('unsafe-reason')
  tracker.onProgress({
    parentId: 's1', taskId: failed, role: 'explorer', stage: 'failed',
    reasonCode: 'SECRET_REASON_CODE',
  })
  assert.equal(itemOf(tracker, 's1', failed).stage, 'failed')
  assert.equal(Object.hasOwn(itemOf(tracker, 's1', failed), 'reasonCode'), false)

  // Invalid roles, stages, and hostile property getters are ignored.
  tracker.onProgress({ parentId: 's1', taskId: digest('bad-role'), role: 'tool/call', stage: 'running' })
  tracker.onProgress({ parentId: 's1', taskId: digest('bad-stage'), role: 'explorer', stage: 'tool/call' })
  const hostile = {}
  Object.defineProperty(hostile, 'stage', { get() { throw new Error('SECRET_GETTER') } })
  assert.doesNotThrow(() => tracker.onProgress(hostile))
  assert.doesNotThrow(() => tracker.onLedgerEvent(hostile))
  assert.doesNotThrow(() => tracker.onProgress(null))
  assert.equal(tracker.snapshot('s1').items.length, 3)
  tracker.dispose()
})

test('progress projects fixed execution reasons, but not diagnostic-only or raw reasons', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  assert.strictEqual(SAFE_REASON_CODES, SHARED_SAFE_REASON_CODES)
  for (const [stage, ledgerState, reason] of [
    ['unreconciled', 'unreconciled', RUNTIME_REASONS.START_UNCONFIRMED],
    ['unreconciled', 'unreconciled', RUNTIME_REASONS.STOP_UNCONFIRMED],
    ['failed', 'failed', RUNTIME_REASONS.SEND_FAILED],
  ]) {
    const taskId = digest(`fixed-${reason}`)
    tracker.onLedgerEvent(begin(taskId))
    tracker.onLedgerEvent(state(taskId, { state: ledgerState, reason }))
    assert.deepEqual(itemOf(tracker, 's1', taskId), {
      id: taskId, role: 'fixer', stage, attempt: 1, reasonCode: reason,
    })
  }

  for (const reason of [
    RUNTIME_REASONS.JUDGE_PENDING, RUNTIME_REASONS.LEDGER_MIGRATION_REQUIRED,
    'UNLISTED_FAILURE', 'raw failure text',
  ]) {
    const fromProgress = digest(`signal-${reason}`)
    tracker.onProgress({
      parentId: 's1', taskId: fromProgress, role: 'fixer', stage: 'failed', reasonCode: reason,
    })
    assert.deepEqual(itemOf(tracker, 's1', fromProgress), { id: fromProgress, role: 'fixer', stage: 'failed' })

    const fromLedger = digest(`ledger-${reason}`)
    tracker.onLedgerEvent(begin(fromLedger))
    tracker.onLedgerEvent(state(fromLedger, { state: 'failed', reason }))
    assert.deepEqual(itemOf(tracker, 's1', fromLedger), {
      id: fromLedger, role: 'fixer', stage: 'failed', attempt: 1,
    })
  }
  tracker.dispose()
})

test('the real task ledger and progress tracker project a verified delegation end to end', async () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const ledger = createTaskLedger(host.ctx, { onProgress: tracker.onLedgerEvent })
  const parentId = 'parent-integration'
  const taskId = stableTaskId('progress-integration')
  try {
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req-1', parentId, role: 'explorer', revision: 1,
      scopeKeys: ['/private/secret.ts'], stage: '0',
    }), { ok: true, attemptId: 'a1' })
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId, role: 'explorer', stage: 'starting', attempt: 1,
    }])

    assert.deepEqual(await ledger.judgeOnce({ taskId, revision: 1, sessionId: parentId }, async () => ({
      ok: true, effort: 'high',
    })), { ok: true, effort: 'high' })
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId, role: 'explorer', stage: 'starting', attempt: 1, judged: true,
    }])

    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), true)
    assert.equal(tracker.snapshot(parentId).items[0].stage, 'starting')
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'dispatched', childId: 'child-integration',
    }), true)
    assert.equal(tracker.snapshot(parentId).items[0].stage, 'starting',
      'a persisted dispatched state without a real start is not running')
    host.emit('subagent/start', {
      id: 'child-integration', parentSessionId: parentId, runId: 'run-1', provider: 'spawn', local: true,
    })
    assert.equal(tracker.snapshot(parentId).items[0].stage, 'running')
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'running', childId: 'child-integration',
    }), true)
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'succeeded', childId: 'child-integration',
    }), true)
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId, role: 'explorer', stage: 'completed', attempt: 1, judged: true,
    }])

    // A continuation on the same child needs its own fresh run start.
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req-2', parentId, role: 'explorer', revision: 1,
      scopeKeys: ['/private/secret.ts'], stage: 'continue', continuation: true,
    }), { ok: true, attemptId: 'a2' })
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId, role: 'explorer', stage: 'starting', attempt: 2, judged: true,
    }])
    assert.equal(await ledger.observe({ taskId, attemptId: 'a2', state: 'admitted' }), true)
    host.emit('subagent/start', {
      id: 'child-integration', parentSessionId: parentId, runId: 'run-1', provider: 'spawn', local: true,
    })
    assert.equal(tracker.snapshot(parentId).items[0].stage, 'starting',
      'the previous run start cannot prove the continuation')
    host.emit('subagent/start', {
      id: 'child-integration', parentSessionId: parentId, runId: 'run-2', provider: 'spawn', local: true,
    })
    assert.equal(tracker.snapshot(parentId).items[0].stage, 'starting',
      'a start is only trusted after the ledger records this attempt dispatch')
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a2', state: 'dispatched', childId: 'child-integration',
    }), true)
    assert.equal(tracker.snapshot(parentId).items[0].stage, 'running')
    assert.equal(Object.hasOwn(tracker.snapshot(parentId).items[0], 'fallbackIndex'), false)
    assert.equal(JSON.stringify(tracker.snapshot(parentId)).includes('secret.ts'), false)
  } finally {
    await ledger.close()
    tracker.dispose()
  }
})

test('a pre-opened council seat leaves its real waiting overlay on the ledger terminal', async () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const ledger = createTaskLedger(host.ctx, { onProgress: tracker.onLedgerEvent })
  const parentId = 'parent-seat'
  const taskId = stableTaskId('council-seat-first')
  try {
    // The council pre-opens the first selected seat's attempt before its queue.
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req-seat', parentId, role: 'councillor-alpha',
      scopeKeys: [], stage: 'council-seat:alpha',
    }), { ok: true, attemptId: 'a1' })
    tracker.onProgress({
      parentId, taskId, role: 'councillor-alpha', stage: 'waiting', attempt: 1,
    })
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId, role: 'councillor-alpha', stage: 'waiting', attempt: 1, waited: true,
    }])

    // The queue times out; council records the pre-opened attempt's terminal.
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'failed', reason: 'ADMISSION_TIMEOUT',
    }), true)
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId,
      role: 'councillor-alpha',
      stage: 'failed',
      attempt: 1,
      reasonCode: 'ADMISSION_TIMEOUT',
      waited: true,
    }])
  } finally {
    await ledger.close()
    tracker.dispose()
  }
})

test('a pre-opened council seat leaves waiting when its real admission is granted', async () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const ledger = createTaskLedger(host.ctx, { onProgress: tracker.onLedgerEvent })
  const parentId = 'parent-admit'
  const taskId = stableTaskId('council-seat-admit')
  try {
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req-admit', parentId, role: 'councillor-beta',
      scopeKeys: [], stage: 'council-seat:beta',
    }), { ok: true, attemptId: 'a1' })
    tracker.onProgress({
      parentId, taskId, role: 'councillor-beta', stage: 'waiting', attempt: 1,
    })
    assert.equal(tracker.snapshot(parentId).items[0].stage, 'waiting')
    tracker.onProgress({
      parentId, taskId, role: 'councillor-beta', stage: 'starting', attempt: 1,
    })
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId, role: 'councillor-beta', stage: 'starting', attempt: 1, waited: true,
    }])
    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), true)
    assert.deepEqual(tracker.snapshot(parentId).items, [{
      id: taskId, role: 'councillor-beta', stage: 'starting', attempt: 1, waited: true,
    }])
    assert.equal(tracker.snapshot(parentId).items[0].stage === 'waiting', false)
  } finally {
    await ledger.close()
    tracker.dispose()
  }
})

test('a replayed request never rewrites the real role, waiting layer, or reconciled outcome', async () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const ledger = createTaskLedger(host.ctx, { onProgress: tracker.onLedgerEvent })
  const parentId = 'probe'
  const otherParent = 'other-parent'
  const taskId = stableTaskId('replay-probe')
  const role = 'councillor-beta'
  const childId = 'child-replay'
  try {
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req', parentId, role, scopeKeys: [],
    }), { ok: true, attemptId: 'a1' })
    tracker.onProgress({ parentId, taskId, role, stage: 'waiting', attempt: 1 })
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'waiting', attempt: 1, waited: true,
    })

    // Replaying the same logical task under another role is refused while active.
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req-replay', parentId, role: 'councillor-alpha', scopeKeys: [],
    }), { ok: false, reason: 'attempt-active' })
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'waiting', attempt: 1, waited: true,
    })
    assert.deepEqual(tracker.snapshot(otherParent), { sessionId: otherParent, items: [] })

    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), true)
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'starting', attempt: 1, waited: true,
    })
    host.emit('subagent/start', {
      id: childId, parentSessionId: parentId, runId: 'run-replay-1', provider: 'spawn', local: true,
    })
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'dispatched', childId,
    }), true)
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'running', attempt: 1, waited: true,
    })
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'unreconciled', childId, reason: 'started-before-reject',
    }), true)
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'unreconciled', attempt: 1, reasonCode: 'started-before-reject', waited: true,
    })

    // A late matching start cannot revive an unreconciled attempt.
    host.emit('subagent/start', {
      id: childId, parentSessionId: parentId, runId: 'run-replay-2', provider: 'spawn', local: true,
    })
    assert.equal(itemOf(tracker, parentId, taskId).stage, 'unreconciled')

    // A replay from another session and role is refused without attaching there.
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req-other', parentId: otherParent, role: 'councillor-alpha', scopeKeys: [],
    }), { ok: false, reason: 'unreconciled' })
    assert.deepEqual(tracker.snapshot(otherParent), { sessionId: otherParent, items: [] })
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'unreconciled', attempt: 1, reasonCode: 'started-before-reject', waited: true,
    })

    // Only the same persisted attempt's terminal fact reconciles the item.
    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'succeeded', childId }), true)
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'completed', attempt: 1, waited: true,
    })
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req', parentId, role: 'councillor-alpha', scopeKeys: [],
    }), { ok: false, reason: 'duplicate' })
    assert.deepEqual(itemOf(tracker, parentId, taskId), {
      id: taskId, role, stage: 'completed', attempt: 1, waited: true,
    })
  } finally {
    await ledger.close()
    tracker.dispose()
  }
})

test('a reopened progress tracker restores only the persisted attempt identity', async () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const ledger = createTaskLedger(host.ctx, { onProgress: tracker.onLedgerEvent })
  const parentId = 'real-parent'
  const stranger = 'stranger-session'
  const role = 'councillor-gamma'
  const taskId = stableTaskId('reopen-progress')
  const childId = 'child-reopen'
  let next
  try {
    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req1', parentId, role, scopeKeys: [],
    }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), true)
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'dispatched', childId,
    }), true)
    assert.equal(await ledger.observe({
      taskId, attemptId: 'a1', state: 'unreconciled', childId, reason: 'cancel-unconfirmed',
    }), true)

    tracker.dispose()
    next = createProgressTracker(host.ctx)
    assert.equal(createTaskLedger(host.ctx, { onProgress: next.onLedgerEvent }), ledger)
    assert.deepEqual(next.snapshot(parentId), { sessionId: parentId, items: [] })

    assert.deepEqual(await ledger.beginAttempt({
      taskId, requestId: 'req2', parentId: stranger, role: 'oracle', scopeKeys: [],
    }), { ok: false, reason: 'unreconciled' })
    assert.deepEqual(next.snapshot(stranger), { sessionId: stranger, items: [] })
    assert.deepEqual(next.snapshot(parentId), {
      sessionId: parentId,
      items: [{
        id: taskId, role, stage: 'unreconciled', attempt: 1, reasonCode: 'cancel-unconfirmed',
      }],
    })

    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'succeeded', childId }), true)
    assert.deepEqual(next.snapshot(parentId), {
      sessionId: parentId,
      items: [{ id: taskId, role, stage: 'completed', attempt: 1 }],
    })

    // A persisted attempt with no parent or role cannot be attached to the
    // refused request's session.
    const orphanTask = stableTaskId('missing-identity')
    assert.deepEqual(await ledger.beginAttempt({
      taskId: orphanTask, requestId: 'm1', scopeKeys: [],
    }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId: orphanTask, attemptId: 'a1', state: 'unreconciled' }), true)
    assert.deepEqual(await ledger.beginAttempt({
      taskId: orphanTask, requestId: 'm2', parentId: stranger, role: 'oracle', scopeKeys: [],
    }), { ok: false, reason: 'unreconciled' })
    assert.deepEqual(next.snapshot(stranger), { sessionId: stranger, items: [] })
  } finally {
    await ledger.close()
    next?.dispose()
  }
})

test('judging ends when the real judgement settles or throws, not only at dispatch', async () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const ledger = createTaskLedger(host.ctx, { onProgress: tracker.onLedgerEvent })
  const parentId = 'parent-judge'
  const role = 'explorer'
  const okTask = stableTaskId('judge-settles')
  const failTask = stableTaskId('judge-throws')
  try {
    assert.deepEqual(await ledger.beginAttempt({
      taskId: okTask, requestId: 'r1', parentId, role, scopeKeys: [],
    }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId: okTask, attemptId: 'a1', state: 'admitted' }), true)
    let started
    const startedPromise = new Promise(resolve => { started = resolve })
    let release
    const gate = new Promise(resolve => { release = resolve })
    const pending = ledger.judgeOnce({ taskId: okTask, revision: 1, sessionId: parentId }, async () => {
      started()
      await gate
      return { ok: true, effort: 'low' }
    })
    await startedPromise
    assert.deepEqual(itemOf(tracker, parentId, okTask), {
      id: okTask, role, stage: 'judging', attempt: 1, judged: true,
    })
    release()
    assert.deepEqual(await pending, { ok: true, effort: 'low' })
    assert.deepEqual(itemOf(tracker, parentId, okTask), {
      id: okTask, role, stage: 'starting', attempt: 1, judged: true,
    })

    assert.deepEqual(await ledger.beginAttempt({
      taskId: failTask, requestId: 'r2', parentId, role, scopeKeys: [],
    }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId: failTask, attemptId: 'a1', state: 'admitted' }), true)
    await assert.rejects(ledger.judgeOnce({ taskId: failTask, revision: 1, sessionId: parentId }, async () => {
      throw new Error('SECRET_JUDGE_FAILURE')
    }), /SECRET_JUDGE_FAILURE/)
    assert.deepEqual(itemOf(tracker, parentId, failTask), {
      id: failTask, role, stage: 'starting', attempt: 1, judged: true,
    })
    assert.equal(JSON.stringify(tracker.snapshot(parentId)).includes('SECRET'), false)
  } finally {
    await ledger.close()
    tracker.dispose()
  }
})

test('unnumbered early failures never replace a confirmed outcome while a numbered second wait still ends', async () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx)
  const ledger = createTaskLedger(host.ctx, { onProgress: tracker.onLedgerEvent })
  const parentId = 'parent-wait'
  const role = 'fixer'
  const failedTask = stableTaskId('wait-failed')
  const cancelledTask = stableTaskId('wait-cancelled')
  try {
    assert.deepEqual(await ledger.beginAttempt({
      taskId: failedTask, requestId: 'req-f', parentId, role, scopeKeys: [],
    }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId: failedTask, attemptId: 'a1', state: 'admitted' }), true)
    assert.equal(await ledger.observe({
      taskId: failedTask, attemptId: 'a1', state: 'failed', reason: 'preflight-failed',
    }), true)
    assert.deepEqual(itemOf(tracker, parentId, failedTask), {
      id: failedTask, role, stage: 'failed', attempt: 1, reasonCode: 'preflight-failed',
    })

    // Unnumbered early refusals must not replace the confirmed failed attempt.
    tracker.onProgress({ parentId, taskId: failedTask, role, stage: 'failed', reasonCode: 'NO_CAPACITY' })
    tracker.onProgress({ parentId, taskId: failedTask, role, stage: 'cancelled', reasonCode: 'aborted' })
    assert.deepEqual(itemOf(tracker, parentId, failedTask), {
      id: failedTask, role, stage: 'failed', attempt: 1, reasonCode: 'preflight-failed',
    })

    // A legitimate numbered second wait still appears and can settle.
    tracker.onProgress({ parentId, taskId: failedTask, role, stage: 'waiting', attempt: 2 })
    assert.deepEqual(itemOf(tracker, parentId, failedTask), {
      id: failedTask, role, stage: 'waiting', attempt: 2, waited: true,
    })
    tracker.onProgress({ parentId, taskId: failedTask, role, stage: 'starting', attempt: 2 })
    assert.deepEqual(itemOf(tracker, parentId, failedTask), {
      id: failedTask, role, stage: 'starting', attempt: 2, waited: true,
    })
    tracker.onProgress({
      parentId, taskId: failedTask, role, stage: 'failed', attempt: 2, reasonCode: 'NO_CAPACITY',
    })
    assert.deepEqual(itemOf(tracker, parentId, failedTask), {
      id: failedTask, role, stage: 'failed', attempt: 2, reasonCode: 'NO_CAPACITY', waited: true,
    })
    // A later unnumbered refusal cannot replace the numbered second outcome.
    tracker.onProgress({ parentId, taskId: failedTask, role, stage: 'failed', reasonCode: 'CAPACITY_UNAVAILABLE' })
    assert.deepEqual(itemOf(tracker, parentId, failedTask), {
      id: failedTask, role, stage: 'failed', attempt: 2, reasonCode: 'NO_CAPACITY', waited: true,
    })

    assert.deepEqual(await ledger.beginAttempt({
      taskId: cancelledTask, requestId: 'req-c', parentId, role, scopeKeys: [],
    }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId: cancelledTask, attemptId: 'a1', state: 'admitted' }), true)
    assert.equal(await ledger.observe({
      taskId: cancelledTask, attemptId: 'a1', state: 'cancelled', reason: 'aborted',
    }), true)
    assert.deepEqual(itemOf(tracker, parentId, cancelledTask), {
      id: cancelledTask, role, stage: 'cancelled', attempt: 1, reasonCode: 'aborted',
    })
    tracker.onProgress({ parentId, taskId: cancelledTask, role, stage: 'failed', reasonCode: 'NO_CAPACITY' })
    tracker.onProgress({ parentId, taskId: cancelledTask, role, stage: 'cancelled', reasonCode: 'NO_CAPACITY' })
    assert.deepEqual(itemOf(tracker, parentId, cancelledTask), {
      id: cancelledTask, role, stage: 'cancelled', attempt: 1, reasonCode: 'aborted',
    })
    tracker.onProgress({ parentId, taskId: cancelledTask, role, stage: 'waiting', attempt: 2 })
    tracker.onProgress({
      parentId, taskId: cancelledTask, role, stage: 'cancelled', attempt: 2, reasonCode: 'COUNCIL_ABORTED',
    })
    assert.deepEqual(itemOf(tracker, parentId, cancelledTask), {
      id: cancelledTask, role, stage: 'cancelled', attempt: 2, reasonCode: 'COUNCIL_ABORTED', waited: true,
    })
  } finally {
    await ledger.close()
    tracker.dispose()
  }
})

test('quiet delivery receipts are session-scoped, metadata-only, idempotent and independent from task stages', () => {
  const tracker = createProgressTracker(createHostContext().ctx)
  const rawTaskId = 'task/secret?raw'
  const base = {
    parentId: 's1', taskId: rawTaskId, childId: 'child-1', messageId: 'm1',
    state: 'queued', at: 1700000000000,
    text: 'SECRET_MESSAGE', path: 'C:/secret', rolePrompt: 'SECRET_PROMPT', content: 'SECRET_CONTENT',
  }
  tracker.onProgress({ parentId: 's1', taskId: rawTaskId, role: 'fixer', stage: 'waiting' })
  const before = tracker.snapshot('s1')
  assert.equal(Object.hasOwn(before, 'messages'), false, 'empty receipts are omitted')
  assert.equal('messages' in tracker.snapshot('s2'), false)

  tracker.onMessageProgress(base)
  let snapshot = tracker.snapshot('s1')
  const item = snapshot.items[0]
  assert.match(item.id, /^[0-9a-f]{64}$/)
  assert.deepEqual(snapshot.items, before.items, 'a receipt never changes task stage or identity')
  assert.deepEqual(snapshot.messages, [{
    messageId: 'm1', itemId: item.id, childId: 'child-1', state: 'queued', at: 1700000000000,
  }])
  const serialized = JSON.stringify(snapshot)
  for (const secret of ['task/secret', 'SECRET_MESSAGE', 'C:/secret', 'SECRET_PROMPT', 'SECRET_CONTENT']) {
    assert.equal(serialized.includes(secret), false, secret)
  }

  // Task transitions never rewrite receipts, and receipts do not create tasks.
  tracker.onProgress({ parentId: 's1', taskId: rawTaskId, role: 'fixer', stage: 'starting' })
  snapshot = tracker.snapshot('s1')
  assert.equal(snapshot.items[0].stage, 'starting')
  assert.deepEqual(snapshot.messages, [{
    messageId: 'm1', itemId: item.id, childId: 'child-1', state: 'queued', at: 1700000000000,
  }])
  tracker.onMessageProgress({
    parentId: 's0', taskId: digest('unrelated'), childId: 'child-0', messageId: 'solo',
    state: 'queued', at: 5,
  })
  assert.deepEqual(tracker.snapshot('s0').items, [])
  assert.deepEqual(tracker.snapshot('s0').messages.map(message => message.messageId), ['solo'])

  // Terminal delivery is immutable: duplicate, late, regressive and conflicting signals are ignored.
  tracker.onMessageProgress({ ...base, state: 'delivered', at: 1700000001000 })
  const delivered = tracker.snapshot('s1').messages[0]
  assert.deepEqual(delivered, {
    messageId: 'm1', itemId: item.id, childId: 'child-1', state: 'delivered', at: 1700000001000,
  })
  tracker.onMessageProgress({ ...base, state: 'delivered', at: 1700000009999 })
  for (const [state, at] of [['queued', 1700000010000], ['unconfirmed', 1700000011000], ['not_delivered', 1700000012000]]) {
    tracker.onMessageProgress({ ...base, state, at })
    assert.deepEqual(tracker.snapshot('s1').messages[0], delivered, String(state))
  }
  assert.equal(tracker.snapshot('s1').items[0].stage, 'starting')

  // Non-terminal ambiguity may resolve to delivered or not_delivered, never back to queued.
  const second = { ...base, messageId: 'm2', childId: 'child-2', state: 'queued', at: 10 }
  tracker.onMessageProgress(second)
  tracker.onMessageProgress({ ...second, state: 'unconfirmed', at: 11 })
  tracker.onMessageProgress({ ...second, state: 'queued', at: 12 })
  assert.deepEqual(tracker.snapshot('s1').messages[1], {
    messageId: 'm2', itemId: item.id, childId: 'child-2', state: 'unconfirmed', at: 11,
  })
  tracker.onMessageProgress({ ...second, state: 'unconfirmed', at: 13 })
  assert.equal(tracker.snapshot('s1').messages[1].at, 11, 'same-state duplicates keep the first timestamp')
  tracker.onMessageProgress({ ...second, state: 'delivered', at: 14 })
  assert.equal(tracker.snapshot('s1').messages[1].state, 'delivered')

  const third = { ...base, messageId: 'm3', childId: 'child-3', state: 'queued', at: 20 }
  tracker.onMessageProgress(third)
  tracker.onMessageProgress({ ...third, state: 'not_delivered', at: 21 })
  for (const state of ['queued', 'unconfirmed', 'delivered']) {
    tracker.onMessageProgress({ ...third, state, at: 22 })
    assert.deepEqual(tracker.snapshot('s1').messages[2], {
      messageId: 'm3', itemId: item.id, childId: 'child-3', state: 'not_delivered', at: 21,
    }, state)
  }

  // Cross-owner reuse of a message id is rejected in every session and for every mismatched field.
  tracker.onMessageProgress({ ...base, parentId: 's2', state: 'delivered', at: 30 })
  assert.deepEqual(tracker.snapshot('s2'), { sessionId: 's2', items: [] })
  tracker.onMessageProgress({ ...base, taskId: digest('other-task'), state: 'delivered', at: 30 })
  tracker.onMessageProgress({ ...base, childId: 'other-child', state: 'delivered', at: 30 })
  tracker.onMessageProgress({ ...base, parentId: 's1', taskId: rawTaskId, childId: 'child-1', state: 'queued', at: 30 })
  assert.deepEqual(tracker.snapshot('s1').messages.map(message => [message.messageId, message.state]), [
    ['m1', 'delivered'], ['m2', 'delivered'], ['m3', 'not_delivered'],
  ])
  assert.equal(tracker.snapshot('s1').messages.every(message => message.itemId === item.id), true)

  // Malformed and hostile input never creates or changes a receipt.
  const stable = tracker.snapshot('s1')
  const malformed = [
    null, undefined, [], 'm4',
    { ...base, messageId: '' }, { ...base, messageId: 'x'.repeat(513) },
    { ...base, parentId: '' }, { ...base, parentId: 'p'.repeat(513) },
    { ...base, taskId: '' }, { ...base, taskId: 't'.repeat(513) },
    { ...base, childId: '' }, { ...base, childId: 'c'.repeat(513) },
    { ...base, messageId: 'bad-state', state: 'read' }, { ...base, messageId: 'bad-state', state: 'DELIVERED' },
    { ...base, messageId: 'bad-at', at: undefined }, { ...base, messageId: 'bad-at', at: '1' },
    { ...base, messageId: 'bad-at', at: Number.NaN }, { ...base, messageId: 'bad-at', at: Infinity },
    { ...base, messageId: 'bad-at', at: -1 }, { ...base, messageId: 'bad-at', at: 1.5 },
    { ...base, messageId: 'bad-at', at: Number.MAX_SAFE_INTEGER + 1 },
  ]
  for (const event of malformed) assert.doesNotThrow(() => tracker.onMessageProgress(event))
  const hostile = {}
  Object.defineProperty(hostile, 'state', { get() { throw new Error('SECRET_GETTER') } })
  assert.doesNotThrow(() => tracker.onMessageProgress(hostile))
  assert.deepEqual(tracker.snapshot('s1'), stable)
  tracker.dispose()
  assert.deepEqual(tracker.snapshot('s1'), { sessionId: 's1', items: [] })
})

test('quiet receipts stay bounded per session and across sessions and clear on dispose', () => {
  const host = createHostContext()
  const tracker = createProgressTracker(host.ctx, { maxMessages: 2, maxSessions: 2 })
  const taskId = digest('bounded-receipts')
  const signal = (parentId, messageId, state = 'queued', at = 1) => ({
    parentId, taskId, childId: 'child-bounded', messageId, state, at,
  })
  tracker.onMessageProgress(signal('s1', 'm1'))
  tracker.onMessageProgress(signal('s1', 'm2'))
  tracker.onMessageProgress(signal('s1', 'm3'))
  assert.deepEqual(tracker.snapshot('s1').messages.map(message => [message.messageId, message.state]), [
    ['m2', 'queued'], ['m3', 'queued'],
  ])
  tracker.onMessageProgress(signal('s1', 'm3', 'delivered', 2))
  assert.deepEqual(tracker.snapshot('s1').messages.map(message => [message.messageId, message.state, message.at]), [
    ['m2', 'queued', 1], ['m3', 'delivered', 2],
  ])

  tracker.onMessageProgress(signal('s2', 'm4'))
  assert.equal(tracker.snapshot('s2').messages.length, 1)
  tracker.onMessageProgress(signal('s3', 'm5'))
  assert.deepEqual(tracker.snapshot('s1'), { sessionId: 's1', items: [] })
  assert.deepEqual(tracker.snapshot('s2').messages.map(message => message.messageId), ['m4'])
  assert.deepEqual(tracker.snapshot('s3').messages.map(message => message.messageId), ['m5'])
  // Receipts alone never manufacture task items.
  for (const sessionId of ['s1', 's2', 's3']) assert.deepEqual(tracker.snapshot(sessionId).items, [])

  tracker.dispose()
  for (const sessionId of ['s1', 's2', 's3']) {
    assert.deepEqual(tracker.snapshot(sessionId), { sessionId, items: [] })
  }
  assert.equal(getProgressTracker(host.ctx), undefined)
})
