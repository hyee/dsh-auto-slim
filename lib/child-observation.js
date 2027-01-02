import { isTerminalStopReason, observeChildLifecycle } from './child-lifecycle.js'
import {
  AMBIGUOUS_DELIVERY, MAX_PENDING_MESSAGES, SPAWN_PROVIDER, isBasicReadTool, isCommittedSessionEvent,
  observeAnswer, turnFailureFacts, turnStopReason, verifiedFirstMessage,
} from './observation-evidence.js'
import { derivesFromOwnedDefinition } from './ptc-surface.js'
import { isNonEmptyString } from './runtime-contract.js'
import { inspectScopeCalls } from './task-registry.js'
import { SLIM_AUTO_READ_TOOL_NAME } from './tool-names.js'

export function createChildObservation(ctx, childId, auditOptions, getSlimAutoReadTool, run) {
  const unsafeToolNames = new Set()
  const pendingReads = new Set()
  let offResult
  // The session logs tool/call before resolution; only the host result identifies the actual definition.
  const onReadResult = exec => {
    try {
      if (exec?.name !== SLIM_AUTO_READ_TOOL_NAME || exec.agent?.session?.id !== childId
        || exec.parent != null || !pendingReads.has(exec.callId)) return
      if (exec.definition?.name === SLIM_AUTO_READ_TOOL_NAME
        && derivesFromOwnedDefinition(exec.definition, getSlimAutoReadTool(exec.agent))) {
        pendingReads.delete(exec.callId)
      }
    } catch {
      // Missing ownership evidence keeps this call pending and prevents fallback.
    }
  }
  const outOfScopePaths = new Set()
  const ambiguousWriteTools = new Set()
  const shellTools = new Set()
  let unsafeToolActivity = false
  let auditScopeKeys
  let auditCwd
  let auditResolvedCache
  try {
    if (auditOptions !== null && typeof auditOptions === 'object'
      && Array.isArray(auditOptions.scopeKeys) && auditOptions.scopeKeys.length > 0) {
      auditScopeKeys = [...auditOptions.scopeKeys]
      auditCwd = auditOptions.cwd
      auditResolvedCache = new Map()
    }
  } catch {
    auditScopeKeys = undefined
    auditCwd = undefined
    auditResolvedCache = undefined
  }

  const observeScopeAudit = (name, data) => {
    if (auditScopeKeys === undefined) return
    try {
      const findings = inspectScopeCalls(auditScopeKeys, auditCwd, [{
        name,
        arguments: data?.arguments,
      }], auditResolvedCache)
      if (findings === undefined) return
      for (const path of findings.outOfScopePaths) outOfScopePaths.add(path)
      for (const tool of findings.ambiguousWriteTools) ambiguousWriteTools.add(tool)
      for (const tool of findings.shellTools) shellTools.add(tool)
    } catch {
    }
  }

  let turn
  let observation
  let receiptId
  const pending = new Map()
  let overflow = false
  const seen = new WeakSet()
  const boundToRun = session => session === run.session && session === run.child?.session
    && session.header?.parentSession === run.parentId && session.header.origin === 'subagent'
    && run.parent.session === run.parentSession && run.parentSession?.id === run.parentId
    && run.runId !== undefined && observation.starts.length === 1 && observation.starts[0].runId === run.runId

  async function verifiedEnd() {
    // shortcut: reject proofs not ready after one microtask, use abortable waits if host reads become asynchronous.
    await Promise.resolve()
    const { message, end } = run.firstTurn ?? {}
    if (verifiedFirstMessage(run.firstTurn) && end?.verified && message.seq < end.seq) return end
  }

  observation = observeChildLifecycle(ctx, childId, {
    onStart: run.onStart,
    onEnd(info) {
      if (info.local !== true || info.provider !== SPAWN_PROVIDER) {
        run.dependencyProject = undefined
        run.recoveryTools = undefined
      }
      if (!run.requested || run.end || info.parentSessionId !== run.parentId
        || info.runId !== run.runId || !isTerminalStopReason(info.stopReason)) return
      run.end = { stopReason: info.stopReason, output: info.lastAssistantMessage }
      run.terminal.resolve()
    },
    onSessionEvent(session, event) {
      if (session === null || typeof session !== 'object' || session.id !== childId) return
      if (event === null || typeof event !== 'object') return
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        if (seen.has(event)) return
        // An earlier end also rules out attributing this turn's output to the initial task.
        if (event.type === 'turn/start' && run.turnStarted) run.multipleTurns = true
        if (event.type === 'turn/end' || run.turnStarted || session !== run.child?.session) run.changed = true
        run.turnStarted = true
        if (!run.requested && (observation?.starts.length !== 1 || observation.ends.length !== 0)) return
        const number = event.data?.turn
        const seq = event.seq
        if (!Number.isSafeInteger(number) || number < 0 || !Number.isSafeInteger(seq) || seq < 0) {
          turn = undefined
        } else if (event.type === 'turn/start') {
          turn = { session, number, seq, runId: observation.starts[0].runId, ended: false, ambiguous: false }
          if (!run.changed && boundToRun(session)) {
            seen.add(event)
            run.firstTurn = turn
            void isCommittedSessionEvent(session, event, turn)
          } else if (run.firstTurn?.end && boundToRun(session)) {
            void isCommittedSessionEvent(session, event, turn)
          }
        } else if (turn?.session === session && turn.number === number && seq > turn.seq && !turn.ended
          && turn.runId === observation.starts.at(-1)?.runId) {
          turn.ended = true
          const reason = event.data?.reason
          if (run.requested && turn === run.firstTurn) turn.reason = { kind: reason?.kind }
          turn.ambiguous = reason?.kind === 'error' && reason.error?.code === AMBIGUOUS_DELIVERY
          if (turn === run.firstTurn && boundToRun(session)) {
            if (reason?.kind === 'aborted') run.abortCause = reason.reason?.kind
            seen.add(event)
            turn.end = { seq, stopReason: turnStopReason(reason), failure: turnFailureFacts(reason) }
            if (turn.end.failure) run.onTurnFailure?.(event)
            void isCommittedSessionEvent(session, event, turn.end)
          } else if (run.firstTurn?.end && boundToRun(session) && turn.seq > run.firstTurn.end.seq && number > run.firstTurn.number) {
            run.laterEnd = { start: turn, stopReason: turnStopReason(reason) }
            void isCommittedSessionEvent(session, event, run.laterEnd)
          }
        } else {
          // A later turn can end even if its start was not observed.
          const first = run.firstTurn
          if (first?.session === session && seq > first.seq && number !== first.number) run.multipleTurns = true
          turn = undefined
        }
        return
      }
      if (event.type === 'assistant/message' && turn && turn === run.firstTurn && !turn.ended && boundToRun(session)) {
        observeAnswer(session, event, turn, turn.number)
        return
      }
      if (event.type === 'user/message' && turn && turn === run.firstTurn && !turn.ended) {
        const { id, role, source, turn: number } = event.data ?? {}
        if (!isNonEmptyString(id) || (receiptId !== undefined && id !== receiptId) || seen.has(event)) return
        if (!receiptId && pending.size >= MAX_PENDING_MESSAGES && !pending.has(id)) {
          overflow = true
          return
        }
        const previous = receiptId ? turn.message : pending.get(id)
        // A conflicting record permanently disqualifies this ID, even before the receipt arrives.
        let message = null
        if (previous === undefined && boundToRun(session) && Number.isSafeInteger(event.seq) && event.seq > turn.seq
          && (number === undefined || number === turn.number) && role === 'user' && source?.kind === 'agent-message'
          && source.form === 'relay' && source.senderSessionId === run.parentId) {
          seen.add(event)
          message = { seq: event.seq }
          void isCommittedSessionEvent(session, event, message)
        }
        if (receiptId) turn.message = message
        else pending.set(id, message)
        return
      }
      const ptc = event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch'
      const start = event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start'
      if (!ptc && !start && event.type !== 'tool/result') return
      const data = event.data ?? {}
      const name = typeof data.name === 'string' ? data.name : undefined
      if (run.recoveryTools) {
        const proof = { seq: event.seq, start, ptc, name,
          ...(ptc ? { id: data.subCallId, rootCallId: data.rootCallId, parentCallId: data.parentCallId, success: data.isError === false }
            : { id: start ? data.callId : data.message?.toolCallId, turn: data.turn, step: data.step,
              success: data.message?.role === 'tool' && data.message.isError === false }) }
        run.recoveryTools.push(proof)
        if (turn && turn === run.firstTurn && !turn.ended && boundToRun(session)) void isCommittedSessionEvent(session, event, proof)
      }
      if (!start) return
      if (name !== undefined) observeScopeAudit(name, data)
      if (ptc) return
      if (name !== undefined && isBasicReadTool(name)) return
      if (name === SLIM_AUTO_READ_TOOL_NAME && isNonEmptyString(data.callId) && !pendingReads.has(data.callId)) {
        pendingReads.add(data.callId)
        return
      }
      unsafeToolActivity = true
      unsafeToolNames.add(name ?? '(unnamed)')
    },
  })
  if (observation.error !== undefined) return observation
  if (typeof getSlimAutoReadTool === 'function') {
    try { offResult = ctx.on('tools/result', onReadResult) } catch { }
  }
  return {
    starts: observation.starts,
    ends: observation.ends,
    dispose() {
      observation.dispose()
      run.onObservationEnd?.()
      try { offResult?.() } catch { }
    },
    watch: observation.watch,
    bindReceipt(messageId) {
      if (receiptId !== undefined || !isNonEmptyString(messageId)) return
      receiptId = messageId
      if (run.firstTurn) {
        // An ID omitted from a full buffer cannot be proved unique by a later event.
        run.firstTurn.message = overflow && !pending.has(receiptId) ? null : pending.get(receiptId)
      }
      pending.clear()
    },
    taskOutcome(reason) {
      if (!run.multipleTurns) return reason
      return verifiedEnd().then(end => {
        const later = run.laterEnd
        if (reason !== 'completed' && !(later?.verified && later.start.verified && later.stopReason === reason)) return reason
        const first = run.firstTurn
        if (end && !(first.message.seq < first.answer?.seq && first.answer.seq < end.seq)) first.answer = undefined
        return end?.stopReason
      })
    },
    get unverifiedRead() { return pendingReads.size > 0 },
    get ambiguousDelivery() { return (run.firstTurn ?? turn)?.ambiguous === true },
    async failureFacts() {
      if (run.firstTurn?.end?.failure !== undefined) return (await verifiedEnd())?.failure
    },
    get scopeAudit() {
      if (outOfScopePaths.size === 0 && ambiguousWriteTools.size === 0 && shellTools.size === 0) {
        return undefined
      }
      return {
        outOfScopePaths: [...outOfScopePaths].sort(),
        ambiguousWriteTools: [...ambiguousWriteTools].sort(),
        shellTools: [...shellTools].sort(),
      }
    },
    get unsafeToolActivity() {
      return unsafeToolActivity
    },
    get unsafeToolNames() {
      return unsafeToolNames
    },
  }
}
