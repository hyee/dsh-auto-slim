
import { createPublisher } from './evidence.js'

const STOP_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'refusal'])

export const MAX_TRACKED_RUNS = 1024

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0
}

function readRun(info) {
  if (info === null || typeof info !== 'object') return undefined
  const { runId, parentSessionId, id, provider, local } = info
  if (!isIdentifier(runId) || !isIdentifier(parentSessionId) || !isIdentifier(id)
    || !isIdentifier(provider) || typeof local !== 'boolean') return undefined
  return { runId, parentSessionId, childId: id, provider, local }
}

export function watchSubagents(ctx, emit, options = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('watchSubagents: ctx must be a Cordis context exposing on()')
  }
  if (typeof emit !== 'function') {
    throw new TypeError('watchSubagents: emit must be a function')
  }
  const maxRuns = options?.maxRuns ?? MAX_TRACKED_RUNS
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1) {
    throw new TypeError('watchSubagents: options.maxRuns must be a positive safe integer')
  }
  const publish = createPublisher(ctx, emit, 'subagent-events')

  const live = new Map()
  const completed = new Set()

  function rememberCompleted(runId) {
    completed.add(runId)
    if (completed.size > maxRuns) completed.delete(completed.values().next().value)
  }

  function onStart(info) {
    const run = readRun(info)
    if (run === undefined || live.has(run.runId) || completed.has(run.runId)) return
    live.set(run.runId, run)
    publish({ event: 'subagent/start', ...run })
  }

  function onEnd(info) {
    const run = readRun(info)
    if (run === undefined) return
    const known = live.get(run.runId)
    if (known === undefined) return
    if (known.parentSessionId !== run.parentSessionId || known.childId !== run.childId
      || known.provider !== run.provider || known.local !== run.local) return
    live.delete(run.runId)
    rememberCompleted(run.runId)
    const stopReason = STOP_REASONS.has(info.stopReason) ? info.stopReason : undefined
    publish(stopReason === undefined
      ? { event: 'subagent/end', ...run }
      : { event: 'subagent/end', ...run, stopReason })
  }

  const offStart = ctx.on('subagent/start', onStart)
  let offEnd
  try {
    offEnd = ctx.on('subagent/end', onEnd)
  } catch (error) {
    try { if (typeof offStart === 'function') offStart() } catch {  }
    throw error
  }

  let disposed = false
  return function dispose() {
    if (disposed) return
    disposed = true
    try {
      if (typeof offStart === 'function') offStart()
    } finally {
      try {
        if (typeof offEnd === 'function') offEnd()
      } finally {
        live.clear()
        completed.clear()
      }
    }
  }
}
