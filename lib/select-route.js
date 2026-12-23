/**
 * Validate and preselect one complete model route before a step is prepared.
 *
 * Contract:
 *   - Callers invoke `selectRoute()` explicitly while the agent is idle or
 *     before the next step begins preparation. This module installs no
 *     `agent/request` listener, writes no request state, and never rewrites
 *     an already-prepared request.
 *   - Only `provider`, `model`, and an optional `reasoningEffort` are copied
 *     and forwarded. An omitted effort stays omitted: adapter defaults are
 *     validated by the host but never pinned into the selection. Other fields
 *     on the caller's selection are ignored.
 *   - Validation is strict and ordered: `llm.isModelInCatalog(provider, model)`
 *     must be exactly `true`, then `llm.resolveCallConfig()` must preserve the
 *     route and, when supplied, the exact explicit effort. Any failure rejects
 *     before `agent.model.select()`, so the previous selection remains in
 *     force; there is no fallback to a lower effort.
 *   - The current selection is snapshotted before the first asynchronous
 *     validation. If `agent.model.current()` changes before commit (for
 *     example an external native `agent.model.select()`), this call rejects
 *     with `SELECTION_STALE` and leaves the external value in force.
 *   - A caller `signal` cancels validation. A newer `selectRoute()` call for
 *     the same agent supersedes older in-flight validation; the older call
 *     rejects with `SELECTION_SUPERSEDED`.
 *   - `notifyModelSelection(sessionId)` interrupts non-committing in-flight
 *     validation for one Session after a `model/selection` event. It covers
 *     ABA changes that a snapshot comparison alone cannot see, skips the
 *     notification emitted by the task's own committing `select()`, and is a
 *     no-op for unknown or missing ids (fake agents without `session.id`
 *     still work).
 *   - Concurrent agents using the same `llm` instance share only an in-flight
 *     catalog membership query for the same provider and model. The entry is
 *     dropped when it settles or its last waiter leaves, so completed or
 *     pending queries never poison later calls. Capability resolution always
 *     runs per call.
 */

/** Latest validation per Agent, keyed weakly so live agents are not retained. */
const inFlightByAgent = new WeakMap()
/** Session id -> in-flight tasks waiting on external selection notifications. */
const inFlightBySession = new Map()
/** llm -> Map<catalog query key, entry> for in-flight catalog checks only. */
const inFlightCatalog = new WeakMap()

function routeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function supersededError() {
  return routeError(
    'SELECTION_SUPERSEDED',
    'selectRoute: selection validation was superseded by a newer selection for this agent',
  )
}

function staleError(message) {
  return routeError('SELECTION_STALE', `selectRoute: ${message}; refusing to overwrite the current selection`)
}

function callerAbortReason(signal) {
  if (signal !== undefined && signal.reason !== undefined) return signal.reason
  const error = new Error('selectRoute: selection validation was aborted')
  error.name = 'AbortError'
  error.code = 'SELECTION_ABORTED'
  return error
}

function copySelection(selection) {
  if (selection === null || typeof selection !== 'object' || Array.isArray(selection)) {
    throw new TypeError('selectRoute: selection must be an object with provider and model')
  }
  const { provider, model, reasoningEffort } = selection
  if (typeof provider !== 'string' || provider.length === 0) {
    throw new TypeError('selectRoute: selection.provider must be a non-empty string')
  }
  if (typeof model !== 'string' || model.length === 0) {
    throw new TypeError('selectRoute: selection.model must be a non-empty string')
  }
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || reasoningEffort.length === 0)) {
    throw new TypeError('selectRoute: selection.reasoningEffort must be a non-empty string when supplied')
  }
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

function sessionIdOf(agent) {
  const id = agent?.session?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/** Read only the fields that can change the route a prepared step would use. */
function snapshotCurrent(agentModel) {
  if (typeof agentModel.current !== 'function') return { supported: false }
  const current = agentModel.current()
  if (current === null || typeof current !== 'object') return { supported: true, value: undefined }
  return {
    supported: true,
    value: {
      provider: current.provider,
      model: current.model,
      reasoningEffort: current.reasoningEffort,
    },
  }
}

function currentMatches(snapshot, agentModel) {
  if (!snapshot.supported) return true
  if (typeof agentModel.current !== 'function') return false
  const current = agentModel.current()
  if (current === null || typeof current !== 'object') return snapshot.value === undefined
  if (snapshot.value === undefined) return false
  return current.provider === snapshot.value.provider
    && current.model === snapshot.value.model
    && current.reasoningEffort === snapshot.value.reasoningEffort
}

/**
 * Acquire one in-flight catalog membership check. `isModelInCatalog` is
 * model-specific, so only the exact (llm, provider, model) query is shared.
 * Completed queries are removed immediately and never cached.
 *
 * Exported for other route preflights (effort resolution) so they share the
 * same in-flight catalog query without duplicating its waiter bookkeeping.
 */
export function acquireCatalogCheck(llm, provider, model) {
  let queries = inFlightCatalog.get(llm)
  if (queries === undefined) {
    queries = new Map()
    inFlightCatalog.set(llm, queries)
  }
  const key = JSON.stringify([provider, model])
  let entry = queries.get(key)
  if (entry === undefined) {
    const created = { waiters: 0, promise: undefined }
    const remove = () => {
      if (queries.get(key) !== created) return
      queries.delete(key)
      if (queries.size === 0) inFlightCatalog.delete(llm)
    }
    created.promise = Promise.resolve()
      .then(() => llm.isModelInCatalog(provider, model))
      .then(
        (value) => {
          remove()
          return value
        },
        (error) => {
          remove()
          throw error
        },
      )
    // A waiter may leave while the host query is still pending; keep a late
    // rejection from becoming an unhandled rejection.
    created.promise.catch(() => {})
    queries.set(key, created)
    entry = created
  }
  entry.waiters += 1
  let released = false
  return {
    promise: entry.promise,
    release() {
      if (released) return
      released = true
      entry.waiters -= 1
      if (entry.waiters > 0) return
      if (queries.get(key) === entry) {
        queries.delete(key)
        if (queries.size === 0) inFlightCatalog.delete(llm)
      }
    },
  }
}

/**
 * Interrupt in-flight validations for one Session after a `model/selection`
 * event was recorded. Call this from the Session event observation with
 * `session.id`. A task that is currently committing its own selection is
 * skipped so its notification cannot cancel itself.
 *
 * @param {string} sessionId - host `agent.session.id` / Session id
 */
export function notifyModelSelection(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  const tasks = inFlightBySession.get(sessionId)
  if (tasks === undefined) return
  for (const task of [...tasks]) {
    if (task.committing) continue
    if (task.controller.signal.aborted) continue
    task.controller.abort(staleError('a model/selection notification arrived for this session during validation'))
  }
}

/**
 * Validate a route and apply it as the Agent's next selection.
 *
 * @param {object} options
 * @param {{ model: { current?(): object | undefined, select(selection: object): void }, session?: { id?: string } }} options.agent - live Agent
 * @param {{ isModelInCatalog(provider: string, model: string): Promise<boolean>, resolveCallConfig(config: object, signal?: AbortSignal): Promise<object> }} options.llm - host LLM service
 * @param {{ provider: string, model: string, reasoningEffort?: string }} options.selection - complete route to apply
 * @param {AbortSignal} [options.signal] - optional cancellation
 * @param {() => void} [options.beforeCommit] - called synchronously immediately
 *   before `agent.model.select()` commits; throwing cancels the commit
 * @returns {Promise<{ provider: string, model: string, reasoningEffort?: string }>} the copied selection passed to the agent
 */
export async function selectRoute(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('selectRoute: options must be an object')
  }
  const { agent, llm, selection, signal, beforeCommit } = options
  const agentModel = agent !== null && typeof agent === 'object' ? agent.model : undefined
  if (agent === null || typeof agent !== 'object' || agentModel === null || typeof agentModel !== 'object'
    || typeof agentModel.select !== 'function') {
    throw new TypeError('selectRoute: agent.model.select() is required')
  }
  if (llm === null || typeof llm !== 'object'
    || typeof llm.isModelInCatalog !== 'function' || typeof llm.resolveCallConfig !== 'function') {
    throw new TypeError('selectRoute: llm.isModelInCatalog() and llm.resolveCallConfig() are required')
  }
  if (beforeCommit !== undefined && typeof beforeCommit !== 'function') {
    throw new TypeError('selectRoute: beforeCommit must be a function when supplied')
  }

  const route = copySelection(selection)
  if (signal !== undefined) {
    if (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
      throw new TypeError('selectRoute: signal must be an AbortSignal when supplied')
    }
    if (signal.aborted) throw callerAbortReason(signal)
  }

  // Snapshot before any asynchronous validation and before this call starts
  // superseding an older one. If current() is absent (minimal fake agent),
  // commit-time staleness cannot be checked; notify() still works when an id
  // is present.
  const currentAtStart = snapshotCurrent(agentModel)
  const sessionId = sessionIdOf(agent)

  let state = inFlightByAgent.get(agent)
  if (state === undefined) {
    state = { token: 0, controller: undefined }
    inFlightByAgent.set(agent, state)
  }
  const token = ++state.token
  const controller = new AbortController()
  const previous = state.controller
  state.controller = controller
  const task = { controller, committing: false }
  if (sessionId !== undefined) {
    let tasks = inFlightBySession.get(sessionId)
    if (tasks === undefined) {
      tasks = new Set()
      inFlightBySession.set(sessionId, tasks)
    }
    tasks.add(task)
  }

  const onCallerAbort = () => {
    controller.abort(callerAbortReason(signal))
  }
  signal?.addEventListener('abort', onCallerAbort, { once: true })

  let rejectCancelled
  const cancelledPromise = new Promise((_, reject) => {
    rejectCancelled = reject
  })
  // The race may already be settled when this rejects; keep it handled.
  cancelledPromise.catch(() => {})
  const onAttemptAbort = () => {
    rejectCancelled(controller.signal.reason ?? staleError('validation was interrupted'))
  }
  controller.signal.addEventListener('abort', onAttemptAbort, { once: true })

  const cancellation = () => {
    if (signal?.aborted) return callerAbortReason(signal)
    if (state.token !== token) return supersededError()
    if (controller.signal.aborted) {
      return controller.signal.reason ?? staleError('validation was interrupted')
    }
    return undefined
  }
  const throwIfCancelled = () => {
    const error = cancellation()
    if (error !== undefined) throw error
  }
  const validate = async (operation) => {
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          throwIfCancelled()
          return operation()
        }),
        cancelledPromise,
      ])
    } catch (error) {
      throw cancellation() ?? error
    }
  }

  try {
    // A newer attempt owns the Agent from this point on.
    if (previous !== undefined) previous.abort(supersededError())

    throwIfCancelled()
    const catalogCheck = acquireCatalogCheck(llm, route.provider, route.model)
    let inCatalog
    try {
      inCatalog = await validate(() => catalogCheck.promise)
    } finally {
      catalogCheck.release()
    }
    throwIfCancelled()
    if (inCatalog !== true) {
      throw routeError(
        'SELECTION_NOT_IN_CATALOG',
        `selectRoute: ${route.provider}/${route.model} is not in the model catalog`,
      )
    }

    const config = {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    }
    const resolved = await validate(() => llm.resolveCallConfig(config, controller.signal))
    throwIfCancelled()
    if (resolved === null || typeof resolved !== 'object') {
      throw routeError(
        'SELECTION_CONFIG_UNUSABLE',
        `selectRoute: resolveCallConfig returned no call config for ${route.provider}/${route.model}`,
      )
    }
    if (resolved.provider !== route.provider || resolved.model !== route.model) {
      throw routeError(
        'SELECTION_ROUTE_CHANGED',
        `selectRoute: resolveCallConfig changed ${route.provider}/${route.model} to ${String(resolved.provider)}/${String(resolved.model)}`,
      )
    }
    if (route.reasoningEffort !== undefined && resolved.reasoningEffort !== route.reasoningEffort) {
      throw routeError(
        'SELECTION_EFFORT_NOT_APPLIED',
        `selectRoute: reasoningEffort "${route.reasoningEffort}" was not preserved for ${route.provider}/${route.model} (got ${resolved.reasoningEffort === undefined ? 'none' : JSON.stringify(resolved.reasoningEffort)}); refusing to select`,
      )
    }

    throwIfCancelled()
    if (!currentMatches(currentAtStart, agentModel)) {
      throw staleError('agent.model.current() changed during validation')
    }
    if (beforeCommit !== undefined) beforeCommit(route)
    task.committing = true
    try {
      agentModel.select(route)
    } finally {
      task.committing = false
    }
    return route
  } finally {
    task.committing = false
    if (sessionId !== undefined) {
      const tasks = inFlightBySession.get(sessionId)
      if (tasks !== undefined) {
        tasks.delete(task)
        if (tasks.size === 0) inFlightBySession.delete(sessionId)
      }
    }
    signal?.removeEventListener('abort', onCallerAbort)
    controller.signal.removeEventListener('abort', onAttemptAbort)
    if (state.controller === controller) state.controller = undefined
  }
}
