import { createHash } from 'node:crypto'

// An independent rc.4 scoped KV domain: per-record from its first version,
// so there is no legacy single-layout archive to replay. Hashed keys remain
// safe path segments on all supported hosts; raw call/task IDs are not stored.
export const AUXILIARY_USAGE_DOMAIN = 'dsh_auto_slim_aux_usage'
const TABLE = 'calls'
const VERSION = 1
const ID_LIMIT = 512
const MEMORY_CALL_LIMIT = 4096
const COUNTERS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
const STATE_RANK = Object.freeze({ pending: 0, unreported: 1, invalid: 2, reported: 3 })
const DIGEST_RE = /^[0-9a-f]{64}$/

export function isAuxiliaryUsageKind(value) {
  return value === 'auto-judge' || value === 'task-card'
}

function isText(value) {
  return typeof value === 'string' && value.length <= ID_LIMIT && value.trim().length !== 0
}

function parseRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || value.schema !== VERSION || typeof value.id !== 'string' || !DIGEST_RE.test(value.id)
    || !isAuxiliaryUsageKind(value.kind) || !isText(value.sessionId)
    || !isText(value.provider) || !isText(value.model) || !Object.hasOwn(STATE_RANK, value.status)) {
    throw new TypeError('invalid auxiliary usage record')
  }
  const { id, kind, sessionId, provider, model, status } = value
  const normalized = { schema: VERSION, id, kind, sessionId, provider, model, status }
  if (status === 'reported') {
    const source = value.usage
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      throw new TypeError('invalid auxiliary usage counters')
    }
    const usage = {}
    for (const key of COUNTERS) {
      const count = source[key]
      if (count === undefined && key !== 'inputTokens' && key !== 'outputTokens') continue
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        throw new TypeError('invalid auxiliary usage counter')
      }
      usage[key] = count
    }
    if (!Number.isFinite(usage.inputTokens + usage.outputTokens
      + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))) {
      throw new TypeError('invalid auxiliary usage total')
    }
    normalized.usage = usage
  }
  return normalized
}

const VALUE_SCHEMA = Object.freeze({
  parse: parseRecord,
  safeParse(value) {
    try {
      return { success: true, data: parseRecord(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
})
const DOMAIN_SPEC = Object.freeze({
  name: AUXILIARY_USAGE_DOMAIN,
  version: VERSION,
  layout: 'per-record',
  tables: Object.freeze({ [TABLE]: Object.freeze({ valueSchema: VALUE_SCHEMA }) }),
})

/** Check identity and normalize only the counters permitted by the domain. */
function normalizeCall({ callId, kind, sessionId, provider, model, phase, parsed }) {
  if (!isText(callId)) throw new TypeError('onJudge: callId must be a non-empty string of at most 512 characters')
  if (phase !== undefined && phase !== 'started' && phase !== 'settled') {
    throw new TypeError('onJudge: phase must be started or settled')
  }
  const id = createHash('sha256').update(JSON.stringify([kind, callId])).digest('hex')
  const status = phase === 'started' ? 'pending'
    : parsed.kind === 'none' ? 'unreported'
      : parsed.kind === 'ok' && Number.isFinite(parsed.total) ? 'reported' : 'invalid'
  const next = { schema: VERSION, id, kind, sessionId, provider, model, status }
  if (status === 'reported') {
    const values = parsed.value
    next.usage = {
      inputTokens: values.inputTokens,
      outputTokens: values.outputTokens,
      ...(values.cacheReadReported ? { cacheReadTokens: values.cacheRead } : {}),
      ...(values.cacheWriteReported ? { cacheWriteTokens: values.cacheWrite } : {}),
      ...(values.reasoningReported ? { reasoningTokens: values.reasoningTokens } : {}),
    }
  }
  return parseRecord(next)
}

/** Only IDs are indexed; report reads just the requested session tree's rows. */
export function createAuxiliaryUsageStore(facility) {
  const inMemory = facility === undefined
  const memory = inMemory ? new Map() : undefined
  const keysBySession = new Map()
  const failedBySession = new Map()
  let storage = inMemory ? 'memory' : 'persistent'
  let domain
  let table
  let opened = false
  let closing
  let tail = Promise.resolve()

  function addKey(index, sessionId, id) {
    let keys = index.get(sessionId)
    if (keys === undefined) {
      keys = new Set()
      index.set(sessionId, keys)
    }
    keys.add(id)
  }

  function dropKey(index, sessionId, id) {
    const keys = index.get(sessionId)
    if (keys === undefined) return
    keys.delete(id)
    if (keys.size === 0) index.delete(sessionId)
  }

  function serial(operation) {
    const run = tail.then(operation)
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  function storageFailure(error) {
    // The host quarantines a domain when it cannot prove an atomic write.
    // Never trust its cached values or silently switch to process-local totals.
    let code
    try {
      code = error?.code
    } catch {
      // Unknown error shapes do not classify the domain as quarantined.
    }
    if (code === 'unknown-state' || code === 'closed') storage = 'unavailable'
  }

  async function ensureOpen() {
    if (opened || inMemory) return
    opened = true
    try {
      domain = await facility.open(DOMAIN_SPEC)
      table = domain?.table?.(TABLE)
      if (typeof table?.get !== 'function' || typeof table.put !== 'function' || typeof table.entries !== 'function') {
        throw new TypeError('auxiliary usage table is unavailable')
      }
      for (const [key, raw] of table.entries()) {
        const row = parseRecord(raw)
        if (key !== row.id) throw new TypeError('auxiliary usage storage key mismatch')
        addKey(keysBySession, row.sessionId, key)
      }
    } catch {
      storage = 'unavailable'
      keysBySession.clear()
    }
  }

  function record(call) {
    if (closing !== undefined) return Promise.resolve(false)
    const next = normalizeCall(call)
    const { sessionId, id } = next
    return serial(async () => {
      await ensureOpen()
      if (storage === 'unavailable') {
        addKey(failedBySession, sessionId, id)
        return false
      }
      try {
        const raw = inMemory ? memory.get(id) : table.get(id)
        const prior = raw === undefined ? undefined : parseRecord(raw)
        if (prior !== undefined && (prior.id !== id || prior.kind !== next.kind || prior.sessionId !== sessionId
          || prior.provider !== next.provider || prior.model !== next.model)) {
          // Immutable call attribution. A conflicting replay is not a second
          // invocation and cannot move the original call to another session.
          addKey(failedBySession, sessionId, id)
          return false
        }
        if (prior?.status === 'reported' && next.status === 'reported'
          && COUNTERS.some(key => prior.usage[key] !== next.usage[key])) {
          addKey(failedBySession, sessionId, id)
          return false
        }
        if (prior === undefined || STATE_RANK[next.status] > STATE_RANK[prior.status]) {
          if (inMemory) {
            memory.set(id, next)
            if (memory.size > MEMORY_CALL_LIMIT) {
              const oldest = memory.keys().next().value
              dropKey(keysBySession, memory.get(oldest).sessionId, oldest)
              memory.delete(oldest)
            }
          } else {
            await table.put(id, next)
          }
        }
        addKey(keysBySession, sessionId, id)
        dropKey(failedBySession, sessionId, id)
        return true
      } catch (error) {
        storageFailure(error)
        addKey(failedBySession, sessionId, id)
        return false
      }
    })
  }

  function snapshot(sessionIds) {
    if (closing !== undefined) {
      return Promise.resolve({ storage: inMemory ? 'memory' : 'unavailable', records: [], unreconciled: 0 })
    }
    return serial(async () => {
      await ensureOpen()
      const records = []
      const failedIds = new Set()
      for (const sessionId of sessionIds) {
        for (const id of failedBySession.get(sessionId) ?? []) failedIds.add(id)
      }
      const unreconciled = failedIds.size
      if (storage !== 'unavailable') {
        try {
          for (const sessionId of sessionIds) {
            for (const id of keysBySession.get(sessionId) ?? []) {
              const row = parseRecord(inMemory ? memory.get(id) : table.get(id))
              if (row.id !== id || row.sessionId !== sessionId) throw new TypeError('auxiliary usage index mismatch')
              records.push(row)
            }
          }
        } catch (error) {
          // A broken read is never rendered as an authoritative empty table.
          storageFailure(error)
          return { storage: 'unavailable', records: [], unreconciled }
        }
      }
      return { storage, records, unreconciled }
    })
  }

  function close() {
    return (closing ??= serial(async () => {
      keysBySession.clear()
      failedBySession.clear()
      memory?.clear()
      const handle = domain
      domain = undefined
      table = undefined
      await handle?.close?.()
    }))
  }

  return { record, snapshot, close }
}
