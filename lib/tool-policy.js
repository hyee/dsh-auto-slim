import {
  NATIVE_DELEGATION_TOOL_NAMES,
  SLIM_AUTO_COUNCIL_TOOL_NAME,
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
  SLIM_AUTO_READ_TOOL_NAME,
  SLIM_AUTO_RESUME_TOOL_NAME,
  SLIM_AUTO_TASK_STATUS_TOOL_NAME,
  SLIM_AUTO_WORKSPACE_STATUS_TOOL_NAME,
} from './tool-names.js'

export const TRUSTED_READ_TOOLS = Object.freeze(['read', 'glob', 'grep', SLIM_AUTO_READ_TOOL_NAME])

export const COUNCIL_READ_TOOLS = Object.freeze(['read', 'grep', 'glob', SLIM_AUTO_READ_TOOL_NAME])

export const LIBRARIAN_READ_TOOLS = Object.freeze([
  ...TRUSTED_READ_TOOLS,
  'web_search',
  'web_fetch',
  'exa_search',
  'exa_fetch',
  'platform_search',
])

export const CHILD_DENY_TOOLS = Object.freeze([
  ...NATIVE_DELEGATION_TOOL_NAMES,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
  'orchestrator',
  SLIM_AUTO_DELEGATE_TOOL_NAME,
  SLIM_AUTO_RESUME_TOOL_NAME,
  SLIM_AUTO_TASK_STATUS_TOOL_NAME,
  SLIM_AUTO_WORKSPACE_STATUS_TOOL_NAME,
  SLIM_AUTO_COUNCIL_TOOL_NAME,
  'slim_council',
  'ask_user_question',
])
