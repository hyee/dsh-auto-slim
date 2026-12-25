/**
 * Lazy, shared, deep-frozen JSON snapshots of in-memory volatile configuration.
 *
 * Volatile references ({ get() }) are unwrapped while a detached plain JSON
 * tree is built. Reads never touch disk, settings.describe(), or
 * configEditor.load(). A snapshot is shared by every caller until invalidated;
 * a failed read, normalization, or validation throws, keeps the last committed
 * snapshot and revision, and stays retryable.
 *
 * A store exposes current(), revision() (0 before the first commit, then one
 * per successful commit), invalidate(), subscribe(fn) (called as
 * fn(snapshot, revision) after each successful commit), and idempotent
 * dispose(). getConfigStore(ctx) returns the store for that exact context.
 * After dispose(), current() and subscribe() throw, invalidate() is a no-op,
 * and revision() keeps its last value. Subscriber failures are contained.
 */

import { createPublisher } from './evidence.js'

const stores = new WeakMap()
const identity = value => value

function isVolatile(value) {
  return value !== null
    && typeof value === 'object'
    && Object.hasOwn(value, 'get')
    && typeof value.get === 'function'
}

/** Unwrap refs and build an independent plain JSON tree in one traversal. */
function copyJson(value, ancestors = new Set()) {
  if (value === undefined) return undefined
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('config snapshot: non-finite number')
    return Object.is(value, -0) ? 0 : value
  }
  if (type !== 'object') throw new TypeError(`config snapshot: ${type} is not JSON`)
  if (ancestors.has(value)) throw new TypeError('config snapshot: cyclic value')
  ancestors.add(value)
  try {
    if (isVolatile(value)) return copyJson(value.get(), ancestors)
    if (Array.isArray(value)) {
      const out = new Array(value.length)
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new TypeError('config snapshot: sparse array')
        const item = copyJson(value[index], ancestors)
        if (item === undefined) throw new TypeError('config snapshot: undefined array item')
        out[index] = item
      }
      return out
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('config snapshot: object is not plain JSON')
    }
    const out = {}
    for (const key of Object.keys(value)) {
      const item = copyJson(value[key], ancestors)
      if (item === undefined) continue
      Object.defineProperty(out, key, {
        value: item,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

/** Validate pure JSON and deep-freeze it in one traversal. */
function sealJson(value, ancestors = new Set()) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('config snapshot: non-finite number')
    return value
  }
  if (type !== 'object') throw new TypeError(`config snapshot: normalized value contains ${type}`)
  if (ancestors.has(value)) throw new TypeError('config snapshot: cyclic value')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new TypeError('config snapshot: sparse array')
        sealJson(value[index], ancestors)
      }
    } else {
      const prototype = Object.getPrototypeOf(value)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('config snapshot: normalized value is not a plain object')
      }
      for (const key of Object.keys(value)) sealJson(value[key], ancestors)
    }
    return Object.freeze(value)
  } finally {
    ancestors.delete(value)
  }
}

function readSnapshot(read) {
  const raw = copyJson(read())
  if (raw === undefined) throw new TypeError('config snapshot: value is not JSON')
  return sealJson(raw)
}

export function createConfigSnapshot(readConfig) {
  if (typeof readConfig !== 'function') {
    throw new TypeError('createConfigSnapshot: readConfig must be a function')
  }
  let snapshot
  let dirty = true

  return {
    read() {
      if (!dirty) return snapshot
      const next = readSnapshot(readConfig)
      snapshot = next
      dirty = false
      return snapshot
    },
    invalidate() {
      dirty = true
    },
  }
}

/**
 * Create the single lazy store owned by `ctx`. `options` may be the normalizer
 * itself or `{ normalize }`; normalization runs once per committed revision.
 * Registration is eager for invalidation only; no config is read until
 * current(). Creating a second store for the same context throws.
 */
export function createConfigStore(ctx, config, options = {}) {
  if (ctx === null
    || (typeof ctx !== 'object' && typeof ctx !== 'function')
    || typeof ctx.on !== 'function') {
    throw new TypeError('createConfigStore: ctx must be a Cordis context exposing on()')
  }
  if (stores.has(ctx)) {
    throw new Error('createConfigStore: a config store already exists for this context')
  }
  const normalize = typeof options === 'function' ? options : options?.normalize ?? identity
  if (typeof normalize !== 'function') {
    throw new TypeError('createConfigStore: normalize must be a function')
  }

  let owner = ctx
  let source = config
  let normalizer = normalize
  let snapshot
  let revision = 0
  let dirty = true
  let disposed = false
  let offUpdate
  const subscribers = new Map()

  const store = {
    current() {
      if (disposed) throw new Error('config store: disposed')
      if (!dirty) return snapshot
      const raw = copyJson(source)
      if (raw === undefined) throw new TypeError('config snapshot: value is not JSON')
      const normalized = normalizer(raw)
      const next = sealJson(normalized)
      snapshot = next
      revision += 1
      const committedRevision = revision
      dirty = false
      for (const publish of [...subscribers.values()]) {
        if (disposed) break
        publish({ snapshot: next, revision: committedRevision })
      }
      return next
    },
    revision() {
      return revision
    },
    invalidate() {
      if (!disposed) dirty = true
    },
    subscribe(fn) {
      if (disposed) throw new Error('config store: disposed')
      if (typeof fn !== 'function') throw new TypeError('config store: subscribe requires a function')
      const publish = createPublisher(owner, payload => fn(payload.snapshot, payload.revision), 'config')
      subscribers.set(fn, publish)
      return () => { subscribers.delete(fn) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      dirty = false
      const detach = offUpdate
      offUpdate = undefined
      subscribers.clear()
      snapshot = undefined
      source = undefined
      normalizer = undefined
      if (stores.get(owner) === store) stores.delete(owner)
      owner = undefined
      if (typeof detach === 'function') detach()
    },
  }

  offUpdate = owner.on('loader/volatile-update', () => { store.invalidate() })
  stores.set(owner, store)
  return store
}

/** Return the store created for this exact plugin context, if any. */
export function getConfigStore(ctx) {
  return stores.get(ctx)
}
