import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyFailure } from '../lib/failure-evidence.js'

test('classifies stable codes and trusted numeric statuses, preserving ambiguity and denials', () => {
  for (const code of ['AMBIGUOUS_DELIVERY', 'STREAM_CLOSED', 'TIMEOUT']) {
    assert.equal(classifyFailure({ code }), 'delivery-unknown', code)
  }
  assert.equal(classifyFailure({ code: 'AMBIGUOUS_DELIVERY', status: 403 }), 'delivery-unknown')
  assert.equal(classifyFailure({ code: 'TRANSPORT' }), 'provider-transport')
  assert.equal(classifyFailure({ code: 'TRANSPORT', status: 503 }), 'provider-transport')
  assert.equal(classifyFailure({ code: 'SERVER' }), 'transient-provider')
  for (const status of [401, 403]) {
    for (const code of ['SERVER', 'TRANSPORT', 'STREAM_CLOSED', 'TIMEOUT', 'CONTEXT_WINDOW_EXCEEDED']) {
      assert.equal(classifyFailure({ code, status }), 'denied', `${code} ${status}`)
    }
  }
  for (const code of ['AUTH', 'HTTP_401', 'HTTP_403', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) {
    assert.equal(classifyFailure({ code, status: 503 }), 'denied', code)
  }
})

test('only integer HTTP statuses 408, 429, 499–504 and 512–599 are transient, even for SERVER', () => {
  for (const status of [408, 429, 499, 500, 501, 502, 503, 504, 512, 550, 599]) {
    assert.equal(classifyFailure({ status }), 'transient-provider', String(status))
    assert.equal(classifyFailure({ code: 'SERVER', status }), 'transient-provider', String(status))
  }
  for (const status of [407, 409, 428, 430, 498, 500.5, 505, 506, 507, 508, 509, 510, 511, 599.5, 600, '503', null]) {
    assert.equal(classifyFailure({ status }), 'unknown', String(status))
    assert.equal(classifyFailure({ code: 'SERVER', status }), 'unknown', String(status))
  }
  assert.equal(classifyFailure({ code: 'HTTP_408', status: 408 }), 'transient-provider')
  assert.equal(classifyFailure({ code: 'RATE_LIMIT', status: 429 }), 'transient-provider')
  assert.equal(classifyFailure({ code: 'HTTP_499', status: 499 }), 'transient-provider')
  assert.equal(classifyFailure({ code: 'server', status: 500 }), 'transient-provider')
})

test('uncertain delivery, cancellation and context overflow override transient statuses', () => {
  for (const status of [408, 429, 499, 502, 503, 504, 512, 599]) {
    for (const code of ['AMBIGUOUS_DELIVERY', 'STREAM_CLOSED', 'TIMEOUT']) {
      assert.equal(classifyFailure({ code, status }), 'delivery-unknown', `${code} ${status}`)
    }
    for (const code of ['ABORTED', 'CANCELLED', 'CONTEXT_WINDOW_EXCEEDED']) {
      assert.equal(classifyFailure({ code, status }), 'unknown', `${code} ${status}`)
    }
  }
})

test('never reads diagnostics or derives a category from text or unrecognized facts', () => {
  const text = 'TRANSPORT, SERVER 503, AMBIGUOUS_DELIVERY, MISSING_CREDENTIAL; private error text'
  for (const facts of [undefined, null, text, { message: text, status: '503' },
    { code: 'server' }, { code: 'ABORTED' }, { code: 'RATE_LIMIT' }]) {
    assert.equal(classifyFailure(facts), 'unknown')
  }
  assert.equal(classifyFailure({
    code: 'SERVER',
    get message() { assert.fail('read message') },
    get requestId() { assert.fail('read requestId') },
    get traceId() { assert.fail('read traceId') },
  }), 'transient-provider')
})
