import assert from 'node:assert/strict'
import test from 'node:test'
import { createContinuationLedger, persistLedgerFact } from '../lib/dispatch-ledger.js'

const identity = Object.freeze({ taskId: 'task', attemptId: 'a2', childId: 'child', revision: 5 })

test('only an exact physical terminal fact can acknowledge a lost write', async () => {
  for (const state of ['succeeded', 'failed', 'cancelled']) {
    const input = { ...identity, state }
    const fact = { ...input, verifiedFailure: state === 'failed', verifiedCancellation: state === 'cancelled' }
    const writes = []
    const inspections = []
    let snapshot
    const ledger = {
      observe(value) { writes.push(value); throw new Error('lost reply') },
      inspectTask(id, value) { inspections.push([id, value]); return snapshot },
    }
    const check = (last, evidenceMatches = true, taskId = 'task') => {
      snapshot = { ok: true, found: true, evidenceMatches, task: { taskId, attempts: [fact, last] } }
      return persistLedgerFact(ledger, input)
    }
    assert.equal(await check(fact), true)
    assert.deepEqual(writes, [input, input, input])
    assert.deepEqual(inspections, [['task', input]])
    for (const patch of [{ noSend: true }, { state: 'running' }, { childId: 'other' }, { attemptId: 'a3' }]) {
      assert.equal(await check({ ...fact, ...patch }), false)
    }
    assert.equal(await check(fact, true, 'other'), false)
    assert.equal(await check(fact, false), state === 'succeeded')
    assert.equal(await check({ ...fact, verifiedFailure: false, verifiedCancellation: false }), state === 'succeeded')
    const before = inspections.length
    assert.equal(await persistLedgerFact(ledger, { ...input, noSend: true }), false)
    assert.equal(await persistLedgerFact(ledger, { ...input, state: 'running' }), false)
    assert.equal(inspections.length, before)
  }
})

test('terminal settlement waits for startup and still repairs running after dispatched is refused', async () => {
  const gate = Promise.withResolvers()
  const observed = []
  const ledger = { observe(input) {
    observed.push(input)
    if (observed.length === 1) return gate.promise
    return input.state !== 'dispatched'
  } }
  const chain = createContinuationLedger(ledger, identity, () => ({ recoveryKey: 'bound' }))
  const start = chain.start()
  const terminal = chain.terminal('failed', 'verified', 'denied')
  await Promise.resolve()
  assert.equal(observed.length, 1)
  gate.resolve(false)
  assert.equal(await start, false)
  assert.equal(await terminal, true)
  assert.deepEqual(observed, [
    { ...identity, state: 'dispatched', recoveryKey: 'bound' },
    { ...identity, state: 'dispatched', recoveryKey: 'bound' },
    { ...identity, state: 'running' },
    { ...identity, state: 'failed', reason: 'verified', failureClass: 'denied' },
  ])
})

test('bounded startup repair cannot persist success without running; unreconciled is recorded once', async () => {
  const states = []
  const chain = createContinuationLedger({ observe({ state }) {
    states.push(state)
    return state === 'unreconciled'
  } }, identity, () => ({}))
  assert.equal(await chain.start(), false)
  assert.equal(await chain.terminal('succeeded'), false)
  assert.equal(await chain.markUnreconciled('persistence'), true)
  assert.equal(await chain.markUnreconciled('late'), true)
  assert.equal(chain.unreconciled, true)
  assert.deepEqual(states, ['dispatched', 'dispatched', 'running', 'dispatched', 'running', 'dispatched', 'running', 'unreconciled'])
})
