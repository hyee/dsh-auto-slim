import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyFailure, recoveryDelayMs } from '../lib/failure-evidence.js'

test('classifies stable codes and trusted numeric statuses, preserving ambiguity and denials', () => {
  for (const code of ['AMBIGUOUS_DELIVERY', 'STREAM_CLOSED', 'TIMEOUT']) {
    assert.equal(classifyFailure({ code }), 'delivery-unknown', code)
  }
  assert.equal(classifyFailure({ code: 'AMBIGUOUS_DELIVERY', status: 403 }), 'delivery-unknown')
  assert.equal(classifyFailure({ code: 'TRANSPORT' }), 'provider-transport')
  assert.equal(classifyFailure({ code: 'TRANSPORT', status: 503 }), 'provider-transport')
  assert.equal(classifyFailure({ code: 'SERVER' }), 'transient-provider')
  assert.equal(classifyFailure({ code: 'RATE_LIMIT' }), 'transient-provider')
  for (const status of [401, 403]) {
    for (const code of ['SERVER', 'RATE_LIMIT', 'TRANSPORT', 'STREAM_CLOSED', 'TIMEOUT', 'CONTEXT_WINDOW_EXCEEDED']) {
      assert.equal(classifyFailure({ code, status }), 'denied', `${code} ${status}`)
    }
  }
  for (const code of ['AUTH', 'HTTP_401', 'HTTP_403', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL',
    'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID']) {
    for (const status of [undefined, 429, 503]) {
      assert.equal(classifyFailure({ code, status }), 'denied', `${code} ${status}`)
      assert.equal(recoveryDelayMs({ code, status, providerRetryAfterMs: 1 }), undefined, code)
    }
  }
})

test('only integer HTTP statuses 408, 429, 499–504 and 512–599 are transient, even for SERVER', () => {
  for (const status of [408, 429, 499, 500, 501, 502, 503, 504, 512, 550, 599]) {
    assert.equal(classifyFailure({ status }), 'transient-provider', String(status))
    assert.equal(classifyFailure({ code: 'SERVER', status }), 'transient-provider', String(status))
  }
  for (const status of [407, 409, 428, 430, 498, 500.5, 505, 506, 507, 508, 509, 510, 511, 599.5, 600,
    '429', '503', null, NaN, Infinity]) {
    for (const code of [undefined, 'SERVER', 'RATE_LIMIT', 'TRANSPORT']) {
      assert.equal(classifyFailure({ code, status }), 'unknown', `${code} ${status}`)
    }
  }
  assert.equal(classifyFailure({ code: 'HTTP_408', status: 408 }), 'transient-provider')
  assert.equal(classifyFailure({ code: 'RATE_LIMIT', status: 429 }), 'transient-provider')
  assert.equal(classifyFailure({ code: 'HTTP_499', status: 499 }), 'transient-provider')
  assert.equal(classifyFailure({ code: 'server', status: 500 }), 'transient-provider')
})

test('uncertain delivery, interruption and permanent errors override transient statuses', () => {
  for (const status of [408, 429, 499, 502, 503, 504, 512, 599]) {
    for (const code of ['AMBIGUOUS_DELIVERY', 'STREAM_CLOSED', 'TIMEOUT']) {
      assert.equal(classifyFailure({ code, status }), 'delivery-unknown', `${code} ${status}`)
    }
    for (const code of ['ABORTED', 'CANCELLED', 'INTERRUPTED', 'CONTEXT_WINDOW_EXCEEDED', 'QUOTA', 'ACCOUNT_QUOTA',
      'INVALID_REQUEST', 'CONTENT_REFUSED', 'INVALID_REPLAY_STATE', 'IMAGE_OFFLOAD_REQUIRED', 'CLIENT_UPGRADE_REQUIRED']) {
      assert.equal(classifyFailure({ code, status }), 'unknown', `${code} ${status}`)
      assert.equal(recoveryDelayMs({ code, status, providerRetryAfterMs: 1 }), undefined, code)
    }
  }
})

test('never reads diagnostics or derives a category from text or unrecognized facts', () => {
  const text = 'TRANSPORT, SERVER 503, AMBIGUOUS_DELIVERY, MISSING_CREDENTIAL; private error text'
  for (const facts of [undefined, null, text, { message: text, status: '503' },
    { code: 'server' }, { code: 'ABORTED' }, { code: 'rate_limit' }]) {
    assert.equal(classifyFailure(facts), 'unknown')
  }
  assert.equal(classifyFailure({
    code: 'SERVER',
    get message() { assert.fail('read message') },
    get requestId() { assert.fail('read requestId') },
    get traceId() { assert.fail('read traceId') },
  }), 'transient-provider')
})

test('a provider delay cannot authorize recovery or shorten a wait over two minutes', () => {
  for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'INVALID_REQUEST', 'AUTH', 'AMBIGUOUS_DELIVERY',
    'STREAM_CLOSED', 'TIMEOUT', 'ABORTED', 'CANCELLED', 'CONTEXT_WINDOW_EXCEEDED']) {
    assert.equal(recoveryDelayMs({ code, status: 429, providerRetryAfterMs: 1 }), undefined, code)
  }
  assert.equal(recoveryDelayMs({ code: 'RATE_LIMIT', status: '429', providerRetryAfterMs: 1 }), undefined)
  assert.equal(recoveryDelayMs({ message: 'RATE_LIMIT 429', providerRetryAfterMs: 1 }), undefined)
  for (const [providerRetryAfterMs, expected] of [[Number.MIN_VALUE, 1], [1234.1, 1235], [120_000, 120_000],
    [120_000.01, undefined], [Number.MAX_VALUE, undefined]]) {
    assert.equal(recoveryDelayMs({ status: 429, providerRetryAfterMs }), expected)
    assert.equal(recoveryDelayMs({ code: 'TRANSPORT', providerRetryAfterMs }), expected)
  }
})

test('local jitter uses the failure type when no valid provider delay is available', t => {
  let random = 0
  t.mock.method(Math, 'random', () => random)
  for (const providerRetryAfterMs of [null, 0, -1, NaN, Infinity, -Infinity, '9000']) {
    assert.equal(recoveryDelayMs({ status: 429, providerRetryAfterMs }), 15_000)
  }
  for (const [facts, min, max] of [
    [{ status: 429 }, 15_000, 18_000], [{ code: 'RATE_LIMIT' }, 15_000, 18_000],
    [{ code: 'RATE_LIMIT', status: 503 }, 15_000, 18_000], [{ code: 'TRANSPORT', status: 429 }, 15_000, 18_000],
    [{ status: 408 }, 3_000, 5_000], [{ code: 'TRANSPORT' }, 3_000, 5_000],
    [{ status: 499 }, 5_000, 6_000], [{ status: 500 }, 5_000, 10_000],
    [{ status: 504 }, 5_000, 10_000], [{ code: 'SERVER' }, 5_000, 10_000],
    [{ status: 512 }, 10_000, 15_000], [{ status: 599 }, 10_000, 15_000],
  ]) {
    random = 0
    assert.equal(recoveryDelayMs(facts), min, JSON.stringify(facts))
    random = 1 - Number.EPSILON
    assert.equal(recoveryDelayMs(facts), max, JSON.stringify(facts))
  }
})
