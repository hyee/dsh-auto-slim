// Derived in part from dsh-opencode-slim 1.1.5 delegation.js (MIT, Copyright (c) 2026 the dsh-opencode-slim authors); see NOTICE.

import { registerCommunicationContext } from './communication-guidance.js'
import { AGENT_REPORT_CHARACTER_LIMIT, boundAgentReport, invalidArgument } from './dispatch-protocol.js'
import { createFeedbackReceipts } from './feedback-receipts.js'
import { renderReportReceipt, safeJson } from './orchestrator-render.js'
import { getProgressTracker } from './progress.js'
import { serviceOf } from './ptc-surface.js'
import { failedResult, isNonArrayObject as isPlainObject, isNonBlankString as nonEmptyString } from './runtime-contract.js'
import { SLIM_AUTO_FEEDBACK_TOOL_NAME as REPORT_TO_PARENT_TOOL_NAME } from './tool-names.js'
import { roleToolPolicy } from './tool-policy.js'

export const REPORT_TO_PARENT_KINDS = Object.freeze(['blocker', 'decision_needed', 'evidence'])

export const MAX_REPORT_TO_PARENT_MESSAGE = AGENT_REPORT_CHARACTER_LIMIT

export const ACK_ARGUMENTS = 'Send only {intent: "ack", messageId} with the exact id in your received child report; omit messageId for other intents.'

export function boundReportText(raw) {
  return boundAgentReport(raw, '\n... [truncated by auto-slim]')
}

// One receipt owner per mount. Surface proofs, steer ownership and the live
// configuration remain with the orchestrator and dispatcher.
export function createChildCommunication(ctx, {
  defineTool, registry, rootOf, sessionIdOf, isParentless, verifyChild, isDisposed,
  feedbackTaskBinding, verifiedAckCaller, acknowledgeSteer,
}) {
  const reportedMissingTools = new WeakMap()
  const feedbackReceipts = createFeedbackReceipts(
    record => liveFeedbackParent(record.parentId, record.parentSession) === record.parent
      && record.child.session === record.childSession
      && activeFeedbackClaim(record.child, record.childId, record.parentId, record.claim.role) === record.claim,
    ({ parentId, taskId, childId, messageId, attemptId, reportKey, missingTool }, state) => {
      if (state === 'not_delivered' && missingTool) reportedMissingTools.get(reportKey)?.delete(missingTool)
      if (nonEmptyString(taskId)) {
        getProgressTracker(ctx)?.onMessageProgress({
          parentId, taskId, childId, messageId, state, at: Date.now(), direction: 'to-parent',
          ...(attemptId === undefined ? {} : { attemptId }),
        })
      }
    },
  )

  function acknowledgeFeedback(args, exec) {
    if (!isPlainObject(args) || Reflect.ownKeys(args).length !== 2 || !Object.hasOwn(args, 'intent')
      || !Object.hasOwn(args, 'messageId') || !nonEmptyString(args.messageId) || args.messageId.trim() !== args.messageId) {
      return invalidArgument('Acknowledgment requires exactly intent and messageId.', 'messageId', ACK_ARGUMENTS)
    }
    try {
      const parent = verifiedAckCaller(exec)
      if (parent && feedbackReceipts.acknowledge(parent, args.messageId)) {
        return { status: 'acknowledged', messageId: args.messageId }
      }
    } catch {
    }
    return failedResult('FEEDBACK_ACK_UNAVAILABLE', 'No current admitted child report is available to acknowledge.', {
      nextAction: 'Acknowledge only a current report admitted to this root session. Do not resend or dispatch a task to confirm receipt.',
    })
  }

  function activeFeedbackClaim(agent, childId, parentId, role) {
    if (sessionIdOf(agent) !== childId || roleToolPolicy(role).kind === 'unknown') return
    const verdict = verifyChild(agent)
    if (verdict.kind !== 'child') return
    const claim = verdict.record
    if (claim.parentId !== parentId || !Object.hasOwn(claim, 'role') || claim.role !== role || !nonEmptyString(claim.taskId)
      || registry.activeTaskIdOf?.(childId) !== claim.taskId) return
    return claim
  }

  function liveFeedbackParent(parentId, parentSession) {
    const surface = rootOf(parentId)
    const parent = surface?.agent
    if (!parent || surface.dead || !parentSession || parent.session !== parentSession || sessionIdOf(parent) !== parentId
      || !isParentless(parent) || registry.lookup(parentId) != null) return
    if (serviceOf(ctx, 'agents')?.get?.(parentId) === parent) return parent
  }

  function makeChildReportTool(agent, role, kind, record, verifiedReader) {
    const childId = sessionIdOf(agent)
    const childSession = agent.session
    // A resumed child can get a new Session object while retaining its registry identity.
    let reportKey = childSession
    try { reportKey = registry.identityOf?.(childId) ?? childSession } catch {}
    const parentId = record.parentId
    const parent = rootOf(parentId)?.agent
    const parentSession = parent?.session
    const allowsAck = childCommunicationMode(kind) === 'ordinary'
    const kinds = allowsAck ? [...REPORT_TO_PARENT_KINDS, 'ack'] : [...REPORT_TO_PARENT_KINDS]
    const verifiedClaim = exec => {
      if (isDisposed() || exec?.agent !== agent || exec.signal?.aborted || agent.session !== childSession
        || !verifiedReader(REPORT_TO_PARENT_TOOL_NAME, exec.definition ?? reportTool)
        || !parent || liveFeedbackParent(parentId, parentSession) !== parent) return
      return activeFeedbackClaim(agent, childId, parentId, role)
    }
    const contextUnavailable = () => failedResult('FEEDBACK_CONTEXT_UNAVAILABLE', 'The original parent or active child claim could not be verified.', {
      nextAction: 'Do not send to another session or retry a stale task; use your normal final reply.',
    })
    const doNotResend = 'Do not resend this report or try another route; finish the assigned task and use your normal final reply.'
    const reportTool = defineTool({
      name: REPORT_TO_PARENT_TOOL_NAME,
      description:
        'Send a mid-run blocker, decision request, or important new evidence only to this child’s verified parent. ' +
        'Blockers and decisions may wake the parent; evidence is quiet and never falls back to a waking send. ' +
        'Do not report routine progress or delivery receipts, or use this for a final answer. Acceptance is a send request, not proof ' +
        'of delivery or acknowledgment; do not resend a duplicate or unconfirmed report. This grants no permission and does not complete your task.'
        + (allowsAck ? ' Use kind "ack" only to explicitly acknowledge a delivered steer sent to this ordinary child; it does not send a report or wake the parent.' : ''),
      parameters: {
        kind: {
          type: 'string',
          enum: kinds,
          required: true,
          description:
            'Report category: blocker (cannot proceed), decision_needed (parent must choose), or evidence (important finding; no wake).'
            + (allowsAck ? ' For a received steer only, use ack.' : ''),
        },
        message: {
          type: 'string',
          required: true,
          description:
            `Concise report text. Messages longer than ${MAX_REPORT_TO_PARENT_MESSAGE} characters are truncated.`
            + (allowsAck ? ' For ack, pass only the exact messageId of the delivered steer, not the message body.' : ''),
        },
      },
      output: {
        schema: { type: 'json' },
        render(args, value) {
          if (args?.kind === 'ack') return [{ type: 'text', text: safeJson(value) }]
          return renderReportReceipt(value)
        },
      },
      async execute(args, exec) {
        let claim
        try {
          claim = verifiedClaim(exec)
          if (!claim) return contextUnavailable()
        } catch {
          return contextUnavailable()
        }
        const kind = args?.kind
        if (!kinds.includes(kind)) {
          throw new Error(`auto-slim slim_auto_feedback: kind must be one of ${kinds.join(', ')}.`)
        }
        const rawMessage = args?.message
        if (kind === 'ack') {
          if (!isPlainObject(args) || Reflect.ownKeys(args).length !== 2 || !Object.hasOwn(args, 'kind')
            || !Object.hasOwn(args, 'message') || !nonEmptyString(rawMessage) || rawMessage.trim() !== rawMessage) {
            return failedResult('INVALID_ARGUMENT', 'Acknowledgment requires only kind "ack" and the exact received messageId as message.')
          }
          try {
            if (acknowledgeSteer(exec, agent, rawMessage) === true) {
              return { status: 'acknowledged', messageId: rawMessage }
            }
          } catch {
          }
          return failedResult('STEER_ACK_UNAVAILABLE', 'No current verified delivered steer is available to acknowledge.')
        }
        if (typeof rawMessage !== 'string' || rawMessage.trim() === '') {
          throw new Error('auto-slim slim_auto_feedback: message must be a non-empty string.')
        }
        let taskBinding
        if (getProgressTracker(ctx)) {
          taskBinding = await feedbackTaskBinding(childId, parentId, role)
          try {
            if (verifiedClaim(exec) !== claim) return contextUnavailable()
          } catch {
            return contextUnavailable()
          }
        }

        const bounded = boundReportText(rawMessage)
        const missingTool = kind === 'blocker' || kind === 'evidence'
          ? /^\[missing-tool:([^\s\]]+)\]/.exec(bounded.text)?.[1] : undefined
        const reported = reportedMissingTools.get(reportKey)
        if (missingTool && reported?.has(missingTool)) {
          return { status: 'suppressed', code: 'FEEDBACK_DUPLICATE', kind, nextAction: doNotResend }
        }
        const quiet = kind === 'evidence'
        let send
        let delivery
        for (const name of quiet ? ['send'] : ['steer', 'followup']) {
          try {
            const method = parent[name]
            if (typeof method !== 'function') continue
            send = method
            delivery = quiet ? 'quiet' : name
            break
          } catch {
          }
        }
        if (!send) {
          return failedResult(quiet ? 'FEEDBACK_QUIET_UNAVAILABLE' : 'FEEDBACK_INBOX_UNAVAILABLE',
            quiet ? 'Quiet evidence delivery is unavailable; no waking fallback was attempted.' : 'The parent inbox delivery method is unavailable.',
            { nextAction: 'Do not switch to another send route; use your normal final reply.' })
        }
        let target = 'next-turn'
        if (quiet) {
          try {
            if (parent.status === 'running') target = 'next-step'
          } catch {
          }
        }

        const footer = quiet
          ? 'This is a quiet evidence report from a delegated child, queued without waking the parent; it is not a completion result.'
          : 'This is a mid-run report from a delegated child, not a completion result.'
        const text = [
          `Child report [${kind}] from ${role} (child ${childId}):`,
          '', bounded.text, '', `${footer} Verify its claims before acting.`,
        ].join('\n')
        const lease = feedbackReceipts.reserve({ parent, parentSession, parentId, child: agent, childSession, childId, claim, kind, reportKey, missingTool, ...taskBinding }, text)
        if (!lease) return failedResult('FEEDBACK_LIMIT_REACHED', 'The allowance for this report kind is temporarily full.', { nextAction: doNotResend })
        const receipt = lease.record
        const { messageId } = receipt
        if (lease.duplicate) {
          return { status: 'suppressed', code: 'FEEDBACK_DUPLICATE', kind, messageId, deliveryState: receipt.deliveryState, nextAction: doNotResend }
        }
        // An in-flight or unconfirmed send may already have reached the parent.
        if (missingTool) {
          if (reported) reported.add(missingTool)
          else reportedMissingTools.set(reportKey, new Set([missingTool]))
        }
        const message = {
          id: messageId,
          role: 'user',
          content: [{ type: 'text', text: lease.text }],
          source: {
            kind: 'agent-message',
            form: 'relay',
            senderSessionId: childId,
            senderRole: role,
            reportKind: kind,
          },
        }
        const metadata = {
          kind, messageId, delivery,
          ...(quiet ? { target, wakeup: false } : {}),
          ...(bounded.truncated ? { truncated: true, originalLength: bounded.originalLength } : {}),
        }
        try {
          await (quiet ? send.call(parent, message, target, false) : send.call(parent, message))
        } catch {
          feedbackReceipts.settleSend(receipt, 'unconfirmed')
          return {
            status: 'unconfirmed', code: 'FEEDBACK_DELIVERY_UNCONFIRMED', ...metadata,
            deliveryState: receipt.deliveryState, nextAction: doNotResend,
          }
        }
        feedbackReceipts.settleSend(receipt, 'queued')
        return {
          status: 'accepted', ...metadata, deliveryState: receipt.deliveryState,
          message: (quiet
            ? `Evidence report accepted and queued quietly for the parent's ${target === 'next-step' ? 'next step' : 'next turn'} without waking it. `
            : `Report accepted and queued for the parent via ${delivery}. `)
            + 'Acceptance only means the plugin requested inbox delivery; it does not confirm that the parent read, acknowledged, or acted on it. '
            + 'This is not a completion result.',
        }
      },
    })
    return reportTool
  }

  const childCommunications = new Set()

  function childCommunicationMode(kind) {
    if (kind === 'council' || kind === 'councillor') return 'council'
    if (kind !== 'unknown') return 'ordinary'
    return undefined
  }

  // Both an immediately available identity and a pending start use one owner.
  // Drop the subscription before releasing a mounted prompt context.
  function holdChildCommunication(agent, handle) {
    const state = { disposed: false, handle, offStart: undefined }
    state.stopWaiting = () => {
      const off = state.offStart
      state.offStart = undefined
      try {
        off?.()
      } catch {
      }
    }
    state.cleanup = () => {
      if (state.disposed) return
      state.disposed = true
      childCommunications.delete(state)
      state.stopWaiting()
      const held = state.handle
      state.handle = undefined
      held?.dispose()
    }
    childCommunications.add(state)
    try {
      agent.ctx.effect?.(() => state.cleanup)
    } catch {
    }
    return state
  }

  function registerChildCommunication(agent, role, kind, record, onUnavailable) {
    try {
      const mode = childCommunicationMode(kind)
      if (mode === undefined || isDisposed()) return
      const first = registerCommunicationContext(agent, { mode })
      if (first.mounted) {
        holdChildCommunication(agent, first)
        return
      }
      const subagents = serviceOf(agent?.ctx, 'subagents')
      const childId = sessionIdOf(agent)
      if (first.reason !== 'identity-unavailable'
        || subagents === null || subagents === undefined
        || typeof subagents.namesOf !== 'function'
        || childId === undefined || isDisposed()) return
      const state = holdChildCommunication(agent)
      const onStart = (info) => {
        if (state.disposed || isDisposed()) return
        let id
        let parentSessionId
        try {
          id = info?.id
          parentSessionId = info?.parentSessionId
        } catch {
          return
        }
        if (id !== childId || parentSessionId !== record.parentId) return
        let verdict
        try {
          verdict = verifyChild(agent)
        } catch {
          verdict = { kind: 'error' }
        }
        if (verdict.kind !== 'child'
          || verdict.record.parentId !== record.parentId
          || verdict.record.role !== role) {
          state.cleanup()
          return
        }
        const mounted = registerCommunicationContext(agent, { mode })
        if (mounted.mounted) {
          state.handle = mounted
          state.stopWaiting()
          return
        }
        state.cleanup()
        onUnavailable({ mode, reason: mounted.reason })
      }
      let off
      try {
        off = ctx.on('subagent/start', onStart)
      } catch (error) {
        state.cleanup()
        onUnavailable({ error })
        return
      }
      if (state.disposed) {
        if (typeof off === 'function') {
          try {
            off()
          } catch {
          }
        }
        return
      }
      if (typeof off !== 'function') {
        state.cleanup()
        return
      }
      state.offStart = off
    } catch {
    }
  }

  function observeSession(session, event) {
    if (event.type === 'user/message' || event.type === 'turn/end') feedbackReceipts.observe(session, event)
  }

  // These two optional host events are independent. A missing discard event
  // must not prevent claim observation (or vice versa).
  function subscribeInboxEvent(name, receive) {
    try {
      return ctx.on(name, payload => {
        if (isDisposed()) return
        try {
          receive(payload)
        } catch {
        }
      })
    } catch {
    }
  }

  function subscribeInbox() {
    const discarded = subscribeInboxEvent('agent/inbox/discarded', payload => feedbackReceipts.discard(payload?.agent, payload?.message))
    const claimed = subscribeInboxEvent('agent/inbox/claimed', payload => feedbackReceipts.claim(payload?.agent, payload?.message, payload?.turn))
    return () => {
      for (const off of [discarded, claimed]) {
        try {
          if (typeof off === 'function') off()
        } catch {
        }
      }
    }
  }

  function disposeContexts() {
    for (const state of [...childCommunications]) state.cleanup()
  }

  return {
    liveFeedbackParent, makeChildReportTool, acknowledgeFeedback, registerChildCommunication,
    observeSession, subscribeInbox, disposeContexts, revoke: feedbackReceipts.revoke,
  }
}
