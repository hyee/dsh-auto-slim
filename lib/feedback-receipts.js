import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const KEEP_MS = 10 * 60 * 1000
const LIMIT_PER_KIND = 64
const PENDING_EVIDENCE_LIMIT = 8
const fingerprint = text => createHash('sha256').update(text, 'utf16le').digest('hex')
const ackHint = id => `\n\nTo acknowledge receipt only, call slim_auto_orchestrator({intent:"ack",messageId:"${id}"}).`
const pending = record => record.deliveryState === 'queued' || record.deliveryState === 'unconfirmed'
const sameParent = (record, session) => record.parentSession === session && record.parent.session === session

function matchesReport(record, message) {
  if (message.role !== 'user' || !isDeepStrictEqual(message.source, {
    kind: 'agent-message', form: 'relay', senderSessionId: record.childId, senderRole: record.senderRole, reportKind: record.kind,
  })) return false
  if (!Array.isArray(message.content) || message.content.length !== 1) return false
  const block = message.content[0]
  const hint = ackHint(record.messageId)
  return block?.type === 'text' && typeof block.text === 'string' && block.text.endsWith(hint)
    && fingerprint(block.text.slice(0, -hint.length)) === record.digest
}

export function createFeedbackReceipts(isCurrent, publish) {
  const records = new Map()

  function reserve(binding, text) {
    const now = Date.now()
    const digest = fingerprint(text)
    let count = 0
    let pendingEvidence = 0
    for (const [id, record] of records) {
      if (!pending(record) && (record.expiresAt <= now
        || (record.child === binding.child && record.claim !== binding.claim))) {
        records.delete(id)
        continue
      }
      if (record.kind !== binding.kind) continue
      if (record.parent === binding.parent && record.parentSession === binding.parentSession && record.parentId === binding.parentId
        && record.child === binding.child && record.childSession === binding.childSession && record.childId === binding.childId
        && record.claim === binding.claim && record.digest === digest) return { record, duplicate: true }
      if (record.kind === 'evidence' && record.parent === binding.parent && record.parentSession === binding.parentSession
        && pending(record)) pendingEvidence += 1
      count += 1
    }
    // Partition the cap so evidence cannot consume the allowance for urgent reports.
    if (count >= LIMIT_PER_KIND || pendingEvidence >= PENDING_EVIDENCE_LIMIT) return
    const messageId = randomUUID()
    const record = {
      ...binding, messageId, digest, senderRole: binding.claim.role, expiresAt: now + KEEP_MS,
      submitting: true, deliveryState: 'unconfirmed',
    }
    records.set(messageId, record)
    return { record, text: text + ackHint(messageId) }
  }

  function settleSend(record, state) {
    record.submitting = false
    if (record.deliveryState !== 'unconfirmed') return
    record.deliveryState = state
    if (records.get(record.messageId) === record) publish(record, state)
  }

  function observe(session, event) {
    if (event?.type === 'turn/end') {
      const { turn, reason } = event.data ?? {}
      if (!Number.isSafeInteger(turn) || typeof reason?.kind !== 'string' || reason.kind === 'interrupted') return
      for (const record of records.values()) {
        if (record.claimedTurn === turn && pending(record) && sameParent(record, session)) checkUndelivered(record, turn)
      }
      return
    }
    if (event?.type !== 'user/message' || event.surfaceOp !== 'append') return
    const data = event.data
    const record = records.get(data?.id)
    if (!record || !pending(record) || !sameParent(record, session)
      || !matchesReport(record, data)) return
    record.deliveryState = 'delivered'
    // Publish the original attempt’s history even if the commit wins the send race.
    if (record.submitting) publish(record, 'queued')
    publish(record, 'delivered')
  }

  function pendingReport(agent, message) {
    const record = records.get(message?.id)
    if (!record || !pending(record) || record.parent !== agent || record.parentSession !== agent.session
      || !matchesReport(record, message)) return
    return record
  }

  function checkUndelivered(record, turn) {
    // A queue move emits discarded before reinsertion, and the loop can claim the report before this check.
    queueMicrotask(() => {
      try {
        if (records.get(record.messageId) !== record || !pending(record) || record.claimedTurn !== turn
          || record.parent.session !== record.parentSession) return
        const inbox = record.parent.inbox
        const queues = [inbox?.nextTurn, inbox?.nextStep]
        if (!queues.every(Array.isArray)) return
        if (queues.some(queue => queue.some(entry => entry?.id === record.messageId && matchesReport(record, entry)))) {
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
    const record = pendingReport(agent, message)
    if (record) record.claimedTurn = turn
  }

  function discard(agent, message) {
    const record = pendingReport(agent, message)
    if (record && record.claimedTurn === undefined) checkUndelivered(record)
  }

  function acknowledge(parent, messageId) {
    const record = records.get(messageId)
    if (!record?.child || record.parent !== parent || record.parentSession !== parent.session || record.expiresAt <= Date.now()
      || (record.deliveryState !== 'delivered' && record.deliveryState !== 'acknowledged') || !isCurrent(record)) return false
    if (record.deliveryState !== 'acknowledged') {
      record.deliveryState = 'acknowledged'
      publish(record, 'acknowledged')
    }
    return true
  }

  function revoke(agent) {
    for (const [id, record] of records) {
      if (record.parent === agent || (record.child === agent && !pending(record))) records.delete(id)
      else if (record.child === agent) {
        delete record.child
        delete record.childSession
        delete record.claim
      }
    }
  }

  return { reserve, settleSend, observe, claim, discard, acknowledge, revoke }
}
