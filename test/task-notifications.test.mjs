import assert from 'node:assert/strict'
import test from 'node:test'
import { createTaskLedger } from '../lib/task-ledger.js'
import { createTaskNotifications } from '../lib/task-notifications.js'

const owner = { parentId: 'parent', childId: 'child', taskId: 'task', attemptId: 'a1' }

async function setup(t, failedPuts) {
  const calls = []
  const table = new Map()
  table.put = (key, task) => {
    const notice = task.attempts[0].notifications?.[0]
    if (notice) {
      calls.push([notice.state, notice.messageId])
      if (calls.length <= failedPuts) throw new Error('temporary write failure')
    }
    table.set(key, task)
  }
  const ctx = { on() {}, storageDomain: { open: () => ({ table: () => table, close() {} }) } }
  const ledger = createTaskLedger(ctx)
  t.after(ledger.close)
  await ledger.beginAttempt({ taskId: owner.taskId, parentId: owner.parentId })
  assert.ok(await ledger.observe({ ...owner, state: 'dispatched' }))
  const notifications = createTaskNotifications(ctx, ledger)
  t.after(notifications.dispose)
  const parent = { session: { id: owner.parentId }, status: 'idle', followup({ id }) { calls.push(['send', id]) } }
  const send = (who = owner) => notifications.send(parent, who, 'background', {
    role: 'user', source: { senderSessionId: who.childId }, content: [{ type: 'text', text: 'done' }],
  })
  return { ledger, parent, send, calls }
}

test('a transient write failure retries the same reservation before sending once', async t => {
  const { send, calls } = await setup(t, 1)
  await send()
  const id = calls[0][1]
  assert.deepEqual(calls, [['unconfirmed', id], ['unconfirmed', id], ['send', id], ['queued', id]])
})

test('a second transient write failure stops without sending an unreserved notice', async t => {
  const { send, calls, ledger } = await setup(t, 2)
  await send()
  assert.equal(ledger.failed, false)
  const id = calls[0][1]
  assert.deepEqual(calls, [['unconfirmed', id], ['unconfirmed', id]])
})

test('a foreign child or competing id cannot send, even after an ambiguous host call', async t => {
  const { parent, send, calls } = await setup(t, 1)
  await send({ ...owner, childId: 'foreign' })
  assert.deepEqual(calls, [])
  parent.steer = parent.followup
  parent.followup = ({ id }) => { calls.push(['send', id]); throw new Error('lost after enqueue') }
  await send()
  await send()
  const id = calls[0][1]
  assert.deepEqual(calls, [['unconfirmed', id], ['unconfirmed', id], ['send', id]])
})
