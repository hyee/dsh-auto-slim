import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import { createSpawnCapacity } from '../lib/spawn-capacity.js'

function setup(options = {}) {
  const events = new EventEmitter()
  const agents = new Map()
  const ctx = { agents, on(name, listener) { events.on(name, listener); return () => events.off(name, listener) } }
  const progress = []
  const gates = []
  const capacity = createSpawnCapacity(ctx, {
    emitProgress: (_, taskId, role, stage) => progress.push([taskId, stage]),
    emitGate: (taskId, revision, reason) => gates.push([taskId, reason]),
    ...options,
  })
  const parent = { id: 'root', running: 0 }
  const subagents = { capacityOf: agent => ({ running: agent.running, limit: 1 }) }
  function acquire(taskId, { owner = parent, signal = new AbortController().signal, ...rest } = {}) {
    return capacity.acquire({ subagents, parent: owner, parentId: owner.id, role: 'fixer', taskId, signal, ...rest })
  }
  return { capacity, events, agents, progress, gates, acquire, parent, subagents }
}

test('only the correct run end moves a hold to ending; neither that end nor duplicate releases over-admit', async () => {
  const { capacity, events, acquire, subagents, parent } = setup()
  const { permit } = await acquire('first')
  capacity.bind(permit, 'child')
  const info = { id: 'child', parentSessionId: parent.id, runId: 'run' }
  events.emit('subagent/start', info)
  const admitted = []
  const queued = id => acquire(id, { onQueueState: state => { if (state === 'pending') admitted.push(id) } })
  const second = queued('second')
  const third = queued('third')
  const other = await acquire('other', { owner: { id: 'other', running: 0 } })
  assert.equal(other.permit.parentId, 'other')
  capacity.release(other.permit)
  events.emit('subagent/end', { ...info, runId: 'wrong', stopReason: 'completed' })
  assert.equal(permit.phase, 'visible')
  events.emit('subagent/end', { ...info, stopReason: 'completed' })
  assert.equal(permit.phase, 'ending')
  assert.equal(capacity.continuationCapacity(subagents, parent, parent.id, true).code, 'NO_CAPACITY')
  await Promise.resolve()
  assert.deepEqual(admitted, [])
  capacity.release(permit)
  capacity.release(permit)
  const next = await second
  assert.deepEqual(admitted, ['second'])
  capacity.release(next.permit)
  capacity.release((await third).permit)
  assert.deepEqual(admitted, ['second', 'third'])
  assert.deepEqual(events.eventNames(), [])
})

test('abort and queue-full remove only their own tickets, then a stale dependency leaves the slot free', async () => {
  const { capacity, acquire, parent, events, progress } = setup({ maxCapacityQueue: 2 })
  const controller = new AbortController()
  parent.running = 1
  const aborted = acquire('aborted', { signal: controller.signal })
  const blocked = { code: 'STALE' }
  const stale = acquire('stale', { dependencyError: () => blocked })
  assert.equal((await acquire('overflow')).error.code, 'CAPACITY_QUEUE_FULL')
  const end = { id: 'external', parentSessionId: parent.id, runId: 'external', stopReason: 'completed' }
  parent.running = 0
  events.emit('subagent/end', end)
  controller.abort()
  const live = acquire('live')
  assert.equal((await aborted).error.status, 'aborted')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal((await stale).error, blocked)
  const { permit } = await live
  assert.equal(permit.phase, 'pending')
  assert.deepEqual(progress.filter(([id]) => id === 'aborted'), [['aborted', 'waiting'], ['aborted', 'cancelled']])
  capacity.release(permit)
  assert.deepEqual(events.eventNames(), [])
})

test('timeout never releases the active hold; cancelling waiters stops the pump before final clear', async () => {
  const { capacity, acquire, events, gates } = setup({ capacityWaitMs: 0 })
  const { permit } = await acquire('retained')
  const timedOut = await acquire('timeout')
  assert.equal(timedOut.error.code, 'CAPACITY_WAIT_TIMEOUT')
  assert.deepEqual(gates, [['timeout', 'no-capacity']])
  const controller = new AbortController()
  const waiting = acquire('waiting', { signal: controller.signal })
  capacity.cancelAll()
  assert.equal((await waiting).error.code, 'DISPATCHER_DISPOSED')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(permit.released, false)
  assert.deepEqual(events.eventNames(), [])
  assert.equal((await acquire('late')).error.code, 'DISPATCHER_DISPOSED')
  capacity.clear()
  assert.equal(permit.released, true)
  assert.equal(permit.phase, 'released')
})

test('a cancelled continuation retains its visible permit until the matching committed turn ends', async () => {
  const { capacity, acquire, events, agents, parent, subagents } = setup()
  const run = { continuation: true, childId: 'child', runId: 'r', child: {} }
  agents.set(run.childId, run.child)
  const permit = capacity.trackCancellation(undefined, run, subagents, parent, parent.id)
  const waiting = acquire('other')
  events.emit('subagent/end', { id: 'child', parentSessionId: parent.id, runId: 'r', stopReason: 'aborted' })
  assert.equal(permit.phase, 'visible')
  capacity.markEnding(permit)
  assert.equal(permit.phase, 'ending')
  capacity.release(permit)
  capacity.release((await waiting).permit)
  assert.deepEqual(events.eventNames(), [])
})
