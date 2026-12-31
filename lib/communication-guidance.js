
import { serviceOf } from './ptc-surface.js'
import {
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

const PARENT_SEND_LINE = 'To message other agents, send_message({ agent: "<agent-name>", message: "..." }) remains available only for host-native or unowned agents, subject to the host tools, permissions, and guards.'
const PARENT_OWNED_PREFIX = 'Agents dispatched by dsh-auto-slim are plugin-owned: its ownership guard blocks send_message to them, so do not use it for them or guess another direct route. '
const COMPLETE_ARGS = 'with complete arguments (childId plus the matching role and prompt to append to a running child or continue an idle one; role and a complete prompt for a new delegation)'
export const PTC_RESULT_CALL = `inspect(await tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}({intent: "result", taskId}))`
export const PTC_RESULT_GUIDANCE = `Inspect the whole result directly: ${PTC_RESULT_CALL}. Do not destructure text; the JSON value contains only metadata.`
const FOLLOW_UP = 'For a new ordinary delegation, omit unused keys entirely, especially childId and pipeline; never fill them with empty placeholders. Include scope for a write task. Follow any returned field and nextAction before another call; do not resend the same invalid arguments or turn an explicit append or continuation into a new delegation. '
  + 'For a truncated background notice, read the original answer without a new model call using only {intent: "result", taskId}. Continue with offset: nextOffset only when nextOffset is present. A model output limit means no further text was generated. '
  + 'When a specific running ordinary child is no longer needed, use only {intent: "cancel", childId, role} on this follow-up entry. No extra keys. Do not cancel by role, send_message, changing a task board or ending a wait. '
  + 'A pending cancellation is a request, not termination. Wait for verified settlement; never roll back or re-dispatch cancelled work. Long silence is a reminder only, not a failure. '
  + 'Do not retry automatically from a failure class or ambiguous delivery. Before any authorized continuation, verify settlement and lock release, and rule out residual writes, side effects and duplicate execution. Never bypass permission denial.'
const PARENT_ROUTE_LINES = Object.freeze({
  native: PARENT_OWNED_PREFIX + `For follow-ups, use the native ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool. For a new task, prefer the verified first-dispatch entry identified by the current delegation guidance; if it names only ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}, use it ${COMPLETE_ARGS}. ${FOLLOW_UP}`,
  ptc: PARENT_OWNED_PREFIX + `For follow-ups, inside run_code, call tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}; do not invoke an outer ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool directly. For a new task, prefer the verified first-dispatch binding identified by the current delegation guidance; if it names only tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}, use it ${COMPLETE_ARGS}. ${FOLLOW_UP} ${PTC_RESULT_GUIDANCE}`,
  'native-simple': PARENT_OWNED_PREFIX + 'For an ordinary first dispatch, use the verified native slim_auto_delegate tool with role, a complete prompt, and scope for write-capable roles. No follow-up entry is verified in the current step; do not guess one.',
  'ptc-simple': PARENT_OWNED_PREFIX + 'For an ordinary first dispatch, use the verified tools.slim_auto_delegate binding inside run_code, with role, a complete prompt, and scope for write-capable roles. Do not call it as an outer tool. No follow-up binding is verified in the current step; do not guess one.',
  unavailable: PARENT_OWNED_PREFIX + `No delegation entry is verified for this step: do not call or guess a ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} route; report the limitation instead.`,
  unspecified: PARENT_OWNED_PREFIX + `Use only the delegation entry verified by the current delegation guidance (the native ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool or, inside run_code, its verified tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} binding); do not guess a route, and pass complete arguments (childId plus the matching role and prompt to append to a running child or continue an idle one; role and a complete prompt for a new delegation). ${FOLLOW_UP}`,
})
const PARENT_LIST_LINE = 'Use list_agents({}) to find your collaborator agents and their names.'

const FEEDBACK_GUIDANCE = 'To send a mid-run report, use ' + SLIM_AUTO_FEEDBACK_TOOL_NAME + ' only when appropriate for a real blocker, decision_needed, or important new evidence (pass only kind and a concise message; there is no target argument). Acceptance only means queued, not read or complete; it does not replace your final response and grants no permission.'

const ORDINARY_GUIDANCE = [
  'Your final response is normally returned to the delegating agent by the host; do not also send it with send_message.',
  FEEDBACK_GUIDANCE,
  'If your verified slim_auto_feedback tool offers ack and a delivered next-step steer provides a messageId, acknowledge explicitly with only {kind: "ack", message: "<exact messageId>"}. This does not send a report or wake the parent; never use a queued receipt or the message body.',
  'Do not use send_message for parent feedback, your final result, or to contact another Auto Slim child, including a sibling. Ask your verified parent to coordinate scope and dependencies using ' + SLIM_AUTO_FEEDBACK_TOOL_NAME + ' with kind decision_needed.',
].join('\n')

const COUNCIL_GUIDANCE = [
  'Your final response is the seat or synthesis result collected by the host; return it normally and do not also send it with send_message.',
  FEEDBACK_GUIDANCE,
  'Feedback goes only to your verified root parent session. Do not use send_message or contact other seats. Never disclose other seats’ identities or work in feedback, or ask the parent to act as a seat.',
  'Do not send results through feedback; follow your council prompt and return your result in your final response.',
].join('\n')

const disposeNothing = () => {}

function notMounted(reason) {
  return Object.freeze({ mounted: false, reason, dispose: disposeNothing })
}

function parentGuidance(route, options) {
  const key = Object.hasOwn(PARENT_ROUTE_LINES, route) ? route : 'unavailable'
  const lines = [PARENT_SEND_LINE, PARENT_ROUTE_LINES[key], PARENT_LIST_LINE]
  if (key === 'native' || key === 'ptc') {
    try {
      const review = options.runningTaskReview?.()
      if (typeof review === 'string' && review.trim()) lines.push(review)
    } catch {
    }
  }
  return lines.join('\n')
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
        ? parentGuidance(readRoute(), options)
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
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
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
