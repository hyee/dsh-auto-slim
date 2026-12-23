// Task reservation and monotonic tool guard for dsh-auto-slim stage 1.
//
// In-memory bookkeeping: no disk persistence, no host services, no network.
// Raw prompts and secrets are never stored; only a SHA-256 digest participates
// in duplicate detection. Scope and target paths use the physical identity of
// the host filesystem (read-only realpath/lstat/stat probes) where it can be
// confirmed, with a lexical fallback for foreign path styles.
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
//   active. Host-path identity follows links and junctions and resolves new
//   files through the nearest existing parent; paths whose identity cannot be
//   confirmed are denied. Foreign-style and remote exec-host paths stay lexical.
// - Conservatively blocks shell and terminal tools (bash/pwsh/shell/command
//   aliases/terminal_*) while the calling parent has any active non-empty
//   delegated scope, and for a scoped child while its own active task has a
//   non-empty scope. Commands are not inspected or filtered: an unbounded
//   shell cannot be confined to the delegated write scope.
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
//
// Continuation boundary:
// - A child keeps its long-term ownership after its execution task ends.
//   `resume(childId, input)` registers a fresh active task for that same
//   child only after verifying the direct parent and role. The returned
//   `{ id, finish(status), rollback() }` is the execution lock; `finish` keeps
//   the new long-term identity, while `rollback` restores the previous
//   identity/selection and removes the unstarted continuation task.
// - A continuation inherits the original authorized cwd and write scope.
//   An explicit non-empty scope is resolved against the original cwd and may
//   only narrow what the original authorization already allowed.
// - A child with an active continuation task cannot be resumed again.
//
// Logical-task boundary:
// - The execution-lock id returned by reserve()/resume() and stored in
//   lookup().taskId is deliberately per execution round. A stable logical
//   taskId may be supplied to reserve(); it is retained on the frozen child
//   identity (`identityOf(childId)`) and inherited by every continuation.
//   Handles expose `logicalTaskId`, `stage`, and the normalized `scopeKeys`
//   for callers that must record durable attempts without using the lock id
//   as the judgement budget key.
// - `reserveWithStatus()` reports whether it created a lock or returned the
//   already-active handle for the same input key. `activeTaskIdOf(childId)`
//   lets a caller preflight a continuation without mutating the lock.

import { createHash } from 'node:crypto'
import {
  displayPath,
  isSameOrDescendant,
  makeCwd,
  overlaps,
  resolvePhysicalPath,
} from './path-identity.js'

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
const SHELL_TOOLS = new Set([
  'bash',
  'pwsh',
  'powershell',
  'sh',
  'cmd',
  'shell',
  'exec',
  'run_command',
  'execute_command',
])
const SEND_MESSAGE_TARGET_KEYS = ['agent', 'subagent_id', 'agent_id']

function isShellTool(name) {
  return SHELL_TOOLS.has(name) || name === 'terminal' || name.startsWith('terminal_')
}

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

function copyIdentity(taskId, stage) {
  return Object.freeze(stage === undefined ? { taskId } : { taskId, stage })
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
    const resolved = resolvePhysicalPath(rawPath, cwd)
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
  const resolved = resolvePhysicalPath(raw, cwd)
  if (resolved === undefined) return { ambiguous: true, keys: [] }
  return { ambiguous: false, keys: [resolved.key] }
}

/**
 * Create one in-memory task registry and its ToolGuard.
 *
 * @returns {{
 *   reserve: (options: {parentId: string, role: string, prompt: string, scope: string[], cwd: string, logicalTaskId?: string, stage?: string}) => {id: string, finish: (status: 'completed'|'aborted'|'failed') => boolean, logicalTaskId: string, stage?: string, scopeKeys: readonly string[]},
 *   reserveWithStatus: (options: object) => {created: boolean, handle: object},
 *   claim: (childId: string, options: {parentId: string, role: string, selection: object, taskId: string}) => Readonly<{childId: string, parentId: string, role: string, selection: object, taskId: string}>,
 *   lookup: (childId: string) => Readonly<{childId: string, parentId: string, role: string, selection: object, taskId: string}> | undefined,
 *   identityOf: (childId: string) => Readonly<{taskId: string, stage?: string}> | undefined,
 *   activeTaskIdOf: (childId: string) => string | undefined,
 *   resume: (childId: string, options: {parentId: string, role: string, prompt: string, scope?: string[], selection?: object}) => {id: string, finish: (status: 'completed'|'aborted'|'failed') => boolean, rollback: () => boolean, logicalTaskId: string, stage?: string, scopeKeys: readonly string[]},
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
  /** Original authorization (cwd + scope ceiling) retained for continuation. */
  const authorizations = new Map()
  /** Long-term logical task identity per child; the execution lock id is not it. */
  const identities = new Map()
  const endedOrder = []
  const endedSet = new Set()

  function clearEnded(childId) {
    if (!endedSet.has(childId)) return
    endedSet.delete(childId)
    const index = endedOrder.indexOf(childId)
    if (index !== -1) endedOrder.splice(index, 1)
  }

  function rememberEnded(childId) {
    // Re-ending a resumed child must not duplicate its history entry; a
    // duplicate would evict the live claim once the queue reaches its bound.
    clearEnded(childId)
    endedOrder.push(childId)
    endedSet.add(childId)
    while (endedOrder.length > MAX_ENDED_TASKS) {
      const oldest = endedOrder.shift()
      endedSet.delete(oldest)
      claims.delete(oldest)
      aliasesByChild.delete(oldest)
      authorizations.delete(oldest)
      identities.delete(oldest)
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

  function assertScopeAvailable(scopeKeys, label) {
    for (const active of activeTasks) {
      for (const scopeKey of scopeKeys) {
        for (const activeKey of active.scopeKeys) {
          if (overlaps(scopeKey, activeKey)) {
            throw registryError(
              'SCOPE_CONFLICT',
              `${label}: write scope overlaps active task "${active.id}" (role "${active.role}") at ${displayPath(scopeKey)}`,
            )
          }
        }
      }
    }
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

  function reserveWithStatus(input) {
    if (disposed) throw registryError('DISPOSED', 'taskRegistry.reserve: registry is disposed')
    if (!isPlainObject(input)) throw new TypeError('taskRegistry.reserve: options must be an object')
    const { parentId, role, prompt, scope, cwd: rawCwd } = input
    if (!isNonEmptyString(parentId)) throw new TypeError('taskRegistry.reserve: parentId must be a non-empty string')
    if (!isNonEmptyString(role)) throw new TypeError('taskRegistry.reserve: role must be a non-empty string')
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new TypeError('taskRegistry.reserve: prompt must be a non-empty string')
    }
    let logicalTaskId
    if (input.logicalTaskId !== undefined) {
      if (typeof input.logicalTaskId !== 'string' || input.logicalTaskId.trim().length === 0
        || input.logicalTaskId.trim() !== input.logicalTaskId) {
        throw new TypeError('taskRegistry.reserve: logicalTaskId must be a non-empty string without surrounding whitespace')
      }
      logicalTaskId = input.logicalTaskId
    }
    let stage
    if (input.stage !== undefined) {
      if (typeof input.stage !== 'string' || input.stage.trim().length === 0
        || input.stage.trim() !== input.stage) {
        throw new TypeError('taskRegistry.reserve: stage must be a non-empty string without surrounding whitespace')
      }
      stage = input.stage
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
      const resolved = resolvePhysicalPath(entry, cwd)
      if (resolved === undefined) {
        throw new TypeError('taskRegistry.reserve: scope path is ambiguous or invalid')
      }
      rawScopeKeys.push(resolved.key)
    }
    const scopeKeys = pruneScopeKeys(rawScopeKeys)
    const digest = createHash('sha256').update(prompt, 'utf8').digest('hex')
    const taskKey = JSON.stringify([parentId, role, digest, cwd.key, scopeKeys])
    const existing = activeByTaskKey.get(taskKey)
    if (existing !== undefined) return { created: false, handle: existing.handle }

    assertScopeAvailable(scopeKeys, 'taskRegistry.reserve')

    const id = `task-${nextId++}`
    const effectiveLogicalTaskId = logicalTaskId ?? id
    const record = {
      id,
      parentId,
      role,
      taskDigest: digest,
      cwd,
      scopeKeys,
      logicalTaskId: effectiveLogicalTaskId,
      stage,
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
    record.handle = {
      id: record.id,
      finish,
      logicalTaskId: effectiveLogicalTaskId,
      ...(stage === undefined ? {} : { stage }),
      scopeKeys: Object.freeze([...scopeKeys]),
    }
    tasks.set(record.id, record)
    activeTasks.add(record)
    activeByTaskKey.set(taskKey, record)
    let parentSet = activeByParent.get(parentId)
    if (parentSet === undefined) {
      parentSet = new Set()
      activeByParent.set(parentId, parentSet)
    }
    parentSet.add(record)
    return { created: true, handle: record.handle }
  }

  function reserve(input) {
    return reserveWithStatus(input).handle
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
    authorizations.set(childId, Object.freeze({
      parentId: record.parentId,
      role: record.role,
      cwd: record.cwd,
      scopeKeys: Object.freeze([...record.scopeKeys]),
      logicalTaskId: record.logicalTaskId,
      stage: record.stage,
    }))
    identities.set(childId, copyIdentity(record.logicalTaskId, record.stage))
    const aliases = collectAliases(input)
    if (aliases.length > 0) aliasesByChild.set(childId, new Set(aliases))
    return ownership
  }

  function resume(childId, input) {
    if (disposed) throw registryError('DISPOSED', 'taskRegistry.resume: registry is disposed')
    if (!isNonEmptyString(childId)) throw new TypeError('taskRegistry.resume: childId must be a non-empty string')
    if (!isPlainObject(input)) throw new TypeError('taskRegistry.resume: options must be an object')
    const { parentId, role, prompt, scope, selection } = input
    if (!isNonEmptyString(parentId)) throw new TypeError('taskRegistry.resume: parentId must be a non-empty string')
    if (!isNonEmptyString(role)) throw new TypeError('taskRegistry.resume: role must be a non-empty string')
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new TypeError('taskRegistry.resume: prompt must be a non-empty string')
    }

    const previousOwnership = claims.get(childId)
    const authorization = authorizations.get(childId)
    if (previousOwnership === undefined || authorization === undefined) {
      throw registryError('CHILD_NOT_FOUND', `taskRegistry.resume: child "${childId}" has no registered identity; dispatch a new task instead`)
    }
    if (previousOwnership.parentId !== parentId || authorization.parentId !== parentId) {
      throw registryError('CHILD_PARENT_MISMATCH', `taskRegistry.resume: child "${childId}" belongs to another parent; cross-parent continuation is refused`)
    }
    if (previousOwnership.role !== role || authorization.role !== role) {
      throw registryError('CHILD_ROLE_MISMATCH', `taskRegistry.resume: child "${childId}" is registered to role "${previousOwnership.role}", not "${role}"`)
    }
    if (activeTaskForClaim(childId) !== undefined) {
      throw registryError('CHILD_TASK_ACTIVE', `taskRegistry.resume: child "${childId}" already has an active task; wait for it to finish before continuing again`)
    }
    const previousIdentity = identities.get(childId)
      ?? copyIdentity(authorization.logicalTaskId ?? previousOwnership.taskId, authorization.stage)

    let nextSelection = previousOwnership.selection
    if (selection !== undefined) {
      if (!isPlainObject(selection)) throw new TypeError('taskRegistry.resume: selection must be an object when supplied')
      nextSelection = selection
    }

    const cwd = authorization.cwd
    let scopeKeys
    if (scope === undefined || (Array.isArray(scope) && scope.length === 0)) {
      scopeKeys = [...authorization.scopeKeys]
    } else {
      if (!Array.isArray(scope)) throw new TypeError('taskRegistry.resume: scope must be an array of paths')
      const requested = []
      for (const entry of scope) {
        if (typeof entry !== 'string' || entry.trim().length === 0) {
          throw new TypeError('taskRegistry.resume: scope entries must be non-empty strings')
        }
        const resolved = resolvePhysicalPath(entry, cwd)
        if (resolved === undefined) throw new TypeError('taskRegistry.resume: scope path is ambiguous or invalid')
        requested.push(resolved.key)
      }
      scopeKeys = pruneScopeKeys(requested)
      if (authorization.scopeKeys.length > 0) {
        for (const key of scopeKeys) {
          if (authorization.scopeKeys.some(base => isSameOrDescendant(key, base))) continue
          throw registryError(
            'SCOPE_ESCALATION',
            `taskRegistry.resume: scope path ${displayPath(key)} is outside the original authorization; a continuation cannot expand the delegated write scope`,
          )
        }
      }
    }
    assertScopeAvailable(scopeKeys, 'taskRegistry.resume')

    const digest = createHash('sha256').update(prompt, 'utf8').digest('hex')
    const taskKey = JSON.stringify([parentId, role, digest, cwd.key, scopeKeys])
    if (activeByTaskKey.has(taskKey)) {
      throw registryError('TASK_IN_PROGRESS', 'taskRegistry.resume: an identical continuation task is already active')
    }

    const id = `task-${nextId++}`
    const record = {
      id,
      parentId,
      role,
      taskDigest: digest,
      cwd,
      scopeKeys,
      logicalTaskId: previousIdentity.taskId,
      stage: previousIdentity.stage,
      taskKey,
      active: true,
      finished: false,
      status: null,
      childId,
      ownership: undefined,
      handle: undefined,
    }
    const nextOwnership = copyOwnership(childId, parentId, role, nextSelection, record.id)
    record.ownership = nextOwnership
    const wasEnded = endedSet.has(childId)
    const finish = (status) => {
      if (!FINISH_STATUSES.has(status)) {
        throw new TypeError('taskRegistry.finish: status must be completed, aborted, or failed')
      }
      if (record.finished || disposed) return false
      record.finished = true
      record.active = false
      record.status = status
      removeActive(record)
      rememberEnded(childId)
      return true
    }
    const rollback = () => {
      if (record.finished || disposed) return false
      record.finished = true
      record.active = false
      record.status = 'aborted'
      record.cancelled = true
      removeActive(record)
      claims.set(childId, previousOwnership)
      identities.set(childId, previousIdentity)
      if (wasEnded) rememberEnded(childId)
      return true
    }
    record.handle = {
      id: record.id,
      finish,
      rollback,
      logicalTaskId: previousIdentity.taskId,
      ...(previousIdentity.stage === undefined ? {} : { stage: previousIdentity.stage }),
      scopeKeys: Object.freeze([...scopeKeys]),
    }
    tasks.set(record.id, record)
    activeTasks.add(record)
    activeByTaskKey.set(taskKey, record)
    let parentSet = activeByParent.get(parentId)
    if (parentSet === undefined) {
      parentSet = new Set()
      activeByParent.set(parentId, parentSet)
    }
    parentSet.add(record)
    claims.set(childId, nextOwnership)
    identities.set(childId, previousIdentity)
    clearEnded(childId)
    return record.handle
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
      authorizations.delete(childId)
      aliasesByChild.delete(childId)
      identities.delete(childId)
      clearEnded(childId)
      return false
    }
    record.finished = true
    record.active = false
    record.status = 'aborted'
    record.cancelled = true
    removeActive(record)
    claims.delete(childId)
    aliasesByChild.delete(childId)
    authorizations.delete(childId)
    identities.delete(childId)
    clearEnded(childId)
    return true
  }

  function identityOf(childId) {
    if (disposed || typeof childId !== 'string' || childId.length === 0) return undefined
    return identities.get(childId)
  }

  function activeTaskIdOf(childId) {
    if (disposed || typeof childId !== 'string' || childId.length === 0) return undefined
    return activeTaskForClaim(childId)?.id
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
    const shellTool = isShellTool(name)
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

    // Unrelated calls need neither argument parsing nor filesystem probes.
    if (!ownTask?.scopeKeys.length && parentTasks.length === 0) return undefined
    if (shellTool) {
      if (ownTask !== undefined && ownTask.scopeKeys.length > 0) {
        return `dsh-auto-slim: blocked shell tool "${name}" for scoped child role "${ownTask.role}" (task "${ownTask.id}"): shell execution cannot be limited to the delegated write scope and commands are not filtered. Use the scoped file tools instead.`
      }
      const task = parentTasks[0]
      return `dsh-auto-slim: blocked shell tool "${name}" while a scoped delegation is active (role "${task.role}", task "${task.id}"); shell execution could bypass the delegated write scope. Have the child use scoped file tools, or wait until the task finishes.`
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
        return `dsh-auto-slim: blocked ambiguous ${name} target for a scoped child; cannot confirm a physical path inside its delegated scope.`
      }
      if (parentTasks.length > 0) {
        return `dsh-auto-slim: blocked ambiguous ${name} target while a scoped delegation is active; cannot confirm a physical path outside the delegated scope.`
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
    authorizations.clear()
    identities.clear()
    endedOrder.length = 0
    endedSet.clear()
  }

  return { reserve, reserveWithStatus, claim, resume, lookup, identityOf, activeTaskIdOf, forget, guard, dispose }
}
