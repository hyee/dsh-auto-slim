import { isNonArrayObject, isNonEmptyString, RUNTIME_REASONS, shortReason } from './runtime-contract.js'

// The council accepts only an explicit write receipt. It neither retries nor reads back a lost receipt.
export function createCouncilLedger(ledger, councilAbortInfo) {
  async function beginLedgerAttempt(
    { parentId, councilRunId, requestId, revision, signal, cancelDeadline },
    { taskId, attemptNumber, role, stage, retry },
  ) {
    if (ledger === undefined) return { ok: true, attemptId: `a${attemptNumber}` }
    const input = {
      taskId,
      parentId,
      role,
      scopeKeys: [],
      councilRunId,
      stage,
      retry: retry === true,
    }
    if (requestId !== undefined) input.requestId = requestId
    if (revision !== undefined) input.revision = revision
    try {
      const write = Promise.resolve(ledger.beginAttempt(input))
      const result = await Promise.race([write, cancelDeadline])
      if (result === undefined && signal.aborted) {
        // The ledger still serializes this task. A late reservation can only be cancelled, never dispatched.
        void write.then(late => {
          if (late?.ok === true && isNonEmptyString(late.attemptId)) {
            return writeLedgerObservation({ revision, councilRunId }, { taskId, attemptId: late.attemptId },
              'cancelled', { reason: councilAbortInfo(signal).code })
          }
        }).catch(() => {})
        return { ok: false, reason: 'cancelled' }
      }
      if (isNonArrayObject(result) && result.ok === true && isNonEmptyString(result.attemptId)) {
        return { ok: true, attemptId: result.attemptId }
      }
      const reason = isNonArrayObject(result) && isNonEmptyString(result.reason)
        ? shortReason(result.reason, 'redacted')
        : 'refused'
      return { ok: false, reason }
    } catch {
      return { ok: false, reason: 'ledger-error' }
    }
  }

  // The deadline ends only the meeting's wait. Retained children use the unbounded write directly.
  function observeLedger(context, ref, state, extra) {
    return Promise.race([writeLedgerObservation(context, ref, state, extra), context.cancelDeadline])
  }

  async function writeLedgerObservation({ revision, councilRunId }, ref, state, extra = {}) {
    if (ledger === undefined) return true
    const input = { taskId: ref.taskId, attemptId: ref.attemptId, state }
    if (extra.childId !== undefined) input.childId = extra.childId
    if (extra.reason !== undefined) input.reason = shortReason(extra.reason, 'redacted')
    if (revision !== undefined) input.revision = revision
    if (councilRunId !== undefined) input.councilRunId = councilRunId
    try {
      return (await ledger.observe(input)) === true
    } catch {
      return false
    }
  }

  async function observeTerminal(context, ref, outcome) {
    if (ledger === undefined) return true
    const base = outcome.childId === undefined ? {} : { childId: outcome.childId }
    if (outcome.kind === 'completed') {
      return observeLedger(context, ref, 'succeeded', base)
    }
    if (outcome.kind === 'aborted') {
      const verifiedCancellation = outcome.verifiedTerminal === true && outcome.stopReason === 'aborted'
      return observeLedger(context, ref, 'cancelled', {
        ...base,
        reason: verifiedCancellation
          ? RUNTIME_REASONS.VERIFIED_CANCELLATION
          : outcome.code ?? 'COUNCIL_ABORTED',
      })
    }
    if (outcome.kind === 'unverified') {
      return observeLedger(context, ref, 'unreconciled', {
        ...base,
        reason: outcome.code ?? 'TERMINAL_UNVERIFIED',
      })
    }
    return observeLedger(context, ref, 'failed', {
      ...base,
      reason: outcome.code ?? 'SEAT_FAILED',
    })
  }

  return { beginLedgerAttempt, observeLedger, writeLedgerObservation, observeTerminal }
}
