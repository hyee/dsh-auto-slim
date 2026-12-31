// Derived in part from dsh-opencode-slim 1.1.5 delegation.js (MIT, Copyright (c) 2026 the dsh-opencode-slim authors); see NOTICE.

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { activeSchemeOf, DEFAULT_COUNCIL_WAIT_MINUTES } from './normalize-config.js'
import { CHILD_TITLE_METADATA_GUIDANCE, PARENT_TOOL_GAP_GUIDANCE, ROLE_IDS, roleRoutes, routingPrompt } from './roles.js'
import {
  MEMBER_SHELL_TOOL_NAMES,
  SLIM_AUTO_COUNCIL_TOOL_NAME,
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_FEEDBACK_TOOL_NAME,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
  SLIM_AUTO_READ_TOOL_NAME,
  SLIM_AUTO_RESUME_TOOL_NAME,
  SLIM_AUTO_TASK_STATUS_TOOL_NAME,
} from './tool-names.js'
import {
  CHILD_DENY_TOOLS,
  DOCUMENT_TOOLS,
  LIBRARIAN_READ_TOOLS,
  MCP_TOOL_PREFIX,
  MEDIA_READ_TOOLS,
  READ_TOOLS,
  externalToolsOf,
  inExternalScope,
  isChildDeniedToolName,
  isMediaReadToolName,
  mcpServiceOf,
  memberPermissionKey,
  memberToolSelection,
  roleToolPolicy,
  userTrustedReadId,
} from './tool-policy.js'
import { memberPermissionAllowList, memberPermissionDenyList } from './member-permissions.js'
import { createDelegationGate, PTC_COUNCIL_ARGUMENT_GUIDANCE, userTurnTextOf } from './delegation-gate.js'
import { PTC_RESULT_CALL, registerCommunicationContext } from './communication-guidance.js'
import { createDelegationFeedback, DELEGATION_FEEDBACK_CONTEXT_NAME } from './delegation-feedback.js'
import {
  WORKSPACE_STATUS_TOOL_NAME,
  inspectWorkspaceStatus,
  validateWorkspaceStatusArgs,
} from './workspace-status.js'
import {
  buildTaskStatusView,
  normalizeTaskStatusArgs,
  renderTaskStatus,
} from './task-status.js'
import { getTaskLedger, isAttemptId, logicalTaskAttempt, parseTaskDependencies, parseTaskSource } from './task-ledger.js'
import { getProgressTracker } from './progress.js'
import { failedResult, isNonArrayObject as isPlainObject, isNonBlankString as nonEmptyString, PIPELINE_PREVIOUS_RESULT_LIMIT } from './runtime-contract.js'
import { createFeedbackReceipts } from './feedback-receipts.js'
import { markChildAttachFailure } from './child-lifecycle.js'
import { BACKGROUND_ACCEPTED_MESSAGE, BACKGROUND_FINAL_TEXT_LIMIT, invalidCancelArguments } from './dispatcher.js'
import {
  classifyToolOwnership,
  derivesFromOwnedDefinition,
  listVisibleToolNames,
  readPtcBindingNames,
  readPtcBindingRoot,
  readPtcBindings,
  serviceOf,
} from './ptc-surface.js'

// Optional host lookup for the trusted parent scope of an Agent (its preset
// scope). The installed host resolves this package; a source checkout without
// node_modules does not, so absence is not fatal: council anchor reading falls
// back to the agent-scoped registration below.
let hostScopeParentOf
try {
  const scopeModule = await import('@deepseek-ai/dsh-scope')
  if (typeof scopeModule?.scopeParentOf === 'function') hostScopeParentOf = scopeModule.scopeParentOf
} catch {
  hostScopeParentOf = undefined
}

export { COUNCIL_READ_TOOLS, LIBRARIAN_READ_TOOLS, TRUSTED_READ_TOOLS } from './tool-policy.js'
export {
  CHILD_DENY_TOOLS,
  SLIM_AUTO_COUNCIL_TOOL_NAME,
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_FEEDBACK_TOOL_NAME,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
  SLIM_AUTO_RESUME_TOOL_NAME,
  SLIM_AUTO_TASK_STATUS_TOOL_NAME,
}

export const ORCHESTRATOR_TOOL_NAME = SLIM_AUTO_ORCHESTRATOR_TOOL_NAME

export const ORCHESTRATOR_INTENTS = Object.freeze(['spawn', 'append', 'continue', 'cancel', 'result', 'ack'])

export const ORCHESTRATOR_WAIT_MODES = Object.freeze(['background'])

export const COUNCIL_TOOL_NAME = SLIM_AUTO_COUNCIL_TOOL_NAME

export const REPORT_TO_PARENT_TOOL_NAME = SLIM_AUTO_FEEDBACK_TOOL_NAME

export const REPORT_TO_PARENT_KINDS = Object.freeze(['blocker', 'decision_needed', 'evidence'])

export const MAX_REPORT_TO_PARENT_MESSAGE = BACKGROUND_FINAL_TEXT_LIMIT

export const FILE_CONFLICT_TOOLS = Object.freeze(['edit', 'write'])

export const MAX_FILE_CONFLICT_FIELD = 512

export const FILE_CONFLICT_REPORT_KIND = 'file_conflict'

const FILE_CONFLICT_TOOL_SET = new Set(FILE_CONFLICT_TOOLS)

export const DEFAULT_BACKGROUND_WAIT_MS = 10_000

export const SPAWN_MASK_TOOLS = Object.freeze(['subagent', 'subagent_fork', 'workflow'])

const COUNCIL_TOOL_PHRASE =
  `the host-provided read tool, grep tool, glob tool, available terminals (${MEMBER_SHELL_TOOL_NAMES.join(', ')}), verified media and Office readers, the verified host skill loader, approved read-only MCP tools, parent-only slim_auto_feedback, or the plugin-owned slim_auto_read read-only batching wrapper`
const PTC_ENTRY_NAME = 'run_code'
const SECTION_NAME = 'auto-slim:delegation'
const COUNCIL_SECTION_NAME = 'auto-slim:council'
const SECTION_ORDER_FALLBACK = 2801

const COUNCIL_BACKGROUND_GUIDANCE =
  'Continue independent, already-authorized work or yield with a progress update for the completion notice. '
  + 'Use job_output only to retrieve missing output or if you genuinely need to wait (wait: true); do not check immediately or poll. '
  + 'Use job_kill to cancel only this council. Ending the outer tool call, turn, or output wait does not cancel an accepted job.'

const NO_FORK_MESSAGE =
  'inheritContext is not supported: auto-slim never copies the parent conversation into a child '
  + '(no fork, no inherited history). Put everything the child needs — goal, decisions, paths, '
  + 'evidence — into `prompt`, or continue an existing child with `childId`.'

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
  }
}

function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function headerOf(agent) {
  return isPlainObject(agent?.session?.header) ? agent.session.header : undefined
}

function isParentless(agent) {
  const header = headerOf(agent)
  return header?.parentSession === undefined && header?.origin !== 'subagent'
}


function isStrictReadOnlyMcp(name, externalTools, policies) {
  const service = mcpServiceOf(name)
  if (service === undefined) return false
  const serviceAllowed =
    externalTools === 'all'
    || (Array.isArray(externalTools) && externalTools.includes(service))
  if (!serviceAllowed) return false
  return isPlainObject(policies) && Object.hasOwn(policies, service) && policies[service] === 'read-only'
}

function mcpLoaderFor(name) {
  const service = mcpServiceOf(name)
  if (service) return `${MCP_TOOL_PREFIX}${service}__load_tools`
}

// Match dsh-mcp-client's publicToolName, including its suffix for normalized or truncated raw names.
function publicMcpName(service, raw) {
  const joined = `${MCP_TOOL_PREFIX}${service}__${raw}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return joined
  const hash = createHash('sha256').update(`${service}\0${raw}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash}`
}

const childMcpLoads = new WeakMap()

function childMcpLoader(agent, tools, entry, entryAllowed, mcp) {
  const service = mcpServiceOf(entry.name)
  // A post-execute failure can leave a genuine registration hidden until a successful retry.
  const registered = new Map()
  const loader = {
    ...entry,
    origin: entry,
    async execute(args, exec) {
      if (exec?.agent !== agent || exec.name !== entry.name || !derivesFromOwnedDefinition(exec.definition, loader)
        || !entryAllowed(entry.name, entry)) {
        throw new Error('auto-slim: unverified child MCP loader')
      }
      if (!Array.isArray(args?.tools) || !args.tools.every(raw => typeof raw === 'string')
        || !isDeepStrictEqual(args.tools, exec.arguments?.tools)) throw new Error('auto-slim: invalid MCP load request')
      const requested = new Map()
      for (const raw of args.tools) {
        const name = publicMcpName(service, raw)
        if (mcpServiceOf(name) !== service || !mcp.allows(entry.name, name)) continue
        if (tools.registrations.get(name, agent) === registered.get(name)) requested.set(name, raw)
      }
      if (!requested.size) throw new Error('auto-slim: no permitted MCP tools requested')
      // DSH registers synchronously. Capture the new identities before yielding to any other call.
      const result = entry.execute({ ...args, tools: [...requested.values()] }, exec)
      let additions
      try {
        additions = [...requested.keys()].map(name => [name, registered.get(name) ?? tools.registrations.get(name, agent)])
      } catch {
        return result
      }
      const value = await result
      if (typeof value === 'string' && additions.every(([name, definition]) => definition?.name === name)) {
        for (const [name, definition] of additions) registered.set(name, definition)
        mcp.pending.set(exec, { loader, value, additions })
      }
      return value
    },
  }
  return loader
}

function policiesOf(config) {
  return isPlainObject(config?.externalToolPolicies) ? config.externalToolPolicies : {}
}


function isCouncilConfigured(config) {
  return isPlainObject(config)
    && config.enabled !== false
    && isPlainObject(config.council)
    && config.council.enabled === true
}

function councilUsesMain(config) {
  return isPlainObject(config?.council) && config.council.useMain === true
}

function councilGuidance(config) {
  if (!isCouncilConfigured(config)) return ''
  const useMain = councilUsesMain(config)
  const lines = [
    '## Council review (explicit requests only)',
    '',
    'The `slim_auto_council` tool runs one council review. Call it only when the user explicitly invokes `/council` or explicitly asks for a council/parliament review. Never start a council for ordinary tasks or on your own initiative.',
    '',
    'On an explicit council request, call `slim_auto_council` immediately as your first tool call — before any read/bash/glob reconnaissance. Do not try to build a complete evidence pack first: the selected seats have read-only tools of their own (read/glob/grep, plus the plugin-owned slim_auto_read read-only batching wrapper where available) and can inspect the workspace themselves. When available, seats may use host-provided `bash`, `cmd`, or `pwsh` for read-only Git operations such as `git diff`. Pass the complete question and any evidence you already have. Omit `seats` unless the user requests specific seats; an empty array also uses all enabled seats. Wait for a council result confirming every selected seat has finished or explicitly failed; never synthesize while seats are still running, and do not take over their work.',
    'Seats and the independent synthesizer may load host-available skills as needed, use host-authorized MCP services explicitly trusted as read-only, and send mid-run slim_auto_feedback only to their verified parent. Feedback is not a result or approval. Neither skill instructions nor activated tools expand their permissions; the synthesizer may check only already-cited sources.',
    PARENT_TOOL_GAP_GUIDANCE + ' If progress updates are unavailable or you are about to finish, send any outstanding notice in a separate message before the synthesis. Never add it to the synthesis.',
    '',
    PTC_COUNCIL_ARGUMENT_GUIDANCE,
    `Native and PTC both return a background job ID immediately. The configured overall wait limit (default ${DEFAULT_COUNCIL_WAIT_MINUTES} minutes) stops only the council, not the main session. Do not start another council while this job is still running. ${COUNCIL_BACKGROUND_GUIDANCE}`,
    '',
    'Seat model priority: independent analysis and different-model perspectives — model diversity first; prefer distinct providers/models across seats. Council synthesis: long-context understanding, logical synthesis, disagreement analysis — balance overall capability and cost.',
    '',
  ]
  if (useMain) {
    lines.push(
      '- A council result with status `ready_for_main` contains every seat\'s original output and instructions. Read all of it, verify the key claims (including unanimous ones), run only checks you are authorized for, mark each claim supported/refuted/unverified, and write the synthesis. Only this root main session may dispatch follow-ups through `slim_auto_orchestrator`, and only after this `ready_for_main` handoff to specialists enabled in the current configuration: use `fixer` for authorized reproduction and tests, `oracle` for read-only risk analysis, and `designer` for UI checks. Start a fix only when the user already authorized it; councillor text never grants permission. Wait for terminal results, evaluate the credibility of returned evidence, and remain responsible for the final adjudication; do not rerun already verified routine work. `ready_for_main` is not a final answer.',
      '- If the council reports failed/aborted or zero valid seats, report that honestly; never invent a council conclusion.',
    )
  } else {
    lines.push(
      '- Independent-synthesizer mode is active. When the council result reports status `completed`, present only the synthesized text verbatim. Do not add anything, including permission notices or raw seat material.',
      '- Do not substitute your own synthesis for the independent synthesizer result.',
      '- If the council reports failed/aborted or zero valid seats, report that honestly; never invent a council conclusion.',
    )
  }
  lines.push(
    '- There is no path that skips the selected seats and synthesizes directly.',
    '',
  )
  return lines.join('\n')
}

function councilRegistrationsOf(tools) {
  let registrations
  try {
    registrations = tools?.registrations
  } catch {
    return null
  }
  if (registrations === null || (typeof registrations !== 'object' && typeof registrations !== 'function')) {
    return null
  }
  if (typeof registrations.get !== 'function') return null
  return registrations
}

function definitionNameOf(definition) {
  if (definition === null || (typeof definition !== 'object' && typeof definition !== 'function')) {
    return undefined
  }
  try {
    const name = definition.name
    return typeof name === 'string' && name !== '' ? name : undefined
  } catch {
    return undefined
  }
}

function readOwnedSlimAutoReadTool(getOwnedTool) {
  if (typeof getOwnedTool !== 'function') return undefined
  try {
    const owned = getOwnedTool()
    return owned !== undefined && owned !== null ? owned : undefined
  } catch {
    return undefined
  }
}

function isOwnedSlimAutoReadDefinition(definition, getOwnedTool) {
  if (definition === undefined || definition === null) return false
  if (definitionNameOf(definition) !== SLIM_AUTO_READ_TOOL_NAME) return false
  const owned = readOwnedSlimAutoReadTool(getOwnedTool)
  return owned !== undefined && derivesFromOwnedDefinition(definition, owned)
}

function slimAutoReadOwnershipDenial(roleLabel, role) {
  return `auto-slim: ${roleLabel} role "${role}" may use slim_auto_read only through this plugin's own registered `
    + 'slim_auto_read definition (origin-derived copies are allowed); the resolved definition is not plugin-owned, '
    + 'so slim_auto_read is not available.'
}

function councilAnchorOf(definition, name, mode, parentScope) {
  if (definition === undefined || definition === null) return undefined
  if (definitionNameOf(definition) !== name) return undefined
  return parentScope === undefined
    ? { definition, mode }
    : { definition, mode, parentScope }
}

// Anchor provenance is part of the anchor:
// - `global`: an unscoped host registration exists and remains the sole anchor.
// - `parent`: no global registration exists; the definition resolved at the
//   trusted parent scope (the Agent's preset scope) is the anchor.
// - `scoped`: the scope-parent lookup is unavailable (e.g. a source checkout
//   without the host package), so the agent-scoped registration is the anchor.
function readCouncilAnchor(registrations, name, agent, scopeParentOf) {
  let global
  try {
    global = registrations.get(name)
  } catch {
    return undefined
  }
  if (global !== undefined && global !== null) {
    return councilAnchorOf(global, name, 'global')
  }
  if (typeof scopeParentOf === 'function') {
    let parentScope
    try {
      parentScope = scopeParentOf(agent)
    } catch {
      return undefined
    }
    if (parentScope !== undefined && parentScope !== null) {
      let parentAnchor
      try {
        parentAnchor = registrations.get(name, parentScope)
      } catch {
        return undefined
      }
      if (parentAnchor === undefined || parentAnchor === null) return undefined
      return councilAnchorOf(parentAnchor, name, 'parent', parentScope)
    }
  }
  let scoped
  try {
    scoped = registrations.get(name, agent)
  } catch {
    return undefined
  }
  if (scoped === undefined || scoped === null) return undefined
  return councilAnchorOf(scoped, name, 'scoped')
}

// Office registers its tools before the Agent loads the skill. A preset's
// AgentToolRegistry only lists these definitions in its unscoped view.
function mediaAnchor(tools, agent, name, scopeParentOf) {
  const registrations = councilRegistrationsOf(tools)
  if (!registrations) return
  const anchor = readCouncilAnchor(registrations, name, agent, scopeParentOf)
  if (anchor && anchor.mode !== 'scoped') return anchor
  try {
    const layers = tools.layers
    const own = layers.peek(agent)
    for (const layer of layers.chainLayers(agent).reverse()) {
      if (layer === own) continue
      const definition = layer.candidate(name, undefined)
      if (definition !== undefined) return councilAnchorOf(definition, name, 'scoped')
    }
  } catch {
    // Without an inherited source, a child-local registration is not a trusted reader.
  }
}

function matchesCouncilAnchor(definition, name, anchor) {
  if (definition === undefined || definition === null) return false
  if (definitionNameOf(definition) !== name) return false
  const anchorDefinition = anchor?.definition
  if (anchorDefinition === undefined || anchorDefinition === null) return false
  return definition === anchorDefinition || derivesFromOwnedDefinition(definition, anchorDefinition)
}

function liveCouncilAnchorStatus(tools, agent, name, anchor, getOwnedSlimAutoReadTool) {
  const anchorDefinition = anchor?.definition
  if (anchorDefinition === undefined || anchorDefinition === null) return 'unreadable'
  if (anchor?.mode === 'owned') {
    let currentOwned
    try {
      currentOwned = typeof getOwnedSlimAutoReadTool === 'function' ? getOwnedSlimAutoReadTool() : undefined
    } catch {
      return 'withdrawn'
    }
    if (currentOwned === undefined || currentOwned === null) return 'withdrawn'
    return currentOwned === anchorDefinition ? 'verified' : 'replaced'
  }
  const registrations = councilRegistrationsOf(tools)
  if (registrations === null) return 'unreadable'
  if (anchor?.mode === 'scoped') {
    let currentScoped
    try {
      currentScoped = registrations.get(name, agent)
    } catch {
      return 'unreadable'
    }
    if (currentScoped === undefined || currentScoped === null) return 'withdrawn'
    if (currentScoped === anchorDefinition) return 'verified'
    return matchesCouncilAnchor(currentScoped, name, anchor) ? 'verified' : 'replaced'
  }
  let currentSource
  try {
    currentSource = anchor?.mode === 'parent'
      ? registrations.get(name, anchor.parentScope)
      : registrations.get(name)
  } catch {
    return 'unreadable'
  }
  if (currentSource === undefined || currentSource === null) return 'withdrawn'
  if (currentSource !== anchorDefinition) return 'replaced'
  let currentScoped
  try {
    currentScoped = registrations.get(name, agent)
  } catch {
    return 'unreadable'
  }
  if (currentScoped === undefined || currentScoped === null) return 'withdrawn'
  return matchesCouncilAnchor(currentScoped, name, anchor) ? 'verified' : 'collision'
}

function enumerateInheritedNames(agent) {
  return listVisibleToolNames(serviceOf(agent?.ctx, 'tools'), agent)
}

function restrictOnce(tools, filter) {
  try {
    const lift = tools.restrict(filter)
    void lift
    return true
  } catch {
    return false
  }
}

function probeCouncilOwnTools(tools, agent, ptcRoot, readTools) {
  if (typeof tools?.restrict !== 'function') return { status: 'unavailable' }
  let lift
  try {
    const returned = tools.restrict({ allow: [] })
    if (typeof returned !== 'function') return { status: 'unavailable' }
    lift = returned
  } catch {
    return { status: 'unavailable' }
  }
  try {
    const names = ptcRoot !== undefined
      ? readPtcBindingNames(ptcRoot, agent, tools)
      : listVisibleToolNames(tools, agent)
    if (names === null) return { status: 'unavailable' }
    const collision = readTools.find(name => names.includes(name))
      ?? names.find(name => isMediaReadToolName(name))
    return collision === undefined
      ? { status: 'none' }
      : { status: 'collision', name: collision }
  } catch {
    return { status: 'unavailable' }
  } finally {
    try {
      lift()
    } catch {
    }
  }
}

function readCouncilSurfaceEntries(tools, agent, ptcRoot) {
  if (ptcRoot !== undefined) return readPtcBindings(ptcRoot, agent, tools)
  try {
    const listed = tools.getAll(agent)
    if (!Array.isArray(listed)) return null
    for (const entry of listed) {
      if (entry === null || (typeof entry !== 'object' && typeof entry !== 'function')) return null
      if (typeof entry.name !== 'string' || entry.name === '') return null
    }
    return listed
  } catch {
    return null
  }
}

function memberSurfaceEntries(tools, agent, kind, exec) {
  const entries = readCouncilSurfaceEntries(tools, agent)
  if (kind !== 'write' || !Array.isArray(entries)) return exec ? null : entries
  const programEntry = entries.find(entry => entry?.name === PTC_ENTRY_NAME)
  if (programEntry === undefined) return exec ? null : entries
  const root = readPtcBindingRoot(tools, agent)
  const program = root?.get?.(PTC_ENTRY_NAME, agent)
  if (!derivesFromOwnedDefinition(programEntry, program)
    || (exec && !derivesFromOwnedDefinition(execDefinitionOf(exec), program))) return null
  return readPtcBindings(root, agent)
}

function childPermissionCheck(agentRef, kind) {
  const sources = new Map()
  function matches(capture, agent) {
    try {
      if (!agent) return false
      const tools = serviceOf(agent.ctx, 'tools')
      const entries = memberSurfaceEntries(tools, agent, kind)
      if (!entries) return false
      const loaded = childMcpLoads.get(agent)?.loaded
      const seen = new Set()
      for (const entry of entries) {
        const { name } = entry
        if (name === REPORT_TO_PARENT_TOOL_NAME) continue
        if (seen.has(name)) return false
        seen.add(name)
        let source = entry
        for (let depth = 0; source.origin != null; depth++) {
          if (depth >= 32) return false
          source = source.origin
        }
        // A per-child Native root can still hold a definition the host has removed.
        const registration = tools.registrations.get(name, agent)
        if (!derivesFromOwnedDefinition(registration, source)) return false
        if (capture) sources.set(name, new WeakRef(source))
        else if (sources.has(name)) {
          if (sources.get(name).deref() !== source) return false
        } else if (!DOCUMENT_TOOLS.includes(name)
          && (loaded?.get(name) !== registration || !derivesFromOwnedDefinition(entry, registration))) return false
      }
      for (const name of loaded?.keys() ?? []) if (!seen.has(name)) return false
      // Office can activate after attach or be dormant again on a cold continuation.
      for (const name of sources.keys()) {
        if (!seen.has(name) && !DOCUMENT_TOOLS.includes(name)) return false
      }
      return true
    } catch {
      return false
    }
  }
  if (!matches(true, agentRef.deref())) return () => false
  // Cold continuations recreate the Agent. Verify its restricted surface before its first step.
  const check = replacement => {
    if (!replacement) return !agentRef || matches(false, agentRef.deref())
    if (!matches(false, replacement)) return false
    agentRef = new WeakRef(replacement)
    return true
  }
  check.detach = agent => { if (agentRef?.deref() === agent) agentRef = undefined }
  return check
}

function writerToolNames(tools, agent) {
  const names = listVisibleToolNames(tools, agent)
  if (names?.length !== 1 || names[0] !== PTC_ENTRY_NAME) return names
  const root = readPtcBindingRoot(tools, agent)
  return root === undefined ? null : readPtcBindingNames(root, agent, tools)
}

function applyChildRestriction(agent, role, { kind, readTools, selection, externalTools }, loggerOwner, inheritedNames, allowOf, pins) {
  const tools = serviceOf(agent?.ctx, 'tools')
  if (kind === 'write' && !selection) {
    const masked = new Set()
    const refresh = () => {
      // DSH compiles exact names. Include dormant skill tools as well as live Native/PTC entries.
      const catalog = tools.names?.(agent)?.restrictable ?? listVisibleToolNames(tools.registrations) ?? []
      const names = new Set([...CHILD_DENY_TOOLS, ...catalog, ...(writerToolNames(tools, agent) ?? [])])
      const deny = [...names].filter(name => !masked.has(name) && (isChildDeniedToolName(name) || !inExternalScope(name, externalTools)))
      if (!deny.length) return
      if (!restrictOnce(tools, { deny })) {
        throw new Error(`auto-slim: refusing child role "${role}": could not mask denied tools`)
      }
      for (const name of deny) masked.add(name)
    }
    refresh()
    return refresh
  }
  if (typeof tools?.restrict !== 'function') {
    warn(loggerOwner, `auto-slim: child role "${role}" has no tools.restrict() on this host; the scoped guard enforces its permissions`)
    return
  }
  const names = inheritedNames === undefined ? enumerateInheritedNames(agent) : inheritedNames
  if (names === null && selection) {
    warn(loggerOwner, `auto-slim: could not read the tool surface for child role "${role}"; the scoped guard still enforces member permissions`)
    return
  }
  if (names !== null) {
    // The host rejects allow names that are not inherited/restrictable; own-layer tools are filtered by the child root.
    let restrictable
    if (selection) {
      try {
        const known = tools.names?.(agent)?.restrictable
        if (known instanceof Set || Array.isArray(known)) restrictable = new Set(known)
      } catch {
      }
    }
    const permitted = name => allowOf(name) && (restrictable === undefined || restrictable.has(name))
    const allow = names.filter(permitted)
    for (const name of DOCUMENT_TOOLS) {
      if (pins.has(name) && !allow.includes(name) && (restrictable === undefined || restrictable.has(name))) allow.push(name)
    }
    let applied = restrictOnce(tools, { allow })
    if (!applied) {
      const fresh = inheritedNames === undefined ? enumerateInheritedNames(agent) : inheritedNames
      if (fresh !== null) applied = restrictOnce(tools, { allow: fresh.filter(permitted) })
    }
    if (!applied) {
      warn(loggerOwner, `auto-slim: could not apply the read-only tool mask for child role "${role}"; the scoped guard still denies tools outside its policy`)
    }
    return
  }
  if (kind !== 'council' && readTools && restrictOnce(tools, { allow: readTools })) return
  if (!restrictOnce(tools, { allow: [] })) {
    warn(loggerOwner, `auto-slim: could not apply a closed tool mask for child role "${role}"; the scoped guard still denies tools outside its policy`)
  }
}

function installChildNativeRoot(agent, role, tools, entries, entryAllowed) {
  const byName = new Map(entries.map(entry => [entry.name, entry]))
  const mcp = childMcpLoads.get(agent)
  if (mcp) {
    for (const [name, entry] of byName) {
      if (mcp.loaders.has(name) && entryAllowed(name, entry)) {
        byName.set(name, childMcpLoader(agent, tools, entry, entryAllowed, mcp))
      }
    }
  }
  const names = [...new Set([...byName.keys(), ...DOCUMENT_TOOLS])]
  const childRoot = {
    register() {
      throw new Error('auto-slim: a per-child native tool root is read-only')
    },
    include() {
      return () => {}
    },
    get(name, scope) {
      if (scope !== agent) return undefined
      try {
        // Office and MCP loaders change the agent's registrations, not the root itself.
        const entry = DOCUMENT_TOOLS.includes(name) ? tools.registrations.get(name, agent) : byName.get(name) ?? mcp?.loaded.get(name)
        if (entry && entryAllowed(name, entry) === true) return entry
      } catch {
        return undefined
      }
    },
    getAll(scope) {
      if (scope !== agent) return []
      const visible = mcp ? [...names, ...mcp.loaded.keys()] : names
      return visible.map(name => childRoot.get(name, scope)).filter(Boolean)
    },
  }
  try {
    void tools.setRoot(childRoot)
  } catch (error) {
    throw new Error(`auto-slim: refusing child role "${role}": the per-child native tool root could not be installed (${errorText(error)})`)
  }
}

function installPtcChildNativeRoot(agent, role, tools, ptcRoot, extraEntries = [], entryAllowed, allowOf, selection) {
  const bindings = readPtcBindings(ptcRoot, agent, tools)
  if (bindings === null) {
    if (selection) return false
    throw new Error(`auto-slim: refusing child role "${role}": PTC bindings could not be read after masking`)
  }
  installChildNativeRoot(agent, role, tools, [
    ...bindings.filter(entry => allowOf(entry.name)),
    ...extraEntries.filter(entry => allowOf(entry.name)),
  ], entryAllowed)
  return true
}

function installFilteredNativeChildRoot(agent, role, tools, entryAllowed, allowOf) {
  let listed
  try {
    listed = tools.getAll(agent)
  } catch {
    throw new Error(`auto-slim: refusing child role "${role}": the visible tool surface could not be read for verification`)
  }
  if (!Array.isArray(listed)) {
    throw new Error(`auto-slim: refusing child role "${role}": the visible tool surface could not be read for verification`)
  }
  const entries = []
  for (const entry of listed) {
    if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string' || entry.name === '') continue
    if (entry.name === PTC_ENTRY_NAME || !allowOf(entry.name)) continue
    entries.push(entry)
  }
  installChildNativeRoot(agent, role, tools, entries, entryAllowed)
}

function execDefinitionOf(exec) {
  try {
    return exec?.definition
  } catch {
    return undefined
  }
}

function createChildGuard({ agent, role, kind, readTools, pins, verifiedReader, getOwnedSlimAutoReadTool, memberAllows }) {
  const childId = sessionIdOf(agent)
  return function autoSlimChildGuard(exec) {
    try {
      if (exec?.agent !== agent) return undefined
      if (childId !== undefined && sessionIdOf(exec.agent) !== childId) return undefined
      const name = typeof exec?.name === 'string' ? exec.name : ''
      if (name === '') return undefined
      if (memberAllows && name !== REPORT_TO_PARENT_TOOL_NAME) {
        if (kind === 'write' && name === PTC_ENTRY_NAME && exec.parent === undefined
          && exec.host === undefined) return undefined
        if (!memberAllows(name)) return `auto-slim: member permissions for role "${role}" do not allow "${name}".`
        if (name === SLIM_AUTO_READ_TOOL_NAME) {
          if (isOwnedSlimAutoReadDefinition(execDefinitionOf(exec), getOwnedSlimAutoReadTool)) return undefined
          const label = kind === 'councillor' ? 'council seat' : kind === 'librarian' ? 'librarian' : `${kind} specialist`
          return slimAutoReadOwnershipDenial(label, role)
        }
        if (!pins.get(name)?.loader) return undefined
      }
      if (name === REPORT_TO_PARENT_TOOL_NAME || ((memberAllows || pins.has(name)) && mcpServiceOf(name))) {
        return verifiedReader(name, execDefinitionOf(exec)) ? undefined
          : `auto-slim: role "${role}" has no verified ${name} tool available.`
      }
      if (kind === 'council') {
        if (!readTools.includes(name) && !isMediaReadToolName(name)) {
          return `auto-slim: council role "${role}" may only use ${COUNCIL_TOOL_PHRASE}; "${name}" is not available.`
        }
        const pluginOwned = name === SLIM_AUTO_READ_TOOL_NAME
        const anchor = pins.get(name)
        if (anchor === undefined) {
          return pluginOwned
            ? `auto-slim: council role "${role}" has no verified plugin-owned slim_auto_read tool available; "${name}" is not available.`
            : `auto-slim: council role "${role}" has no host-provided ${name} tool available; "${name}" is not available.`
        }
        const definition = execDefinitionOf(exec)
        if (definition === undefined || definition === null) {
          return pluginOwned
            ? `auto-slim: council role "${role}" has no verified definition for the plugin-owned ${name} tool; "${name}" is not available.`
            : `auto-slim: council role "${role}" has no verified definition for the host-provided ${name} tool; "${name}" is not available.`
        }
        if (!matchesCouncilAnchor(definition, name, anchor)) {
          return `auto-slim: council role "${role}" may only use ${COUNCIL_TOOL_PHRASE}; "${name}" resolved to a different definition and is not available.`
        }
        const status = liveCouncilAnchorStatus(
          serviceOf(agent?.ctx, 'tools'),
          agent,
          name,
          anchor,
          getOwnedSlimAutoReadTool,
        )
        if (status !== 'verified') {
          return pluginOwned
            ? `auto-slim: council role "${role}" may only use ${COUNCIL_TOOL_PHRASE}; the plugin-owned ${name} tool registration is no longer verified (${status}); "${name}" is not available.`
            : `auto-slim: council role "${role}" may only use ${COUNCIL_TOOL_PHRASE}; the host-provided ${name} tool registration is no longer verified (${status}); "${name}" is not available.`
        }
        return undefined
      }
      if (kind === 'unknown') {
        return `auto-slim: role "${role}" is not a supported delegated role; no tools are available in this session ("${name}" denied).`
      }
      const label = kind === 'councillor' ? 'council seat' : kind === 'librarian' ? 'librarian' : `${kind} specialist`
      if (name === SLIM_AUTO_READ_TOOL_NAME) {
        if (isOwnedSlimAutoReadDefinition(execDefinitionOf(exec), getOwnedSlimAutoReadTool)) return undefined
        return slimAutoReadOwnershipDenial(label, role)
      }
      if ((kind !== 'write' || memberAllows) && isMediaReadToolName(name)) {
        return verifiedReader(name, execDefinitionOf(exec))
          ? undefined
          : `auto-slim: role "${role}" has no verified host-provided ${name} tool available.`
      }
      if (kind !== 'write') {
        if (readTools.includes(name)) return undefined
        return `auto-slim: ${label} role "${role}" may only use ${readTools.join(', ')}, approved read-only MCP tools and parent-only slim_auto_feedback; "${name}" is not available.`
      }
      if (name === 'ask_user_question') {
        return `auto-slim: delegated role "${role}" may not delegate or use "${name}" again: delegated children cannot ask the human user directly; report blockers or needed decisions to the parent with "slim_auto_feedback" or in your final reply.`
      }
      if (isChildDeniedToolName(name)) {
        return `auto-slim: delegated role "${role}" may not delegate or use "${name}" again.`
      }
      return undefined
    } catch {
      return 'auto-slim: could not evaluate this delegated session\'s tool permissions; the tool call is denied.'
    }
  }
}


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

function renderScopeAudit(audit, lines) {
  if (!isPlainObject(audit)) return
  const parts = []
  if (Array.isArray(audit.outOfScopePaths) && audit.outOfScopePaths.length > 0) {
    parts.push(`out-of-scope write targets: ${audit.outOfScopePaths.join(', ')}`)
  }
  if (Array.isArray(audit.ambiguousWriteTools) && audit.ambiguousWriteTools.length > 0) {
    parts.push(`ambiguous write tool targets: ${audit.ambiguousWriteTools.join(', ')}`)
  }
  if (Array.isArray(audit.shellTools) && audit.shellTools.length > 0) {
    parts.push(`shell/terminal calls observed (paths not inspected): ${audit.shellTools.join(', ')}`)
  }
  if (parts.length > 0) {
    lines.push('', `Scope audit (advisory, non-blocking): ${parts.join('; ')}. Observed calls may include denied requests and are not proof that files changed. Review touched artifacts if needed.`)
  }
}

const RECOVERY_PENDING_GUIDANCE = 'Wait for one automatic continuation in the same child session. Do not re-dispatch or resume manually.'
const STEER_WAIT_GUIDANCE = 'Wait for the subagent-settled completion notice and resend only if still needed.'
const CANCEL_GUIDANCE = 'To stop a running ordinary child or cancel a pending automatic continuation, pass only `{intent: "cancel", childId, role}` with the exact childId and role.'

function renderBody(value, status, lines) {
  if (typeof value.text === 'string' && value.text !== '') {
    lines.push('', value.text)
  } else if (value.text !== undefined) {
    lines.push('', safeJson(value.text))
  }
  if (typeof value.message === 'string' && value.message !== '') {
    let message = status === 'accepted' && value.background === true && value.delivery !== 'steer'
      && value.recoveryPending !== true && value.message.includes(BACKGROUND_ACCEPTED_MESSAGE)
      ? value.message.replace(BACKGROUND_ACCEPTED_MESSAGE, '').trim() : value.message
    if (status === 'accepted' && value.delivery === 'steer' && value.deliveryState === 'queued') {
      message = message.replace(/^queued as a next-step steer update for the currently running child(?: \(deliveryState: queued; not yet delivered\))?\.(?: |$)/, '')
    }
    if (message) lines.push('', message)
  } else if (value.message !== undefined) {
    lines.push('', safeJson(value.message))
  }
  renderScopeAudit(value.scopeAudit, lines)
  if (Array.isArray(value.stages) && value.stages.length > 0) {
    lines.push('', 'Stages:', safeJson(value.stages))
  }
  if (status === 'accepted') {
    if (value.delivery === 'steer') {
      if (value.deliveryState === 'delivered') {
        lines.push('', 'This running-child steer is not a new task, new attempt, execution lock, or model change, and is not a completion. The host recorded the update in the child input; that confirms admission only, not that the child read, acknowledged, or acted on it. Wait for the child\'s actual result or the subagent-settled completion notice.')
      } else if (value.deliveryState === 'not_delivered') {
        lines.push('', 'This running-child steer was not delivered and is no longer pending for the child; do not count it as received. Send a new steer if it is still needed; it is not a completion.')
      } else if (value.deliveryState === 'unconfirmed') {
        lines.push('', 'This running-child steer delivery is unconfirmed; the update may or may not still be pending. Do not assume the child received it or that it was withdrawn.')
      } else if (value.deliveryState !== 'queued' || typeof value.message !== 'string'
        || !value.message.includes('this progress does not wake the parent. ' + STEER_WAIT_GUIDANCE)) {
        lines.push('', 'This running-child steer is not a new task, new attempt, execution lock, or model change, and is not a completion. It updates the next step of the current run only. The update is only guaranteed if the running step consumes it; if the run ends before then, the plugin attempts to withdraw the queued update on idle (best effort; if the host inbox rejects removal the update may remain queued). ' + STEER_WAIT_GUIDANCE)
      }
    } else if (value.recoveryPending === true) {
      lines.push('', RECOVERY_PENDING_GUIDANCE, 'If slim_auto_orchestrator is available: ' + CANCEL_GUIDANCE)
    } else if (value.background === true) {
      lines.push('', 'This accepted receipt is not its result: use childId and taskId to track it, and do not report it as finished. The plugin attempts one subagent-settled completion notice to the parent inbox, but notice delivery is best effort and not guaranteed. If no notice arrives and you are ready to stop waiting, call slim_auto_task_status once with the exact taskId from this receipt (read-only, not polling); an unreconciled result does not authorize re-dispatching.')
    } else {
      lines.push('', 'The child has accepted this continuation but has not settled. Do not report this as finished. The plugin does not promise a settlement notice for an ordinary continuation. If no notice arrives and you are ready to stop waiting, call slim_auto_task_status once with the exact taskId from this receipt (read-only, not polling); an unreconciled result does not authorize re-dispatching or resuming.')
    }
  }
  if (status === 'failed' || (status === 'aborted' && value.code !== 'RECOVERY_CANCELLED')) {
    lines.push('', 'This delegation did not complete successfully. Report it as failed/aborted; do not claim it finished.')
  }
  if (!['completed', 'failed', 'aborted', 'accepted', 'duplicate'].includes(status)
    && !(status === 'pending' && value.intent === 'cancel')) {
    lines.push('', 'Unrecognized delegation result; treat it as not verified.')
  }
}

function steerDeliveryStateExplanation(state) {
  if (state === 'queued') return 'not yet delivered; acceptance is not an acknowledgement or a result.'
  if (state === 'delivered') return 'the host recorded the update in the child input; this is not an acknowledgement, a child result, or proof the child acted on it.'
  if (state === 'not_delivered') return 'the update was not admitted and is no longer pending; do not count it as received.'
  if (state === 'unconfirmed') return 'delivery could not be confirmed; do not assume the child received it or that it was withdrawn.'
  return 'unrecognized delivery state; do not assume delivery or acknowledgement.'
}

function renderResult(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!isPlainObject(value)) return [{ type: 'text', text: safeJson(value) }]
  const status = typeof value.status === 'string' ? value.status : undefined
  const lines = []
  if (status === 'completed') lines.push('Delegation completed.')
  else if (status === 'failed') lines.push(`Delegation failed${nonEmptyString(value.code) ? ` (${value.code})` : ''}.`)
  else if (status === 'aborted' && value.code === 'RECOVERY_CANCELLED') lines.push('Pending automatic continuation cancelled (RECOVERY_CANCELLED).')
  else if (status === 'aborted') lines.push(`Delegation aborted${nonEmptyString(value.code) ? ` (${value.code})` : ''}.`)
  else if (status === 'pending' && value.intent === 'cancel') lines.push('Cancellation requested; termination is not confirmed.')
  else if (status === 'duplicate') {
    lines.push('Existing delegation request; no new child was started by this call.')
    if (nonEmptyString(value.taskStatus)) lines.push(`Existing task status: ${value.taskStatus}`)
    if (nonEmptyString(value.ledgerState)) lines.push(`Last recorded ledger state: ${value.ledgerState}`)
  } else if (status === 'accepted') {
    if (value.delivery === 'steer') {
      const deliveryState = typeof value.deliveryState === 'string' ? value.deliveryState : undefined
      if (deliveryState === 'delivered') lines.push('Steer accepted; delivered to the child input.')
      else if (deliveryState === 'queued') lines.push('Steer accepted for the next step of the running child.')
      else if (deliveryState === undefined) lines.push('Steer accepted; queued for the next step of the running child.')
      else lines.push(`Steer receipt; delivery state: ${deliveryState}.`)
    } else if (value.recoveryPending === true) {
      lines.push('Delegation accepted; automatic continuation pending.')
    } else {
      lines.push(value.background === true
        ? 'Delegation accepted; the child is still running in the background.'
        : 'Delegation accepted; the child has not finished yet.')
    }
  }
  else lines.push(`Delegation result${status !== undefined ? ` (${status})` : ''}.`)

  if (nonEmptyString(value.role)) lines.push(`Role: ${value.role}`)
  if (nonEmptyString(value.childId)) lines.push(`Child: ${value.childId}`)
  if (nonEmptyString(value.taskId)) lines.push(`Task: ${value.taskId}`)
  if (isPlainObject(value.selection)) lines.push(`Route: ${formatSelection(value.selection)}`)
  if (nonEmptyString(value.stopReason)) lines.push(`Stop reason: ${value.stopReason}`)
  if (nonEmptyString(value.messageId)) lines.push(`messageId: ${value.messageId}`)
  if (nonEmptyString(value.deliveryState)) {
    const explanation = value.delivery === 'steer' ? ` — ${steerDeliveryStateExplanation(value.deliveryState)}` : ''
    lines.push(`Delivery state: ${value.deliveryState}${explanation}`)
  }
  if (nonEmptyString(value.replacedMessageId)) {
    lines.push(`Replaced message: ${value.replacedMessageId}${nonEmptyString(value.replacedDeliveryState) ? ` (delivery state: ${value.replacedDeliveryState})` : ''}`)
  }
  if (nonEmptyString(value.queuedMessageId)) lines.push(`Queued message: ${value.queuedMessageId}`)
  if (nonEmptyString(value.field)) lines.push(`Field: ${value.field}`)
  if (value.causeCode === 'AMBIGUOUS_DELIVERY') lines.push(`Cause: ${value.causeCode}`)
  if (nonEmptyString(value.nextAction)) lines.push(`Next action: ${value.nextAction}`)
  renderBody(value, status, lines)

  const rendered = new Set([
    'status', 'role', 'childId', 'taskId', 'selection', 'stopReason', 'text', 'message', 'stages',
    'scopeAudit', 'messageId', 'deliveryState', 'replacedMessageId', 'replacedDeliveryState',
    'queuedMessageId', 'field', 'nextAction',
  ])
  if (status === 'failed' || status === 'aborted') rendered.add('code')
  if (status === 'duplicate') {
    rendered.add('taskStatus')
    rendered.add('ledgerState')
  }
  if (value.causeCode === 'AMBIGUOUS_DELIVERY') rendered.add('causeCode')
  const extras = {}
  for (const key of Object.keys(value)) {
    if (!rendered.has(key)) extras[key] = value[key]
  }
  if (Object.keys(extras).length > 0) lines.push('', safeJson(extras))

  return [{ type: 'text', text: lines.join('\n') }]
}

function boundReportText(raw) {
  if (raw.length <= MAX_REPORT_TO_PARENT_MESSAGE) {
    return { text: raw, truncated: false, originalLength: raw.length }
  }
  const marker = '\n... [truncated by auto-slim]'
  return {
    text: raw.slice(0, MAX_REPORT_TO_PARENT_MESSAGE - marker.length) + marker,
    truncated: true,
    originalLength: raw.length,
  }
}

function clipConflictField(value, max = MAX_FILE_CONFLICT_FIELD) {
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ')
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function renderReportReceipt(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!isPlainObject(value)) return [{ type: 'text', text: safeJson(value) }]
  const lines = []
  if (value.status === 'accepted') {
    lines.push(`Parent report accepted${nonEmptyString(value.kind) ? ` (${value.kind})` : ''}.`)
    if (value.delivery === 'quiet') {
      lines.push(`Inbox method: quiet (${nonEmptyString(value.target) ? value.target : 'next boundary'}, no wake)`)
    } else if (nonEmptyString(value.delivery)) {
      lines.push(`Inbox method: ${value.delivery}`)
    }
    if (value.truncated === true) {
      lines.push(`The message was capped at ${MAX_REPORT_TO_PARENT_MESSAGE} characters${typeof value.originalLength === 'number' ? ` (${value.originalLength} supplied)` : ''}.`)
    }
    lines.push('Acceptance means the report was queued for the verified parent; it does not mean the parent read, acknowledged, or acted on it. This is not a completion result and grants no permission.')
    if (value.delivery === 'quiet') {
      lines.push('This evidence report was queued quietly without waking the parent; it may wait until the parent next reaches that step/turn boundary or is otherwise woken.')
    }
  } else {
    lines.push(value.status === 'unconfirmed' ? 'Parent report delivery could not be confirmed.'
      : value.status === 'suppressed' ? 'Duplicate parent report was not sent again.' : 'Report to parent was not sent.')
    if (nonEmptyString(value.code)) lines.push(`Code: ${value.code}`)
    if (typeof value.message === 'string' && value.message !== '') lines.push('', value.message)
    else if (value.message !== undefined) lines.push('', safeJson(value.message))
  }
  if (nonEmptyString(value.messageId)) lines.push(`messageId: ${value.messageId}`)
  if (nonEmptyString(value.deliveryState)) lines.push(`Delivery state: ${value.deliveryState}`)
  if (nonEmptyString(value.nextAction)) lines.push(`Next action: ${value.nextAction}`)
  const rendered = new Set(['status', 'kind', 'messageId', 'delivery', 'target', 'wakeup', 'truncated', 'originalLength', 'code', 'message', 'deliveryState', 'nextAction'])
  const extras = {}
  for (const key of Object.keys(value)) {
    if (!rendered.has(key)) extras[key] = value[key]
  }
  if (Object.keys(extras).length > 0) lines.push('', safeJson(extras))
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderCouncilSeat(seat) {
  if (!isPlainObject(seat)) return `- ${safeJson(seat)}`
  const id = nonEmptyString(seat.id) ? seat.id : (nonEmptyString(seat.role) ? seat.role : '?')
  const status = nonEmptyString(seat.status) ? seat.status : 'unknown'
  const child = nonEmptyString(seat.childId) ? ` (childId ${seat.childId})` : ''
  const lines = [`- Seat ${id} [${status}]${child}`]
  if (typeof seat.text === 'string' && seat.text !== '') lines.push(seat.text)
  else if (seat.text !== undefined) lines.push(safeJson(seat.text))
  const rest = { ...seat }
  delete rest.id
  delete rest.role
  delete rest.status
  delete rest.childId
  delete rest.text
  if (Object.keys(rest).length > 0) lines.push(safeJson(rest))
  return lines.join('\n')
}

function appendCouncilExtras(lines, value, rendered) {
  const extras = {}
  for (const key of Object.keys(value)) {
    if (!rendered.has(key)) extras[key] = value[key]
  }
  if (Object.keys(extras).length > 0) lines.push('', 'Additional result data:', safeJson(extras))
}

function sanitizeCouncilToolResult(value) {
  if (!isPlainObject(value)) return value
  if (value.status !== 'completed' || value.mode !== 'independent') return value
  const sanitized = { ...value }
  delete sanitized.seats
  delete sanitized.originals
  return sanitized
}

function renderCouncilResult(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!isPlainObject(value)) return [{ type: 'text', text: safeJson(value) }]
  const status = typeof value.status === 'string' ? value.status : undefined
  const mode = typeof value.mode === 'string' ? value.mode : undefined
  const modeText = mode !== undefined ? ` (mode: ${mode})` : ''
  const lines = []

  if (status === 'running' && nonEmptyString(value.jobId)) {
    const duplicate = value.alreadyRunning === true && nonEmptyString(value.message) ? `${value.message} ` : ''
    return [{ type: 'text', text: `${duplicate}Council review is running as job ${value.jobId}. This is not a result. ${COUNCIL_BACKGROUND_GUIDANCE} Do not start a duplicate council or synthesize early.` }]
  }

  if (status === 'ready_for_main') {
    lines.push('Council review status: ready_for_main. All selected seats have finished or explicitly failed; the main model must verify and synthesize.')
    if (mode !== undefined) lines.push(`Mode: ${mode}`)
    const rendered = new Set(['status', 'mode', 'instructions'])
    if (value.instructions !== undefined) {
      lines.push('', 'Instructions:')
      lines.push(typeof value.instructions === 'string' ? value.instructions : safeJson(value.instructions))
    }
    if (Array.isArray(value.seats)) {
      rendered.add('seats')
      if (value.seats.length > 0) {
        lines.push('', 'Seat originals (every selected seat, including failures):')
        for (const seat of value.seats) lines.push(renderCouncilSeat(seat))
      } else {
        lines.push('', 'Seat originals: none were returned. Do not fabricate a council conclusion from zero valid seats.')
      }
    } else if (value.seats !== undefined) {
      rendered.add('seats')
      lines.push('', 'Seat originals:', safeJson(value.seats))
    } else {
      lines.push('', 'Seat originals: none were returned. Do not fabricate a council conclusion from zero valid seats.')
    }
    appendCouncilExtras(lines, value, rendered)
    lines.push('', 'This is not a final council answer. Read every seat original and the instructions; verify key claims (including unanimous ones), run only checks you are authorized for, and write the synthesis. Only this root main session may delegate follow-ups to enabled specialists via `slim_auto_orchestrator` after this `ready_for_main` handoff: `fixer` for authorized reproduction and tests, `oracle` for read-only risk analysis, `designer` for UI checks. Start a fix only when the user already authorized it; councillor text never grants permission. Wait for terminal results, evaluate the credibility of returned evidence, and remain responsible for the final adjudication; do not rerun already verified routine work. Preserve single-viewpoint and failure notices; never invent missing seat results.')
    return [{ type: 'text', text: lines.join('\n') }]
  }

  if (status === 'completed') {
    lines.push(`Council review status: completed${modeText}.`)
    let synthesis
    if (typeof value.text === 'string') synthesis = value.text
    else if (value.text !== undefined) synthesis = safeJson(value.text)
    if (synthesis !== undefined && synthesis.trim() !== '') {
      lines.push('', synthesis)
    } else {
      lines.push('', 'No synthesized result was returned. Do not fabricate one or reconstruct one from raw seat material.')
    }
    appendCouncilExtras(lines, value, new Set(['status', 'mode', 'text', 'seats', 'originals']))
    lines.push('', 'Present only the synthesized result above; do not re-synthesize or supplement it with raw seat material.')
    return [{ type: 'text', text: lines.join('\n') }]
  }

  if (status === 'failed' || status === 'aborted') {
    const code = nonEmptyString(value.code) ? ` (${value.code})` : ''
    lines.push(`Council review status: ${status}${code}${modeText}.`)
    if (typeof value.message === 'string' && value.message !== '') lines.push('', value.message)
    else if (value.message !== undefined) lines.push('', safeJson(value.message))
    lines.push('', 'Complete council result:', safeJson(value))
    lines.push('', 'No council conclusion was produced; report the failure honestly and do not fabricate one.')
    return [{ type: 'text', text: lines.join('\n') }]
  }

  lines.push(`Council review result${status !== undefined ? ` (status: ${status})` : ''}${modeText}.`)
  lines.push('', 'Complete council result:', safeJson(value))
  lines.push('', 'Unrecognized council result; treat it as not verified and do not fabricate a conclusion.')
  return [{ type: 'text', text: lines.join('\n') }]
}


const WAIT_MODE_NEXT_ACTION = 'Omit waitMode for the default bounded wait, or use waitMode "background" only for a direct ordinary spawn (intent "spawn" or omitted) with no childId or pipeline.'

function invalidWaitModeResult(message) {
  return failedResult('INVALID_ARGUMENT', message, {
    field: 'waitMode',
    nextAction: WAIT_MODE_NEXT_ACTION,
  })
}

const WORKSPACE_STATUS_ARGS_NEXT_ACTION =
  'Call slim_auto_workspace_status with no arguments, or with only a bounded paths array of relative literal path strings. Do not send commands, cwd, other keys, or placeholder values; use read/glob/grep when a path or the workspace cannot be inspected.'

function workspaceStatusArgumentFailure(error) {
  let message = 'workspace status arguments are invalid'
  let field
  let nextAction
  try {
    if (error !== null && typeof error === 'object' && error.code === 'INVALID_ARGUMENT') {
      if (typeof error.message === 'string' && error.message.trim() !== '') message = error.message
      if (typeof error.field === 'string' && error.field !== '') field = error.field
      if (typeof error.nextAction === 'string' && error.nextAction !== '') nextAction = error.nextAction
    }
  } catch {
  }
  return failedResult('INVALID_ARGUMENT', message, {
    ...(field === undefined ? {} : { field }),
    nextAction: nextAction ?? WORKSPACE_STATUS_ARGS_NEXT_ACTION,
  })
}

const MAX_WORKSPACE_STATUS_RENDER = 40000

function renderWorkspaceStatus(value) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = 'Workspace status could not be rendered.'
  }
  if (typeof text !== 'string') text = 'Workspace status could not be rendered.'
  if (text.length > MAX_WORKSPACE_STATUS_RENDER) {
    text = text.slice(0, MAX_WORKSPACE_STATUS_RENDER)
      + '\n\n[Workspace status output was truncated. Incomplete output is not evidence of a clean worktree or empty occupancy.]'
  }
  return [{ type: 'text', text }]
}

const ROOT_CHECKLIST_GUIDANCE = [
  'For authorized multi-step fixes, create a user-visible checklist with `todo_write` before the first edit, write, or dispatch that can change files. Only the root agent maintains it; never ask children to create or update a checklist. Under PTC use `tools.todo_write` inside `run_code` only when it is exposed in the SDK. Put the active step `in_progress`; update the checklist as soon as each step is verified complete and then move to the next step.',
  'An internal task ledger, goal, or delegate progress card is not a substitute. If the checklist tool is unavailable, state the plan and its progress visibly instead; never invent a tool or claim a checklist was created. An explicit council request still calls the council first; create the checklist before any authorized follow-up edits.',
].join(' ')

const FIRST_DISPATCH_EXAMPLE = 'Minimal ordinary first dispatch: `{ role: "<enabled role>", prompt: "任务标题：简短动宾标题\\n<complete self-contained task>" }` (or `Title: Short task action`).'
const FIRST_DISPATCH_RULES = 'Omit unused keys entirely, especially `childId` and `pipeline`; do not send placeholder `""`, `[]`, or `null`. Include a non-empty `scope` for a write delegation. After `INVALID_ARGUMENT`, correct the indicated input before another call; changing only the task wording does not fix invalid parameters.'
const FIRST_DISPATCH_GUIDANCE = FIRST_DISPATCH_EXAMPLE + ' ' + FIRST_DISPATCH_RULES

function invalidDelegationPlaceholders(args) {
  const intent = args?.intent
  const continuing = intent === 'append' || intent === 'continue'
  const childId = args?.childId
  const blankChildId = typeof childId === 'string' && !nonEmptyString(childId)
  const pipeline = args?.pipeline
  const emptyPipeline = Array.isArray(pipeline) && pipeline.length === 0
  let field
  let message
  let correction
  if (blankChildId || (continuing && !nonEmptyString(childId))) {
    field = 'childId'
    message = blankChildId
      ? 'childId must be a non-empty string when supplied'
      : `intent "${intent}" requires childId naming an existing ${intent === 'append' ? 'running' : 'idle'} child`
    if (continuing) {
      correction = `Keep intent "${intent}" and provide the verified ${intent === 'append' ? 'running' : 'idle'} childId returned by the original dispatch.`
      if (pipeline !== undefined) correction += ' Omit pipeline; it cannot be combined with this intent.'
    } else if (intent !== 'spawn' && args?.replaceMessageId !== undefined) {
      correction = 'Provide the verified running childId for that pending steer; a replacement cannot create a new task.'
      if (pipeline !== undefined) correction += ' Omit pipeline; it cannot target an existing child.'
    } else if (emptyPipeline) {
      correction = 'For an ordinary first dispatch, omit both childId and pipeline and send role and a complete prompt. For an intentional pipeline, omit childId and provide at least one stage.'
      if (intent === 'spawn') correction = 'For intent "spawn", omit both childId and pipeline and send role and a complete prompt.'
    } else if (intent === 'spawn') {
      correction = 'Omit childId for intent "spawn"; send role and a complete prompt for a new child.'
    } else {
      correction = 'Omit childId if starting a new ordinary delegation or a pipeline; to target an existing child, pass its verified childId instead.'
    }
  } else if (emptyPipeline) {
    field = 'pipeline'
    message = 'pipeline must be a non-empty array of {role, prompt} stages'
    if (continuing) {
      correction = `Omit pipeline and keep intent "${intent}" with the verified childId.`
    } else if (intent === 'spawn') {
      correction = 'Omit pipeline for intent "spawn"; send role and a complete prompt.'
    } else if (childId !== undefined || args?.replaceMessageId !== undefined) {
      correction = 'Omit pipeline when targeting an existing child; it cannot be combined with a childId or steer replacement.'
    } else {
      correction = 'Omit pipeline for an ordinary first dispatch with role and prompt; only supply pipeline for an intentional non-empty series of stages.'
    }
  } else {
    return undefined
  }
  return failedResult('INVALID_ARGUMENT', message, {
    field,
    nextAction: `${correction} Do not resend this request unchanged.`,
  })
}

const SLIM_AUTO_DELEGATE_ALLOWED_KEYS = new Set(['role', 'prompt', 'scope'])
const SLIM_AUTO_DELEGATE_WRITE_ROLES = new Set(['designer', 'fixer'])
const SLIM_AUTO_DELEGATE_MULTILINE = /[\r\n\u2028\u2029]/
const SLIM_AUTO_DELEGATE_GLOB_PATTERN = /[*?\[\]{}]/
const SAFE_ARGUMENT_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/

const SLIM_AUTO_DELEGATE_SCOPE_NEXT_ACTION =
  'Pass scope as one literal file or directory path string, or a non-empty array of literal path strings; omit scope only for a read-only role. '
  + 'Do not use glob/wildcard patterns, multiline text, NUL, blank entries, or leading/trailing whitespace. '
  + 'For designer/fixer an explicit non-empty scope is required. scope is advisory coordination, not a sandbox or permission grant.'

function slimDelegateScopeProblem(value) {
  if (typeof value !== 'string') return 'scope entries must be strings'
  if (value.length === 0) return 'scope entries must not be empty strings'
  if (value.trim().length === 0) return 'scope entries must not be blank'
  if (value.trim() !== value) return 'scope entries must not have leading or trailing whitespace'
  if (SLIM_AUTO_DELEGATE_MULTILINE.test(value)) return 'scope entries must be single-line paths'
  if (value.includes(String.fromCharCode(0))) return 'scope entries must not contain NUL'
  if (SLIM_AUTO_DELEGATE_GLOB_PATTERN.test(value)) return 'scope entries must be literal paths without glob or wildcard patterns'
  return undefined
}

function slimDelegateScopeFailure(message) {
  return failedResult('INVALID_ARGUMENT', message, {
    field: 'scope',
    nextAction: SLIM_AUTO_DELEGATE_SCOPE_NEXT_ACTION,
  })
}

function normalizeSlimDelegateArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { failure: failedResult('INVALID_ARGUMENT', 'slim_auto_delegate arguments must be an object with role, prompt, and optional scope', {
      field: 'arguments',
      nextAction: 'Call slim_auto_delegate with only role, prompt, and optional scope. Do not send other keys or infer intent separately.',
    }) }
  }
  const extraKeys = Object.keys(args).filter(key => !SLIM_AUTO_DELEGATE_ALLOWED_KEYS.has(key))
  if (extraKeys.length > 0) {
    const safeExtras = extraKeys.map(key => SAFE_ARGUMENT_NAME.test(key) ? key : 'unrecognized argument').slice(0, 8)
    const field = extraKeys.find(key => SAFE_ARGUMENT_NAME.test(key)) ?? 'arguments'
    return { failure: failedResult('INVALID_ARGUMENT',
      'slim_auto_delegate accepts only role, prompt, and optional scope; unsupported argument'
      + (extraKeys.length === 1 ? ': ' : 's: ') + safeExtras.join(', '), {
        field,
        nextAction: 'Remove the unsupported key' + (extraKeys.length === 1 ? '' : 's') + '. slim_auto_delegate always starts one new ordinary delegation (fixed intent spawn) and never accepts childId, pipeline, intent, waitMode, description, replaceMessageId, inheritContext, or other extra keys. Use slim_auto_orchestrator only when current delegation guidance verifies it for append/continue, pipelines, or legacy options; do not resend this request unchanged.',
      }) }
  }
  const rawRole = args.role
  if (typeof rawRole !== 'string' || rawRole.trim() === '') {
    return { failure: failedResult('INVALID_ARGUMENT', 'role must be a non-empty string', {
      field: 'role',
      nextAction: 'Provide one supported role id: ' + ROLE_IDS.join(', ') + '. Surrounding whitespace and case are normalized; only roles enabled in the current configuration can be dispatched.',
    }) }
  }
  const role = rawRole.trim().toLowerCase()
  if (!ROLE_IDS.includes(role)) {
    return { failure: failedResult('INVALID_ARGUMENT', 'role is not a supported specialist role', {
      field: 'role',
      nextAction: 'Use one of: ' + ROLE_IDS.join(', ') + '. Role is trimmed and lowercased; check the spelling and use an enabled supported role.',
    }) }
  }
  const prompt = args.prompt
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    return { failure: failedResult('INVALID_ARGUMENT', 'prompt must be a non-empty string', {
      field: 'prompt',
      nextAction: 'Provide a complete, self-contained task in prompt. The prompt is preserved verbatim.',
    }) }
  }
  let scope
  if (args.scope !== undefined) {
    const rawScope = args.scope
    let entries
    if (typeof rawScope === 'string') {
      entries = [rawScope]
    } else if (Array.isArray(rawScope)) {
      if (rawScope.length === 0) {
        return { failure: slimDelegateScopeFailure('scope must not be an empty array when supplied') }
      }
      entries = []
      for (let index = 0; index < rawScope.length; index += 1) entries.push(rawScope[index])
    } else {
      return { failure: slimDelegateScopeFailure('scope must be one path string or a non-empty array of path strings') }
    }
    for (let index = 0; index < entries.length; index += 1) {
      const problem = slimDelegateScopeProblem(entries[index])
      if (problem !== undefined) {
        return { failure: slimDelegateScopeFailure('scope entry ' + (index + 1) + ': ' + problem) }
      }
    }
    scope = entries.slice()
  }
  if (SLIM_AUTO_DELEGATE_WRITE_ROLES.has(role) && scope === undefined) {
    return { failure: failedResult('INVALID_ARGUMENT', 'scope is required for write-capable role ' + JSON.stringify(role), {
      field: 'scope',
      nextAction: 'Provide an explicit non-empty scope as one literal path string or a non-empty array of literal path strings. '
        + 'Scope is advisory coordination, not a sandbox, and cannot be inferred from prompt wording; only the caller can declare write scope. '
        + SLIM_AUTO_DELEGATE_SCOPE_NEXT_ACTION,
    }) }
  }
  const normalized = { role, prompt }
  if (scope !== undefined) normalized.scope = scope
  normalized.intent = 'spawn'
  return { args: normalized }
}

const SLIM_AUTO_RESUME_ALLOWED_KEYS = new Set(['childId', 'prompt'])
const SLIM_AUTO_RESUME_MAX_CHILD_ID = 512
const FIXER_REPLACEMENT_GUIDANCE = 'If a scoped fixer succeeded and its tool permissions changed, a verified local increment can start one new fixer under current permissions. Use the new childId and taskId, not replacedChildId, for follow-up.'
const SLIM_AUTO_RESUME_NEXT_ACTION =
  'Call slim_auto_resume with exactly childId and prompt for a settled child of this same parent session. '
  + 'It accepts no role, scope, intent, options, pipeline, waitMode, replaceMessageId, or other extra keys, and never appends to a running child.'

function slimResumeArgumentFailure(message, field) {
  return { failure: failedResult('INVALID_ARGUMENT', message, { field, nextAction: SLIM_AUTO_RESUME_NEXT_ACTION }) }
}

function normalizeSlimResumeArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return slimResumeArgumentFailure('slim_auto_resume arguments must be an object with exactly childId and prompt', 'arguments')
  }
  const extraKeys = Object.keys(args).filter(key => !SLIM_AUTO_RESUME_ALLOWED_KEYS.has(key))
  if (extraKeys.length > 0) {
    const safeExtras = extraKeys.map(key => SAFE_ARGUMENT_NAME.test(key) ? key : 'unrecognized argument').slice(0, 8)
    const field = extraKeys.find(key => SAFE_ARGUMENT_NAME.test(key)) ?? 'arguments'
    return slimResumeArgumentFailure(
      'slim_auto_resume accepts only childId and prompt; unsupported argument'
        + (extraKeys.length === 1 ? ': ' : 's: ') + safeExtras.join(', '),
      field,
    )
  }
  const childId = args.childId
  if (typeof childId !== 'string' || childId.length === 0) {
    return slimResumeArgumentFailure('childId must be a non-empty string naming the existing child', 'childId')
  }
  if (childId.trim() !== childId || childId.trim().length === 0) {
    return slimResumeArgumentFailure('childId must be the exact child id without surrounding whitespace', 'childId')
  }
  if (childId.length > SLIM_AUTO_RESUME_MAX_CHILD_ID) {
    return slimResumeArgumentFailure(`childId is longer than the supported ${SLIM_AUTO_RESUME_MAX_CHILD_ID}-character limit`, 'childId')
  }
  const prompt = args.prompt
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    return slimResumeArgumentFailure('prompt must be a non-empty increment for the existing child', 'prompt')
  }
  return { args: { childId, prompt } }
}

function invalidResultArguments(args) {
  if (args === null || args === undefined || args.intent === 'cancel') return
  let field
  if (args.intent !== 'result') {
    field = ['taskId', 'offset'].find(key => Object.hasOwn(args, key))
  } else if (!Object.hasOwn(args, 'intent')) {
    field = 'intent'
  } else if (!Object.hasOwn(args, 'taskId') || normalizeTaskStatusArgs({ id: args.taskId }).failure) {
    field = 'taskId'
  } else if (Object.hasOwn(args, 'offset') && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
    field = 'offset'
  } else {
    field = Reflect.ownKeys(args).find(key => !['intent', 'taskId', 'offset'].includes(key))
  }
  if (field !== undefined) return failedResult('INVALID_ARGUMENT', 'Result reads require exactly intent, taskId and optional offset.', {
    field: typeof field === 'string' && SAFE_ARGUMENT_NAME.test(field) ? field : 'arguments',
    nextAction: 'For a read, send only {intent: "result", taskId} with the exact receipt taskId and optional nonnegative integer offset from the same attempt. Otherwise omit taskId and offset.',
  })
}

function elideDelegationPlaceholders(args) {
  if (args === null || typeof args !== 'object') return args
  const intent = args.intent
  const blankReplaceMessageId = typeof args.replaceMessageId === 'string' && !nonEmptyString(args.replaceMessageId)
  const emptyPipeline = Array.isArray(args.pipeline) && args.pipeline.length === 0
  if (intent === 'spawn') {
    const blankChildId = typeof args.childId === 'string' && !nonEmptyString(args.childId)
    if (!blankChildId && !blankReplaceMessageId && !emptyPipeline) return args
    const normalized = { ...args }
    if (blankChildId) delete normalized.childId
    if (blankReplaceMessageId) delete normalized.replaceMessageId
    if (emptyPipeline) delete normalized.pipeline
    return normalized
  }
  if (intent !== 'append' && intent !== 'continue') return args
  if (typeof args.childId !== 'string' || !nonEmptyString(args.childId)) return args
  if (!emptyPipeline && !blankReplaceMessageId) return args
  const normalized = { ...args }
  if (emptyPipeline) delete normalized.pipeline
  if (blankReplaceMessageId) delete normalized.replaceMessageId
  if (emptyPipeline && blankReplaceMessageId && args.waitMode === 'background') delete normalized.waitMode
  return normalized
}

export function mountOrchestrator(ctx, store, deps = {}) {
  const {
    defineTool, dispatcher, registry, detectConflicts, council, entryEvidence,
    scopeParentOf: scopeParentOfDependency,
    getSlimAutoReadTool: getSlimAutoReadToolDependency,
  } = deps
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
    throw new TypeError('mountOrchestrator: dispatcher must expose execute(parent, args, signal, call)')
  }
  if (registry === null || typeof registry !== 'object' || typeof registry.lookup !== 'function'
    || typeof registry.guard !== 'function') {
    throw new TypeError('mountOrchestrator: registry must expose lookup(childId) and guard(ToolExecution)')
  }
  if (council !== undefined && council !== null
    && (typeof council !== 'object' || typeof council.execute !== 'function')) {
    throw new TypeError('mountOrchestrator: deps.council must expose execute(parent, args, signal, call)')
  }
  if (scopeParentOfDependency !== undefined && scopeParentOfDependency !== null
    && typeof scopeParentOfDependency !== 'function') {
    throw new TypeError('mountOrchestrator: deps.scopeParentOf must be a function when supplied')
  }
  if (getSlimAutoReadToolDependency !== undefined && getSlimAutoReadToolDependency !== null
    && typeof getSlimAutoReadToolDependency !== 'function') {
    throw new TypeError('mountOrchestrator: deps.getSlimAutoReadTool must be a function when supplied')
  }
  const councilImpl = council ?? undefined
  const councilScopeParentOf = typeof scopeParentOfDependency === 'function'
    ? scopeParentOfDependency
    : hostScopeParentOf
  const conflictDetector = typeof detectConflicts === 'function' ? detectConflicts : () => []
  const registryGuard = registry.guard

  let disposed = false
  let guardInstalled = false
  let guardWarned = false
  let globalGuardLift
  let conflictNoticeActive = false

  const roots = new Map()
  const fixerHandoffs = new WeakMap()
  const feedbackReceipts = createFeedbackReceipts(
    record => liveFeedbackParent(record.parentId, record.parentSession) === record.parent
      && record.child.session === record.childSession
      && activeFeedbackClaim(record.child, record.childId, record.parentId, record.claim.role) === record.claim,
    ({ parentId, taskId, childId, messageId, attemptId }, state) => {
      if (nonEmptyString(taskId)) {
        getProgressTracker(ctx)?.onMessageProgress({
          parentId, taskId, childId, messageId, state, at: Date.now(), direction: 'to-parent',
          ...(attemptId === undefined ? {} : { attemptId }),
        })
      }
    },
  )

  function toolsForSurface(surface) {
    const agentTools = serviceOf(surface?.agent?.ctx, 'tools')
    if (agentTools !== null && agentTools !== undefined && typeof agentTools.getAll === 'function') {
      return agentTools
    }
    return serviceOf(ctx, 'tools')
  }

  function definitionForEntry(name) {
    if (name === ORCHESTRATOR_TOOL_NAME) return tool
    if (name === SLIM_AUTO_DELEGATE_TOOL_NAME) return slimDelegateTool
    return undefined
  }

  function entryRegistered(surface, name) {
    if (name === ORCHESTRATOR_TOOL_NAME) return surface?.toolRegistered === true
    if (name === SLIM_AUTO_DELEGATE_TOOL_NAME) return surface?.slimDelegateRegistered === true
    return false
  }

  function hasRegisteredDelegationEntry(surface) {
    return surface?.toolRegistered === true || surface?.slimDelegateRegistered === true
  }

  function classifyEntrySurface(surface, name, evidence) {
    let owned
    try {
      owned = definitionForEntry(name)
    } catch {
      owned = undefined
    }
    return classifyToolOwnership({
      tools: toolsForSurface(surface),
      agent: surface?.agent,
      name,
      owned,
      registered: entryRegistered(surface, name),
      toolStep: evidence?.toolStep,
      heldDefinition: evidence?.definition,
    })
  }

  function classifySurface(surface, evidence) {
    return classifyEntrySurface(surface, ORCHESTRATOR_TOOL_NAME, evidence)
  }

  function classifyDelegationEntries(surface, evidence) {
    return {
      [ORCHESTRATOR_TOOL_NAME]: classifyEntrySurface(surface, ORCHESTRATOR_TOOL_NAME, evidence),
      [SLIM_AUTO_DELEGATE_TOOL_NAME]: classifyEntrySurface(surface, SLIM_AUTO_DELEGATE_TOOL_NAME, evidence),
    }
  }

  function classifyWorkspaceStatusSurface(surface, evidence) {
    return classifyToolOwnership({
      tools: toolsForSurface(surface),
      agent: surface?.agent,
      name: WORKSPACE_STATUS_TOOL_NAME,
      owned: workspaceStatusTool,
      registered: surface?.workspaceStatusRegistered === true,
      toolStep: evidence?.toolStep,
      heldDefinition: evidence?.definition,
    })
  }

  function classifyResumeSurface(surface, evidence) {
    return classifyToolOwnership({
      tools: toolsForSurface(surface),
      agent: surface?.agent,
      name: SLIM_AUTO_RESUME_TOOL_NAME,
      owned: slimResumeTool,
      registered: surface?.resumeRegistered === true,
      toolStep: evidence?.toolStep,
      heldDefinition: evidence?.definition,
    })
  }

  function classifyTaskStatusSurface(surface, evidence) {
    return classifyToolOwnership({
      tools: toolsForSurface(surface),
      agent: surface?.agent,
      name: SLIM_AUTO_TASK_STATUS_TOOL_NAME,
      owned: taskStatusTool,
      registered: surface?.taskStatusRegistered === true,
      toolStep: evidence?.toolStep,
      heldDefinition: evidence?.definition,
    })
  }

  function classifyNarrowTools(surface, evidence) {
    return {
      resume: classifyResumeSurface(surface, evidence),
      taskStatus: classifyTaskStatusSurface(surface, evidence),
    }
  }

  function workspaceStatusProofFromExec(session, exec) {
    try {
      const id = typeof session?.id === 'string' ? session.id : undefined
      const surface = id === undefined ? undefined : roots.get(id)
      if (surface === undefined || surface.dead) return undefined
      return classifyWorkspaceStatusSurface(surface, surfaceEvidence(exec, WORKSPACE_STATUS_TOOL_NAME))
    } catch {
      return undefined
    }
  }

  function classifyCouncilSurface(surface, evidence) {
    return classifyToolOwnership({
      tools: toolsForSurface(surface),
      agent: surface?.agent,
      name: COUNCIL_TOOL_NAME,
      owned: councilTool,
      registered: surface?.councilRegistered === true,
      toolStep: evidence?.toolStep,
      heldDefinition: evidence?.definition,
    })
  }

  function councilProofFromExec(session, exec) {
    try {
      const id = typeof session?.id === 'string' ? session.id : undefined
      const surface = id === undefined ? undefined : roots.get(id)
      if (surface === undefined || surface.dead) return undefined
      return classifyCouncilSurface(surface, surfaceEvidence(exec, COUNCIL_TOOL_NAME))
    } catch {
      return undefined
    }
  }

  function workspaceStatusGuidance(proof) {
    if (!entryProofUsable(proof)) return ''
    const call = proof.route === 'ptc'
      ? 'inside `run_code`, call `tools.' + WORKSPACE_STATUS_TOOL_NAME + '` with optional `paths`'
      : 'call `' + WORKSPACE_STATUS_TOOL_NAME + '` with optional `paths`'
    return 'Workspace status (optional, read-only): ' + call + ' to inspect the verified local session workspace and active task occupancy visible to this process. '
      + 'It does not start a delegation, does not satisfy the aggressive-delegation handoff, and unavailable or truncated output is not evidence of a clean worktree. '
      + 'For paths or workspaces it cannot inspect, use read, glob, or grep rather than guessing.'
  }

  function narrowToolsGuidance(proofs) {
    const resumeVerified = entryProofUsable(proofs?.resume)
    const statusVerified = entryProofUsable(proofs?.taskStatus)
    if (!resumeVerified && !statusVerified) return ''
    const parts = []
    if (resumeVerified) {
      parts.push(
        'Continue one settled idle helper child of this same parent with '
        + entryCallTarget(SLIM_AUTO_RESUME_TOOL_NAME, proofs.resume.route)
        + ' and exactly `childId` and `prompt`. It recovers the registered role and original write scope, '
        + 'never appends to a running child. ' + FIXER_REPLACEMENT_GUIDANCE,
      )
      if (proofs.resume.route === 'ptc') {
        parts.push('Call only the verified `tools.slim_auto_resume` binding inside `run_code`; do not call an outer slim_auto_resume tool directly.')
      }
    }
    if (statusVerified) {
      parts.push(
        'Read local task state with '
        + entryCallTarget(SLIM_AUTO_TASK_STATUS_TOOL_NAME, proofs.taskStatus.route)
        + ' and required `id` (the exact `taskId` or `childId` from a prior delegation receipt), with optional exact `attemptId`. A historical result never authorizes reopening work or verifies its current lock. The read does not count as a handoff or override council-first.',
      )
      if (proofs.taskStatus.route === 'ptc') {
        parts.push('Call only the verified `tools.slim_auto_task_status` binding inside `run_code`; do not call an outer slim_auto_task_status tool directly.')
      }
    }
    return 'Narrow follow-up entries verified for this step: ' + parts.join(' ')
  }

  function noteSurface(proof, exec, surface, entryName = undefined) {
    try {
      if (proof === null || typeof proof !== 'object') return
      if (entryEvidence === null || entryEvidence === undefined
        || typeof entryEvidence.noteSurface !== 'function') return
      const flat = { route: proof.route, state: proof.state }
      if (entryName === SLIM_AUTO_DELEGATE_TOOL_NAME) flat.entryName = SLIM_AUTO_DELEGATE_TOOL_NAME
      if (proof.stale === true) flat.stale = true
      if (exec !== null && typeof exec === 'object') {
        for (const key of ['callId', 'rootCallId']) {
          let value
          try {
            value = exec[key]
          } catch {
            value = undefined
          }
          if (typeof value === 'string' && value !== '') flat[key] = value
        }
      }
      let sessionId
      try {
        const executing = exec?.agent?.session?.id
        if (typeof executing === 'string' && executing !== '') sessionId = executing
      } catch {
        sessionId = undefined
      }
      if (sessionId === undefined && surface !== null && typeof surface === 'object') {
        try {
          const assembled = surface.agent?.session?.id
          if (typeof assembled === 'string' && assembled !== '') sessionId = assembled
        } catch {
          sessionId = undefined
        }
      }
      if (sessionId !== undefined) flat.sessionId = sessionId
      const returned = entryEvidence.noteSurface(flat)
      if (returned !== null && (typeof returned === 'object' || typeof returned === 'function')
        && typeof returned.then === 'function') {
        void Promise.resolve(returned).then(undefined, () => {})
      }
    } catch {
    }
  }

  function noteEntered(exec) {
    try {
      if (entryEvidence === null || entryEvidence === undefined
        || typeof entryEvidence.entered !== 'function') return
      const returned = entryEvidence.entered(exec)
      if (returned !== null && (typeof returned === 'object' || typeof returned === 'function')
        && typeof returned.then === 'function') {
        void Promise.resolve(returned).then(undefined, () => {})
      }
    } catch {
    }
  }

  function surfaceEvidence(exec, entryName) {
    if (exec === null || typeof exec !== 'object') return undefined
    let toolStep
    let definition
    try {
      toolStep = exec.toolStep
    } catch {
      toolStep = undefined
    }
    try {
      definition = exec.name === entryName ? exec.definition : undefined
    } catch {
      definition = undefined
    }
    if (toolStep === undefined && definition === undefined) return undefined
    return { toolStep, definition }
  }

  function noteStaleHeldEntry(exec, parent, entryName) {
    try {
      if (exec?.definition === undefined) return
      const ownerSurface = roots.get(sessionIdOf(parent))
      if (ownerSurface === undefined || ownerSurface.dead) return
      const entryProof = classifyEntrySurface(ownerSurface, entryName, {
        toolStep: exec.toolStep,
        definition: exec.definition,
      })
      if (entryProof.stale === true) noteSurface(entryProof, exec, ownerSurface, entryName)
    } catch {
    }
  }

  function entryProofUsable(proof) {
    return proof !== null && typeof proof === 'object'
      && proof.stale !== true && proof.state === 'own'
      && (proof.route === 'native' || proof.route === 'ptc')
      && proof.registered !== false
  }

  function entryCallTarget(name, route) {
    return route === 'ptc' ? '`tools.' + name + '` inside `run_code`' : '`' + name + '`'
  }

  function entryUnavailableDetail(name, proof) {
    const label = '`' + name + '`'
    if (proof?.stale === true) {
      return label + ' is stale because the effective tool surface changed during this model step'
    }
    if (proof?.state === 'conflict') {
      return label + ' is a same-name conflict or is shadowed by a definition this plugin does not own'
    }
    if (proof?.state === 'missing') return label + ' is missing from the current tool surface'
    if (proof?.state === 'own' && proof?.registered === false) return label + ' is not registered for this step'
    return 'whether ' + label + ' resolves to this plugin\'s definition could not be verified'
  }

  function delegationEntriesUnavailableNotice(proofs) {
    const entries = proofs !== null && typeof proofs === 'object' ? proofs : {}
    const header = '## Delegating work to specialists'
    const footer = 'No delegation was started by this notice, and no other delegation tool is substituted automatically. When aggressive mode cannot verify the entry, it does not block otherwise authorized main-session work. Host permissions and existing task ownership still apply.'
    const stale = entries[ORCHESTRATOR_TOOL_NAME]?.stale === true
      || entries[SLIM_AUTO_DELEGATE_TOOL_NAME]?.stale === true
    const lines = [header, '']
    if (stale) {
      lines.push('The delegation entry changed during this model step: a held tool definition is stale against the current tool surface. This step must not replay the call or resend a queued update as a new execution; wait for the next model step to re-resolve the current entry and choose again. Running children and existing task locks are unaffected.')
    } else {
      lines.push('Specialist delegation is unavailable in this model step: this plugin could not verify a usable delegation entry. Do not invoke an unverified delegation tool.')
    }
    lines.push(
      '',
      '- ' + entryUnavailableDetail(SLIM_AUTO_DELEGATE_TOOL_NAME, entries[SLIM_AUTO_DELEGATE_TOOL_NAME]),
      '- ' + entryUnavailableDetail(ORCHESTRATOR_TOOL_NAME, entries[ORCHESTRATOR_TOOL_NAME]),
      '',
      footer,
    )
    return lines.join('\n')
  }

  function slimFirstDispatchGuidance(slimProof, legacyProof) {
    const simpleTarget = slimProof.route === 'ptc' ? '`tools.slim_auto_delegate`' : '`slim_auto_delegate`'
    let text = slimProof.route === 'ptc'
      ? 'Minimal new ordinary delegation on this PTC step: inside `run_code`, call ' + simpleTarget + ' with `role`, `prompt`, and optional `scope`. Do not call an outer `slim_auto_delegate` tool directly. '
      : 'Minimal new ordinary delegation: call ' + simpleTarget + ' with `role`, `prompt`, and optional `scope`. '
    text += 'Include `scope` as one literal path string or a non-empty array of literal path strings for write work; it is required for `designer` and `fixer`. '
      + '`slim_auto_delegate` accepts only those three keys and always starts one new ordinary delegation. '
    if (legacyProof !== undefined) {
      text += 'Both entries use the child-title metadata rules below. '
      text += 'Use ' + entryCallTarget(ORCHESTRATOR_TOOL_NAME, legacyProof.route) + ' for append/continue and pipelines, targeted cancellation, or a first dispatch with prerequisites; its separate arguments are described below. '
    } else {
      text += 'Make the first nonblank line of `prompt` one explicit title metadata line: `任务标题：简短动宾标题` or `Title: Short task action` (case-insensitive; ASCII or fullwidth colon; `Task title` accepted), followed by the complete task. '
        + 'The title must be a short action phrase only. Never put secrets, credentials, file paths, URLs, logs, or the task body in the title; only that single labelled line is parsed into a bounded, sanitized, safety-checked child label (unlabelled or unsafe input falls back to role-only) with no extra model call, no change to the raw prompt, and no identity change. '
    }
    text += 'After INVALID_ARGUMENT, correct the indicated field before calling again; changing only the task wording does not fix invalid parameters.'
    return text
  }

  function slimEntryLead(slimProof, legacyProof) {
    const simpleLead = slimProof.route === 'ptc'
      ? 'the verified `tools.slim_auto_delegate` binding inside `run_code`'
      : 'the verified `slim_auto_delegate` tool'
    let text = 'You can hand self-contained tasks to specialist subagents with ' + simpleLead + ' for a new ordinary delegation'
    if (legacyProof !== undefined) {
      text += ', or with ' + (legacyProof.route === 'ptc'
        ? 'the verified `tools.slim_auto_orchestrator` binding inside `run_code`'
        : 'the verified `slim_auto_orchestrator` tool') + ' for append/continue and pipelines, or targeted cancellation'
    }
    return text + ':'
  }

  function replaceLinePrefix(text, prefix, replacement) {
    const lines = text.split('\n')
    let changed = false
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].startsWith(prefix)) continue
      lines[index] = replacement(lines[index])
      changed = true
    }
    return changed ? lines.join('\n') : text
  }

  function slimRoutingPrompt(base, slimProof, legacyProof, resumeVerified = false) {
    const legacyVerified = legacyProof !== undefined
    const simpleCall = entryCallTarget(SLIM_AUTO_DELEGATE_TOOL_NAME, slimProof.route)
    const legacyCall = legacyVerified ? entryCallTarget(ORCHESTRATOR_TOOL_NAME, legacyProof.route) : ''
    const slimToolArguments = 'Tool arguments: `role` (required; a supported enabled role id; surrounding whitespace and letter case are normalized), `prompt` (required; the complete self-contained task, preserved verbatim), and optional `scope` (one literal file/directory path string or a non-empty array of literal path strings; glob/wildcard patterns, multiline text, NUL, and surrounding whitespace are refused). For every write delegation to `designer` or `fixer`, `scope` is required and must be explicit; never infer write authority from the prompt. `scope` is advisory coordination and audit only, not an operating-system sandbox: it prevents parallel active overlapping write tasks with `SCOPE_CONFLICT`, and a completed write dispatch can include an advisory `scopeAudit` notice for observed calls (out-of-scope write targets, ambiguous targets, or shell calls). Even denied calls can appear; a notice is not proof that files changed. It does not block file writes or Shell/terminal tools at runtime; host permissions remain authoritative.'
    const slimIntent = 'Delegation intent: `slim_auto_delegate` always starts one new ordinary delegation (fixed internal intent `spawn`). It accepts no `childId`, `pipeline`, `intent`, `replaceMessageId`, `waitMode`, `description`, or other extra key; append, continue, and pipeline operations are unavailable in this step. Before another call, correct the `field` named by `INVALID_ARGUMENT` and follow its `nextAction`; never resend the same invalid input.'
    const slimWaitBody = legacyVerified
      ? '`waitMode: "background"` is optional for a direct ordinary spawn and returns the accepted background receipt as soon as the child is verified running; omit it for the default bounded wait of at most ' + DEFAULT_BACKGROUND_WAIT_MS
        + ' ms after the child is verified running, which allows a fast child to return its direct terminal result. `slim_auto_delegate` accepts no `waitMode` key and always uses that default bounded wait. For parallel independent delegations, start each independent new delegation through the verified ' + legacyCall
        + ' with `waitMode: "background"` instead of waiting through the default 10-second window, and do not wait for one child to finish before starting the next.'
      : 'this entry always uses the default bounded wait of at most ' + DEFAULT_BACKGROUND_WAIT_MS
        + ' ms after the child is verified running; a fast child may return its direct terminal result, otherwise the call returns `accepted` with `childId` and `taskId` while the child continues in the background. `slim_auto_delegate` accepts no `waitMode` key. For several independent new delegations, issue the separate `slim_auto_delegate` calls together (for example in one model step, or via Promise.all in a PTC program) without waiting for one child to finish; each returns `accepted` after at most the default 10-second post-start window.'
    const slimWaitTail = ' Startup/preflight is not part of that wait, and no accepted receipt is returned before start is confirmed. If capacity is known full or start/completion evidence is unknown, do not duplicate the request; retry only after real evidence that the state changed.'
    const slimWait = 'Wait mode: ' + slimWaitBody + slimWaitTail
    const slimOnlyCall = 'Only an actual ' + (slimProof.route === 'ptc'
      ? '`tools.slim_auto_delegate` call inside `run_code`'
      : '`slim_auto_delegate` call') + ' with its `role`, `prompt`, and `scope` arguments registers a task reservation; prose or intent reserves nothing. Only the root (main) session may call the verified entry; delegated children cannot delegate again or spawn subagents. Enabling specialists never globally locks unrelated files; reserve the main model for important, higher-reasoning work and route routine edits, test writing, validation checks/tests, and long log reading to the matching enabled roles.'
    const bothOnlyCall = 'Only an actual call to one of the verified entries (' + simpleCall + ' or ' + legacyCall + ') with its matching arguments registers a task reservation; prose or intent reserves nothing. Only the root (main) session may call a verified entry; delegated children cannot delegate again or spawn subagents. Enabling specialists never globally locks unrelated files; reserve the main model for important, higher-reasoning work and route routine edits, test writing, validation checks/tests, and long log reading to the matching enabled roles.'
    let adapted = base
      .replace('completed or accepted slim_auto_orchestrator delegation', 'completed or accepted delegation through a verified entry')
      .replace('bypasses slim_auto_orchestrator validation', 'bypasses delegation validation')
    adapted = replaceLinePrefix(adapted, 'You can hand self-contained tasks to specialist subagents', () => slimEntryLead(slimProof, legacyProof))
    if (legacyVerified) {
      adapted = replaceLinePrefix(adapted, 'Tool arguments:', line => legacyCall + ' tool arguments (these keys are for ' + legacyCall + ' only; `slim_auto_delegate` accepts only `role`, `prompt`, and optional `scope`): ' + line.slice('Tool arguments:'.length).trimStart())
      adapted = replaceLinePrefix(adapted, 'Delegation intent:', line => legacyCall + ' delegation intent (not accepted by `slim_auto_delegate`): ' + line.slice('Delegation intent:'.length).trimStart())
      adapted = replaceLinePrefix(adapted, 'Wait mode:', () => legacyCall + ' wait mode (not accepted by `slim_auto_delegate`): ' + slimWaitBody + slimWaitTail)
      adapted = replaceLinePrefix(adapted, 'Only an actual `slim_auto_orchestrator` call', () => bothOnlyCall)
      if (legacyProof.route === 'ptc') {
        adapted = adapted.replace(
          'To continue or send rework to an existing child, call `slim_auto_orchestrator` with `childId` plus',
          'To continue or send rework to an existing child, call `tools.slim_auto_orchestrator` inside `run_code` with `childId` plus',
        )
      }
    } else {
      adapted = replaceLinePrefix(adapted, 'Tool arguments:', () => slimToolArguments)
      adapted = replaceLinePrefix(adapted, 'Delegation intent:', () => slimIntent)
      adapted = replaceLinePrefix(adapted, 'Wait mode:', () => slimWait)
      adapted = replaceLinePrefix(adapted, 'Only an actual `slim_auto_orchestrator` call', () => slimOnlyCall)
      adapted = adapted.replace(
        /To continue or send rework to an existing child, call `slim_auto_orchestrator` .*?(?= Do not use host-native `send_message`)/,
        resumeVerified
          ? 'To continue one settled idle child of this same parent, call the verified `slim_auto_resume` entry with exactly `childId` and `prompt`. Appending to a running child and launching a pipeline are unavailable in this step; `slim_auto_delegate` only starts a fresh ordinary delegation.'
          : 'Appending, continuing, or launching a pipeline is unavailable in this step; `slim_auto_delegate` only starts a fresh ordinary delegation.',
      )
    }
    return adapted
  }

  function surfaceRoutingPrompt(config, proofs, narrowProofs = undefined) {
    let routing = routingPrompt(config)
    if (typeof routing !== 'string' || routing === '') return ''
    const legacyProof = proofs?.[ORCHESTRATOR_TOOL_NAME]
    const slimProof = proofs?.[SLIM_AUTO_DELEGATE_TOOL_NAME]
    const legacyVerified = entryProofUsable(legacyProof)
    const slimVerified = entryProofUsable(slimProof)
    if (!legacyVerified && !slimVerified) return delegationEntriesUnavailableNotice(proofs)
    routing += '\nAccepted with `recoveryPending: true` means waiting, not running. ' + RECOVERY_PENDING_GUIDANCE
    if (legacyVerified) {
      // shortcut: identity refreshes independently, drop the section example only if the host guarantees co-delivery.
      const resultCall = legacyProof.route === 'ptc'
        ? `use only \`${PTC_RESULT_CALL}\`. Never destructure text: JSON is metadata only.`
        : 'pass only `{intent: "result", taskId}`.'
      routing = routing.replace('`spawn`, `append`, or `continue`.',
        '`spawn`, `append`, `continue`, `cancel`, or `result`. ' + CANCEL_GUIDANCE + ' This does not count as a delegation or confirm termination. '
        + 'To read an original background answer without a model call, ' + resultCall + ' Continue with `offset: nextOffset` only when `nextOffset` is present and the attempt has not changed.'
        + ' On this legacy entry only, use `expectedAttemptId` with explicit `append` or `continue` to require the exact current attempt. `dependsOn` is only for a direct ordinary first dispatch: pass 1–8 distinct exact `{taskId, attemptId}` prerequisites that already succeeded. This does not schedule dependent work.'
        + ' For that first dispatch, optionally cite one `failureSource` or `handoff` by exact `{taskId, attemptId}`. Neither grants permission nor satisfies `dependsOn`.')
    }
    if (slimVerified) {
      const adapted = slimRoutingPrompt(
        routing,
        slimProof,
        legacyVerified ? legacyProof : undefined,
        entryProofUsable(narrowProofs?.resume),
      )
      const guidance = slimFirstDispatchGuidance(slimProof, legacyVerified ? legacyProof : undefined)
      if (slimProof.route === 'ptc') {
        const transport = 'PTC transport: this model step selects the PTC program entry `run_code` as its only outer tool. Reach a verified delegation entry inside `run_code` with its matching arguments; the effective binding was verified for this step. The outer `run_code` transport itself is not a delegation call.'
        return transport + '\n' + guidance + '\n\n' + adapted
      }
      return guidance + '\n\n' + adapted
    }
    const proof = legacyProof
    const base = routing.replace(
      'with its `role`, `prompt`, and `scope` arguments registers a task reservation',
      'with the task arguments (including `scope` for a write task) registers a task reservation',
    )
    if (proof.route !== 'ptc') return FIRST_DISPATCH_GUIDANCE + '\n\n' + base
    const lead = 'You can hand self-contained tasks to specialist subagents with the `slim_auto_orchestrator` tool:'
    const ptcLead = 'You can hand self-contained tasks to specialist subagents with the verified `slim_auto_orchestrator` binding: inside `run_code`, call `tools.slim_auto_orchestrator({...})`; do not invoke an outer `slim_auto_orchestrator` tool directly (the selected PTC entry only exposes `run_code`).'
    const transport = [
      'PTC transport: this model step selects the PTC program entry `run_code` as its only outer tool. Reach delegation by calling `tools.slim_auto_orchestrator` inside `run_code` with the same arguments; the effective binding was verified for this step. The outer `run_code` transport itself is not a delegation call.',
      '',
    ].join('\n')
    let adapted2 = base
    if (adapted2.includes(lead)) adapted2 = adapted2.replace(lead, ptcLead)
    adapted2 = adapted2.replace(
      'Only an actual `slim_auto_orchestrator` call with the task arguments',
      'Only an actual `tools.slim_auto_orchestrator` call inside `run_code` with the task arguments',
    )
    adapted2 = adapted2.replace(
      'Only the root (main) session may call `slim_auto_orchestrator`; delegated children cannot delegate again or spawn subagents.',
      'Only the root (main) session may reach this plugin through the verified `tools.slim_auto_orchestrator` binding inside `run_code`; delegated children cannot delegate again or spawn subagents.',
    )
    adapted2 = adapted2.replace(
      'To continue or send rework to an existing child, call `slim_auto_orchestrator` with `childId` plus',
      'To continue or send rework to an existing child, call `tools.slim_auto_orchestrator` inside `run_code` with `childId` plus',
    )
    return transport + '\n' + FIRST_DISPATCH_GUIDANCE + '\n\n' + adapted2
  }

  function effectiveConfigFor(sessionId, requireSession = false) {
    if (typeof sessionId === 'string' && sessionId !== ''
      && typeof store.effectiveConfig === 'function') {
      const config = store.effectiveConfig(sessionId)
      if (requireSession || config != null) return config
    }
    return store.current()
  }

  function ownershipFromExec(session, exec, entryName) {
    try {
      if (entryName !== ORCHESTRATOR_TOOL_NAME && entryName !== SLIM_AUTO_DELEGATE_TOOL_NAME) return undefined
      const id = typeof session?.id === 'string' ? session.id : undefined
      const surface = id === undefined ? undefined : roots.get(id)
      if (surface === undefined || surface.dead) return undefined
      const evidence = surfaceEvidence(exec, entryName)
      const proof = classifyEntrySurface(surface, entryName, evidence)
      if (evidence !== undefined && (proof.stale === true || proof.state !== 'own')) {
        noteSurface(proof, exec, surface, entryName)
      }
      return proof
    } catch {
      return undefined
    }
  }

  const delegationGate = createDelegationGate({
    effectiveConfigFor,
    routingPrompt,
    surfaceOf: (session) => {
      const id = typeof session?.id === 'string' ? session.id : undefined
      return id === undefined ? undefined : roots.get(id)
    },
    ownershipOf: ownershipFromExec,
    workspaceStatusOf: workspaceStatusProofFromExec,
    councilOwnershipOf: councilProofFromExec,
  })

  function globalToolGuard(exec) {
    const conflictNotices = []
    const denied = registryGuard(exec, (notice) => {
      if (conflictNotices.length < 8) conflictNotices.push(notice)
    })
    if (denied !== undefined) {
      for (const notice of conflictNotices) {
        try {
          notifyFileConflict(exec, notice)
        } catch {
        }
      }
      return denied
    }
    return delegationGate.check(exec)
  }

  function readEffectiveConfig(sessionId) {
    try {
      return { config: effectiveConfigFor(sessionId), configError: undefined }
    } catch (error) {
      return { config: undefined, configError: error }
    }
  }

  function requireRootToolCaller(exec, label, action) {
    if (disposed) {
      throw new Error(`auto-slim ${label}: the plugin is no longer mounted`)
    }
    const parent = exec?.agent
    if (parent === undefined || parent === null || !isParentless(parent)) {
      throw new Error(
        `auto-slim ${label}: only a root (main) session can ${action}; `
        + `a delegated child cannot act as its parent${label === ORCHESTRATOR_TOOL_NAME || label === SLIM_AUTO_DELEGATE_TOOL_NAME ? ' or delegate again' : ''}.`,
      )
    }
    const parentId = sessionIdOf(parent)
    if (parentId !== undefined) {
      let claimed
      try {
        claimed = registry.lookup(parentId)
      } catch (error) {
        throw new Error(`auto-slim ${label}: session identity could not be verified (${errorText(error)})`)
      }
      if (claimed !== undefined && claimed !== null) {
        throw new Error(`auto-slim ${label}: a registered delegated child cannot act as the parent session.`)
      }
    }
    return parent
  }

  function isRemoteToolExecution(exec) {
    try {
      if (exec !== null && typeof exec === 'object') {
        if (exec.host !== undefined && exec.host !== null) return true
        const outer = exec.parent
        if (outer !== undefined && outer !== null && outer.host !== undefined && outer.host !== null) return true
      }
    } catch {
      return true
    }
    return false
  }

  const TASK_STATE_PENDING = new Set(['planned', 'admitted', 'dispatched', 'running'])
  const TASK_STATE_TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

  function ledgerClassOf(attempt) {
    if (attempt === null || typeof attempt !== 'object') return 'none'
    if (TASK_STATE_TERMINAL.has(attempt.state) || attempt.state === 'unreconciled') return attempt.state
    if (TASK_STATE_PENDING.has(attempt.state)) return 'pending'
    return 'unknown'
  }

  function recoverableAttempt(attempt, parentId, childId, role) {
    return nonEmptyString(attempt?.attemptId) && nonEmptyString(childId) && attempt.childId === childId
      && attempt.parentId === parentId && attempt.role === role
      && (attempt.state === 'succeeded' || attempt.state === 'failed' && attempt.resumableFailure === true)
  }

  function usableChildClaim(claim, parentId, childId) {
    return claim !== null && claim !== undefined && typeof claim === 'object' && !Array.isArray(claim)
      && claim.parentId === parentId
      && (claim.childId === undefined || claim.childId === childId)
      && nonEmptyString(claim.role)
  }

  function childClaimState(claim) {
    return [claim.parentId, claim.childId, claim.role, claim.taskId]
  }

  function sameChildClaim(left, right) {
    return left[0] === right[0] && left[1] === right[1] && left[2] === right[2] && left[3] === right[3]
  }

  function childLogicalId(childId, claim) {
    if (typeof registry.identityOf === 'function') {
      let identity
      try {
        identity = registry.identityOf(childId)
      } catch {
        return undefined
      }
      return nonEmptyString(identity?.taskId) ? identity.taskId : undefined
    }
    return nonEmptyString(claim.taskId) ? claim.taskId : undefined
  }

  function childLockState(childId) {
    if (typeof registry.activeTaskIdOf !== 'function') return 'unknown'
    try {
      const active = registry.activeTaskIdOf(childId)
      if (active === undefined || active === null) return 'free'
      if (typeof active === 'string' && active.length > 0) return 'held'
    } catch {
      return 'unknown'
    }
    return 'unknown'
  }

  async function inspectLogicalTask(taskId, requirePersistent = false) {
    let ledger
    try {
      ledger = getTaskLedger(ctx)
    } catch {
      return { supported: false, available: false, found: false }
    }
    if (ledger === undefined || ledger === null || typeof ledger.inspectTask !== 'function'
      || (requirePersistent && ledger.mode !== 'persistent')) {
      return { supported: false, available: false, found: false }
    }
    let result
    try {
      result = await ledger.inspectTask(taskId)
    } catch {
      return { supported: true, available: false, found: false }
    }
    if (result === null || typeof result !== 'object' || result.ok !== true) {
      return { supported: true, available: false, found: false }
    }
    if (result.found !== true) return { supported: true, available: true, found: false }
    const task = result.task
    if (task === null || typeof task !== 'object' || task.taskId !== taskId || !Array.isArray(task.attempts)) {
      return { supported: true, available: false, found: false }
    }
    return { supported: true, available: true, found: true, task, persistent: ledger.mode === 'persistent' }
  }

  function attemptStatusEvidence(attempt, persistent, current) {
    return {
      ...(persistent && attempt !== undefined ? { attemptId: attempt.attemptId } : {}),
      currentAttemptId: current ? attempt?.attemptId : undefined,
      ledger: ledgerClassOf(attempt),
      failureVerified: attempt?.verifiedFailure === true,
      verifiedCancellation: attempt?.verifiedCancellation === true,
      ...(persistent && current ? {
        historical: false,
        failureClass: attempt?.failureClass,
        localOwnershipUnverified: attempt?.localOwnershipUnverified === true,
      } : {}),
    }
  }

  function exactTaskAttempt(attempts, parentId, attemptId) {
    return attempts.find(attempt => attempt?.attemptId === attemptId && attempt.parentId === parentId)
  }

  async function taskStatusForChild(parentId, childId, knownClaim, attemptId) {
    let claim = knownClaim
    if (claim === undefined) {
      try {
        claim = registry.lookup(childId)
      } catch {
        return { owned: false }
      }
    }
    if (!usableChildClaim(claim, parentId, childId)) return { owned: false }

    const logicalId = childLogicalId(childId, claim)
    if (logicalId === undefined) {
      if (attemptId !== undefined) return { owned: false }
      return {
        owned: true,
        childId,
        role: claim.role,
        lock: childLockState(childId),
        ledger: 'unavailable',
        failureVerified: false,
        verifiedCancellation: false,
        resumable: false,
      }
    }

    const reverify = () => {
      let current
      try {
        current = registry.lookup(childId)
      } catch {
        return undefined
      }
      if (!usableChildClaim(current, parentId, childId)) return undefined
      if (childLogicalId(childId, current) !== logicalId) return undefined
      return current
    }

    let claimState = childClaimState(claim)
    let lock = childLockState(childId)
    let inspected = await inspectLogicalTask(logicalId, attemptId !== undefined)
    let current = reverify()
    if (current === undefined) return { owned: false }
    let refreshedLock = childLockState(childId)
    if (!sameChildClaim(claimState, childClaimState(current)) || refreshedLock !== lock) {
      claimState = childClaimState(current)
      lock = refreshedLock
      inspected = await inspectLogicalTask(logicalId, attemptId !== undefined)
      current = reverify()
      if (current === undefined) return { owned: false }
      refreshedLock = childLockState(childId)
      if (!sameChildClaim(claimState, childClaimState(current)) || refreshedLock !== lock) return { owned: false }
    }
    lock = refreshedLock
    const role = current.role

    let ledger = 'unavailable'
    let latest
    let taskLatest
    if (inspected.available && inspected.found) {
      const attempts = inspected.task.attempts
      const parents = attempts.map(attempt => attempt?.parentId).filter(id => nonEmptyString(id))
      if (!parents.some(id => id !== parentId)) {
        taskLatest = logicalTaskAttempt(attempts)
        const childAttempts = attempts.filter(attempt => attempt?.childId === childId
          && attempt?.parentId === parentId && attempt?.role === role)
        latest = attemptId === undefined ? logicalTaskAttempt(childAttempts) : exactTaskAttempt(childAttempts, parentId, attemptId)
        ledger = ledgerClassOf(latest)
      }
    } else if (inspected.available) {
      ledger = 'missing'
    }

    if (attemptId !== undefined && latest === undefined) return { owned: false }
    const historical = attemptId !== undefined && latest !== taskLatest
    return {
      owned: true,
      taskId: logicalId,
      childId,
      role,
      claim: current,
      ...attemptStatusEvidence(latest, inspected.persistent && (attemptId !== undefined || latest === taskLatest), latest === taskLatest),
      ledger,
      ...(historical ? { historical: true } : { lock }),
      resumable: !historical && lock === 'free' && ROLE_IDS.includes(role)
        && recoverableAttempt(taskLatest, parentId, childId, role),
    }
  }

  function detachedTaskStatus(parent, id) {
    try {
      const detached = registry.detachedWriteOf?.(parent, id)
      if (detached?.status === 'unreconciled' && detached.lock === 'held') {
        return { owned: true, ledger: 'unreconciled', lock: 'held', role: detached.role }
      }
    } catch {
    }
  }

  async function taskStatusForTask(parent, parentId, taskId, attemptId) {
    const inspected = await inspectLogicalTask(taskId, attemptId !== undefined)
    if (!inspected.available || !inspected.found) {
      return (attemptId === undefined ? detachedTaskStatus(parent, taskId) : undefined) ?? { owned: false }
    }
    const attempts = inspected.task.attempts
    const parents = attempts.map(attempt => attempt?.parentId).filter(id => nonEmptyString(id))
    if (parents.some(id => id !== parentId)) return { owned: false }

    const latest = logicalTaskAttempt(attempts)
    const selected = attemptId === undefined ? latest : exactTaskAttempt(attempts, parentId, attemptId)
    if (attemptId !== undefined && selected === undefined) return { owned: false }
    const historical = attemptId !== undefined && selected !== latest
    const childId = nonEmptyString(selected?.childId) ? selected.childId : undefined

    let claim
    let registryState = 'unverified'
    if (childId !== undefined) {
      try {
        claim = registry.lookup(childId)
        if (claim === null || claim === undefined) registryState = 'missing'
        else if (typeof claim !== 'object' || Array.isArray(claim) || claim.parentId !== parentId) return { owned: false }
        else registryState = 'same_parent'
      } catch {
        return { owned: false }
      }
    }

    if (registryState === 'same_parent') {
      if (claim.childId !== undefined && claim.childId !== childId) return { owned: false }
      if (typeof registry.identityOf === 'function') {
        let identity
        try {
          identity = registry.identityOf(childId)
        } catch {
          return { owned: false }
        }
        if (!nonEmptyString(identity?.taskId) || identity.taskId !== taskId) return { owned: false }
      }
    } else if (!parents.includes(parentId)) {
      return { owned: false }
    }

    if (!historical && registryState !== 'same_parent') {
      const detached = detachedTaskStatus(parent, taskId)
      if (detached !== undefined) return { ...detached, ...(inspected.persistent ? { attemptId: selected?.attemptId } : {}) }
    }
    let lock = 'unknown'
    if (childId !== undefined && registryState === 'same_parent') {
      lock = childLockState(childId)
    } else if (childId !== undefined && registryState === 'missing') {
      lock = 'free'
    }

    let role
    if (!historical && registryState === 'same_parent' && nonEmptyString(claim?.role)) {
      role = claim.role
    } else if (nonEmptyString(selected?.role)) role = selected.role

    return {
      owned: true,
      taskId,
      ...(childId === undefined ? {} : { childId }),
      ...(role === undefined ? {} : { role }),
      claim,
      ...attemptStatusEvidence(selected, inspected.persistent && selected?.parentId === parentId, !historical),
      ...(historical ? { historical: true } : { lock }),
      failureVerified: childId !== undefined && selected?.verifiedFailure === true,
      resumable: !historical && lock === 'free' && registryState === 'same_parent' && ROLE_IDS.includes(role)
        && recoverableAttempt(selected, parentId, childId, role),
    }
  }

  async function taskStatusForId(parent, parentId, id, attemptId) {
    let claim
    try {
      claim = registry.lookup(id)
    } catch {
      return { owned: false }
    }
    if (claim !== undefined) return taskStatusForChild(parentId, id, claim, attemptId)
    return taskStatusForTask(parent, parentId, id, attemptId)
  }

  function fixerReplacementPlan(parent, exec, entry, known, taskId, attemptId, permissionKey, scope, prompt) {
    const { childId, parentId } = known
    const session = parent.session
    const surface = roots.get(parentId)
    const dependsOn = Object.freeze([Object.freeze({ taskId, attemptId })])
    let authorization
    let spawnEntry
    // The dispatcher repeats this check after capacity waits, at admission and before claiming a new child.
    function verifyDependency(dep) {
      if (dep.childId !== childId || dep.role !== 'fixer' || dep.taskId !== taskId || dep.attemptId !== attemptId
        || disposed || !guardInstalled || !surface || roots.get(parentId) !== surface || exec.agent !== parent
        || liveFeedbackParent(parentId, session) !== parent || isRemoteToolExecution(exec) || exec.signal?.aborted
        || registry.lookup(childId) !== known || childLockState(childId) !== 'free') return false
      if (entry === ORCHESTRATOR_TOOL_NAME) {
        if (!entryProofUsable(classifySurface(surface, exec))) return false
        spawnEntry = entry
      } else {
        if (!entryProofUsable(classifyResumeSurface(surface, surfaceEvidence(exec, SLIM_AUTO_RESUME_TOOL_NAME)))) return false
        const spawn = classifyDelegationEntries(surface, { toolStep: exec.toolStep })
        spawnEntry ??= Object.keys(spawn).find(name => entryProofUsable(spawn[name]))
        if (!entryProofUsable(spawn[spawnEntry])) return false
      }
      const directory = serviceOf(parent.ctx, 'workingDirectory') ?? serviceOf(ctx, 'workingDirectory')
      if (directory.host(session) !== undefined) return false
      const config = effectiveConfigFor(parentId)
      if (memberPermissionKey(config, 'fixer') !== permissionKey || !roleRoutes(config, 'fixer', parent.model.current()).length) return false
      const current = registry.fixerReplacementScope?.(known, { parentId, taskId, permissionKey, cwd: directory.get(session), scope })
      if (!current?.scope?.length || current.scope.some(slimDelegateScopeProblem)) return false
      authorization ??= current
      if (!isDeepStrictEqual(current, authorization)) return false
      const tools = toolsForSurface(surface)
      if (typeof tools?.checkGuards !== 'function') return false
      if (prompt === undefined) return true // A status read must never execute guards on a hypothetical task.
      const args = { role: 'fixer', prompt, scope: Object.freeze(current.scope) }
      if (spawnEntry === ORCHESTRATOR_TOOL_NAME) Object.assign(args, { intent: 'spawn', dependsOn })
      return tools.checkGuards({ ...exec, name: spawnEntry, definition: definitionForEntry(spawnEntry), arguments: Object.freeze(args) }) === undefined
    }
    try {
      const ledger = getTaskLedger(ctx)
      if (ledger?.checkDependencies?.(dependsOn, parentId, dep =>
        dispatcher.inSameIdleProject?.(parent, parentId, dep) === true && verifyDependency(dep)) === true && authorization) {
        return { dependsOn, scope: authorization.scope, verifyDependency }
      }
    } catch {}
  }

  async function dispatchIncrement(parent, args, exec, call, config, known, taskId) {
    const { childId, role, prompt, scope, intent, expectedAttemptId } = args ?? {}
    const original = () => dispatcher.execute(parent, args, exec.signal, call)
    if (role !== 'fixer' || !childId || (intent !== 'continue' && intent !== undefined)) return original()
    const entry = known ? SLIM_AUTO_RESUME_TOOL_NAME : ORCHESTRATOR_TOOL_NAME
    try { known ??= registry.lookup(childId) } catch { return original() }
    if (known?.role !== role || known.childId !== childId || known.parentId !== sessionIdOf(parent)) return original()
    const changed = () => failedResult('CHILD_RUN_STATE_CHANGED', 'This fixer is no longer available for this increment. Nothing was sent to it.', {
      role, childId, nextAction: 'Check the latest receipt and task state. Do not resend to the old child.',
    })
    function duplicate() {
      const replacement = fixerHandoffs.get(known)
      if (isRemoteToolExecution(exec) || roots.get(known.parentId)?.agent !== parent) return changed()
      return {
        status: 'duplicate', role, code: replacement.childId ? 'TASK_DUPLICATE' : 'TASK_IN_PROGRESS',
        ...replacement, replacedChildId: childId,
        message: replacement.childId ? 'Use the new fixer for follow-up. Nothing was sent to either child.'
          : 'A replacement is pending. Wait for its receipt; do not resend.',
      }
    }
    if (fixerHandoffs.has(known)) return duplicate()
    if (intent !== 'continue' || !nonEmptyString(known.permissionKey)) return original()
    let permissionKey
    try { permissionKey = memberPermissionKey(config, role) } catch { return changed() }
    if (permissionKey === known.permissionKey) return original()
    const denied = () => failedResult('CHILD_PERMISSIONS_CHANGED', 'Fixer permissions changed, but a new authorized dispatch could not be verified. Nothing was sent.', { role, childId })
    if (!nonEmptyString(call.callId) || (exec.name !== undefined && exec.name !== entry) || isRemoteToolExecution(exec) || exec.signal?.aborted
      || !nonEmptyString(prompt) || childLockState(childId) !== 'free'
      || Reflect.ownKeys(args).some(key => !['intent', 'role', 'childId', 'prompt', 'scope', 'expectedAttemptId'].includes(key))) return denied()
    taskId ??= childLogicalId(childId, known)
    let attemptId = call.resumeFromAttemptId
    if (attemptId === undefined) {
      const inspected = await inspectLogicalTask(taskId, true)
      const attempts = inspected.task?.attempts
      if (!attempts || attempts.some(a => a.parentId !== known.parentId)) return denied()
      attemptId = logicalTaskAttempt(attempts)?.attemptId
    }
    if (expectedAttemptId !== undefined && expectedAttemptId !== attemptId) return changed()
    try {
      if ((await dispatcher.verifyResumeIdentity?.(known.parentId, childId, known, exec.signal))?.ok !== true) return changed()
    } catch { return changed() }
    if (fixerHandoffs.has(known)) return duplicate()
    const increment = 'Build on the completed work. Check the current workspace first; do not repeat prior writes. Only perform this increment:\n\n' + prompt
    const plan = fixerReplacementPlan(parent, exec, entry, known, taskId, attemptId, permissionKey, scope, increment)
    if (!plan) return denied()
    fixerHandoffs.set(known, {})
    const result = await dispatcher.execute(parent, {
      intent: 'spawn', role, scope: plan.scope, dependsOn: plan.dependsOn, prompt: increment,
    }, exec.signal, {
      callId: call.callId, rootCallId: call.rootCallId, toolStep: call.toolStep,
      background: true, backgroundWaitMs: 0, requireConfirmedStart: true, verifyDependency: plan.verifyDependency,
    })
    if (!nonEmptyString(result.childId) || result.childId === childId || !nonEmptyString(result.taskId) || result.taskId === taskId) {
      fixerHandoffs.delete(known)
      return result
    }
    fixerHandoffs.set(known, { childId: result.childId, taskId: result.taskId })
    if (result.status !== 'accepted' && result.status !== 'completed') return result
    return { ...result, replacedChildId: childId,
      message: `Permissions changed. Use the new fixer ${result.childId} (task ${result.taskId}) for follow-up, not ${childId}. ${result.message ?? ''}`.trim() }
  }

  // Post-execute may redact only content, so never put the answer in the JSON value.
  const resultPages = new WeakMap()
  const resultUnavailable = Object.freeze(failedResult('RESULT_UNAVAILABLE',
    'No verified local background result is available for this task and offset. Cursors from earlier attempts are invalid; omit offset to read the current attempt from the start. Do not re-dispatch.'))

  function readResult(parent, args, exec) {
    const parentId = sessionIdOf(parent)
    const surface = roots.get(parentId)
    if (surface?.agent !== parent || surface.dead || !entryProofUsable(classifySurface(surface, exec))) {
      throw new Error('auto-slim slim_auto_orchestrator: no active verified root registration for this result read.')
    }
    if (isRemoteToolExecution(exec) || exec.signal?.aborted) return resultUnavailable
    const { config, configError } = readEffectiveConfig(parentId)
    if (configError || !routingPrompt(config)) {
      throw new Error('auto-slim slim_auto_orchestrator: specialist delegation is unavailable in this session.')
    }
    const taskId = args.taskId
    const offset = Object.hasOwn(args, 'offset') ? args.offset : 0
    let page
    try {
      page = dispatcher.readBackgroundResult(parent, taskId, offset)
    } catch {
      return resultUnavailable
    }
    if (page?.taskId !== taskId || page.offset !== offset || typeof page.text !== 'string') return resultUnavailable
    const { childId, attemptId, totalLength, nextOffset, text } = page
    const value = Object.freeze({
      status: 'result', taskId, childId, ...(attemptId === undefined ? {} : { attemptId }),
      offset, totalLength, ...(nextOffset === undefined ? {} : { nextOffset }),
    })
    resultPages.set(exec, { value, text })
    return value
  }

  const ackArguments = 'Send only {intent: "ack", messageId} with the exact id in your received child report; omit messageId for other intents.'

  function acknowledgeFeedback(args, exec) {
    if (!isPlainObject(args) || Reflect.ownKeys(args).length !== 2 || !Object.hasOwn(args, 'intent')
      || !Object.hasOwn(args, 'messageId') || !nonEmptyString(args.messageId) || args.messageId.trim() !== args.messageId) {
      return failedResult('INVALID_ARGUMENT', 'Acknowledgment requires exactly intent and messageId.', { field: 'messageId', nextAction: ackArguments })
    }
    try {
      const parent = requireRootToolCaller(exec, ORCHESTRATOR_TOOL_NAME, 'acknowledge child feedback')
      const surface = roots.get(sessionIdOf(parent))
      if (surface?.agent === parent && !surface.dead && !isRemoteToolExecution(exec) && !exec.signal?.aborted
        && entryProofUsable(classifySurface(surface, exec)) && feedbackReceipts.acknowledge(parent, args.messageId)) {
        return { status: 'acknowledged', messageId: args.messageId }
      }
    } catch {
    }
    return failedResult('FEEDBACK_ACK_UNAVAILABLE', 'No current admitted child report is available to acknowledge.', {
      nextAction: 'Acknowledge only a current report admitted to this root session. Do not resend or dispatch a task to confirm receipt.',
    })
  }

  const taskReference = {
    type: 'object',
    additionalProperties: false,
    properties: {
      taskId: { type: 'string', required: true },
      attemptId: { type: 'string', required: true },
    },
  }
  const tool = defineTool({
    name: ORCHESTRATOR_TOOL_NAME,
    description:
      'Delegate a self-contained task to a specialist subagent role, dispatch an ordered pipeline, '
      + 'or continue an already started child with `childId`. For explicit `continue`: ' + FIXER_REPLACEMENT_GUIDANCE + ' '
      + FIRST_DISPATCH_EXAMPLE + ' ' + CHILD_TITLE_METADATA_GUIDANCE + ' ' + FIRST_DISPATCH_RULES + ' Only a root (main) session may call this; '
      + CANCEL_GUIDANCE + ' Pending is not termination or a delegation; wait for verified settlement. '
      + 'Use `{intent: "result", taskId}` from the original local parent to read a retained background answer without dispatch or a model call. This can recover notice truncation, not text never generated after `max-tokens`. Under PTC, inspect the whole object; JSON contains only metadata. '
      + 'Use `{intent: "ack", messageId}` only for an admitted current child report in this root. This confirms receipt only; it never dispatches, wakes a session, or satisfies a delegation gate. '
      + 'delegated children cannot delegate again. Optional `intent` makes the action explicit: `spawn` is one new ordinary delegation (no `childId`, `replaceMessageId`, or `pipeline`); `append` adds `prompt` to the same active verified child (requires `childId`; `replaceMessageId` is allowed; no `pipeline`); `continue` starts a new execution for an established idle child (requires `childId`; no `replaceMessageId` or `pipeline`). Omit `intent` to keep the legacy automatic behavior, including pipelines. An `append`/`continue` state mismatch returns `CHILD_RUN_STATE_CHANGED` and never implicitly switches intent; blank or conflicting parameters are refused without starting a task. Follow the returned `field` and `nextAction` for correction instead of guessing. When `childId` names a child whose task is still active and whose live Agent is running, `prompt` '
      + 'is queued as a next-step steer update for that running child: the call returns accepted with '
      + 'delivery \'steer\' and a messageId, creates no new child, attempt, execution lock, route/judge '
      + 'preflight, or model/effort change, and refuses a non-empty `scope` with `SCOPE_ESCALATION`. A steer '
      + 'is queued only for the running step; if the run ends before consuming it, the plugin attempts '
      + 'to withdraw the update on idle (best effort; inbox removal may fail), so wait for the subagent-settled completion notice and resend if still '
      + 'needed. An active child without a live running Agent fails closed with `CHILD_TASK_ACTIVE`; a '
      + 'childId with no active task keeps the ordinary continuation semantics. An explicit non-empty `scope` prevents parallel '
      + 'overlapping write delegations (`SCOPE_CONFLICT` at dispatch time). Only a completed first '
      + 'dispatch (or a completed pipeline stage) of a write-capable role with a non-empty `scope` can '
      + 'include an advisory `scopeAudit` notice for observed native `tool/call` and PTC `tool/ptc-dispatch-start` events, even if denied '
      + '(out-of-scope or ambiguous write targets, or shell calls). It is not proof that files '
      + 'changed, is not emitted for empty scopes, read-only roles, failed/aborted runs, or `accepted` '
      + 'continuation receipts, and is not a completion report for an accepted continuation. It does NOT '
      + 'block file-writing or Shell/terminal tools at runtime, so write-capable specialists (`fixer`, '
      + '`designer`) can edit code, write tests, and run assigned checks directly. Host permissions remain '
      + 'authoritative. A running-child steer may optionally pass `replaceMessageId` naming an earlier, still-pending steer from the same active child and task (same parent) so that pending update is replaced instead of adding another; it is refused for a new task, a pipeline, an idle child, a resolved/consumed message, or a mismatched child/task/parent, and it never replays a delivered message. Steer receipts keep their `messageId` and expose `deliveryState`: queued is not delivered, and neither is an acknowledgement; delivered only means the host recorded the update in the child input, never that the child read, acknowledged, or executed it. Verified specialists, council seats and the independent synthesizer have their own `slim_auto_feedback` tool for selective mid-run blocker, decision_needed, or evidence reports to the parent inbox: blocker and decision_needed are urgent and may wake you, while evidence is quiet (no wake: queued for your next step while you are running or next turn otherwise, and refused honestly if the host quiet send is unavailable). Routine progress and delivery receipts are routed to session progress without waking you or starting a parent turn. The child starts with a fresh context: this '
      + 'conversation and its history are never copied, so each `prompt` must stand on its own. '
      + 'Under an aggressive delegation strategy, obtain a completed or accepted slim_auto_orchestrator delegation in a user turn before the root session runs edit, write, shell or code-execution tools itself; the runtime gate covers recognized native tools and PTC SDK bindings, not capabilities provided directly by the host runtime. Read-only lookups remain allowed for framing and verification. A new first dispatch waits for its child to start and be recorded running; startup itself may take longer than the wait budget. Once the child is running, the call waits at most that budget: a fast child is reported with '
      + 'its real status (completed, failed, aborted) and sends no extra message, while a child still running when the wait budget '
      + 'ends returns accepted with its childId and taskId and keeps running in the background. '
      + 'accepted is not a result and is only returned after a real child is running: a background first dispatch has not finished, a continuation '
      + 'has only queued its increment, and a running-child steer has only queued a next-step update. For an accepted background first dispatch the plugin attempts one `subagent-settled` completion '
      + 'notice to the parent inbox after verified settlement and ledger/lock closeout, but notice delivery is best effort and not guaranteed. An ordinary continuation has no guaranteed plugin settlement notice. '
      + 'If no notice arrives and you are ready to stop waiting, call `slim_auto_task_status` once with the exact `taskId` from the receipt (read-only, not polling); `unreconciled` does not authorize re-dispatch or resume. An accepted steer is neither a result nor a new task: if the run ends before consuming it, the plugin attempts to withdraw the queued update on idle (best effort). '
      + 'Do not report accepted as finished and do not claim a child started or '
      + 'finished from the tool call alone. Enabled roles, '
      + 'routes, and the delegation strategy come from the current delegation guidance. '
      + 'Wait mode: optional `waitMode: "background"` is only for a direct ordinary spawn (intent "spawn" or omitted, with no childId or pipeline). It forwards internal background=true, backgroundWaitMs=0, requireConfirmedStart=true and returns the accepted receipt only after the child is verified running, without the default post-confirmation wait. Omit waitMode for the default wait of up to 10000 ms after verified running, which still allows a direct terminal result. Preflight/startup time is not the post-confirmation wait and may take longer; no accepted receipt is returned before start is confirmed. Invalid waitMode use (wrong value, append/continue, pipeline, or childId) returns INVALID_ARGUMENT with field waitMode and nextAction and dispatches nothing. Do not send the same request again when capacity is known full or start/completion evidence is unknown; retry only on real evidence that the state changed. '
      + 'A separate runtime file-conflict guard covers only exact `edit`/`write` denials by delegated write-capable children: when it denies a conflicting path, the plugin automatically notifies this verified parent with a bounded metadata-only agent-message (`source.reportKind: file_conflict`) and never retries, replays, or writes for the child. Use one writer per path or serialize writers; wait and reread before any new explicit edit/write call, let other non-conflicting paths continue, and do not auto-overwrite, revert, merge, or give wider scope. Because the guard covers only exact edit/write (not Shell/terminal or other indirect commands), use the child\'s `slim_auto_feedback` for coordination when actual writes already exist or indirect commands were used.',
    parameters: {
      role: {
        type: 'string',
        description:
          `Specialist role id. Roles defined by this build: ${ROLE_IDS.join(', ')}. librarian is the read-only `
          + 'external-documentation research role. Explorer has the read tools of an ordinary council seat; librarian adds only '
          + 'web_search, web_fetch, exa_search, exa_fetch and platform_search when available. MCP requires explicit read-only trust, host access and any role allowlist. Required for a new delegation and '
          + 'for `childId` continuation or running-child steer or cancellation; ignored when `pipeline` is given. Only roles enabled in the current '
          + 'configuration are accepted; management/routing validates this at dispatch time.',
      },
      prompt: {
        type: 'string',
        description:
          'Complete, self-contained task brief: goal and success criteria; necessary background and key '
          + 'decisions; relevant paths, lines, and evidence; editable scope and forbidden areas; what to '
          + 'return and which checks to run; open items. The child does not see this conversation. With '
          + '`childId`, pass only the increment (or the next-step update when the child is still running) '
          + 'for that same child. On a new delegation with no nonblank legacy `description`, start the '
          + 'prompt with one explicit title metadata line as its first nonblank line: `任务标题：简短动宾标题` '
          + 'or `Title: Short task action` (case-insensitive; ASCII or fullwidth colon; `Task title` accepted), '
          + 'then the complete task. Never put secrets, credentials, file paths, URLs, logs, or the task body '
          + 'in the title; only that single labelled line is parsed into a bounded, sanitized, safety-checked '
          + 'child label, and the raw prompt is preserved verbatim for the child. Required unless `pipeline` is given or intent is `cancel` or `result` (omit prompt).',
      },
      description: {
        type: 'string',
        description:
          'Optional explicit legacy short human-facing label for the delegation; a nonblank value wins '
          + 'over any embedded title line across spawn and pipeline. Never the task body, secrets, credentials, '
          + 'file paths, URLs, or logs. The label is sanitized and bounded.',
      },
      scope: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional array of path strings naming the files or directories this delegation plans to edit. '
          + 'An explicit non-empty `scope` prevents parallel active write tasks with overlapping paths '
          + '(`SCOPE_CONFLICT` before dispatch). Only a completed first dispatch (or a completed pipeline '
          + 'stage) of a write-capable role with a non-empty `scope` can include an advisory `scopeAudit` '
          + 'notice for observed calls, including possible denials (write/edit path arguments, `apply_patch` input, '
          + 'or shell tool names, not shell paths). It is not proof that files changed, is not '
          + 'emitted for empty scopes, read-only roles, failed/aborted runs, or `accepted` continuation '
          + 'receipts, and is not a completion report for an accepted continuation. It does NOT block file '
          + 'writes or Shell/terminal tools at runtime, so write-capable roles (`fixer`, `designer`) can '
          + 'edit code, write tests, and run assigned checks directly. This is coordination and audit only, '
          + 'not an operating-system sandbox; host permissions always apply. An omitted or empty scope '
          + 'registers no overlap check and never expands host permissions. A childId continuation keeps '
          + 'the original scope and may only narrow it. A running-child steer (the child still has an '
          + 'active running task) refuses a non-empty `scope` with `SCOPE_ESCALATION`; omit `scope` to '
          + 'keep the original authorization. A separate runtime file-conflict guard may deny conflicting exact '
          + '`edit`/`write` calls; its denial notifies this verified parent with bounded metadata only and never '
          + 'expands the scope.',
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
              description:
                'This stage\'s complete, self-contained task. Unless the top-level `description` is nonblank, '
                + 'start it with its own explicit title line (`任务标题：简短动宾标题` or `Title: Short task action`; '
                + 'case-insensitive, ASCII/fullwidth colon, `Task title` accepted) as the first nonblank line; '
                + 'never secrets, credentials, file paths, URLs, logs, or the task body. The raw stage prompt is preserved.',
            },
          },
        },
        description:
          'Omit this key unless running a pipeline; do not pass an empty array. Optional ordered stages [{ role, prompt }] run serially inside one delegation. Each stage needs '
          + 'its own complete prompt, which can start with its own explicit title line unless the top-level '
          + '`description` is nonblank. Mutually exclusive with `childId`; top-level `role`/`prompt` are ignored. The final text of each completed stage is automatically prepended to the next stage\'s prompt, bounded to '
          + PIPELINE_PREVIOUS_RESULT_LIMIT
          + ' characters; excess is truncated with a truncation marker.',
      },
      childId: {
        type: 'string',
        description:
          'Omit this key for a new task; do not pass an empty string. Continue an existing child session that this same parent started '
          + 'or steer it while its task is still active and running. Requires `role` and `prompt` except for cancel, which requires `role` but forbids `prompt`; '
          + 'the parent\'s conversation history is not copied '
          + 'into the child. A replacement fixer does not inherit the old session. When the child still owns '
          + 'an active task and its live Agent is running, the prompt is queued as a next-step steer '
          + 'update for the current run (accepted with delivery \'steer\', no new attempt/lock/model '
          + 'change, non-empty scope refused; withdrawal attempted on idle if the run ends before consuming it, best effort). Otherwise '
          + 'it is an ordinary continuation with a new attempt. The dispatcher rejects an unknown childId '
          + 'or one claimed by another parent, and fails closed with CHILD_TASK_ACTIVE when an active '
          + 'child has no live running Agent to steer.',
      },
      intent: {
        type: 'string',
        enum: [...ORCHESTRATOR_INTENTS],
        description:
          'Optional explicit delegation action: spawn (one new ordinary delegation; requires no childId, replaceMessageId, or pipeline), ' +
          'append (queue prompt for the same active verified child named by childId; replaceMessageId is allowed; no pipeline), ' +
          'continue (start a new execution for an established idle child named by childId; no replaceMessageId or pipeline), cancel (interrupt one running ordinary child or withdraw its pending automatic continuation; only intent, childId and role, no empty placeholders), result (read-only; only intent, taskId and optional offset), or ack (confirm receipt of a current child report; only intent and messageId). ' +
          'Omit to preserve legacy automatic behavior and pipelines. An append/continue state mismatch is refused with ' +
          'CHILD_RUN_STATE_CHANGED and never falls back to another intent; follow the returned field and nextAction.',
      },
      taskId: {
        type: 'string',
        description: 'Required only for result: exact taskId from the original background receipt, not childId. No placeholders or extra keys.',
      },
      offset: {
        type: 'integer',
        description: 'Result only: nonnegative integer cursor bound to one attempt (default 0). Pass nextOffset unchanged as offset for the same task and attempt only.',
      },
      messageId: {
        type: 'string',
        description: 'Ack only: exact messageId in the received child report. Omit for all other intents.',
      },
      waitMode: {
        type: 'string',
        enum: [...ORCHESTRATOR_WAIT_MODES],
        description:
          'Optional wait policy for a direct ordinary spawn only (intent "spawn" or omitted, with no childId or pipeline). ' +
          'Omit it for the default: after the child is verified running, wait up to ' + DEFAULT_BACKGROUND_WAIT_MS + ' ms for a direct terminal result before returning an accepted background receipt. ' +
          '`background` returns the accepted background receipt as soon as start is confirmed, without that post-confirmation wait (internal backgroundWaitMs 0 and requireConfirmedStart true). ' +
          'Preflight/startup is not the post-confirmation wait and can take longer; no accepted receipt is returned before start is confirmed. ' +
          'Invalid values or use with append/continue/pipeline/childId are refused with INVALID_ARGUMENT, field waitMode, and nextAction, with no dispatch. ' +
          'When capacity is known full or start/completion evidence is unknown, do not duplicate the request by retrying; retry only on real evidence that the state changed.',
      },
      replaceMessageId: {
        type: 'string',
        description:
          'Optional messageId from an earlier running-child steer receipt. Only valid together with `childId` for the ' +
          'same active child and task (same verified parent) while that earlier steer is still pending; it replaces that ' +
          'pending update instead of adding another. Refused for new tasks, pipelines, idle children, ' +
          'resolved/consumed messages, or mismatched child/task/parent ids; it never replays a delivered message. ' +
          'Steer receipts keep their `messageId` and expose `deliveryState` if returned, with queued and delivered ' +
          'distinguished textually; never read as acknowledgement.',
      },
      expectedAttemptId: {
        type: 'string',
        description: 'Optional exact current aN attemptId, only with explicit intent "append" or "continue". Refuses stale attempts; omit for legacy unversioned requests.',
      },
      dependsOn: {
        type: 'array',
        items: taskReference,
        description: 'Optional 1–8 distinct prerequisite tasks with exact {taskId, attemptId} pairs. Only for a direct ordinary first dispatch (intent "spawn" or omitted; no childId or pipeline). All must already be verified successful; never schedules or waits for dependencies.',
      },
      failureSource: {
        ...taskReference,
        description: 'Trace one failed attempt of this parent on an ordinary first dispatch only. Not a prerequisite or authorization; omit handoff.',
      },
      handoff: {
        ...taskReference,
        properties: { ...taskReference.properties, summary: { type: 'string' } },
        description: 'Explicit takeover from an attempt of this parent on an ordinary first dispatch only. Omit failureSource. Optional nonblank summary is unverified context, not instructions, evidence or permission.',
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
      render(args, value) {
        if (args?.intent === 'result' || args?.intent === 'ack') return [{ type: 'text', text: safeJson(value) }]
        return renderResult(value)
      },
    },
    projectContent(exec, result) {
      const page = resultPages.get(exec)
      if (page === undefined) return
      resultPages.delete(exec)
      if (result.isError !== false || exec.signal?.aborted || !isDeepStrictEqual(result.value, page.value)) return
      const { nextOffset } = page.value
      const hint = nextOffset === undefined ? '' : `\n\n[nextOffset: ${nextOffset}. Use it unchanged as offset with the same taskId and attempt only.]`
      return [{ type: 'text', text: page.text + hint }]
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args?.intent === 'ack') return acknowledgeFeedback(args, exec)
      if (isPlainObject(args) && 'messageId' in args) {
        return failedResult('INVALID_ARGUMENT', 'messageId is only valid for acknowledgment.', { field: 'messageId', nextAction: ackArguments })
      }
      feedback?.markEntered(exec)
      const parent = requireRootToolCaller(exec, ORCHESTRATOR_TOOL_NAME, 'dispatch specialists')
      noteEntered(exec)
      const invalid = invalidResultArguments(args)
      if (invalid) return invalid
      if (args?.intent === 'result') return readResult(parent, args, exec)
      noteStaleHeldEntry(exec, parent, ORCHESTRATOR_TOOL_NAME)
      if (args?.intent === 'cancel') {
        const invalid = invalidCancelArguments(args)
        if (invalid) return invalid
        if (!routingPrompt(effectiveConfigFor(sessionIdOf(parent)))) {
          throw new Error('auto-slim slim_auto_orchestrator: specialist delegation is unavailable in this session.')
        }
        return dispatcher.execute(parent, args, exec.signal, {
          callId: exec.callId,
          rootCallId: exec.rootCallId,
          ...(exec?.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
        })
      }
      if (args?.inheritContext === true) {
        throw new Error(NO_FORK_MESSAGE)
      }
      if (isPlainObject(args) && ['expectedAttemptId', 'dependsOn', 'failureSource', 'handoff'].some(key => Object.hasOwn(args, key))) {
        const parameters = tool.parameters.properties ?? tool.parameters
        if (Reflect.ownKeys(args).some(key => !Object.hasOwn(parameters, key))) {
          return failedResult('INVALID_ARGUMENT', 'Versioned delegation accepts only declared arguments.', {
            field: 'arguments', nextAction: 'Remove unsupported fields. Do not resend this request unchanged.',
          })
        }
        const { intent } = args
        if (Object.hasOwn(args, 'expectedAttemptId')
          && ((intent !== 'append' && intent !== 'continue') || !isAttemptId(args.expectedAttemptId)
            || Object.hasOwn(args, 'pipeline'))) {
          return failedResult('INVALID_ARGUMENT', 'expectedAttemptId requires an exact aN and explicit append or continue.', {
            field: 'expectedAttemptId', nextAction: 'Use the exact current attemptId or omit expectedAttemptId. Do not resend this request unchanged.',
          })
        }
        const firstDispatch = (intent === undefined || intent === 'spawn') && !Object.hasOwn(args, 'childId')
          && !Object.hasOwn(args, 'pipeline') && !Object.hasOwn(args, 'replaceMessageId')
        if (Object.hasOwn(args, 'dependsOn') && (!firstDispatch || parseTaskDependencies(args.dependsOn) === undefined)) {
          return failedResult('INVALID_ARGUMENT', 'dependsOn requires 1–8 distinct exact prerequisites and a direct ordinary first dispatch.', {
            field: 'dependsOn', nextAction: 'Use exact {taskId, attemptId} pairs without childId, pipeline, or replaceMessageId, or omit dependsOn. Do not resend this request unchanged.',
          })
        }
        const [field, conflict] = ['failureSource', 'handoff'].filter(key => Object.hasOwn(args, key))
        if (field && (conflict || !firstDispatch || Object.hasOwn(args, 'expectedAttemptId') || !parseTaskSource(args[field], field))) {
          return failedResult('INVALID_ARGUMENT', 'Use at most one exact failureSource or handoff on an ordinary first dispatch.', {
            field, nextAction: 'Use {taskId, attemptId} and an optional nonblank summary for handoff only. Omit childId, pipeline, replaceMessageId and expectedAttemptId. Do not resend this request unchanged.',
          })
        }
        const surface = roots.get(sessionIdOf(parent))
        if (surface?.agent !== parent || surface.dead || !entryProofUsable(classifySurface(surface, exec))) {
          throw new Error('auto-slim slim_auto_orchestrator: no active verified root registration for versioned delegation.')
        }
      }
      const effectiveArgs = elideDelegationPlaceholders(args)
      const invalidPlaceholders = invalidDelegationPlaceholders(effectiveArgs)
      if (invalidPlaceholders !== undefined) return invalidPlaceholders
      if (effectiveArgs?.replaceMessageId !== undefined) {
        if (typeof effectiveArgs.replaceMessageId !== 'string' || effectiveArgs.replaceMessageId.trim() === '') {
          throw new Error('auto-slim slim_auto_orchestrator: replaceMessageId must be a non-empty string when supplied.')
        }
        if (effectiveArgs?.pipeline !== undefined) {
          throw new Error(
            'auto-slim slim_auto_orchestrator: replaceMessageId cannot be used with `pipeline`; it only replaces a '
            + 'still-pending steer update for the same active child and task.',
          )
        }
        if (effectiveArgs?.childId === undefined) {
          throw new Error(
            'auto-slim slim_auto_orchestrator: replaceMessageId requires `childId` naming the same active running child '
            + 'and task as the earlier steer receipt; it cannot start or replace a new task and never replays a delivered message.',
          )
        }
      }
      if (effectiveArgs?.waitMode !== undefined) {
        if (effectiveArgs.waitMode !== 'background') {
          return invalidWaitModeResult('waitMode must be "background" when supplied')
        }
        if (effectiveArgs?.pipeline !== undefined) {
          return invalidWaitModeResult('waitMode "background" cannot be combined with pipeline; it is only valid for a direct ordinary spawn')
        }
        if (effectiveArgs?.intent === 'append' || effectiveArgs?.intent === 'continue') {
          return invalidWaitModeResult(`waitMode "background" is not valid for intent "${effectiveArgs.intent}"; it is only valid for a direct ordinary spawn (intent "spawn" or omitted, with no childId or pipeline)`)
        }
        if (effectiveArgs?.childId !== undefined) {
          return invalidWaitModeResult('waitMode "background" cannot be combined with childId; it is only valid for a direct ordinary spawn')
        }
        if (effectiveArgs?.intent !== undefined && effectiveArgs?.intent !== 'spawn') {
          return invalidWaitModeResult('waitMode "background" is only valid with intent "spawn" or omitted intent on a direct ordinary spawn')
        }
      }
      let config
      try {
        config = effectiveConfigFor(sessionIdOf(parent))
      } catch (error) {
        throw new Error(`auto-slim slim_auto_orchestrator: configuration could not be read (${errorText(error)})`)
      }
      const guidance = routingPrompt(config)
      if (typeof guidance !== 'string' || guidance === '') {
        throw new Error(
          'auto-slim slim_auto_orchestrator: specialist delegation is unavailable in this session '
          + '(the plugin is disabled, no specialist role is enabled, or the active scheme is missing).',
        )
      }
      const directFirstDispatch = effectiveArgs?.pipeline === undefined
        && effectiveArgs?.childId === undefined
        && (effectiveArgs?.intent === undefined || effectiveArgs?.intent === 'spawn')
      const waitRequest = directFirstDispatch
        ? (effectiveArgs?.waitMode === 'background'
            ? { background: true, backgroundWaitMs: 0, requireConfirmedStart: true }
            : { background: true, backgroundWaitMs: DEFAULT_BACKGROUND_WAIT_MS, requireConfirmedStart: true })
        : {}
      const result = await dispatchIncrement(parent, effectiveArgs, exec, {
        callId: exec.callId,
        rootCallId: exec.rootCallId,
        ...(exec?.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
        ...waitRequest,
      }, config)
      delegationGate.noteDelegationResult(parent.session, result)
      return result
    },
  })

  const slimDelegateTool = defineTool({
    name: SLIM_AUTO_DELEGATE_TOOL_NAME,
    description:
      'Start one new ordinary specialist delegation with exactly role and prompt, plus optional scope. '
      + 'Make the first nonblank line of prompt one explicit title metadata line: `任务标题：简短动宾标题` or `Title: Short task action` (case-insensitive; ASCII or fullwidth colon; `Task title` accepted), followed by the complete task; never put secrets, credentials, file paths, URLs, logs, or the task body in the title. Only that single labelled line is parsed into a bounded, sanitized, safety-checked child-label fallback, and unsafe or unlabelled input falls back to role-only with no extra model call and no change to the raw prompt. '
      + 'This is the minimal first-dispatch entry when the current delegation guidance verifies it; it always fixes internal intent to "spawn" and accepts no childId, pipeline, intent, waitMode, description, replaceMessageId, inheritContext, or other extra keys. '
      + 'role is trimmed and lowercased and must be a supported role enabled in the current configuration. prompt is required and preserved verbatim. '
      + 'scope is optional for read-only roles and required, explicit and non-empty for write-capable designer/fixer: provide one literal file/directory path string or a non-empty array of literal path strings. '
      + 'Empty, blank, multiline, NUL, surrounding-whitespace, or glob/wildcard scope entries are rejected before preflight; literal paths keep their real filename characters and are never trimmed or broadened by this entry. '
      + 'scope is advisory coordination and audit metadata only, not an operating-system sandbox: it prevents parallel active write tasks with overlapping paths (`SCOPE_CONFLICT`), and a completed write dispatch can include an advisory `scopeAudit` notice for observed calls, including possible denials, not proof that files changed; it never expands host permissions and cannot be inferred from natural-language wording. '
      + 'A new first dispatch waits for the child to be verified running, then up to ' + DEFAULT_BACKGROUND_WAIT_MS + ' ms for a direct terminal result before returning accepted with childId and taskId while the child continues in the background; startup is outside that wait and accepted is not a result. '
      + 'A completed or accepted call through this entry satisfies the aggressive-delegation handoff. Follow the returned field and nextAction after INVALID_ARGUMENT instead of guessing or resending the same request. Only a root (main) session may call this tool; delegated children cannot delegate again.',
    parameters: {
      role: {
        type: 'string',
        required: true,
        description: 'Supported specialist role id. Surrounding whitespace and letter case are normalized; the role must be enabled in the current configuration. Roles: ' + ROLE_IDS.join(', ') + '.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'Complete self-contained task brief: goal and success criteria; necessary background and key decisions; relevant paths, lines, and evidence; editable scope and forbidden areas; what to return and which checks to run; open items. A nonblank string is preserved verbatim. Start it with one explicit title metadata line as its first nonblank line: `任务标题：简短动宾标题` or `Title: Short task action` (case-insensitive; ASCII or fullwidth colon; `Task title` accepted), followed by the complete task. The title is only a short action phrase; never put secrets, credentials, file paths, URLs, logs, or the task body in it. Only that single labelled line is parsed into a bounded, sanitized, safety-checked child label (unlabelled or unsafe input falls back to role-only). The child does not see this conversation.',
      },
      scope: {
        oneOf: [
          { type: 'string', description: 'One literal file or directory path.' },
          { type: 'array', items: { type: 'string' }, description: 'A non-empty array of literal file or directory paths.' },
        ],
        description:
          'Optional literal path scope: one path string or a non-empty array of path strings. Required and explicit for write-capable designer/fixer; omitted for a read-only role means no declared write scope. '
          + 'Blank, empty, multiline, NUL, surrounding-whitespace entries and glob/wildcard patterns are refused without trimming or broadening. It is advisory coordination and overlap/audit metadata only, not a sandbox or permission grant; host permissions remain authoritative.',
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
      feedback?.markEntered(exec)
      const parent = requireRootToolCaller(exec, 'slim_auto_delegate', 'dispatch specialists')
      noteEntered(exec)
      noteStaleHeldEntry(exec, parent, SLIM_AUTO_DELEGATE_TOOL_NAME)
      const normalized = normalizeSlimDelegateArguments(args)
      if (normalized.failure !== undefined) return normalized.failure
      let config
      try {
        config = effectiveConfigFor(sessionIdOf(parent))
      } catch (error) {
        throw new Error(`auto-slim slim_auto_delegate: configuration could not be read (${errorText(error)})`)
      }
      const guidance = routingPrompt(config)
      if (typeof guidance !== 'string' || guidance === '') {
        throw new Error(
          'auto-slim slim_auto_delegate: specialist delegation is unavailable in this session '
          + '(the plugin is disabled, no specialist role is enabled, or the active scheme is missing).',
        )
      }
      const result = await dispatcher.execute(parent, normalized.args, exec.signal, {
        callId: exec.callId,
        rootCallId: exec.rootCallId,
        ...(exec?.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
        background: true,
        backgroundWaitMs: DEFAULT_BACKGROUND_WAIT_MS,
        requireConfirmedStart: true,
      })
      delegationGate.noteDelegationResult(parent.session, result)
      return result
    },
  })

  const workspaceStatusTool = defineTool({
    name: WORKSPACE_STATUS_TOOL_NAME,
    description:
      'Read-only preflight for the root session: inspect the verified local session workspace and active Auto Slim task occupancy '
      + 'visible to this process. Accepts no command and no cwd; optional paths is an array of relative literal paths. '
      + 'File/worktree status and occupancy are separate. Unavailable, remote, incomplete, or truncated output is not evidence of a clean worktree. '
      + 'This tool never starts a delegation, never satisfies the aggressive-delegation handoff, and does not grant or change permissions. '
      + 'Only a root (main) session may call it; delegated children cannot use it.',
    parameters: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional bounded array of relative literal paths inside the verified local workspace. Omit to report only the worktree summary and active occupancy. Do not send commands, cwd, absolute paths, globs, or extra keys.',
      },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return renderWorkspaceStatus(value)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = requireRootToolCaller(exec, WORKSPACE_STATUS_TOOL_NAME, 'inspect workspace status')
      const parentId = sessionIdOf(parent)
      const surface = roots.get(parentId ?? parent)
      if (disposed || surface === undefined || surface.dead === true
        || surface.workspaceStatusRegistered !== true) {
        throw new Error(
          `auto-slim ${WORKSPACE_STATUS_TOOL_NAME}: workspace status is unavailable in this session `
          + '(there is no active verified root registration for it).',
        )
      }
      let paths
      try {
        paths = validateWorkspaceStatusArgs(args)
      } catch (error) {
        return workspaceStatusArgumentFailure(error)
      }
      let config
      try {
        config = effectiveConfigFor(parentId)
      } catch {
        throw new Error(`auto-slim ${WORKSPACE_STATUS_TOOL_NAME}: configuration could not be read`)
      }
      let guidance
      try {
        guidance = routingPrompt(config)
      } catch {
        guidance = ''
      }
      if (typeof guidance !== 'string' || guidance === '') {
        throw new Error(
          `auto-slim ${WORKSPACE_STATUS_TOOL_NAME}: workspace status is unavailable in this session `
          + '(specialist delegation is disabled or no specialist is enabled).',
        )
      }
      if (!guardInstalled) {
        throw new Error(`auto-slim ${WORKSPACE_STATUS_TOOL_NAME}: the host tool guard is unavailable`)
      }
      let inspected
      try {
        inspected = await inspectWorkspaceStatus(ctx, parent, exec, paths)
      } catch {
        throw new Error(
          `auto-slim ${WORKSPACE_STATUS_TOOL_NAME}: workspace status could not be inspected safely; `
          + 'do not assume the worktree is clean.',
        )
      }
      if (inspected === null || typeof inspected !== 'object' || Array.isArray(inspected)) {
        throw new Error(
          `auto-slim ${WORKSPACE_STATUS_TOOL_NAME}: workspace status could not be inspected safely; `
          + 'do not assume the worktree is clean.',
        )
      }
      let worktree
      let rawCwd
      try {
        const { cwd: reportedCwd, ...rest } = inspected
        rawCwd = reportedCwd
        worktree = rest
      } catch {
        throw new Error(
          `auto-slim ${WORKSPACE_STATUS_TOOL_NAME}: workspace status could not be inspected safely; `
          + 'do not assume the worktree is clean.',
        )
      }
      const trustedCwd = nonEmptyString(rawCwd) ? rawCwd : undefined
      let occupancy = { status: 'unavailable' }
      if (trustedCwd !== undefined && parentId !== undefined
        && typeof registry.inspectWorkspaceOccupancy === 'function') {
        try {
          const candidate = registry.inspectWorkspaceOccupancy({
            parentId,
            cwd: trustedCwd,
            paths,
          })
          if (candidate !== null && typeof candidate === 'object') occupancy = candidate
        } catch {
          occupancy = { status: 'unavailable' }
        }
      }
      const result = {}
      if (trustedCwd !== undefined) result.cwd = trustedCwd
      result.worktree = worktree
      result.occupancy = occupancy
      return result
    },
  })

  const slimResumeTool = defineTool({
    name: SLIM_AUTO_RESUME_TOOL_NAME,
    description:
      'Continue one already established ordinary helper child that this same root (main) session started. '
      + 'Accepts exactly `childId` and `prompt`, both required, and no role, scope, intent, options, pipeline, waitMode, replaceMessageId, or other extra keys. '
      + 'The plugin recovers the registered role and scope and normally uses the existing continue-only path; it never infers a role from text, accepts placeholders or appends to an active run. ' + FIXER_REPLACEMENT_GUIDANCE + ' '
      + 'Unknown, host-native, foreign, unstarted, active, retained, or unreconciled children are refused without sending anything. '
      + 'The existing continue path re-verifies caller, guard, ownership, live idle child, route, and ledger state, including races; host permissions and installed remote-tool policies are not bypassed or widened. '
      + 'A completed or accepted call through this entry satisfies the aggressive-delegation handoff. An accepted continuation only queues the increment and is not a completion result; the plugin does not guarantee a settlement notice for it. If no notice arrives and you are ready to stop waiting, call `slim_auto_task_status` once with the exact `taskId` from the receipt (read-only, not polling); `unreconciled` does not authorize re-dispatch or resume. '
      + 'Under PTC, call only the verified `tools.slim_auto_resume` binding inside `run_code`.',
    parameters: {
      childId: {
        type: 'string',
        required: true,
        description: 'The exact childId returned by the original dispatch for a settled helper child owned by this same parent session. It is not trimmed or normalized; do not invent or guess it.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'A complete increment for the same child. A nonblank string is preserved verbatim. Do not include role, scope, or intent keys; the registered role and original write scope are recovered internally.',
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
      feedback?.markEntered(exec)
      const parent = requireRootToolCaller(exec, SLIM_AUTO_RESUME_TOOL_NAME, 'continue an existing helper child')
      const parentId = sessionIdOf(parent)
      const surface = roots.get(parentId ?? parent)
      if (disposed || parentId === undefined || surface === undefined || surface.dead === true
        || surface.resumeRegistered !== true) {
        throw new Error(
          `auto-slim ${SLIM_AUTO_RESUME_TOOL_NAME}: continuation is unavailable in this session `
          + '(there is no active verified root registration for it).',
        )
      }
      if (isRemoteToolExecution(exec)) {
        return failedResult(
          'CHILD_RUN_STATE_CHANGED',
          'slim_auto_resume cannot verify local registry ownership for a remote-host execution; nothing was sent and no continuation was started',
          {
            field: 'childId',
            reason: 'remote-host-unverified',
            nextAction: 'Call slim_auto_resume only from the verified local root session; host remote-tool permissions are not bypassed or changed.',
          },
        )
      }
      const normalized = normalizeSlimResumeArguments(args)
      if (normalized.failure !== undefined) return normalized.failure
      const { childId, prompt } = normalized.args

      let known
      try {
        known = registry.lookup(childId)
      } catch {
        return failedResult('CHILD_LOOKUP_FAILED', 'child lookup failed; ownership could not be verified; nothing was sent and no continuation was started', {
          childId,
          field: 'childId',
          nextAction: 'Child ownership could not be verified; inspect the registry and retry only after the child is readable.',
        })
      }
      if (known === null || known === undefined || typeof known !== 'object' || Array.isArray(known)) {
        return failedResult('CHILD_NOT_FOUND', `child ${JSON.stringify(childId)} is not a registered ordinary helper child of this parent session; no continuation was started`, {
          childId,
          field: 'childId',
          nextAction: 'Use the exact childId returned by the original dispatch for a helper child of this parent. Unknown children cannot be resumed or replaced.',
        })
      }
      if (known.parentId !== parentId) {
        return failedResult('CHILD_PARENT_MISMATCH', 'child belongs to another parent session; cross-parent continuation is refused; nothing was sent and no continuation was started', {
          childId,
          field: 'childId',
          nextAction: 'Use a childId created by this same parent session. slim_auto_resume never resumes another parent\'s child.',
        })
      }
      if (known.childId !== undefined && known.childId !== childId) {
        return failedResult('CHILD_ID_MISMATCH', 'the registered child ownership does not match this childId; nothing was sent and no continuation was started', {
          childId,
          field: 'childId',
          nextAction: 'Use the exact childId from the verified ownership record; do not retry with an altered or guessed id.',
        })
      }
      if (!nonEmptyString(known.role) || !ROLE_IDS.includes(known.role)) {
        return failedResult('UNKNOWN_ROLE', 'only an established ordinary specialist child can be resumed; this ownership is not resumable; nothing was sent and no continuation was started', {
          childId,
          field: 'childId',
          nextAction: 'Use slim_auto_resume only for an ordinary helper child; council seats, synthesizers, and other roles keep their existing paths.',
        })
      }

      let activeTaskId
      let activeTaskVerified = false
      try {
        if (typeof registry.activeTaskIdOf === 'function') {
          activeTaskId = registry.activeTaskIdOf(childId)
          activeTaskVerified = true
        }
      } catch {
        activeTaskVerified = false
      }
      if (!activeTaskVerified) {
        return failedResult('CHILD_RUN_STATE_CHANGED', `the active execution state of child ${JSON.stringify(childId)} could not be verified; nothing was sent and no continuation was started`, {
          role: known.role,
          childId,
          reason: 'run-state-unverified',
          field: 'childId',
          nextAction: 'Inspect the child state and retry slim_auto_resume only after a verified settled idle child is present.',
        })
      }
      if (activeTaskId !== undefined && activeTaskId !== null) {
        return failedResult('CHILD_RUN_STATE_CHANGED', `child ${JSON.stringify(childId)} still owns an active or retained execution lock; slim_auto_resume is continue-only and refuses to steer it or start another run; nothing was sent`, {
          role: known.role,
          childId,
          reason: 'child-active',
          field: 'childId',
          nextAction: 'Wait for the current run to settle and for its completion evidence. Use the slim_auto_orchestrator append path only when an explicit append is appropriate; do not resend this resume request.',
        })
      }

      let logicalId
      let resumeFromAttemptId
      if (typeof registry.identityOf === 'function') {
        try {
          const identity = registry.identityOf(childId)
          logicalId = nonEmptyString(identity?.taskId) ? identity.taskId : undefined
        } catch {
          return failedResult('CHILD_RUN_STATE_CHANGED', `the task identity of child ${JSON.stringify(childId)} could not be verified; nothing was sent and no continuation was started`, {
            role: known.role,
            childId,
            reason: 'run-state-unverified',
            field: 'childId',
            nextAction: 'Inspect the child state and retry slim_auto_resume only after a verified settled idle child is present.',
          })
        }
      }
      if (logicalId === undefined && nonEmptyString(known.taskId)) logicalId = known.taskId
      if (logicalId !== undefined) {
        const inspected = await inspectLogicalTask(logicalId)
        if (inspected.supported) {
          if (!inspected.available) {
            return failedResult('TASK_LEDGER_UNAVAILABLE', 'the durable task state could not be read; nothing was sent and no continuation was started', {
              role: known.role,
              childId,
              field: 'childId',
              reason: 'storage-unavailable',
              nextAction: 'Do not retry or resume until the task ledger is readable and the settled task state can be verified.',
            })
          }
          if (!inspected.found) {
            return failedResult('CHILD_RUN_STATE_CHANGED', `child ${JSON.stringify(childId)} has no durable settled task history to continue; nothing was sent and no continuation was started`, {
              role: known.role,
              childId,
              reason: 'run-state-unverified',
              field: 'childId',
              nextAction: 'Do not retry this resume request; verify the child and task state before deciding whether any further dispatch is safe.',
            })
          }
          const attempts = inspected.task.attempts
          const parents = attempts.map(attempt => attempt?.parentId).filter(id => nonEmptyString(id))
          if (parents.some(id => id !== parentId)) {
            return failedResult('CHILD_PARENT_MISMATCH', 'the recorded task ownership does not match this parent session; nothing was sent and no continuation was started', {
              role: known.role,
              childId,
              field: 'childId',
              reason: 'run-state-unverified',
              nextAction: 'Do not retry with this childId; verify ownership and the exact child state first.',
            })
          }
          const effective = logicalTaskAttempt(attempts)
          const taskState = ledgerClassOf(effective ?? attempts[attempts.length - 1])
          if (recoverableAttempt(effective, parentId, childId, known.role)) resumeFromAttemptId = effective.attemptId
          if (taskState === 'unreconciled'
            || (taskState === 'pending' && inspected.persistent && effective?.localOwnershipUnverified === true)) {
            return failedResult('TASK_UNRECONCILED', 'the task ledger reports an unreconciled attempt for this child; nothing was sent and no continuation was started', {
              role: known.role,
              childId,
              taskId: logicalId,
              reason: 'unreconciled',
              field: 'childId',
              nextAction: 'Verify the previous task and child state before deciding whether any further dispatch is safe; do not retry, resume, or duplicate this task.',
            })
          }
          if (taskState === 'cancelled' || (taskState === 'failed' || taskState === 'succeeded') && resumeFromAttemptId === undefined) {
            return failedResult('TASK_CONTINUATION_DENIED', `the last recorded task for child ${JSON.stringify(childId)} ended as ${taskState}; slim_auto_resume cannot reopen it; nothing was sent and no continuation was started`, {
              role: known.role,
              childId,
              taskId: logicalId,
              reason: taskState,
              field: 'childId',
              nextAction: 'Start a new full task only when authorized; do not resend this resume request.',
            })
          }
          if (resumeFromAttemptId === undefined) {
            return failedResult('TASK_IN_PROGRESS', `the task ledger records an unfinished attempt for child ${JSON.stringify(childId)}; nothing was sent and no continuation was started`, {
              role: known.role,
              childId,
              taskId: logicalId,
              reason: 'not-settled',
              field: 'childId',
              nextAction: 'Wait for settlement and completion evidence; do not resume or resend automatically.',
            })
          }
        }
      }

      let config
      try {
        config = effectiveConfigFor(parentId)
      } catch (error) {
        throw new Error(`auto-slim ${SLIM_AUTO_RESUME_TOOL_NAME}: configuration could not be read (${errorText(error)})`)
      }
      const guidance = routingPrompt(config)
      if (typeof guidance !== 'string' || guidance === '') {
        throw new Error(
          `auto-slim ${SLIM_AUTO_RESUME_TOOL_NAME}: specialist delegation is unavailable in this session `
          + '(the plugin is disabled, no specialist role is enabled, or the active scheme is missing).',
        )
      }
      const result = await dispatchIncrement(parent, {
        role: known.role,
        prompt,
        childId,
        intent: 'continue',
      }, exec, {
        callId: exec.callId,
        rootCallId: exec.rootCallId,
        ...(resumeFromAttemptId === undefined ? {} : { resumeFromAttemptId }),
        ...(exec?.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
      }, config, known, logicalId)
      delegationGate.noteDelegationResult(parent.session, result)
      return result
    },
  })

  const taskStatusTool = defineTool({
    name: SLIM_AUTO_TASK_STATUS_TOOL_NAME,
    description:
      'Read-only status for a task or child owned by this same root (main) session. '
      + 'Accepts required `id`: the exact `taskId` or `childId` from a prior delegation receipt, passed bare with no kind prefix, trimming, normalization, placeholder, or extra key. Optional `attemptId` selects only that exact persisted same-parent attempt without falling back. A historical result does not prove the current lock or authorize resume or replay. '
      + 'A registered child id takes precedence over the logical-task interpretation of the same string: a same-parent claim is projected as that child, while a foreign or malformed claim returns unknown without a ledger lookup for that string. Only when the registry has no claim for `id` is it looked up as an exact local task id. '
      + 'Reports a fixed status (unknown, pending, unreconciled, or settled), the local execution lock state, availability for slim_auto_resume, and a next action. '
      + 'A verified live attempt may also report `phase`, `lastActivityAt` (epoch ms) and `retryCount` on demand. '
      + 'Uses exact same-parent registry and ledger evidence. Resume advice also requires a read-only host check of child identity and idle state. Unverified ownership returns unknown; prompts, tool parameters, foreign tasks, paths and host details stay private. '
      + 'It never creates, starts, resumes, steers, or cancels work, never activates a model or agent, and never polls. '
      + 'It does not count as a delegation handoff and does not change the council-first rule. '
      + 'The former taskId/childId arguments are refused with INVALID_ARGUMENT and a nextAction showing the required id shape. '
      + 'Under PTC, call only the verified `tools.slim_auto_task_status` binding inside `run_code`.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Required exact taskId or childId value from a prior delegation receipt. Pass the bare, untrimmed value; do not add a kind prefix or send placeholders, taskId, childId, or other extra keys.',
      },
      attemptId: {
        type: 'string',
        description: 'Optional exact aN attemptId. Omit for the current task or child status. A missing or foreign attempt returns unknown without fallback.',
      },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return renderTaskStatus(value)
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = requireRootToolCaller(exec, SLIM_AUTO_TASK_STATUS_TOOL_NAME, 'inspect delegated task status')
      const parentId = sessionIdOf(parent)
      const surface = roots.get(parentId ?? parent)
      if (disposed || parentId === undefined || surface?.agent !== parent || surface.dead === true
        || surface.taskStatusRegistered !== true) {
        throw new Error(
          `auto-slim ${SLIM_AUTO_TASK_STATUS_TOOL_NAME}: task status is unavailable in this session `
          + '(there is no active verified root registration for it).',
        )
      }
      const normalized = normalizeTaskStatusArgs(args)
      if (normalized.failure !== undefined) return normalized.failure
      if (isRemoteToolExecution(exec)) {
        return {
          ...buildTaskStatusView({ owned: false }),
          nextAction: 'Local task status is unavailable for a remote-host execution; no local registry or ledger state was read or changed, and installed remote-tool permissions are unchanged.',
        }
      }
      let config
      try {
        config = effectiveConfigFor(parentId)
      } catch {
        throw new Error(`auto-slim ${SLIM_AUTO_TASK_STATUS_TOOL_NAME}: configuration could not be read`)
      }
      let guidance
      try {
        guidance = routingPrompt(config)
      } catch {
        guidance = ''
      }
      if (typeof guidance !== 'string' || guidance === '') {
        throw new Error(
          `auto-slim ${SLIM_AUTO_TASK_STATUS_TOOL_NAME}: task status is unavailable in this session `
          + '(specialist delegation is disabled or no specialist is enabled).',
        )
      }
      if (normalized.attemptId !== undefined
        && !entryProofUsable(classifyTaskStatusSurface(surface, surfaceEvidence(exec, SLIM_AUTO_TASK_STATUS_TOOL_NAME)))) {
        return buildTaskStatusView({ owned: false })
      }
      const evidence = await taskStatusForId(parent, parentId, normalized.id, normalized.attemptId)
      function statusView(snapshot) {
        const view = buildTaskStatusView(snapshot)
        // Only the exact query exposes an attempt id; old id-only callers compare the task view across runs.
        if (normalized.attemptId === undefined) delete view.attemptId
        if (view.status === 'pending' && view.lock === 'held' && view.ledger === 'pending' && !view.historical
          && nonEmptyString(view.taskId) && nonEmptyString(view.childId) && isAttemptId(snapshot.currentAttemptId)) {
          Object.assign(view, getProgressTracker(ctx)?.activityFor(parent, view.taskId, view.childId, snapshot.currentAttemptId))
        }
        if (view.status === 'settled' && view.ledger === 'failed' && view.lock === 'free'
          && isAttemptId(snapshot.currentAttemptId)
          && dispatcher.isRecoveryPending?.(parent, view.childId, snapshot.currentAttemptId) === true) {
          return { ...view, status: 'pending', verified: false, availability: 'blocked', nextAction: RECOVERY_PENDING_GUIDANCE }
        }
        return view
      }
      let view = statusView(evidence)
      if (view.availability !== 'available') return view
      const { childId, taskId, role, claim: known } = evidence
      const claimState = childClaimState(known)
      function stillOwned() {
        try {
          return requireRootToolCaller(exec, SLIM_AUTO_TASK_STATUS_TOOL_NAME, 'inspect delegated task status') === parent
            && sessionIdOf(parent) === parentId && roots.get(parentId) === surface && surface.agent === parent
            && !surface.dead && surface.taskStatusRegistered && !isRemoteToolExecution(exec)
            && (normalized.id === childId || registry.lookup(normalized.id) === undefined)
            && registry.lookup(childId) === known && known.childId === childId && known.role === role
            && known.parentId === parentId && sameChildClaim(claimState, childClaimState(known))
            && childLogicalId(childId, known) === taskId
        } catch {
          return false
        }
      }
      function availableRoute() {
        try {
          if (fixerHandoffs.has(known)) return false
          const original = known.selection
          if (!isPlainObject(original)) return false
          const { provider, model } = original
          const currentConfig = effectiveConfigFor(parentId)
          if (!nonEmptyString(provider) || !nonEmptyString(model)
            || !entryProofUsable(classifyTaskStatusSurface(surface, surfaceEvidence(exec, SLIM_AUTO_TASK_STATUS_TOOL_NAME)))
            || !entryProofUsable(classifyResumeSurface(surface, surfaceEvidence(exec, SLIM_AUTO_RESUME_TOOL_NAME)))) return false
          if (Object.hasOwn(known, 'permissionKey')) {
            const key = memberPermissionKey(currentConfig, role)
            if (known.permissionKey !== key) {
              return role === 'fixer' && view.ledger === 'succeeded'
                && fixerReplacementPlan(parent, exec, SLIM_AUTO_RESUME_TOOL_NAME, known, taskId, evidence.currentAttemptId, key)
                && 'replacement'
            }
          }
          return roleRoutes(currentConfig, role, parent.model.current()).some(route => route.provider === provider && route.model === model)
        } catch {
          return false
        }
      }
      function blocked(reason) {
        return {
          ...view,
          availability: 'blocked',
          nextAction: view.failureClass === undefined ? reason : `${view.nextAction} ${reason}`,
        }
      }
      function unavailable() {
        const handoff = fixerHandoffs.get(known)
        if (!handoff) return blocked('The task is settled, but the resume entry or original child route is unavailable. Verify the current configuration and tools before continuing.')
        return blocked(handoff.childId
          ? `Check the new fixer ${handoff.childId} (task ${handoff.taskId}); do not resume the previous child.`
          : 'A replacement is pending. Wait for its receipt; do not resend.')
      }
      const unverified = 'The task is settled, but the host could not verify child identity and idle state for this attempt. Do not resend or resume; verify the child and task state first.'
      if (!stillOwned()) return buildTaskStatusView({ owned: false })
      const route = availableRoute()
      if (!route) return unavailable()
      if (exec.signal?.aborted || childLockState(childId) !== 'free') return blocked(unverified)
      let verified = false
      try {
        const proof = await dispatcher.verifyResumeIdentity?.(parentId, childId, known, exec.signal)
        verified = isPlainObject(proof) && proof.ok === true
      } catch {
        // Host failures and storage metadata must never enter task status.
      }
      if (!stillOwned()) return buildTaskStatusView({ owned: false })
      const current = await taskStatusForTask(parent, parentId, taskId, normalized.attemptId)
      if (!stillOwned() || current.claim !== known || current.childId !== childId || current.role !== role) {
        return buildTaskStatusView({ owned: false })
      }
      view = statusView(current)
      if (view.availability !== 'available') return view
      if (!verified || exec.signal?.aborted || current.currentAttemptId !== evidence.currentAttemptId
        || current.ledger !== evidence.ledger || childLockState(childId) !== 'free') return blocked(unverified)
      if (availableRoute() !== route) return unavailable()
      if (route === 'replacement') view.nextAction = 'Call slim_auto_resume with this childId and only the new increment in prompt. ' + FIXER_REPLACEMENT_GUIDANCE
      return view
    },
  })

  let feedback
  try {
    feedback = createDelegationFeedback(ctx, {
      owned: [
        { name: ORCHESTRATOR_TOOL_NAME, definition: tool },
        { name: SLIM_AUTO_DELEGATE_TOOL_NAME, definition: slimDelegateTool },
        { name: SLIM_AUTO_RESUME_TOOL_NAME, definition: slimResumeTool },
      ],
    })
  } catch {
    feedback = undefined
  }

  const councilJobs = new WeakMap()
  function startCouncilJob(parent, args, exec) {
    const session = parent.session
    const existing = councilJobs.get(session)
    if (existing) return {
      status: 'running', jobId: existing, alreadyRunning: true,
      message: 'A previous council is still running for this session. No new question or seats were started.',
    }
    const owner = session?.id
    const jobs = serviceOf(parent.ctx, 'jobs') ?? serviceOf(ctx, 'jobs')
    if (!nonEmptyString(owner) || typeof jobs?.start !== 'function') {
      return failedResult('COUNCIL_JOBS_UNAVAILABLE', 'The host background-job controller is required to run a council. No seats were started.')
    }
    if (exec.signal?.aborted) return { status: 'aborted', code: 'COUNCIL_ABORTED', message: 'Cancelled before any seats were started.' }
    const controller = new AbortController()
    const execInfo = {
      callId: exec.callId,
      rootCallId: exec.rootCallId,
      background: true,
      ...(exec?.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
    }
    let jobId
    try {
      jobId = jobs.start({ kind: 'council', label: 'Council review', owner,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        run() {
          const done = Promise.resolve().then(async () => {
            try {
              const result = sanitizeCouncilToolResult(await councilImpl.execute(parent, args, controller.signal, execInfo))
              const timedOut = result?.code === 'COUNCIL_WAIT_TIMEOUT'
              const status = result?.status === 'completed' || result?.status === 'ready_for_main'
                ? 'completed' : result?.status === 'aborted' && !timedOut ? 'killed' : 'failed'
              return { status, ...(timedOut ? { detail: result.code } : {}), result: renderCouncilResult(result).map(part => part.text).join('\n') }
            } catch {
              return { status: 'failed', result: 'Council failed before a verified result was available. Do not synthesize a conclusion.' }
            } finally {
              if (councilJobs.get(session) === jobId) councilJobs.delete(session)
            }
          })
          return { done, cancel: () => controller.abort() }
        },
      })
    } catch {
      return failedResult('COUNCIL_JOBS_UNAVAILABLE', 'The host refused to register the council background job. No seats were started.')
    }
    councilJobs.set(session, jobId)
    return { status: 'running', jobId }
  }

  const councilTool = councilImpl === undefined
    ? undefined
    : defineTool({
      name: COUNCIL_TOOL_NAME,
      description:
        'Run one explicit council review through the configured read-only seats. On an explicit council request call this tool immediately as your first tool call; do not inspect the workspace first — the seats have their own read-only tools. Use ONLY when the user '
        + 'explicitly invokes `/council` or explicitly requests a council/parliament review; never use it '
        + 'for ordinary tasks or on your own initiative. Pass the complete question and evidence; the '
        + 'selected seats run read-only. Native and PTC both return a background job ID immediately, not a conclusion. '
        + COUNCIL_BACKGROUND_GUIDANCE + ' '
        + 'All selected seats must finish or explicitly fail before synthesis. A `ready_for_main` result keeps every seat original and the instructions for the main '
        + 'model to verify and synthesize; a `completed` independent-synthesizer result carries only the '
        + 'synthesized text; `failed`/`aborted` (including zero valid seats) must be reported as such. '
        + 'There is no path that skips seats and synthesizes directly, and no council conclusion may be '
        + 'fabricated.',
      parameters: {
        question: {
          type: 'string',
          required: true,
          description:
            'The complete council question or decision. It must make sense without this conversation '
            + 'because every seat receives only this question and `evidence`.',
        },
        evidence: {
          type: 'string',
          description:
            'Optional shared evidence for every seat: paths, line references, excerpts, constraints, and '
            + 'what should be verified. Do not include secrets or unrelated conversation history.',
        },
        seats: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional seat ids. Omit or pass [] to use all enabled seats (at least two must be enabled). '
            + 'A non-empty list must contain 2–5 distinct enabled seat ids (for example alpha, beta).',
        },
      },
      output: {
        schema: { type: 'json' },
        render(_args, value) {
          return renderCouncilResult(value)
        },
      },
      async execute(args, exec) {
        const parent = requireRootToolCaller(exec, 'council', 'request a council review')
        let config
        try {
          config = effectiveConfigFor(sessionIdOf(parent))
        } catch (error) {
          throw new Error(`auto-slim council: configuration could not be read (${errorText(error)})`)
        }
        if (!isCouncilConfigured(config)) {
          throw new Error(
            'auto-slim council: council review is unavailable in this session '
            + '(the plugin or council is disabled).',
          )
        }
        delegationGate.noteCouncilStarted(parent.session)
        return startCouncilJob(parent, args, exec)
      },
    })

  function installGlobalGuard() {
    const tools = serviceOf(ctx, 'tools')
    if (typeof tools?.guard !== 'function') {
      if (!guardWarned) {
        guardWarned = true
        warn(ctx, 'auto-slim: ctx.tools.guard is unavailable; the slim_auto_orchestrator tool is not registered and plugin children are refused')
      }
      return false
    }
    try {
      const lift = tools.guard(globalToolGuard)
      globalGuardLift = typeof lift === 'function' ? lift : undefined
      return true
    } catch (error) {
      if (!guardWarned) {
        guardWarned = true
        warn(ctx, `auto-slim: could not install the registry tool guard (${errorText(error)}); the slim_auto_orchestrator tool is not registered`)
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
      'No slim_auto_orchestrator tool is registered until the conflict or configuration problem is resolved.',
    ].join('\n')
  }

  function councilNoticeFor(reasons) {
    const detail = reasons.filter(item => nonEmptyString(item)).join('; ')
    return [
      '## Council review',
      '',
      `Council review is unavailable in this session: ${detail || 'unavailable'}.`,
      '',
      'No slim_auto_council tool is registered until the conflict or configuration problem is resolved.',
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
    }
  }

  function removeSlimDelegateTool(surface) {
    if (!surface.slimDelegateRegistered) return
    surface.slimDelegateRegistered = false
    const lift = surface.slimDelegateLift
    surface.slimDelegateLift = undefined
    try {
      if (typeof lift === 'function') lift()
    } catch {
    }
  }

  function removeWorkspaceStatusTool(surface) {
    if (!surface.workspaceStatusRegistered) return
    surface.workspaceStatusRegistered = false
    const lift = surface.workspaceStatusLift
    surface.workspaceStatusLift = undefined
    try {
      if (typeof lift === 'function') lift()
    } catch {
    }
  }

  function removeResumeTool(surface) {
    if (!surface.resumeRegistered) return
    surface.resumeRegistered = false
    const lift = surface.resumeLift
    surface.resumeLift = undefined
    try {
      if (typeof lift === 'function') lift()
    } catch {
    }
  }

  function removeTaskStatusTool(surface) {
    if (!surface.taskStatusRegistered) return
    surface.taskStatusRegistered = false
    const lift = surface.taskStatusLift
    surface.taskStatusLift = undefined
    try {
      if (typeof lift === 'function') lift()
    } catch {
    }
  }

  function removeCouncilTool(surface) {
    if (!surface.councilRegistered) return
    surface.councilRegistered = false
    const lift = surface.councilLift
    surface.councilLift = undefined
    try {
      if (typeof lift === 'function') lift()
    } catch {
    }
  }

  function setMask(surface, wanted) {
    if (wanted === surface.maskOn) return true
    if (!wanted) {
      surface.maskOn = false
      const lift = surface.maskLift
      surface.maskLift = undefined
      try {
        if (typeof lift === 'function') lift()
      } catch {
      }
      return true
    }
    const tools = serviceOf(surface.agent?.ctx, 'tools')
    if (typeof tools?.restrict !== 'function') {
      if (surface.maskWarned !== true) {
        surface.maskWarned = true
        warn(surface.agent?.ctx ?? ctx, 'auto-slim: specialistsFirst is on, but this host cannot mask the built-in delegation tools (tools.restrict missing)')
      }
      return false
    }
    try {
      const lift = tools.restrict({ deny: [...SPAWN_MASK_TOOLS] })
      surface.maskLift = typeof lift === 'function' ? lift : undefined
      surface.maskOn = true
      return true
    } catch (error) {
      if (surface.maskWarned !== true) {
        surface.maskWarned = true
        warn(surface.agent?.ctx ?? ctx, `auto-slim: could not mask built-in delegation tools while specialistsFirst is on (${errorText(error)})`)
      }
      return false
    }
  }

  function disposeSurfaceCommunication(surface) {
    const held = surface.communication
    if (held === undefined) return
    surface.communication = undefined
    try {
      if (typeof held.dispose === 'function') held.dispose()
    } catch {
    }
  }

  function disposeSurfaceFeedbackContext(surface) {
    const lift = surface.feedbackLift
    surface.feedbackLift = undefined
    if (typeof lift !== 'function') return
    try {
      lift()
    } catch {
    }
  }

  function communicationRouteFor(surface) {
    try {
      if (disposed || surface?.dead === true) return 'unavailable'
      const proofs = classifyDelegationEntries(surface)
      if (entryProofUsable(proofs[ORCHESTRATOR_TOOL_NAME])) {
        return proofs[ORCHESTRATOR_TOOL_NAME].route === 'ptc' ? 'ptc' : 'native'
      }
      if (entryProofUsable(proofs[SLIM_AUTO_DELEGATE_TOOL_NAME])) {
        return proofs[SLIM_AUTO_DELEGATE_TOOL_NAME].route === 'ptc' ? 'ptc-simple' : 'native-simple'
      }
      return 'unavailable'
    } catch {
      return 'unavailable'
    }
  }

  function syncSurfaceCommunication(surface) {
    try {
      if (surface.dead || !hasRegisteredDelegationEntry(surface)) {
        disposeSurfaceCommunication(surface)
      } else if (surface.communication === undefined) {
        let result
        try {
          result = registerCommunicationContext(surface.agent, {
            mode: 'parent',
            route: () => communicationRouteFor(surface),
            runningTaskReview: () => dispatcher.runningTaskReview?.(surface.agent),
          })
        } catch {
          result = Object.freeze({ mounted: false, reason: 'registration-failed', dispose() {} })
        }
        surface.communication = result
      }
    } catch {
    }
    syncSurfaceFeedbackContext(surface)
  }

  function syncSurfaceFeedbackContext(surface) {
    try {
      if (surface.dead || !hasRegisteredDelegationEntry(surface) || disposed) {
        disposeSurfaceFeedbackContext(surface)
        return
      }
      if (feedback === undefined || surface.feedbackLift !== undefined) return
      const systemPrompt = serviceOf(surface.agent?.ctx, 'systemPrompt')
      if (typeof systemPrompt?.context !== 'function'
        || typeof systemPrompt?.getContextOrder !== 'function') return
      let order
      try {
        const base = systemPrompt.getContextOrder('SUBAGENT_DELEGATION')
        if (typeof base !== 'number' || !Number.isFinite(base)) return
        order = base + 1
      } catch {
        return
      }
      try {
        const lift = systemPrompt.context({
          name: DELEGATION_FEEDBACK_CONTEXT_NAME,
          order,
          interpolate: false,
          text: () => {
            try {
              if (surface.dead || !hasRegisteredDelegationEntry(surface) || disposed) return ''
              return feedback.status(surface.agent)
            } catch {
              return ''
            }
          },
        })
        if (typeof lift === 'function') surface.feedbackLift = lift
      } catch {
      }
    } catch {
    }
  }

  function logSurface(surface, key, message) {
    if (surface.lastLogKey === key) return
    surface.lastLogKey = key
    warn(surface.agent?.ctx ?? ctx, message)
  }

  function logCouncil(surface, key, message) {
    if (surface.councilLastLogKey === key) return
    surface.councilLastLogKey = key
    warn(surface.agent?.ctx ?? ctx, message)
  }

  function logWorkspaceStatus(surface, key, message) {
    if (surface.workspaceStatusLastLogKey === key) return
    surface.workspaceStatusLastLogKey = key
    warn(surface.agent?.ctx ?? ctx, message)
  }

  function logResume(surface, key, message) {
    if (surface.resumeLastLogKey === key) return
    surface.resumeLastLogKey = key
    warn(surface.agent?.ctx ?? ctx, message)
  }

  function logTaskStatus(surface, key, message) {
    if (surface.taskStatusLastLogKey === key) return
    surface.taskStatusLastLogKey = key
    warn(surface.agent?.ctx ?? ctx, message)
  }

  function ensureCouncilSection(surface, wanted) {
    if (wanted && !surface.councilSectionRegistered) {
      const systemPrompt = serviceOf(surface.agent?.ctx, 'systemPrompt')
      if (typeof systemPrompt?.section !== 'function') {
        if (surface.councilSectionWarned !== true) {
          surface.councilSectionWarned = true
          warn(surface.agent?.ctx ?? ctx, 'auto-slim: systemPrompt.section is unavailable; council guidance will not be shown')
        }
        return
      }
      let order = SECTION_ORDER_FALLBACK + 1
      try {
        if (typeof systemPrompt.getSectionOrder === 'function') {
          const base = systemPrompt.getSectionOrder('TOOL_SUBAGENT')
          if (typeof base === 'number' && Number.isFinite(base)) order = base + 2
        }
      } catch {
      }
      try {
        const lift = systemPrompt.section({
          name: COUNCIL_SECTION_NAME,
          order,
          interpolate: false,
          text: () => {
            try {
              if (surface.dead) return ''
              if (surface.councilNotice !== '') return surface.councilNotice
              if (!surface.councilRegistered) return ''
              return councilGuidance(effectiveConfigFor(surface.key))
            } catch {
              return ''
            }
          },
        })
        surface.councilSectionRegistered = true
        surface.councilSectionLift = typeof lift === 'function' ? lift : undefined
      } catch (error) {
        if (surface.councilSectionWarned !== true) {
          surface.councilSectionWarned = true
          warn(surface.agent?.ctx ?? ctx, `auto-slim: could not register the council prompt section (${errorText(error)})`)
        }
      }
      return
    }
    if (!wanted && surface.councilSectionRegistered) {
      surface.councilSectionRegistered = false
      const lift = surface.councilSectionLift
      surface.councilSectionLift = undefined
      try {
        if (typeof lift === 'function') lift()
      } catch {
      }
    }
  }

  function statusRegistrationView(tools) {
    let registrations
    try {
      registrations = tools?.registrations
    } catch {
      return null
    }
    if (registrations === null
      || (typeof registrations !== 'object' && typeof registrations !== 'function')) return null
    return registrations
  }

  function rawNamedToolState(surface, name, owned, registered) {
    const tools = toolsForSurface(surface)
    const registrations = statusRegistrationView(tools)
    if (registrations === null) return 'absent'
    try {
      if (typeof registrations.getAll === 'function') {
        const listed = registrations.getAll(surface.agent)
        if (!Array.isArray(listed)) return 'unavailable'
        const matches = listed.filter(entry => definitionNameOf(entry) === name)
        if (matches.length === 0) return 'none'
        if (registered && matches.length === 1
          && derivesFromOwnedDefinition(matches[0], owned)) return 'own'
        return 'foreign'
      }
      if (typeof registrations.get === 'function') {
        const current = registrations.get(name, surface.agent)
        if (current === undefined || current === null) return 'none'
        if (registered && derivesFromOwnedDefinition(current, owned)) return 'own'
        return 'foreign'
      }
    } catch {
      return 'unavailable'
    }
    return 'absent'
  }

  function rawWorkspaceStatusState(surface) {
    return rawNamedToolState(
      surface,
      WORKSPACE_STATUS_TOOL_NAME,
      workspaceStatusTool,
      surface.workspaceStatusRegistered === true,
    )
  }

  function namedToolConflictForSurface(surface, name, owned, registered, proof) {
    const raw = rawNamedToolState(surface, name, owned, registered)
    if (raw === 'foreign' || raw === 'unavailable') return true
    if (proof.stale === true || proof.state === 'conflict') return true
    if (raw === 'own') return false
    if (registered === true) {
      return !(proof.state === 'own'
        && (proof.route === 'native' || proof.route === 'ptc'))
    }
    if (proof.state === 'own') return true
    if (raw === 'none') return false
    if (raw === 'absent') {
      return !(proof.state === 'missing' && (proof.route === 'native' || proof.route === 'ptc'))
    }
    return true
  }

  function workspaceStatusConflictForSurface(surface) {
    const proof = classifyWorkspaceStatusSurface(surface)
    return namedToolConflictForSurface(
      surface,
      WORKSPACE_STATUS_TOOL_NAME,
      workspaceStatusTool,
      surface.workspaceStatusRegistered === true,
      proof,
    )
  }

  function syncSurface(surface, config, configError, conflictsForNames) {
    if (surface.dead) return
    if (configError !== undefined) {
      removeTool(surface)
      removeSlimDelegateTool(surface)
      removeWorkspaceStatusTool(surface)
      removeResumeTool(surface)
      removeTaskStatusTool(surface)
      removeCouncilTool(surface)
      setMask(surface, false)
      ensureCouncilSection(surface, false)
      surface.notice = noticeFor(['configuration could not be read'])
      surface.councilNotice = ''
      surface.councilLastLogKey = ''
      logSurface(surface, `config:${errorText(configError)}`, `auto-slim: configuration could not be read (${errorText(configError)}); delegation is unavailable`)
      syncSurfaceCommunication(surface)
      return
    }
    let delegationLive = false
    try {
      delegationLive = routingPrompt(config) !== ''
    } catch {
      delegationLive = false
    }
    const councilLive = councilImpl !== undefined && isCouncilConfigured(config)
    ensureCouncilSection(surface, councilLive)
    if (!delegationLive && !councilLive) {
      removeTool(surface)
      removeSlimDelegateTool(surface)
      removeWorkspaceStatusTool(surface)
      removeResumeTool(surface)
      removeTaskStatusTool(surface)
      removeCouncilTool(surface)
      setMask(surface, false)
      surface.notice = ''
      surface.councilNotice = ''
      surface.lastLogKey = ''
      surface.councilLastLogKey = ''
      surface.workspaceStatusLastLogKey = ''
      surface.resumeLastLogKey = ''
      surface.taskStatusLastLogKey = ''
      syncSurfaceCommunication(surface)
      return
    }
    if (!guardInstalled) guardInstalled = installGlobalGuard()
    const visible = listVisibleToolNames(serviceOf(surface.agent?.ctx, 'tools'), surface.agent)
      ?? listVisibleToolNames(serviceOf(ctx, 'tools'), undefined)
      ?? []
    const existing = visible.filter(name =>
      !(name === ORCHESTRATOR_TOOL_NAME && surface.toolRegistered)
      && !(name === SLIM_AUTO_DELEGATE_TOOL_NAME && surface.slimDelegateRegistered)
      && !(name === COUNCIL_TOOL_NAME && surface.councilRegistered)
      && !(name === WORKSPACE_STATUS_TOOL_NAME && surface.workspaceStatusRegistered)
      && !(name === SLIM_AUTO_RESUME_TOOL_NAME && surface.resumeRegistered)
      && !(name === SLIM_AUTO_TASK_STATUS_TOOL_NAME && surface.taskStatusRegistered))
    const detected = guardInstalled ? conflictsForNames(existing) : []
    const orchestratorConflicts = [...new Set([
      ...detected.filter(name => name !== SLIM_AUTO_DELEGATE_TOOL_NAME && name !== WORKSPACE_STATUS_TOOL_NAME
        && name !== SLIM_AUTO_RESUME_TOOL_NAME && name !== SLIM_AUTO_TASK_STATUS_TOOL_NAME),
      ...(existing.includes(ORCHESTRATOR_TOOL_NAME) ? [ORCHESTRATOR_TOOL_NAME] : []),
    ])]
    const slimDelegateConflicts = [...new Set([
      ...detected.filter(name => name !== ORCHESTRATOR_TOOL_NAME && name !== WORKSPACE_STATUS_TOOL_NAME
        && name !== SLIM_AUTO_RESUME_TOOL_NAME && name !== SLIM_AUTO_TASK_STATUS_TOOL_NAME),
      ...(existing.includes(SLIM_AUTO_DELEGATE_TOOL_NAME) ? [SLIM_AUTO_DELEGATE_TOOL_NAME] : []),
    ])]
    const councilConflicts = [...new Set([
      ...detected.filter(name => name !== ORCHESTRATOR_TOOL_NAME && name !== SLIM_AUTO_DELEGATE_TOOL_NAME
        && name !== WORKSPACE_STATUS_TOOL_NAME && name !== SLIM_AUTO_RESUME_TOOL_NAME
        && name !== SLIM_AUTO_TASK_STATUS_TOOL_NAME),
      ...(existing.includes(COUNCIL_TOOL_NAME) ? [COUNCIL_TOOL_NAME] : []),
    ])]

    if (!delegationLive) {
      removeTool(surface)
      removeSlimDelegateTool(surface)
      setMask(surface, false)
      surface.notice = ''
      surface.lastLogKey = ''
    } else if (!guardInstalled) {
      removeTool(surface)
      removeSlimDelegateTool(surface)
      setMask(surface, false)
      surface.notice = noticeFor(['the host tool guard is unavailable, so delegated-session permissions cannot be enforced'])
      logSurface(surface, 'guard-unavailable', 'auto-slim: the host tool guard is unavailable; delegation tools are not registered')
    } else {
      const orchestratorAllowed = orchestratorConflicts.length === 0
      const slimDelegateAllowed = slimDelegateConflicts.length === 0
      const conflictNames = [...new Set([...orchestratorConflicts, ...slimDelegateConflicts])]
      const logConflict = () => logSurface(surface, `conflict:${conflictNames.join('|')}`,
        `auto-slim: delegation conflict(s) detected: ${conflictNames.join('; ')}; unaffected verified delegation entries remain registered`)
      if (!orchestratorAllowed && !slimDelegateAllowed) {
        removeTool(surface)
        removeSlimDelegateTool(surface)
        setMask(surface, false)
        surface.notice = noticeFor(conflictNames)
        logSurface(surface, `conflict:${conflictNames.join('|')}`,
          `auto-slim: delegation conflict(s) detected: ${conflictNames.join('; ')}; delegation tools are not registered`)
      } else if (!setMask(surface, config.specialistsFirst === true)) {
        removeTool(surface)
        removeSlimDelegateTool(surface)
        surface.notice = noticeFor(['the host cannot mask the built-in delegation tools while specialistsFirst is on, so the delegation tools are not registered'])
        logSurface(surface, 'mask-unavailable', 'auto-slim: the host cannot mask the built-in delegation tools while specialistsFirst is on; delegation tools are not registered')
      } else {
        if (!orchestratorAllowed) removeTool(surface)
        if (!slimDelegateAllowed) removeSlimDelegateTool(surface)
        const registrationFailures = []
        if (orchestratorAllowed && !surface.toolRegistered) {
          try {
            const tools = serviceOf(surface.agent?.ctx, 'tools')
            if (typeof tools?.register !== 'function') throw new Error('tools service is unavailable')
            const lift = tools.register(tool)
            surface.toolRegistered = true
            surface.toolLift = typeof lift === 'function' ? lift : undefined
          } catch (error) {
            surface.toolRegistered = false
            surface.toolLift = undefined
            registrationFailures.push({
              label: 'the slim_auto_orchestrator tool',
              message: `could not register the slim_auto_orchestrator tool (${errorText(error)})`,
            })
          }
        }
        if (slimDelegateAllowed && !surface.slimDelegateRegistered) {
          try {
            const tools = serviceOf(surface.agent?.ctx, 'tools')
            if (typeof tools?.register !== 'function') throw new Error('tools service is unavailable')
            const lift = tools.register(slimDelegateTool)
            surface.slimDelegateRegistered = true
            surface.slimDelegateLift = typeof lift === 'function' ? lift : undefined
          } catch (error) {
            surface.slimDelegateRegistered = false
            surface.slimDelegateLift = undefined
            registrationFailures.push({
              label: 'the slim_auto_delegate tool',
              message: `could not register the slim_auto_delegate tool (${errorText(error)})`,
            })
          }
        }
        const registrationReasons = registrationFailures.map(failure => failure.label + ' could not be registered')
        if (!hasRegisteredDelegationEntry(surface)) {
          setMask(surface, false)
          surface.notice = noticeFor([...conflictNames, ...registrationReasons])
          if (registrationFailures.length > 0) {
            logSurface(surface, `register:${registrationFailures.map(failure => failure.message).join('|')}`,
              'auto-slim: ' + registrationFailures.map(failure => failure.message).join('; '))
          } else if (conflictNames.length > 0) {
            logSurface(surface, `conflict:${conflictNames.join('|')}`,
              `auto-slim: delegation conflict(s) detected: ${conflictNames.join('; ')}; delegation tools are not registered`)
          }
        } else {
          surface.notice = ''
          if (conflictNames.length > 0) logConflict()
          else if (registrationFailures.length > 0) {
            logSurface(surface, `register:${registrationFailures.map(failure => failure.message).join('|')}`,
              'auto-slim: ' + registrationFailures.map(failure => failure.message).join('; '))
          } else {
            surface.lastLogKey = ''
          }
        }
      }
    }

    if (!delegationLive || !guardInstalled) {
      removeWorkspaceStatusTool(surface)
    } else {
      const statusCollision = workspaceStatusConflictForSurface(surface)
        || detected.includes(WORKSPACE_STATUS_TOOL_NAME)
      if (statusCollision) {
        removeWorkspaceStatusTool(surface)
        logWorkspaceStatus(surface, 'conflict',
          'auto-slim: a foreign or unverified slim_auto_workspace_status definition occupies this root; the workspace status tool is not registered')
      } else if (!surface.workspaceStatusRegistered) {
        try {
          const tools = serviceOf(surface.agent?.ctx, 'tools')
          if (typeof tools?.register !== 'function') throw new Error('tools service is unavailable')
          const lift = tools.register(workspaceStatusTool)
          surface.workspaceStatusRegistered = true
          surface.workspaceStatusLift = typeof lift === 'function' ? lift : undefined
          surface.workspaceStatusLastLogKey = ''
        } catch (error) {
          surface.workspaceStatusRegistered = false
          surface.workspaceStatusLift = undefined
          logWorkspaceStatus(surface, `register:${errorText(error)}`,
            `auto-slim: could not register the slim_auto_workspace_status tool (${errorText(error)})`)
        }
      } else {
        surface.workspaceStatusLastLogKey = ''
      }
    }

    if (!delegationLive || !guardInstalled) {
      removeResumeTool(surface)
      removeTaskStatusTool(surface)
    } else {
      const resumeCollision = namedToolConflictForSurface(
        surface,
        SLIM_AUTO_RESUME_TOOL_NAME,
        slimResumeTool,
        surface.resumeRegistered === true,
        classifyResumeSurface(surface),
      ) || detected.includes(SLIM_AUTO_RESUME_TOOL_NAME)
      if (resumeCollision) {
        removeResumeTool(surface)
        logResume(surface, 'conflict',
          'auto-slim: a foreign or unverified slim_auto_resume definition occupies this root; the resume tool is not registered')
      } else if (!surface.resumeRegistered) {
        try {
          const tools = serviceOf(surface.agent?.ctx, 'tools')
          if (typeof tools?.register !== 'function') throw new Error('tools service is unavailable')
          const lift = tools.register(slimResumeTool)
          surface.resumeRegistered = true
          surface.resumeLift = typeof lift === 'function' ? lift : undefined
          surface.resumeLastLogKey = ''
        } catch (error) {
          surface.resumeRegistered = false
          surface.resumeLift = undefined
          logResume(surface, `register:${errorText(error)}`,
            `auto-slim: could not register the slim_auto_resume tool (${errorText(error)})`)
        }
      } else {
        surface.resumeLastLogKey = ''
      }

      const taskStatusCollision = namedToolConflictForSurface(
        surface,
        SLIM_AUTO_TASK_STATUS_TOOL_NAME,
        taskStatusTool,
        surface.taskStatusRegistered === true,
        classifyTaskStatusSurface(surface),
      ) || detected.includes(SLIM_AUTO_TASK_STATUS_TOOL_NAME)
      if (taskStatusCollision) {
        removeTaskStatusTool(surface)
        logTaskStatus(surface, 'conflict',
          'auto-slim: a foreign or unverified slim_auto_task_status definition occupies this root; the task status tool is not registered')
      } else if (!surface.taskStatusRegistered) {
        try {
          const tools = serviceOf(surface.agent?.ctx, 'tools')
          if (typeof tools?.register !== 'function') throw new Error('tools service is unavailable')
          const lift = tools.register(taskStatusTool)
          surface.taskStatusRegistered = true
          surface.taskStatusLift = typeof lift === 'function' ? lift : undefined
          surface.taskStatusLastLogKey = ''
        } catch (error) {
          surface.taskStatusRegistered = false
          surface.taskStatusLift = undefined
          logTaskStatus(surface, `register:${errorText(error)}`,
            `auto-slim: could not register the slim_auto_task_status tool (${errorText(error)})`)
        }
      } else {
        surface.taskStatusLastLogKey = ''
      }
    }

    if (!councilLive) {
      removeCouncilTool(surface)
      surface.councilNotice = ''
      surface.councilLastLogKey = ''
    } else if (!guardInstalled) {
      removeCouncilTool(surface)
      surface.councilNotice = councilNoticeFor(['the host tool guard is unavailable, so delegated-session permissions cannot be enforced'])
      logCouncil(surface, 'guard-unavailable', 'auto-slim: the host tool guard is unavailable; the slim_auto_council tool is not registered')
    } else if (councilConflicts.length > 0) {
      removeCouncilTool(surface)
      surface.councilNotice = councilNoticeFor(councilConflicts)
      logCouncil(surface, `conflict:${councilConflicts.join('|')}`, `auto-slim: council conflict(s) detected: ${councilConflicts.join('; ')}; the slim_auto_council tool is not registered`)
    } else if (!surface.councilRegistered) {
      try {
        const tools = serviceOf(surface.agent?.ctx, 'tools')
        if (typeof tools?.register !== 'function') throw new Error('tools service is unavailable')
        if (councilTool === undefined) throw new Error('council implementation is unavailable')
        const lift = tools.register(councilTool)
        surface.councilRegistered = true
        surface.councilLift = typeof lift === 'function' ? lift : undefined
        surface.councilNotice = ''
        surface.councilLastLogKey = ''
      } catch (error) {
        surface.councilNotice = councilNoticeFor(['the slim_auto_council tool could not be registered'])
        logCouncil(surface, `register:${errorText(error)}`, `auto-slim: could not register the slim_auto_council tool (${errorText(error)})`)
      }
    } else {
      surface.councilNotice = ''
      surface.councilLastLogKey = ''
    }
    syncSurfaceCommunication(surface)
  }

  function syncRoots(sessionId) {
    if (disposed) return
    if (roots.size === 0) return
    const conflictCache = new Map()
    const conflictsForNames = (names) => {
      const key = names.join('\u0000')
      if (!conflictCache.has(key)) conflictCache.set(key, conflictsFor(names))
      return conflictCache.get(key)
    }
    const targets = sessionId === undefined
      ? [...roots.values()]
      : [roots.get(sessionId)].filter(surface => surface !== undefined)
    for (const surface of targets) {
      if (surface.dead) {
        roots.delete(surface.key)
        continue
      }
      const { config, configError } = readEffectiveConfig(surface.key)
      syncSurface(surface, config, configError, conflictsForNames)
    }
  }

  function detachRoot(surface, fromScope) {
    if (surface.dead) return
    surface.dead = true
    feedbackReceipts.revoke(surface.agent)
    removeTool(surface)
    removeSlimDelegateTool(surface)
    removeWorkspaceStatusTool(surface)
    removeResumeTool(surface)
    removeTaskStatusTool(surface)
    removeCouncilTool(surface)
    setMask(surface, false)
    ensureCouncilSection(surface, false)
    disposeSurfaceCommunication(surface)
    disposeSurfaceFeedbackContext(surface)
    try {
      if (typeof surface.sectionLift === 'function') surface.sectionLift()
    } catch {
    }
    surface.sectionLift = undefined
    roots.delete(surface.key)
    if (!fromScope && typeof surface.scopeLift === 'function') {
      const lift = surface.scopeLift
      surface.scopeLift = undefined
      try {
        lift()
      } catch {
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
      slimDelegateRegistered: false,
      slimDelegateLift: undefined,
      workspaceStatusRegistered: false,
      workspaceStatusLift: undefined,
      workspaceStatusLastLogKey: '',
      resumeRegistered: false,
      resumeLift: undefined,
      resumeLastLogKey: '',
      taskStatusRegistered: false,
      taskStatusLift: undefined,
      taskStatusLastLogKey: '',
      maskOn: false,
      maskLift: undefined,
      maskWarned: false,
      councilRegistered: false,
      councilLift: undefined,
      councilNotice: '',
      councilLastLogKey: '',
      councilSectionRegistered: false,
      councilSectionLift: undefined,
      councilSectionWarned: false,
      sectionLift: undefined,
      scopeLift: undefined,
      notice: '',
      lastLogKey: '',
      communication: undefined,
      feedbackLift: undefined,
    }
    roots.set(key, surface)
    const systemPrompt = serviceOf(agent?.ctx, 'systemPrompt')
    if (typeof systemPrompt?.section === 'function') {
      let order = SECTION_ORDER_FALLBACK
      try {
        if (typeof systemPrompt.getSectionOrder === 'function') {
          const base = systemPrompt.getSectionOrder('TOOL_SUBAGENT')
          if (typeof base === 'number' && Number.isFinite(base)) order = base + 1
        }
      } catch {
      }
      try {
        const lift = systemPrompt.section({
          name: SECTION_NAME,
          order,
          interpolate: false,
          text: (assembly) => {
            try {
              if (surface.dead) return ''
              if (surface.notice !== '') return surface.notice
              const config = effectiveConfigFor(surface.key)
              const base = routingPrompt(config)
              if (typeof base !== 'string' || base === '') return config?.enabled === false ? '' : ROOT_CHECKLIST_GUIDANCE
              let toolStep
              try {
                toolStep = assembly?.toolStep
              } catch {
                toolStep = undefined
              }
              const evidence = toolStep !== undefined ? { toolStep } : undefined
              const proofs = classifyDelegationEntries(surface, evidence)
              if (evidence !== undefined) {
                for (const [entryName, proof] of Object.entries(proofs)) {
                  noteSurface(proof, undefined, surface, entryName)
                }
              }
              const statusGuidance = workspaceStatusGuidance(
                classifyWorkspaceStatusSurface(surface, evidence),
              )
              const narrowProofs = classifyNarrowTools(surface, evidence)
              const narrowGuidance = narrowToolsGuidance(narrowProofs)
              const routing = surfaceRoutingPrompt(config, proofs, narrowProofs)
              return `${routing}${narrowGuidance === '' ? '' : '\n\n' + narrowGuidance}${statusGuidance === '' ? '' : '\n\n' + statusGuidance}\n\n${ROOT_CHECKLIST_GUIDANCE}`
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
    if (typeof agent?.ctx?.effect === 'function') {
      try {
        surface.scopeLift = agent.ctx.effect(() => () => {
          detachRoot(surface, true)
        })
      } catch {
      }
    }
    syncRoots(key)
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
      return { kind: 'invalid' }
    }
    const actualParent = headerOf(agent)?.parentSession
    if (actualParent !== record.parentId) return { kind: 'mismatch', record }
    return { kind: 'child', record }
  }

  function fileConflictNoticeText(data, role, taskId) {
    const lines = [
      `File conflict: a delegated child's ${data.tool} was denied by the runtime file-conflict guard.`,
      '',
      `Child: ${clipConflictField(data.childId, 256)}`,
      `Role: ${clipConflictField(role, 128)}`,
      `Task: ${clipConflictField(taskId, 256)}`,
      `Tool: ${data.tool}`,
      `Path: ${JSON.stringify(clipConflictField(data.path))}`,
    ]
    if (nonEmptyString(data.ownerTaskId)) lines.push(`Owner task: ${clipConflictField(data.ownerTaskId, 256)}`)
    if (nonEmptyString(data.ownerChildId)) lines.push(`Owner child: ${clipConflictField(data.ownerChildId, 256)}`)
    lines.push(
      '',
      'The attempted edit/write did not run; the denial stands. This automatic notice is metadata-only (no tool arguments, diff, or file contents) and is not a completion result or proof that it was read.',
      '',
      'Coordination: use a single writer for this path or serialize writers. Wait for owner/parent coordination and reread the latest file state before any new explicit edit/write tool call. Other non-conflicting paths can continue. Do not auto-overwrite, revert, merge, or treat this notice as permission or wider scope. The runtime guard covers only exact `edit`/`write` denials; if actual writes already exist or indirect commands (such as Shell) were used, use `slim_auto_feedback` for coordination.',
    )
    return lines.join('\n')
  }

  function notifyFileConflict(exec, data) {
    if (disposed || conflictNoticeActive) return
    conflictNoticeActive = true
    try {
      if (!isPlainObject(data)) return
      if (!nonEmptyString(data.tool) || !FILE_CONFLICT_TOOL_SET.has(data.tool)) return
      if (exec?.name !== data.tool) return
      if (!nonEmptyString(data.childId) || !nonEmptyString(data.parentId) || !nonEmptyString(data.role)) return
      if (!nonEmptyString(data.path)) return
      const agent = exec?.agent
      if (agent === null || agent === undefined) return
      if (sessionIdOf(agent) !== data.childId) return
      const verdict = verifyChild(agent)
      if (verdict.kind !== 'child') return
      const record = verdict.record
      if (record.parentId !== data.parentId || record.role !== data.role) return

      let agents
      try {
        agents = serviceOf(ctx, 'agents')
      } catch {
        agents = undefined
      }
      if (agents === null || agents === undefined || typeof agents.get !== 'function') return
      let parent
      try {
        parent = agents.get(data.parentId)
      } catch {
        return
      }
      if (parent === null || (typeof parent !== 'object' && typeof parent !== 'function')) return
      if (sessionIdOf(parent) !== data.parentId) return
      if (!isParentless(parent)) return

      const taskId = nonEmptyString(data.taskId)
        ? data.taskId
        : (nonEmptyString(record.taskId) ? record.taskId : undefined)
      if (taskId === undefined) return
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: fileConflictNoticeText(data, record.role, taskId) }],
        source: {
          kind: 'agent-message',
          form: 'relay',
          senderSessionId: data.childId,
          senderRole: record.role,
          reportKind: FILE_CONFLICT_REPORT_KIND,
        },
      }
      for (const name of ['steer', 'followup']) {
        let fn
        try {
          fn = parent[name]
        } catch {
          fn = undefined
        }
        if (typeof fn !== 'function') continue
        try {
          const returned = fn.call(parent, message)
          if (returned !== null
            && (typeof returned === 'object' || typeof returned === 'function')
            && typeof returned.then === 'function') {
            void Promise.resolve(returned).catch(() => {})
          }
          return
        } catch {
        }
      }
    } catch {
    } finally {
      conflictNoticeActive = false
    }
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
    const surface = roots.get(parentId)
    const parent = surface?.agent
    if (!parent || surface.dead || !parentSession || parent.session !== parentSession || sessionIdOf(parent) !== parentId
      || !isParentless(parent) || registry.lookup(parentId) != null) return
    if (serviceOf(ctx, 'agents')?.get?.(parentId) === parent) return parent
  }

  async function feedbackTaskBinding(childId, parentId, role) {
    let taskId
    try {
      taskId = registry.identityOf?.(childId)?.taskId
      const ledger = getTaskLedger(ctx)
      if (nonEmptyString(taskId) && ledger?.mode === 'persistent') {
        const inspection = await inspectLogicalTask(taskId)
        const attemptId = inspection.task?.attempts.at(-1)?.attemptId
        if (isAttemptId(attemptId) && ledger.isRunningAttempt({ taskId, attemptId, childId, parentId, role })) {
          return { taskId, attemptId }
        }
      }
    } catch {
    }
    return { taskId }
  }

  function makeChildReportTool(agent, role, kind, record, verifiedReader) {
    const childId = sessionIdOf(agent)
    const childSession = agent.session
    const parentId = record.parentId
    const parent = roots.get(parentId)?.agent
    const parentSession = parent?.session
    const allowsAck = childCommunicationMode(kind) === 'ordinary'
    const kinds = allowsAck ? [...REPORT_TO_PARENT_KINDS, 'ack'] : [...REPORT_TO_PARENT_KINDS]
    const verifiedClaim = exec => {
      if (disposed || exec?.agent !== agent || exec.signal?.aborted || agent.session !== childSession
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
            if (!isRemoteToolExecution(exec) && dispatcher.acknowledgeSteer?.(agent, rawMessage) === true) {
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

        const bounded = boundReportText(rawMessage)
        const footer = quiet
          ? 'This is a quiet evidence report from a delegated child, queued without waking the parent; it is not a completion result.'
          : 'This is a mid-run report from a delegated child, not a completion result.'
        const text = [
          `Child report [${kind}] from ${role} (child ${childId}):`,
          '', bounded.text, '', `${footer} Verify its claims before acting.`,
        ].join('\n')
        const lease = feedbackReceipts.reserve({ parent, parentSession, parentId, child: agent, childSession, childId, claim, kind, ...taskBinding }, text)
        if (!lease) return failedResult('FEEDBACK_LIMIT_REACHED', 'The allowance for this report kind is temporarily full.', { nextAction: doNotResend })
        const receipt = lease.record
        const { messageId } = receipt
        if (lease.duplicate) {
          return { status: 'suppressed', code: 'FEEDBACK_DUPLICATE', kind, messageId, deliveryState: receipt.deliveryState, nextAction: doNotResend }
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

  function verifyChildVisibleSurface(agent, role, kind, allowOf, memberSelection) {
    if (memberSelection) return
    const tools = serviceOf(agent?.ctx, 'tools')
    const names = kind === 'write' ? writerToolNames(tools, agent) : listVisibleToolNames(tools, agent)
    if (names === null) {
      throw new Error(`auto-slim: refusing child role "${role}": the visible tool surface could not be read for verification`)
    }
    if (kind === 'write') {
      const blocked = [...new Set(names.filter(isChildDeniedToolName))]
      if (blocked.length > 0) {
        throw new Error(`auto-slim: refusing child role "${role}": denied tool(s) remain visible after masking: ${blocked.join(', ')}`)
      }
      return
    }
    const unexpected = [...new Set(names.filter(name => !allowOf(name)))]
    if (unexpected.length > 0) {
      throw new Error(`auto-slim: refusing child role "${role}": visible tool(s) outside the role policy after masking: ${unexpected.join(', ')}`)
    }
  }

  const childCommunications = new Set()
  const childReports = new Set()
  const writerMasks = new Map()
  const childPolicy = { current: parentId => effectiveConfigFor(parentId, true) }

  function childCommunicationMode(kind) {
    if (kind === 'council' || kind === 'councillor') return 'council'
    if (kind !== 'unknown') return 'ordinary'
    return undefined
  }

  function holdChildCommunication(agent, mode, handle) {
    const state = { agent, mode, disposed: false, handle, cleanup: undefined }
    state.cleanup = () => {
      if (state.disposed) return
      state.disposed = true
      childCommunications.delete(state)
      const held = state.handle
      state.handle = undefined
      if (held !== undefined) {
        try {
          if (typeof held.dispose === 'function') held.dispose()
        } catch {
        }
      }
    }
    childCommunications.add(state)
    try {
      if (typeof agent?.ctx?.effect === 'function') {
        agent.ctx.effect(() => () => state.cleanup())
      }
    } catch {
    }
  }

  function registerChildCommunication(agent, role, kind, record, loggerOwner) {
    try {
      const mode = childCommunicationMode(kind)
      if (mode === undefined || disposed) return
      let first
      try {
        first = registerCommunicationContext(agent, { mode })
      } catch {
        first = Object.freeze({ mounted: false, reason: 'registration-failed', dispose() {} })
      }
      if (first?.mounted === true) {
        holdChildCommunication(agent, mode, first)
        return
      }
      const subagents = serviceOf(agent?.ctx, 'subagents')
      const childId = sessionIdOf(agent)
      if (first?.reason !== 'identity-unavailable'
        || subagents === null || subagents === undefined
        || typeof subagents.namesOf !== 'function'
        || childId === undefined || disposed) return
      const state = {
        agent, mode, role, kind, disposed: false, handle: undefined,
        offStart: undefined, cleanup: undefined,
      }
      const cleanup = () => {
        if (state.disposed) return
        state.disposed = true
        childCommunications.delete(state)
        const off = state.offStart
        state.offStart = undefined
        if (typeof off === 'function') {
          try {
            off()
          } catch {
          }
        }
        const held = state.handle
        state.handle = undefined
        if (held !== undefined) {
          try {
            if (typeof held.dispose === 'function') held.dispose()
          } catch {
          }
        }
      }
      state.cleanup = cleanup
      childCommunications.add(state)
      try {
        if (typeof agent?.ctx?.effect === 'function') {
          agent.ctx.effect(() => () => cleanup())
        }
      } catch {
      }
      const onStart = (info) => {
        if (state.disposed || disposed) return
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
          cleanup()
          return
        }
        let mounted
        try {
          mounted = registerCommunicationContext(agent, { mode })
        } catch {
          mounted = Object.freeze({ mounted: false, reason: 'registration-failed', dispose() {} })
        }
        if (mounted?.mounted === true) {
          state.handle = mounted
          const off = state.offStart
          state.offStart = undefined
          if (typeof off === 'function') {
            try {
              off()
            } catch {
            }
          }
          return
        }
        const reason = typeof mounted?.reason === 'string' ? mounted.reason : 'unknown'
        cleanup()
        warn(
          loggerOwner ?? agent?.ctx ?? ctx,
          `auto-slim: verified ${mode} child role "${role}" communication guidance was not mounted after subagent/start (${reason}); existing policy continues`,
        )
      }
      let off
      try {
        off = ctx.on('subagent/start', onStart)
      } catch (error) {
        cleanup()
        warn(
          loggerOwner ?? agent?.ctx ?? ctx,
          `auto-slim: could not wait for verified child communication guidance (${errorText(error)}); existing policy continues`,
        )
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
        cleanup()
        return
      }
      state.offStart = off
    } catch {
    }
  }

  function attachChild(agent, record) {
    const role = Object.hasOwn(record, 'role') && typeof record.role === 'string' ? record.role : ''
    const { kind, readTools } = roleToolPolicy(role)
    const config = record.permissionConfig ?? childPolicy.current(record.parentId)
    const scheme = activeSchemeOf(config)
    const legacyCouncil = (kind === 'council' || kind === 'councillor') && isCouncilConfigured(config)
      && !('schemes' in config) && !('activeScheme' in config)
    if ((!scheme?.id && !legacyCouncil) || (Object.hasOwn(record, 'permissionKey') && record.permissionKey !== memberPermissionKey(config, role))) {
      throw new Error(`auto-slim: refusing child role "${role}": member permissions changed or could not be verified`)
    }
    const externalTools = externalToolsOf(role, scheme, config?.council)
    const selection = kind === 'unknown' ? undefined : memberToolSelection(role, scheme, externalTools)
    const group = kind === 'write' || kind === 'librarian' ? role : 'readOnly'
    const permissions = scheme?.memberPermissions?.[group]
    const denied = new Set(memberPermissionDenyList(permissions))
    const specific = new Set()
    const implicit = new Set()
    const loaders = new Set()
    for (const name of memberPermissionAllowList(permissions)) {
      const loader = mcpLoaderFor(name)
      if (!loader || name === loader) continue
      // Denying the last selected tool must not turn a narrow list into a service-wide grant.
      specific.add(loader)
      if (selection?.has(name) && !denied.has(loader)) implicit.add(loader)
    }
    const loggerOwner = agent?.ctx ?? ctx
    const tools = serviceOf(agent?.ctx, 'tools')
    const pins = new Map()
    const userTrusted = name => kind !== 'write' && selection?.has(userTrustedReadId(name))
    const memberAllows = selection && (name => {
      if (isChildDeniedToolName(name)) return false
      const loader = mcpLoaderFor(name)
      if (loader && loader !== name && loaders.has(loader)) return pins.get(name)?.loader === loader
      return selection.has(name) || userTrusted(name)
    })
    const getOwnedSlimAutoReadTool = () => getSlimAutoReadToolDependency?.(agent)
    const verifiedReader = (name, definition) => {
      const anchor = pins.get(name)
      if (!matchesCouncilAnchor(definition, name, anchor)) return false
      if (anchor.loader && anchor.loader !== name) {
        return tools.registrations.get(name, agent) === anchor.definition
          && verifiedReader(anchor.loader, pins.get(anchor.loader)?.definition)
      }
      if (mcpServiceOf(name)) {
        const current = childPolicy.current(record.parentId)
        const scope = record.permissionConfig ? externalTools : externalToolsOf(role, activeSchemeOf(current), current?.council)
        if (!selection && !isStrictReadOnlyMcp(name, scope, policiesOf(current))) return false
        if (loaders.has(name) && (tools.registrations.get(name, agent) !== anchor.definition
          || !isDeepStrictEqual(permissions, activeSchemeOf(current)?.memberPermissions?.[group]))) return false
      }
      return liveCouncilAnchorStatus(tools, agent, name, anchor, getOwnedSlimAutoReadTool) === 'verified'
    }
    const childGuard = createChildGuard({
      agent, role, kind, readTools, pins, verifiedReader, getOwnedSlimAutoReadTool, memberAllows,
    })
    if (typeof tools?.guard !== 'function') {
      throw new Error(`auto-slim: refusing child role "${role}": the child scope cannot install a ToolGuard, so its permissions cannot be enforced`)
    }
    try {
      tools.guard(childGuard)
    } catch (error) {
      throw new Error(`auto-slim: refusing child role "${role}": the scoped ToolGuard could not be installed (${errorText(error)})`)
    }
    const allowOf = name => name === REPORT_TO_PARENT_TOOL_NAME ? pins.has(name)
      : memberAllows ? memberAllows(name) : readTools !== undefined && (readTools.includes(name) || pins.has(name))
    let ptcRoot
    let ptcNames
    if ((kind !== 'write' || selection) && typeof tools?.setRoot === 'function') {
      const visible = listVisibleToolNames(tools, agent)
      if (visible !== null && visible.length === 1 && visible[0] === PTC_ENTRY_NAME) {
        ptcRoot = readPtcBindingRoot(tools, agent)
        if (ptcRoot !== undefined) {
          ptcNames = readPtcBindingNames(ptcRoot, agent, tools)
          if (ptcNames === null && !selection) {
            throw new Error(`auto-slim: refusing child role "${role}": the PTC root exposes run_code but its bindings could not be read`)
          }
        }
      }
    }
    let councilSurface
    let childNames
    if (readTools || selection) {
      childNames = kind === 'write' ? writerToolNames(tools, agent) : ptcNames ?? enumerateInheritedNames(agent)
      const policies = policiesOf(config)
      const readers = (childNames ?? []).filter(name => {
        if (userTrusted(name)) return true
        if (selection && name === mcpLoaderFor(name)) return selection.has(name) || implicit.has(name)
        if (selection && !selection.has(name)) return false
        if (isStrictReadOnlyMcp(name, externalTools, policies)) return true
        if (!selection) return isMediaReadToolName(name)
        return (kind === 'write' || kind === 'librarian') && LIBRARIAN_READ_TOOLS.includes(name) && !READ_TOOLS.includes(name)
      })
      for (const name of new Set([...MEDIA_READ_TOOLS, ...readers])) {
        const anchor = mediaAnchor(tools, agent, name, councilScopeParentOf)
        if (!anchor) continue
        // Eager servers may offer an ordinary tool named load_tools without DSH's catalog guidance.
        if (name === mcpLoaderFor(name) && anchor.definition.guidance?.section === `mcp:${mcpServiceOf(name)}:tools`
          && typeof anchor.definition.execute === 'function' && tools.registrations.get(name, agent) === anchor.definition) {
          loaders.add(name)
          anchor.loader = name
          selection?.add(name)
        }
        pins.set(name, anchor)
      }
    }
    if (kind === 'council') {
      const probe = probeCouncilOwnTools(tools, agent, ptcRoot, selection ? [...readTools, ...pins.keys()] : readTools)
      if (probe.status === 'collision' && !selection) {
        const anchorKind = probe.name === SLIM_AUTO_READ_TOOL_NAME ? 'plugin-anchored' : 'host-provided'
        throw new Error(`auto-slim: refusing child role "${role}": the child scope's own "${probe.name}" tool collides with the ${anchorKind} ${probe.name} tool`)
      }
      const names = childNames
      const verified = probe.status === 'none'
      if (!verified || !Array.isArray(names)) pins.clear()
      const anchors = new Map()
      if (verified && Array.isArray(names)) {
        const registrations = councilRegistrationsOf(tools)
        for (const name of new Set([...readTools, ...pins.keys()])) {
          if (!names.includes(name)) continue
          let anchor
          if (name === SLIM_AUTO_READ_TOOL_NAME) {
            const owned = readOwnedSlimAutoReadTool(getOwnedSlimAutoReadTool)
            if (owned !== undefined) anchor = councilAnchorOf(owned, name, 'owned')
          } else if (pins.has(name) || isMediaReadToolName(name)) {
            anchor = pins.get(name)
          } else if (registrations !== null) {
            anchor = readCouncilAnchor(registrations, name, agent, councilScopeParentOf)
          }
          if (anchor !== undefined) anchors.set(name, anchor)
        }
      }
      councilSurface = {
        verified,
        anchors,
        availableNames: [...anchors.keys()],
      }
    }
    const refreshMask = applyChildRestriction(
      agent, role, { kind, readTools, selection, externalTools }, loggerOwner,
      kind === 'council' ? councilSurface.availableNames : childNames, allowOf, pins,
    )
    let reportTool
    let permissionCheck
    const availableEntry = (name, entry) => {
      if (name === REPORT_TO_PARENT_TOOL_NAME) return verifiedReader(name, entry)
      if (name === SLIM_AUTO_READ_TOOL_NAME) {
        return isOwnedSlimAutoReadDefinition(entry, getOwnedSlimAutoReadTool)
      }
      if (selection && !pins.get(name)?.loader) return true
      return !(isMediaReadToolName(name) || mcpServiceOf(name)) || verifiedReader(name, entry)
    }
    const verifySurface = () => verifyChildVisibleSurface(agent, role, kind, allowOf, Boolean(selection))
    if (kind !== 'unknown') {
      if (tools.registrations?.get(REPORT_TO_PARENT_TOOL_NAME, agent) != null) {
        throw new Error(`auto-slim: refusing child role "${role}": slim_auto_feedback collides with another registered tool`)
      }
      reportTool = makeChildReportTool(agent, role, kind, record, verifiedReader)
      try {
        const unregister = tools.register(reportTool)
        pins.set(REPORT_TO_PARENT_TOOL_NAME, councilAnchorOf(reportTool, REPORT_TO_PARENT_TOOL_NAME, 'scoped'))
        let offLoads
        if (loaders.size) {
          const loaded = new Map()
          const pending = new WeakMap()
          const allows = (loader, name) => !denied.has(name) && (!specific.has(loader) || selection.has(name))
          childMcpLoads.set(agent, { loaded, pending, loaders, allows })
          offLoads = agent.ctx.on?.('tools/result', (exec, result) => {
            const load = pending.get(exec)
            if (!load) return
            pending.delete(exec)
            if (exec.agent !== agent || exec.name !== load.loader.name || !derivesFromOwnedDefinition(exec.definition, load.loader)
              || result?.isError !== false || exec.signal?.aborted || result.value !== load.value || !verifiedReader(exec.name, exec.definition)) return
            for (const [name, definition] of load.additions) {
              if (pins.has(name) || definition?.name !== name || tools.registrations.get(name, agent) !== definition) continue
              pins.set(name, { loader: exec.name, definition })
              loaded.set(name, definition)
            }
          })
        }
        // Own-layer tools bypass restrict(); never send a step that still exposes one outside policy.
        const offCheck = agent.ctx.on?.('agent/pre-step', async ({ agent: caller }, next) => {
          if (caller === agent) {
            try {
              verifySurface()
            } catch (error) {
              warn(loggerOwner, errorText(error))
              return { kind: 'reject' }
            }
          }
          return next()
        })
        const detach = () => {
          if (!pins.delete(REPORT_TO_PARENT_TOOL_NAME)) return
          permissionCheck?.detach?.(agent)
          feedbackReceipts.revoke(agent)
          childReports.delete(detach)
          writerMasks.delete(agent.session)
          childMcpLoads.get(agent)?.loaded.clear()
          childMcpLoads.delete(agent)
          try { offLoads?.() } catch { }
          try { offCheck?.() } catch { }
          try {
            void Promise.resolve(unregister?.()).catch(() => {})
          } catch {  }
        }
        childReports.add(detach)
        try { agent?.ctx?.effect?.(() => detach) } catch {  }
      } catch (error) {
        throw new Error(`auto-slim: refusing child role "${role}": the slim_auto_feedback tool could not be registered (${errorText(error)})`)
      }
    }
    if (kind === 'council') {
      if (selection) {
        const entries = ptcRoot !== undefined
          ? readPtcBindings(ptcRoot, agent, tools)
          : readCouncilSurfaceEntries(tools, agent)
        if (Array.isArray(entries)) {
          const exposedEntries = []
          const seen = new Set([REPORT_TO_PARENT_TOOL_NAME])
          for (const entry of entries) {
            if (seen.has(entry.name) || !allowOf(entry.name) || !availableEntry(entry.name, entry)) continue
            seen.add(entry.name)
            exposedEntries.push(entry)
          }
          exposedEntries.push(reportTool)
          if (typeof tools?.setRoot === 'function') {
            try {
              installChildNativeRoot(agent, role, tools, exposedEntries, availableEntry)
            } catch (error) {
              warn(loggerOwner, `auto-slim: could not isolate the tool surface for role "${role}"; the scoped guard still enforces member permissions (${errorText(error)})`)
            }
          }
        } else {
          warn(loggerOwner, `auto-slim: could not read the tool surface for role "${role}"; the scoped guard still enforces member permissions`)
        }
      } else {
        const expected = councilSurface.availableNames
        let entries
        if (ptcRoot !== undefined) {
          entries = readPtcBindings(ptcRoot, agent, tools)
          if (entries === null) {
            throw new Error(`auto-slim: refusing child role "${role}": PTC bindings could not be read after masking`)
          }
        } else if (councilSurface.verified && expected.length > 0) {
          entries = readCouncilSurfaceEntries(tools, agent, undefined)
          if (entries === null) {
            throw new Error(`auto-slim: refusing child role "${role}": the anchored council tools (${expected.join(', ')}) could not be resolved after masking`)
          }
        }
        const exposedEntries = []
        if (councilSurface.verified && Array.isArray(entries)) {
          for (const name of expected) {
            const matches = entries.filter(entry => entry.name === name)
            if (matches.length > 1) {
              throw new Error(`auto-slim: refusing child role "${role}": the anchored "${name}" tool is ambiguous on the visible surface`)
            }
            if (matches.length !== 1) continue
            const entry = matches[0]
            const anchor = councilSurface.anchors.get(name)
            if (anchor === undefined) continue
            if (!matchesCouncilAnchor(entry, name, anchor)) {
              const anchoredKind = anchor.mode === 'owned' ? 'plugin-owned slim_auto_read' : 'host-provided'
              throw new Error(`auto-slim: refusing child role "${role}": the effective "${name}" tool is a foreign same-name shadow or collision, not the anchored ${anchoredKind} registration`)
            }
            const status = liveCouncilAnchorStatus(tools, agent, name, anchor, getOwnedSlimAutoReadTool)
            if (status === 'collision') {
              throw new Error(`auto-slim: refusing child role "${role}": the child-scope registration for "${name}" is a foreign same-name shadow or collision`)
            }
            if (status !== 'verified') continue
            exposedEntries.push(entry)
            pins.set(name, anchor)
          }
        }
        exposedEntries.push(reportTool)
        if (typeof tools?.setRoot === 'function') {
          installChildNativeRoot(agent, role, tools, exposedEntries, verifiedReader)
        } else {
          const unresolved = expected.filter(name => !pins.has(name))
          if (councilSurface.verified && unresolved.length > 0) {
            throw new Error(`auto-slim: refusing child role "${role}": the anchored ${unresolved.map(name => `"${name}"`).join(', ')} tool(s) could not be isolated without a per-child native root`)
          }
        }
      }
    } else if (ptcRoot !== undefined) {
      if (selection) {
        try {
          if (!installPtcChildNativeRoot(
            agent, role, tools, ptcRoot, reportTool === undefined ? [] : [reportTool], availableEntry, allowOf, selection,
          )) {
            warn(loggerOwner, `auto-slim: could not read PTC bindings for role "${role}"; the scoped guard still enforces member permissions`)
          }
        } catch (error) {
          warn(loggerOwner, `auto-slim: could not isolate the PTC surface for role "${role}"; the scoped guard still enforces member permissions (${errorText(error)})`)
        }
      } else {
        installPtcChildNativeRoot(
          agent, role, tools, ptcRoot, reportTool === undefined ? [] : [reportTool], availableEntry, allowOf,
        )
      }
    } else if ((kind !== 'write' || selection) && typeof tools?.setRoot === 'function') {
      if (selection) {
        try {
          installFilteredNativeChildRoot(agent, role, tools, availableEntry, allowOf)
        } catch (error) {
          warn(loggerOwner, `auto-slim: could not isolate the tool surface for role "${role}"; the scoped guard still enforces member permissions (${errorText(error)})`)
        }
      } else {
        const visible = readCouncilSurfaceEntries(tools, agent)
        if (visible !== null && visible.some(entry => !allowOf(entry.name) || mcpServiceOf(entry.name)
          || (isMediaReadToolName(entry.name) && !availableEntry(entry.name, entry)))) {
          installFilteredNativeChildRoot(agent, role, tools, availableEntry, allowOf)
        }
      }
    }
    verifySurface()
    if (ROLE_IDS.includes(role) && registry.bindPermissionCheck && !selection) {
      permissionCheck = registry.bindPermissionCheck(
        sessionIdOf(agent), childPermissionCheck(new WeakRef(agent), kind), agent,
      )
      if (permissionCheck === false) throw new Error(`auto-slim: child tools changed; dispatch a new task instead`)
    }
    if (refreshMask) writerMasks.set(agent.session, refreshMask)
    registerChildCommunication(agent, role, kind, record, loggerOwner)
  }

  const onCreated = (payload) => {
    if (disposed) return
    const agent = payload?.agent
    if (agent === undefined || agent === null) return
    const verdict = verifyChild(agent)
    if (verdict.kind === 'child') {
      try {
        attachChild(agent, verdict.record)
      } catch (error) {
        throw markChildAttachFailure(error, sessionIdOf(agent))
      }
      return
    }
    if (verdict.kind === 'mismatch') {
      throw new Error(
        `auto-slim: refusing session "${sessionIdOf(agent) ?? '(unknown)'}": its session parentSession does not match `
        + `the registered parent "${verdict.record?.parentId ?? '?'}" for this claimed child `
        + `(role "${verdict.record?.role ?? '?'}"); identity claim is inconsistent (fail closed).`,
      )
    }
    if (verdict.kind === 'invalid') {
      throw new Error(
        `auto-slim: refusing session "${sessionIdOf(agent) ?? '(unknown)'}": the registry returned an invalid child claim; `
        + 'identity claim is inconsistent (fail closed).',
      )
    }
    if (verdict.kind === 'error') {
      warn(ctx, `auto-slim: could not verify child registration (${errorText(verdict.error)}); leaving the session untouched`)
      return
    }
    if (!isParentless(agent)) return
    try {
      attachRoot(agent)
    } catch (error) {
      warn(ctx, `auto-slim: could not attach the orchestrator surface (${errorText(error)})`)
    }
  }

  const offCreated = ctx.on('agent/created', onCreated)
  try {
    const agents = serviceOf(ctx, 'agents')
    if (typeof agents?.list === 'function') {
      for (const agent of agents.list()) {
        if (disposed) break
        if (agent === null || typeof agent !== 'object' || !isParentless(agent)) continue
        try {
          attachRoot(agent)
        } catch (error) {
          warn(ctx, `auto-slim: could not reattach the orchestrator surface to a live session (${errorText(error)})`)
        }
      }
    }
  } catch (error) {
    warn(ctx, `auto-slim: could not inspect live sessions while mounting (${errorText(error)})`)
  }
  function refreshWriterMask(refresh) {
    try {
      refresh()
    } catch (error) {
      warn(ctx, `auto-slim: writer tool mask refresh failed; the scoped guard still denies calls (${errorText(error)})`)
    }
  }
  const offUpdate = ctx.on('loader/volatile-update', () => {
    for (const refresh of writerMasks.values()) refreshWriterMask(refresh)
    syncRoots()
  })
  let surfaceReviewQueued = false
  function scheduleSurfaceReview() {
    if (disposed || surfaceReviewQueued) return
    surfaceReviewQueued = true
    queueMicrotask(() => {
      surfaceReviewQueued = false
      if (disposed) return
      try {
        for (const refresh of writerMasks.values()) refreshWriterMask(refresh)
        syncRoots()
      } catch (error) {
        warn(ctx, `auto-slim: tool-surface review failed (${errorText(error)})`)
      }
    })
  }
  const offToolsChange = ctx.on('tools/change', () => {
    scheduleSurfaceReview()
  })
  const offSessionEvent = ctx.on('session/event', (session, event) => {
    if (disposed) return
    try {
      // Included registries can change on skill activation without emitting tools/change.
      if (event?.type === 'step/end' || event?.type === 'turn/start') {
        const refresh = writerMasks.get(session)
        if (refresh) refreshWriterMask(refresh)
        return
      }
      if (event === null || typeof event !== 'object') return
      if (event.type === 'user/message' || event.type === 'turn/end') feedbackReceipts.observe(session, event)
      if (event.type !== 'user/message') return
      const text = userTurnTextOf(event.data)
      if (text === undefined) return
      delegationGate.observeUserMessage(session, text)
    } catch {
    }
  })
  let offInboxDiscarded
  try {
    offInboxDiscarded = ctx.on('agent/inbox/discarded', payload => {
      if (disposed) return
      try {
        feedbackReceipts.discard?.(payload?.agent, payload?.message)
      } catch {
      }
    })
  } catch {
  }
  let offInboxClaimed
  try {
    offInboxClaimed = ctx.on('agent/inbox/claimed', payload => {
      if (disposed) return
      try {
        feedbackReceipts.claim?.(payload?.agent, payload?.message, payload?.turn)
      } catch {
      }
    })
  } catch {
  }
  let offSession
  if (typeof store.subscribeSession === 'function') {
    try {
      const off = store.subscribeSession((sessionId) => {
        if (disposed) return
        const target = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
        try {
          syncRoots(target)
        } catch (error) {
          warn(ctx, `auto-slim: session configuration sync failed (${errorText(error)})`)
        }
      })
      if (typeof off === 'function') offSession = off
    } catch (error) {
      warn(ctx, `auto-slim: could not subscribe to session configuration changes (${errorText(error)}); session-scoped switches are unavailable`)
    }
  }

  return function dispose() {
    if (disposed) return
    disposed = true
    try {
      if (typeof offCreated === 'function') offCreated()
    } catch {
    }
    try {
      if (typeof offUpdate === 'function') offUpdate()
    } catch {
    }
    try {
      if (typeof offToolsChange === 'function') offToolsChange()
    } catch {
    }
    try {
      if (typeof offSessionEvent === 'function') offSessionEvent()
    } catch {
    }
    try {
      if (typeof offInboxDiscarded === 'function') offInboxDiscarded()
    } catch {
    }
    try {
      if (typeof offInboxClaimed === 'function') offInboxClaimed()
    } catch {
    }
    if (typeof offSession === 'function') {
      try {
        offSession()
      } catch {
      }
    }
    offSession = undefined
    for (const state of [...childCommunications]) {
      if (typeof state.cleanup === 'function') state.cleanup()
    }
    childCommunications.clear()
    childPolicy.current = () => undefined
    for (const detach of [...childReports]) detach()
    for (const surface of [...roots.values()]) detachRoot(surface, false)
    roots.clear()
    if (feedback !== undefined) {
      try {
        feedback.dispose()
      } catch {
      }
    }
    if (typeof globalGuardLift === 'function') {
      try {
        globalGuardLift()
      } catch {
      }
    }
    globalGuardLift = undefined
  }
}
