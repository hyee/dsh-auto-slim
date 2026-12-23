// Orchestrator mounting for dsh-auto-slim on DeepSeek Harness 0.3.0-rc.4.
//
// Responsibilities, in one place:
//   * Parent-less (main) sessions receive the `orchestrator` tool, the live
//     routing prompt section, and — while config.specialistsFirst is on — a
//     scoped deny mask over the host spawn tools. All three follow the lazy
//     config store on every `loader/volatile-update`, so enabling/disabling a
//     role, the plugin, or specialists-first within the same session is
//     reversible and never reads configuration at mount time.
//   * Children that the dispatcher claimed in the task registry
//     (`registry.lookup(agent.session.id)`) and whose direct parentSession
//     matches the record get their tool surface narrowed before the first
//     step: read-only specialists keep only the explicitly trusted read tools
//     plus MCP tools of services the assignment allows and the user marked
//     read-only; `councillor-*` seats keep exactly those trusted read tools;
//     `council` and unknown roles get no tools; write roles may not delegate
//     again. A per-child rc4 ToolGuard enforces the same policy at execution
//     time because
//     ToolsService.restrict() only masks inherited tools and leaves the
//     scope's own registrations (and inclusions' own layer) visible.
//   * Ordinary subagent children that this plugin did not claim are left
//     completely untouched.
//   * A missing/unusable guard, or a failed scoped guard installation, makes
//     the child creation fail closed instead of running a child with fewer
//     restrictions than its role requires.
//
// The tool's canonical value is the dispatcher's JSON result; rendering keeps
// every state (completed/failed/aborted/accepted) distinct and never presents
// a non-terminal or failed dispatch as finished.
//
// Derived in part from delegation.js of dsh-opencode-slim 1.1.5
// (https://github.com/liuliwang/dsh-opencode-slim, MIT, Copyright (c) 2026 the
// dsh-opencode-slim authors): the host seams (`agent/created`, scoped
// systemPrompt.section, ctx.tools.guard) and the read-only allow-list idea.
// See LICENSE and NOTICE. This module does not import upstream/.

import { activeSchemeOf } from './normalize-config.js'
import { READ_ONLY_ROLES, ROLE_IDS, routingPrompt } from './roles.js'

/** Model-facing tool name registered on parent-less sessions. */
export const ORCHESTRATOR_TOOL_NAME = 'orchestrator'

/** Host spawn tools masked off a root session while specialists-first is on. */
export const SPAWN_MASK_TOOLS = Object.freeze(['subagent', 'subagent_fork', 'workflow'])

/** Tools a plugin-spawned child may never call again (no re-delegation). */
export const CHILD_DENY_TOOLS = Object.freeze([...SPAWN_MASK_TOOLS, ORCHESTRATOR_TOOL_NAME])

/** The only built-in read tools any read-only child may keep. */
export const TRUSTED_READ_TOOLS = Object.freeze(['read', 'glob', 'grep'])

const TRUSTED_READ_SET = new Set(TRUSTED_READ_TOOLS)
const COUNCILLOR_PREFIX = 'councillor-'
const COUNCIL_ROLE = 'council'
const MCP_TOOL_PREFIX = 'mcp__'
const SECTION_NAME = 'auto-slim:delegation'
const SECTION_ORDER_FALLBACK = 2801

/** Legacy argument: this build never forks or copies the parent history. */
const NO_FORK_MESSAGE =
  'inheritContext is not supported: auto-slim never copies the parent conversation into a child '
  + '(no fork, no inherited history). Put everything the child needs — goal, decisions, paths, '
  + 'evidence — into `prompt`, or continue an existing child with `childId`.'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function errorText(error) {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'unknown error'
  }
}

function warn(owner, message) {
  try {
    const logger = owner?.logger
    if (logger !== undefined && typeof logger.warn === 'function') logger.warn(message)
  } catch {
    /* logging must never break host wiring */
  }
}

/**
 * Resolve a Cordis service through ctx.get() (available without an inject
 * declaration), falling back to the context property. The host's inject guard
 * rejects property access from a plugin context that did not declare it.
 */
function serviceOf(owner, name) {
  try {
    if (typeof owner?.get === 'function') {
      const service = owner.get(name)
      if (service !== undefined && service !== null) return service
    }
  } catch {
    /* fall through to the property view */
  }
  try {
    return owner?.[name]
  } catch {
    return undefined
  }
}

function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function headerOf(agent) {
  return isPlainObject(agent?.session?.header) ? agent.session.header : undefined
}

/** Main sessions have no parentSession (and are not subagent-origin). */
function isParentless(agent) {
  const header = headerOf(agent)
  return header?.parentSession === undefined && header?.origin !== 'subagent'
}

// ── read-only MCP whitelist ─────────────────────────────────────────────────

function mcpServiceOf(name) {
  const bare = name.slice(MCP_TOOL_PREFIX.length)
  const separator = bare.indexOf('__')
  return separator === -1 ? bare : bare.slice(0, separator)
}

/**
 * Strict read-only MCP predicate: the service must be allowed by the role
 * assignment's `externalTools` AND the user must have explicitly marked that
 * service read-only in `externalToolPolicies`. Service names and `get_`/
 * `list_`/`search_`/`read_` prefixes are never trusted as a proxy for a
 * read-only guarantee.
 */
function isStrictReadOnlyMcp(name, externalTools, policies) {
  if (typeof name !== 'string' || name === '') return false
  if (!name.toLowerCase().startsWith(MCP_TOOL_PREFIX)) return false
  const service = mcpServiceOf(name)
  const serviceAllowed =
    externalTools === 'all'
    || (Array.isArray(externalTools) && externalTools.includes(service))
  if (!serviceAllowed) return false
  return isPlainObject(policies) && policies[service] === 'read-only'
}

function externalToolsOf(config, role) {
  if (!isPlainObject(config)) return []
  const scheme = activeSchemeOf(config)
  const assignment = isPlainObject(scheme?.specialists) ? scheme.specialists[role] : undefined
  if (!isPlainObject(assignment)) return []
  const externalTools = assignment.externalTools
  if (externalTools === 'all') return 'all'
  return Array.isArray(externalTools) && externalTools.every(item => typeof item === 'string')
    ? externalTools
    : []
}

function policiesOf(config) {
  return isPlainObject(config?.externalToolPolicies) ? config.externalToolPolicies : {}
}

// ── role policy ─────────────────────────────────────────────────────────────

function roleKind(role) {
  if (role === COUNCIL_ROLE) return 'council'
  if (typeof role === 'string' && role.startsWith(COUNCILLOR_PREFIX)) return 'councillor'
  if (READ_ONLY_ROLES.has(role)) return 'read-only'
  if (ROLE_IDS.includes(role)) return 'write'
  return 'unknown'
}

/**
 * The inherited-tool allow predicate for `restrict({ allow })`, or null when
 * the role keeps its inherited tools (write roles use a deny list instead).
 */
function restrictAllowPredicate(role, kind, config) {
  if (kind === 'council' || kind === 'unknown') return () => false
  if (kind === 'councillor') return name => TRUSTED_READ_SET.has(name)
  if (kind === 'read-only') {
    const externalTools = externalToolsOf(config, role)
    const policies = policiesOf(config)
    return name => TRUSTED_READ_SET.has(name) || isStrictReadOnlyMcp(name, externalTools, policies)
  }
  return null
}

function listVisibleToolNames(tools, scope) {
  if (typeof tools?.getAll !== 'function') return null
  try {
    // rc4 scope keys are the Agent object itself (ctx.tools.getAll(agent));
    // omission reads the unscoped view.
    const listed = scope === undefined ? tools.getAll() : tools.getAll(scope)
    if (!Array.isArray(listed)) return null
    const names = []
    for (const entry of listed) {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name === 'string' && name !== '') names.push(name)
    }
    return names
  } catch {
    return null
  }
}

function enumerateInheritedNames(agent) {
  return listVisibleToolNames(serviceOf(agent?.ctx, 'tools'), agent)
}

function restrictOnce(tools, filter) {
  try {
    const lift = tools.restrict(filter)
    // The restriction lives on the child scope and disappears with it; the
    // returned disposer is intentionally not retained.
    void lift
    return true
  } catch {
    return false
  }
}

/**
 * Apply the visible-tool mask for one child. rc4 only masks inherited tools;
 * the scoped guard installed by the caller is the enforcement for own-layer
 * registrations, so a failed mask is logged rather than treated as success.
 */
function applyChildRestriction(agent, role, kind, config, loggerOwner) {
  const tools = serviceOf(agent?.ctx, 'tools')
  if (typeof tools?.restrict !== 'function') {
    warn(loggerOwner, `auto-slim: child role "${role}" has no tools.restrict() on this host; the scoped guard enforces its permissions`)
    return
  }
  if (kind === 'write') {
    if (!restrictOnce(tools, { deny: [...CHILD_DENY_TOOLS] })) {
      warn(loggerOwner, `auto-slim: could not mask re-delegation tools for write child role "${role}"; the scoped guard still denies them`)
    }
    return
  }
  const allowOf = restrictAllowPredicate(role, kind, config)
  // Enumerate the child's current inherited tools so every `allow` name is
  // one the host accepts; an empty allow list masks all inherited tools.
  const names = enumerateInheritedNames(agent)
  if (names !== null) {
    const allow = names.filter(allowOf)
    let applied = restrictOnce(tools, { allow })
    if (!applied) {
      // An unregister racing the name read is the only realistic failure;
      // recompute against a fresh registry once.
      const fresh = enumerateInheritedNames(agent)
      if (fresh !== null) applied = restrictOnce(tools, { allow: fresh.filter(allowOf) })
    }
    if (!applied) {
      warn(loggerOwner, `auto-slim: could not apply the read-only tool mask for child role "${role}"; the scoped guard still denies tools outside its policy`)
    }
    return
  }
  // No enumerable inherited surface: try the static trusted list, then fail
  // closed for the visibility mask by allowing nothing. The guard still
  // enforces the role's policy in either case.
  const trusted = TRUSTED_READ_TOOLS.filter(allowOf)
  if (trusted.length > 0 && restrictOnce(tools, { allow: trusted })) return
  if (!restrictOnce(tools, { allow: [] })) {
    warn(loggerOwner, `auto-slim: could not apply a closed tool mask for child role "${role}"; the scoped guard still denies tools outside its policy`)
  }
}

/**
 * Build the per-child execution guard. It is installed on the child's own
 * tools scope so it is consulted for every tool the child may call, including
 * tools registered on that scope (which restrict() cannot mask), and it
 * distinguishes the exact child agent it was created for.
 */
function createChildGuard({ agent, role, kind, store }) {
  const childId = sessionIdOf(agent)
  return function autoSlimChildGuard(exec) {
    try {
      // A scoped guard only runs for this scope's agents; the identity check
      // keeps another execution from borrowing this child's policy.
      if (exec?.agent !== agent) return undefined
      if (childId !== undefined && sessionIdOf(exec.agent) !== childId) return undefined
      const name = typeof exec?.name === 'string' ? exec.name : ''
      if (name === '') return undefined
      if (kind === 'council') {
        return `auto-slim: role "${role}" runs with no tools in this session; "${name}" is not available.`
      }
      if (kind === 'unknown') {
        return `auto-slim: role "${role}" is not a supported delegated role; no tools are available in this session ("${name}" denied).`
      }
      if (kind === 'councillor') {
        return TRUSTED_READ_SET.has(name)
          ? undefined
          : `auto-slim: council seat role "${role}" may only use ${TRUSTED_READ_TOOLS.join(', ')}; "${name}" is not available.`
      }
      if (kind === 'read-only') {
        if (TRUSTED_READ_SET.has(name)) return undefined
        // Only MCP tools need the live assignment/policy; read the snapshot
        // lazily so trusted read tools and write roles never trigger a read.
        let config
        try {
          config = store.current()
        } catch {
          config = undefined
        }
        if (isStrictReadOnlyMcp(name, externalToolsOf(config, role), policiesOf(config))) return undefined
        return `auto-slim: read-only specialist role "${role}" may only use ${TRUSTED_READ_TOOLS.join(', ')} plus MCP tools approved as read-only; "${name}" is not available.`
      }
      if (CHILD_DENY_TOOLS.includes(name)) {
        return `auto-slim: delegated role "${role}" may not delegate or use "${name}" again.`
      }
      return undefined
    } catch {
      return 'auto-slim: could not evaluate this delegated session\'s tool permissions; the tool call is denied.'
    }
  }
}

// ── tool result rendering ───────────────────────────────────────────────────

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function formatSelection(selection) {
  const provider = nonEmptyString(selection.provider) ? selection.provider : '?'
  const model = nonEmptyString(selection.model) ? selection.model : '?'
  const effort = nonEmptyString(selection.reasoningEffort) ? ` (effort: ${selection.reasoningEffort})` : ''
  return `${provider}/${model}${effort}`
}

function renderBody(value, status, lines) {
  if (typeof value.text === 'string' && value.text !== '') {
    lines.push('', value.text)
  } else if (value.text !== undefined) {
    lines.push('', safeJson(value.text))
  }
  if (typeof value.message === 'string' && value.message !== '') {
    lines.push('', value.message)
  } else if (value.message !== undefined) {
    lines.push('', safeJson(value.message))
  }
  if (Array.isArray(value.stages) && value.stages.length > 0) {
    lines.push('', 'Stages:', safeJson(value.stages))
  }
  if (status === 'accepted') {
    lines.push('', 'The child has accepted this continuation but has not settled. Its final result arrives later as a completion notice; do not report this as finished.')
  }
  if (status === 'failed' || status === 'aborted') {
    lines.push('', 'This delegation did not complete successfully. Report it as failed/aborted; do not claim it finished.')
  }
  if (status === undefined || !['completed', 'failed', 'aborted', 'accepted'].includes(status)) {
    lines.push('', 'Unrecognized delegation result; treat it as not verified.')
  }
}

function renderResult(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!isPlainObject(value)) return [{ type: 'text', text: safeJson(value) }]
  const status = typeof value.status === 'string' ? value.status : undefined
  const lines = []
  if (status === 'completed') lines.push('Delegation completed.')
  else if (status === 'failed') lines.push(`Delegation failed${nonEmptyString(value.code) ? ` (${value.code})` : ''}.`)
  else if (status === 'aborted') lines.push(`Delegation aborted${nonEmptyString(value.code) ? ` (${value.code})` : ''}.`)
  else if (status === 'accepted') lines.push('Delegation accepted; the child has not finished yet.')
  else lines.push(`Delegation result${status !== undefined ? ` (${status})` : ''}.`)

  if (nonEmptyString(value.role)) lines.push(`Role: ${value.role}`)
  if (nonEmptyString(value.childId)) lines.push(`Child: ${value.childId}`)
  if (isPlainObject(value.selection)) lines.push(`Route: ${formatSelection(value.selection)}`)
  if (nonEmptyString(value.stopReason)) lines.push(`Stop reason: ${value.stopReason}`)
  renderBody(value, status, lines)

  const rendered = new Set(['status', 'role', 'childId', 'selection', 'stopReason', 'text', 'message', 'stages'])
  if (status === 'failed' || status === 'aborted') rendered.add('code')
  const extras = {}
  for (const key of Object.keys(value)) {
    if (!rendered.has(key)) extras[key] = value[key]
  }
  if (Object.keys(extras).length > 0) lines.push('', safeJson(extras))

  return [{ type: 'text', text: lines.join('\n') }]
}

// ── mounting ────────────────────────────────────────────────────────────────

/**
 * Mount the orchestrator on a plugin context.
 *
 * @param {object} ctx - plugin (host extension) context
 * @param {object} store - lazy config store exposing current(); must already
 *   be created so its own `loader/volatile-update` invalidation listener runs
 *   before this module's sync listener
 * @param {object} deps - { defineTool, dispatcher, registry, detectConflicts }
 * @returns {() => void} idempotent disposer
 */
export function mountOrchestrator(ctx, store, deps = {}) {
  const { defineTool, dispatcher, registry, detectConflicts } = deps
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('mountOrchestrator: ctx must be a Cordis context exposing on()')
  }
  if (store === null || typeof store !== 'object' || typeof store.current !== 'function') {
    throw new TypeError('mountOrchestrator: store must expose current()')
  }
  if (typeof defineTool !== 'function') {
    throw new TypeError('mountOrchestrator: defineTool must be a function provided by the host entry')
  }
  if (dispatcher === null || typeof dispatcher !== 'object' || typeof dispatcher.execute !== 'function') {
    throw new TypeError('mountOrchestrator: dispatcher must expose execute(parent, args, signal)')
  }
  if (registry === null || typeof registry !== 'object' || typeof registry.lookup !== 'function'
    || typeof registry.guard !== 'function') {
    throw new TypeError('mountOrchestrator: registry must expose lookup(childId) and guard(ToolExecution)')
  }
  const conflictDetector = typeof detectConflicts === 'function' ? detectConflicts : () => []
  const registryGuard = registry.guard

  let disposed = false
  let guardInstalled = false
  let guardWarned = false
  let globalGuardLift

  const roots = new Map() // agent/session key -> root surface

  const tool = defineTool({
    name: ORCHESTRATOR_TOOL_NAME,
    description:
      'Delegate a self-contained task to a specialist subagent role, dispatch an ordered pipeline, '
      + 'or continue an already started child with `childId`. Only a root (main) session may call this; '
      + 'delegated children cannot delegate again. The child starts with a fresh context: this '
      + 'conversation and its history are never copied, so each `prompt` must stand on its own. '
      + 'The call waits for the dispatched work and reports its real status (completed, failed, aborted; '
      + 'a continuation may return accepted before it settles). Results also arrive later as a completion '
      + 'notice, and a tool call alone is not proof that a child started or finished. Enabled roles, '
      + 'routes, and the delegation strategy come from the current delegation guidance.',
    parameters: {
      role: {
        type: 'string',
        description:
          'Specialist role id (for example explorer, oracle, designer, fixer, observer). Required for a new '
          + 'delegation and for `childId` continuation; ignored when `pipeline` is given. Only roles enabled '
          + 'in the current configuration are accepted; management/routing validates this at dispatch time.',
      },
      prompt: {
        type: 'string',
        description:
          'Complete, self-contained task brief: goal and success criteria; necessary background and key '
          + 'decisions; relevant paths, lines, and evidence; editable scope and forbidden areas; what to '
          + 'return and which checks to run; open items. The child does not see this conversation. With '
          + '`childId`, pass only the increment for that same child. Required unless `pipeline` is given.',
      },
      description: {
        type: 'string',
        description: 'Optional short human-facing label for the delegation. Never the task body.',
      },
      scope: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional list of paths or areas the task is limited to. A hint for the child; it does not '
          + 'expand the child\'s host permissions.',
      },
      pipeline: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            role: { type: 'string', required: true, description: 'Specialist role id for this stage.' },
            prompt: {
              type: 'string',
              required: true,
              description: 'This stage\'s complete, self-contained task.',
            },
          },
        },
        description:
          'Optional ordered stages [{ role, prompt }] run serially inside one delegation. Each stage needs '
          + 'its own complete prompt. Mutually exclusive with `childId`; top-level `role`/`prompt` are ignored.',
      },
      childId: {
        type: 'string',
        description:
          'Continue an existing child session that this same parent started instead of creating a new child '
          + '(`send_message`-style increment). Requires `role` and `prompt`; the parent\'s conversation history '
          + 'is not copied into the child, and the child keeps its own session and context. The dispatcher '
          + 'rejects an unknown childId or one claimed by another parent.',
      },
      inheritContext: {
        type: 'boolean',
        description:
          'Legacy flag retained for compatibility. auto-slim never forks or copies the parent conversation '
          + 'into a child; `true` is rejected. Put the context the child needs into `prompt`.',
      },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return renderResult(value)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (disposed) {
        throw new Error('auto-slim orchestrator: the plugin is no longer mounted')
      }
      const parent = exec?.agent
      if (parent === undefined || parent === null || !isParentless(parent)) {
        throw new Error(
          'auto-slim orchestrator: only a root (main) session can dispatch specialists; '
          + 'a delegated child cannot act as its parent or delegate again.',
        )
      }
      // A session the registry claims as a child must never use the parent
      // surface, even if its header lacks the expected parentSession.
      const parentId = sessionIdOf(parent)
      if (parentId !== undefined) {
        let claimed
        try {
          claimed = registry.lookup(parentId)
        } catch (error) {
          throw new Error(`auto-slim orchestrator: session identity could not be verified (${errorText(error)})`)
        }
        if (claimed !== undefined && claimed !== null) {
          throw new Error('auto-slim orchestrator: a registered delegated child cannot act as the parent session.')
        }
      }
      if (args?.inheritContext === true) {
        throw new Error(NO_FORK_MESSAGE)
      }
      let config
      try {
        config = store.current()
      } catch (error) {
        throw new Error(`auto-slim orchestrator: configuration could not be read (${errorText(error)})`)
      }
      const guidance = routingPrompt(config)
      if (typeof guidance !== 'string' || guidance === '') {
        throw new Error(
          'auto-slim orchestrator: specialist delegation is unavailable in this session '
          + '(the plugin is disabled, no specialist role is enabled, or the active scheme is missing).',
        )
      }
      return dispatcher.execute(parent, args, exec.signal)
    },
  })

  // src-vm: defineTool is host-provided; the returned definition is reused by
  // every root session scope.
  function installGlobalGuard() {
    const tools = serviceOf(ctx, 'tools')
    if (typeof tools?.guard !== 'function') {
      if (!guardWarned) {
        guardWarned = true
        warn(ctx, 'auto-slim: ctx.tools.guard is unavailable; the orchestrator tool is not registered and plugin children are refused')
      }
      return false
    }
    try {
      const lift = tools.guard(registryGuard)
      globalGuardLift = typeof lift === 'function' ? lift : undefined
      return true
    } catch (error) {
      if (!guardWarned) {
        guardWarned = true
        warn(ctx, `auto-slim: could not install the registry tool guard (${errorText(error)}); the orchestrator tool is not registered`)
      }
      return false
    }
  }

  guardInstalled = installGlobalGuard()

  function conflictsFor(names) {
    try {
      const found = conflictDetector(ctx, names)
      return Array.isArray(found) ? found.filter(item => typeof item === 'string' && item !== '') : []
    } catch (error) {
      warn(ctx, `auto-slim: conflict detection failed (${errorText(error)})`)
      return []
    }
  }

  function noticeFor(reasons) {
    const detail = reasons.filter(item => nonEmptyString(item)).join('; ')
    return [
      '## Delegating work to specialists',
      '',
      `Specialist delegation is unavailable in this session: ${detail || 'unavailable'}.`,
      '',
      'No orchestrator tool is registered until the conflict or configuration problem is resolved.',
    ].join('\n')
  }

  function removeTool(surface) {
    if (!surface.toolRegistered) return
    surface.toolRegistered = false
    const lift = surface.toolLift
    surface.toolLift = undefined
    try {
      if (typeof lift === 'function') lift()
    } catch {
      /* the agent scope may already be tearing down */
    }
  }

  function setMask(surface, wanted) {
    if (wanted === surface.maskOn) return
    if (!wanted) {
      surface.maskOn = false
      const lift = surface.maskLift
      surface.maskLift = undefined
      try {
        if (typeof lift === 'function') lift()
      } catch {
        /* scope teardown lifts scope-local restrictions anyway */
      }
      return
    }
    const tools = serviceOf(surface.agent?.ctx, 'tools')
    if (typeof tools?.restrict !== 'function') {
      if (surface.maskWarned !== true) {
        surface.maskWarned = true
        warn(surface.agent?.ctx ?? ctx, 'auto-slim: specialistsFirst is on, but this host cannot mask the built-in delegation tools (tools.restrict missing)')
      }
      return
    }
    try {
      const lift = tools.restrict({ deny: [...SPAWN_MASK_TOOLS] })
      surface.maskLift = typeof lift === 'function' ? lift : undefined
      surface.maskOn = true
    } catch (error) {
      if (surface.maskWarned !== true) {
        surface.maskWarned = true
        warn(surface.agent?.ctx ?? ctx, `auto-slim: could not mask built-in delegation tools while specialistsFirst is on (${errorText(error)})`)
      }
    }
  }

  function logSurface(surface, key, message) {
    if (surface.lastLogKey === key) return
    surface.lastLogKey = key
    warn(surface.agent?.ctx ?? ctx, message)
  }

  function syncSurface(surface, config, configError, conflictsForNames) {
    if (surface.dead) return
    if (configError !== undefined) {
      removeTool(surface)
      setMask(surface, false)
      surface.notice = noticeFor([`configuration could not be read (${errorText(configError)})`])
      logSurface(surface, `config:${errorText(configError)}`, `auto-slim: configuration could not be read (${errorText(configError)}); delegation is unavailable`)
      return
    }
    let live = false
    try {
      live = routingPrompt(config) !== ''
    } catch {
      live = false
    }
    if (!live) {
      removeTool(surface)
      setMask(surface, false)
      surface.notice = ''
      surface.lastLogKey = ''
      return
    }
    if (!guardInstalled) guardInstalled = installGlobalGuard()
    if (!guardInstalled) {
      removeTool(surface)
      setMask(surface, false)
      surface.notice = noticeFor(['the host tool guard is unavailable, so delegated-session permissions cannot be enforced'])
      logSurface(surface, 'guard-unavailable', 'auto-slim: the host tool guard is unavailable; the orchestrator tool is not registered')
      return
    }
    // detectConflicts takes the tool names other plugins already registered,
    // never the candidate names this plugin intends to add. Our own already
    // registered tool is removed from this scope's view so a healthy setup
    // can never be reported as a conflict with itself.
    const visible = listVisibleToolNames(serviceOf(surface.agent?.ctx, 'tools'), surface.agent)
      ?? listVisibleToolNames(serviceOf(ctx, 'tools'), undefined)
      ?? []
    const names = visible.filter(name => !(name === ORCHESTRATOR_TOOL_NAME && surface.toolRegistered))
    const conflicts = conflictsForNames(names)
    if (conflicts.length > 0) {
      removeTool(surface)
      setMask(surface, false)
      surface.notice = noticeFor(conflicts)
      logSurface(surface, `conflict:${conflicts.join('|')}`, `auto-slim: delegation conflict(s) detected: ${conflicts.join('; ')}; the orchestrator tool is not registered`)
      return
    }
    if (!surface.toolRegistered) {
      try {
        const tools = serviceOf(surface.agent?.ctx, 'tools')
        if (typeof tools?.register !== 'function') throw new Error('tools service is unavailable')
        const lift = tools.register(tool)
        surface.toolRegistered = true
        surface.toolLift = typeof lift === 'function' ? lift : undefined
      } catch (error) {
        surface.notice = noticeFor([`the orchestrator tool could not be registered (${errorText(error)})`])
        logSurface(surface, `register:${errorText(error)}`, `auto-slim: could not register the orchestrator tool (${errorText(error)})`)
        setMask(surface, false)
        return
      }
    }
    surface.notice = ''
    surface.lastLogKey = ''
    setMask(surface, surface.toolRegistered && config.specialistsFirst === true)
  }

  function readConfig() {
    try {
      return { config: store.current(), configError: undefined }
    } catch (error) {
      return { config: undefined, configError: error }
    }
  }

  function syncRoots() {
    if (disposed) return
    if (roots.size === 0) return
    const { config, configError } = readConfig()
    const conflictCache = new Map()
    const conflictsForNames = (names) => {
      // The cache is per sync pass and keyed by the exact existing-name list.
      const key = names.join('\u0000')
      if (!conflictCache.has(key)) conflictCache.set(key, conflictsFor(names))
      return conflictCache.get(key)
    }
    for (const surface of [...roots.values()]) {
      if (surface.dead) {
        roots.delete(surface.key)
        continue
      }
      syncSurface(surface, config, configError, conflictsForNames)
    }
  }

  function detachRoot(surface, fromScope) {
    if (surface.dead) return
    surface.dead = true
    removeTool(surface)
    setMask(surface, false)
    try {
      if (typeof surface.sectionLift === 'function') surface.sectionLift()
    } catch {
      /* scope teardown removes the section anyway */
    }
    surface.sectionLift = undefined
    roots.delete(surface.key)
    if (!fromScope && typeof surface.scopeLift === 'function') {
      const lift = surface.scopeLift
      surface.scopeLift = undefined
      try {
        lift()
      } catch {
        /* the agent scope is already gone */
      }
    }
  }

  function attachRoot(agent) {
    const key = sessionIdOf(agent) ?? agent
    if (roots.has(key)) return
    const surface = {
      key,
      agent,
      dead: false,
      toolRegistered: false,
      toolLift: undefined,
      maskOn: false,
      maskLift: undefined,
      maskWarned: false,
      sectionLift: undefined,
      scopeLift: undefined,
      notice: '',
      lastLogKey: '',
    }
    roots.set(key, surface)
    // The section provider reads the live snapshot on every assembly, so role
    // enablement, strategy, and the prompt text change without re-registering.
    const systemPrompt = serviceOf(agent?.ctx, 'systemPrompt')
    if (typeof systemPrompt?.section === 'function') {
      let order = SECTION_ORDER_FALLBACK
      try {
        if (typeof systemPrompt.getSectionOrder === 'function') {
          const base = systemPrompt.getSectionOrder('TOOL_SUBAGENT')
          if (typeof base === 'number' && Number.isFinite(base)) order = base + 1
        }
      } catch {
        /* fall back to the fixed order */
      }
      try {
        const lift = systemPrompt.section({
          name: SECTION_NAME,
          order,
          interpolate: false,
          text: () => {
            try {
              if (surface.dead) return ''
              if (surface.notice !== '') return surface.notice
              return routingPrompt(store.current())
            } catch {
              return ''
            }
          },
        })
        surface.sectionLift = typeof lift === 'function' ? lift : undefined
      } catch (error) {
        warn(agent?.ctx ?? ctx, `auto-slim: could not register the delegation prompt section (${errorText(error)})`)
      }
    } else {
      warn(agent?.ctx ?? ctx, 'auto-slim: systemPrompt.section is unavailable; delegation guidance will not be shown')
    }
    // Drop the map entry when the agent scope is torn down. The returned
    // cleanup is also removed when the plugin itself is disposed.
    if (typeof agent?.ctx?.effect === 'function') {
      try {
        surface.scopeLift = agent.ctx.effect(() => () => {
          detachRoot(surface, true)
        })
      } catch {
        /* no scope effect: the plugin disposer still tears the surface down */
      }
    }
    syncRoots()
  }

  function verifyChild(agent) {
    const id = sessionIdOf(agent)
    if (id === undefined) return { kind: 'none' }
    let record
    try {
      record = registry.lookup(id)
    } catch (error) {
      return { kind: 'error', error }
    }
    if (record === undefined || record === null) return { kind: 'none' }
    if (!isPlainObject(record) || !nonEmptyString(record.parentId)) {
      return { kind: 'error', error: new TypeError('registry.lookup returned an invalid child record') }
    }
    const actualParent = headerOf(agent)?.parentSession
    if (actualParent !== record.parentId) return { kind: 'mismatch', record }
    return { kind: 'child', record }
  }

  function attachChild(agent, record) {
    const role = typeof record.role === 'string' ? record.role : ''
    const kind = roleKind(role)
    const loggerOwner = agent?.ctx ?? ctx
    // Enforcement is mandatory: install the scoped guard before any mask or
    // other step. A child that cannot be guarded is refused (creation fails).
    const childGuard = createChildGuard({ agent, role, kind, store })
    const tools = serviceOf(agent?.ctx, 'tools')
    if (typeof tools?.guard !== 'function') {
      throw new Error(`auto-slim: refusing child role "${role}": the child scope cannot install a ToolGuard, so its permissions cannot be enforced`)
    }
    try {
      tools.guard(childGuard)
    } catch (error) {
      throw new Error(`auto-slim: refusing child role "${role}": the scoped ToolGuard could not be installed (${errorText(error)})`)
    }
    const { config } = readConfig()
    applyChildRestriction(agent, role, kind, config, loggerOwner)
  }

  const onCreated = (payload) => {
    if (disposed) return
    const agent = payload?.agent
    if (agent === undefined || agent === null) return
    const verdict = verifyChild(agent)
    if (verdict.kind === 'child') {
      attachChild(agent, verdict.record)
      return
    }
    if (verdict.kind === 'mismatch') {
      warn(ctx, `auto-slim: registry child ${sessionIdOf(agent) ?? '(unknown)'} has a mismatched direct parentSession; leaving it untouched`)
      return
    }
    if (verdict.kind === 'error') {
      warn(ctx, `auto-slim: could not verify child registration (${errorText(verdict.error)}); leaving the session untouched`)
      return
    }
    if (!isParentless(agent)) return
    try {
      attachRoot(agent)
    } catch (error) {
      // A root session must never fail to be created because of this plugin.
      warn(ctx, `auto-slim: could not attach the orchestrator surface (${errorText(error)})`)
    }
  }

  const offCreated = ctx.on('agent/created', onCreated)
  const offUpdate = ctx.on('loader/volatile-update', () => {
    syncRoots()
  })

  return function dispose() {
    if (disposed) return
    disposed = true
    try {
      if (typeof offCreated === 'function') offCreated()
    } catch {
      /* the plugin scope is already tearing down */
    }
    try {
      if (typeof offUpdate === 'function') offUpdate()
    } catch {
      /* the plugin scope is already tearing down */
    }
    for (const surface of [...roots.values()]) detachRoot(surface, false)
    roots.clear()
    if (typeof globalGuardLift === 'function') {
      try {
        globalGuardLift()
      } catch {
        /* plugin scope teardown removes the guard anyway */
      }
    }
    globalGuardLift = undefined
  }
}
