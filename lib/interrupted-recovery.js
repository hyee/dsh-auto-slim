import { classifyFailure } from './failure-evidence.js'
import { SPAWN_PROVIDER, readSelection, turnFailureFacts } from './observation-evidence.js'
import { resolvePhysicalPath } from './path-identity.js'
import { isTransientProviderFailure, verifiedRecoveryTools } from './recovery-eligibility.js'
import { READ_ONLY_ROLES } from './roles.js'
import { isNonEmptyString, RUNTIME_REASONS } from './runtime-contract.js'
import { VERIFIED_CHILD_FAILURE, VERIFIED_RESUMABLE_CONTINUATION, stableTaskId } from './task-ledger.js'
import { inspectScopeCalls, pruneScopeKeys } from './task-registry.js'
import { isPathWriteToolName, SLIM_AUTO_DELEGATE_TOOL_NAME, SLIM_AUTO_ORCHESTRATOR_TOOL_NAME, SLIM_AUTO_READ_TOOL_NAME } from './tool-names.js'

export function recoveryBinding(claim, messageId) {
  if (!isNonEmptyString(claim?.permissionKey) || !isNonEmptyString(messageId)) return {}
  const { provider, model } = claim.selection
  const parts = [claim.permissionKey, provider, model, messageId]
  // Only the original inherited primary gets a distinct binding. Fixed routes,
  // fallbacks and older records never acquire inheritance from today's config.
  if (claim.inheritedModel === true) parts.push('inherit')
  return { recoveryKey: stableTaskId(...parts), recoveryTemperature: claim.temperature ?? null }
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

function isTaskInput(message) {
  const { kind, form } = message?.source ?? {}
  return !(form === 'snapshot' && (kind === 'runtime-context' || kind === 'time-context' || kind === 'todo-reminder'))
    && !(form === 'notice' && (kind === 'model-selection' || kind === 'plan-mode'))
    && !(kind === 'skill-catalog' && form === 'catalog')
    && !(kind === 'agent-instructions' && form === 'instructions')
}

function verifiedFailureTurn(tail, turn, message, end, failureClass) {
  if (!Number.isSafeInteger(turn) || turn < 0 || message?.role !== 'user'
    || (message.turn !== undefined && message.turn !== turn)
    || !end || end.data.turn !== turn || classifyFailure(turnFailureFacts(end.data.reason)) !== failureClass) return false
  // Metadata can follow turn/end, but not another turn, step, tool call or task input.
  return !tail.some(e => e.seq > end.seq && (e.type.startsWith('turn/') || e.type.startsWith('step/')
    || e.type.startsWith('tool/') || e.type === 'assistant/message' || (e.type === 'user/message' && isTaskInput(e.data))))
}

// The continuation observer has already proved the receipt, turn boundaries and
// failure class. Read only this activation, and only for a possible rescue.
export async function verifiedContinuationFailure(run, record, failureClass, scopeKeys, workingCwd) {
  if (!isTransientProviderFailure(failureClass) || !run.stopped || run.requested || run.changed || run.multipleTurns
    || !record?.parentReceipt || record.activationEnd.localEnd?.stopReason !== 'error') return false
  const { child, session, parent, parentSession, startSeq } = run
  try {
    const seq = session.seq
    if (!Number.isSafeInteger(startSeq) || startSeq < 0 || startSeq >= record.seq || !Number.isSafeInteger(seq)) return false
    const events = await Promise.race([session.readEvents(startSeq, seq), new Promise(resolve => setImmediate(resolve))])
    if (!events || session.seq !== seq || session !== child.session || parent.session !== parentSession
      || child.id !== run.childId || child.inbox.nextTurn.length || child.inbox.nextStep.length
      || events.length !== seq - startSeq || events.some((event, i) => event.seq !== startSeq + i)) return false
    const start = events.findIndex(event => event.type === 'turn/start')
    if (start < 0 || events[start].data.turn !== record.turn) return false
    const tail = events.slice(start + 1)
    const messages = tail.filter(e => e.type === 'user/message' && isTaskInput(e.data))
    const message = messages[0]
    const end = tail.find(e => e.type === 'turn/end')
    if (messages.length !== 1 || message.seq !== record.seq || message.data.id !== record.messageId
      || !verifiedFailureTurn(tail, record.turn, message.data, end, failureClass)) return false
    const tools = []
    const writes = []
    for (const { type, data, seq } of tail) {
      if (type === 'turn/start' || (type === 'agent/inbox/spliced' && data.inserted.some(isTaskInput))) return false
      const ptc = type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch'
      const start = type === 'tool/call' || type === 'tool/ptc-dispatch-start'
      if (!ptc && !start && type !== 'tool/result') continue
      // The log alone cannot establish the resolved plugin definition of slim_auto_read.
      if (data.error?.code === 'TOOL_OUTCOME_UNKNOWN' || (start && data.name === SLIM_AUTO_READ_TOOL_NAME)) return false
      if (start && isPathWriteToolName(data.name)) writes.push(data)
      tools.push({ seq, verified: true, ptc, start, name: data.name,
        ...(ptc ? { id: data.subCallId, rootCallId: data.rootCallId, parentCallId: data.parentCallId, success: data.isError === false }
          : { id: start ? data.callId : data.message?.toolCallId, turn: data.turn, step: data.step,
            success: data.message?.role === 'tool' && data.message.isError === false }) })
    }
    if (!verifiedRecoveryTools({ number: record.turn, message, end }, tools, scopeKeys)) return false
    // A move can precede turn/start and change the execution host even for absolute writes.
    if (writes.length && (!workingCwd || events.some(event => event.type === 'workspace-root/change')
      || inspectScopeCalls(scopeKeys, workingCwd, writes))) return false
    return { parentId: run.parentId, childId: run.childId, turn: record.turn, seq, session: new WeakRef(session) }
  } catch { return false }
}

function consumedReloadSteers(tail, initial, end, parentId, turn) {
  // The host removes by queue position. Removal alone is not evidence of consumption.
  const queue = []
  const claimed = new Set()
  const seen = new Set([initial.id])
  const relay = m => m?.role === 'user' && m.source?.kind === 'agent-message'
    && m.source.form === 'relay' && m.source.senderSessionId === parentId && isNonEmptyString(m.id)
  if (!relay(initial) || (initial.turn !== undefined && initial.turn !== turn)) return false
  let started = false
  let ended = false
  for (const event of tail) {
    const { type, data } = event
    if (event === end) ended = true
    if (type === 'agent/inbox/spliced') {
      const { target, start, inserted, removedCount = 0 } = data
      if (target !== 'next-step' || !started || ended) {
        if (inserted.some(isTaskInput)) return false
        continue
      }
      for (const item of inserted.filter(isTaskInput)) {
        if (!relay(item) || seen.has(item.id)) return false
        seen.add(item.id)
      }
      const removed = queue.splice(start, removedCount, ...inserted)
      for (const item of removed.filter(isTaskInput)) {
        if (data.outcome === 'canceled') return false
        claimed.add(item.id)
      }
    } else if (type === 'user/message' && isTaskInput(data)) {
      if (ended) return false
      if (data === initial && !started) started = true
      else if (!relay(data) || !claimed.delete(data.id) || (data.turn !== undefined && data.turn !== turn)) return false
    }
  }
  return claimed.size === 0 && !queue.some(isTaskInput)
}

// Verify the consumed relay and its turn. Rechecking live ownership and taking
// the original reservation remain separate steps in the dispatcher.
export function interruptedEvidence(events, attempt, parentId, getPermissionKey) {
  const { childId, role, taskId } = attempt
  const continuation = attempt.reason === VERIFIED_RESUMABLE_CONTINUATION
  const failed = attempt.reason === VERIFIED_CHILD_FAILURE || continuation
  const pluginReload = attempt.reason === RUNTIME_REASONS.PLUGIN_RELOAD
    && (attempt.state === 'cancelled' || attempt.state === 'unreconciled')
  if (attempt.state === 'cancelled' && !pluginReload) return
  const strictCalls = failed || pluginReload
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
  const messages = tail.filter(e => e.type === 'user/message' && isTaskInput(e.data))
  const message = messages[0]?.data
  if ((!pluginReload && messages.length !== 1) || message?.source?.kind !== 'agent-message' || message.source.form !== 'relay'
    || message.source.senderSessionId !== parentId || !isNonEmptyString(message.id)) return
  const permissionKey = getPermissionKey()
  const known = { parentId, childId, role, taskId, permissionKey, selection, temperature: attempt.recoveryTemperature }
  if (recoveryBinding(known, message.id).recoveryKey !== attempt.recoveryKey) {
    known.inheritedModel = true
    if (recoveryBinding(known, message.id).recoveryKey !== attempt.recoveryKey) return
  }
  const end = tail.find(e => e.type === 'turn/end')
  const reason = end?.data.reason
  const turn = events[start].data.turn
  if (end && end.data.turn !== turn) return
  if (failed) {
    if (!isTransientProviderFailure(attempt.failureClass) || !verifiedFailureTurn(tail, turn, message, end, attempt.failureClass)) return
    const prefix = events.slice(0, start)
    if (continuation) {
      const previous = prefix.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
      if (previous?.type !== 'turn/end' || !(previous.data.turn < turn)
        || prefix.some(e => e.type === 'user/message' && e.data.id === message.id)) return
    } else if (prefix.some(e => e.type.startsWith('turn/') || e.type.startsWith('step/') || e.type.startsWith('tool/')
      || e.type === 'assistant/message' || (e.type === 'user/message' && isTaskInput(e.data)))) return
  } else if (pluginReload) {
    if (!end || !consumedReloadSteers(tail, message, end, parentId, turn)
      || reason?.kind !== 'aborted'
      || (reason.reason?.kind !== 'parent' && reason.reason?.kind !== 'disposed')) return
  } else if (end && reason?.kind !== 'interrupted' && !(reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')) return
  // The host must have consumed our message and closed every call before recovery.
  const pending = new Map()
  for (const { type, data } of tail) {
    if (!pluginReload && type === 'agent/inbox/spliced' && data.inserted.some(isTaskInput)) return
    const ptc = strictCalls && (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch')
    if (!ptc && type !== 'tool/call' && type !== 'tool/result') continue
    const opening = type === 'tool/call' || type === 'tool/ptc-dispatch-start'
    const id = ptc ? data.subCallId : opening ? data.callId : data.message?.toolCallId
    const call = pending.get(id)
    if (strictCalls && (!isNonEmptyString(id) || (opening ? call : !call)
      || (ptc ? !pending.has(data.rootCallId) : data.turn !== turn))) return
    if (opening) pending.set(id, data)
    else {
      if (data.error?.code === 'TOOL_OUTCOME_UNKNOWN'
        || (continuation && (ptc ? data.isError : data.message?.isError) !== false)) return
      if (strictCalls && (ptc ? call.rootCallId !== data.rootCallId || call.parentCallId !== data.parentCallId || call.name !== data.name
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
