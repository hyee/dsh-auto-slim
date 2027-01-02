import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import { createDispatchRecovery } from '../lib/dispatch-recovery.js'

function fixture() {
  const bus = new EventEmitter()
  const ctx = { on(name, f) { bus.on(name, f); return () => bus.off(name, f) } }
  const registry = { watchRecoveryScope: (id, callback) => ctx.on(`scope:${id}`, callback) }
  const plans = createDispatchRecovery(ctx, registry)
  const end = { type: 'turn/end', seq: 9, data: { turn: 1 } }
  const session = { id: 'c', seq: end.seq + 1 }
  const run = { role: 'fixer', childId: 'c', child: { session }, session, parentSession: { id: 'p' }, claim: {}, attemptId: 'a1' }
  ctx.agents = new Map([[session.id, run.child]])
  return { bus, ctx, plans, run, end }
}

test('only the original turn end is ignored during the terminal write', async () => {
  const { bus, plans, run, end } = fixture()
  const plan = plans.watch(run, end)
  bus.emit('session/event', { id: 'c' }, end)
  assert.equal(plan.cancelled, undefined)
  bus.emit('session/event', { id: 'c' }, { ...end })
  await plan.ready
  assert.equal(plan.cancelled, 'superseded')
  assert.equal(plan.schedule(new AbortController().signal), false)
  assert.equal(plans.has('c'), false)
  plan.dispose()
  assert.deepEqual(bus.eventNames(), [])
})

test('continuous metadata and selections advance the same plan until new input arrives', () => {
  const { bus, plans, run, end } = fixture()
  const { session } = run
  const plan = plans.watch(run, end)
  const append = (type, data) => bus.emit('session/event', session, { type, seq: session.seq++, time: Date.now(), data })
  const first = { provider: 'p', model: 'one' }
  append('model/selection', first)
  assert.equal(plan.seq, session.seq)
  assert.equal(plan.selection, first)
  plan.delay = 2000
  assert.equal(plan.schedule(new AbortController().signal), true)
  const high = { ...first, reasoningEffort: 'high' }
  append('model/selection', high)
  append('user/message', { source: { kind: 'model-selection', form: 'notice' } })
  assert.equal(plan.selection, high)
  const latest = { provider: 'q', model: 'two' }
  append('model/selection', latest)
  assert.equal(plan.seq, session.seq)
  assert.equal(plan.selection, latest)
  assert.equal(plans.get('c'), plan)
  append('user/message', { role: 'user', source: { kind: 'agent-message', form: 'relay' } })
  assert.equal(plan.cancelled, 'superseded')
  assert.equal(plans.has('c'), false)
  plan.dispose()
})

test('session replacement, gaps, workspace changes and new work still supersede recovery', () => {
  const { bus, plans, run, end } = fixture()
  const { session } = run
  const selection = { type: 'model/selection', seq: session.seq, data: { provider: 'p', model: 'one' } }
  for (const args of [
    ['session/event', { ...session }, selection],
    ['session/event', session, { ...selection, seq: session.seq + 1 }],
    ['session/event', run.parentSession, { type: 'workspace-root/change' }],
    ['session/event', session, { type: 'workspace-root/change', seq: session.seq }],
    ['session/event', session, { type: 'turn/start', seq: session.seq }],
    ['subagent/start', { id: 'c' }],
    ['agent/inbox/inserted', { agent: { id: 'c' }, message: { role: 'user' } }],
    ['agent/inbox/claimed', { agent: { id: 'c' }, message: { role: 'user' } }],
  ]) {
    const plan = plans.watch(run, end)
    bus.emit(...args)
    assert.equal(plan.cancelled, 'superseded', args[0])
    assert.equal(plan.seq, end.seq + 1)
    assert.equal(plan.selection, undefined)
    plan.dispose()
  }
})

test('cold metadata on a restored Session leaves the durable cursor for verification and does not mask new work', () => {
  const { bus, ctx, plans, run, end } = fixture()
  const plan = plans.watch(run, end)
  ctx.agents.delete(run.childId)
  const restored = { ...run.session }
  const append = (type, data) => bus.emit('session/event', restored, { type, seq: restored.seq++, data })
  append('session/title', { title: 'Updated' })
  ctx.agents.set(run.childId, { session: restored })
  append('model/selection', { provider: 'p', model: 'new' })
  assert.equal(plan.cancelled, undefined)
  assert.equal(plan.storedSeq, end.seq + 1)
  assert.equal(plan.seq, restored.seq)
  assert.equal(plan.selection, undefined, 'selection is read back from the durable tail')
  append('user/message', { role: 'user' })
  assert.equal(plan.cancelled, 'superseded')
  plan.dispose()
})

test('admission rebinds the same plan; stale cleanup never removes its successor or watches its send', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bus, plans, run, end } = fixture()
  const { signal } = new AbortController()
  const first = plans.watch(run, end)
  first.delay = 2000
  assert.deepEqual([...plans.values()], [])
  assert.equal(first.schedule(signal), true)
  assert.equal(plans.values().next().value, first)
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
  assert.deepEqual([...plans.values()], [])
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
  assert.deepEqual([...plans.values()], [])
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
  plan.cancel('superseded')
  assert.equal(plan.cancelled, 'aborted')
  assert.equal(plans.has('c'), false)
  plan.dispose()
  assert.deepEqual(bus.eventNames(), [])
})
