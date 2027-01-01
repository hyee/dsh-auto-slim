import assert from 'node:assert/strict'
import test from 'node:test'
import { renderStatus } from '../lib/status-render.js'

const block = text => [{ type: 'text', text }]
const notice = '\n\n[Incomplete status.]'

test('status renders pretty JSON exactly once and leaves an exact fit intact', () => {
  let calls = 0
  const value = { toJSON() { calls += 1; return { ready: true } } }
  const json = '{\n  "ready": true\n}'
  assert.deepEqual(renderStatus(value, json.length, 'fallback', notice), block(json))
  assert.equal(calls, 1)
})

test('status counts JSON code points before the full notice', () => {
  assert.deepEqual(renderStatus('abcd', 4, 'fallback', notice), block('"abc' + notice))
  assert.deepEqual(renderStatus('中😀', 4, 'fallback', notice), block('"中😀"'))
  assert.deepEqual(renderStatus('ab😀', 4, 'fallback', notice), block('"ab😀' + notice))
  assert.deepEqual(renderStatus('a😀b', 4, 'fallback', notice), block('"a😀b' + notice))
})

test('status uses the same bounded fallback for thrown and non-string serialization', () => {
  for (const value of [1n, undefined]) {
    assert.deepEqual(renderStatus(value, 20, 'unavailable', notice), block('unavailable'))
    assert.deepEqual(renderStatus(value, 3, 'no😀x', notice), block('no😀' + notice))
  }
})
