import assert from 'node:assert/strict'
import test from 'node:test'
import { isCommittedSessionEvent, observeAnswer, targetOutput, turnFailureFacts } from '../lib/observation-evidence.js'

test('only the exact object at the committed lifecycle sequence can verify a proof', async () => {
  const event = { seq: 9 }
  const calls = []
  const session = { firstLifecycleSeq: 9, readEvents(from, to) { calls.push([from, to]); return [event] } }
  const proof = {}
  assert.equal(await isCommittedSessionEvent(session, { seq: 8 }, proof), false)
  assert.equal(await isCommittedSessionEvent(session, { ...event }, proof), false)
  assert.equal(proof.verified, undefined)
  assert.equal(await isCommittedSessionEvent(session, event, proof), true)
  assert.equal(proof.verified, true)
  assert.deepEqual(calls, [[9, 10], [9, 10]])
  session.readEvents = async () => { throw new Error('read failed') }
  assert.equal(await isCommittedSessionEvent(session, event), false)
})

test('a late read of an older answer cannot verify the newer answer or expose another turn', async () => {
  const late = Promise.withResolvers()
  const turn = { seq: 1 }
  const event = (seq, turn) => ({ seq, data: { turn, message: { content: [{ text: `answer ${seq}` }] } } })
  const older = event(2, 1)
  const current = event(3, 1)
  const session = { readEvents: seq => seq === 2 ? late.promise : [{ ...current }] }
  for (const item of [older, current, event(4, 2), older]) observeAnswer(session, item, turn, 1)
  late.resolve([older])
  await late.promise
  assert.equal(turn.answer.seq, 3)
  assert.equal(targetOutput({ firstTurn: turn, multipleTurns: true }, 'other'), undefined)
  assert.equal(targetOutput({ firstTurn: turn, multipleTurns: false }, 'direct'), 'direct')
})

test('failure facts distinguish invalid status from absent status and never infer errors from prose', () => {
  const facts = error => turnFailureFacts({ kind: 'error', error })
  assert.equal(facts({ message: 'RATE_LIMIT 429' }), undefined)
  assert.equal(facts({ code: 'RATE_LIMIT' }).status, undefined)
  assert.equal(facts({ code: 'RATE_LIMIT', status: '429' }).status, null)
  assert.deepEqual(facts({ status: 429, providerRetryAfterMs: 10 }), { code: undefined, status: 429, providerRetryAfterMs: 10 })
  assert.equal(turnFailureFacts({ kind: 'completed', error: { status: 429 } }), undefined)
})
