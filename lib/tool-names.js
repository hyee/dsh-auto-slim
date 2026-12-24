/**
 * Shared tool-name vocabulary for dsh-auto-slim.
 *
 * Single source of truth for the path-writing aliases, shell/terminal names
 * and code-execution tools. The delegation gate and the task registry both
 * classify tools from this module, so a new alias cannot drift between the
 * runtime self-work gate and the scope audit.
 */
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

export const SHELL_TOOL_NAMES = Object.freeze([
  'bash',
  'pwsh',
  'powershell',
  'sh',
  'cmd',
  'shell',
  'exec',
  'run_command',
  'execute_command',
  'terminal',
])

/** Dynamic shell/terminal tool families (for example terminal_open). */
export const SHELL_TOOL_PREFIXES = Object.freeze(['terminal_'])

export const CODE_EXEC_TOOL_NAMES = Object.freeze(['cua_run_code', 'run_code'])
/** The PTC root's outer transport. Inner SDK bindings still pass through the same ToolGuard. */
export const PTC_TRANSPORT_TOOL_NAMES = Object.freeze(['run_code'])
export const NATIVE_DELEGATION_TOOL_NAMES = Object.freeze(['subagent', 'subagent_fork', 'workflow'])

/** Every tool the main model may not run itself under aggressive delegation. */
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
