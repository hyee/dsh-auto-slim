// Communication guidance for the DSH rc.4 native `subagent:identity` context.
//
// DSH rc.4 registers a required global dynamic context named
// `subagent:identity` whose guidance assumes the native `send_message` route
// is always appropriate. A scoped registration with the same name shadows
// that global entry, and SystemPrompt.refreshContext re-evaluates the
// effective scoped required provider when a request is admitted. A one-off
// `system-prompt/assemble` transformer is therefore insufficient: admission
// refresh would resolve the native provider again.
//
// This module mounts a real scoped context on the verified agent scope and
// returns its lifecycle disposer. Mounting is caller-driven and must happen
// only from the trusted owner after its existing verification settles:
//
//   const mounted = registerCommunicationContext(agent, { mode, route })
//   if (!mounted.mounted) reportUnavailable(mounted.reason)
//   // later, on owner teardown or replacement:
//   mounted.dispose()
//
// `mode` is chosen only by that trusted caller from its verified ownership
// state, never from prompt/identity text, tool arguments or model output:
//   - 'parent'   a verified plugin root/main session with the delegation surface
//   - 'ordinary' a verified plugin-owned ordinary specialist child
//   - 'council'  a verified plugin-owned council seat or synthesizer child
// Native/foreign children and any unverified session must never be mounted.
// The scoped registration affects only that agent's scope; global entries,
// other scopes, sections, tools and the static system prefix are untouched.
//
// For `parent`, optional `route` is either one of COMMUNICATION_ROUTES or a
// synchronous callback returning one. It is evaluated each time the context
// text is resolved (assembly and admission refresh), never from an assembly
// toolStep. An invalid or throwing callback yields the truthful unavailable
// wording rather than guessing a route. Omitting it yields conditional
// wording that names neither route as verified and recommends no guess.
//
// On an unsupported host API, identity inconsistency, or an inability to
// reproduce the native identity from `subagents.namesOf(agent)` nothing is
// registered: the result is `{ mounted: false, reason, dispose }` so the
// caller can report it. There is no broad filter or global replacement.

import { serviceOf } from './ptc-surface.js'

/** Trusted caller classifications accepted by registerCommunicationContext. */
export const COMMUNICATION_MODES = Object.freeze({
  PARENT: 'parent',
  ORDINARY: 'ordinary',
  COUNCIL: 'council',
})

/** Verified delegation-entry states for parent guidance. */
export const COMMUNICATION_ROUTES = Object.freeze({
  NATIVE: 'native',
  PTC: 'ptc',
  NATIVE_SIMPLE: 'native-simple',
  PTC_SIMPLE: 'ptc-simple',
  UNAVAILABLE: 'unavailable',
})

// Exact rc.4 registration identity and placement name. Short interface labels
// are compatibility constants; no upstream implementation or prompt text is
// copied here.
const CONTEXT_NAME = 'subagent:identity'
const CONTEXT_ORDER_NAME = 'SUBAGENT_DELEGATION'
const ROOT_AGENT_LABEL = 'lead'

const PARENT_SEND_LINE = 'To message other agents, send_message({ agent: "<agent-name>", message: "..." }) remains available only for host-native or unowned agents, subject to the host tools, permissions, and guards.'
const PARENT_OWNED_PREFIX = 'Agents dispatched by dsh-auto-slim are plugin-owned: its ownership guard blocks send_message to them, so do not use it for them or guess another direct route. '
const COMPLETE_ARGS = 'with complete arguments (childId plus the matching role and prompt for an existing child; role and a complete prompt for a new delegation)'
const FOLLOW_UP = 'For a new ordinary delegation, omit unused keys entirely, especially childId and pipeline; never fill them with empty placeholders. Include scope for a write task. Follow any returned field and nextAction before another call; do not resend the same invalid arguments or turn an explicit append or continuation into a new delegation.'
const PARENT_ROUTE_LINES = Object.freeze({
  native: PARENT_OWNED_PREFIX + `For follow-ups, use the native orchestrator tool. For a new task, prefer the verified first-dispatch entry identified by the current delegation guidance; if it names only orchestrator, use it ${COMPLETE_ARGS}. ${FOLLOW_UP}`,
  ptc: PARENT_OWNED_PREFIX + `For follow-ups, inside run_code, call tools.orchestrator; do not invoke an outer orchestrator tool directly. For a new task, prefer the verified first-dispatch binding identified by the current delegation guidance; if it names only tools.orchestrator, use it ${COMPLETE_ARGS}. ${FOLLOW_UP}`,
  'native-simple': PARENT_OWNED_PREFIX + 'For an ordinary first dispatch, use the verified native slim_auto_delegate tool with role, a complete prompt, and scope for write-capable roles. No follow-up entry is verified in the current step; do not guess one.',
  'ptc-simple': PARENT_OWNED_PREFIX + 'For an ordinary first dispatch, use the verified tools.slim_auto_delegate binding inside run_code, with role, a complete prompt, and scope for write-capable roles. Do not call it as an outer tool. No follow-up binding is verified in the current step; do not guess one.',
  unavailable: PARENT_OWNED_PREFIX + 'No delegation entry is verified for this step: do not call or guess an orchestrator route; report the limitation instead.',
  unspecified: PARENT_OWNED_PREFIX + `Use only the delegation entry verified by the current delegation guidance (the native orchestrator tool or, inside run_code, its verified tools.orchestrator binding); do not guess a route, and pass complete arguments (childId plus the matching role and prompt for an existing child; role and a complete prompt for a new delegation). ${FOLLOW_UP}`,
})
const PARENT_LIST_LINE = 'Use list_agents({}) to find your collaborator agents and their names.'

const ORDINARY_GUIDANCE = [
  'Your final response is normally returned to the delegating agent by the host; do not also send it with send_message.',
  'While you are still working, use report_to_parent only when appropriate for a real blocker, decision_needed, or important new evidence (pass only kind and a concise message; there is no target argument). Acceptance only means queued, not read or complete; it does not replace your final response and grants no permission.',
  'Do not use send_message for parent feedback or your final result. If send_message is available, it is only for other host-native or unowned agents, subject to host tools, permissions, and guards. If list_agents is available, use list_agents({}) to find your collaborator agents and their names.',
].join('\n')

const COUNCIL_GUIDANCE = [
  'Your final response is the seat or synthesis result collected by the host; return it normally and do not also send it with send_message.',
  'Do not use send_message or report_to_parent for parent feedback, progress, or your final result; follow your council prompt and return your result in your final response.',
].join('\n')

const disposeNothing = () => {}

function notMounted(reason) {
  return Object.freeze({ mounted: false, reason, dispose: disposeNothing })
}

function parentGuidance(route) {
  const key = Object.hasOwn(PARENT_ROUTE_LINES, route) ? route : 'unavailable'
  return [PARENT_SEND_LINE, PARENT_ROUTE_LINES[key], PARENT_LIST_LINE].join('\n')
}

/**
 * Normalize the parent route option into a synchronous reader. Returns
 * undefined for an invalid declared option; callback failures fall back to
 * the unavailable wording at resolution time.
 */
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

/**
 * Mount the plugin's fixed communication guidance as the verified agent's
 * scoped `subagent:identity` dynamic context.
 *
 * @param {object} agent - trusted verified plugin Agent exposing ctx.
 * @param {object} options - `{ mode, route? }`; mode is parent|ordinary|council.
 * @returns {{ mounted: boolean, reason?: string, dispose: () => void }}
 *   On success, dispose is idempotent and removes only this registration.
 */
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
        /* nothing else can be done for an unsupported registration handle */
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
        /* the agent scope may already have removed the registration */
      }
    }
    return Object.freeze({ mounted: true, dispose })
  } catch {
    return notMounted('registration-failed')
  }
}
