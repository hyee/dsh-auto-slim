import { randomUUID } from 'node:crypto'
import { createMessageReceipts, messageDigest, pendingMessage } from './message-receipts.js'
import { SLIM_AUTO_ORCHESTRATOR_TOOL_NAME } from './tool-names.js'

const KEEP_MS = 10 * 60 * 1000
const LIMIT_PER_KIND = 64
const PENDING_EVIDENCE_LIMIT = 8

function receiptFooter(id, route) {
  // Keep the body bound to its ID even when identical text is sent on a later claim.
  if (route !== 'native' && route !== 'ptc') return `\n\nReport ID: ${id}`
  const call = `${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}({intent:"ack",messageId:"${id}"})`
  return `\n\nTo acknowledge receipt only (not a reply), call ${route === 'ptc' ? `await tools.${call} inside run_code` : call}.`
}

export function createFeedbackReceipts(isCurrent, publish) {
  const { records, track, settleSend, observe, claim, discard } = createMessageReceipts(publish)

  function reserve(binding, text, route) {
    const now = Date.now()
    const digest = messageDigest(text)
    let count = 0
    let pendingEvidence = 0
    for (const [id, record] of records) {
      if (!pendingMessage(record) && (record.expiresAt <= now
        || (record.child === binding.child && record.claim !== binding.claim))) {
        records.delete(id)
        continue
      }
      if (record.kind !== binding.kind) continue
      if (record.parent === binding.parent && record.parentSession === binding.parentSession && record.parentId === binding.parentId
        && record.child === binding.child && record.childSession === binding.childSession && record.childId === binding.childId
        && record.claim === binding.claim && record.digest === digest) return { record, duplicate: true }
      if (record.kind === 'evidence' && record.parent === binding.parent && record.parentSession === binding.parentSession
        && pendingMessage(record)) pendingEvidence += 1
      count += 1
    }
    // Partition the cap so evidence cannot consume the allowance for urgent reports.
    if (count >= LIMIT_PER_KIND || pendingEvidence >= PENDING_EVIDENCE_LIMIT) return
    const messageId = randomUUID()
    const message = {
      id: messageId, role: 'user', content: [{ type: 'text', text: text + receiptFooter(messageId, route) }],
      source: {
        kind: 'agent-message', form: 'relay', senderSessionId: binding.childId,
        senderRole: binding.claim.role, reportKind: binding.kind,
      },
    }
    const record = track(binding.parent, message, { ...binding, digest, expiresAt: now + KEEP_MS })
    if (record) return { record, message }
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
      if (record.parent === agent || (record.child === agent && !pendingMessage(record))) records.delete(id)
      else if (record.child === agent) {
        delete record.child
        delete record.childSession
        delete record.claim
      }
    }
  }

  return { reserve, settleSend, observe, claim, discard, acknowledge, revoke }
}
