export const PATH_WRITE_TOOL_NAMES = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'replace_in_file',
  'multi_edit',
  'notebook_edit',
])

export const MEMBER_SHELL_TOOL_NAMES = Object.freeze(['bash', 'cmd', 'pwsh'])
export const SHELL_TOOL_NAMES = Object.freeze([
  ...MEMBER_SHELL_TOOL_NAMES,
  'powershell',
  'tool:bash',
  'sh',
  'shell',
  'exec',
  'run_command',
  'execute_command',
  'terminal',
])

export const SHELL_TOOL_PREFIXES = Object.freeze(['terminal_'])

export const CODE_EXEC_TOOL_NAMES = Object.freeze(['cua_run_code', 'run_code'])
export const PTC_TRANSPORT_TOOL_NAMES = Object.freeze(['run_code'])
export const NATIVE_DELEGATION_TOOL_NAMES = Object.freeze(['subagent', 'subagent_fork', 'workflow'])
export const SLIM_AUTO_READ_TOOL_NAME = 'slim_auto_read'
export const SLIM_AUTO_DELEGATE_TOOL_NAME = 'slim_auto_delegate'
export const SLIM_AUTO_RESUME_TOOL_NAME = 'slim_auto_resume'
export const SLIM_AUTO_TASK_STATUS_TOOL_NAME = 'slim_auto_task_status'
export const SLIM_AUTO_WORKSPACE_STATUS_TOOL_NAME = 'slim_auto_workspace_status'
export const SLIM_AUTO_FEEDBACK_TOOL_NAME = 'slim_auto_feedback'
export const SLIM_AUTO_COUNCIL_TOOL_NAME = 'slim_auto_council'
export const SLIM_AUTO_ORCHESTRATOR_TOOL_NAME = 'slim_auto_orchestrator'

export const MAIN_SELF_WORK_TOOL_NAMES = Object.freeze([
  ...PATH_WRITE_TOOL_NAMES,
  ...SHELL_TOOL_NAMES,
  ...CODE_EXEC_TOOL_NAMES,
])

const PATH_WRITE_TOOL_SET = new Set(PATH_WRITE_TOOL_NAMES)
const SHELL_TOOL_SET = new Set(SHELL_TOOL_NAMES)
const MAIN_SELF_WORK_TOOL_SET = new Set(MAIN_SELF_WORK_TOOL_NAMES)

export function isPathWriteToolName(name) {
  return PATH_WRITE_TOOL_SET.has(name)
}

export function isShellToolName(name) {
  if (typeof name !== 'string') return false
  return SHELL_TOOL_SET.has(name) || SHELL_TOOL_PREFIXES.some(prefix => name.startsWith(prefix))
}

export function isMainSelfWorkToolName(name) {
  return MAIN_SELF_WORK_TOOL_SET.has(name) || isShellToolName(name)
}
