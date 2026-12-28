import { isDeepStrictEqual } from 'node:util'
import { storageKeyOf } from './auto-decision-store.js'

export const LEGACY_AUXILIARY_DOMAIN = 'dsh_auto_slim_aux_usage'
const TABLE = 'calls'
const VERSION = 1
const ID_LIMIT = 512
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
  if (Number.isSafeInteger(value.recordedAt) && value.recordedAt >= 0) normalized.recordedAt = value.recordedAt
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
  name: LEGACY_AUXILIARY_DOMAIN,
  version: VERSION,
  layout: 'per-record',
  tables: Object.freeze({ [TABLE]: Object.freeze({ valueSchema: VALUE_SCHEMA }) }),
})

export async function migrateAuxiliary(facility, domain, { now, limit, fold, snapshot, step }) {
  const marker = domain.global.get()
  if (marker.complete) return { complete: true, baseline: marker.baseline }
  const table = domain.table('owners')
  const baseline = marker.baseline ?? now()
  const state = { schema: 2, dirty: true, overflow: marker.baseline !== undefined, complete: false, baseline }
  if (marker.baseline === undefined && [...table.entries()].length) throw new Error('missing migration marker')
  await step(domain.global.set(state))
  const legacy = await step(facility.open(DOMAIN_SPEC), true)
  const owners = new Map()
  try {
    const seen = new Set()
    for (const [id, raw] of legacy.table(TABLE).entries()) {
      const row = parseRecord(raw)
      if (id !== row.id || seen.has(id)) throw new Error('invalid auxiliary key')
      seen.add(id)
      const key = storageKeyOf(row.sessionId)
      if (!owners.has(key)) owners.set(key, { buckets: new Map() })
      fold(owners.get(key), row, baseline)
    }
  } finally {
    await step(legacy.close())
  }
  if (owners.size > limit) {
    // All imported owners share the same baseline, so only the stable tie-breaker applies.
    for (const key of [...owners.keys()].sort().slice(0, owners.size - limit)) owners.delete(key)
    state.overflow = true
  }
  for (const [key, owner] of owners) {
    const record = snapshot(owner)
    if (!isDeepStrictEqual(table.get(key), record)) await step(table.put(key, record))
  }
  const saved = [...table.entries()]
  if (saved.length !== owners.size || new Set(saved.map(([key]) => key)).size !== owners.size)
    throw new Error('auxiliary retention mismatch')
  for (const [key, record] of saved) {
    if (!owners.has(key) || !isDeepStrictEqual(record, snapshot(owners.get(key)))) throw new Error('auxiliary snapshot mismatch')
  }
  await step(domain.global.set({ ...state, complete: true, dirty: false }))
  return { complete: true, baseline }
}
