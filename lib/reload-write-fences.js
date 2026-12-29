import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { keyParts, makeCwd, overlaps } from './path-identity.js'

const TABLE = 'fences'
const ROW = 'active'
const VERSION = 1
const NATIVE_STYLE = process.platform === 'win32' ? 'win32' : 'posix'
const MAX_FENCES = 32
const MAX_SCOPES = 32
const MAX_LEASES = 64
const TASK = ['rootId', 'parentId', 'logicalTaskId']
const OWNER = [...TASK, 'role']
const IDENTITY = [...OWNER, 'lockId', 'attemptId', 'childId']
const RESERVATION = [...OWNER, 'scopeKeys']
const RECORD = [...IDENTITY, 'scopeKeys', 'leaseKeys']
const ATTEMPT = ['attemptId', 'childId']
const deny = code => ({ ok: false, code })
const UNSAFE = Object.freeze(deny('unsafe-storage'))
const same = (left, right, fields) => fields.every(field => left[field] === right[field])
const project = (value, fields) => Object.fromEntries(fields.map(field => [field, value[field]]))
const success = fence => fence === undefined ? { ok: true } : { ok: true, fence: project(fence, IDENTITY) }

function hasFields(value, fields) {
  return value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).length === fields.length && fields.every(field => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field)
      return descriptor?.enumerable && Object.hasOwn(descriptor, 'value')
    })
}

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)
}

function isOwner(value) {
  return TASK.every(field => isId(value[field])) && (value.role === 'fixer' || value.role === 'designer')
}

function isIdentity(value) {
  return isOwner(value) && isId(value.lockId)
    && ((value.attemptId === null && value.childId === null) || ATTEMPT.every(field => isId(value[field])))
}

function isKey(value) {
  if (typeof value !== 'string' || value.length > 1024) return false
  const { style, path } = keyParts(value)
  return style === NATIVE_STYLE && makeCwd(path)?.key === value
}

function areKeys(values, min, max) {
  return Array.isArray(values) && values.length >= min && values.length <= max
    && new Set(values).size === values.length && [...values].every(isKey)
}

function parseIndex(value) {
  const bad = () => new TypeError('invalid reload write fence index')
  if (!hasFields(value, ['schema', 'fences']) || value.schema !== VERSION
    || !Array.isArray(value.fences) || value.fences.length > MAX_FENCES) throw bad()
  const tasks = new Set()
  const locks = new Set()
  const ownersByKey = new Map()
  for (const fence of value.fences) {
    if (!hasFields(fence, RECORD) || !isIdentity(fence)
      || !areKeys(fence.scopeKeys, 1, MAX_SCOPES) || !areKeys(fence.leaseKeys, 0, MAX_LEASES)
      || (fence.attemptId === null && fence.leaseKeys.length !== 0)) throw bad()
    const task = JSON.stringify(TASK.map(field => fence[field]))
    if (tasks.has(task) || locks.has(fence.lockId)) throw bad()
    tasks.add(task)
    locks.add(fence.lockId)
    for (const key of [...fence.scopeKeys, ...fence.leaseKeys]) {
      if (ownersByKey.has(key) && ownersByKey.get(key) !== fence) throw bad()
      ownersByKey.set(key, fence)
    }
  }
  for (const [key, fence] of ownersByKey) {
    let { path } = keyParts(key)
    for (let parent = dirname(path); parent !== path; parent = dirname(path)) {
      const owner = ownersByKey.get(`${NATIVE_STYLE}:${parent}`)
      if (owner !== undefined && owner !== fence) throw bad()
      path = parent
    }
  }
  return value
}

function conflicts(fence, key) {
  return fence.scopeKeys.some(held => overlaps(key, held)) || fence.leaseKeys.some(held => overlaps(key, held))
}

/**
 * One host owner opens and shares one handle. Supply the launcher’s profileContext.dir and its storageDomain.
 * verifyReady must rule out legacy writers in both modes and attest genuine first use (initialize) or
 * index continuity or cessation of every potentially unindexed writer (reopen). Absence is not proof.
 * Derive identity from trusted caller context and pass physical path keys to reserve and extend.
 * Await reserve and bind before sending. Track tool admission through extend and the body; a lease alone
 * does not authorize a late tool start. For release (also recovery), verifyStopped must attest the exact
 * identity cannot send or admit writes again and was never sent or has drained. It gets no raw receipt.
 */
export async function openReloadWriteFences({ storageDomain, profileDir, mode = 'reopen', verifyReady, verifyStopped } = {}) {
  let domain
  try {
    if (typeof storageDomain?.open !== 'function' || typeof verifyReady !== 'function'
      || typeof verifyStopped !== 'function' || (mode !== 'initialize' && mode !== 'reopen')
      || typeof profileDir !== 'string' || profileDir.trim() !== profileDir) return UNSAFE
    if (makeCwd(profileDir)?.style !== NATIVE_STYLE) return UNSAFE
    const physical = realpathSync.native(profileDir)
    if (!statSync(physical).isDirectory()) return UNSAFE
    const host = hostname().toLowerCase()
    if (!host || await verifyReady({ mode, profileDir: physical }) !== true) return UNSAFE
    // shortcut: host-local facility and hostname namespace, require a different coordinator for shared/multi-process storage.
    const suffix = createHash('sha256').update(JSON.stringify([host, physical])).digest('hex')
    domain = await storageDomain.open({
      name: `reload_write_fences_${suffix}`, version: VERSION, layout: 'single',
      tables: { [TABLE]: { valueSchema: { parse: parseIndex } } },
    })
    const table = domain.table(TABLE)
    if (mode === 'initialize') {
      if (table.size !== 0) throw UNSAFE
      await table.put(ROW, { schema: VERSION, fences: [] })
    }
    if (table.size !== 1) throw UNSAFE
    parseIndex(table.get(ROW))
    return { ok: true, store: createStore(domain, table, verifyStopped) }
  } catch {
    try { await domain?.close() } catch { }
    return UNSAFE
  }
}

function createStore(domain, table, verifyStopped) {
  let unsafe = false
  let closing

  async function change(choose) {
    if (unsafe) return UNSAFE
    let refusal, next, fence
    try {
      const saved = await table.update(ROW, current => {
        if (unsafe || table.size !== 1) throw UNSAFE
        const decision = choose(parseIndex(current).fences)
        // update always writes if its callback returns; throw a scoped result to abort without publishing.
        if (decision.fences === undefined) throw (refusal = decision)
        fence = decision.fence
        return (next = { schema: VERSION, fences: decision.fences })
      })
      if (next === undefined || saved !== next) throw UNSAFE
      return unsafe ? UNSAFE : success(fence)
    } catch (error) {
      if (!unsafe && refusal !== undefined && error === refusal) return refusal
      unsafe = true
      return UNSAFE
    }
  }

  function changeExact(identity, choose) {
    return change(fences => {
      const i = fences.findIndex(fence => same(fence, identity, IDENTITY))
      return i < 0 ? deny('stale-lock') : choose(fences, i, fences[i])
    })
  }

  function lookup(owner) {
    if (unsafe) return UNSAFE
    if (!hasFields(owner, OWNER) || !isOwner(owner)) return deny('invalid-input')
    try {
      if (table.size !== 1) throw UNSAFE
      const fence = parseIndex(table.get(ROW)).fences.find(item => same(item, owner, OWNER))
      return fence === undefined ? deny('not-found') : success(fence)
    } catch {
      unsafe = true
      return UNSAFE
    }
  }

  return {
    async reserve(input) {
      if (!hasFields(input, RESERVATION) || !isOwner(input)) return deny('invalid-input')
      if (Array.isArray(input.scopeKeys) && input.scopeKeys.length > MAX_SCOPES) return deny('capacity')
      if (!areKeys(input.scopeKeys, 1, MAX_SCOPES)) return deny('invalid-input')
      const fence = { ...project(input, OWNER), lockId: randomUUID(), attemptId: null, childId: null,
        scopeKeys: [...input.scopeKeys], leaseKeys: [] }
      return change(fences => {
        if (fences.some(held => held.lockId === fence.lockId || same(held, fence, TASK)
          || fence.scopeKeys.some(key => conflicts(held, key)))) return deny('conflict')
        if (fences.length >= MAX_FENCES) return deny('capacity')
        return { fences: [...fences, fence], fence }
      })
    },

    async bind(expected, attempt) {
      if (!hasFields(expected, IDENTITY) || !isIdentity(expected) || expected.attemptId !== null
        || !hasFields(attempt, ATTEMPT) || !ATTEMPT.every(field => isId(attempt[field]))) return deny('invalid-input')
      const patch = project(attempt, ATTEMPT)
      return changeExact(project(expected, IDENTITY), (fences, i, held) => {
        const fence = { ...held, ...patch }
        return { fences: fences.with(i, fence), fence }
      })
    },

    async extend(expected, targetKey) {
      if (!hasFields(expected, IDENTITY) || !isIdentity(expected) || !isKey(targetKey)) return deny('invalid-input')
      return changeExact(project(expected, IDENTITY), (fences, i, held) => {
        if (held.attemptId === null) return deny('not-bound')
        if (held.leaseKeys.includes(targetKey)) return success(held)
        if (fences.some((other, j) => i !== j && conflicts(other, targetKey))) return deny('conflict')
        if (held.leaseKeys.length >= MAX_LEASES) return deny('capacity')
        const fence = { ...held, leaseKeys: [...held.leaseKeys, targetKey] }
        return { fences: fences.with(i, fence), fence }
      })
    },

    lookup,

    async release(expected) {
      if (!hasFields(expected, IDENTITY) || !isIdentity(expected)) return deny('invalid-input')
      const identity = Object.freeze(project(expected, IDENTITY))
      const held = lookup(project(identity, OWNER))
      if (held === UNSAFE) return UNSAFE
      if (!held.ok || !same(held.fence, identity, IDENTITY)) return deny('stale-lock')
      try {
        if (await verifyStopped(identity) !== true) return deny('stop-unverified')
      } catch { return deny('stop-unverified') }
      return changeExact(identity, (fences, i) => ({ fences: fences.toSpliced(i, 1) }))
    },

    close() {
      unsafe = true
      return (closing ??= Promise.resolve().then(() => domain.close()).then(() => success(), () => UNSAFE))
    },
  }
}
