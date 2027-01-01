import assert from 'node:assert/strict'
import test from 'node:test'
import { createCouncilLedger } from '../lib/council-ledger.js'

test('only a confirmed reservation after the deadline gets a cancellation, with its original identity', async () => {
  const identity = { revision: 0, councilRunId: 'meeting' }
  const request = { taskId: 'seat', role: 'councillor-alpha', stage: 'council-seat:alpha', retry: true }
  for (const late of [{ ok: true, attemptId: 'a2' }, { ok: false, reason: 'duplicate' }, { ok: true }]) {
    const reservation = Promise.withResolvers()
    const controller = new AbortController()
    const deadline = Promise.withResolvers()
    const writes = []
    const { beginLedgerAttempt } = createCouncilLedger({
      beginAttempt(input) {
        writes.push(input)
        return reservation.promise
      },
      observe(input) {
        writes.push(input)
        return true
      },
    }, signal => signal.reason)
    const context = {
      ...identity, requestId: 'request', parentId: 'parent', signal: controller.signal, cancelDeadline: deadline.promise,
    }
    const begun = beginLedgerAttempt(context, { ...request, attemptNumber: 2 })
    controller.abort({ code: 'COUNCIL_DISPOSED' })
    deadline.resolve()
    assert.deepEqual(await begun, { ok: false, reason: 'cancelled' })
    assert.deepEqual(writes, [{ ...request, ...identity, parentId: 'parent', requestId: 'request', scopeKeys: [] }])
    reservation.resolve(late)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes.slice(1), late.attemptId === undefined ? [] : [{
      ...identity, taskId: 'seat', attemptId: 'a2', state: 'cancelled', reason: 'COUNCIL_DISPOSED',
    }])
  }
})

test('verified cancellation requires both terminal proof and an aborted stop reason', async () => {
  const writes = []
  const { observeTerminal } = createCouncilLedger({
    observe(input) {
      writes.push(input)
      return true
    },
  })
  const context = { cancelDeadline: Promise.withResolvers().promise }
  const ref = { taskId: 'seat', attemptId: 'a1' }
  for (const [verifiedTerminal, stopReason, reason] of [
    [true, 'aborted', 'aborted-verified'],
    [false, 'aborted', 'COUNCIL_WAIT_TIMEOUT'],
    [true, 'completed', 'COUNCIL_WAIT_TIMEOUT'],
  ]) {
    const outcome = { kind: 'aborted', childId: 'child', code: 'COUNCIL_WAIT_TIMEOUT', verifiedTerminal, stopReason }
    assert.equal(await observeTerminal(context, ref, outcome), true)
    assert.deepEqual(writes.at(-1), { ...ref, state: 'cancelled', childId: 'child', reason })
  }
  assert.equal(writes.length, 3)
})

test('only literal true confirms an observation; a lost receipt never triggers another write', async () => {
  const context = { cancelDeadline: Promise.withResolvers().promise }
  const ref = { taskId: 'seat', attemptId: 'a1' }
  for (const receipt of [true, false, undefined, { ok: true }, new Error('lost')]) {
    const writes = []
    const { observeTerminal } = createCouncilLedger({
      observe(input) {
        writes.push(input)
        if (receipt instanceof Error) throw receipt
        return receipt
      },
    })
    assert.equal(await observeTerminal(context, ref, { kind: 'unverified', code: 'private error details' }), receipt === true)
    assert.deepEqual(writes, [{ ...ref, state: 'unreconciled', reason: 'redacted' }])
  }
})
