import assert from 'node:assert/strict'
import test from 'node:test'
import { interruptedEvidence, interruptedScope, isRecoveryActivity, recoveryBinding, storedRecoveryTail, verifiedContinuationFailure } from '../lib/interrupted-recovery.js'
import { makeCwd, resolvePhysicalPath } from '../lib/path-identity.js'
import { ROLE_IDS } from '../lib/roles.js'
import { VERIFIED_CHILD_FAILURE, VERIFIED_RESUMABLE_CONTINUATION, stableTaskId } from '../lib/task-ledger.js'
import { RUNTIME_REASONS } from '../lib/runtime-contract.js'

const message = { id: 'm', role: 'user', turn: 1, source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root' } }
const selection = { provider: 'p', model: 'm' }
const end = { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'error', error: { status: 503 } } } }
const events = [
  { seq: 0, type: 'subagent/descriptor', data: { provider: 'spawn', mode: 'continuable' } },
  { seq: 1, type: 'model/selection', data: selection },
  { seq: 2, type: 'turn/start', data: { turn: 1 } },
  { seq: 3, type: 'user/message', data: message }, end,
]
const claim = { role: 'fixer', selection }
const attempt = { childId: 'child', taskId: 'task', role: claim.role, reason: VERIFIED_CHILD_FAILURE,
  failureClass: 'transient-provider', ...recoveryBinding(claim, message.id) }

test('cold recovery keeps the same child across changed or missing member tool snapshots for every role', () => {
  const initial = { activeScheme: 'a', schemes: [{ id: 'a' }] }
  const limited = { activeScheme: 'a', schemes: [{ id: 'a', memberPermissions: { readOnly: [], fixer: [], designer: [], librarian: [] } }] }
  for (const role of ROLE_IDS) {
    const binding = recoveryBinding({ role, selection, permissionConfig: initial }, message.id)
    assert.ok(binding.recoveryKey, role)
    assert.deepEqual(recoveryBinding({ role, selection, permissionConfig: limited }, message.id), binding, role)
    assert.deepEqual(recoveryBinding({ role, selection }, message.id), binding, role)
    assert.deepEqual(interruptedEvidence(events, { ...attempt, role, ...binding }, 'root'), {
      ok: true, known: { parentId: 'root', childId: 'child', role, taskId: 'task', selection, temperature: null },
    })
  }
})

test('cold history binds one consumed relay to its owner, role, route and failed turn', () => {
  const evidence = history => interruptedEvidence(history, attempt, 'root')
  for (const [extra, reason] of [
    [{ type: 'agent/inbox/spliced', data: { inserted: [message] } }, 'input-unverified'],
    [{ type: 'user/message', data: message }, 'input-unverified'],
    [{ type: 'turn/start', data: { turn: 2 } }, 'input-unverified'],
    [{ type: 'tool/call', data: { turn: 1, callId: 'open' } }, 'turn-unverified'],
  ]) assert.deepEqual(evidence([...events, { ...extra, seq: 5 }]), { ok: false, reason })
  for (const changed of [{ ...selection, model: 'changed' }, { ...selection, provider: 'changed' }]) {
    const switched = { type: 'model/selection', data: changed, seq: 5 }
    assert.deepEqual(evidence([...events, switched]).known.selection, changed)
    assert.deepEqual(evidence(events.with(1, { ...switched, seq: 1 })), { ok: false, reason: 'binding-unverified' })
    assert.deepEqual(evidence([...events.with(1, { ...switched, seq: 1 }), { ...events[1], seq: 5 }]),
      { ok: false, reason: 'binding-unverified' }, 'a later selection cannot repair the original relay proof')
  }
  assert.deepEqual(evidence(events.slice(0, -1)), { ok: false, reason: 'turn-unverified' })
  assert.deepEqual(interruptedEvidence(events, { ...attempt, failureClass: 'denied' }, 'root'), { ok: false, reason: 'turn-unverified' })
  assert.deepEqual(interruptedEvidence(events, attempt, 'foreign'), { ok: false, reason: 'input-unverified' })
  const mismatch = { ok: false, reason: 'binding-unverified' }
  assert.deepEqual(interruptedEvidence(events, { ...attempt, role: 'designer' }, 'root'), mismatch)
  assert.deepEqual(interruptedEvidence(events, { ...attempt, ...recoveryBinding(claim, 'other-message') }, 'root'), mismatch)
  const legacy = stableTaskId('["fixer",null,[],true]', selection.provider, selection.model, message.id)
  assert.deepEqual(interruptedEvidence(events, { ...attempt, recoveryKey: legacy }, 'root'), mismatch)
})

test('cold history proves the original inheritance from the existing binding, not the role or current parent', () => {
  const inherited = { ...attempt, ...recoveryBinding({ ...claim, inheritedModel: true }, message.id) }
  assert.notEqual(inherited.recoveryKey, attempt.recoveryKey)
  const proof = (entry, history = events) => interruptedEvidence(history, entry, 'root')
  assert.equal(proof(inherited).known.inheritedModel, true)
  assert.equal(proof({ ...attempt, inheritedModel: true }).known.inheritedModel, undefined)
  const latest = { ...selection, model: 'other' }
  const changed = proof(inherited, [...events, { seq: 5, type: 'model/selection', data: latest }])
  assert.equal(changed.known.inheritedModel, true)
  assert.deepEqual(changed.known.selection, latest)
  assert.deepEqual(proof(inherited, events.with(1, { ...events[1], data: latest })), { ok: false, reason: 'binding-unverified' })
})

test('only actual recovery activity, not selection or session metadata, supersedes a settled task', () => {
  for (const type of ['model/selection', 'session/title', 'permission/change']) assert.equal(isRecoveryActivity({ type }), false)
  for (const type of ['turn/start', 'step/start', 'tool/call', 'assistant/message', 'workspace-root/change']) {
    assert.equal(isRecoveryActivity({ type }), true)
  }
  const notice = { source: { kind: 'model-selection', form: 'notice' } }
  for (const [data, expected] of [[notice, false], [message, true]]) {
    assert.equal(isRecoveryActivity({ type: 'user/message', data }), expected)
    assert.equal(isRecoveryActivity({ type: 'agent/inbox/spliced', data: { inserted: [data] } }), expected)
  }
})

test('cold continuation rescue requires a distinct relay in a later, completed failed turn', () => {
  const continuation = { ...attempt, stage: 'continue', state: 'failed', reason: VERIFIED_RESUMABLE_CONTINUATION }
  const prefix = events.slice(0, 2)
  const prior = [events[2], { ...events[3], data: { ...message, id: 'earlier' } }, end]
  const target = [{ type: 'turn/start', data: { turn: 2 } }, { type: 'user/message', data: { ...message, turn: 2 } },
    { ...end, data: { ...end.data, turn: 2 } }]
  const check = (history, tail = target) => interruptedEvidence([...prefix, ...history, ...tail].map((e, seq) => ({ ...e, seq })),
    continuation, 'root')
  assert.equal(check(prior).ok, true)
  const unverified = { ok: false, reason: 'turn-unverified' }
  assert.deepEqual(check([]), unverified, 'a continuation cannot be the first turn')
  assert.deepEqual(check(prior.slice(0, -1)), unverified, 'previous turn is open')
  assert.deepEqual(check(events.slice(2)), unverified, 'duplicate message id')
  assert.deepEqual(check(prior, target.slice(0, -1)), unverified)
  assert.deepEqual(check(prior, [...target, { type: 'turn/start', data: { turn: 3 } }]), { ok: false, reason: 'input-unverified' })
})

function continuationProof({ cwd, scope = 'src', beforeTurn = [], tools = [] }) {
  const activation = [...beforeTurn, events[2], events[3], ...tools, end].map((event, seq) => ({ ...event, seq }))
  const session = { header: { cwd: 'C:/old' }, seq: activation.length, readEvents: async () => activation }
  const parentSession = {}
  const child = { id: attempt.childId, session, inbox: { nextTurn: [], nextStep: [] } }
  const run = { stopped: true, startSeq: 0, child, childId: child.id, session, parentSession,
    parent: { session: parentSession }, parentId: 'root' }
  const record = { parentReceipt: true, turn: message.turn, messageId: message.id, seq: beforeTurn.length + 1,
    activationEnd: { localEnd: { stopReason: 'error' } } }
  const scopeKeys = [resolvePhysicalPath(scope, makeCwd('C:/live')).key]
  return verifiedContinuationFailure(run, record, attempt.failureClass, scopeKeys, cwd)
}

function successfulCall(name, args = { file_path: 'src/a.js' }) {
  return [
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'a', name, arguments: JSON.stringify(args) } },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'a', isError: false } } },
  ]
}

test('continuation resolves relative writes from the child working directory, not the inherited header', async () => {
  const tools = successfulCall('write')
  assert.ok(await continuationProof({ cwd: 'C:/live', tools }))
  assert.equal(await continuationProof({ cwd: 'C:/live', scope: 'C:/old/src', tools }), false)
})

test('continuation writes require a known local directory stable throughout the activation', async () => {
  const tools = successfulCall('edit', { file_path: 'C:/live/src/a.js' })
  const change = { type: 'workspace-root/change', data: { cwd: 'C:/other' } }
  assert.ok(await continuationProof({ cwd: 'C:/live', tools }))
  assert.equal(await continuationProof({ tools }), false, 'even an absolute target requires local execution')
  assert.equal(await continuationProof({ cwd: 'C:/live', beforeTurn: [change], tools }), false)
  assert.equal(await continuationProof({ cwd: 'C:/live', tools: [...tools, change] }), false)
})

test('nested continuation writes use the same directory proof as direct writes', async () => {
  const [call, result] = successfulCall('run_code', {})
  const inner = { rootCallId: 'a', parentCallId: 'a', subCallId: 'b', name: 'write', arguments: { file_path: 'src/a.js' } }
  const tools = [call, { type: 'tool/ptc-dispatch-start', data: inner },
    { type: 'tool/ptc-dispatch', data: { ...inner, isError: false } }, result]
  assert.ok(await continuationProof({ cwd: 'C:/live', tools }))
  assert.equal(await continuationProof({ scope: 'C:/old/src', tools }), false)
})

test('continuations without writes need no directory proof', async () => {
  const change = { type: 'workspace-root/change', data: { cwd: 'C:/other' } }
  assert.ok(await continuationProof({ beforeTurn: [change], tools: successfulCall('read') }))
  assert.ok(await continuationProof({}))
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

test('a plugin-reload cancellation accepts only an aborted parent/disposed turn', () => {
  const reload = { ...attempt, state: 'cancelled', reason: RUNTIME_REASONS.PLUGIN_RELOAD }
  const ending = reason => [...events.slice(0, -1), { ...end, data: { ...end.data, reason } }]
  for (const kind of ['parent', 'disposed']) {
    assert.equal(interruptedEvidence(ending({ kind: 'aborted', reason: { kind } }), reload, 'root').ok, true)
  }
  for (const reason of [
    { kind: 'aborted', reason: { kind: 'user' } },
    { kind: 'error', error: { status: 503 } },
  ]) {
    assert.deepEqual(interruptedEvidence(ending(reason), reload, 'root'), { ok: false, reason: 'reload-outcome-unverified' })
  }
  const ordinaryCancel = { ...reload, reason: 'aborted' }
  assert.deepEqual(
    interruptedEvidence(ending({ kind: 'aborted', reason: { kind: 'parent' } }), ordinaryCancel, 'root'),
    { ok: false, reason: 'turn-unverified' },
  )
})

test('reload accepts consumed parent steers but rejects unclaimed, cancelled or unrelated input', () => {
  const reload = { ...attempt, state: 'cancelled', reason: RUNTIME_REASONS.PLUGIN_RELOAD }
  const last = { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } } }
  const proof = extra => interruptedEvidence([...events.slice(0, -1), ...extra, last]
    .map((e, seq) => ({ ...e, seq })), reload, 'root')
  const splice = data => ({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [], ...data } })
  const steer = id => {
    const item = { id, role: 'user', source: message.source }
    return [splice({ inserted: [item] }), splice({ removedCount: 1 }), { type: 'user/message', data: item }]
  }
  const [queued, removed, consumed] = steer('A')
  assert.equal(proof([...steer('A'), ...steer('B')]).ok, true)
  for (const bad of [[queued], [queued, removed], [consumed], [queued, consumed, removed],
    [queued, splice({ removedCount: 1, outcome: 'canceled' }), consumed],
    [...steer('A'), ...steer('A')], steer(message.id),
    [queued, removed, { ...consumed, data: { ...consumed.data, source: { ...message.source, senderSessionId: 'other' } } }]]) {
    assert.deepEqual(proof(bad), { ok: false, reason: 'input-unverified' })
  }
})

test('reload requires closed, matching native and nested calls, not successful tool outcomes', () => {
  const reload = { ...attempt, state: 'cancelled', reason: RUNTIME_REASONS.PLUGIN_RELOAD }
  const last = { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } } }
  const root = { turn: 1, step: 35, callId: 'R', name: 'cua_run_code', arguments: '{}' }
  const inner = { rootCallId: 'R', parentCallId: 'R', subCallId: 'S', name: 'cua', arguments: {} }
  const result = { turn: 1, step: 35, message: { role: 'tool', toolCallId: 'R' } }
  const check = delta => interruptedEvidence([...events.slice(0, -1),
    { type: 'tool/call', data: root }, { type: 'tool/ptc-dispatch-start', data: inner },
    ...(delta ? [{ type: 'tool/ptc-dispatch', data: { ...inner, ...delta } }] : []),
    { type: 'tool/result', data: result }, last].map((e, seq) => ({ ...e, seq })), reload, 'root')
  assert.equal(check({ isError: true, error: { code: 'UNSUPPORTED' } }).ok, true)
  for (const bad of [null, { parentCallId: 'wrong' }, { rootCallId: 'wrong' }, { subCallId: 'wrong' },
    { name: 'unknown' }]) assert.deepEqual(check(bad), { ok: false, reason: 'tool-call-unverified' })
  assert.deepEqual(check({ error: { code: 'TOOL_OUTCOME_UNKNOWN' } }), { ok: false, reason: 'tool-outcome-unknown' })
})
