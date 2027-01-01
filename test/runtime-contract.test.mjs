import assert from 'node:assert/strict'
import test from 'node:test'
import { isMessageAttemptId } from '../lib/progress.js'
import { isAttemptId as isLedgerAttemptId } from '../lib/task-ledger.js'
import {
  RUNTIME_REASONS,
  SAFE_REASON_CODES,
  abortInfo,
  codedError,
  errorCode,
  errorMessage,
  failedResult,
  isAborted,
  isAttemptId,
  isNonArrayObject,
  isNonBlankString,
  isNonEmptyString,
  isObjectLike,
  isPlainObject,
  isSafeAttemptId,
  isShortReason,
  isTaskId,
  linkSignal,
  safeReasonCode,
  shortReason,
} from '../lib/runtime-contract.js'

test('runtime string guards distinguish non-empty, non-blank and primitive string', () => {
  for (const value of [undefined, null, 0, false, new String('text'), '']) {
    assert.equal(isNonEmptyString(value), false)
    assert.equal(isNonBlankString(value), false)
  }
  for (const value of [' ', '\t\u00a0\n']) {
    assert.equal(isNonEmptyString(value), true)
    assert.equal(isNonBlankString(value), false)
  }
  assert.equal(isNonEmptyString('  text  '), true)
  assert.equal(isNonBlankString('  text  '), true)
})

test('task ids are non-empty primitive strings of at most 512 UTF-16 code units', () => {
  for (const value of [undefined, null, 1, new String('t'), '', 'x'.repeat(513)]) {
    assert.equal(isTaskId(value), false)
  }
  assert.equal(isTaskId(' '), true)
  assert.equal(isTaskId('😀'.repeat(256)), true)
  assert.equal(isTaskId('😀'.repeat(256) + 'x'), false)
})

test('ledger attempt labels can exceed the safe integer range of message attempts', () => {
  assert.equal(isLedgerAttemptId, isAttemptId)
  assert.equal(isMessageAttemptId, isSafeAttemptId)
  for (const value of ['a1', 'a9007199254740991']) {
    assert.equal(isLedgerAttemptId(value), true)
    assert.equal(isMessageAttemptId(value), true)
  }
  for (const value of ['a9007199254740992', 'a' + '9'.repeat(511)]) {
    assert.equal(isLedgerAttemptId(value), true)
    assert.equal(isMessageAttemptId(value), false)
  }
  for (const value of [undefined, null, 1, new String('a1'), '', 'a', 'a0', 'a01', 'a-1', 'a1.5',
    'a1e2', 'A1', 'a１', ' a1', 'a1 ', 'a1\n', 'a' + '9'.repeat(512)]) {
    assert.equal(isLedgerAttemptId(value), false)
    assert.equal(isMessageAttemptId(value), false)
  }
})

test('object guards distinguish dictionaries, non-array instances, and WeakMap keys', () => {
  class HostObject {}
  const values = [
    [{}, true, true, true],
    [Object.create(null), true, true, true],
    [new HostObject(), true, false, true],
    [new Date(0), true, false, true],
    [[], false, false, true],
    [() => {}, false, false, true],
    [null, false, false, false],
    [undefined, false, false, false],
    [1, false, false, false],
  ]
  for (const [value, nonArray, plain, objectLike] of values) {
    assert.equal(isNonArrayObject(value), nonArray)
    assert.equal(isPlainObject(value), plain)
    assert.equal(isObjectLike(value), objectLike)
  }
})

test('operational errors keep original code/message and result-field precedence', () => {
  const error = codedError('TEST_FAILURE', 'details')
  assert.ok(error instanceof Error)
  assert.equal(errorCode(error), 'TEST_FAILURE')
  assert.equal(errorMessage(error), 'details', 'do not prepend a code')
  assert.equal(errorCode({ code: ' ' }), ' ')
  assert.equal(errorCode({ code: '' }), undefined)
  assert.equal(errorCode({ code: 123 }), undefined)
  assert.equal(errorCode(Object.assign(() => {}, { code: 'IGNORED' })), undefined)
  assert.equal(errorMessage({ message: '' }), '', 'an explicit empty message is not stringified')
  assert.equal(errorMessage({ message: 123, toString: () => 'fallback' }), 'fallback')
  assert.equal(errorMessage(null), 'null')
  assert.equal(errorMessage('plain text'), 'plain text')
  assert.equal(errorMessage(Symbol('abort')), 'Symbol(abort)')
  assert.deepEqual(failedResult('TEST_FAILURE', 'details'), {
    status: 'failed', code: 'TEST_FAILURE', message: 'details',
  })
  assert.deepEqual(failedResult('TEST_FAILURE', 'details', {
    status: 'custom', taskId: 'task', code: 'ignored', message: 'ignored',
  }), {
    status: 'custom', taskId: 'task', code: 'TEST_FAILURE', message: 'details',
  })
})

test('abort detail projection distinguishes absent, strict flag and explicit reasons', () => {
  assert.equal(isAborted(undefined), false)
  assert.equal(isAborted({ aborted: 1 }), false)
  assert.equal(isAborted({ aborted: true }), true)
  assert.deepEqual(abortInfo({ aborted: 1, reason: 'ignored' }), {})
  assert.deepEqual(abortInfo({ aborted: true }), {})
  assert.deepEqual(abortInfo({ aborted: true, reason: '' }), {})
  assert.deepEqual(abortInfo({ aborted: true, reason: null }), { message: 'null' })
  assert.deepEqual(abortInfo({ aborted: true, reason: false }), { message: 'false' })
  assert.deepEqual(abortInfo({ aborted: true, reason: { code: 'TEST_FAILURE', message: '' } }), {
    code: 'TEST_FAILURE',
  })
  assert.deepEqual(abortInfo({ aborted: true, reason: 'explanation' }), { message: 'explanation' })
})

test('linkSignal forwards actual reasons and keeps the operation-specific nullish defaults', () => {
  assert.equal(linkSignal(undefined, 'DISPATCH_ABORTED', 'dispatch was aborted').controller.signal.aborted, false)
  for (const invalid of [null, 1, {}, { aborted: false, addEventListener() {} }]) {
    assert.throws(() => linkSignal(invalid, 'DISPATCH_ABORTED', 'dispatch was aborted'), {
      name: 'TypeError', message: 'signal must be an AbortSignal when supplied',
    })
  }
  const listenerCalls = []
  const addEventListener = () => listenerCalls.push('add')
  const removeEventListener = () => listenerCalls.push('remove')
  for (const [code, message, reason] of [
    ['DISPATCH_ABORTED', 'dispatch was aborted', undefined],
    ['COUNCIL_ABORTED', 'council was aborted', null],
  ]) {
    const { controller, detach } = linkSignal({ aborted: true, reason, addEventListener, removeEventListener }, code, message)
    assert.equal(controller.signal.aborted, true)
    assert.deepEqual(abortInfo(controller.signal), { code, message })
    detach()
  }
  assert.deepEqual(listenerCalls, [], 'an already-aborted signal does not attach or detach')
  for (const reason of [false, 0, '', { code: 'CUSTOM_ABORT', message: 'custom' }]) {
    const external = new AbortController()
    const { controller, detach } = linkSignal(external.signal, 'COUNCIL_ABORTED', 'council was aborted')
    external.abort(reason)
    assert.equal(controller.signal.aborted, true)
    assert.strictEqual(controller.signal.reason, reason)
    detach()
  }
})

test('linkSignal registers one once-listener and a live detach removes it', () => {
  const calls = []
  const external = {
    aborted: false,
    addEventListener(...args) { calls.push(['add', ...args]) },
    removeEventListener(...args) { calls.push(['remove', ...args]) },
  }
  const { controller, detach } = linkSignal(external, 'DISPATCH_ABORTED', 'dispatch was aborted')
  const listener = calls[0][2]
  assert.equal(typeof listener, 'function')
  assert.equal(controller.signal.aborted, false)
  assert.deepEqual(calls, [['add', 'abort', listener, { once: true }]])
  detach()
  assert.deepEqual(calls[1], ['remove', 'abort', listener])
  assert.equal(calls.length, 2)
})

test('the ledger/diagnostic short-code format is not the progress allowlist', () => {
  const boundary = '0' + 'A'.repeat(63)
  assert.equal(isShortReason('Some.Code_1:with-dashes'), true)
  assert.equal(isShortReason(boundary), true)
  for (const invalid of [undefined, null, new String('aborted'), '', '_bad', 'bad code', 'bad/path', 'bad\n', `${boundary}A`]) {
    assert.equal(isShortReason(invalid), false)
    assert.equal(shortReason(invalid, 'redacted'), 'redacted')
    assert.equal(safeReasonCode(invalid), undefined)
  }
  assert.equal(shortReason(undefined), undefined)
  for (const reason of [
    'UNLISTED_ERROR_CODE', 'Aborted', RUNTIME_REASONS.JUDGE_PENDING, RUNTIME_REASONS.LEDGER_MIGRATION_REQUIRED,
  ]) {
    assert.equal(isShortReason(reason), true)
    assert.equal(shortReason(reason, 'redacted'), reason)
    assert.equal(safeReasonCode(reason), undefined)
  }
  assert.ok(Object.isFrozen(SAFE_REASON_CODES))
  assert.equal(new Set(SAFE_REASON_CODES).size, SAFE_REASON_CODES.length)
  for (const reason of SAFE_REASON_CODES) {
    assert.equal(isShortReason(reason), true, reason)
    assert.equal(safeReasonCode(reason), reason)
  }
  for (const reason of [
    'aborted', 'ROLE_ROUTE_INVALID', 'TASK_LEDGER_PERSISTENCE', 'COUNCIL_ABORTED',
    RUNTIME_REASONS.SEND_FAILED, RUNTIME_REASONS.START_UNCONFIRMED, RUNTIME_REASONS.STOP_UNCONFIRMED,
  ]) {
    assert.equal(safeReasonCode(reason), reason)
  }
})
