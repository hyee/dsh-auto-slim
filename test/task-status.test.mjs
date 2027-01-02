import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTaskStatusView, normalizeTaskStatusArgs, renderTaskStatus } from '../lib/task-status.js'

const terminal = { owned: true, taskId: 'task-1', childId: 'child-1', role: 'fixer',
  lock: 'free', ledger: 'succeeded', resumable: true }
const failed = { ...terminal, ledger: 'failed', failureVerified: true, attemptId: 'a2', historical: false }

test('task status keeps its fallback, exact 40000-character cap and complete truncation notice', () => {
  const block = text => [{ type: 'text', text }]
  const notice = '\n\n[Task status output was truncated. Incomplete output is not evidence that a task is settled or owned.]'
  const body = 'x'.repeat(40000 - 2) // JSON adds the two quotes.
  assert.deepEqual(renderTaskStatus(body), block(`"${body}"`))
  assert.deepEqual(renderTaskStatus(body + 'y'), block(`"${body}y${notice}`))
  for (const value of [1n, undefined]) {
    assert.deepEqual(renderTaskStatus(value), block('Task status could not be rendered.'))
  }
  assert.deepEqual(renderTaskStatus(body + '😀'), block(`"${body}😀${notice}`))
})

test('accepts the legacy id shape and an exact positive attempt id without extending other keys', () => {
  const id = 'x'.repeat(512)
  assert.deepEqual(normalizeTaskStatusArgs({ id }), { id })
  for (const attemptId of ['a1', 'a256', 'a9007199254740991']) {
    assert.deepEqual(normalizeTaskStatusArgs({ id, attemptId }), { id, attemptId })
  }
  const privateText = 'PRIVATE-ARGUMENT'
  for (const [args, field] of [
    [null, 'arguments'], ['', 'arguments'], [[], 'arguments'], [{}, 'id'], [{ attemptId: 'a1' }, 'id'],
    [{ id: ' ' }, 'id'], [{ id: ' padded ' }, 'id'], [{ id: id + 'x' }, 'id'], [{ id: 1 }, 'id'],
    [{ taskId: privateText }, 'taskId'], [{ childId: privateText }, 'childId'],
    [{ id, attemptId: 'a1', offset: privateText }, 'offset'],
    [{ id, ['__proto__']: privateText }, '__proto__'],
    ...[undefined, null, 1, 'a0', 'a01', 'a-1', 'a1.5', 'a1e2', 'A1', ' a1', 'a1 ', 'a1\n',
      'a１', 'a9007199254740992', privateText].map(attemptId => [{ id, attemptId }, 'attemptId']),
  ]) {
    const { failure } = normalizeTaskStatusArgs(args)
    assert.equal(failure.code, 'INVALID_ARGUMENT')
    assert.equal(failure.field, field)
    assert.equal(JSON.stringify(failure).includes(privateText), false)
  }
})

test('reports only verified historical terminals as settled and never includes current capability', () => {
  const historical = { ...terminal, attemptId: 'a1', historical: true, failureClass: 'transient-provider' }
  for (const evidence of [historical, { ...historical, ledger: 'failed', failureVerified: true },
    { ...historical, ledger: 'cancelled', verifiedCancellation: true, lock: 'held' }]) {
    const v = buildTaskStatusView(evidence)
    assert.deepEqual([v.status, v.verified, v.availability, v.lock], ['settled', true, 'blocked', 'unknown'])
    assert.equal(v.historical, true)
    assert.equal(v.attemptId, 'a1')
    assert.equal(Object.hasOwn(v, 'failureClass'), false)
    assert.match(v.nextAction, /not the current run.*does not prove.*lock is free.*or authorize resume or replay/)
    if (evidence.ledger === 'cancelled') assert.match(v.nextAction, /Do not resume, retry, or revive cancelled work/)
  }
  for (const ledger of ['failed', 'cancelled', 'pending', 'unreconciled', 'unknown']) {
    const v = buildTaskStatusView({ ...historical, ledger })
    assert.deepEqual([v.verified, v.availability, v.lock], [false, 'blocked', 'unknown'], ledger)
    assert.notEqual(v.status, 'settled')
    assert.equal(Object.hasOwn(v, 'failureClass'), false)
  }
})

test('preserves legacy fields while adding only validated owned attempt ids', () => {
  const legacy = buildTaskStatusView(terminal)
  assert.deepEqual([legacy.status, legacy.verified, legacy.availability, legacy.lock], ['settled', true, 'available', 'free'])
  assert.match(legacy.nextAction, /Call slim_auto_resume/)
  assert.deepEqual(buildTaskStatusView({ ...terminal, attemptId: 'a1', historical: false }), { ...legacy, attemptId: 'a1' })
  assert.deepEqual(buildTaskStatusView({ ...terminal, attemptId: ' a1' }), legacy)
  const unavailable = buildTaskStatusView({ owned: false })
  assert.deepEqual(buildTaskStatusView({ ...failed, failureClass: 'transient-provider', owned: false }), unavailable)
  assert.deepEqual(buildTaskStatusView({ ...failed, historical: true, attemptId: 'a0' }), unavailable)
  const pending = buildTaskStatusView({ ...terminal, ledger: 'pending', attemptId: 'a1' })
  assert.deepEqual([pending.attemptId, pending.status, pending.verified, pending.availability], ['a1', 'pending', false, 'blocked'])
})

test('only unverified current pending attempts without a held lock need host reconciliation', () => {
  const pending = { ...terminal, ledger: 'pending', attemptId: 'a1', historical: false }
  for (const lock of ['free', 'unknown']) {
    const v = buildTaskStatusView({ ...pending, lock, localOwnershipUnverified: true })
    assert.deepEqual([v.status, v.verified, v.availability, v.ledger, v.lock],
      ['unreconciled', false, 'blocked', 'pending', lock])
    assert.equal(Object.hasOwn(v, 'localOwnershipUnverified'), false)
    assert.match(v.nextAction, /restart.*another instance/i)
    assert.match(v.nextAction, /Do not retry, resume, or duplicate.*host evidence/)
  }
  for (const evidence of [{ ...pending, lock: 'held' }, { ...pending, historical: true }, terminal]) {
    assert.deepEqual(buildTaskStatusView({ ...evidence, localOwnershipUnverified: true }), buildTaskStatusView(evidence))
  }
})

test('branches only on classified exact latest settled failures with a known free lock', () => {
  for (const [failureClass, availability, guidance] of [
    ['transient-provider', 'available', /not permission to retry or re-dispatch automatically/],
    ['provider-transport', 'available', /model connection.*slim_auto_resume.*do not replay/i],
    ['delivery-unknown', 'blocked', /Do not retry, resume, or duplicate/],
    ['denied', 'blocked', /Do not retry or bypass host permissions/],
    ['unknown', 'available', /Do not assume a retry is safe/],
  ]) {
    const v = buildTaskStatusView({ ...failed, failureClass })
    assert.deepEqual([v.status, v.attemptId, v.failureClass, v.availability], ['settled', 'a2', failureClass, availability])
    assert.match(v.nextAction, guidance)
    assert.match(v.nextAction, /other side effects.*current execution lock is still free/)
  }
  for (const evidence of [{ historical: undefined }, { attemptId: undefined }, { lock: 'held' },
    { lock: 'unknown' }, { failureVerified: false }, { ledger: 'succeeded' }, { ledger: 'pending' }]) {
    for (const failureClass of ['transient-provider', 'provider-transport']) {
      const v = buildTaskStatusView({ ...failed, failureClass, ...evidence })
      assert.equal(Object.hasOwn(v, 'failureClass'), false)
    }
  }
  const cancelled = buildTaskStatusView({ ...failed, ledger: 'cancelled', verifiedCancellation: true, failureClass: 'transient-provider' })
  assert.deepEqual([cancelled.status, cancelled.verified, cancelled.availability], ['settled', true, 'blocked'])
  assert.match(cancelled.nextAction, /Do not resume, retry, or revive cancelled work/)
  assert.equal(Object.hasOwn(cancelled, 'failureClass'), false)
})

test('does not project raw host errors, diagnostics or non-allowlisted classes', () => {
  for (const failureClass of ['PRIVATE-CLASS', '__proto__', 'constructor']) {
    const v = buildTaskStatusView({ ...failed, failureClass, message: 'PRIVATE-MESSAGE',
      requestId: 'PRIVATE-REQUEST', traceId: 'PRIVATE-TRACE', error: { code: 'PRIVATE-CODE' } })
    assert.equal(Object.hasOwn(v, 'failureClass'), false)
    assert.doesNotMatch(renderTaskStatus(v)[0].text, /PRIVATE-|requestId|traceId/)
  }
})

test('a verified plugin-reload cancellation is resumable instead of unreconciled', () => {
  const reload = { ...terminal, ledger: 'cancelled', verifiedCancellation: false,
    recoverableCancellation: true, resumable: true }
  const available = buildTaskStatusView(reload)
  assert.deepEqual([available.status, available.verified, available.availability, available.lock],
    ['settled', true, 'available', 'free'])
  assert.match(available.nextAction, /Call slim_auto_resume/)
  assert.doesNotMatch(available.nextAction, /Do not resume|Do not retry/)

  const waiting = buildTaskStatusView({ ...reload, resumable: false })
  assert.deepEqual([waiting.status, waiting.verified, waiting.availability], ['settled', false, 'blocked'])
  assert.match(waiting.nextAction, /plugin reload.*child session is preserved/i)
  assert.match(waiting.nextAction, /Stop and report.*Do not automatically spawn a replacement child/)
  assert.doesNotMatch(waiting.nextAction, /before scheduling any remaining work/)
  assert.doesNotMatch(waiting.nextAction, /Do not resume|unreconciled/)

  const unknown = buildTaskStatusView({ ...reload, verifiedCancellation: false, recoverableCancellation: false })
  assert.deepEqual([unknown.status, unknown.availability], ['unreconciled', 'blocked'])
})

test('a current owned recovery refusal blocks continuation without upgrading the underlying ledger evidence', () => {
  const recoveryFailure = { reason: 'scope-unverified', code: 'PRIVATE_CODE', message: 'PRIVATE_MESSAGE', nextAction: 'PRIVATE_ACTION' }
  const reload = { ...failed, ledger: 'cancelled', recoverableCancellation: true, resumable: false }
  for (const [base, status, verified] of [[reload, 'settled', false],
    [{ ...failed, failureClass: 'transient-provider' }, 'settled', true],
    [{ ...failed, ledger: 'unreconciled' }, 'unreconciled', false],
    [{ ...failed, ledger: 'pending', localOwnershipUnverified: true }, 'unreconciled', false]]) {
    const view = buildTaskStatusView({ ...base, recoveryFailure })
    assert.deepEqual([view.status, view.verified, view.availability, view.failureClass], [status, verified, 'blocked', base.failureClass])
    assert.deepEqual([view.code, view.reason], ['RECOVERY_SCOPE_UNVERIFIED', 'scope-unverified'])
    assert.match(view.nextAction, /Stop and report.*Do not automatically spawn a replacement child/)
    assert.doesNotMatch(renderTaskStatus(view)[0].text, /PRIVATE_|expectedAttemptId|attempt-changed/)
  }
  for (const base of [{ ...failed, owned: false }, { ...failed, historical: true }, { ...failed, lock: 'held' },
    { ...failed, previousWriter: true }, terminal, { ...failed, ledger: 'cancelled', verifiedCancellation: true }]) {
    assert.deepEqual(buildTaskStatusView({ ...base, recoveryFailure }), buildTaskStatusView(base))
  }
  for (const reason of ['PRIVATE_REASON', '__proto__']) {
    assert.deepEqual(buildTaskStatusView({ ...reload, recoveryFailure: { reason } }), buildTaskStatusView(reload))
  }
})
