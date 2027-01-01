import { classifyFailure } from './failure-evidence.js'
import { SPAWN_PROVIDER, readSelection, turnFailureFacts } from './observation-evidence.js'
import { resolvePhysicalPath } from './path-identity.js'
import { READ_ONLY_ROLES } from './roles.js'
import { isNonEmptyString } from './runtime-contract.js'
import { VERIFIED_CHILD_FAILURE, stableTaskId } from './task-ledger.js'
import { pruneScopeKeys } from './task-registry.js'
import { SLIM_AUTO_DELEGATE_TOOL_NAME, SLIM_AUTO_ORCHESTRATOR_TOOL_NAME } from './tool-names.js'

export function recoveryBinding(claim, messageId) {
  if (!isNonEmptyString(claim?.permissionKey) || !isNonEmptyString(messageId)) return {}
  const { provider, model } = claim.selection
  return { recoveryKey: stableTaskId(claim.permissionKey, provider, model, messageId), recoveryTemperature: claim.temperature ?? null }
}

export async function interruptedScope(parent, attempt, cwd) {
  if (attempt.scopeDigest === stableTaskId()) return READ_ONLY_ROLES.has(attempt.role) ? [] : undefined
  const history = await parent.session.readEvents(parent.session.inheritedEventCount ?? 0)
  for (let i = history.length - 1; i >= 0; --i) {
    const { type, data } = history[i] ?? {}
    if (type !== 'tool/ptc-dispatch' && type !== 'tool/ptc-dispatch-start' && type !== 'tool/call') continue
    if (data?.name !== SLIM_AUTO_DELEGATE_TOOL_NAME && data?.name !== SLIM_AUTO_ORCHESTRATOR_TOOL_NAME) continue
    let args = data.arguments
    if (type === 'tool/call') {
      if (typeof args !== 'string') continue
      try { args = JSON.parse(args) } catch { continue }
    }
    if (args?.role !== attempt.role || !args.scope) continue
    const scope = Array.isArray(args.scope) ? args.scope : [args.scope]
    const keys = scope.map(path => typeof path === 'string' && resolvePhysicalPath(path, cwd)?.key)
    if (keys.every(Boolean) && stableTaskId(...pruneScopeKeys(keys)) === attempt.scopeDigest) return scope
  }
}

// Verify the consumed relay and its turn. Rechecking live ownership and taking
// the original reservation remain separate steps in the dispatcher.
export function interruptedEvidence(events, attempt, parentId, getPermissionKey) {
  const { childId, role, taskId } = attempt
  const failed = attempt.reason === VERIFIED_CHILD_FAILURE
  const descriptor = events.find(e => e.type === 'subagent/descriptor')?.data
  const selection = readSelection(events.findLast(e => e.type === 'model/selection')?.data)
  if (descriptor?.mode !== 'continuable' || descriptor.provider !== SPAWN_PROVIDER || !selection) return
  // A second message can be queued before the interrupted turn begins.
  let queued = 0
  for (const { type, data } of events) {
    if (type === 'agent/inbox/spliced') queued += data.inserted.length - (data.removedCount ?? 0)
  }
  if (queued !== 0) return
  const start = events.findLastIndex(e => e.type === 'turn/start')
  if (start < 0) return
  const tail = events.slice(start + 1)
  function isTaskInput(message) {
    const { kind, form } = message?.source ?? {}
    return !(form === 'snapshot' && (kind === 'runtime-context' || kind === 'time-context' || kind === 'todo-reminder'))
      && !(form === 'notice' && (kind === 'model-selection' || kind === 'plan-mode'))
      && !(kind === 'skill-catalog' && form === 'catalog')
      && !(kind === 'agent-instructions' && form === 'instructions')
  }
  const messages = tail.filter(e => e.type === 'user/message' && isTaskInput(e.data))
  const message = messages[0]?.data
  if (messages.length !== 1 || message?.source?.kind !== 'agent-message' || message.source.form !== 'relay'
    || message.source.senderSessionId !== parentId || !isNonEmptyString(message.id)) return
  const permissionKey = getPermissionKey()
  const known = { parentId, childId, role, taskId, permissionKey, selection, temperature: attempt.recoveryTemperature }
  if (recoveryBinding(known, message.id).recoveryKey !== attempt.recoveryKey) return
  const end = tail.find(e => e.type === 'turn/end')
  const reason = end?.data.reason
  const turn = events[start].data.turn
  if (end && end.data.turn !== turn) return
  if (failed) {
    // A failed spawn needs its own complete first turn, never a torn or later turn.
    if (!Number.isSafeInteger(turn) || turn < 0 || message.role !== 'user' || (message.turn !== undefined && message.turn !== turn)
      || !end || classifyFailure(turnFailureFacts(reason)) !== attempt.failureClass) return
    // A title or model setting may be recorded outside the failed turn without starting any work.
    if (events.some(e => (e.seq < events[start].seq || e.seq > end.seq)
      && (e.type.startsWith('turn/') || e.type.startsWith('step/') || e.type.startsWith('tool/')
        || e.type === 'assistant/message' || (e.type === 'user/message' && isTaskInput(e.data))))) return
  } else if (end && reason?.kind !== 'interrupted' && !(reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')) return
  // The host must have consumed our message and closed every call before recovery.
  const pending = new Map()
  for (const { type, data } of tail) {
    if (type === 'agent/inbox/spliced' && data.inserted.some(isTaskInput)) return
    const ptc = failed && (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch')
    if (!ptc && type !== 'tool/call' && type !== 'tool/result') continue
    const opening = type === 'tool/call' || type === 'tool/ptc-dispatch-start'
    const id = ptc ? data.subCallId : opening ? data.callId : data.message?.toolCallId
    const call = pending.get(id)
    if (failed && (!isNonEmptyString(id) || (opening ? call : !call)
      || (ptc ? !pending.has(data.rootCallId) : data.turn !== turn))) return
    if (opening) pending.set(id, data)
    else {
      if (data.error?.code === 'TOOL_OUTCOME_UNKNOWN') return
      if (failed && (ptc ? call.rootCallId !== data.rootCallId || call.parentCallId !== data.parentCallId || call.name !== data.name
        : call.step !== data.step || data.message.role !== 'tool')) return
      pending.delete(id)
    }
  }
  if (pending.size) return
  return known
}

export async function storedRecoveryTail(persistence, { parentId, childId, seq, turn }, signal) {
  const handle = await persistence.open(childId, 'read', { signal })
  try {
    const header = handle.header
    if (signal.aborted || header?.id !== childId || header.parentSession !== parentId || header.origin !== 'subagent') return false
    const { events } = await handle.read(seq - 1, 2, { signal })
    const end = events[0]
    return events.length === 1 && end?.seq === seq - 1 && end.type === 'turn/end'
      && end.data?.turn === turn && end.data.reason?.kind === 'error'
  } finally {
    await handle.close()
  }
}
