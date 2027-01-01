import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createContinuationObservation } from '../lib/continuation-observation.js'

test('continuation waits for the matching receipt and ordered ends even if events precede send completion', async () => {
  const bus = new EventEmitter()
  const ctx = { on(name, f) { bus.on(name, f); return () => bus.off(name, f) } }
  const events = []
  const session = { id: 'c', header: { parentSession: 'p', origin: 'subagent' }, readEvents: (a, b) => events.slice(a, b) }
  const run = { session, child: { session }, runId: 'r' }
  const settlements = []
  const starts = []
  const observe = createContinuationObservation(ctx, 'c', 'p', (...args) => settlements.push(args), info => starts.push(info), run)
  const start = { id: 'c', runId: 'r', parentSessionId: 'p', local: true, provider: 'spawn' }
  bus.emit('subagent/start', { ...start, parentSessionId: 'wrong' })
  bus.emit('subagent/start', start)
  assert.deepEqual(starts, [start])
  for (const [type, data] of [
    ['turn/start', {}],
    ['user/message', { id: 'm', role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'p' } }],
    ['assistant/message', { message: { content: [{ type: 'text', text: 'target' }] } }],
    ['turn/end', { reason: { kind: 'completed' } }],
  ]) {
    const event = { type, seq: events.length, data: { turn: 2, ...data } }
    events.push(event)
    bus.emit('session/event', session, event)
  }
  const end = { ...start, stopReason: 'completed' }
  bus.emit('subagent/end', { ...end, runId: 'other' })
  bus.emit('subagent/end', end)
  assert.equal(observe.settled, false)
  assert.deepEqual(settlements, [])
  observe.bindReceipt('m')
  observe.bindReceipt('m')
  bus.emit('subagent/end', end)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(observe.settled, true)
  assert.equal(settlements.length, 1)
  const [status, failure, record] = settlements[0]
  assert.equal(status, 'completed')
  assert.equal(failure, undefined)
  assert.equal(record.messageId, 'm')
  assert.equal(record.turnEnd.verified, true)
  assert.equal(record.turnEnd.answer.verified, true)
  assert.equal(record.activationEnd.localEnd, end)
  assert.deepEqual(bus.eventNames(), [])
})
