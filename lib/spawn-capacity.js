import { isTerminalStopReason } from './child-lifecycle.js'
import { serviceOf } from './ptc-surface.js'
import { abortInfo, failedResult, isNonArrayObject as isPlainObject, isNonEmptyString } from './runtime-contract.js'

const DEFAULT_CAPACITY_WAIT_MS = 1000
const DEFAULT_MAX_CAPACITY_QUEUE = 64
const MAX_TIMER_DELAY = 2_147_483_647

export function capacityStatus(subagents, parent) {
  if (subagents === null || typeof subagents !== 'object' || typeof subagents.capacityOf !== 'function') {
    return { ok: false, code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
  }
  let capacity
  try {
    capacity = subagents.capacityOf(parent)
  } catch {
    return { ok: false, code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
  }
  if (capacity === null || typeof capacity !== 'object'
    || !Number.isFinite(capacity.running) || !Number.isFinite(capacity.limit)) {
    return { ok: false, code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
  }
  if (Math.max(0, Math.floor(capacity.limit - capacity.running)) <= 0) {
    return { ok: false, code: 'NO_CAPACITY', reason: 'no-capacity' }
  }
  return { ok: true, running: capacity.running, limit: capacity.limit }
}

function capacityQueueFailure(code, reason, role, taskId, extra = {}) {
  const timedOut = code === 'CAPACITY_WAIT_TIMEOUT'
  return failedResult(
    code,
    timedOut
      ? 'no subagent capacity became available within the bounded wait; no attempt, child, or fallback was started'
      : code === 'CAPACITY_QUEUE_FULL'
        ? 'the bounded capacity wait queue is full; no attempt, child, or fallback was started'
        : 'the dispatcher was disposed before capacity admission; no attempt, child, or fallback was started',
    {
      ...extra,
      role,
      taskId,
      reason,
      field: 'capacity',
      ...(timedOut ? { timedOut: true } : {}),
      nextAction: timedOut
        ? 'Wait for an active subagent to finish, then retry when capacity is verified; no child was started by this call.'
        : code === 'CAPACITY_QUEUE_FULL'
          ? 'Wait for queued delegations to finish, then retry once capacity is available; nothing was queued or started by this call.'
          : 'Start a new dispatch only after the plugin is available again; nothing was started by this call.',
    },
  )
}

export function capacityFailure(status, extra = {}) {
  return failedResult(
    status.code,
    status.code === 'NO_CAPACITY'
      ? 'no subagent capacity is available for this dispatch; no judge, attempt, or child was started'
      : 'subagent capacity could not be determined for this dispatch; no judge, attempt, or child was started',
    {
      ...extra,
      reason: status.reason,
      field: 'capacity',
      nextAction: status.code === 'NO_CAPACITY'
        ? 'Wait for an active subagent to finish, then retry when capacity is free; nothing was queued or started automatically.'
        : 'Check the host capacity signal and retry only after capacity is verified; nothing was queued or started automatically.',
    },
  )
}

// Per dispatcher: keep local holds until the caller releases the actual task, not just its queue ticket.
export function createSpawnCapacity(ctx, options) {
  const { emitGate, emitProgress } = options
  let disposed = false
  const capacityWaitMs = options.capacityWaitMs ?? DEFAULT_CAPACITY_WAIT_MS
  if (!Number.isSafeInteger(capacityWaitMs) || capacityWaitMs < 0 || capacityWaitMs > MAX_TIMER_DELAY) {
    throw new TypeError('createDispatcher: options.capacityWaitMs must be a non-negative safe integer within timer bounds')
  }
  const maxCapacityQueue = options.maxCapacityQueue ?? DEFAULT_MAX_CAPACITY_QUEUE
  if (!Number.isSafeInteger(maxCapacityQueue) || maxCapacityQueue < 1) {
    throw new TypeError('createDispatcher: options.maxCapacityQueue must be a positive safe integer')
  }
  const capacityWaiters = new Map()
  const capacityHolds = new Set()
  let capacityDisposers = []
  let capacityListening = false
  const pendingCapacityPumps = new Set()
  let capacityPumpScheduled = false

  function disposeCapacityListeners() {
    capacityListening = false
    const disposers = capacityDisposers
    capacityDisposers = []
    while (disposers.length > 0) {
      try {
        disposers.pop()()
      } catch {
      }
    }
  }

  function cleanupCapacityListenersIfIdle() {
    if (!capacityListening) return
    let waiting = false
    for (const queue of capacityWaiters.values()) {
      if (queue.length > 0) {
        waiting = true
        break
      }
    }
    if (!waiting && capacityHolds.size === 0) disposeCapacityListeners()
  }

  function findCapacityPermit(info) {
    if (!isPlainObject(info) || typeof info.id !== 'string' || typeof info.parentSessionId !== 'string') return undefined
    for (const permit of capacityHolds) {
      if (!permit.released && permit.parentId === info.parentSessionId && permit.childId === info.id) return permit
    }
    return undefined
  }

  function onCapacityStart(info) {
    try {
      if (!isNonEmptyString(info?.runId)) return
      const permit = findCapacityPermit(info)
      if (permit === undefined || permit.phase !== 'pending') return
      permit.phase = 'visible'
      permit.runId = info.runId
      scheduleCapacityPump(permit.parentId)
    } catch {
    }
  }

  function onCapacityEnd(info) {
    try {
      if (!isPlainObject(info) || typeof info.parentSessionId !== 'string'
        || !isNonEmptyString(info.runId) || !isTerminalStopReason(info.stopReason)) return
      const permit = findCapacityPermit(info)
      // A continuation also needs the committed turn end; only finalizeContinuation can prove it.
      if (permit?.runId === info.runId && !permit.cancelling?.continuation) permit.phase = 'ending'
      scheduleCapacityPump(info.parentSessionId)
    } catch {
    }
  }

  function ensureCapacityListeners() {
    if (capacityListening) return true
    const disposers = []
    try {
      const offStart = ctx.on('subagent/start', onCapacityStart)
      if (typeof offStart !== 'function') throw new Error('subagent/start listener disposer unavailable')
      disposers.push(offStart)
      const offEnd = ctx.on('subagent/end', onCapacityEnd)
      if (typeof offEnd !== 'function') throw new Error('subagent/end listener disposer unavailable')
      disposers.push(offEnd)
    } catch {
      while (disposers.length > 0) {
        try { disposers.pop()() } catch {  }
      }
      return false
    }
    capacityDisposers = disposers
    capacityListening = true
    return true
  }

  function scheduleCapacityPump(parentId) {
    if (disposed || !isNonEmptyString(parentId)) return
    pendingCapacityPumps.add(parentId)
    if (capacityPumpScheduled) return
    capacityPumpScheduled = true
    queueMicrotask(() => {
      capacityPumpScheduled = false
      const parents = [...pendingCapacityPumps]
      pendingCapacityPumps.clear()
      for (const id of parents) {
        if (!disposed) pumpCapacity(id)
      }
    })
  }

  function availableSpawnCapacity(parentId, capacity, ownPermit) {
    if (!capacity.ok) return 0
    let local = 0
    let visible = 0
    for (const permit of capacityHolds) {
      if (permit === ownPermit || permit.released || permit.parentId !== parentId) continue
      if (permit.phase === 'visible') {
        try {
          if (!permit.cancelling || serviceOf(ctx, 'agents')?.get(permit.childId) === permit.cancelling.child) {
            visible++
            continue
          }
        } catch {}
      }
      local++
    }
    // The host counts stopping children until end. Its aggregate cannot cover two visible permits with one slot.
    return Math.floor(capacity.limit - Math.max(capacity.running, visible)) - local
  }

  function continuationCapacity(subagents, parent, parentId, permit) {
    const capacity = capacityStatus(subagents, parent)
    // An admitted recovery is ahead of any remaining waiters and already holds its own slot.
    if (permit && capacity.ok && availableSpawnCapacity(parentId, capacity, permit) <= 0) {
      return { ok: false, code: 'NO_CAPACITY', reason: 'no-capacity' }
    }
    return capacity
  }

  function grantCapacityPermit(subagents, parent, parentId) {
    const permit = {
      parentId,
      subagents,
      parent,
      childId: undefined,
      phase: 'pending',
      released: false,
    }
    capacityHolds.add(permit)
    return permit
  }

  function takeCapacityWaiter(waiter) {
    if (waiter.settled) return false
    waiter.settled = true
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    if (waiter.onAbort !== undefined) {
      try { waiter.signal.removeEventListener('abort', waiter.onAbort) } catch {  }
      waiter.onAbort = undefined
    }
    const queue = capacityWaiters.get(waiter.parentId)
    if (queue !== undefined) {
      const index = queue.indexOf(waiter)
      if (index !== -1) queue.splice(index, 1)
      if (queue.length === 0) capacityWaiters.delete(waiter.parentId)
    }
    return true
  }

  function settleCapacityWaiter(waiter, outcome) {
    if (!takeCapacityWaiter(waiter)) return false
    waiter.resolve(outcome)
    return true
  }

  function abortCapacityWaiter(waiter) {
    if (!settleCapacityWaiter(waiter, {
      error: {
        status: 'aborted',
        role: waiter.role,
        taskId: waiter.taskId,
        ...abortInfo(waiter.signal),
      },
    })) return
    emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'cancelled', 'aborted')
    scheduleCapacityPump(waiter.parentId)
    cleanupCapacityListenersIfIdle()
  }

  function timeoutCapacityWaiter(waiter) {
    if (!settleCapacityWaiter(waiter, {
      error: capacityQueueFailure('CAPACITY_WAIT_TIMEOUT', 'capacity-timeout', waiter.role, waiter.taskId, {
        waitedMs: capacityWaitMs,
      }),
    })) return
    emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'failed', 'NO_CAPACITY')
    emitGate(waiter.taskId, waiter.revision, 'no-capacity')
    scheduleCapacityPump(waiter.parentId)
    cleanupCapacityListenersIfIdle()
  }

  function pumpCapacity(parentId) {
    if (disposed) return
    const queue = capacityWaiters.get(parentId)
    if (queue === undefined || queue.length === 0) {
      cleanupCapacityListenersIfIdle()
      return
    }
    const head = queue[0]
    const capacity = capacityStatus(head.subagents, head.parent)
    if (!capacity.ok) {
      if (capacity.code === 'CAPACITY_UNAVAILABLE') {
        for (const waiter of [...queue]) {
          if (!settleCapacityWaiter(waiter, {
            error: capacityFailure(capacity, { role: waiter.role, taskId: waiter.taskId }),
          })) continue
          emitGate(waiter.taskId, waiter.revision, capacity.reason)
          emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'failed', capacity.code)
        }
        cleanupCapacityListenersIfIdle()
        return
      }
      return
    }
    let available = availableSpawnCapacity(parentId, capacity)
    while (available > 0 && queue.length > 0) {
      const waiter = queue[0]
      takeCapacityWaiter(waiter)
      const error = waiter.dependencyError?.()
      if (error !== undefined) {
        waiter.resolve({ error })
        continue
      }
      const permit = grantCapacityPermit(waiter.subagents, waiter.parent, parentId)
      waiter.onQueueState?.('pending')
      waiter.resolve({ permit, waited: true, before: waiter.before })
      available -= 1
    }
    cleanupCapacityListenersIfIdle()
  }

  async function acquireSpawnCapacity(input) {
    const { subagents, parent, parentId, role, taskId, revision, signal, onQueueState, dependencyError } = input
    if (disposed) return { error: failedResult('DISPATCHER_DISPOSED', 'dispatcher has been disposed', { role, taskId }) }
    if (signal.aborted) {
      return { error: { status: 'aborted', role, taskId, ...abortInfo(signal) } }
    }
    const listenersReady = ensureCapacityListeners()
    const capacity = capacityStatus(subagents, parent)
    if (!capacity.ok && capacity.code === 'CAPACITY_UNAVAILABLE') {
      emitGate(taskId, revision, capacity.reason)
      emitProgress(parentId, taskId, role, 'failed', capacity.code)
      cleanupCapacityListenersIfIdle()
      return { error: capacityFailure(capacity, { role, taskId }) }
    }
    const queue = capacityWaiters.get(parentId)
    const available = availableSpawnCapacity(parentId, capacity)
    if ((queue === undefined || queue.length === 0) && available > 0) {
      const error = dependencyError?.()
      if (error !== undefined) {
        cleanupCapacityListenersIfIdle()
        return { error }
      }
      return { permit: grantCapacityPermit(subagents, parent, parentId) }
    }
    if (!listenersReady) {
      const unavailable = { code: 'CAPACITY_UNAVAILABLE', reason: 'capacity-unavailable' }
      emitGate(taskId, revision, unavailable.reason)
      emitProgress(parentId, taskId, role, 'failed', unavailable.code)
      cleanupCapacityListenersIfIdle()
      return { error: capacityFailure(unavailable, { role, taskId }) }
    }
    if ((queue?.length ?? 0) >= maxCapacityQueue) {
      emitProgress(parentId, taskId, role, 'failed', 'NO_CAPACITY')
      emitGate(taskId, revision, 'no-capacity')
      cleanupCapacityListenersIfIdle()
      return {
        error: capacityQueueFailure('CAPACITY_QUEUE_FULL', 'queue-limit', role, taskId, {
          queueLimit: maxCapacityQueue,
        }),
      }
    }
    return await new Promise(resolve => {
      const waiter = {
        parentId, subagents, parent, role, taskId, revision, signal,
        settled: false, timer: undefined, onAbort: undefined, resolve, dependencyError,
        onQueueState,
      }
      let list = capacityWaiters.get(parentId)
      if (list === undefined) {
        list = []
        capacityWaiters.set(parentId, list)
      }
      list.push(waiter)
      onQueueState?.('queued')
      waiter.onAbort = () => abortCapacityWaiter(waiter)
      signal.addEventListener('abort', waiter.onAbort, { once: true })
      if (signal.aborted) {
        abortCapacityWaiter(waiter)
        return
      }
      waiter.timer = setTimeout(() => timeoutCapacityWaiter(waiter), capacityWaitMs)
      waiter.before = input.snapshot?.()
      emitProgress(parentId, taskId, role, 'waiting')
      scheduleCapacityPump(parentId)
    })
  }

  function bindCapacityPermitChild(permit, childId) {
    if (permit === undefined || permit === null || permit.released || !isNonEmptyString(childId)) return
    permit.childId = childId
    permit.runId = undefined
    permit.phase = 'pending'
  }

  function releaseCapacityPermit(permit) {
    if (permit === undefined || permit === null || permit.released) return
    permit.released = true
    permit.phase = 'released'
    capacityHolds.delete(permit)
    scheduleCapacityPump(permit.parentId)
    cleanupCapacityListenersIfIdle()
  }

  function cancelAllCapacityWaiters() {
    disposed = true
    const pending = []
    for (const queue of capacityWaiters.values()) pending.push(...queue)
    for (const waiter of pending) {
      if (!settleCapacityWaiter(waiter, {
        error: capacityQueueFailure('DISPATCHER_DISPOSED', 'dispatcher-disposed', waiter.role, waiter.taskId),
      })) continue
      emitProgress(waiter.parentId, waiter.taskId, waiter.role, 'cancelled', 'aborted')
    }
    pendingCapacityPumps.clear()
    disposeCapacityListeners()
  }

  function clearCapacityResources() {
    disposeCapacityListeners()
    for (const permit of [...capacityHolds]) {
      permit.released = true
      permit.phase = 'released'
    }
    capacityHolds.clear()
    capacityWaiters.clear()
    pendingCapacityPumps.clear()
  }

  function trackCancellation(permit, run, subagents, parent, parentId) {
    if (run.continuation) {
      permit = grantCapacityPermit(subagents, parent, parentId)
      permit.childId = run.childId
      permit.runId = run.runId
      permit.phase = 'visible'
    }
    permit.cancelling = run
    return permit
  }

  function markEnding(permit) {
    if (permit && !permit.released) permit.phase = 'ending'
  }

  return {
    acquire: acquireSpawnCapacity,
    bind: bindCapacityPermitChild,
    find: findCapacityPermit,
    trackCancellation, markEnding,
    continuationCapacity,
    release: releaseCapacityPermit,
    cancelAll: cancelAllCapacityWaiters,
    clear: clearCapacityResources,
  }
}
