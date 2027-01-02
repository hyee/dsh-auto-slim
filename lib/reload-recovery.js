import { isChildLifecycleEvent, isTerminalStopReason } from './child-lifecycle.js'
import { SPAWN_PROVIDER } from './observation-evidence.js'
import { isNonEmptyString } from './runtime-contract.js'

const CORDIS_ROOT = Symbol.for('cordis.root')
const STORE = Symbol.for('dsh-auto-slim.reload-handoffs')
const states = globalThis[STORE] ??= new WeakMap()
const MAX_PENDING_HANDOFFS = 64

function stateOf(ctx) {
  let root
  try {
    root = ctx?.[CORDIS_ROOT]
  } catch {
    return undefined
  }
  if (root === null || (typeof root !== 'object' && typeof root !== 'function')) return undefined
  let state = states.get(root)
  if (state === undefined) {
    state = { pending: new Map(), subscription: undefined }
    states.set(root, state)
  }
  return state
}

function handoffOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { parentId, childId, taskId, role, attemptId } = value
  if (![parentId, childId, taskId, role, attemptId].every(isNonEmptyString)) return undefined
  return { parentId, childId, taskId, role, attemptId,
    ...(value.stopProof ? { stopProof: value.stopProof } : {}) }
}

function keyOf(handoff) {
  return [handoff.parentId, handoff.childId, handoff.taskId, handoff.attemptId].join('\u0000')
}

// Cordis aborts the fiber, waits for its tasks, then disposes ctx.on effects in parallel.
// Fence and stop children in that window, while their matching end events are still observable.
export function keepReloadObservers(fiber, dispose) {
  const signal = fiber.signal
  const drained = Promise.withResolvers()
  void fiber.task(() => drained.promise)
  signal.addEventListener('abort', () => {
    // The registered disposer returns the same promise and reports its original error.
    void dispose().then(drained.resolve, drained.resolve)
  }, { once: true })
}

// The parent survives a plugin reload. Its tree-scoped event is the only stop
// witness left for an accepted sendMessage run after the old observers close.
export function watchWriterStop(parentCtx, { parentId, childId, runId, lockId }, confirm) {
  const off = parentCtx.on('subagent/end', info => {
    if (!isChildLifecycleEvent(info, childId, parentId) || info.runId !== runId
      || info.local !== true || info.provider !== SPAWN_PROVIDER || !isTerminalStopReason(info.stopReason)) return
    off()
    confirm(lockId, childId)
  })
}

const HANDOFF_WAIT_MS = 10_000

function reportIssue(state, entry, reason) {
  if (entry.reported) return
  // The publisher's ledger is closed, but it can still wake the parent between generations.
  const notify = state?.subscription?.report ?? entry.report
  if (!notify) return
  entry.reported = true
  notify(entry.handoff, reason)
}

function finish(state, entry, reason) {
  if (state.pending.get(entry.key) !== entry) return
  state.pending.delete(entry.key)
  clearTimeout(entry.timer)
  if (reason) reportIssue(state, entry, reason)
}

// Keep a reservation until the consumer answers. Only a known pre-send refusal
// can be offered to another generation; an ambiguous send must never be replayed.
async function deliver(state, entry) {
  const listener = state.subscription?.listener
  if (!listener || entry.owner || !state.pending.has(entry.key)) return
  entry.owner = listener
  try {
    const result = await listener([entry.handoff], entry.controller.signal)
    if (result?.code === 'PARENT_UNAVAILABLE' || result?.code === 'RELOAD_NOT_STARTED') {
      entry.owner = undefined
      if (entry.expired) return finish(state, entry, 'reload-unclaimed')
      if (state.subscription?.listener !== listener) void deliver(state, entry)
      return
    }
    finish(state, entry)
  } catch {
    finish(state, entry, 'reload-consumer-failed')
  }
}

export function publishReloadHandoffs(ctx, handoffs, report) {
  const state = stateOf(ctx)
  for (const value of handoffs) {
    const handoff = handoffOf(value)
    if (!handoff) continue
    const key = keyOf(handoff)
    if (state?.pending.has(key)) continue
    if (!state || state.pending.size >= MAX_PENDING_HANDOFFS) {
      reportIssue(state, { handoff, report }, state ? 'reload-queue-full' : 'reload-unavailable')
      continue
    }
    const entry = { handoff, key, report, controller: new AbortController() }
    state.pending.set(key, entry)
    entry.timer = setTimeout(() => {
      entry.expired = true
      if (!entry.owner) finish(state, entry, 'reload-unclaimed')
      else reportIssue(state, entry, 'reload-in-progress')
    }, HANDOFF_WAIT_MS)
    entry.timer.unref?.()
    void deliver(state, entry)
  }
}

export function subscribeReloadHandoffs(ctx, listener, report) {
  const state = stateOf(ctx)
  if (!state || typeof listener !== 'function') return () => {}
  const subscription = { listener, report }
  state.subscription = subscription
  for (const entry of state.pending.values()) void deliver(state, entry)
  const off = ctx.on?.('agent/created', ({ agent }) => {
    if (state.subscription !== subscription) return
    for (const entry of state.pending.values()) {
      if (entry.handoff.parentId === agent.session.id) void deliver(state, entry)
    }
  })
  return () => {
    off?.()
    if (state.subscription === subscription) state.subscription = undefined
  }
}

export function cancelReloadHandoff(ctx, parentId, childId, role) {
  const state = stateOf(ctx)
  if (!state) return
  for (const entry of state.pending.values()) {
    const task = entry.handoff
    if (task.parentId !== parentId || task.childId !== childId || task.role !== role) continue
    entry.controller.abort()
    finish(state, entry)
    return task
  }
}
