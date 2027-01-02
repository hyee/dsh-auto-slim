import assert from 'node:assert/strict'
import test from 'node:test'
import { deliverMessage } from '../lib/message-delivery.js'

const message = { id: 'one', role: 'user', content: [{ type: 'text', text: 'notice' }] }

test('waking delivery keeps the preferred host method and falls back only before invocation', async () => {
  const calls = []
  const recipient = {
    status: 'idle',
    steer(...args) { calls.push([this, 'steer', ...args]) },
    followup(...args) { calls.push([this, 'followup', ...args]) },
  }
  const send = target => deliverMessage({ recipient, message, target })
  assert.deepEqual(await send(), { state: 'queued', delivery: 'steer' })
  assert.deepEqual(await send('next-turn'), { state: 'queued', delivery: 'followup' })
  Object.defineProperty(recipient, 'steer', { get() { throw new Error('unavailable') } })
  assert.deepEqual(await send(), { state: 'queued', delivery: 'followup' })
  assert.deepEqual(calls, [
    [recipient, 'steer', message], [recipient, 'followup', message], [recipient, 'followup', message],
  ])
})

test('quiet delivery uses only send with wakeup false and honors a fixed next-step target', async () => {
  const calls = []
  const recipient = {
    status: 'running',
    send(...args) { calls.push(args) },
    steer() { calls.push('steer') }, followup() { calls.push('followup') },
  }
  const quiet = target => deliverMessage({ recipient, message, target, wakeup: false })
  assert.deepEqual(await quiet(), { state: 'queued', delivery: 'quiet', target: 'next-step', wakeup: false })
  recipient.status = 'idle'
  await quiet()
  await quiet('next-step')
  delete recipient.send
  assert.deepEqual(await quiet(), { state: 'not_delivered' })
  assert.deepEqual(calls, [[message, 'next-step', false], [message, 'next-turn', false], [message, 'next-step', false]])
})

test('a missing channel does not reserve; synchronous reservations protect against reentrant sends', async () => {
  let reserved = false
  const recipient = {}
  const send = () => deliverMessage({ recipient, message() {
    if (reserved) return
    reserved = true
    return message
  } })
  assert.deepEqual(await send(), { state: 'not_delivered' })
  assert.equal(reserved, false)
  let duplicate
  recipient.steer = () => { duplicate = send() }
  const first = send()
  assert.equal(reserved, true)
  assert.equal((await duplicate).state, 'not_delivered')
  assert.equal((await first).state, 'queued')
})

test('invocation errors stay unconfirmed and never switch channels or leak the error', async () => {
  for (const fail of [
    () => { throw new Error('lost reply') },
    () => Promise.reject(new Error('lost reply')),
    () => ({ then(_resolve, reject) { reject(new Error('lost reply')) } }),
  ]) {
    const calls = []
    const recipient = {
      steer() { calls.push('steer'); return fail() },
      followup() { calls.push('followup') },
      send() { calls.push('send') },
    }
    assert.deepEqual(await deliverMessage({ recipient, message }), { state: 'unconfirmed', delivery: 'steer' })
    assert.deepEqual(calls, ['steer'])
  }
})
