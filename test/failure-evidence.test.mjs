import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyFailure } from '../lib/failure-evidence.js'

test('classifies stable codes and trusted numeric statuses, preserving ambiguity and denials', () => {
  for (const code of ['AMBIGUOUS_DELIVERY', 'STREAM_CLOSED', 'TIMEOUT']) {
    assert.equal(classifyFailure({ code }), 'delivery-unknown', code)
  }
  assert.equal(classifyFailure({ code: 'AMBIGUOUS_DELIVERY', status: 503 }), 'delivery-unknown')
  assert.equal(classifyFailure({ code: 'AMBIGUOUS_DELIVERY', status: 403 }), 'delivery-unknown')
  assert.equal(classifyFailure({ code: 'TRANSPORT' }), 'provider-transport')
  assert.equal(classifyFailure({ code: 'TRANSPORT', status: 503 }), 'provider-transport')
  for (const status of [502, 503, 504]) {
    assert.equal(classifyFailure({ status }), 'transient-provider', String(status))
  }
  assert.equal(classifyFailure({ code: 'SERVER' }), 'transient-provider')
  for (const status of [401, 403]) {
    assert.equal(classifyFailure({ code: 'SERVER', status }), 'denied', String(status))
    assert.equal(classifyFailure({ code: 'TRANSPORT', status }), 'denied', String(status))
  }
  for (const code of ['AUTH', 'HTTP_401', 'HTTP_403', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) {
    assert.equal(classifyFailure({ code, status: 503 }), 'denied', code)
  }
})

test('never reads diagnostics or derives a category from text or unrecognized facts', () => {
  const text = 'TRANSPORT, SERVER 503, AMBIGUOUS_DELIVERY, MISSING_CREDENTIAL; private error text'
  for (const facts of [undefined, null, text, { message: text, status: '503' },
    { code: 'server', status: 500 }, { code: 'ABORTED' }, { code: 'RATE_LIMIT', status: 429 }]) {
    assert.equal(classifyFailure(facts), 'unknown')
  }
  assert.equal(classifyFailure({
    code: 'SERVER',
    get message() { assert.fail('read message') },
    get requestId() { assert.fail('read requestId') },
    get traceId() { assert.fail('read traceId') },
  }), 'transient-provider')
})
