import {
  NATIVE_DELEGATION_TOOL_NAMES,
  isMainSelfWorkToolName,
  SLIM_AUTO_COUNCIL_TOOL_NAME,
  SLIM_AUTO_FEEDBACK_TOOL_NAME,
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
  SLIM_AUTO_READ_TOOL_NAME,
  SLIM_AUTO_RESUME_TOOL_NAME,
  SLIM_AUTO_TASK_STATUS_TOOL_NAME,
  SLIM_AUTO_WORKSPACE_STATUS_TOOL_NAME,
} from './tool-names.js'

export const DOCUMENT_TOOLS = Object.freeze(['document_render', 'document_convert', 'document_recalculate'])
export const MEDIA_READ_TOOLS = Object.freeze(['read_image', 'read_audio', 'read_video', ...DOCUMENT_TOOLS])

export const READ_TOOLS = Object.freeze(['read', 'glob', 'grep', 'skill', 'git',SLIM_AUTO_FEEDBACK_TOOL_NAME, SLIM_AUTO_READ_TOOL_NAME, ...MEDIA_READ_TOOLS])
export const TRUSTED_READ_TOOLS = READ_TOOLS
export const EXPLORER_READ_TOOLS = READ_TOOLS
export const ORACLE_READ_TOOLS = READ_TOOLS
export const OBSERVER_READ_TOOLS = READ_TOOLS
export const COUNCILLOR_READ_TOOLS = READ_TOOLS
export const COUNCIL_READ_TOOLS = READ_TOOLS
export const LIBRARIAN_READ_TOOLS = Object.freeze([
  ...READ_TOOLS,
  'web_search',
  'web_fetch',
  'exa_search',
  'exa_fetch',
  'platform_search',
])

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

export const MCP_TOOL_PREFIX = 'mcp__'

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
