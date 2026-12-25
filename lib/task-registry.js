// Task reservation, conflict detection, and ownership tool guard for dsh-auto-slim.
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
// Conflict & guard boundaries:
// - Parallel dispatch coordination happens at reserve()/resume() time: two
//   active delegated tasks with overlapping non-empty scopes are rejected with
//   `SCOPE_CONFLICT`, and identical active inputs are deduped.
// - Runtime file-conflict coordination covers only verified active ordinary
//   `fixer`/`designer` children calling the exact native `write` or `edit`
//   tool with a native `file_path` argument. Broader audit aliases, parent,
//   unrelated, read-only, ended, or identity-inconsistent callers are
//   unchanged, as are `apply_patch`, Shell/terminal tools, and every existing
//   identity check. A remote execution (`exec.host !== undefined`) is excluded
//   before any cwd/path probe.
// - A guarded exact write from an eligible child is denied when its fresh
//   physical target overlaps any OTHER active reservation's declared scope or
//   any other active task's in-memory target lease. The first allowed explicit
//   write records a target lease owned by that active task; the lease only
//   coordinates observed targets (including unscoped/out-of-scope writes) and
//   never expands declared scope, authorization, or permissions. Same-owner
//   repeats are idempotent. Leases are consulted at guard and by write-capable
//   reserve()/resume() and are released on finish/rollback/forget/dispose.
//   Leases are provisional: a lease taken by a guard that a later guard or the
//   host denies remains conservatively until its task releases it.
// - Targets are resolved fresh with the host path resolver (physical identity,
//   Windows case folding, aliases/junctions; never a persistent cache). For
//   relative targets the live `agent.ctx.workingDirectory.get(agent.session)`
//   projection is primary when that service is present, matching the host file
//   tools across workspace-root changes. Fixtures without that service use the
//   validated session header cwd, then the documented fixed delegation cwd only
//   when the header exposes none; a present but unreadable/invalid cwd is never
//   guessed. This synchronous snapshot is not a lock across concurrent cwd
//   relocation, recovery, or symlink retargeting (the existing dispatch scope
//   base has the same limitation). An unresolved, ambiguous, or surrounding-
//   whitespace-padded target is not guessed or normalized: it passes as before
//   and records no lease. This is an honest unsupported boundary; host
//   permissions/sandboxes remain final.
// - Conflict denials keep the scope locks' intent: do not retry before the main
//   orchestrator coordinates, re-read the latest file state before a new manual
//   write, and never rely on replay or owner transfer. Callers may audit
//   completed runs through `inspectScopeCalls()` for advisory findings; those
//   report observed calls only and are not evidence that a write or command
//   ran or changed something.
// - Blocks host messaging tools to a registered plugin child: native
//   `send_message` matches the childId or a known child name/role within the
//   same tree, and `session_send_message` matches a registered childId. A
//   direct parent is redirected to orchestrator childId increments because
//   native messaging bypasses orchestrator configuration/route validation;
//   same-tree sibling, cross-parent, and unknown-sender delivery are denied.
//   A direct child reporting upward to its registered parent is allowed.
//   Unrelated sessions/targets pass.
// - `inspectWorkspaceOccupancy({ parentId, cwd, paths })` is a bounded,
//   read-only snapshot of this same-process registry only. It discloses full
//   metadata { taskId, role, phase: 'reserved' | 'claimed', childId? } only
//   for active reservations of the caller's root that occupy the queried
//   workspace (resolved cwd inside it, or scope/lease overlap with it), plus
//   per requested path the matching scope/lease kinds. Other roots contribute
//   only boolean overlap flags by kind and never IDs, role, or paths. Every
//   requested path is a relative literal (max 16) freshly resolved through the
//   same physical identity as enforcement and must stay inside the workspace;
//   invalid, escaping, or unresolvable paths are reported as such and never
//   matched by guess. It does not mutate reservations, leases, or caches, and
//   an empty result says nothing about shell, other processes, remote hosts,
//   or any writer outside this registry.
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
// - Optional `requestId` on `reserve()` marks a trusted direct request. Its
//   active key is that request identity, not the prompt digest, so distinct
//   trusted calls with identical payloads do not coalesce. Calls without a
//   trusted request id keep the original prompt-digest/scope dedup. Scope and
//   write-lease conflict checks are independent and always still apply.

import { createHash } from 'node:crypto'
import {
  displayPath,
  isSameOrDescendant,
  makeCwd,
  overlaps,
  resolvePhysicalPath,
} from './path-identity.js'
import { codedError as registryError, isNonArrayObject, isNonBlankString, temperatureOf } from './runtime-contract.js'
import { isPathWriteToolName, isShellToolName } from './tool-names.js'

/** Upper bound on retained finished child ownerships for continuation. */
export const MAX_ENDED_TASKS = 1024

/** Upper bound on entries accepted into a caller-supplied path-resolution cache. */
export const MAX_RESOLVED_CACHE_ENTRIES = 4096

/** Upper bound on remembered denied-write notices (attempt/file/blocking owner). */
export const MAX_CONFLICT_NOTICES = 1024

/** Upper bound on requested relative literal paths in one occupancy query. */
export const MAX_OCCUPANCY_PATHS = 16

/** Upper bound on disclosed same-root active reservations per occupancy query. */
export const MAX_OCCUPANCY_RESERVATIONS = 32

/** Upper bound on own scope/lease matches returned for one requested path. */
export const MAX_OCCUPANCY_MATCHES_PER_PATH = 32

/** Upper bound, in UTF-16 code units, on returned reservation id/role text. */
export const MAX_OCCUPANCY_TEXT_LENGTH = 128

/** The only visibility scope of an occupancy result: this process's registry. */
export const OCCUPANCY_VISIBILITY = 'same-process-registry-only'

const OCCUPANCY_CAPS = Object.freeze({
  maxPaths: MAX_OCCUPANCY_PATHS,
  maxReservations: MAX_OCCUPANCY_RESERVATIONS,
  maxMatchesPerPath: MAX_OCCUPANCY_MATCHES_PER_PATH,
  maxTextLength: MAX_OCCUPANCY_TEXT_LENGTH,
})

const FINISH_STATUSES = new Set(['completed', 'aborted', 'failed'])
const RUNTIME_WRITE_ROLES = new Set(['fixer', 'designer'])
const RUNTIME_WRITE_TOOL_NAMES = new Set(['write', 'edit'])

function isRuntimeWriteRole(role) {
  return RUNTIME_WRITE_ROLES.has(role)
}

/** Accept only non-blank, unpadded relative literal paths (no absolute/traversal form). */
function isRelativeLiteralOccupancyPath(value) {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value !== value.trim() || value.includes('\0')) return false
  if (value.startsWith('/') || value.startsWith('\\')) return false
  return !/^[A-Za-z]:/.test(value)
}

/** Bound returned identifier/role text; reports whether the value was clipped. */
function boundOccupancyText(value) {
  if (value.length <= MAX_OCCUPANCY_TEXT_LENGTH) return { text: value, clipped: false }
  return { text: `${value.slice(0, MAX_OCCUPANCY_TEXT_LENGTH - 1)}…`, clipped: true }
}

const SEND_MESSAGE_TARGET_KEYS = ['agent', 'subagent_id', 'agent_id']

/** Drop duplicate and nested scope entries; deterministic order. */
function pruneScopeKeys(keys) {
  const unique = [...new Set(keys)].sort()
  return unique.filter(key => !unique.some(other => other !== key && isSameOrDescendant(key, other)))
}

function copyOwnership(childId, parentId, role, selection, taskId, rawTemperature) {
  const temperature = temperatureOf(rawTemperature)
  return Object.freeze({
    childId,
    parentId,
    role,
    selection: Object.freeze({ ...selection }),
    ...(temperature === undefined ? {} : { temperature }),
    taskId,
  })
}

function copyIdentity(taskId, stage) {
  return Object.freeze(stage === undefined ? { taskId } : { taskId, stage })
}

/**
 * Read the session header cwd for compatibility when no live workingDirectory
 * service is mounted. Returns undefined only when the header exposes no cwd at
 * all; null marks an unreadable/malformed header so callers do not guess.
 */
function agentHeaderCwdOf(agent) {
  try {
    const session = agent?.session
    if (session === null || typeof session !== 'object') return undefined
    const header = session.header
    if (header === undefined) return undefined
    if (header === null || typeof header !== 'object') return null
    const raw = header.cwd
    return raw === undefined ? undefined : raw
  } catch {
    return null
  }
}

/**
 * Read the host's committed projected working directory without filesystem
 * I/O when the scoped service is present. A present service that is unreadable,
 * throws, or returns an invalid cwd is authoritative (present with no cwd):
 * callers must not replace it with a header or fixed-cwd guess.
 */
function liveWorkingDirectoryCwdOf(agent) {
  let service
  try {
    service = agent?.ctx?.workingDirectory
  } catch {
    return { present: true, cwd: undefined }
  }
  if (service === undefined || service === null) return { present: false, cwd: undefined }
  try {
    if (typeof service.get !== 'function') return { present: true, cwd: undefined }
    const live = service.get(agent.session)
    if (typeof live !== 'string' || live.trim().length === 0) return { present: true, cwd: undefined }
    return { present: true, cwd: makeCwd(live) }
  } catch {
    return { present: true, cwd: undefined }
  }
}

function agentIdOf(agent) {
  if (agent === null || typeof agent !== 'object') return undefined
  try {
    if (isNonBlankString(agent.id)) return agent.id
  } catch {
    // fall through to session id
  }
  try {
    if (isNonBlankString(agent.session?.id)) return agent.session.id
  } catch {
    // unavailable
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
  if (!isNonArrayObject(args)) return undefined
  for (const key of ['file_path', 'filePath', 'path', 'file', 'target']) {
    if (typeof args[key] === 'string') return args[key]
  }
  return undefined
}

function parsePatchPaths(input, cwd, resolve) {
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
    const resolved = resolve(rawPath)
    if (resolved === undefined) ambiguous = true
    else keys.push(resolved.key)
  }
  if (keys.length === 0) return { ambiguous: true, keys: [] }
  return { ambiguous, keys }
}

function parseWriteTargets(name, args, cwd, resolve) {
  if (name === 'apply_patch') {
    if (!isNonArrayObject(args) || typeof args.input !== 'string' || args.input.trim().length === 0) {
      return { ambiguous: true, keys: [] }
    }
    return parsePatchPaths(args.input, cwd, resolve)
  }
  const raw = firstPathArgument(args)
  if (typeof raw !== 'string') return { ambiguous: true, keys: [] }
  const resolved = resolve(raw)
  if (resolved === undefined) return { ambiguous: true, keys: [] }
  return { ambiguous: false, keys: [resolved.key] }
}

/** Accept already-parsed argument objects or raw JSON strings from tool/call events. */
function parseToolArguments(value) {
  if (isNonArrayObject(value)) return value
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    return isNonArrayObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Evaluate observed child tool calls against a declared scope without blocking
 * execution. Returns only structured advisory findings when a non-empty scope
 * was declared: observed write-tool targets outside the scope, unparseable or
 * ambiguous write targets, and shell/terminal calls that cannot be checked
 * against path boundaries. These findings describe observed calls only; they
 * do not confirm that a file was written or a command succeeded.
 *
 * @param {readonly string[]} scopeKeys - normalized physical scope keys.
 * @param {string | undefined} rawCwd - working directory for relative targets.
 * @param {readonly { name: string, arguments?: unknown }[]} calls - observed tool/call payloads.
 * @param {Map<string, { style: string, path: string, key: string } | undefined>} [resolvedCache]
 *   Optional caller-owned resolution memo. Entries are keyed by normalized cwd
 *   and raw target, may store an undefined resolver result, and are inserted
 *   only while the Map is below MAX_RESOLVED_CACHE_ENTRIES.
 * @returns {{ outOfScopePaths: string[], ambiguousWriteTools: string[], shellTools: string[] } | undefined}
 */
export function inspectScopeCalls(scopeKeys, rawCwd, calls, resolvedCache) {
  if (!Array.isArray(scopeKeys) || scopeKeys.length === 0) return undefined
  if (!Array.isArray(calls) || calls.length === 0) return undefined
  const cwd = makeCwd(rawCwd)
  const sharedCache = resolvedCache instanceof Map ? resolvedCache : undefined
  // Keys include the normalized cwd so accidental reuse of one Map across
  // working directories cannot alias identities. A caller may safely share a
  // Map only within a fixed observation lifetime; without one, this memo lives
  // only for the current synchronous call. These are read-only audit lookups:
  // only advisory findings are derived from them, and using the cache never
  // writes, blocks, or authorizes a write.
  const cachePrefix = `${cwd === undefined ? 'no-cwd' : cwd.key}\0`
  const resolvedInBatch = new Map()
  const resolveInBatch = raw => {
    if (resolvedInBatch.has(raw)) return resolvedInBatch.get(raw)
    const cacheKey = `${cachePrefix}${raw}`
    let resolved
    if (sharedCache !== undefined && sharedCache.has(cacheKey)) {
      resolved = sharedCache.get(cacheKey)
    } else {
      resolved = resolvePhysicalPath(raw, cwd)
      // At capacity, stop inserting into the caller's Map; the local memo
      // still deduplicates this invocation's remaining targets.
      if (sharedCache !== undefined && sharedCache.size < MAX_RESOLVED_CACHE_ENTRIES) {
        sharedCache.set(cacheKey, resolved)
      }
    }
    resolvedInBatch.set(raw, resolved)
    return resolved
  }
  const outOfScope = new Set()
  const ambiguous = new Set()
  const shells = new Set()
  for (const call of calls) {
    if (!isNonArrayObject(call)) continue
    const name = typeof call.name === 'string' ? call.name : ''
    if (name === '') continue
    if (isShellToolName(name)) {
      shells.add(name)
      continue
    }
    if (!isPathWriteToolName(name)) continue
    const targets = parseWriteTargets(name, parseToolArguments(call.arguments), cwd, resolveInBatch)
    if (targets.ambiguous) {
      ambiguous.add(name)
      continue
    }
    for (const key of targets.keys) {
      if (!scopeKeys.some(scopeKey => isSameOrDescendant(key, scopeKey))) {
        outOfScope.add(displayPath(key))
      }
    }
  }
  if (outOfScope.size === 0 && ambiguous.size === 0 && shells.size === 0) return undefined
  return {
    outOfScopePaths: [...outOfScope].sort(),
    ambiguousWriteTools: [...ambiguous].sort(),
    shellTools: [...shells].sort(),
  }
}

/**
 * Create one in-memory task registry and its ToolGuard.
 *
 * @returns {{
 *   reserve: (options: {parentId: string, role: string, prompt: string, scope: string[], cwd: string, logicalTaskId?: string, stage?: string, requestId?: string}) => {id: string, finish: (status: 'completed'|'aborted'|'failed') => boolean, logicalTaskId: string, stage?: string, scopeKeys: readonly string[]},
 *   reserveWithStatus: (options: object) => {created: boolean, handle: object},
 *   claim: (childId: string, options: {parentId: string, role: string, selection: object, taskId: string}) => Readonly<{childId: string, parentId: string, role: string, selection: object, taskId: string}>,
 *   lookup: (childId: string) => Readonly<{childId: string, parentId: string, role: string, selection: object, taskId: string}> | undefined,
 *   identityOf: (childId: string) => Readonly<{taskId: string, stage?: string}> | undefined,
 *   activeTaskIdOf: (childId: string) => string | undefined,
 *   inspectWorkspaceOccupancy: (options: {parentId: string, cwd: string, paths: string[]}) => {visibility: 'same-process-registry-only', complete: boolean, truncated: boolean, caps: {maxPaths: number, maxReservations: number, maxMatchesPerPath: number, maxTextLength: number}, reservations: object[], paths: object[]},
 *   resume: (childId: string, options: {parentId: string, role: string, prompt: string, scope?: string[], selection?: object}) => {id: string, finish: (status: 'completed'|'aborted'|'failed') => boolean, rollback: () => boolean, logicalTaskId: string, stage?: string, scopeKeys: readonly string[]},
 *   forget: (childId: string) => boolean,
 *   guard: (execution: Readonly<object>, onConflict?: (notice: object) => void) => string | undefined,
 *   dispose: () => void,
 * }}
 */
export function createTaskRegistry() {
  let disposed = false
  let nextId = 1
  const tasks = new Map()
  const activeTasks = new Set()
  const activeByTaskKey = new Map()
  const claims = new Map()
  const aliasesByChild = new Map()
  /** Active task id -> Set of physical target keys leased by allowed writes. */
  const leases = new Map()
  /** Bounded FIFO dedup of emitted denied-write notices (insertion order). */
  const conflictNotices = new Map()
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
    leases.delete(record.id)
    if (record.taskKey !== undefined && activeByTaskKey.get(record.taskKey) === record) {
      activeByTaskKey.delete(record.taskKey)
    }
  }

  function activeTaskForClaim(childId) {
    const ownership = claims.get(childId)
    if (ownership === undefined) return undefined
    const record = tasks.get(ownership.taskId)
    return record !== undefined && record.active ? record : undefined
  }

  function assertScopeAvailable(scopeKeys, label, role) {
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
    // Runtime target leases coordinate observed writes even when they land
    // outside the owner's declared scope. They are conflict bookkeeping, never
    // scope or permission expansion. Only write-capable reservations consult
    // them so read-only reservations keep their scope-only semantics.
    if (!isRuntimeWriteRole(role)) return
    for (const [ownerTaskId, leaseKeys] of leases) {
      const owner = tasks.get(ownerTaskId)
      if (owner === undefined || !owner.active || owner.finished) continue
      for (const scopeKey of scopeKeys) {
        for (const leaseKey of leaseKeys) {
          if (overlaps(scopeKey, leaseKey)) {
            throw registryError(
              'SCOPE_CONFLICT',
              `${label}: write scope overlaps an active write target lease at ${displayPath(leaseKey)} held by active task "${owner.id}" (role "${owner.role}")`,
            )
          }
        }
      }
    }
  }

  function collectAliases(input) {
    const names = []
    const add = (value) => {
      if (isNonBlankString(value)) names.push(value.trim())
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
    if (!isNonArrayObject(input)) throw new TypeError('taskRegistry.reserve: options must be an object')
    const { parentId, role, prompt, scope, cwd: rawCwd } = input
    if (!isNonBlankString(parentId)) throw new TypeError('taskRegistry.reserve: parentId must be a non-empty string')
    if (!isNonBlankString(role)) throw new TypeError('taskRegistry.reserve: role must be a non-empty string')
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
    let requestId
    if (input.requestId !== undefined) {
      if (typeof input.requestId !== 'string' || input.requestId.trim().length === 0
        || input.requestId.trim() !== input.requestId) {
        throw new TypeError('taskRegistry.reserve: requestId must be a non-empty string without surrounding whitespace')
      }
      requestId = input.requestId
    }
    const inputScope = scope === undefined ? [] : scope
    if (!Array.isArray(inputScope)) throw new TypeError('taskRegistry.reserve: scope must be an array of paths')
    const cwd = makeCwd(rawCwd)
    if (cwd === undefined) {
      throw new TypeError('taskRegistry.reserve: cwd must be an absolute Windows or POSIX path')
    }
    const rawScopeKeys = []
    const resolvedEntries = new Set()
    for (const entry of inputScope) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new TypeError('taskRegistry.reserve: scope entries must be non-empty strings')
      }
      if (resolvedEntries.has(entry)) continue
      resolvedEntries.add(entry)
      const resolved = resolvePhysicalPath(entry, cwd)
      if (resolved === undefined) {
        throw new TypeError('taskRegistry.reserve: scope path is ambiguous or invalid')
      }
      rawScopeKeys.push(resolved.key)
    }
    const scopeKeys = pruneScopeKeys(rawScopeKeys)
    const digest = createHash('sha256').update(prompt, 'utf8').digest('hex')
    const taskKey = requestId === undefined
      ? JSON.stringify([parentId, role, digest, cwd.key, scopeKeys])
      : JSON.stringify(['request', parentId, requestId])
    const existing = activeByTaskKey.get(taskKey)
    if (existing !== undefined) return { created: false, handle: existing.handle }

    assertScopeAvailable(scopeKeys, 'taskRegistry.reserve', role)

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
    return { created: true, handle: record.handle }
  }

  function reserve(input) {
    return reserveWithStatus(input).handle
  }

  function claim(childId, input) {
    if (disposed) throw registryError('DISPOSED', 'taskRegistry.claim: registry is disposed')
    if (!isNonBlankString(childId)) throw new TypeError('taskRegistry.claim: childId must be a non-empty string')
    if (!isNonArrayObject(input)) throw new TypeError('taskRegistry.claim: options must be an object')
    const { parentId, role, selection, taskId } = input
    if (!isNonBlankString(parentId)) throw new TypeError('taskRegistry.claim: parentId must be a non-empty string')
    if (!isNonBlankString(role)) throw new TypeError('taskRegistry.claim: role must be a non-empty string')
    if (!isNonBlankString(taskId)) throw new TypeError('taskRegistry.claim: taskId must be a non-empty string')
    if (!isNonArrayObject(selection)) throw new TypeError('taskRegistry.claim: selection must be an object')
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
    const ownership = copyOwnership(childId, parentId, role, selection, taskId, input.temperature)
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
    if (!isNonBlankString(childId)) throw new TypeError('taskRegistry.resume: childId must be a non-empty string')
    if (!isNonArrayObject(input)) throw new TypeError('taskRegistry.resume: options must be an object')
    const { parentId, role, prompt, scope, selection } = input
    if (!isNonBlankString(parentId)) throw new TypeError('taskRegistry.resume: parentId must be a non-empty string')
    if (!isNonBlankString(role)) throw new TypeError('taskRegistry.resume: role must be a non-empty string')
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
      if (!isNonArrayObject(selection)) throw new TypeError('taskRegistry.resume: selection must be an object when supplied')
      nextSelection = selection
    }

    const cwd = authorization.cwd
    let scopeKeys
    if (scope === undefined || (Array.isArray(scope) && scope.length === 0)) {
      scopeKeys = [...authorization.scopeKeys]
    } else {
      if (!Array.isArray(scope)) throw new TypeError('taskRegistry.resume: scope must be an array of paths')
      const requested = []
      const resolvedEntries = new Set()
      for (const entry of scope) {
        if (typeof entry !== 'string' || entry.trim().length === 0) {
          throw new TypeError('taskRegistry.resume: scope entries must be non-empty strings')
        }
        if (resolvedEntries.has(entry)) continue
        resolvedEntries.add(entry)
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
    assertScopeAvailable(scopeKeys, 'taskRegistry.resume', role)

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
    const nextOwnership = copyOwnership(childId, parentId, role, nextSelection, record.id, input.temperature)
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
    while (isNonBlankString(current) && !seen.has(current)) {
      seen.add(current)
      const owner = claims.get(current)
      if (owner === undefined) return current
      current = owner.parentId
    }
    return current
  }

  /**
   * Bounded, read-only snapshot of this same-process registry only.
   *
   * Full reservation metadata is disclosed only for active reservations that
   * share the caller's claim-tree root and occupy the queried workspace: the
   * task cwd resolves inside it, or a declared scope key / held target lease
   * overlaps it. Another root is never named: for each requested path only
   * booleans by kind tell whether any other-root scope or lease overlaps it.
   * Requested paths are resolved fresh through the same physical identity as
   * guard enforcement and must stay inside the queried workspace; invalid,
   * escaping, or unresolvable paths get a non-'checked' status and no matches.
   * This reads reservations and leases only: it mutates no state or cache,
   * runs no inference/tool/git/remote lookup, and an empty result does not
   * cover shell, other-process, or any non-registry writer. Callers must treat
   * only status 'checked' (with truncated false and complete true) as an
   * evaluated answer, and must not read a truncated list as complete.
   *
   * @param {{parentId: string, cwd: string, paths: string[]}} input
   * @returns {{
   *   visibility: 'same-process-registry-only',
   *   complete: boolean,
   *   truncated: boolean,
   *   caps: {maxPaths: number, maxReservations: number, maxMatchesPerPath: number, maxTextLength: number},
   *   reservations: {taskId: string, role: string, phase: 'reserved'|'claimed', childId?: string}[],
   *   paths: {
   *     path: string,
   *     status: 'checked'|'invalid-path'|'outside-workspace'|'unresolvable',
   *     matches: {owner: 'own', kind: 'scope'|'lease', taskId: string, role: string, phase: 'reserved'|'claimed', childId?: string}[],
   *     otherRootOverlap: {scope: boolean, lease: boolean}|null,
   *     truncated: boolean,
   *   }[],
   * }} Throws TypeError on malformed options, a non-absolute cwd, or more than
   *   MAX_OCCUPANCY_PATHS paths; throws coded DISPOSED after dispose and
   *   coded WORKSPACE_UNRESOLVED when the workspace cwd cannot be confirmed.
   */
  function inspectWorkspaceOccupancy(input) {
    if (disposed) throw registryError('DISPOSED', 'taskRegistry.inspectWorkspaceOccupancy: registry is disposed')
    if (!isNonArrayObject(input)) throw new TypeError('taskRegistry.inspectWorkspaceOccupancy: options must be an object')
    const { parentId, cwd: rawCwd, paths } = input
    if (!isNonBlankString(parentId)) throw new TypeError('taskRegistry.inspectWorkspaceOccupancy: parentId must be a non-empty string')
    const cwd = makeCwd(rawCwd)
    if (cwd === undefined) throw new TypeError('taskRegistry.inspectWorkspaceOccupancy: cwd must be an absolute Windows or POSIX path')
    if (!Array.isArray(paths)) throw new TypeError('taskRegistry.inspectWorkspaceOccupancy: paths must be an array of relative literal paths')
    if (paths.length > MAX_OCCUPANCY_PATHS) {
      throw new TypeError(`taskRegistry.inspectWorkspaceOccupancy: paths must contain at most ${MAX_OCCUPANCY_PATHS} entries`)
    }
    for (const path of paths) {
      if (typeof path !== 'string') throw new TypeError('taskRegistry.inspectWorkspaceOccupancy: paths entries must be strings')
    }
    const resolvedWorkspace = resolvePhysicalPath(cwd.path, cwd)
    if (resolvedWorkspace === undefined) {
      throw registryError('WORKSPACE_UNRESOLVED', 'taskRegistry.inspectWorkspaceOccupancy: the workspace cwd cannot be confirmed on this filesystem')
    }
    const workspace = resolvedWorkspace.key

    let truncated = false
    const clipText = value => {
      const bounded = boundOccupancyText(value)
      if (bounded.clipped) truncated = true
      return bounded.text
    }
    const reservationMeta = record => {
      const phase = record.childId === undefined ? 'reserved' : 'claimed'
      return {
        taskId: clipText(record.logicalTaskId),
        ...(record.id === record.logicalTaskId ? {} : { reservationId: clipText(record.id) }),
        role: clipText(record.role),
        phase,
        ...(record.childId === undefined ? {} : { childId: clipText(record.childId) }),
      }
    }

    const callerRoot = treeRootOf(parentId)
    const entries = []
    for (const record of activeTasks) {
      if (!record.active || record.finished) continue
      entries.push({ record, own: treeRootOf(record.parentId) === callerRoot })
    }

    // Query-local memo of the physically resolved task cwd; never stored in the registry.
    const taskCwdKeys = new Map()
    const taskCwdKey = record => {
      if (taskCwdKeys.has(record.cwd.key)) return taskCwdKeys.get(record.cwd.key)
      const resolved = resolvePhysicalPath(record.cwd.path, record.cwd)
      const key = resolved === undefined ? undefined : resolved.key
      taskCwdKeys.set(record.cwd.key, key)
      return key
    }
    const occupiesWorkspace = record => {
      const taskCwd = taskCwdKey(record)
      if (taskCwd !== undefined && isSameOrDescendant(taskCwd, workspace)) return true
      if (record.scopeKeys.some(key => overlaps(key, workspace))) return true
      const held = leases.get(record.id)
      if (held !== undefined) {
        for (const key of held) {
          if (overlaps(key, workspace)) return true
        }
      }
      return false
    }

    const reservations = []
    for (const { record, own } of entries) {
      if (!own || !occupiesWorkspace(record)) continue
      if (reservations.length >= MAX_OCCUPANCY_RESERVATIONS) {
        truncated = true
        break
      }
      reservations.push(reservationMeta(record))
    }

    const pathResults = []
    for (const rawPath of paths) {
      if (!isRelativeLiteralOccupancyPath(rawPath)) {
        pathResults.push({ path: rawPath, status: 'invalid-path', matches: [], otherRootOverlap: null, truncated: false })
        continue
      }
      const resolved = resolvePhysicalPath(rawPath, cwd)
      if (resolved === undefined) {
        pathResults.push({ path: rawPath, status: 'unresolvable', matches: [], otherRootOverlap: null, truncated: false })
        continue
      }
      if (!isSameOrDescendant(resolved.key, workspace)) {
        pathResults.push({ path: rawPath, status: 'outside-workspace', matches: [], otherRootOverlap: null, truncated: false })
        continue
      }
      const matches = []
      let ownTruncated = false
      let otherScope = false
      let otherLease = false
      for (const { record, own } of entries) {
        const scopeHit = record.scopeKeys.some(key => overlaps(resolved.key, key))
        let leaseHit = false
        const held = leases.get(record.id)
        if (held !== undefined) {
          for (const key of held) {
            if (overlaps(resolved.key, key)) {
              leaseHit = true
              break
            }
          }
        }
        if (!scopeHit && !leaseHit) continue
        if (!own) {
          if (scopeHit) otherScope = true
          if (leaseHit) otherLease = true
          continue
        }
        for (const kind of ['scope', 'lease']) {
          if ((kind === 'scope' && !scopeHit) || (kind === 'lease' && !leaseHit)) continue
          if (matches.length >= MAX_OCCUPANCY_MATCHES_PER_PATH) {
            ownTruncated = true
            continue
          }
          matches.push({ owner: 'own', kind, ...reservationMeta(record) })
        }
      }
      if (ownTruncated) truncated = true
      pathResults.push({
        path: rawPath,
        status: 'checked',
        matches,
        otherRootOverlap: { scope: otherScope, lease: otherLease },
        truncated: ownTruncated,
      })
    }

    return {
      visibility: OCCUPANCY_VISIBILITY,
      complete: !truncated && pathResults.every(result => result.status === 'checked'),
      truncated,
      caps: OCCUPANCY_CAPS,
      reservations,
      paths: pathResults,
    }
  }

  function sameTreeWithAgent(senderId, agent, ownership) {
    if (!isNonBlankString(senderId)) return false
    const targetRoot = treeRootOf(ownership.childId)
    if (treeRootOf(senderId) === targetRoot) return true
    // An unclaimed same-tree sibling (for example a native subagent under the
    // same creator) is still related through its recorded parentSession.
    try {
      const headerParent = agent?.session?.header?.parentSession
      if (isNonBlankString(headerParent) && treeRootOf(headerParent) === targetRoot) return true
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
      if (isNonBlankString(ownership.role)
        && (target === ownership.role || last === ownership.role || segments.includes(ownership.role))) {
        return ownership
      }
    }
    return undefined
  }

  function guardMessageTool(toolName, args, agent, senderId) {
    if (!isNonArrayObject(args)) return undefined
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
      return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}" (registered role "${targetOwnership.role}"): it was dispatched by dsh-auto-slim, and ${label} would bypass orchestrator configuration/route validation. For incremental continuation in the same child session, call the orchestrator entry visible and verified for this turn (the native orchestrator tool, or tools.orchestrator inside run_code when that is the verified PTC entry) with role "${targetOwnership.role}", childId "${targetOwnership.childId}", a non-empty prompt, and explicit intent "append" if the child is running, or "continue" if it is an eligible idle child. Do not guess its state: if unknown omit intent, and follow a state-mismatch field/nextAction. This denial sent nothing and does not resend automatically.`
    }
    return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}": it is registered to parent "${targetOwnership.parentId}" by dsh-auto-slim, but sender "${senderId ?? 'unknown'}" is not a verified direct parent; same-tree non-parent and cross-parent delivery are blocked. Use the orchestrator tool with childId "${targetOwnership.childId}" from the authorized parent session for continuation.`
  }

  function findWriteBlocker(ownRecord, targetKey) {
    for (const other of activeTasks) {
      if (other === ownRecord || other.id === ownRecord.id || !other.active || other.finished) continue
      for (const scopeKey of other.scopeKeys) {
        if (overlaps(targetKey, scopeKey)) return other
      }
      const held = leases.get(other.id)
      if (held !== undefined) {
        for (const leaseKey of held) {
          if (overlaps(targetKey, leaseKey)) return other
        }
      }
    }
    return undefined
  }

  function rememberConflictNotice(dedupKey) {
    if (conflictNotices.has(dedupKey)) return false
    conflictNotices.set(dedupKey, true)
    while (conflictNotices.size > MAX_CONFLICT_NOTICES) {
      const oldest = conflictNotices.keys().next().value
      conflictNotices.delete(oldest)
    }
    return true
  }

  function denyWriteConflict(ownership, record, blocker, targetKey, toolName, onConflict) {
    const sameParent = blocker.parentId === ownership.parentId
    const ownerChildId = isNonBlankString(blocker.childId) ? blocker.childId : undefined
    const target = displayPath(targetKey)
    let denial
    if (sameParent) {
      const ownerLabel = ownerChildId === undefined
        ? `active task "${blocker.id}" (role "${blocker.role}")`
        : `child "${ownerChildId}" (task "${blocker.id}", role "${blocker.role}")`
      denial = `dsh-auto-slim: blocked ${toolName} write to ${target}: target overlaps ${ownerLabel} under the same parent. Do not retry this write before the main orchestrator coordinates the overlap; re-read the latest file state before any new manual write. No replay or owner transfer.`
    } else {
      // Cross-parent notices and denial text omit every owner identity field
      // (task id, child id, role, parent id) and only state the relationship.
      denial = `dsh-auto-slim: blocked ${toolName} write to ${target}: target overlaps another active task from a different parent. Do not retry this write before the main orchestrator coordinates the overlap; re-read the latest file state before any new manual write. No replay or owner transfer.`
    }
    if (typeof onConflict === 'function') {
      const dedupKey = JSON.stringify([record.id, targetKey, blocker.id])
      if (rememberConflictNotice(dedupKey)) {
        const notice = {
          parentId: ownership.parentId,
          childId: ownership.childId,
          role: ownership.role,
          taskId: ownership.taskId,
          ...(sameParent ? { ownerTaskId: blocker.id } : {}),
          ...(sameParent && ownerChildId !== undefined ? { ownerChildId } : {}),
          path: target,
          tool: toolName,
        }
        try {
          onConflict(notice)
        } catch {
          // A notice observer must never turn a conflict denial into a throw.
        }
      }
    }
    return denial
  }

  function coordinateRuntimeWrite(exec, agent, name, ownership, onConflict) {
    if (!isRuntimeWriteRole(ownership.role)) return undefined
    // Remote executions are a different filesystem: never probe or lease here.
    if (exec.host !== undefined) return undefined
    const record = activeTaskForClaim(ownership.childId)
    if (record === undefined || !record.active || record.finished) return undefined
    if (record.childId !== ownership.childId || record.parentId !== ownership.parentId
      || record.role !== ownership.role || !isRuntimeWriteRole(record.role)) {
      return undefined
    }
    const args = isNonArrayObject(exec.arguments) ? exec.arguments : undefined
    if (args === undefined) return undefined
    // Only the native exact edit/write file_path argument participates. Other
    // audit aliases and surrounding-whitespace variants are not normalized.
    const raw = args.file_path
    if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) return undefined
    // Relative targets prefer the live host workingDirectory projection (the
    // same committed cwd file tools use after workspace-root/change). Only
    // without that service fall back to validated session header cwd, and then
    // to the documented fixed delegation cwd when the header exposes none. A
    // present but unreadable/invalid service or header is never guessed around:
    // only targets the resolver can confirm without a cwd (for example Windows
    // drive/UNC absolute paths) may still resolve; the rest stay unsupported and
    // record no lease. This is a synchronous snapshot, not a lock across
    // concurrent cwd relocation, recovery, or symlink retargeting.
    const live = liveWorkingDirectoryCwdOf(agent)
    let cwd
    if (live.present) {
      cwd = live.cwd
    } else {
      const headerCwd = agentHeaderCwdOf(agent)
      cwd = headerCwd === undefined
        ? record.cwd
        : typeof headerCwd === 'string' && headerCwd.trim().length > 0
          ? makeCwd(headerCwd)
          : undefined
    }
    const resolved = resolvePhysicalPath(raw, cwd)
    if (resolved === undefined) return undefined
    const targetKey = resolved.key
    const blocker = findWriteBlocker(record, targetKey)
    if (blocker !== undefined) {
      return denyWriteConflict(ownership, record, blocker, targetKey, name, onConflict)
    }
    // Allowed recognized write: take a provisional per-task target lease. It
    // is coordination bookkeeping only and grants no scope or permission.
    let held = leases.get(record.id)
    if (held === undefined) {
      held = new Set()
      leases.set(record.id, held)
    }
    held.add(targetKey)
    return undefined
  }

  function guardUnchecked(exec, onConflict) {
    if (disposed || exec === null || typeof exec !== 'object') return undefined
    const name = typeof exec.name === 'string' ? exec.name : ''
    const args = isNonArrayObject(exec.arguments) ? exec.arguments : undefined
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
    const pathTool = isPathWriteToolName(name)
    const shellTool = isShellToolName(name)
    if (!pathTool && !shellTool) return undefined

    const ownership = claims.get(agentId)
    if (ownership !== undefined && !claimMatchesHeader(agent, ownership)) {
      return `dsh-auto-slim: blocked ${name}: the session parentSession for agent "${agentId}" does not match its registered parent "${ownership.parentId}"; identity claim is inconsistent.`
    }
    if (ownership === undefined || !pathTool || shellTool || !RUNTIME_WRITE_TOOL_NAMES.has(name)) {
      return undefined
    }
    // Runtime coordination covers only verified active fixer/designer exact
    // native edit/write calls. Host permissions remain authoritative.
    return coordinateRuntimeWrite(exec, agent, name, ownership, onConflict)
  }

  /**
   * ToolGuard-compatible monotonic guard (synchronous, never throws).
   * Returns a denial reason string or undefined to abstain. The optional
   * second argument receives bounded structured conflict notices; function
   * length stays 1 so the host ToolGuard signature is unchanged.
   */
  function guard(exec, onConflict = undefined) {
    if (disposed) return undefined
    try {
      return guardUnchecked(exec, typeof onConflict === 'function' ? onConflict : undefined)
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
    activeByTaskKey.clear()
    claims.clear()
    aliasesByChild.clear()
    leases.clear()
    conflictNotices.clear()
    authorizations.clear()
    identities.clear()
    endedOrder.length = 0
    endedSet.clear()
  }

  return { reserve, reserveWithStatus, claim, resume, lookup, identityOf, activeTaskIdOf, inspectWorkspaceOccupancy, forget, guard, dispose }
}
