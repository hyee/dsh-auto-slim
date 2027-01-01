import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createChildObservation } from '../lib/child-observation.js'

test('a first-turn failure arms the watch synchronously but only the verified parent receipt proves its facts', async () => {
  for (const sender of ['p', 'wrong']) {
    const bus = new EventEmitter()
    const ctx = { on(name, f) { bus.on(name, f); return () => bus.off(name, f) } }
    const events = []
    const session = { id: 'c', header: { parentSession: 'p', origin: 'subagent' }, readEvents: (a, b) => events.slice(a, b) }
    const parentSession = { id: 'p' }
    const failures = []
    const run = { parentId: 'p', parentSession, parent: { session: parentSession }, child: { session }, session,
      runId: 'r', onTurnFailure: event => failures.push(event) }
    const observe = createChildObservation(ctx, 'c', undefined, undefined, run)
    bus.emit('subagent/start', { id: 'c', parentSessionId: 'p', runId: 'r' })
    function commit(type, data) {
      const event = { seq: events.length, type, data: { turn: 1, ...data } }
      events.push(event)
      bus.emit('session/event', session, event)
      return event
    }
    commit('turn/start')
    commit('user/message', { id: 'message', role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: sender } })
    const end = commit('turn/end', { reason: { kind: 'error', error: { status: 503 } } })
    assert.deepEqual(failures, [end])
    bus.emit('session/event', session, end)
    observe.bindReceipt('message')
    assert.equal((await observe.failureFacts())?.status, sender === 'p' ? 503 : undefined)
    assert.deepEqual(failures, [end])
    observe.dispose()
    assert.deepEqual(bus.eventNames(), [])
  }
})
