import {
  validateMemberPermissions, isForcedDeniedMemberTool,
  memberPermissionAllowList, memberPermissionDenyList,
} from './member-permissions.js'
import { activeSchemeOf, normalizeExternalTools } from './normalize-config.js'
import { isNonArrayObject } from './runtime-contract.js'
import {
  MEMBER_SHELL_TOOL_NAMES,
  NATIVE_DELEGATION_TOOL_NAMES,
  isMainSelfWorkToolName,
  SLIM_AUTO_COUNCIL_TOOL_NAME,
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_FEEDBACK_TOOL_NAME,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
  SLIM_AUTO_READ_TOOL_NAME,
  SLIM_AUTO_RESUME_TOOL_NAME,
  SLIM_AUTO_TASK_STATUS_TOOL_NAME,
  SLIM_AUTO_WORKSPACE_STATUS_TOOL_NAME,
} from './tool-names.js'

export const DOCUMENT_TOOLS = Object.freeze(['document_render', 'document_convert', 'document_recalculate'])
export const MEDIA_READ_TOOLS = Object.freeze(['read_image', 'read_audio', 'read_video', 'skill', ...DOCUMENT_TOOLS])

export const READ_TOOLS = Object.freeze(['read', 'glob', 'grep', SLIM_AUTO_READ_TOOL_NAME, ...MEDIA_READ_TOOLS, ...MEMBER_SHELL_TOOL_NAMES])
export const TRUSTED_READ_TOOLS = READ_TOOLS
export const EXPLORER_READ_TOOLS = READ_TOOLS
export const ORACLE_READ_TOOLS = READ_TOOLS
export const OBSERVER_READ_TOOLS = READ_TOOLS
export const COUNCILLOR_READ_TOOLS = READ_TOOLS
export const COUNCIL_READ_TOOLS = READ_TOOLS
const LIBRARIAN_MINIMUM = Object.freeze([
  ...READ_TOOLS,
  'web_search',
  'web_fetch',
  'exa_search',
  'exa_fetch',
])
export const LIBRARIAN_READ_TOOLS = Object.freeze([...LIBRARIAN_MINIMUM, 'platform_search'])
const WRITE_MINIMUM = Object.freeze([...READ_TOOLS, 'write', 'edit', 'apply_patch'])

export const COUNCIL_SEAT_IDS = Object.freeze(['alpha', 'beta', 'gamma', 'delta', 'epsilon'])
export const COUNCILLOR_PREFIX = 'councillor-'
export const COUNCIL_ROLE = 'council'
const COUNCILLOR_ROLES = new Set(COUNCIL_SEAT_IDS.map(id => `${COUNCILLOR_PREFIX}${id}`))

export function roleToolPolicy(role) {
  switch (role) {
    case 'explorer': return { kind: 'read-only', readTools: EXPLORER_READ_TOOLS }
    case 'oracle': return { kind: 'read-only', readTools: ORACLE_READ_TOOLS }
    case 'observer': return { kind: 'read-only', readTools: OBSERVER_READ_TOOLS }
    case 'librarian': return { kind: 'librarian', readTools: LIBRARIAN_READ_TOOLS }
    case COUNCIL_ROLE: return { kind: 'council', readTools: COUNCIL_READ_TOOLS }
    case 'designer':
    case 'fixer': return { kind: 'write', readTools: undefined }
  }
  if (COUNCILLOR_ROLES.has(role)) return { kind: 'councillor', readTools: COUNCILLOR_READ_TOOLS }
  return { kind: 'unknown', readTools: undefined }
}

export function externalToolsOf(role, scheme, legacyCouncil) {
  const council = scheme?.council ?? legacyCouncil
  const member = role === COUNCIL_ROLE ? council?.synthesizer
    : COUNCILLOR_ROLES.has(role) ? council?.seats?.[role.slice(COUNCILLOR_PREFIX.length)]
    : scheme?.specialists?.[role]
  return normalizeExternalTools(member?.externalTools)
}

// A selection is a ceiling; child guards still enforce trust, scope and hard denials.
export function memberToolSelection(role, scheme, externalTools = externalToolsOf(role, scheme)) {
  const { kind } = roleToolPolicy(role)
  if (kind === 'unknown') return new Set()
  if (scheme == null || scheme.memberPermissions === undefined) return undefined
  const permissions = validateMemberPermissions(scheme.memberPermissions)
  const group = kind === 'write' || kind === 'librarian' ? role : 'readOnly'
  if (permissions[group] === undefined) return undefined
  const minimum = kind === 'write' ? WRITE_MINIMUM : kind === 'librarian' ? LIBRARIAN_MINIMUM : READ_TOOLS
  const selection = permissions[group]
  const denied = new Set(memberPermissionDenyList(selection))
  const required = new Set([...minimum, SLIM_AUTO_READ_TOOL_NAME, SLIM_AUTO_FEEDBACK_TOOL_NAME])
  return new Set([...minimum, ...memberPermissionAllowList(selection), SLIM_AUTO_FEEDBACK_TOOL_NAME]
    .filter(id => !isForcedDeniedMemberTool(id) && (!denied.has(id) || required.has(id)) && inExternalScope(id, externalTools)))
}

export const MCP_TOOL_PREFIX = 'mcp__'

export function mcpServiceOf(name) {
  if (typeof name !== 'string' || !name.toLowerCase().startsWith(MCP_TOOL_PREFIX)) return undefined
  const bare = name.slice(MCP_TOOL_PREFIX.length)
  const separator = bare.indexOf('__')
  if (separator < 1 || separator + 2 >= bare.length) return undefined
  // Search from the second underscore so overlapping delimiters (e.g. "___") are also ambiguous.
  if (bare.indexOf('__', separator + 1) !== -1) return undefined
  return bare.slice(0, separator)
}

export function inExternalScope(name, externalTools) {
  return externalTools === 'all' || !name.toLowerCase().startsWith(MCP_TOOL_PREFIX) || externalTools.includes(mcpServiceOf(name))
}

// User consent is by name, not a claim about plugin identity or read-only behavior.
export function userTrustedReadId(name) {
  if (typeof name !== 'string' || !name || /[\s:#\x00-\x1f\x7f]/.test(name)) return
  const id = name.toLowerCase()
  if (id === 'prototype' || Object.hasOwn(Object.prototype, name)
    || isChildDeniedToolName(id) || isMainSelfWorkToolName(id) || LIBRARIAN_READ_TOOLS.includes(id)
    || /^(slim_auto|mcp__|session_|user_terminal_|job_|archive_|team_task_|stagehand_|im_)/.test(id)
    || ['git', 'lsp', 'cua', 'str_replace_editor', 'plugin_manager', 'plugin_market', 'send_agent_message',
      'read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates', 'change_host',
      'enter_worktree', 'exit_worktree', 'load_workspace_dependencies', 'exit_plan_mode'].includes(id)) return
  return `plugin:user-trusted#${name}`
}

function readOnlyServices(kind, allowed, policies, tools) {
  if (kind === 'write' || !isNonArrayObject(policies)) return []
  const selected = tools && new Set(tools.map(mcpServiceOf))
  return Object.keys(policies).filter(id => policies[id] === 'read-only'
    && (allowed === 'all' || allowed.includes(id)) && (!selected || selected.has(id))).sort()
}

export function memberPermissionKey(config, role) {
  const scheme = activeSchemeOf(config)
  const { kind } = roleToolPolicy(role)
  if (!scheme?.id || kind === 'unknown') throw new TypeError('Cannot resolve member permissions')
  const externalTools = externalToolsOf(role, scheme, config.council)
  const selection = memberToolSelection(role, scheme, externalTools)
  const tools = selection ? [...selection].sort() : null
  const services = readOnlyServices(kind, externalTools, config.externalToolPolicies, tools)
  const key = [role, tools, services, config.slimAutoRead !== false]
  if (kind === 'write' && !selection && externalTools !== 'all') key.push([...new Set(externalTools)].sort())
  const group = kind === 'write' || kind === 'librarian' ? role : 'readOnly'
  const permissions = scheme.memberPermissions?.[group]
  const deny = memberPermissionDenyList(permissions)
  // A denied loader or on-demand target may never appear in the explicit selection.
  if (tools && deny.length) {
    const selected = new Set(tools.map(mcpServiceOf).filter(Boolean))
    const denied = new Set(deny.filter(name => selected.has(mcpServiceOf(name))))
    if (denied.size) {
      // A loader stays restricted even when every specifically selected target was denied.
      const specific = new Set()
      for (const name of memberPermissionAllowList(permissions)) {
        const service = mcpServiceOf(name)
        if (selected.has(service) && name !== `${MCP_TOOL_PREFIX}${service}__load_tools`) specific.add(service)
      }
      key.push([...denied].sort(), [...specific].sort())
    }
  }
  return JSON.stringify(key)
}

export function isMediaReadToolName(name) {
  if (typeof name !== 'string') return false
  if (name === SLIM_AUTO_READ_TOOL_NAME || name.toLowerCase().startsWith(MCP_TOOL_PREFIX)) return false
  if (isChildDeniedToolName(name) || isMainSelfWorkToolName(name)) return false
  return MEDIA_READ_TOOLS.includes(name) || name.includes('read_') || name.includes('_read')
}

export const CHILD_DENY_TOOLS = Object.freeze([
  ...NATIVE_DELEGATION_TOOL_NAMES,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME, 'orchestrator',
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_RESUME_TOOL_NAME,
  SLIM_AUTO_TASK_STATUS_TOOL_NAME,
  SLIM_AUTO_WORKSPACE_STATUS_TOOL_NAME,
  SLIM_AUTO_COUNCIL_TOOL_NAME, 'slim_council',
  'subagent_oar', 'list_subagent_models', 'list_agents', 'wait_agent', 'interrupt_agent',
  'send_message', 'session_send_message',
  'ask_user_question', 'present', 'todo_write',
  'create_goal', 'get_goal', 'update_goal',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
])

export function isChildDeniedToolName(name) {
  return typeof name === 'string' && (name.startsWith('schedule_') || CHILD_DENY_TOOLS.includes(name))
}
