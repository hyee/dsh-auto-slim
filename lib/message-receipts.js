import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isCommittedSessionEvent } from './observation-evidence.js'

export const messageDigest = text => createHash('sha256').update(text, 'utf16le').digest('hex')
export const pendingMessage = record => record.deliveryState === 'queued' || record.deliveryState === 'unconfirmed'

// Capture the exact single-text envelope before handing it to the host. Do not
// retain a copy of the message body, or share its mutable source with the sender.
export function messageIdentity(recipient, message) {
  const session = recipient.session
  return {
    recipient, session, recipientId: session.id, queuedSeq: session.seq ?? 0,
    messageId: message.id, source: { ...message.source }, digest: messageDigest(message.content[0].text),
  }
}

function sameRecipient(identity, session) {
  return identity.session === session && identity.recipient.session === session && session.id === identity.recipientId
}

function matchesMessage(identity, message) {
  if (message?.id !== identity.messageId || message.role !== 'user' || !isDeepStrictEqual(message.source, identity.source)
    || !Array.isArray(message.content) || message.content.length !== 1) return false
  const block = message.content[0]
  return block?.type === 'text' && typeof block.text === 'string' && messageDigest(block.text) === identity.digest
}

export function matchesMessageEvent(identity, session, event) {
  return event?.type === 'user/message' && event.surfaceOp === 'append'
    && Number.isSafeInteger(event.seq) && event.seq >= identity.queuedSeq
    && sameRecipient(identity, session) && matchesMessage(identity, event.data)
}

export async function isCommittedMessage(identity, session, event) {
  try {
    return matchesMessageEvent(identity, session, event) && await isCommittedSessionEvent(session, event)
      && sameRecipient(identity, session)
  } catch {
    return false
  }
}

// The owner supplies its deduplication key, retention policy and ACK authority.
export function createMessageReceipts(publish) {
  const records = new Map()

  function track(recipient, message, binding) {
    if (records.has(message.id)) return
    const record = {
      ...binding, messageId: message.id, identity: messageIdentity(recipient, message),
      submitting: true, deliveryState: 'unconfirmed', checks: new Set(),
    }
    records.set(record.messageId, record)
    return record
  }

  async function settleSend(record, state) {
    // A host method can publish the admission and then throw. Finish proofs
    // already in flight, without waiting for any future event.
    if (record.checks.size) await Promise.all(record.checks)
    record.submitting = false
    if (record.deliveryState !== 'unconfirmed' || records.get(record.messageId) !== record) return
    if (state === 'not_delivered') records.delete(record.messageId)
    record.deliveryState = state
    publish(record, state)
  }

  async function observe(session, event) {
    if (event?.type === 'turn/end') {
      const { turn, reason } = event.data ?? {}
      if (!Number.isSafeInteger(turn) || typeof reason?.kind !== 'string' || reason.kind === 'interrupted') return
      for (const record of records.values()) {
        if (record.claimedTurn === turn && pendingMessage(record) && sameRecipient(record.identity, session)) checkUndelivered(record, turn)
      }
      return
    }
    if (event?.type !== 'user/message') return
    const record = records.get(event.data?.id)
    if (!record || !pendingMessage(record)) return
    const check = isCommittedMessage(record.identity, session, event)
    record.checks.add(check)
    try {
      if (!await check || records.get(record.messageId) !== record || !pendingMessage(record)) return
      record.deliveryState = 'delivered'
      // Keep history ordered when the commit wins the send race.
      if (record.submitting) publish(record, 'queued')
      publish(record, 'delivered')
    } finally {
      record.checks.delete(check)
    }
  }

  function pendingRecord(agent, message) {
    const record = records.get(message?.id)
    if (!record || !pendingMessage(record) || record.identity.recipient !== agent
      || !sameRecipient(record.identity, agent.session) || !matchesMessage(record.identity, message)) return
    return record
  }

  function checkUndelivered(record, turn) {
    // A move can discard then reinsert or claim, and an admission may still be
    // reading its commit proof when the turn closes. Neither releases the key.
    queueMicrotask(async () => {
      try {
        while (record.checks.size) await Promise.all(record.checks)
        const { recipient, session } = record.identity
        if (records.get(record.messageId) !== record || !pendingMessage(record) || record.claimedTurn !== turn
          || !sameRecipient(record.identity, session)) return
        const inbox = recipient.inbox
        const queues = [inbox?.nextTurn, inbox?.nextStep]
        if (!queues.every(Array.isArray)) return
        if (queues.some(queue => queue.some(entry => matchesMessage(record.identity, entry)))) {
          delete record.claimedTurn
          return
        }
        records.delete(record.messageId)
        record.deliveryState = 'not_delivered'
        publish(record, 'not_delivered')
      } catch {
      }
    })
  }

  function claim(agent, message, turn) {
    if (!Number.isSafeInteger(turn) || turn < 1) return
    const record = pendingRecord(agent, message)
    if (record) record.claimedTurn = turn
  }

  function discard(agent, message) {
    const record = pendingRecord(agent, message)
    if (record && record.claimedTurn === undefined) checkUndelivered(record)
  }

  return { records, track, settleSend, observe, claim, discard }
}
