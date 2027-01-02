import assert from 'node:assert/strict'
import test from 'node:test'
import { createFeedbackReceipts } from '../lib/feedback-receipts.js'

const turnEnd = (turn, reason = { kind: 'completed' }) => ({ type: 'turn/end', data: { turn, reason } })

function fixture(t) {
  let now = 1_000
  t.mock.method(Date, 'now', () => now)
  const events = []
  const parent = {
    session: { id: 'parent', get seq() { return events.length }, readEvents: async (from, to) => events.slice(from, to) },
    inbox: { nextTurn: [], nextStep: [] },
  }
  const child = { session: { id: 'child' } }
  let claim = { role: 'fixer', taskId: 'task' }
  let attemptId = 1
  const states = []
  const attempts = []
  const receipts = createFeedbackReceipts(record => record.claim === claim, (record, state) => {
    states.push([record.messageId, state])
    attempts.push(record.attemptId)
  })
  const reserve = (text, kind = 'evidence', binding) => receipts.reserve({
    parent, parentSession: parent.session, parentId: parent.session.id,
    child, childSession: child.session, childId: child.session.id, claim, kind, attemptId, ...binding,
  }, text)
  const eventFor = ({ message }) => {
    const event = { type: 'user/message', surfaceOp: 'append', seq: events.length, data: message }
    events.push(event)
    return event
  }
  return {
    receipts, reserve, eventFor, states, attempts, parent, child,
    advance: amount => { now += amount },
    continueTask: () => { claim = { ...claim }; attemptId += 1 },
  }
}

test('feedback receipt matches only an exact admitted user message and acknowledges idempotently', async t => {
  const { receipts, reserve, eventFor, states, parent } = fixture(t)
  const first = reserve('report text')
  const { record: { messageId: id } } = first
  const event = eventFor(first)
  await receipts.settleSend(first.record, 'queued')
  for (const changes of [
    { id: 'different-id' }, { role: 'assistant' }, { content: [{ type: 'text', text: `corrupt ${event.data.content[0].text}` }] },
    ...Object.entries({ kind: 'user', form: 'chat', senderSessionId: 'other', senderRole: 'oracle', reportKind: 'blocker' })
      .map(([key, value]) => ({ source: { ...event.data.source, [key]: value } })),
  ]) {
    await receipts.observe(parent.session, eventFor({ message: { ...event.data, ...changes } }))
    assert.equal(receipts.acknowledge(parent, id), false)
  }
  await receipts.observe({ ...parent.session }, event)
  await receipts.observe(parent.session, { ...event })
  assert.equal(receipts.acknowledge(parent, id), false)
  await receipts.observe(parent.session, event)
  assert.equal(receipts.acknowledge({ ...parent }, id), false)
  assert.equal(receipts.acknowledge(parent, id), true)
  assert.equal(receipts.acknowledge(parent, id), true)
  receipts.discard(parent, event.data)
  await receipts.observe(parent.session, event)
  assert.deepEqual(states, [[id, 'queued'], [id, 'delivered'], [id, 'acknowledged']])
  assert.equal(Object.values(first.record).includes('report text'), false)
})

test('feedback keeps in-flight and unknown sends deduplicated without crowding out urgent kinds', async t => {
  const { receipts, reserve, eventFor, states, parent, continueTask } = fixture(t)
  const first = reserve('in-flight')
  assert.deepEqual(reserve('in-flight'), { record: first.record, duplicate: true })
  for (let i = 1; i < 8; i += 1) {
    await receipts.settleSend(reserve(`different evidence ${i}`).record, 'queued')
  }
  assert.equal(reserve('extra evidence'), undefined)
  assert.ok(reserve('a new blocker', 'blocker'))
  assert.ok(reserve('a new decision', 'decision_needed'))
  await receipts.settleSend(first.record, 'unconfirmed')
  assert.deepEqual(reserve('in-flight'), { record: first.record, duplicate: true })
  assert.equal(receipts.acknowledge(parent, first.record.messageId), false)
  await receipts.observe(parent.session, eventFor(first))
  assert.equal(receipts.acknowledge(parent, first.record.messageId), true)
  const extra = reserve('extra evidence')
  assert.ok(extra)
  assert.deepEqual(states.slice(-3), ['unconfirmed', 'delivered', 'acknowledged'].map(state => [first.record.messageId, state]))
  continueTask()
  assert.equal(receipts.acknowledge(parent, first.record.messageId), false)
  assert.equal(reserve('in-flight'), undefined)
  receipts.discard(parent, extra.message)
  await Promise.resolve()
  assert.notEqual(reserve('in-flight').record.messageId, first.record.messageId)
})

test('feedback observes a commit during send and drops only receipt metadata on revoke or expiry', async t => {
  const { receipts, reserve, eventFor, states, parent, child, advance } = fixture(t)
  const first = reserve('urgent', 'blocker')
  const id = first.record.messageId
  await receipts.observe(parent.session, eventFor(first))
  assert.deepEqual(states, [[id, 'queued'], [id, 'delivered']])
  advance(10 * 60 * 1000)
  assert.equal(receipts.acknowledge(parent, id), false)
  const next = reserve('urgent', 'blocker')
  assert.notEqual(next.record.messageId, id)
  await receipts.settleSend(first.record, 'unconfirmed')
  await receipts.observe(parent.session, eventFor(next))
  receipts.revoke(child)
  assert.equal(receipts.acknowledge(parent, next.record.messageId), false)
  await receipts.observe(parent.session, eventFor(next))
  assert.deepEqual(states.slice(-2), [[next.record.messageId, 'queued'], [next.record.messageId, 'delivered']])
})

test('quiet reports keep their parent slots after children leave and until an exact append', async t => {
  const { receipts, reserve, eventFor, states, parent, child, advance } = fixture(t)
  const first = reserve('report from the first child')
  await receipts.settleSend(first.record, 'queued')
  receipts.revoke(child)
  for (let i = 1; i < 8; i += 1) {
    const oldChild = { session: { id: `child-${i}` } }
    const { record } = reserve(`report from child ${i}`, 'evidence', {
      child: oldChild, childSession: oldChild.session, childId: oldChild.session.id,
    })
    await receipts.settleSend(record, 'unconfirmed')
    receipts.revoke(oldChild)
  }
  assert.equal(reserve('extra evidence'), undefined)
  advance(10 * 60 * 1000)
  const event = eventFor(first)
  await receipts.observe(parent.session, { ...event, surfaceOp: 'insert' })
  await receipts.observe({ ...parent.session }, event)
  assert.equal(reserve('extra evidence'), undefined)
  assert.ok(reserve('urgent blocker', 'blocker'))
  assert.ok(reserve('urgent decision', 'decision_needed'))
  await receipts.observe(parent.session, event)
  assert.deepEqual(states.at(-1), [first.record.messageId, 'delivered'])
  assert.equal(receipts.acknowledge(parent, first.record.messageId), false)
  assert.ok(reserve('extra evidence'))
})

test('elapsed time cannot release an unconfirmed send or extend its acknowledgement window', async t => {
  const { receipts, reserve, eventFor, states, parent, advance } = fixture(t)
  const first = reserve('slow send')
  const { record } = first
  advance(10 * 60 * 1000)
  await receipts.settleSend(record, 'unconfirmed')
  assert.deepEqual(reserve('slow send'), { record, duplicate: true })
  await receipts.observe(parent.session, eventFor(first))
  assert.deepEqual(states, [[record.messageId, 'unconfirmed'], [record.messageId, 'delivered']])
  assert.equal(receipts.acknowledge(parent, record.messageId), false)
  assert.notEqual(reserve('slow send').record.messageId, record.messageId)
})

test('a continuation does not consume or acknowledge the previous claim’s report', async t => {
  const { receipts, reserve, eventFor, states, attempts, parent, continueTask } = fixture(t)
  const first = reserve('same report')
  await receipts.settleSend(first.record, 'queued')
  continueTask()
  const next = reserve('same report')
  assert.notEqual(first.record.messageId, next.record.messageId)
  const oldEvent = eventFor(first)
  await receipts.observe(parent.session, eventFor({ message: { ...oldEvent.data, id: next.record.messageId } }))
  assert.equal(receipts.acknowledge(parent, next.record.messageId), false)
  await receipts.observe(parent.session, oldEvent)
  assert.equal(receipts.acknowledge(parent, first.record.messageId), false)
  assert.equal(receipts.acknowledge(parent, next.record.messageId), false)
  assert.deepEqual(states.at(-1), [first.record.messageId, 'delivered'])
  assert.equal(attempts.at(-1), 1)
  await receipts.observe(parent.session, eventFor(next))
  assert.equal(receipts.acknowledge(parent, next.record.messageId), true)
  assert.equal(attempts.at(-1), 2)
})

test('only an exact discard by the original parent frees pending quota, including a same-ID edit', async t => {
  const { receipts, reserve, eventFor, states, parent, child, advance } = fixture(t)
  const first = reserve('withdrawn report')
  const { message } = first
  const edited = { ...message, content: [{ type: 'text', text: `changed ${message.content[0].text}` }] }
  for (let i = 1; i < 8; i += 1) assert.ok(reserve(`pending ${i}`))
  receipts.revoke(child)
  advance(10 * 60 * 1000)

  receipts.discard({ ...parent }, message)
  const { session } = parent
  parent.session = { ...session }
  receipts.discard(parent, message)
  parent.session = session
  receipts.discard(parent, { ...message, id: 'other-id' })
  receipts.discard(parent, { ...message, role: 'assistant' })
  receipts.discard(parent, { ...message, source: { ...message.source, senderRole: 'oracle' } })
  receipts.discard(parent, { ...message, source: { ...message.source, extra: true } })
  receipts.discard(parent, edited)
  await Promise.resolve()
  assert.deepEqual(states, [])

  const { inbox } = parent
  parent.inbox = { nextTurn: [], get nextStep() { throw new Error('inbox unavailable') } }
  receipts.discard(parent, message)
  await Promise.resolve()
  parent.inbox = inbox
  assert.deepEqual(states, [])

  receipts.discard(parent, message)
  parent.session = { ...session }
  await Promise.resolve()
  parent.session = session
  assert.deepEqual(states, [])

  inbox.nextStep.push(message)
  receipts.discard(parent, message)
  await Promise.resolve()
  assert.deepEqual(states, [])
  assert.equal(reserve('extra evidence'), undefined)

  const [removed] = inbox.nextStep.splice(0, 1, edited)
  receipts.discard(parent, removed)
  receipts.discard(parent, removed)
  await Promise.resolve()
  await receipts.observe(session, eventFor(first))
  await receipts.settleSend(first.record, 'queued')
  assert.equal(receipts.acknowledge(parent, message.id), false)
  assert.deepEqual(states, [[message.id, 'not_delivered']])
  assert.ok(reserve('extra evidence'))
})

test('moving a report across inbox queues keeps the original receipt pending', async t => {
  const { receipts, reserve, eventFor, parent } = fixture(t)
  const first = reserve('moving report')
  const { nextTurn, nextStep } = parent.inbox
  await receipts.settleSend(first.record, 'queued')
  nextTurn.push(first.message)
  const message = nextTurn.pop()
  receipts.discard(parent, message)
  nextStep.push(message)
  await Promise.resolve()
  assert.deepEqual(reserve('moving report'), { record: first.record, duplicate: true })
  nextStep.pop()
  await receipts.observe(parent.session, eventFor(first))
  assert.equal(receipts.acknowledge(parent, message.id), true)
})

test('an exact admission before the discard check wins the race', async t => {
  const { receipts, reserve, eventFor, states, parent } = fixture(t)
  const first = reserve('admitted report')
  const event = eventFor(first)
  receipts.discard(parent, event.data)
  await receipts.observe(parent.session, event)
  await Promise.resolve()
  assert.equal(receipts.acknowledge(parent, event.data.id), true)
  assert.deepEqual(states, ['queued', 'delivered', 'acknowledged'].map(state => [event.data.id, state]))
})

test('a claim before the discard check protects a report moved across queues', async t => {
  const { receipts, reserve, eventFor, states, parent } = fixture(t)
  const first = reserve('claim after moving')
  const { nextTurn, nextStep } = parent.inbox
  await receipts.settleSend(first.record, 'queued')
  nextTurn.push(first.message)
  queueMicrotask(() => receipts.claim(parent, nextStep.shift(), 1))
  const message = nextTurn.pop()
  receipts.discard(parent, message)
  nextStep.push(message)
  await Promise.resolve()
  assert.deepEqual(nextStep, [])
  assert.deepEqual(states, [[message.id, 'queued']])
  const admitted = receipts.observe(parent.session, eventFor(first))
  receipts.observe(parent.session, turnEnd(1))
  await admitted
  assert.equal(receipts.acknowledge(parent, message.id), true)
  assert.deepEqual(states, ['queued', 'delivered', 'acknowledged'].map(state => [message.id, state]))
})

test('a settled turn releases an exact claim that was never admitted or returned', async t => {
  const { receipts, reserve, states, parent } = fixture(t)
  for (const [turn, reason] of [
    [1, { kind: 'completed' }],
    [2, { kind: 'aborted', reason: { kind: 'user' } }],
    [3, { kind: 'error', error: { code: 'UNKNOWN', message: 'preparation failed' } }],
  ]) {
    const text = `not admitted in turn ${turn}`
    const report = reserve(text)
    const { message } = report
    await receipts.settleSend(report.record, 'queued')
    receipts.claim(parent, message, turn)
    receipts.observe(parent.session, turnEnd(turn, reason))
    assert.equal(report.record.deliveryState, 'queued')
    await Promise.resolve()
    assert.deepEqual(states.slice(-2), [[message.id, 'queued'], [message.id, 'not_delivered']])
    assert.notEqual(reserve(text).record.messageId, message.id)
    assert.equal(receipts.acknowledge(parent, message.id), false)
  }
})

test('claims require the exact report and matching session and turn to settle', async t => {
  const { receipts, reserve, states, parent } = fixture(t)
  const report = reserve('return this report')
  const { message } = report
  const { session, inbox } = parent
  await receipts.settleSend(report.record, 'queued')
  receipts.claim({ ...parent }, message, 1)
  parent.session = { ...session }
  receipts.claim(parent, message, 1)
  parent.session = session
  receipts.claim(parent, { ...message, id: 'other-id' }, 1)
  receipts.claim(parent, { ...message, content: [{ type: 'text', text: `changed ${message.content[0].text}` }] }, 1)
  receipts.observe(session, turnEnd(1))
  await Promise.resolve()
  assert.deepEqual(states, [[message.id, 'queued']])

  receipts.claim(parent, message, 2)
  receipts.observe({ ...session }, turnEnd(2))
  receipts.observe(session, turnEnd(1))
  receipts.observe(session, turnEnd(2, { kind: 'interrupted' }))
  await Promise.resolve()
  assert.deepEqual(states, [[message.id, 'queued']])

  receipts.claim(parent, message, 3)
  parent.inbox = { nextTurn: [] }
  receipts.observe(session, turnEnd(3))
  await Promise.resolve()
  parent.inbox = inbox
  assert.deepEqual(states, [[message.id, 'queued']])

  receipts.claim(parent, message, 4)
  inbox.nextTurn.push({ ...message })
  receipts.observe(session, turnEnd(4, { kind: 'aborted', reason: { kind: 'user' } }))
  await Promise.resolve()
  assert.deepEqual(states, [[message.id, 'queued']])
  receipts.discard(parent, inbox.nextTurn.pop())
  await Promise.resolve()
  assert.deepEqual(states, [[message.id, 'queued'], [message.id, 'not_delivered']])
})

test('unconfirmed reports have a global cap per kind and root revoke releases its records', async t => {
  const { receipts, reserve, parent, advance } = fixture(t)
  const parents = Array.from({ length: 8 }, (_, i) => ({ ...parent, session: { id: `parent-${i}` } }))
  const reports = await Promise.all(parents.flatMap(root => Array.from({ length: 8 }, async (_, i) => {
    const report = reserve(`pending ${i}`, 'evidence', { parent: root, parentSession: root.session, parentId: root.session.id })
    await receipts.settleSend(report.record, 'unconfirmed')
    return report
  })))
  for (let i = 0; i < 64; i += 1) assert.ok(reserve(`urgent blocker ${i}`, 'blocker'))
  advance(10 * 60 * 1000)
  assert.equal(reserve('globally full'), undefined)
  assert.equal(reserve('blockers full', 'blocker'), undefined)
  assert.ok(reserve('urgent decision despite both caps', 'decision_needed'))
  receipts.discard(parents[0], reports[0].message)
  await Promise.resolve()
  assert.ok(reserve('one free slot'))
  assert.equal(reserve('globally full again'), undefined)
  receipts.revoke(parents[0])
  assert.ok(reserve('free after root revoke'))
})
