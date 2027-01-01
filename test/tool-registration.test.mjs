import assert from 'node:assert/strict'
import test from 'node:test'
import { createToolRegistration } from '../lib/tool-registration.js'

test('registration is idempotent and keeps a replacement installed from a throwing lift', () => {
  const slot = createToolRegistration()
  const calls = []
  const tools = {
    register(definition) {
      calls.push(`register:${definition.name}`)
      return () => {
        calls.push(`lift:${definition.name}:${slot.registered}`)
        if (definition.name === 'first') {
          slot.remove()
          slot.register(tools, { name: 'replacement' })
          throw new Error('old lift failed')
        }
      }
    },
  }
  slot.register(tools, { name: 'first' })
  slot.register(tools, { name: 'duplicate' })
  slot.remove()
  assert.equal(slot.registered, true)
  slot.remove()
  slot.remove()
  assert.equal(slot.registered, false)
  assert.deepEqual(calls, ['register:first', 'lift:first:false', 'register:replacement', 'lift:replacement:false'])
})

test('registration failure is visible and retryable; a missing lift does not mean failure', () => {
  const slot = createToolRegistration()
  assert.throws(() => slot.register({ register() { throw new Error('host denied') } }, {}), /host denied/)
  assert.equal(slot.registered, false)
  slot.register({ register() {} }, {})
  assert.equal(slot.registered, true)
  slot.remove()
  assert.equal(slot.registered, false)
})
