import assert from 'node:assert/strict'
import test from 'node:test'
import { cancelReloadHandoff, publishReloadHandoffs, subscribeReloadHandoffs } from '../lib/reload-recovery.js'

const ROOT = Symbol.for('cordis.root')
const handoff = (id = 'child-1') => ({
  parentId: 'parent-1', childId: id, taskId: `task-${id}`, role: 'fixer', attemptId: 'a1',
})

test('reload handoffs queue until a new generation subscribes and survive an old unsubscribe', () => {
  const ctx = { [ROOT]: {} }
  const first = []
  const offFirst = subscribeReloadHandoffs(ctx, batch => first.push(...batch))
  publishReloadHandoffs(ctx, [handoff()])
  assert.deepEqual(first, [handoff()])
  offFirst()

  publishReloadHandoffs(ctx, [handoff('child-2')])
  const second = []
  const offSecond = subscribeReloadHandoffs(ctx, batch => second.push(...batch))
  assert.deepEqual(second, [handoff('child-2')])
  publishReloadHandoffs(ctx, [handoff('child-3'), handoff('child-3')])
  assert.deepEqual(second, [handoff('child-2'), handoff('child-3')])
  offSecond()
})

test('reload handoffs are scoped by Cordis root and invalid records are ignored', () => {
  const a = { [ROOT]: {} }
  const b = { [ROOT]: {} }
  const seen = []
  subscribeReloadHandoffs(a, batch => seen.push(...batch))
  subscribeReloadHandoffs(b, batch => seen.push(...batch))
  publishReloadHandoffs(a, [handoff(), { parentId: 'only' }])
  assert.deepEqual(seen, [handoff()])
})

test('requeue only an explicit pre-send refusal across rapid reloads', async () => {
  const ctx = { [ROOT]: {} }
  const deliveries = []
  const gate = Promise.withResolvers()
  const retire = subscribeReloadHandoffs(ctx, () => gate.promise)
  publishReloadHandoffs(ctx, [handoff()])
  retire()
  const off = subscribeReloadHandoffs(ctx, batch => deliveries.push(...batch))
  publishReloadHandoffs(ctx, [handoff()])
  assert.deepEqual(deliveries, [])
  gate.resolve({ code: 'RELOAD_NOT_STARTED' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(deliveries, [handoff()])
  off()
})

test('async rejection reports a problem without replay or an unhandled rejection', async () => {
  const ctx = { [ROOT]: {} }
  const notices = []
  const off = subscribeReloadHandoffs(ctx, async () => { throw new Error('consumer closed') })
  publishReloadHandoffs(ctx, [handoff()], (_, reason) => notices.push(reason))
  await new Promise(resolve => setImmediate(resolve))
  off()
  assert.deepEqual(notices, ['reload-consumer-failed'])
  const seen = []
  subscribeReloadHandoffs(ctx, batch => seen.push(...batch))
  assert.deepEqual(seen, [])
})

test('a late consumer failure uses only the current reporter even after an old unsubscribe', async () => {
  const ctx = { [ROOT]: {} }
  const notices = []
  const report = source => (item, reason) => { notices.push([source, item, reason]) }
  const gate = Promise.withResolvers()
  const seen = []
  const consume = batch => {
    seen.push(...batch)
    return gate.promise
  }
  publishReloadHandoffs(ctx, [handoff()], report('publisher'))
  const retire = subscribeReloadHandoffs(ctx, consume, report('retired'))
  const off = subscribeReloadHandoffs(ctx, consume, report('current'))
  retire()
  gate.reject(new Error('consumer closed'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, [['current', handoff(), 'reload-consumer-failed']])
  assert.deepEqual(seen, [handoff()])
  off()
})

test('a slow successful consumer keeps its reservation without a queue notice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = { [ROOT]: {} }
  const notices = []
  const report = (_, reason) => notices.push(reason)
  const gate = Promise.withResolvers()
  const signals = []
  const retire = subscribeReloadHandoffs(ctx, (_, signal) => {
    signals.push(signal)
    return gate.promise
  }, report)
  publishReloadHandoffs(ctx, [handoff()], report)
  t.mock.timers.tick(10_001)
  assert.deepEqual(notices, [])
  assert.equal(signals[0].aborted, false)
  retire()
  const off = subscribeReloadHandoffs(ctx, (_, signal) => signals.push(signal), report)
  publishReloadHandoffs(ctx, [handoff()], report)
  gate.resolve({ status: 'accepted' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(signals.length, 1)
  assert.deepEqual(notices, [])
  assert.equal(cancelReloadHandoff(ctx, 'parent-1', 'child-1', 'fixer'), undefined)
  off()
})

test('a slow explicit refusal is reported only by the dispatcher', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = { [ROOT]: {} }
  const notices = []
  const report = (_, reason) => notices.push(['queue', reason])
  const gate = Promise.withResolvers()
  const off = subscribeReloadHandoffs(ctx, async () => {
    await gate.promise
    notices.push(['dispatcher', 'RELOAD_UNVERIFIED'])
    return { status: 'failed', code: 'RELOAD_UNVERIFIED' }
  }, report)
  publishReloadHandoffs(ctx, [handoff()], report)
  t.mock.timers.tick(10_000)
  assert.deepEqual(notices, [])
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, [['dispatcher', 'RELOAD_UNVERIFIED']])
  assert.equal(cancelReloadHandoff(ctx, 'parent-1', 'child-1', 'fixer'), undefined)
  off()
})

test('a late pre-send refusal reports unclaimed once through the publisher after unsubscribe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = { [ROOT]: {} }
  const notices = []
  const gate = Promise.withResolvers()
  publishReloadHandoffs(ctx, [handoff()], (_, reason) => notices.push(['publisher', reason]))
  const off = subscribeReloadHandoffs(ctx, () => gate.promise, (_, reason) => { notices.push(['current', reason]) })
  t.mock.timers.tick(10_000)
  assert.deepEqual(notices, [])
  off()
  gate.resolve({ code: 'RELOAD_NOT_STARTED' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, [['publisher', 'reload-unclaimed']])
  assert.equal(cancelReloadHandoff(ctx, 'parent-1', 'child-1', 'fixer'), undefined)
})

test('a first failure after unsubscribe still wakes the publisher', async () => {
  const ctx = { [ROOT]: {} }
  const notices = []
  const gate = Promise.withResolvers()
  const off = subscribeReloadHandoffs(ctx, () => gate.promise, (_, reason) => notices.push(['retired', reason]))
  publishReloadHandoffs(ctx, [handoff()], (_, reason) => notices.push(['publisher', reason]))
  off()
  gate.reject(new Error('consumer closed'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, [['publisher', 'reload-consumer-failed']])
})

test('a late failure reaches the new reporter once without suppressing a different attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = { [ROOT]: {} }
  const notices = []
  const gate = Promise.withResolvers()
  const report = source => (item, reason) => notices.push([source, item.attemptId, reason])
  const retire = subscribeReloadHandoffs(ctx, () => gate.promise, report('first'))
  publishReloadHandoffs(ctx, [handoff()])
  t.mock.timers.tick(10_000)
  assert.deepEqual(notices, [])
  retire()
  const off = subscribeReloadHandoffs(ctx, async () => { throw new Error('next failed') }, report('next'))
  gate.reject(new Error('late failure'))
  await new Promise(resolve => setImmediate(resolve))
  publishReloadHandoffs(ctx, [{ ...handoff(), attemptId: 'a2' }])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, [
    ['next', 'a1', 'reload-consumer-failed'],
    ['next', 'a2', 'reload-consumer-failed'],
  ])
  off()
})

test('a missing successor or a full queue produces a bounded, non-settlement warning', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = { [ROOT]: {} }
  const notices = []
  publishReloadHandoffs(ctx, Array.from({ length: 65 }, (_, i) => handoff(`child-${i}`)),
    (_, reason) => notices.push(reason))
  t.mock.timers.tick(9_999)
  assert.deepEqual(notices, ['reload-queue-full'])
  t.mock.timers.tick(1)
  assert.equal(notices.filter(code => code === 'reload-unclaimed').length, 64)
  assert.equal(notices.length, 65)
  const seen = []
  subscribeReloadHandoffs(ctx, batch => seen.push(...batch))
  assert.deepEqual(seen, [])
})

test('only the matching parent can withdraw a queued recovery', () => {
  const ctx = { [ROOT]: {} }
  const item = handoff()
  publishReloadHandoffs(ctx, [item])
  assert.equal(cancelReloadHandoff(ctx, 'other', item.childId, item.role), undefined)
  assert.deepEqual(cancelReloadHandoff(ctx, item.parentId, item.childId, item.role), item)
  const seen = []
  subscribeReloadHandoffs(ctx, batch => seen.push(...batch))
  assert.deepEqual(seen, [])
})
