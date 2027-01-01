import assert from 'node:assert/strict'
import test from 'node:test'
import { allowsRouteFallback, allowsSameChildRecovery, verifiedRecoveryTools } from '../lib/recovery-eligibility.js'

const turn = { number: 1, message: { seq: 1 }, end: { seq: 7 } }
const call = { verified: true, ptc: false, id: 'root', turn: 1, step: 2 }
const nested = { verified: true, ptc: true, id: 'inner', rootCallId: 'root', parentCallId: 'root', name: 'read' }
const events = Object.freeze([
  { ...call, seq: 2, start: true, name: 'run_code' },
  { ...nested, seq: 3, start: true },
  { ...nested, seq: 4, start: false, success: true },
  { ...call, seq: 5, start: false, success: true },
].map(Object.freeze))

test('rechecking frozen tool evidence never annotates or reuses call state', () => {
  assert.equal(verifiedRecoveryTools(turn, events), true)
  assert.equal(verifiedRecoveryTools(turn, events), true)
  assert.equal(verifiedRecoveryTools(turn, [events[0], events[3]]), false)
  assert.equal(verifiedRecoveryTools(turn, events), true)
})

test('a missing, unsuccessful, uncommitted or mismatched result never proves recovery safety', () => {
  const [open, start, end, close] = events
  for (const evidence of [
    [open, start, close], [open, end, start, close], [open, start, end, { ...close, step: 3 }],
    [open, start, { ...end, success: false }, close], [open, start, { ...end, verified: false }, close],
    [open, { ...start, parentCallId: 'foreign' }, end, close], [{ ...open, turn: 3 }, start, end, close],
    [open, start, end, { ...close, seq: 7 }], [open, { ...start, name: 'terminal' }, end, close],
  ]) assert.equal(verifiedRecoveryTools(turn, evidence), false)
})

test('route fallback and same-child recovery consume separate gates, not a failure label alone', () => {
  const run = { firstTurn: turn, recoveryTools: events }
  const input = { run, failureClass: 'provider-transport', observation: {} }
  assert.equal(allowsRouteFallback('provider-transport', { code: 'TRANSPORT' }, 'a1'), false)
  assert.equal(allowsRouteFallback('transient-provider', { code: 'RATE_LIMIT' }, 'a1'), false)
  assert.equal(allowsRouteFallback('transient-provider', { status: 503 }, undefined), false)
  assert.equal(allowsRouteFallback('transient-provider', { status: 503 }, 'a1'), true)
  assert.equal(allowsSameChildRecovery(input), true)
  for (const patch of [{ failureClass: 'denied' }, { failureClass: 'delivery-unknown' }, { aborted: true },
    { uncertainDelivery: true }, { teardownFailed: true }, { run: { ...run, multipleTurns: true } },
    { observation: { unverifiedRead: true } }, { observation: { scopeAudit: {} } }]) {
    assert.equal(allowsSameChildRecovery({ ...input, ...patch }), false)
  }
})
