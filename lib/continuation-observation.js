import { isChildLifecycleEvent, isTerminalStopReason } from './child-lifecycle.js'
import { classifyFailure } from './failure-evidence.js'
import {
  MAX_PENDING_MESSAGES, SPAWN_PROVIDER, combinedStopReason, isCommittedSessionEvent,
  observeAnswer, turnFailureFacts, turnStopReason,
} from './observation-evidence.js'
import { serviceOf } from './ptc-surface.js'
import { isNonEmptyString } from './runtime-contract.js'

const MAX_CONTINUATION_ACTIVATIONS = 16

export function createContinuationObservation(ctx, childId, parentId, onTerminal, onStarted, run) {
  const activations = new Map()
  let commits = []
  const disposers = []
  // A returned claim can move to another local activation; cancellation stays bound to the original run.
  let claimRun = run
  let openActivation
  let openTurn
  let receiptId
  let settled = false
  let disposed = false
  let started = false
  let terminalPromise
  let order = 0

  // Once both ends match, optional turn, answer and failure proofs share one event-loop turn.
  let deadline
  const evidenceDeadline = () => deadline ??= new Promise(resolve => setImmediate(resolve))

  const dispose = () => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
      }
    }
    activations.clear()
    commits.length = 0
    openActivation = undefined
    openTurn = undefined
  }
  const settle = (stopReason, record) => {
    if (settled) return terminalPromise
    settled = true
    dispose()
    let outcome
    try {
      const turnEnd = record?.turnEnd
      if (turnEnd?.failure) {
        outcome = Promise.race([turnEnd.failure, evidenceDeadline()]).then(failureClass => onTerminal(stopReason, failureClass, record))
      } else if (stopReason === 'completed' && run.multipleTurns && record.activationEnd.localEnd && !run.changed && !run.requested
        && turnEnd?.answer && !(turnEnd.verified && turnEnd.answer.verified)) {
        outcome = evidenceDeadline().then(() => onTerminal(stopReason, undefined, record))
      } else {
        outcome = onTerminal(stopReason, undefined, record)
      }
    } catch {
    }
    terminalPromise = Promise.resolve(outcome).then(() => undefined, () => undefined)
    return terminalPromise
  }
  const ownSession = session => {
    try {
      if (session === null || typeof session !== 'object' || session.id !== childId) return false
      const header = session.header
      if (header === undefined) return true
      if (header === null || typeof header !== 'object') return false
      if (header.id !== undefined && header.id !== childId) return false
      if (header.parentSession !== undefined && header.parentSession !== parentId) return false
      if (header.origin !== undefined && header.origin !== 'subagent') return false
      return true
    } catch {
      return false
    }
  }
  const maybeSettle = () => {
    if (settled || disposed || !isNonEmptyString(receiptId)) return
    const record = commits.find(entry => entry.messageId === receiptId)
    if (record === undefined) {
      const activation = activations.get(claimRun.runId)
      if (claimRun === run && activation?.end?.localEnd?.stopReason === 'refusal' && activation.blockedClaims?.includes(receiptId)) settle('refusal')
      const failed = activation?.failedClaim
      if (!failed?.verified || failed.reason !== activation.end?.localEnd?.stopReason || !failed.ids.includes(receiptId) || claimRun.changed) return
      try {
        if (claimRun.child.session !== claimRun.session || run.parent.session !== run.parentSession) return
        if (claimRun.returned && (claimRun.child.id !== childId || !ownSession(claimRun.session)
          || claimRun.session.header?.parentSession !== parentId || claimRun.session.header.origin !== 'subagent')) return
        const { nextStep, nextTurn } = claimRun.child.inbox
        if (serviceOf(ctx, 'agents').get(childId) !== undefined || nextStep.length !== 0 || nextTurn.length !== 0) return
      } catch { return }
      settle(failed.reason)
      return
    }
    if (record.runId === undefined) return
    if (record.turnEnd === undefined || record.activationEnd === undefined) return
    if (!(record.commitOrder > record.turnStartOrder)) return
    if (!(record.turnEnd.order > record.commitOrder)) return
    if (!(record.activationEnd.order > record.turnEnd.order)) return
    const { turnEnd, activationEnd } = record
    const stopReason = combinedStopReason(turnEnd.reason, activationEnd.stopReason)
    if (stopReason === undefined) return
    if (stopReason !== 'completed' && turnEnd.later && activationEnd.localEnd && !run.changed && turnEnd.later.stopReason === activationEnd.stopReason) {
      // An unreadable later turn must not pin the lock; retain the conservative combined outcome.
      void Promise.race([turnEnd.later.verified, evidenceDeadline()]).then(ok => {
        if (disposed) return
        settle(ok ? turnStopReason(turnEnd.reason) : stopReason, record)
      })
      return
    }
    settle(stopReason, record)
  }
  const onStart = info => {
    if (settled || disposed || run.requested || !isChildLifecycleEvent(info, childId)) return
    const previous = started && !claimRun.changed && activations.get(claimRun.runId)
    if (started) claimRun.changed = run.changed = true
    if (info.parentSessionId !== parentId || !isNonEmptyString(info.runId) || activations.has(info.runId)) return
    const activation = { runId: info.runId, startOrder: ++order, end: undefined }
    activations.set(info.runId, activation)
    while (activations.size > MAX_CONTINUATION_ACTIVATIONS) {
      const oldest = activations.keys().next().value
      if (oldest === undefined) break
      activations.delete(oldest)
    }
    openActivation = activation
    if (previous?.returned && previous.end?.localEnd?.stopReason === previous.returned.reason
      && info.local === true && info.provider === SPAWN_PROVIDER && info.runId.trim()) {
      try {
        const agents = serviceOf(ctx, 'agents')
        const child = agents.get(childId)
        const session = child?.session
        if (agents.get(parentId) === run.parent && run.parent.session === run.parentSession && child?.id === childId
          && session?.id === childId && session.header?.parentSession === parentId && session.header.origin === 'subagent') {
          claimRun = { runId: info.runId, child, session, returned: previous.returned }
        }
      } catch { /* No verified redelivery owner. */ }
    }
    if (!started) {
      started = true
      if (typeof onStarted === 'function') {
        try {
          onStarted(info)
        } catch {
        }
      }
    }
  }
  const onEnd = info => {
    if (settled || disposed || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId) || !isTerminalStopReason(info.stopReason)) return
    // An out-of-order end cannot consume the only valid end slot for the committed turn.
    if (run.requested && !commits.some(record => record.messageId === receiptId
      && record.runId === info.runId && record.turnEnd !== undefined)) return
    const activation = activations.get(info.runId)
    if (activation === undefined || activation.end !== undefined) return
    const local = info.runId === claimRun.runId && info.local === true && info.provider === SPAWN_PROVIDER
    activation.end = { stopReason: info.stopReason, order: ++order, localEnd: local ? info : undefined }
    if (openActivation === activation) openActivation = undefined
    for (const record of commits) {
      if (record.runId === activation.runId) {
        record.activationEnd = activation.end
      }
    }
    maybeSettle()
  }
  const fromParent = message => message?.role === 'user' && message.source?.kind === 'agent-message'
    && message.source.form === 'relay' && message.source.senderSessionId === parentId
  const onClaimed = payload => {
    const { agent, message, turn } = payload ?? {}
    if (!openTurn?.claims || turn !== openTurn.turn || agent !== claimRun.child || agent.id !== childId
      || agent.session !== claimRun.session || !fromParent(message) || !isNonEmptyString(message.id)
      || (claimRun.returned && !claimRun.returned.ids.includes(message.id))
      || (receiptId !== undefined && message.id !== receiptId)) return
    openTurn.claims.push(message.id)
    if (openTurn.claims.length > MAX_PENDING_MESSAGES) openTurn.claims.shift()
  }
  const onSessionEvent = (session, event) => {
    if (settled || disposed || !ownSession(session)) return
    if (event === null || typeof event !== 'object') return
    if (claimRun.child && session !== claimRun.child.session) {
      claimRun.changed = run.changed = true
      if (run.requested) return
    }
    const data = event.data
    if (event.type === 'turn/start') {
      if (run.turnStarted) run.multipleTurns = true
      run.turnStarted = true
      const turn = data?.turn
      if (!Number.isSafeInteger(turn) || turn < 0) {
        openTurn = undefined
        return
      }
      const bound = session === claimRun.session && openActivation?.runId === claimRun.runId && claimRun.runId !== undefined
      openTurn = {
        session, seq: event.seq,
        turn,
        runId: openActivation === undefined ? undefined : openActivation.runId,
        startOrder: ++order,
        committed: bound ? isCommittedSessionEvent(session, event) : undefined,
        claims: bound ? [] : undefined,
      }
      return
    }
    if (openTurn?.committed && session === openTurn.session && event.type === 'assistant/message') {
      observeAnswer(session, event, openTurn, openTurn.turn)
      return
    }
    // The host returns unopened claims for redelivery, but step/start consumes them before user/message.
    if (openTurn?.claims && event.type === 'step/start') {
      if (openTurn.claims.length && session === openTurn.session && data?.turn === openTurn.turn
        && Number.isSafeInteger(data.step) && data.step > 0 && event.seq > openTurn.seq) {
        openTurn.step = { ids: openTurn.claims, number: data.step, seq: event.seq, start: isCommittedSessionEvent(session, event) }
      }
      openTurn.claims = undefined
      return
    }
    if (openTurn?.step && event.type === 'step/end') {
      const step = openTurn.step
      if (session === openTurn.session && data?.turn === openTurn.turn && data.step === step.number && event.seq > step.seq) {
        step.end = isCommittedSessionEvent(session, event)
        step.endSeq = event.seq
      }
      return
    }
    if (event.type === 'turn/end') {
      const turn = data?.turn
      if (openTurn === undefined || !Number.isSafeInteger(turn) || openTurn.turn !== turn) {
        run.multipleTurns = true
        return
      }
      const closing = openTurn
      openTurn = undefined
      const end = { reason: { kind: data?.reason?.kind, cause: data?.reason?.reason?.kind }, order: ++order }
      if (closing.committed && openActivation?.runId === closing.runId
        && session === closing.session && session === claimRun.child.session && Number.isSafeInteger(event.seq) && event.seq > closing.seq) {
        if (closing.claims?.length && end.reason.kind === 'blocked') openActivation.blockedClaims = closing.claims
        const step = closing.step
        const failedTurn = end.reason.kind === 'error' || end.reason.kind === 'aborted'
        if (failedTurn && closing.claims?.length) {
          try {
            const queue = claimRun.child.inbox.nextTurn
            const ids = closing.claims.filter(id => queue.some(message => message.id === id))
            if (ids.length) openActivation.returned = { ids, reason: end.reason.kind,
              verified: Promise.all([claimRun.returned?.verified ?? true, closing.committed, isCommittedSessionEvent(session, event)])
                .then(proofs => proofs.every(Boolean)) }
          } catch { /* An unreadable inbox cannot prove a return. */ }
        }
        if (failedTurn && step?.ids.length && step.end && event.seq > step.endSeq) {
          const failed = { ids: step.ids, reason: end.reason.kind }
          openActivation.failedClaim = failed
          void Promise.all([claimRun.returned?.verified ?? true, closing.committed, step.start, step.end, isCommittedSessionEvent(session, event)]).then(proofs => {
            failed.verified = proofs.every(Boolean)
            maybeSettle()
          })
        }
      }
      for (const record of commits) {
        if (record.runId === closing.runId && record.turnEnd?.committed && closing.committed && session === closing.session
          && turn > record.turn && closing.seq > record.turnEnd.seq && event.seq > closing.seq) {
          const verified = Promise.all([record.turnEnd.committed, closing.committed, isCommittedSessionEvent(session, event)])
            .then(proofs => proofs.every(Boolean))
          record.turnEnd.later = { stopReason: turnStopReason(end.reason), verified }
        }
        if (record.runId === closing.runId && record.turn === closing.turn
          && record.turnStartOrder === closing.startOrder && record.turnEnd === undefined) {
          record.turnEnd = end
          if (closing.session !== session || session !== run.child?.session || !record.committed
            || !Number.isSafeInteger(event.seq) || event.seq <= record.seq) continue
          const facts = turnFailureFacts(data?.reason)
          const failureClass = facts && classifyFailure(facts)
          if (failureClass === undefined && !(end.reason.kind === 'completed' && record.parentReceipt)) continue
          const committed = Promise.all([closing.committed, record.committed, isCommittedSessionEvent(session, event)])
            .then(proofs => proofs.every(Boolean))
          if (failureClass !== undefined) record.turnEnd = { ...end, failure: committed.then(ok => ok ? failureClass : undefined) }
          else {
            // Only the answer between this receipt and its own turn end can establish delivery.
            const answer = closing.answer
            const proof = { ...end, seq: event.seq, committed,
              answer: answer?.seq > record.seq && answer.seq < event.seq ? answer : undefined }
            record.turnEnd = proof
            void committed.then(ok => { proof.verified = ok }, () => {})
          }
        }
      }
      maybeSettle()
      return
    }
    if (event.type !== 'user/message' || openTurn === undefined) return
    if (data?.turn !== undefined && data.turn !== openTurn.turn) {
      claimRun.changed = run.changed = true
      return
    }
    const matched = session === openTurn.session && Number.isSafeInteger(event.seq) && event.seq > openTurn.seq
    if (!matched) claimRun.changed = run.changed = true
    const id = data?.id
    if (openTurn.claims) openTurn.claims = openTurn.claims.filter(claim => claim !== id)
    if (openTurn.step) openTurn.step.ids = openTurn.step.ids.filter(claim => claim !== id)
    if (!isNonEmptyString(id) || (receiptId !== undefined && id !== receiptId)) return
    if (commits.some(record => record.messageId === id)) return
    commits.push({
      messageId: id,
      turn: openTurn.turn,
      runId: openTurn.runId,
      turnStartOrder: openTurn.startOrder,
      commitOrder: ++order,
      seq: event.seq,
      committed: matched && openTurn.committed ? isCommittedSessionEvent(session, event) : undefined,
      parentReceipt: fromParent(data),
      turnEnd: undefined,
      activationEnd: undefined,
    })
    while (commits.length > MAX_PENDING_MESSAGES) commits.shift()
    maybeSettle()
  }
  const bindReceipt = messageId => {
    if (settled || disposed || !isNonEmptyString(messageId)) return
    if (receiptId !== undefined && receiptId !== messageId) return
    receiptId = messageId
    commits = commits.filter(record => record.messageId === receiptId)
    maybeSettle()
  }

  try {
    for (const [name, listener] of [
      ['subagent/start', onStart],
      ['subagent/end', onEnd],
      ['agent/inbox/claimed', onClaimed],
      ['session/event', onSessionEvent],
    ]) {
      const disposer = ctx.on(name, listener)
      if (typeof disposer === 'function') disposers.push(disposer)
    }
  } catch (error) {
    dispose()
    return { error }
  }
  return {
    bindReceipt,
    dispose,
    currentTurn() {
      if (disposed || !receiptId || !openTurn || !openActivation) return undefined
      return commits.some(entry => entry.messageId === receiptId && entry.runId === openActivation.runId
        && entry.turnStartOrder === openTurn.startOrder) ? openTurn : undefined
    },
    get settled() {
      return settled
    },
    get started() {
      return started
    },
  }
}
