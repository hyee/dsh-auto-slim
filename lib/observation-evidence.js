import { isTerminalStopReason } from './child-lifecycle.js'
import { isNonArrayObject as isPlainObject, isNonEmptyString } from './runtime-contract.js'

export const SPAWN_PROVIDER = 'spawn'
export const MAX_PENDING_MESSAGES = 64
export const AMBIGUOUS_DELIVERY = 'AMBIGUOUS_DELIVERY'

export function isBasicReadTool(name) {
  return name === 'read' || name === 'glob' || name === 'grep'
}

export async function isCommittedSessionEvent(session, event, proof) {
  try {
    const seq = event.seq
    if (!Number.isSafeInteger(seq) || seq < 0 || seq < (session.firstLifecycleSeq ?? 0)) return false
    const events = await session.readEvents(seq, seq + 1)
    if (events?.length !== 1 || events[0] !== event) return false
    if (proof) proof.verified = true
    return true
  } catch {
    return false
  }
}

export function verifiedFirstMessage(turn) {
  return turn?.verified && turn.message?.verified
}

export function observeAnswer(session, event, turn, number) {
  const content = event.data?.message?.content
  if (event.data?.turn !== number || !Array.isArray(content) || content.length === 0
    || !Number.isSafeInteger(event.seq) || event.seq <= (turn.answer?.seq ?? turn.seq)) return
  turn.answer = { seq: event.seq, content }
  void isCommittedSessionEvent(session, event, turn.answer)
}

export function targetOutput(run, output, answer = run.firstTurn?.answer) {
  if (!run.multipleTurns) return output
  return answer?.verified ? answer.content : undefined
}

export function turnFailureFacts(reason) {
  if (reason?.kind !== 'error' || !isPlainObject(reason.error)) return undefined
  const { code, status, providerRetryAfterMs } = reason.error
  if (!isNonEmptyString(code) && !Number.isInteger(status)) return undefined
  return { code: typeof code === 'string' ? code : undefined,
    status: status === undefined || Number.isInteger(status) ? status : null,
    providerRetryAfterMs: Number.isFinite(providerRetryAfterMs) ? providerRetryAfterMs : undefined }
}

export function turnStopReason(reason) {
  if (reason === null || typeof reason !== 'object') return undefined
  const kind = reason.kind
  if (typeof kind !== 'string') return undefined
  if (kind === 'completed') return 'completed'
  if (kind === 'aborted' || kind === 'interrupted') return 'aborted'
  if (kind === 'max-tokens') return 'max-tokens'
  if (kind === 'blocked') return 'refusal'
  return kind === 'error' ? 'error' : undefined
}

export function combinedStopReason(turnReason, activationReason) {
  const turn = turnStopReason(turnReason)
  if (turn === undefined || !isTerminalStopReason(activationReason)) return undefined
  if (turn === activationReason) return turn
  const failed = value => value !== 'completed' && value !== 'aborted'
  if (failed(turn) || failed(activationReason)) return 'error'
  return 'aborted'
}

export function readSelection(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { provider, model, reasoningEffort } = value
  if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return undefined
  if (reasoningEffort !== undefined && !isNonEmptyString(reasoningEffort)) return undefined
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}
