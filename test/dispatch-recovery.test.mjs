import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import { createDispatchRecovery } from '../lib/dispatch-recovery.js'

function fixture() {
  const bus = new EventEmitter()
  const ctx = { on(name, f) { bus.on(name, f); return () => bus.off(name, f) } }
  const registry = { watchRecoveryScope: (id, callback) => ctx.on(`scope:${id}`, callback) }
  const plans = createDispatchRecovery(ctx, registry)
  const run = { role: 'fixer', childId: 'c', parentSession: { id: 'p' }, claim: {}, attemptId: 'a1' }
  const end = { type: 'turn/end', seq: 9, data: { turn: 1 } }
  return { bus, ctx, plans, run, end }
}

test('a takeover during the terminal write invalidates the original watch before scheduling', async () => {
  const { bus, plans, run, end } = fixture()
  const plan = plans.watch(run, end)
  bus.emit('session/event', { id: 'c' }, end)
  assert.equal(plan.cancelled, undefined)
  bus.emit('session/event', { id: 'c' }, { ...end })
  await plan.ready
  assert.equal(plan.cancelled, 'takeover')
  assert.equal(plan.schedule(new AbortController().signal), false)
  assert.equal(plans.has('c'), false)
  plan.dispose()
  assert.deepEqual(bus.eventNames(), [])
})

test('admission rebinds the same plan; stale cleanup never removes its successor or watches its send', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bus, plans, run, end } = fixture()
  const { signal } = new AbortController()
  const first = plans.watch(run, end)
  first.delay = 2000
  assert.equal(first.schedule(signal), true)
  let ready = false
  void first.ready.then(() => { ready = true })
  t.mock.timers.tick(1999)
  await Promise.resolve()
  assert.equal(ready, false)
  t.mock.timers.tick(1)
  await first.ready
  const claim = { taskId: 'lock' }
  first.admit(claim, 'lock', 'a2')
  assert.equal(plans.get('c'), first)
  assert.equal(first.known, claim)
  assert.equal(first.lockId, 'lock')
  assert.equal(first.attemptId, 'a2')
  first.detach()
  bus.emit('agent/inbox/inserted', { agent: { id: 'c' } })
  assert.equal(first.cancelled, undefined)
  const next = plans.watch(run, end)
  next.delay = 5000
  assert.equal(next.schedule(signal), true)
  first.dispose()
  assert.equal(plans.get('c'), next)
  bus.emit('scope:c')
  await next.ready
  assert.equal(next.cancelled, 'scope')
  assert.equal(plans.has('c'), false)
  next.dispose()
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  assert.deepEqual(bus.eventNames(), [])
})

test('failed subscriptions unwind and abort wakes only the pending plan', async () => {
  const { bus, ctx, plans, run, end } = fixture()
  assert.equal(createDispatchRecovery(ctx, {}).watch(run, end), undefined)
  assert.deepEqual(bus.eventNames(), [])
  const controller = new AbortController()
  const plan = plans.watch(run, end)
  plan.delay = 1000
  plan.schedule(controller.signal)
  controller.abort()
  await plan.ready
  plan.cancel('takeover')
  assert.equal(plan.cancelled, 'aborted')
  assert.equal(plans.has('c'), false)
  plan.dispose()
  assert.deepEqual(bus.eventNames(), [])
})
