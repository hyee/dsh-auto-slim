import assert from 'node:assert/strict'
import test from 'node:test'
import { boundReportText, createChildCommunication, MAX_REPORT_TO_PARENT_MESSAGE } from '../lib/child-communication.js'

function fixture() {
  const sent = []
  const parent = {
    session: { id: 'parent' }, status: 'running', inbox: { nextStep: [], nextTurn: [] },
    send(message, target, wake) { sent.push({ message, target, wake }) },
    steer(message) { sent.push({ message, wake: true }) },
  }
  const child = { session: { id: 'child' } }
  const claim = { parentId: 'parent', taskId: 't', role: 'fixer' }
  const current = { claim, parent, active: 't', disposed: false }
  const listeners = new Map()
  const ctx = {
    agents: { get: id => id === 'parent' ? current.parent : undefined },
    on(name, callback) {
      assert.equal(listeners.has(name), false, name)
      listeners.set(name, callback)
      return () => listeners.delete(name)
    },
  }
  const owner = createChildCommunication(ctx, {
    defineTool: spec => spec,
    registry: { lookup: id => id === 'child' ? current.claim : undefined, activeTaskIdOf: () => current.active },
    rootOf: id => id === 'parent' ? { agent: parent } : undefined,
    sessionIdOf: agent => agent.session.id, isParentless: agent => agent === parent,
    verifyChild: agent => agent === child ? { kind: 'child', record: current.claim } : { kind: 'none' },
    isDisposed: () => current.disposed, verifiedAckCaller: exec => exec.agent,
    acknowledgeSteer: (_exec, agent, id) => agent === child && id === 'steer-id',
  })
  const tool = owner.makeChildReportTool(child, 'fixer', 'write', claim, () => true)
  const send = (message, kind = 'evidence') => tool.execute({ kind, message }, { agent: child })
  const ack = (messageId, agent = parent) => owner.acknowledgeFeedback({ intent: 'ack', messageId }, { agent })
  return { ctx, listeners, owner, current, send, ack, sent, child, parent, claim }
}

test('receipt ownership is exact across report, admission, current claim, ACK and revoke', async () => {
  const { owner, current, parent, child, ack, claim, send, sent } = fixture()
  const { messageId } = await send('evidence')
  const [{ message, target, wake }] = sent
  assert.deepEqual([message.id, target, wake], [messageId, 'next-step', false])
  assert.equal(ack(messageId).code, 'FEEDBACK_ACK_UNAVAILABLE')
  const event = { type: 'user/message', surfaceOp: 'append', seq: 0, data: message }
  await owner.observeSession(parent.session, event)
  assert.equal(ack(messageId).code, 'FEEDBACK_ACK_UNAVAILABLE')
  parent.session.readEvents = async () => [event]
  await owner.observeSession(parent.session, event)
  assert.equal(ack(messageId, { ...parent }).code, 'FEEDBACK_ACK_UNAVAILABLE')
  assert.deepEqual(ack(messageId), { status: 'acknowledged', messageId })
  assert.deepEqual(ack(messageId), { status: 'acknowledged', messageId })
  current.claim = { ...claim }
  assert.equal(ack(messageId).code, 'FEEDBACK_ACK_UNAVAILABLE')
  current.claim = claim
  owner.revoke(child)
  assert.equal(ack(messageId).code, 'FEEDBACK_ACK_UNAVAILABLE')
  assert.deepEqual(await send('steer-id', 'ack'), { status: 'acknowledged', messageId: 'steer-id' })
  assert.equal((await send('not-the-steer', 'ack')).code, 'STEER_ACK_UNAVAILABLE')
  assert.equal(sent.length, 1)
})

test('a move to another queue retains deduplication; a consumed turn without admission frees the missing-tool marker', async () => {
  const { owner, parent, listeners, send, sent } = fixture()
  const off = owner.subscribeInbox()
  const text = '[missing-tool:read] blocked'
  const first = await send(text)
  const { message } = sent[0]
  listeners.get('agent/inbox/discarded')({ agent: parent, message })
  parent.inbox.nextTurn.push(message)
  await Promise.resolve()
  assert.equal((await send(text)).status, 'suppressed')
  parent.inbox.nextTurn.pop()
  listeners.get('agent/inbox/claimed')({ agent: parent, message, turn: 2 })
  owner.observeSession(parent.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } })
  await Promise.resolve()
  const second = await send(text)
  assert.equal(second.status, 'accepted')
  assert.notEqual(second.messageId, first.messageId)
  assert.equal(sent.length, 2)
  off()
  assert.equal(listeners.size, 0)
})

test('quiet failure never wakes the parent and altered live identities cannot send', async () => {
  const { owner, current, parent, send, sent } = fixture()
  delete parent.send
  assert.equal((await send('no channel')).code, 'FEEDBACK_QUIET_UNAVAILABLE')
  current.active = 'other'
  assert.equal((await send('wrong task', 'blocker')).code, 'FEEDBACK_CONTEXT_UNAVAILABLE')
  current.active = 't'
  current.parent = { ...parent }
  assert.equal(owner.liveFeedbackParent('parent', parent.session), undefined)
  assert.equal((await send('changed parent', 'blocker')).code, 'FEEDBACK_CONTEXT_UNAVAILABLE')
  current.parent = parent
  current.disposed = true
  assert.equal((await send('late', 'blocker')).code, 'FEEDBACK_CONTEXT_UNAVAILABLE')
  assert.deepEqual(sent, [])
})

test('missing channels leave both report and missing-tool deduplication free for the first real send', async () => {
  const { parent, send, sent } = fixture()
  const text = '[missing-tool:read] cannot read'
  const { send: quiet, steer } = parent
  delete parent.send
  delete parent.steer
  for (const kind of ['evidence', 'blocker']) {
    const failure = await send(text, kind)
    assert.equal(failure.deliveryState, 'not_delivered')
    assert.equal(failure.messageId, undefined)
  }
  parent.send = quiet
  parent.steer = steer
  assert.equal((await send(text)).status, 'accepted')
  assert.equal((await send(text, 'blocker')).status, 'suppressed')
  assert.equal(sent.length, 1)
})

test('the same attempt admits different reports but suppresses exact in-flight and unconfirmed duplicates', async () => {
  const { owner, parent, send, sent, ack } = fixture()
  const pending = Promise.withResolvers()
  parent.steer = message => { sent.push(message); return pending.promise }
  parent.followup = () => { sent.push('unexpected fallback') }
  const blocker = text => send(text, 'blocker')
  const first = blocker('question A')
  const duplicate = await blocker('question A')
  const second = blocker('question B')
  assert.equal(sent.length, 2)
  assert.equal(duplicate.messageId, sent[0].id)
  assert.equal(duplicate.status, 'suppressed')
  pending.reject(new Error('reply lost'))
  const results = await Promise.all([first, second])
  assert.deepEqual(results.map(result => result.deliveryState), ['unconfirmed', 'unconfirmed'])
  assert.notEqual(results[0].messageId, results[1].messageId)
  assert.equal((await blocker('question B')).messageId, sent[1].id)
  assert.equal(sent.length, 2)
  const event = { type: 'user/message', surfaceOp: 'append', seq: 0, data: sent[1] }
  parent.session.readEvents = async () => [event]
  await owner.observeSession(parent.session, event)
  assert.equal(ack(sent[0].id).code, 'FEEDBACK_ACK_UNAVAILABLE')
  assert.equal(ack(sent[1].id).status, 'acknowledged')
})

test('a committed report wins the send race even if the host then rejects', async () => {
  const { owner, parent, send, ack } = fixture()
  parent.send = async message => {
    const event = { type: 'user/message', surfaceOp: 'append', seq: 0, data: message }
    parent.session.readEvents = async () => [event]
    void owner.observeSession(parent.session, event)
    throw new Error('reply lost after commit')
  }
  const result = await send('observed during send')
  assert.equal(result.status, 'unconfirmed')
  assert.equal(result.deliveryState, 'delivered')
  assert.equal(ack(result.messageId).status, 'acknowledged')
})

test('pending guidance binds only the matching start and both scope and mount teardown release it once', () => {
  const { child, claim, owner, listeners } = fixture()
  let identity, cleanup
  let mounts = 0
  let lifts = 0
  child.ctx = {
    effect(install) { cleanup = install() },
    subagents: { namesOf: () => identity },
    systemPrompt: { getContextOrder: () => 1, context() { mounts++; return () => { lifts++ } } },
  }
  owner.registerChildCommunication(child, 'fixer', 'write', claim)
  const onStart = listeners.get('subagent/start')
  identity = { self: 'fixer', parent: 'lead' }
  onStart({ id: 'child', parentSessionId: 'other' })
  assert.equal(mounts, 0)
  onStart({ id: 'child', parentSessionId: 'parent' })
  assert.equal(mounts, 1)
  assert.equal(listeners.size, 0)
  owner.disposeContexts()
  cleanup()
  assert.equal(lifts, 1)
})

test('reports count code points and fit the truncation marker inside the character limit', () => {
  const marker = '\n... [truncated by auto-slim]'
  const limit = MAX_REPORT_TO_PARENT_MESSAGE
  const prefix = '中'.repeat(limit - marker.length - 1) + '😀'
  const exact = prefix + 'x'.repeat(marker.length)
  assert.deepEqual(boundReportText(exact), { text: exact, truncated: false, originalLength: limit })
  assert.deepEqual(boundReportText(exact + 'y'), { text: prefix + marker, truncated: true, originalLength: limit + 1 })
})
