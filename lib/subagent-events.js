/**
 * Observe DSH subagent lifecycle edges without widening their payload.
 *
 * Mirrors `subagent/start` / `subagent/end` from `@deepseek-ai/dsh-subagent`
 * 0.3.0-rc.4. The host publishes `{ runId, provider, parentSessionId, id,
 * local }` and adds `{ stopReason, lastAssistantMessage? }` on the end edge.
 * Only those identity fields plus the enumerated terminal stop reason leave
 * this module: prompts, assistant output, diagnostics, and every other payload
 * field are dropped without being inspected.
 *
 * `ctx` is the plugin's own Cordis context. An unscoped (root) context sees
 * every subagent tree; a session-scoped context sees only the trees under its
 * scope, because the host dispatches both events through the tree-root carrier.
 * Both listeners belong to the context's fiber and are removed by Cordis when
 * the plugin unloads.
 *
 * State boundary: live runs are kept keyed by `runId` until the host publishes
 * their end, so the map is only bounded by the host's own concurrency. The
 * `maxRuns` option bounds only the FIFO of completed run ids used for
 * duplicate/late-result filtering. Live runs are never evicted.
 */

import { createPublisher } from './evidence.js'

/** Stop reasons defined by the 0.3.0-rc.4 `SubagentStopReasonMap`. */
const STOP_REASONS = new Set(['completed', 'aborted', 'error', 'max-tokens', 'refusal'])

/** Upper bound on remembered completed run ids (not live runs). */
export const MAX_TRACKED_RUNS = 1024

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0
}

/** Copy only the fields this observer needs, or return undefined for a malformed payload. */
function readRun(info) {
  if (info === null || typeof info !== 'object') return undefined
  const { runId, parentSessionId, id, provider, local } = info
  if (!isIdentifier(runId) || !isIdentifier(parentSessionId) || !isIdentifier(id)
    || !isIdentifier(provider) || typeof local !== 'boolean') return undefined
  return { runId, parentSessionId, childId: id, provider, local }
}

/**
 * Watch one Cordis context for published subagent runs.
 *
 * @param {object} ctx - the plugin's Cordis context (`ctx.on` required).
 * @param {(event: object) => unknown} emit - receives
 *   `{ event, runId, parentSessionId, childId, provider, local, stopReason? }`;
 *   exceptions and rejected promises are contained.
 * @param {{ maxRuns?: number }} [options] - completed-history bound override (tests).
 * @returns {() => void} idempotent disposer; Cordis also disposes on unload.
 */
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

  /** `runId` → start identity while the run is live (never evicted here). */
  const live = new Map()
  /** Completed `runId`s in completion order; bounded by `maxRuns`, FIFO eviction. */
  const completed = new Set()

  function rememberCompleted(runId) {
    completed.add(runId)
    if (completed.size > maxRuns) completed.delete(completed.values().next().value)
  }

  function onStart(info) {
    const run = readRun(info)
    if (run === undefined || live.has(run.runId) || completed.has(run.runId)) return
    // Record before publishing so reentrant or throwing consumers see the same state.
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
    // Freeze the terminal state before emitting so a late result cannot rewind it.
    live.delete(run.runId)
    rememberCompleted(run.runId)
    // An unknown stop reason is omitted rather than forwarded as free text.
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
    try { if (typeof offStart === 'function') offStart() } catch { /* Preserve registration error. */ }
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
