// Progress snapshot core tests.
//
// The tracker consumes only the dispatcher/council pre-attempt signal contract
// and the task ledger's private progress facts. These tests drive the public
// tracker surface (onProgress, onLedgerEvent, snapshot, getProgressTracker)
// with direct private facts plus the real host event subscription. They never
// boot a host or touch real session data.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createProgressTracker, getProgressTracker } from '../lib/progress.js'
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
    attemptId: 'a2', attempt: 2, state: 'failed', reason: 'child-error',
  }))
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
      id: taskId, role: 'explorer', stage: 'judging', attempt: 1, judged: true,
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
