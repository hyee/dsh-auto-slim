import assert from 'node:assert/strict'
import test from 'node:test'
import { createMessageReceipts, isCommittedMessage, matchesMessageEvent, messageIdentity } from '../lib/message-receipts.js'

function fixture() {
  const events = []
  const session = { id: 'root', get seq() { return events.length }, readEvents: async (from, to) => events.slice(from, to) }
  const recipient = { session, inbox: { nextTurn: [], nextStep: [] } }
  const message = {
    id: 'id', role: 'user', content: [{ type: 'text', text: 'private prompt' }],
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child', stopReason: 'completed', summary: 'notice' },
  }
  const append = (data = message, fields) => {
    const event = { seq: events.length, type: 'user/message', surfaceOp: 'append', data, ...fields }
    events.push(event)
    return event
  }
  const states = []
  const receipts = createMessageReceipts((_record, state) => states.push(state))
  return { session, recipient, message, append, states, receipts }
}

test('only an exact committed append in the intended session after reservation proves delivery', async () => {
  const { recipient, session, message, append } = fixture()
  const old = append()
  const identity = messageIdentity(recipient, message)
  const event = append(structuredClone(message))
  const check = candidate => isCommittedMessage(identity, session, candidate)
  assert.equal(matchesMessageEvent(identity, session, event), true)
  assert.equal(await check(event), true)
  assert.equal(await isCommittedMessage(identity, { ...session }, event), false)
  for (const candidate of [
    old, { ...event }, { ...event, seq: undefined }, append(message, { type: 'agent/inbox/spliced' }),
    append(message, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } }),
    append({ ...message, id: 'other' }), append({ ...message, role: 'assistant' }),
    append({ ...message, source: { ...message.source, senderSessionId: 'other' } }),
    append({ ...message, source: { ...message.source, extra: true } }),
    append({ ...message, content: [...message.content, ...message.content] }),
    append({ ...message, content: [{ type: 'text', text: 'changed prompt' }] }),
  ]) assert.equal(await check(candidate), false)
  message.source.summary = 'mutated source'
  assert.equal(await check(append()), false)
  session.firstLifecycleSeq = 2
  assert.equal(await check(event), false)
  session.firstLifecycleSeq = 0
  session.readEvents = async () => { throw new Error('unavailable') }
  assert.equal(await check(event), false)
})

test('an append receipt matches the complete steer text without storing the prompt', async () => {
  const { recipient, session, message, append } = fixture()
  message.source = { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' }
  const identity = messageIdentity(recipient, message)
  assert.doesNotMatch(JSON.stringify(identity), /private prompt/)
  const edited = { ...message, content: [{ type: 'text', text: 'private prompt, but altered' }] }
  assert.equal(await isCommittedMessage(identity, session, append(edited)), false)
  assert.equal(await isCommittedMessage(identity, session, append()), true)
})

test('an unattempted delivery frees its id, but an uncertain invocation keeps the original receipt', async () => {
  const { recipient, session, message, append, receipts, states } = fixture()
  const unsent = receipts.track(recipient, message)
  await receipts.settleSend(unsent, 'not_delivered')
  const attempted = receipts.track(recipient, message)
  assert.notEqual(attempted, unsent)
  assert.equal(receipts.track(recipient, message), undefined)
  await receipts.settleSend(attempted, 'unconfirmed')
  assert.equal(receipts.track(recipient, message), undefined)
  await receipts.observe(session, append())
  assert.equal(attempted.deliveryState, 'delivered')
  assert.deepEqual(states, ['not_delivered', 'unconfirmed', 'delivered'])
})

test('a delayed matching commit survives discard or turn end and settles only once', async () => {
  for (const claimed of [false, true]) {
    const { recipient, session, message, append, receipts, states } = fixture()
    const record = receipts.track(recipient, message)
    const event = append()
    await receipts.settleSend(record, 'unconfirmed')
    if (claimed) receipts.claim(recipient, message, 4)
    else receipts.discard(recipient, message)
    const proof = Promise.withResolvers()
    session.readEvents = () => proof.promise
    const checks = [receipts.observe(session, event), receipts.observe(session, event)]
    await receipts.observe(session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
    assert.deepEqual(states, ['unconfirmed'])
    proof.resolve([event])
    await Promise.all(checks)
    assert.deepEqual(states, ['unconfirmed', 'delivered'])
  }
})

test('an old proof cannot publish after the live session or receipt has been replaced', async () => {
  for (const changeSession of [false, true]) {
    const { recipient, session, message, append, receipts, states } = fixture()
    const record = receipts.track(recipient, message)
    const event = append()
    const checking = receipts.observe(session, event)
    if (changeSession) recipient.session = { ...session }
    else receipts.records.delete(message.id)
    await checking
    assert.equal(record.deliveryState, 'unconfirmed')
    assert.deepEqual(states, [])
  }
})
