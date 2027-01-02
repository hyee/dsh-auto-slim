
import { serviceOf } from './ptc-surface.js'
import { bindRunningTaskReview } from './running-task-review.js'
import {
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_FEEDBACK_TOOL_NAME,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
} from './tool-names.js'

export const COMMUNICATION_MODES = Object.freeze({
  PARENT: 'parent',
  ORDINARY: 'ordinary',
  COUNCIL: 'council',
})

export const COMMUNICATION_ROUTES = Object.freeze({
  NATIVE: 'native',
  PTC: 'ptc',
  NATIVE_SIMPLE: 'native-simple',
  PTC_SIMPLE: 'ptc-simple',
  UNAVAILABLE: 'unavailable',
})

const CONTEXT_NAME = 'subagent:identity'
const CONTEXT_ORDER_NAME = 'SUBAGENT_DELEGATION'
const ROOT_AGENT_LABEL = 'lead'

const PARENT_SEND_LINE = 'Use send_message({ agent: "<agent-name>", message: "..." }) only for host-native or unowned agents, subject to the host tools, permissions, and guards.'
const PARENT_OWNED_PREFIX = 'Agents dispatched by dsh-auto-slim are plugin-owned: the ownership guard blocks send_message to them; do not use it for them or guess another direct route. '
export const PTC_RESULT_CALL = `inspect(await tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}({intent: "result", taskId}))`
export const PTC_RESULT_GUIDANCE = `Inspect the whole result directly: ${PTC_RESULT_CALL}. Do not destructure text; the JSON value contains only metadata.`
const FIRST_DISPATCH = 'For a new task, prefer the verified first-dispatch entry identified by the current delegation guidance; if it lists only the orchestrator, use it.'
const SIMPLE_DISPATCH = 'only for new ordinary delegations with role, a complete prompt, and scope for write-capable roles. For follow-ups, use only an entry separately verified for this step; do not guess.'
const FOLLOW_UP = 'To append to a running child or continue an idle one, pass childId plus the matching role and prompt. Pass role and a complete prompt for a new delegation, plus scope for a write task. '
  + 'For new ordinary tasks, omit unused keys entirely, especially childId and pipeline; never use empty placeholders. Follow any returned field and nextAction before another call; do not resend the same invalid arguments or turn an explicit append or continuation into a new delegation. '
  + 'For a truncated background notice, read the original answer without a new model call using only {intent: "result", taskId}. Continue with offset: nextOffset only when nextOffset is present. A model output limit means no further text was generated. '
  + 'To cancel an unneeded running ordinary child, use only {intent: "cancel", childId, role} on this follow-up entry. Do not cancel by role alone, send_message, task-board changes or ending a wait. '
  + 'A pending cancellation is a request, not termination. Wait for verified settlement; never roll back or re-dispatch cancelled work. Running-task snapshots are automatic; do not poll. Silence is not a failure. '
  + 'Do not retry automatically from a failure class or ambiguous delivery. Before any authorized continuation, verify settlement and lock release, and rule out residual writes, side effects and duplicate execution. Never bypass permission denial.'
const PARENT_ROUTE_LINES = Object.freeze({
  native: `For follow-ups, use the native ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool. ${FIRST_DISPATCH} ${FOLLOW_UP}`,
  ptc: `For follow-ups, inside run_code, call tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}; do not invoke an outer ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool directly. ${FIRST_DISPATCH} ${FOLLOW_UP} ${PTC_RESULT_GUIDANCE}`,
  'native-simple': `Use the verified native ${SLIM_AUTO_DELEGATE_TOOL_NAME} tool ${SIMPLE_DISPATCH}`,
  'ptc-simple': `Use the verified tools.${SLIM_AUTO_DELEGATE_TOOL_NAME} binding inside run_code (never as an outer tool) ${SIMPLE_DISPATCH}`,
  unavailable: `No delegation entry is verified for this step: do not call or guess a ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} route; report the limitation instead.`,
  unspecified: `Use only the delegation entry verified by the current delegation guidance (the native ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool or, inside run_code, its verified tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} binding); do not guess a route. ${FOLLOW_UP}`,
})
const PARENT_LIST_LINE = 'Use list_agents({}) to find your collaborator agents and their names.'

const FEEDBACK_GUIDANCE = 'Mid-run, use ' + SLIM_AUTO_FEEDBACK_TOOL_NAME + ' only when appropriate for a real blocker, decision_needed, or important new evidence. Pass only kind and a concise message; there is no target argument. Acceptance only means queued, not read or complete; it does not replace your final response and grants no permission.'

const ORDINARY_GUIDANCE = [
  'Your final response is normally returned to the delegating agent by the host; do not also send it with send_message.',
  FEEDBACK_GUIDANCE,
  'If your verified slim_auto_feedback tool offers ack and a delivered next-step steer provides a messageId, acknowledge explicitly with only {kind: "ack", message: "<exact messageId>"}. This does not send a report or wake the parent; never use a queued receipt or the message body.',
  'Do not use send_message for parent feedback or to contact another Auto Slim child, including a sibling. Ask your verified parent to coordinate scope and dependencies using ' + SLIM_AUTO_FEEDBACK_TOOL_NAME + ' with kind decision_needed.',
].join('\n')

const COUNCIL_GUIDANCE = [
  'Follow your council prompt. Your final response is the seat or synthesis result collected by the host. Do not send results through feedback.',
  FEEDBACK_GUIDANCE,
  'Feedback goes only to your verified root parent session. Do not use send_message or contact other seats. Never disclose other seats’ identities or work in feedback, or ask the parent to act as a seat.',
].join('\n')

const disposeNothing = () => {}

function notMounted(reason) {
  return Object.freeze({ mounted: false, reason, dispose: disposeNothing })
}

function parentGuidance(route) {
  const key = Object.hasOwn(PARENT_ROUTE_LINES, route) ? route : 'unavailable'
  return [PARENT_SEND_LINE, PARENT_OWNED_PREFIX + PARENT_ROUTE_LINES[key], PARENT_LIST_LINE].join('\n')
}

const verifiedRoutes = new Set(Object.values(COMMUNICATION_ROUTES))

function routeReader(route) {
  if (route === undefined) return () => 'unspecified'
  if (typeof route === 'string') {
    if (verifiedRoutes.has(route)) return () => route
    return undefined
  }
  if (typeof route === 'function') {
    return () => {
      try {
        const value = route()
        return verifiedRoutes.has(value) ? value : 'unavailable'
      } catch {
        return 'unavailable'
      }
    }
  }
  return undefined
}

export function registerCommunicationContext(agent, options = {}) {
  try {
    if (agent === null || typeof agent !== 'object' || agent.ctx === null || typeof agent.ctx !== 'object') {
      return notMounted('invalid-agent')
    }
    if (options === null || typeof options !== 'object') return notMounted('invalid-options')
    const mode = options.mode
    if (mode !== 'parent' && mode !== 'ordinary' && mode !== 'council') return notMounted('invalid-mode')

    let readRoute
    if (mode === 'parent') {
      readRoute = routeReader(options.route)
      if (readRoute === undefined) return notMounted('invalid-route')
    }

    const systemPrompt = serviceOf(agent.ctx, 'systemPrompt')
    if (systemPrompt === null || systemPrompt === undefined
      || typeof systemPrompt.context !== 'function'
      || typeof systemPrompt.getContextOrder !== 'function') {
      return notMounted('unsupported-system-prompt')
    }
    let order
    try {
      order = systemPrompt.getContextOrder(CONTEXT_ORDER_NAME)
    } catch {
      return notMounted('unsupported-system-prompt')
    }
    if (typeof order !== 'number' || !Number.isFinite(order)) return notMounted('unsupported-system-prompt')

    const subagents = serviceOf(agent.ctx, 'subagents')
    if (subagents === null || subagents === undefined || typeof subagents.namesOf !== 'function') {
      return notMounted('identity-unavailable')
    }
    let names
    try {
      names = subagents.namesOf(agent)
    } catch {
      return notMounted('identity-unavailable')
    }
    if (names === null || typeof names !== 'object'
      || typeof names.self !== 'string' || names.self.length === 0) {
      return notMounted('identity-unavailable')
    }
    const hasParent = names.parent !== undefined
    if (mode === 'parent') {
      if (hasParent) return notMounted('identity-mismatch')
    } else if (!hasParent || typeof names.parent !== 'string' || names.parent.length === 0) {
      return notMounted('identity-mismatch')
    }

    let identity
    try {
      const self = JSON.stringify(names.self)
      if (mode === 'parent') {
        identity = `You are the root agent. Your name is ${self}.`
      } else {
        const parent = JSON.stringify(names.parent)
        identity = `You are a subagent delegated by agent ${parent}.\nYour name is ${self}.\nThe root agent of your collaboration tree is ${JSON.stringify(ROOT_AGENT_LABEL)}.`
      }
    } catch {
      return notMounted('identity-unavailable')
    }

    const text = () => {
      const guidance = mode === 'parent'
        ? parentGuidance(readRoute())
        : mode === 'ordinary' ? ORDINARY_GUIDANCE : COUNCIL_GUIDANCE
      return `${identity}\n\n${guidance}`
    }

    let lift
    try {
      lift = systemPrompt.context({
        name: CONTEXT_NAME,
        order,
        required: true,
        interpolate: false,
        text,
      })
    } catch {
      return notMounted('registration-failed')
    }
    if (typeof lift !== 'function') {
      try {
        if (typeof lift?.dispose === 'function') lift.dispose()
      } catch {
      }
      return notMounted('registration-failed')
    }
    const unbind = mode === 'parent' && typeof options.runningTaskReview === 'function'
      ? bindRunningTaskReview(agent, readRoute, options.runningTaskReview)
      : undefined
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      unbind?.()
      try {
        lift()
      } catch {
      }
    }
    return Object.freeze({ mounted: true, dispose })
  } catch {
    return notMounted('registration-failed')
  }
}
