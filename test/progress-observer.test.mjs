import assert from 'node:assert/strict'
import test from 'node:test'
import { containProgressObserver } from '../lib/progress-observer.js'

test('optional observers get one synchronous notification across host and dispatcher boundaries', () => {
  assert.equal(containProgressObserver(undefined), undefined)
  const events = []
  const notify = containProgressObserver(event => events.push(event))
  assert.equal(containProgressObserver(notify), notify)
  const event = { stage: 'waiting' }
  assert.equal(notify(event), undefined)
  assert.equal(events.length, 1)
  assert.equal(events[0], event)
})

test('an observer can throw, reject or remain pending without delaying subsequent signals', async () => {
  const events = []
  const notify = containProgressObserver(event => {
    events.push(event)
    if (event === 'throw') throw new Error('down')
    if (event === 'reject') return Promise.reject(new Error('down'))
    if (event === 'thenable') return { then: (_, reject) => reject(new Error('down')) }
    if (event === 'pending') return new Promise(() => {})
  })
  const expected = ['throw', 'reject', 'thenable', 'pending', 'ok']
  for (const event of expected) assert.equal(notify(event), undefined)
  assert.deepEqual(events, expected)
  await new Promise(resolve => setImmediate(resolve)) // surface any unhandled rejection to node:test
})
