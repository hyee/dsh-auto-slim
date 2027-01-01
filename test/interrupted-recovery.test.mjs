import assert from 'node:assert/strict'
import test from 'node:test'
import { interruptedEvidence, interruptedScope, recoveryBinding, storedRecoveryTail } from '../lib/interrupted-recovery.js'
import { VERIFIED_CHILD_FAILURE, stableTaskId } from '../lib/task-ledger.js'

const message = { id: 'm', role: 'user', turn: 1, source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root' } }
const selection = { provider: 'p', model: 'm' }
const end = { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'error', error: { status: 503 } } } }
const events = [
  { seq: 0, type: 'subagent/descriptor', data: { provider: 'spawn', mode: 'continuable' } },
  { seq: 1, type: 'model/selection', data: selection },
  { seq: 2, type: 'turn/start', data: { turn: 1 } },
  { seq: 3, type: 'user/message', data: message }, end,
]
const attempt = { childId: 'child', taskId: 'task', role: 'fixer', reason: VERIFIED_CHILD_FAILURE,
  failureClass: 'transient-provider', ...recoveryBinding({ permissionKey: 'key', selection }, message.id) }

test('cold history binds one consumed relay to its owner, route, permission key and failed turn', () => {
  const evidence = (history, key = 'key') => interruptedEvidence(history, attempt, 'root', () => key)
  assert.deepEqual(evidence(events), { parentId: 'root', childId: 'child', role: 'fixer', taskId: 'task',
    permissionKey: 'key', selection, temperature: null })
  assert.equal(evidence(events, 'changed'), undefined)
  for (const extra of [
    { type: 'agent/inbox/spliced', data: { inserted: [message] } }, { type: 'user/message', data: message },
    { type: 'turn/start', data: { turn: 2 } }, { type: 'tool/call', data: { turn: 1, callId: 'open' } },
    { type: 'model/selection', data: { ...selection, model: 'changed' } },
  ]) assert.equal(evidence([...events, { ...extra, seq: 5 }]), undefined)
  assert.equal(evidence(events.slice(0, -1)), undefined)
  assert.equal(interruptedEvidence(events, { ...attempt, failureClass: 'denied' }, 'root', () => 'key'), undefined)
  assert.equal(interruptedEvidence(events, attempt, 'foreign', () => 'key'), undefined)
})

test('missing original scope never grants an unscoped writer', async () => {
  const scopeDigest = stableTaskId()
  assert.equal(await interruptedScope({}, { role: 'fixer', scopeDigest }), undefined)
  assert.deepEqual(await interruptedScope({}, { role: 'explorer', scopeDigest }), [])
})

test('the storage tail probe reads exactly two positions and closes even on a read error', async () => {
  const reads = []
  let closes = 0
  const plan = { childId: 'child', parentId: 'root', seq: 5, turn: 1 }
  const signal = new AbortController().signal
  const probe = events => storedRecoveryTail({ open: async () => ({
    header: { id: 'child', parentSession: 'root', origin: 'subagent' },
    read(offset, limit) {
      reads.push([offset, limit])
      if (!events) throw new Error('read unavailable')
      return { events }
    },
    close() { closes++ },
  }) }, plan, signal)
  assert.equal(await probe([end]), true)
  assert.equal(await probe([end, { seq: 5 }]), false)
  await assert.rejects(probe(), /read unavailable/)
  assert.deepEqual(reads, [[4, 2], [4, 2], [4, 2]])
  assert.equal(closes, 3)
})
