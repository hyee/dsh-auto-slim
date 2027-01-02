
import { createHash } from 'node:crypto'
import {
  displayPath,
  isSameOrDescendant,
  makeCwd,
  overlaps,
  resolvePhysicalPath,
} from './path-identity.js'
import { serviceOf } from './ptc-surface.js'
import { codedError as registryError, isNonArrayObject, isNonBlankString, temperatureOf } from './runtime-contract.js'
import { characterEnd } from './text-boundary.js'
import {
  CODE_EXEC_TOOL_NAMES,
  SLIM_AUTO_FEEDBACK_TOOL_NAME,
  SLIM_AUTO_ORCHESTRATOR_TOOL_NAME,
  isPathWriteToolName,
  isShellToolName,
} from './tool-names.js'

export const MAX_RESOLVED_CACHE_ENTRIES = 4096

export const MAX_CONFLICT_NOTICES = 1024

export const MAX_OCCUPANCY_PATHS = 16

export const MAX_OCCUPANCY_RESERVATIONS = 32

export const MAX_OCCUPANCY_MATCHES_PER_PATH = 32

export const MAX_OCCUPANCY_TEXT_LENGTH = 128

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
const CORDIS_ROOT = Symbol.for('cordis.root')
const detachedWritesByRoot = globalThis[Symbol.for('dsh-auto-slim.detached-writes')] ??= new WeakMap()
const MAX_DETACHED_WRITERS = 64
const MAX_DETACHED_OVERFLOW_IDS = 4096
const MAX_DETACHED_ID_LENGTH = 256
const MAX_DETACHED_PATHS = 64
const MAX_DETACHED_PATH_LENGTH = 4096
const WRITES_UNRECONCILED = 'dsh-auto-slim: managed writes are blocked by unconfirmed writes from a previous plugin generation. Confirm the old writers have stopped and cleanly restart the Host.'

function isRuntimeWriteRole(role) {
  return RUNTIME_WRITE_ROLES.has(role)
}

function detachedWriterKey(childId) {
  return createHash('sha256').update(childId, 'utf16le').digest('hex')
}

function snapshotKeys(keys = []) {
  if ((keys.size ?? keys.length) > MAX_DETACHED_PATHS) return undefined
  const snapshot = [...keys]
  if (snapshot.every(key => key.length <= MAX_DETACHED_PATH_LENGTH)) return snapshot
}

function isRelativeLiteralOccupancyPath(value) {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value !== value.trim() || value.includes('\0')) return false
  if (value.startsWith('/') || value.startsWith('\\')) return false
  return !/^[A-Za-z]:/.test(value)
}

function boundOccupancyText(value) {
  // Use the last slot for the ellipsis only if another character follows it.
  const end = characterEnd(value, MAX_OCCUPANCY_TEXT_LENGTH - 1)
  const clipped = characterEnd(value, 1, end) < value.length
  return { text: clipped ? `${value.slice(0, end)}…` : value, clipped }
}

const SEND_MESSAGE_TARGET_KEYS = ['agent', 'subagent_id', 'agent_id']

export function pruneScopeKeys(keys) {
  const unique = [...new Set(keys)].sort()
  return unique.filter(key => !unique.some(other => other !== key && isSameOrDescendant(key, other)))
}

function copyOwnership(childId, parentId, role, selection, taskId, rawTemperature, { permissionKey, permissionConfig, inheritedModel }) {
  const temperature = temperatureOf(rawTemperature)
  const ownership = {
    childId,
    parentId,
    role,
    selection: Object.freeze({ ...selection }),
    ...(temperature === undefined ? {} : { temperature }),
    taskId,
  }
  if (permissionKey !== undefined) Object.defineProperty(ownership, 'permissionKey', { value: permissionKey })
  if (permissionConfig !== undefined) Object.defineProperty(ownership, 'permissionConfig', { value: permissionConfig })
  if (inheritedModel === true) Object.defineProperty(ownership, 'inheritedModel', { value: true })
  return Object.freeze(ownership)
}

function copyIdentity(taskId, stage) {
  return Object.freeze(stage === undefined ? { taskId } : { taskId, stage })
}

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
  }
  try {
    if (isNonBlankString(agent.session?.id)) return agent.session.id
  } catch {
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

export function inspectScopeCalls(scopeKeys, rawCwd, calls, resolvedCache) {
  if (!Array.isArray(scopeKeys) || scopeKeys.length === 0) return undefined
  if (!Array.isArray(calls) || calls.length === 0) return undefined
  const cwd = makeCwd(rawCwd)
  const sharedCache = resolvedCache instanceof Map ? resolvedCache : undefined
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

export function createTaskRegistry(ctx, getPermissionKey) {
  const root = ctx?.[CORDIS_ROOT]
  let detached
  if (root !== null && typeof root === 'object') {
    detached = detachedWritesByRoot.get(root)
    if (detached === undefined) {
      detached = { writers: [], overflow: false }
      detachedWritesByRoot.set(root, detached)
    }
  }
  const rootUnverified = arguments.length > 0 && detached === undefined
  let frozen = false
  let disposed = false
  let detachedGeneration
  let nextId = 1
  const tasks = new Map()
  const activeTasks = new Set()
  const activeByTaskKey = new Map()
  const claims = new Map()
  const aliasesByChild = new Map()
  const leases = new Map()
  const recoveryWatches = new Set()
  const conflictNotices = new Map()
  const authorizations = new Map()
  const permissionChecks = new WeakMap()
  const completedFixerScopes = new WeakMap()
  const identities = new Map()
  const endedSet = new Set()

  function hasDetachedWrites() {
    return detached !== undefined && (detached.overflow || detached.writers.length > 0)
  }

  function assertAdmissionOpen(method) {
    if (disposed || frozen) throw registryError('DISPOSED', `taskRegistry.${method}: registry is ${disposed ? 'disposed' : 'frozen'}`)
  }

  function assertWriteAdmission(role) {
    if (!isRuntimeWriteRole(role)) return
    if (rootUnverified) throw registryError('WRITE_COORDINATION_UNAVAILABLE', 'dsh-auto-slim: the Host root could not be verified for managed writes.')
    if (hasDetachedWrites()) throw registryError('WRITES_UNRECONCILED', WRITES_UNRECONCILED)
  }

  function freeze() {
    if (frozen) return
    frozen = true
    if (detached === undefined) return
    detachedGeneration ??= {}
    for (const record of activeTasks) {
      const { parentId, childId, explicitLogicalTaskId: logicalTaskId, role, scopeKeys } = record
      if (!isRuntimeWriteRole(role)) continue
      if (detached.writers.length >= MAX_DETACHED_WRITERS
        || [parentId, childId, logicalTaskId].some(id => id?.length > MAX_DETACHED_ID_LENGTH)) {
        // An existing overflow without identities cannot be made complete by a later freeze.
        if (!detached.overflow) detached.overflowWriterIds = new Set()
        detached.overflow = true
        if (childId !== undefined && detached.overflowWriterIds !== undefined) {
          detached.overflowWriterIds.add(detachedWriterKey(childId))
          // shortcut: bounded identity storage fails closed on saturation, revisit if real Hosts hit the cap.
          if (detached.overflowWriterIds.size > MAX_DETACHED_OVERFLOW_IDS) detached.overflowWriterIds = undefined
        }
        continue
      }
      // The removed guard cannot account for writes between generations, even with these known keys.
      detached.writers.push({ generation: detachedGeneration, lockId: record.id, parentId, childId, logicalTaskId, role,
        scopeKeys: snapshotKeys(scopeKeys), leaseKeys: snapshotKeys(leases.get(record.id)) })
    }
  }

  function detachedWriteOf(parent, id) {
    if (disposed || !hasDetachedWrites() || !isNonBlankString(id)) return undefined
    try {
      const parentId = parent?.session?.id
      if (!isNonBlankString(parentId) || serviceOf(ctx, 'agents')?.get?.(parentId) !== parent) return undefined
      const matches = detached.writers.filter(writer => writer.parentId === parentId
        && (writer.childId === id || writer.logicalTaskId === id))
      if (matches.length === 1) return { status: 'unreconciled', lock: 'held', role: matches[0].role }
    } catch {
      return undefined
    }
  }

  function clearEnded(childId) {
    endedSet.delete(childId)
  }

  // ponytail: ended ownership records live until dispose; prune them on host-session deletion if long-lived profiles accumulate many children.
  function rememberEnded(childId) {
    endedSet.add(childId)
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

  function invalidateRecoveryWatch(watch) {
    recoveryWatches.delete(watch)
    try { watch.onConflict() } catch {}
  }

  function watchRecoveryScope(childId, onConflict) {
    const scopeKeys = authorizations.get(childId)?.scopeKeys
    if (frozen || !scopeKeys || typeof onConflict !== 'function') return undefined
    if (scopeKeys.length === 0) return () => {}
    const watch = { childId, scopeKeys, onConflict }
    const own = activeTaskForClaim(childId)
    if (scopeKeys.some(key => findWriteBlocker(own, key))) invalidateRecoveryWatch(watch)
    else recoveryWatches.add(watch)
    return () => recoveryWatches.delete(watch)
  }

  function notifyRecoveryWatches(record, keys = record.scopeKeys) {
    for (const watch of recoveryWatches) {
      if (watch.childId === record.childId) continue
      if (watch.scopeKeys.some(base => keys.some(key => overlaps(base, key)))) invalidateRecoveryWatch(watch)
    }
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
    assertAdmissionOpen('reserve')
    if (!isNonArrayObject(input)) throw new TypeError('taskRegistry.reserve: options must be an object')
    const { parentId, role, prompt, scope, cwd: rawCwd } = input
    if (!isNonBlankString(parentId)) throw new TypeError('taskRegistry.reserve: parentId must be a non-empty string')
    if (!isNonBlankString(role)) throw new TypeError('taskRegistry.reserve: role must be a non-empty string')
    assertWriteAdmission(role)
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
    const resolvedEntries = new Map()
    for (const entry of inputScope) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new TypeError('taskRegistry.reserve: scope entries must be non-empty strings')
      }
      if (resolvedEntries.has(entry)) continue
      const resolved = resolvePhysicalPath(entry, cwd)
      if (resolved === undefined) {
        throw new TypeError('taskRegistry.reserve: scope path is ambiguous or invalid')
      }
      resolvedEntries.set(entry, resolved.key)
    }
    const scopeKeys = pruneScopeKeys(resolvedEntries.values())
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
      scopePaths: resolvedEntries,
      fixerCwdKey: role === 'fixer' ? resolvePhysicalPath(cwd.path, cwd)?.key : undefined,
      scopeKeys,
      logicalTaskId: effectiveLogicalTaskId,
      explicitLogicalTaskId: logicalTaskId,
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
      if (status === 'completed' && record.ownership && role === 'fixer') completedFixerScopes.set(record.ownership, record.scopePaths)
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
    notifyRecoveryWatches(record)
    return { created: true, handle: record.handle }
  }

  function reserve(input) {
    return reserveWithStatus(input).handle
  }

  function permissionKeyFor(parentId, role, permissionConfig) {
    // A missing snapshot prevents reuse, not a fresh dispatch. Keep policy errors out of receipts.
    try {
      const key = getPermissionKey?.(parentId, role, permissionConfig)
      if (isNonBlankString(key)) return key
    } catch {}
  }

  function bindPermissionCheck(childId, check, agent) {
    const authorization = authorizations.get(childId)
    if (!authorization || typeof check !== 'function') return false
    const previous = permissionChecks.get(authorization)
    if (previous) return agent && previous(agent) === true ? previous : false
    permissionChecks.set(authorization, check)
    return check
  }

  function claim(childId, input) {
    assertAdmissionOpen('claim')
    if (!isNonBlankString(childId)) throw new TypeError('taskRegistry.claim: childId must be a non-empty string')
    if (!isNonArrayObject(input)) throw new TypeError('taskRegistry.claim: options must be an object')
    const { parentId, role, selection, taskId, permissionConfig } = input
    if (!isNonBlankString(parentId)) throw new TypeError('taskRegistry.claim: parentId must be a non-empty string')
    if (!isNonBlankString(role)) throw new TypeError('taskRegistry.claim: role must be a non-empty string')
    assertWriteAdmission(role)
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
    const ownership = copyOwnership(childId, parentId, role, selection, taskId, input.temperature, {
      permissionKey: permissionKeyFor(parentId, role, permissionConfig),
      permissionConfig,
      inheritedModel: input.inheritedModel,
    })
    record.childId = childId
    record.ownership = ownership
    claims.set(childId, ownership)
    authorizations.set(childId, Object.freeze({
      parentId: record.parentId,
      role: record.role,
      cwd: record.cwd,
      scopePaths: record.scopePaths,
      fixerCwdKey: record.fixerCwdKey,
      scopeKeys: Object.freeze([...record.scopeKeys]),
      logicalTaskId: record.logicalTaskId,
      explicitLogicalTaskId: record.explicitLogicalTaskId,
      stage: record.stage,
    }))
    identities.set(childId, copyIdentity(record.logicalTaskId, record.stage))
    const aliases = collectAliases(input)
    if (aliases.length > 0) aliasesByChild.set(childId, new Set(aliases))
    return ownership
  }

  function inheritedScope(childId, cwd) {
    const original = authorizations.get(childId)
    if (!original || cwd?.key !== original.cwd.key) return []
    for (const [path, key] of original.scopePaths) {
      if (resolvePhysicalPath(path, cwd)?.key !== key) return []
    }
    return [...original.scopePaths.keys()]
  }

  function fixerReplacementScope(known, { parentId, taskId, cwd: rawCwd, permissionKey, scope }) {
    const childId = known?.childId
    const original = authorizations.get(childId)
    const completed = completedFixerScopes.get(known)
    if (frozen || disposed || hasDetachedWrites() || !completed?.size || !original?.scopePaths?.size
      || claims.get(childId) !== known || known.parentId !== parentId || known.role !== 'fixer'
      || original.stage !== 'spawn' || original.logicalTaskId !== taskId || activeTaskForClaim(childId)
      || !isNonBlankString(known.permissionKey) || !isNonBlankString(permissionKey)
      || permissionKey === known.permissionKey || permissionKey !== permissionKeyFor(parentId, 'fixer')) return
    const cwd = makeCwd(rawCwd)
    if (cwd?.key !== original.cwd.key || !original.fixerCwdKey
      || resolvePhysicalPath(cwd.path, cwd)?.key !== original.fixerCwdKey) return
    for (const paths of new Set([original.scopePaths, completed])) {
      for (const [path, key] of paths) {
        if (resolvePhysicalPath(path, cwd)?.key !== key) return
      }
    }
    if (scope === undefined) return { scope: [...completed.keys()], scopeKeys: [...completed.values()] }
    if (!Array.isArray(scope) || !scope.length) return
    const bases = [...completed.values()]
    const scopeKeys = []
    for (const path of scope) {
      const key = resolvePhysicalPath(path, cwd)?.key
      if (!key || !bases.some(base => isSameOrDescendant(key, base))) return
      scopeKeys.push(key)
    }
    return { scope: [...scope], scopeKeys }
  }

  function resume(childId, input) {
    assertAdmissionOpen('resume')
    if (!isNonBlankString(childId)) throw new TypeError('taskRegistry.resume: childId must be a non-empty string')
    if (!isNonArrayObject(input)) throw new TypeError('taskRegistry.resume: options must be an object')
    const { parentId, role, prompt, scope, selection } = input
    if (!isNonBlankString(parentId)) throw new TypeError('taskRegistry.resume: parentId must be a non-empty string')
    if (!isNonBlankString(role)) throw new TypeError('taskRegistry.resume: role must be a non-empty string')
    assertWriteAdmission(role)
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
    if (getPermissionKey !== undefined) {
      const currentKey = permissionKeyFor(parentId, role)
      if (currentKey === undefined || !Object.hasOwn(previousOwnership, 'permissionKey')) {
        throw registryError('CHILD_PERMISSIONS_UNVERIFIABLE', 'taskRegistry.resume: cannot verify child permissions; dispatch a new task instead')
      }
      if (currentKey !== previousOwnership.permissionKey) {
        throw registryError('CHILD_PERMISSIONS_CHANGED', 'taskRegistry.resume: child permissions changed; dispatch a new task instead')
      }
    }
    const check = permissionChecks.get(authorization)
    if (check) {
      let verified
      try { verified = check() } catch {}
      if (verified !== true) {
        throw registryError('CHILD_PERMISSIONS_UNVERIFIABLE', 'taskRegistry.resume: cannot verify child tools; dispatch a new task instead')
      }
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
    let paths = authorization.scopePaths
    if (scope === undefined || (Array.isArray(scope) && scope.length === 0)) {
      scopeKeys = [...authorization.scopeKeys]
    } else {
      if (!Array.isArray(scope)) throw new TypeError('taskRegistry.resume: scope must be an array of paths')
      paths = new Map()
      for (const entry of scope) {
        if (typeof entry !== 'string' || entry.trim().length === 0) {
          throw new TypeError('taskRegistry.resume: scope entries must be non-empty strings')
        }
        if (paths.has(entry)) continue
        const resolved = resolvePhysicalPath(entry, cwd)
        if (resolved === undefined) throw new TypeError('taskRegistry.resume: scope path is ambiguous or invalid')
        paths.set(entry, resolved.key)
      }
      scopeKeys = pruneScopeKeys(paths.values())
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

    const id = `task-${nextId++}`
    const record = {
      id,
      parentId,
      role,
      cwd,
      scopeKeys,
      logicalTaskId: previousIdentity.taskId,
      explicitLogicalTaskId: authorization.explicitLogicalTaskId,
      stage: previousIdentity.stage,
      active: true,
      finished: false,
      status: null,
      childId,
      ownership: undefined,
      handle: undefined,
    }
    const nextOwnership = copyOwnership(childId, parentId, role, nextSelection, record.id, input.temperature, previousOwnership)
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
      if (status === 'completed' && role === 'fixer') completedFixerScopes.set(nextOwnership, paths)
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
    claims.set(childId, nextOwnership)
    identities.set(childId, previousIdentity)
    clearEnded(childId)
    notifyRecoveryWatches(record)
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
    try {
      const headerParent = agent?.session?.header?.parentSession
      if (isNonBlankString(headerParent) && treeRootOf(headerParent) === targetRoot) return true
    } catch {
    }
    return false
  }

  function resolveTargetOwnership(target, senderId, agent) {
    if (typeof target !== 'string' || target.length === 0) return undefined
    const direct = claims.get(target)
    if (direct !== undefined) return direct
    const segments = target.split('/').filter(segment => segment.length > 0)
    const last = segments.length > 0 ? segments[segments.length - 1] : target
    for (const [childId, ownership] of claims) {
      if (target === childId || segments.includes(childId) || last === childId) return ownership
    }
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

    if (senderOwnership !== undefined && senderOwnership.parentId === targetOwnership.childId) {
      return undefined
    }

    if (senderId !== undefined && senderId === targetOwnership.parentId) {
      return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}" (registered role "${targetOwnership.role}"): it was dispatched by dsh-auto-slim, and ${label} would bypass ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} configuration/route validation. For incremental continuation in the same child session, call the ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} entry visible and verified for this turn (the native ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool, or tools.${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} inside run_code when that is the verified PTC entry) with role "${targetOwnership.role}", childId "${targetOwnership.childId}", a non-empty prompt, and explicit intent "append" if the child is running, or "continue" if it is an eligible idle child. Do not guess its state: if unknown omit intent, and follow a state-mismatch field/nextAction. This denial sent nothing and does not resend automatically.`
    }
    if (senderId !== targetOwnership.childId && senderOwnership?.parentId === targetOwnership.parentId) {
      return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}": the sender is not a verified direct parent; same-tree non-parent delivery is blocked. Nothing was sent. If your role exposes ${SLIM_AUTO_FEEDBACK_TOOL_NAME}, use kind "decision_needed" for scope or dependency coordination; otherwise state the blocker in your final reply. Do not retry or choose another messaging tool.`
    }
    return `dsh-auto-slim: blocked ${label} to childId "${targetOwnership.childId}": it is registered to parent "${targetOwnership.parentId}" by dsh-auto-slim, but sender "${senderId ?? 'unknown'}" is not a verified direct parent; same-tree non-parent and cross-parent delivery are blocked. Use the ${SLIM_AUTO_ORCHESTRATOR_TOOL_NAME} tool with childId "${targetOwnership.childId}" from the authorized parent session for continuation.`
  }

  function findWriteBlocker(ownRecord, targetKey) {
    for (const other of activeTasks) {
      if (other === ownRecord || other.id === ownRecord?.id || !other.active || other.finished) continue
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
      denial = `dsh-auto-slim: blocked ${toolName} write to ${target}: target overlaps another active task from a different parent. Do not retry this write before the main orchestrator coordinates the overlap; re-read the latest file state before any new manual write. No replay or owner transfer.`
    }
    if (typeof onConflict === 'function') {
      const dedupKey = JSON.stringify([record.id, targetKey, blocker.id])
      const reserve = () => rememberConflictNotice(dedupKey)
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
        onConflict(notice, reserve)
      } catch {
      }
    }
    return denial
  }

  function coordinateRuntimeWrite(exec, agent, name, ownership, onConflict) {
    if (!isRuntimeWriteRole(ownership.role)) return undefined
    if (exec.host !== undefined) return undefined
    const record = activeTaskForClaim(ownership.childId)
    if (record === undefined || !record.active || record.finished) return undefined
    if (record.childId !== ownership.childId || record.parentId !== ownership.parentId
      || record.role !== ownership.role || !isRuntimeWriteRole(record.role)) {
      return undefined
    }
    const args = isNonArrayObject(exec.arguments) ? exec.arguments : undefined
    if (args === undefined) return undefined
    const raw = args.file_path
    if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) return undefined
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
    let held = leases.get(record.id)
    if (held === undefined) {
      held = new Set()
      leases.set(record.id, held)
    }
    if (!held.has(targetKey)) {
      held.add(targetKey)
      notifyRecoveryWatches(record, [targetKey])
    }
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
    const pathTool = isPathWriteToolName(name)
    const shellTool = isShellToolName(name)
    const ownership = claims.get(agentId)
    if ((pathTool || shellTool || CODE_EXEC_TOOL_NAMES.includes(name)) && hasDetachedWrites()) {
      if (agentId === undefined || isRuntimeWriteRole(ownership?.role)
        || detached.writers.some(writer => writer.childId === agentId)) return WRITES_UNRECONCILED
      if (detached.overflow && (detached.overflowWriterIds === undefined
        || agent.session?.id !== agentId || serviceOf(ctx, 'agents')?.get?.(agentId) !== agent
        || detached.overflowWriterIds.has(detachedWriterKey(agentId)))) return WRITES_UNRECONCILED
    }
    if (agentId === undefined) return undefined
    if (!pathTool && !shellTool) return undefined

    if (ownership !== undefined && !claimMatchesHeader(agent, ownership)) {
      return `dsh-auto-slim: blocked ${name}: the session parentSession for agent "${agentId}" does not match its registered parent "${ownership.parentId}"; identity claim is inconsistent.`
    }
    if (ownership === undefined || !pathTool || shellTool || !RUNTIME_WRITE_TOOL_NAMES.has(name)) {
      return undefined
    }
    return coordinateRuntimeWrite(exec, agent, name, ownership, onConflict)
  }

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
    freeze()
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
    recoveryWatches.clear()
    conflictNotices.clear()
    authorizations.clear()
    identities.clear()
    endedSet.clear()
  }

  // A registry teardown is not a host stop. Only the dispatcher holding this
  // generation and the exact execution handle can attest to a stopped writer.
  function confirmWriterStopped(lockId, childId) {
    if (!detachedGeneration) return
    const writer = detached.writers.find(item => item.generation === detachedGeneration
      && item.lockId === lockId && item.childId === childId)
    if (!writer) return
    writer.stopped = true
    if (detachedGeneration.closed) releaseDetachedWriters()
  }

  function releaseDetachedWriters() {
    if (!disposed || !detachedGeneration) return false
    detachedGeneration.closed = true
    let changed = false
    for (let index = detached.writers.length - 1; index >= 0; index -= 1) {
      const writer = detached.writers[index]
      if (writer.generation === detachedGeneration && (writer.childId === undefined || writer.stopped)) {
        detached.writers.splice(index, 1)
        changed = true
      }
    }
    return changed
  }

  return { reserve, reserveWithStatus, claim, bindPermissionCheck, resume, inheritedScope, fixerReplacementScope, lookup, identityOf, activeTaskIdOf, inspectWorkspaceOccupancy,
    watchRecoveryScope, detachedWriteOf, forget, guard, freeze, dispose, confirmWriterStopped, releaseDetachedWriters,
    hasDetachedWrites }
}
