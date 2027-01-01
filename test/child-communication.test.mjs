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
  owner.observeSession(parent.session, { type: 'user/message', surfaceOp: 'append', data: message })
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
