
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
const COMPLETE_ARGS = 'with complete arguments (childId plus the matching role and prompt for an existing child; role and a complete prompt for a new delegation)'
const FOLLOW_UP = 'For a new ordinary delegation, omit unused keys entirely, especially childId and pipeline; never fill them with empty placeholders. Include scope for a write task. Follow any returned field and nextAction before another call; do not resend the same invalid arguments or turn an explicit append or continuation into a new delegation.'
const PARENT_ROUTE_LINES = Object.freeze({
  native: PARENT_OWNED_PREFIX + `For follow-ups, use the native ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool. For a new task, prefer the verified first-dispatch entry identified by the current delegation guidance; if it names only ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}, use it ${COMPLETE_ARGS}. ${FOLLOW_UP}`,
  ptc: PARENT_OWNED_PREFIX + `For follow-ups, inside run_code, call tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}; do not invoke an outer ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool directly. For a new task, prefer the verified first-dispatch binding identified by the current delegation guidance; if it names only tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME}, use it ${COMPLETE_ARGS}. ${FOLLOW_UP}`,
  'native-simple': PARENT_OWNED_PREFIX + 'For an ordinary first dispatch, use the verified native slim_auto_delegate tool with role, a complete prompt, and scope for write-capable roles. No follow-up entry is verified in the current step; do not guess one.',
  'ptc-simple': PARENT_OWNED_PREFIX + 'For an ordinary first dispatch, use the verified tools.slim_auto_delegate binding inside run_code, with role, a complete prompt, and scope for write-capable roles. Do not call it as an outer tool. No follow-up binding is verified in the current step; do not guess one.',
  unavailable: PARENT_OWNED_PREFIX + `No delegation entry is verified for this step: do not call or guess a ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} route; report the limitation instead.`,
  unspecified: PARENT_OWNED_PREFIX + `Use only the delegation entry verified by the current delegation guidance (the native ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool or, inside run_code, its verified tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} binding); do not guess a route, and pass complete arguments (childId plus the matching role and prompt for an existing child; role and a complete prompt for a new delegation). ${FOLLOW_UP}`,
})
const PARENT_LIST_LINE = 'Use list_agents({}) to find your collaborator agents and their names.'

const ORDINARY_GUIDANCE = [
  'Your final response is normally returned to the delegating agent by the host; do not also send it with send_message.',
  'While you are still working, use ' + SLIM_AUTO_FEEDBACK_TOOL_NAME + ' only when appropriate for a real blocker, decision_needed, or important new evidence (pass only kind and a concise message; there is no target argument). Acceptance only means queued, not read or complete; it does not replace your final response and grants no permission.',
  'Do not use send_message for parent feedback, your final result, or to contact another Auto Slim child, including a sibling. Ask your verified parent to coordinate scope and dependencies using ' + SLIM_AUTO_FEEDBACK_TOOL_NAME + ' with kind decision_needed. If send_message is available, it is only for other host-native or unowned agents, subject to host tools, permissions, and guards. If list_agents is available, use list_agents({}) to find your collaborator agents and their names.',
].join('\n')

const COUNCIL_GUIDANCE = [
  'Your final response is the seat or synthesis result collected by the host; return it normally and do not also send it with send_message.',
  'Do not use send_message or ' + SLIM_AUTO_FEEDBACK_TOOL_NAME + ' for parent feedback, progress, or your final result; follow your council prompt and return your result in your final response.',
].join('\n')

const disposeNothing = () => {}

function notMounted(reason) {
  return Object.freeze({ mounted: false, reason, dispose: disposeNothing })
}

function parentGuidance(route) {
  const key = Object.hasOwn(PARENT_ROUTE_LINES, route) ? route : 'unavailable'
  return [PARENT_SEND_LINE, PARENT_ROUTE_LINES[key], PARENT_LIST_LINE].join('\n')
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
