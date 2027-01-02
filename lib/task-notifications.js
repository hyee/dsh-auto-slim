import { randomUUID } from 'node:crypto'
import { deliverMessage } from './message-delivery.js'
import { createMessageReceipts, matchesMessageEvent, messageDigest, pendingMessage } from './message-receipts.js'
import { serviceOf } from './ptc-surface.js'

const RECONCILE_TAIL = 1024

// Bind the opaque id to the original envelope. A fresh nonce makes the ledger's
// single-id-per-kind write a reservation even if the same notice is built twice.
function fingerprint({ parentId, childId, taskId, attemptId, kind }, message) {
  const source = Object.keys(message.source).sort().map(key => [key, message.source[key]])
  return messageDigest(JSON.stringify([parentId, childId, taskId, attemptId, kind, source, message.content[0].text]))
}

function matchesNotice(fact, message) {
  return message.role === 'user' && message.source?.senderSessionId === fact.childId
    && Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === 'text'
    && typeof message.content[0].text === 'string' && message.id.endsWith(`.${fingerprint(fact, message)}`)
}

export function createTaskNotifications(ctx, ledger) {
  const agents = serviceOf(ctx, 'agents')
  const restored = new WeakMap()
  const untracked = new Set()
  const disposers = []
  let closed = false
  function current(parent, session, id) {
    return session && parent.session === session && session.id === id && (parent.id === undefined || parent.id === id)
      && session.header?.parentSession === undefined && session.header?.origin !== 'subagent'
      && (!agents?.get || agents.get(id) === parent)
  }

  function publish(record, state) {
    if (!pendingMessage(record)) receipts.records.delete(record.messageId)
    if (state !== 'unconfirmed') record.write = ledger.recordNotification({ ...record.fact, state }).catch(() => {})
  }
  const receipts = createMessageReceipts(publish)

  // A message can be claimed during reload and be absent from both inbox lists.
  // Keep just its ledger fact until a matching input arrives, never a body copy.
  function restore(session, message) {
    const owner = restored.get(session)
    const fact = owner?.pending.get(message?.id)
    if (!fact || !current(owner.parent, session, fact.parentId) || !matchesNotice(fact, message)) return
    owner.pending.delete(message.id)
    const record = receipts.track(owner.parent, message, { fact })
    if (!record) return
    record.identity.queuedSeq = owner.from
    record.submitting = false
    record.deliveryState = fact.state
    return record
  }

  function wakePending(parent, session, expected) {
    let found = false
    for (const queue of [parent.inbox?.nextTurn, parent.inbox?.nextStep]) {
      for (const message of queue ?? []) {
        if (expected ? message.id === expected.messageId && matchesNotice(expected, message) : restore(session, message)) found = true
      }
    }
    if (found && parent.status === 'idle') parent.wake?.()
  }

  async function reconcile(parent) {
    const session = parent.session
    const parentId = session.id
    if (!current(parent, session, parentId)) return
    const facts = await ledger.listNotifications(parentId)
    if (!facts || closed || !current(parent, session, parentId)) return
    const pending = new Map()
    for (const fact of facts) {
      if ((fact.state === 'queued' || fact.state === 'unconfirmed') && !receipts.records.has(fact.messageId)) {
        pending.set(fact.messageId, { ...fact, parentId })
      }
    }
    if (!pending.size) return
    const end = session.seq ?? 0
    const from = Math.max(session.inheritedEventCount ?? 0, end - RECONCILE_TAIL)
    restored.set(session, { parent, from, pending })
    // A resumed Session's firstLifecycleSeq excludes its seed. Read the owned
    // committed tail directly, not the live-event proof for this new lifecycle.
    if (end > from) {
      const events = await session.readEvents(from, end).catch(() => [])
      if (closed || !current(parent, session, parentId)) return
      for (const [index, event] of events.entries()) {
        if (event.type !== 'user/message' || event.surfaceOp !== 'append' || event.seq !== from + index) continue
        const record = restore(session, event.data)
        if (record && matchesMessageEvent(record.identity, session, event)) {
          record.deliveryState = 'delivered'
          publish(record, 'delivered')
        }
      }
    }
    wakePending(parent, session)
  }

  if (ledger?.recordNotification) {
    const attach = ({ agent }) => { void reconcile(agent).catch(() => {}) }
    disposers.push(ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message') {
        const record = receipts.records.get(event.data?.id) ?? restore(session, event.data)
        if (!record || !current(record.identity.recipient, session, record.fact.parentId)) return
      } else if (event.type !== 'turn/end' || !receipts.records.size) return
      void receipts.observe(session, event).catch(() => {})
    }))
    disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => receipts.claim(agent, message, turn)))
    disposers.push(ctx.on('agent/inbox/discarded', ({ agent, message }) => receipts.discard(agent, message)))
    disposers.push(ctx.on('agent/created', attach), ctx.on('agent/disposed', ({ agent }) => {
      restored.delete(agent.session)
      for (const [id, record] of receipts.records) if (record.identity.recipient === agent) receipts.records.delete(id)
    }))
    for (const agent of agents?.list?.() ?? []) attach({ agent })
  }

  async function send(parent, { parentId, childId, taskId, attemptId }, kind, message) {
    const session = parent?.session
    const fact = { parentId, childId, taskId, attemptId, kind }
    message.id = `${randomUUID()}.${fingerprint(fact, message)}`
    fact.messageId = message.id
    const reservation = { ...fact, state: 'unconfirmed' }
    let durable = !closed && ledger?.recordNotification && attemptId
    if (durable && !await ledger.recordNotification(reservation)) {
      // A transient write failure also returns false. Recheck the same id once, never retry the host send.
      if (ledger.failed) durable = false
      else if (!await ledger.recordNotification(reservation)) return
    }
    if (!current(parent, session, parentId)) {
      if (durable) await ledger.recordNotification({ ...fact, state: 'not_delivered' })
      return
    }
    const target = parent.status === 'idle' ? 'next-turn' : 'next-step'
    if (!durable) {
      // A handoff can expire after the old ledger closes with no new generation.
      const key = JSON.stringify([parentId, childId, taskId, attemptId, kind])
      if (untracked.has(key)) return
      untracked.add(key)
      return deliverMessage({ recipient: parent, target, message })
    }
    const record = receipts.track(parent, message, { fact })
    const result = await deliverMessage({ recipient: parent, target, message })
    await receipts.settleSend(record, result.state)
    if (record.deliveryState === 'unconfirmed' && current(parent, session, parentId)) wakePending(parent, session, fact)
    await record.write
  }

  function dispose() {
    closed = true
    for (const off of disposers) off?.()
    receipts.records.clear()
  }

  return { send: (...args) => send(...args).catch(() => {}), dispose }
}
