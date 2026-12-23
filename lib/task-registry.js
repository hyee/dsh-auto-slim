// Task reservation and monotonic tool guard for dsh-auto-slim stage 1.
//
// Pure in-memory bookkeeping: no disk persistence, no host services, no
// network. Raw prompts and secrets are never stored; only a SHA-256 digest
// participates in duplicate detection. Write scopes are normalized lexically
// so Windows and POSIX paths share one comparison key.
//
// `guard` has the host's real ToolGuard signature verified in
// @deepseek-ai/dsh-tools 0.3.0-rc.4 contracts.ts:
//
//   type ToolGuard =
//     (execution: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined
//
// Register it with `ctx.tools.guard(registry.guard)` (which returns the effect
// disposer). The host calls it synchronously after tools/pre-execute policy
// and approval resolution and before the tool body. Returning a string is a
// denial reason; returning undefined only abstains (guards cannot grant).
//
// Guard boundaries:
// - Blocks an active delegating parent from write/edit/apply_patch (and
//   common file-writing aliases) on paths inside its active delegated scope;
//   unresolvable or ambiguous write targets are denied while that scope is
//   active. Lexical normalization only: symlinks/realpath, case-folding beyond
//   Windows-style keys, and remote exec-host paths are not resolved.
// - Conservatively blocks shell tools (bash/pwsh/shell/terminal_*) while the
//   calling parent has any active non-empty delegated scope.
// - Allows an active claimed child inside its own delegated scope, but denies
//   that verified child's writes outside its scope. A missing/empty scope
//   creates no global lock: unrelated agents/roots stay allowed, and
//   read-only tools and the skill tool itself are never blocked (skills are
//   not disabled globally; skill loading order does not change ownership).
// - Blocks host messaging tools to a registered plugin child: native
//   `send_message` matches the childId or a known child name/role within the
//   same tree, and `session_send_message` matches a registered childId. A
//   direct parent is redirected to orchestrator childId increments because
//   native messaging bypasses orchestrator configuration/route validation;
//   same-tree sibling, cross-parent, and unknown-sender delivery are denied.
//   A direct child reporting upward to its registered parent is allowed.
//   Unrelated sessions/targets pass.
// - It does NOT implement role tool whitelists (read-only/councillor/council
//   masks, no-redelegation, externalTools policies); orchestrator/agent/created
//   `restrict` owns those. If the host session header records a parentSession
//   that contradicts the agent's registered ownership, mutating/shell tools
//   and send_message are denied conservatively.

import { createHash } from 'node:crypto'
import { posix, win32 } from 'node:path'

/** Upper bound on retained finished child ownerships for continuation. */
export const MAX_ENDED_TASKS = 1024

const FINISH_STATUSES = new Set(['completed', 'aborted', 'failed'])
const PATH_WRITE_TOOLS = new Set([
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
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell', 'terminal_exec', 'terminal_open'])
const SEND_MESSAGE_TARGET_KEYS = ['agent', 'subagent_id', 'agent_id']
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const WINDOWS_ABSOLUTE = /^[A-Za-z]:/
const WINDOWS_UNC = /^\\\\/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function registryError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function makeAbsolute(raw, style) {
  let resolved
  if (style === 'win32') {
    resolved = win32.resolve(raw.replaceAll('/', '\\'))
    resolved = resolved.toLowerCase()
  } else {
    resolved = posix.resolve(raw)
  }
  return { style, path: resolved, key: `${style}:${resolved}` }
}

/** Parse an absolute cwd (Windows drive/UNC or POSIX); relative/ambiguous cwd is rejected. */
function makeCwd(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.includes('\0')) return undefined
  if (WINDOWS_DRIVE_ABSOLUTE.test(text) || WINDOWS_UNC.test(text)) return makeAbsolute(text, 'win32')
  if (WINDOWS_ABSOLUTE.test(text)) return undefined
  if (text.startsWith('/')) return makeAbsolute(text, 'posix')
  return undefined
}

/**
 * Resolve one tool/scope path into a canonical comparison key.
 * Returns undefined for ambiguous or unresolvable input.
 */
function canonicalPath(raw, cwd) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.includes('\0')) return undefined
  if (WINDOWS_DRIVE_ABSOLUTE.test(text) || WINDOWS_UNC.test(text)) return makeAbsolute(text, 'win32')
  if (WINDOWS_ABSOLUTE.test(text)) return undefined
  if (text.startsWith('/')) {
    if (cwd === undefined) return undefined
    if (cwd.style === 'win32') return makeAbsolute(win32.resolve(cwd.path, text), 'win32')
    return makeAbsolute(text, 'posix')
  }
  if (text.startsWith('\\')) {
    if (cwd === undefined || cwd.style !== 'win32') return undefined
    return makeAbsolute(win32.resolve(cwd.path, text), 'win32')
  }
  if (cwd === undefined) return undefined
  if (cwd.style === 'win32') return makeAbsolute(win32.resolve(cwd.path, text), 'win32')
  return makeAbsolute(posix.resolve(cwd.path, text), 'posix')
}

function keyParts(key) {
  const separator = key.indexOf(':')
  return { style: key.slice(0, separator), path: key.slice(separator + 1) }
}

function isSameOrDescendant(childKey, parentKey) {
  const child = keyParts(childKey)
  const parent = keyParts(parentKey)
  if (child.style !== parent.style) return false
  if (child.path === parent.path) return true
  const separator = child.style === 'win32' ? '\\' : '/'
  const prefix = parent.path.endsWith(separator) ? parent.path : parent.path + separator
  return child.path.startsWith(prefix)
}

function overlaps(leftKey, rightKey) {
  return isSameOrDescendant(leftKey, rightKey) || isSameOrDescendant(rightKey, leftKey)
}

function displayPath(key) {
  const separator = key.indexOf(':')
  return key.slice(separator + 1)
}

/** Drop duplicate and nested scope entries; deterministic order. */
function pruneScopeKeys(keys) {
  const unique = [...new Set(keys)].sort()
  return unique.filter(key => !unique.some(other => other !== key && isSameOrDescendant(key, other)))
}

function copyOwnership(childId, parentId, role, selection, taskId) {
  return Object.freeze({
    childId,
    parentId,
    role,
    selection: Object.freeze({ ...selection }),
    taskId,
  })
}

function agentIdOf(agent) {
  if (agent === null || typeof agent !== 'object') return undefined
  try {
    if (isNonEmptyString(agent.id)) return agent.id
  } catch {
    // fall through to session id
  }
  try {
    if (isNonEmptyString(agent.session?.id)) return agent.session.id
  } catch {
    // unavailable
  }
  return undefined
}

function cwdOfAgent(agent) {
  if (agent === null || typeof agent !== 'object') return undefined
  const candidates = []
  try {
    const ctx = agent.ctx
    const service = ctx !== null && typeof ctx === 'object' && typeof ctx.get === 'function'
      ? ctx.get('workingDirectory')
      : ctx?.workingDirectory
    if (service !== undefined && service !== null && typeof service.get === 'function' && agent.session !== undefined) {
      candidates.push(service.get(agent.session))
    }
  } catch {
    // Dynamic working-directory lookup is optional; header.cwd is next.
  }
  try {
    candidates.push(agent.session?.header?.cwd)
  } catch {
    // Hostile session getter: skip.
  }
  try {
    candidates.push(agent.session?.cwd)
  } catch {
    // skip
  }
  try {
    candidates.push(agent.cwd)
  } catch {
    // skip
  }
  for (const candidate of candidates) {
    const cwd = makeCwd(candidate)
    if (cwd !== undefined) return cwd
  }
  return undefined
}

function claimMatchesHeader(agent, ownership) {
  try {
    const headerParent = agent?.session?.header?.parentSession
    if (typeof headerParent !== 'string' || headerParent.length === 0) return true
    return headerParent === ownership.parentId
  } catch {
    return false
  }
}

function firstPathArgument(args) {
  if (!isPlainObject(args)) return undefined
  for (const key of ['file_path', 'filePath', 'path', 'file', 'target']) {
    if (typeof args[key] === 'string') return args[key]
  }
  return undefined
}

function parsePatchPaths(input, cwd) {
  const keys = []
  let ambiguous = false
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const fileMatch = /^\*\*\* (?:Add|Update|Delete) File:(.*)$/.exec(line)
    const moveMatch = /^\*\*\* Move to:(.*)$/.exec(line)
    if (fileMatch === null && moveMatch === null) continue
    const rawPath = (fileMatch ?? moveMatch)[1].trim()
    if (rawPath.length === 0) {
      ambiguous = true
      continue
    }
    const resolved = canonicalPath(rawPath, cwd)
    if (resolved === undefined) ambiguous = true
    else keys.push(resolved.key)
  }
  if (keys.length === 0) return { ambiguous: true, keys: [] }
  return { ambiguous, keys }
}

function parseWriteTargets(name, args, cwd) {
  if (name === 'apply_patch') {
    if (!isPlainObject(args) || typeof args.input !== 'string' || args.input.trim().length === 0) {
      return { ambiguous: true, keys: [] }
    }
    return parsePatchPaths(args.input, cwd)
  }
  const raw = firstPathArgument(args)
  if (typeof raw !== 'string') return { ambiguous: true, keys: [] }
  const resolved = canonicalPath(raw, cwd)
  if (resolved === undefined) return { ambiguous: true, keys: [] }
  return { ambiguous: false, keys: [resolved.key] }
}

/**
 * Create one in-memory task registry and its ToolGuard.
 *
 * @returns {{
 *   reserve: (options: {parentId: string, role: string, prompt: string, scope: string[], cwd: string}) => {id: string, finish: (status: 'completed'|'aborted'|'failed') => boolean},
 *   claim: (childId: string, options: {parentId: string, role: string, selection: object, taskId: string}) => Readonly<{childId: string, parentId: string, role: string, selection: object, taskId: string}>,
 *   lookup: (childId: string) => Readonly<{childId: string, parentId: string, role: string, selection: object, taskId: string}> | undefined,
 *   forget: (childId: string) => boolean,
 *   guard: (execution: Readonly<object>) => string | undefined,
 *   dispose: () => void,
 * }}
 */
export function createTaskRegistry() {
  let disposed = false
  let nextId = 1
  const tasks = new Map()
  const activeTasks = new Set()
  const activeByParent = new Map()
  const activeByTaskKey = new Map()
  const claims = new Map()
  const aliasesByChild = new Map()
  const endedOrder = []
  const endedSet = new Set()

  function rememberEnded(childId) {
    endedOrder.push(childId)
    endedSet.add(childId)
    while (endedOrder.length > MAX_ENDED_TASKS) {
      const oldest = endedOrder.shift()
      endedSet.delete(oldest)
      claims.delete(oldest)
      aliasesByChild.delete(oldest)
    }
  }

  function removeActive(record) {
    activeTasks.delete(record)
    tasks.delete(record.id)
    if (record.taskKey !== undefined && activeByTaskKey.get(record.taskKey) === record) {
      activeByTaskKey.delete(record.taskKey)
    }
    const set = activeByParent.get(record.parentId)
    if (set !== undefined) {
      set.delete(record)
      if (set.size === 0) activeByParent.delete(record.parentId)
    }
  }

  function activeTaskForClaim(childId) {
    const ownership = claims.get(childId)
    if (ownership === undefined) return undefined
    const record = tasks.get(ownership.taskId)
    return record !== undefined && record.active ? record : undefined
  }

  function collectAliases(input) {
    const names = []
    const add = (value) => {
      if (isNonEmptyString(value)) names.push(value.trim())
    }
    add(input.name)
    add(input.childName)
    add(input.alias)
    if (Array.isArray(input.aliases)) {
      for (const item of input.aliases) add(item)
    }
    return [...new Set(names)]
  }

  function reserve(input) {
    if (disposed) throw registryError('DISPOSED', 'taskRegistry.reserve: registry is disposed')
    if (!isPlainObject(input)) throw new TypeError('taskRegistry.reserve: options must be an object')
    const { parentId, role, prompt, scope, cwd: rawCwd } = input
    if (!isNonEmptyString(parentId)) throw new TypeError('taskRegistry.reserve: parentId must be a non-empty string')
    if (!isNonEmptyString(role)) throw new TypeError('taskRegistry.reserve: role must be a non-empty string')
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new TypeError('taskRegistry.reserve: prompt must be a non-empty string')
    }
    const inputScope = scope === undefined ? [] : scope
    if (!Array.isArray(inputScope)) throw new TypeError('taskRegistry.reserve: scope must be an array of paths')
    const cwd = makeCwd(rawCwd)
    if (cwd === undefined) {
      throw new TypeError('taskRegistry.reserve: cwd must be an absolute Windows or POSIX path')
    }
    const rawScopeKeys = []
    for (const entry of inputScope) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new TypeError('taskRegistry.reserve: scope entries must be non-empty strings')
      }
      const resolved = canonicalPath(entry, cwd)
      if (resolved === undefined) {
        throw new TypeError('taskRegistry.reserve: scope path is ambiguous or invalid')
      }
      rawScopeKeys.push(resolved.key)
    }
    const scopeKeys = pruneScopeKeys(rawScopeKeys)
    const digest = createHash('sha256').update(prompt, 'utf8').digest('hex')
    const taskKey = JSON.stringify([parentId, role, digest, cwd.key, scopeKeys])
    const existing = activeByTaskKey.get(taskKey)
    if (existing !== undefined) return existing.handle

    for (const active of activeTasks) {
      for (const scopeKey of scopeKeys) {
        for (const activeKey of active.scopeKeys) {
          if (overlaps(scopeKey, activeKey)) {
            throw registryError(
              'SCOPE_CONFLICT',
              `taskRegistry.reserve: write scope overlaps active task "${active.id}" (role "${active.role}") at ${displayPath(scopeKey)}`,
            )
          }
        }
      }
    }

    const record = {
      id: `task-${nextId++}`,
      parentId,
      role,
      taskDigest: digest,
      cwd,
      scopeKeys,
      taskKey,
      active: true,
      finished: false,
      status: null,
      childId: undefined,
      ownership: undefined,
      handle: undefined,
    }
    const finish = (status) => {
      if (!FINISH_STATUSES.has(status)) {
        throw new TypeError('taskRegistry.finish: status must be completed, aborted, or failed')
      }
      if (record.finished || disposed) return false
      record.finished = true
      record.active = false
      record.status = status
      removeActive(record)
      if (record.childId !== undefined) rememberEnded(record.childId)
      return true
    }
    record.handle = { id: record.id, finish }
    tasks.set(record.id, record)
    activeTasks.add(record)
    activeByTaskKey.set(taskKey, record)
    let parentSet = activeByParent.get(parentId)
    if (parentSet === undefined) {
      parentSet = new Set()
      activeByParent.set(parentId, parentSet)
    }
    parentSet.add(record)
    return record.handle
  }

  function claim(childId, input) {
    if (disposed) throw registryError('DISPOSED', 'taskRegistry.claim: registry is disposed')
    if (!isNonEmptyString(childId)) throw new TypeError('taskRegistry.claim: childId must be a non-empty string')
    if (!isPlainObject(input)) throw new TypeError('taskRegistry.claim: options must be an object')
    const { parentId, role, selection, taskId } = input
    if (!isNonEmptyString(parentId)) throw new TypeError('taskRegistry.claim: parentId must be a non-empty string')
    if (!isNonEmptyString(role)) throw new TypeError('taskRegistry.claim: role must be a non-empty string')
    if (!isNonEmptyString(taskId)) throw new TypeError('taskRegistry.claim: taskId must be a non-empty string')
    if (!isPlainObject(selection)) throw new TypeError('taskRegistry.claim: selection must be an object')
    if (claims.has(childId)) {
      throw registryError('CHILD_ALREADY_CLAIMED', `taskRegistry.claim: child "${childId}" already owns a reservation`)
    }
    const record = tasks.get(taskId)
    if (record === undefined || !record.active || record.finished) {
      throw registryError('TASK_NOT_ACTIVE', `taskRegistry.claim: task "${taskId}" is not an active reservation`)
    }
    if (record.parentId !== parentId || record.role !== role) {
      throw registryError('TASK_MISMATCH', `taskRegistry.claim: parentId/role do not match reservation "${taskId}"`)
    }
    if (record.childId !== undefined) {
      throw registryError('TASK_ALREADY_CLAIMED', `taskRegistry.claim: task "${taskId}" already has a claimed child`)
    }
    const ownership = copyOwnership(childId, parentId, role, selection, taskId)
    record.childId = childId
    record.ownership = ownership
    claims.set(childId, ownership)
    const aliases = collectAliases(input)
    if (aliases.length > 0) aliasesByChild.set(childId, new Set(aliases))
    return ownership
  }

  function lookup(childId) {
    if (disposed || typeof childId !== 'string' || childId.length === 0) return undefined
    return claims.get(childId)
  }

  function forget(childId) {
    if (disposed || typeof childId !== 'string' || childId.length === 0) return false
    const ownership = claims.get(childId)
    if (ownership === undefined) return false
    // Ended children stay lookup-able for continuation; forget only cancels
    // an unstarted active reservation.
    if (endedSet.has(childId)) return false
    const record = tasks.get(ownership.taskId)
    if (record === undefined) {
      claims.delete(childId)
      return false
    }
    record.finished = true
    record.active = false
    record.status = 'aborted'
    record.cancelled = true
    removeActive(record)
    claims.delete(childId)
    aliasesByChild.delete(childId)
    return true
  }

  function treeRootOf(agentId) {
    let current = agentId
    const seen = new Set()
    while (isNonEmptyString(current) && !seen.has(current)) {
      seen.add(current)
      const owner = claims.get(current)
      if (owner === undefined) return current
      current = owner.parentId
    }
    return current
  }

  function sameTreeWithAgent(senderId, agent, ownership) {
    if (!isNonEmptyString(senderId)) return false
    const targetRoot = treeRootOf(ownership.childId)
    if (treeRootOf(senderId) === targetRoot) return true
    // An unclaimed same-tree sibling (for example a native subagent under the
    // same creator) is still related through its recorded parentSession.
    try {
      const headerParent = agent?.session?.header?.parentSession
      if (isNonEmptyString(headerParent) && treeRootOf(headerParent) === targetRoot) return true
    } catch {
      // Missing/hostile header: only the registry chain can prove the tree.
    }
    return false
  }

  function resolveTargetOwnership(target, senderId, agent) {
    if (typeof target !== 'string' || target.length === 0) return undefined
    const direct = claims.get(target)
    if (direct !== undefined) return direct
    const segments = target.split('/').filter(segment => segment.length > 0)
    const last = segments.length > 0 ? segments[segments.length - 1] : target
    // Session ids are globally unique: match them anywhere in a known path.
    for (const [childId, ownership] of claims) {
      if (target === childId || segments.includes(childId) || last === childId) return ownership
    }
    // Child names/roles are meaningful only inside the same subagent tree;
    // never let an unrelated session with a colliding name be blocked.
    for (const [childId, ownership] of claims) {
      if (!sameTreeWithAgent(senderId, agent, ownership)) continue
      const aliases = aliasesByChild.get(childId)
      if (aliases !== undefined) {
        for (const alias of aliases) {
          if (target === alias || last === alias || segments.includes(alias) || target.endsWith(`/${alias}`)) {
            return ownership
          }
        }
      }
      if (isNonEmptyString(ownership.role)
        && (target === ownership.role || last === ownership.role || segments.includes(ownership.role))) {
        return ownership
      }
    }
    return undefined
  }

  function guardMessageTool(toolName, args, agent, senderId) {
    if (!isPlainObject(args)) return undefined
    let target
    if (toolName === 'session_send_message') {
      if (typeof args.session_id === 'string' && args.session_id.length > 0) target = args.session_id
    } else {
      for (const key of SEND_MESSAGE_TARGET_KEYS) {
        if (typeof args[key] === 'string' && args[key].length > 0) {
          target = args[key]
          break
        }
      }
    }
    if (typeof target !== 'string' || target.length === 0) return undefined
    const label = toolName === 'send_message' ? 'native send_message' : toolName
    const targetOwnership = toolName === 'session_send_message'
      ? claims.get(target)
      : resolveTargetOwnership(target, senderId, agent)
    if (targetOwnership === undefined) return undefined

    const senderOwnership = senderId === undefined ? undefined : claims.get(senderId)
    if (senderOwnership !== undefined && !claimMatchesHeader(agent, senderOwnership)) {
      return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}": the sender session parentSession does not match its registered parent "${senderOwnership.parentId}"; identity claim is inconsistent.`
    }

    // A direct child reporting upward to its registered parent is allowed.
    if (senderOwnership !== undefined && senderOwnership.parentId === targetOwnership.childId) {
      return undefined
    }

    if (senderId !== undefined && senderId === targetOwnership.parentId) {
      return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}": it was dispatched by dsh-auto-slim, and ${label} would bypass orchestrator configuration/route validation. Use the orchestrator tool with childId "${targetOwnership.childId}" for incremental continuation in the same child session.`
    }
    return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}": it is registered to parent "${targetOwnership.parentId}" by dsh-auto-slim, but sender "${senderId ?? 'unknown'}" is not a verified direct parent; same-tree non-parent and cross-parent delivery are blocked. Use the orchestrator tool with childId "${targetOwnership.childId}" from the authorized parent session for continuation.`
  }

  function guardUnchecked(exec) {
    if (disposed || exec === null || typeof exec !== 'object') return undefined
    const name = typeof exec.name === 'string' ? exec.name : ''
    const args = isPlainObject(exec.arguments) ? exec.arguments : undefined
    let agent
    try {
      agent = exec.agent !== null && typeof exec.agent === 'object' ? exec.agent : undefined
    } catch {
      agent = undefined
    }
    const agentId = agentIdOf(agent)

    if (name === 'send_message' || name === 'session_send_message') {
      return guardMessageTool(name, args, agent, agentId)
    }
    if (agentId === undefined) return undefined
    const pathTool = PATH_WRITE_TOOLS.has(name)
    const shellTool = SHELL_TOOLS.has(name)
    if (!pathTool && !shellTool) return undefined

    const ownership = claims.get(agentId)
    if (ownership !== undefined && !claimMatchesHeader(agent, ownership)) {
      return `dsh-auto-slim: blocked ${name}: the session parentSession for agent "${agentId}" does not match its registered parent "${ownership.parentId}"; identity claim is inconsistent.`
    }
    const ownTask = activeTaskForClaim(agentId)
    const parentTasks = []
    const activeForParent = activeByParent.get(agentId)
    if (activeForParent !== undefined) {
      for (const task of activeForParent) {
        if (task.active && task.scopeKeys.length > 0) parentTasks.push(task)
      }
    }

    if (shellTool) {
      if (parentTasks.length === 0) return undefined
      const task = parentTasks[0]
      return `dsh-auto-slim: blocked shell tool "${name}" while a scoped delegation is active (role "${task.role}", task "${task.id}"); shell execution could bypass the delegated write scope. Run shell mutations through the delegated child or wait until the task finishes.`
    }

    let cwd = cwdOfAgent(agent)
    if (cwd === undefined) {
      const cwds = new Map()
      if (ownTask?.cwd !== undefined) cwds.set(ownTask.cwd.key, ownTask.cwd)
      for (const task of parentTasks) cwds.set(task.cwd.key, task.cwd)
      if (cwds.size === 1) cwd = cwds.values().next().value
    }
    const targets = parseWriteTargets(name, args, cwd)
    if (targets.ambiguous) {
      if (ownTask !== undefined && ownTask.scopeKeys.length > 0) {
        return `dsh-auto-slim: blocked ambiguous ${name} target for a scoped child; cannot verify the path stays inside its delegated scope.`
      }
      if (parentTasks.length > 0) {
        return `dsh-auto-slim: blocked ambiguous ${name} target while a scoped delegation is active; cannot verify the path is outside the delegated scope.`
      }
      return undefined
    }
    if (ownTask !== undefined && ownTask.scopeKeys.length > 0) {
      const outside = targets.keys.find(key =>
        !ownTask.scopeKeys.some(scopeKey => isSameOrDescendant(key, scopeKey)))
      if (outside === undefined) return undefined
      return `dsh-auto-slim: blocked ${name} on "${displayPath(outside)}": it is outside the write scope delegated to role "${ownTask.role}" (task "${ownTask.id}"); stay within the assigned scope.`
    }
    if (parentTasks.length === 0) return undefined
    for (const key of targets.keys) {
      for (const task of parentTasks) {
        for (const scopeKey of task.scopeKeys) {
          if (!overlaps(key, scopeKey)) continue
          return `dsh-auto-slim: blocked ${name} on "${displayPath(key)}": it is inside the write scope delegated to role "${task.role}" (task "${task.id}"). Let the delegated role make this change, or use the orchestrator childId continuation flow.`
        }
      }
    }
    return undefined
  }

  /**
   * ToolGuard-compatible monotonic guard (synchronous, never throws).
   * Returns a denial reason string or undefined to abstain.
   */
  function guard(exec) {
    if (disposed) return undefined
    try {
      return guardUnchecked(exec)
    } catch {
      return 'dsh-auto-slim: guard could not evaluate this tool call safely; blocked conservatively.'
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const record of activeTasks) {
      record.finished = true
      record.active = false
      record.cancelled = true
    }
    tasks.clear()
    activeTasks.clear()
    activeByParent.clear()
    activeByTaskKey.clear()
    claims.clear()
    aliasesByChild.clear()
    endedOrder.length = 0
    endedSet.clear()
  }

  return { reserve, claim, lookup, forget, guard, dispose }
}
