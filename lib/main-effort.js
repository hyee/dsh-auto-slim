/**
 * Main-session reasoning-effort controller.
 *
 * The host captures a step's model selection before it runs `agent/pre-step`,
 * so the only point where a main conversation's effort can still be chosen for
 * the user message that was just submitted is before the message enters the
 * host inbox. This module therefore wraps only `agent.followup` and
 * `agent.steer` on genuinely main sessions (no `subagent`/`side`/`rewind`
 * origin and no delegation depth) and never installs an `agent/request`
 * listener or rewrites an in-flight request.
 *
 * Active modes (`config.enabled !== false` and `config.mainEffort` not
 * `follow`/absent/empty):
 *   - Only a real user text task (source kind `user`, no context form, at
 *     least one non-whitespace text block) is judged. Notices, tool output,
 *     goal/continuation input and image-only input pass straight through.
 *   - Before that message is enqueued, `resolveEffort()` is awaited with the
 *     session's current route and the plain task text, then `selectRoute()`
 *     applies the complete selection. Only then is the original host method
 *     called.
 *   - The wrapper returns immediately, exactly like the host's void methods.
 *     Work is serialized per Agent: at most one judgement runs for an Agent,
 *     messages are delivered in call order and at most once.
 *   - A steer aimed at a running turn is passed through synchronously (the
 *     running turn keeps its captured route). A follow-up sent while a turn
 *     runs waits for that turn to stop, and no selection is applied while a
 *     turn is running.
 *   - Judgement has a bounded delay: `config.auto.timeoutMs` when it is a
 *     positive safe integer, otherwise 5 s. Dynamic Auto additionally gets a
 *     1 s grace after its own normalized judge timeout so the effort module's
 *     configured failure fallback can settle before this controller gives up.
 *     A timeout, a rejected route or an unsupported effort delivers the
 *     message unchanged rather than losing it.
 *   - A manual `model/selection` event for the session (anything that is not
 *     this module's own commit) aborts an in-flight judgement and stops
 *     automatic selection for that conversation until the effective
 *     `mainEffort`, `auto`, or `enabled` setting changes. Saving unrelated
 *     settings (role prompts, council options, delegation strategy, ...) does
 *     not lift that manual takeover. The plugin's own selection is recognized
 *     by its synchronous session append when `selectRoute()` commits.
 *   - A non-disable configuration change during a judgement does not cancel
 *     that already started operation: the captured snapshot decides that
 *     turn, and the new configuration is used from the next message. Changes
 *     are applied only to future operations; already sent requests are never
 *     rewritten.
 *   - Cancellation is never resurrected: a disposed Agent, an aborted
 *     lifetime signal, or a cancelled turn that cleared the host inbox drops
 *     held work and prevents a late judge completion from selecting or
 *     delivering anything. Closing the plugin is different: it aborts pending
 *     judgements so no stale automatic selection is committed, but hands every
 *     accepted message to the host's original method unchanged and in order.
 *   - The live plugin switch arrives as a volatile `enabled=false` update
 *     without an unmount. When any Agent still has a held message, that update
 *     aborts the pending judge/selection and hands the held messages to the
 *     host unchanged in queue order, exactly once. The mount and its wrappers
 *     stay active, no manual stop is recorded, and re-enabling judges new
 *     messages normally. Idle controllers never normalize configuration for
 *     this notification.
 *
 * `whenIdle()` is deliberately not wrapped. Input held here is not in the
 * host inbox yet, so `agent.whenIdle()` can resolve while a judgement is still
 * pending; callers that need a barrier over accepted input must observe the
 * host's own status or session events after this controller delivers.
 *
 * No host settings document is read here. The only configuration access is the
 * plugin's own lazy store (`current()`), read at the moment a user task
 * starts; a missing `mainEffort` means `follow`.
 */

import { resolveEffort as defaultResolveEffort } from './effort.js'
import { selectRoute } from './select-route.js'
import { normalizeAutoSettings } from './auto.js'

const SKIPPED_ORIGINS = new Set(['subagent', 'side', 'rewind'])
const FOLLOW = 'follow'
const DEFAULT_JUDGEMENT_TIMEOUT_MS = 5000
const DYNAMIC_FALLBACK_GRACE_MS = 1000
const ABORT_CODE = 'MAIN_EFFORT_CANCELLED'

let taskSequence = 0

function nextTaskId(sessionId) {
  taskSequence += 1
  return `main-effort:${sessionId ?? 'session'}:${taskSequence}`
}

function abortReason(kind) {
  const error = new Error(`main-effort: ${kind}`)
  error.code = ABORT_CODE
  error.kind = kind
  return error
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function selectionOf(value) {
  if (value === null || typeof value !== 'object') return undefined
  const { provider, model, reasoningEffort } = value
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return {
    provider,
    model,
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
  }
}

function selectionsMatch(left, right) {
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

function sessionIdOf(agent) {
  try {
    const id = agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id
    return typeof id === 'string' && id.length > 0 ? id : undefined
  } catch {
    return undefined
  }
}

/** Skip every child/derived conversation; only genuine main sessions qualify. */
function isMainSession(agent) {
  if (agent === null || typeof agent !== 'object') return false
  let session
  try {
    session = agent.session
  } catch {
    return false
  }
  if (session === null || typeof session !== 'object') return false
  let header
  try {
    header = session.header
  } catch {
    header = undefined
  }
  let origin
  let depth
  if (header !== null && typeof header === 'object') {
    origin = header.origin
    depth = header.delegationDepth
  }
  if (origin === undefined) {
    try {
      origin = session.origin
    } catch {
      origin = undefined
    }
  }
  if (origin !== undefined && SKIPPED_ORIGINS.has(origin)) return false
  if (depth === undefined) {
    try {
      depth = session.delegationDepth
    } catch {
      depth = undefined
    }
  }
  if (typeof depth === 'number' && Number.isFinite(depth) && depth > 0) return false
  return true
}

/** A configured effort mode; absent/false/follow all mean "leave the host alone". */
function mainModeOf(config) {
  if (config === null || typeof config !== 'object') return FOLLOW
  if (config.enabled === false) return FOLLOW
  const effort = config.mainEffort
  if (typeof effort !== 'string' || effort.length === 0 || effort === FOLLOW) return FOLLOW
  return effort
}

function judgeModelKey(judgeModel) {
  if (judgeModel !== null && typeof judgeModel === 'object') {
    return [
      typeof judgeModel.provider === 'string' ? judgeModel.provider : '',
      typeof judgeModel.model === 'string' ? judgeModel.model : '',
    ]
  }
  return judgeModel
}

/**
 * Only the settings that can change this controller's own behaviour take part
 * in the manual-takeover comparison. Default materialisation is normalized so
 * saving the same effective auto settings is not treated as a change. Role
 * prompts, council options, schemes, delegation strategy and other unrelated
 * settings are deliberately absent.
 */
function configKey(config) {
  if (config === null || typeof config !== 'object') return FOLLOW
  let auto
  try {
    auto = config.auto
  } catch {
    auto = undefined
  }
  let autoKey
  try {
    const normalized = normalizeAutoSettings(auto)
    autoKey = [
      normalized.mode,
      judgeModelKey(normalized.judgeModel),
      normalized.timeoutMs,
      normalized.failure,
    ]
  } catch {
    autoKey = null
  }
  return JSON.stringify([
    config.enabled !== false,
    typeof config.mainEffort === 'string' ? config.mainEffort : FOLLOW,
    autoKey,
  ])
}

function judgementTimeoutOf(config, mode) {
  let value
  try {
    value = config?.auto?.timeoutMs
  } catch {
    value = undefined
  }
  const base = typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_JUDGEMENT_TIMEOUT_MS
  if (mode !== 'dynamic') return base
  // The dynamic policy normalizes its own judge timeout and returns a local or
  // model-default fallback when that timeout fires. Give that fallback room to
  // finish instead of pre-empting it with this controller's safety bound.
  try {
    return normalizeAutoSettings(config?.auto).timeoutMs + DYNAMIC_FALLBACK_GRACE_MS
  } catch {
    return base + DYNAMIC_FALLBACK_GRACE_MS
  }
}

/**
 * Read the current configuration and lift a manual-takeover stop only when a
 * meaningful `mainEffort`, `auto`, or `enabled` value differs from the value
 * that was in force when the user took over. An arbitrary settings save (for
 * example a role prompt or council change) increments the store revision but
 * leaves this key intact and must not re-enable automatic selection.
 */
function observeConfig(state, store) {
  const config = store.current()
  const key = configKey(config)
  if (state.manualStopped && state.stoppedKey !== undefined && key !== state.stoppedKey) {
    state.manualStopped = false
  }
  state.lastKey = key
  return config
}

/**
 * Record that the user took over the conversation's model/effort choice.
 * The baseline is read now (not at the last message) so a configuration save
 * that happened before the takeover cannot be mistaken for one after it.
 */
function stopForManualTakeover(state, store) {
  state.manualStopped = true
  try {
    state.lastKey = configKey(store.current())
  } catch {
    // Keep the last observed baseline; the stop itself still holds.
  }
  state.stoppedKey = state.lastKey
}

function readCurrent(agent) {
  try {
    const current = agent?.model?.current?.()
    if (current === null || typeof current !== 'object') return undefined
    if (typeof current.provider !== 'string' || current.provider.length === 0) return undefined
    if (typeof current.model !== 'string' || current.model.length === 0) return undefined
    return { provider: current.provider, model: current.model }
  } catch {
    return undefined
  }
}

function agentIsGone(agent) {
  try {
    return agent?.lifetimeSignal?.aborted === true
  } catch {
    return false
  }
}

/**
 * The plain task text of a real user message, or undefined when this message
 * is not a user text task (notice, tool/continuation source, context form,
 * image-only, non-user role).
 */
function userTaskText(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined
  if (message.role !== undefined && message.role !== 'user') return undefined
  const source = message.source
  if (source === null || typeof source !== 'object' || source.kind !== 'user') return undefined
  if (source.form !== undefined) return undefined
  const content = message.content
  if (!Array.isArray(content)) return undefined
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string' || block.text.trim() === '') continue
    parts.push(block.text)
  }
  if (parts.length === 0) return undefined
  return parts.join('\n')
}

/** Await a host operation while a controller abort still settles the wait promptly. */
function abortable(promise, signal) {
  if (signal === undefined) return Promise.resolve(promise)
  if (signal.aborted) return Promise.reject(signal.reason ?? abortReason('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? abortReason('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function isBusy(state) {
  let status
  try {
    status = state.agent.status
  } catch {
    status = undefined
  }
  if (status === 'running') return true
  if (status === 'idle') return false
  return state.running === true
}

function pendingInboxCount(agent) {
  try {
    const inbox = agent?.inbox
    if (inbox === null || typeof inbox !== 'object') return undefined
    const nextTurn = Array.isArray(inbox.nextTurn) ? inbox.nextTurn.length : undefined
    const nextStep = Array.isArray(inbox.nextStep) ? inbox.nextStep.length : undefined
    if (nextTurn === undefined && nextStep === undefined) return undefined
    return (nextTurn ?? 0) + (nextStep ?? 0)
  } catch {
    return undefined
  }
}

function releaseIdleWaiters(state) {
  if (state.idleWaiters.size === 0) return
  const waiters = [...state.idleWaiters]
  state.idleWaiters.clear()
  for (const resolve of waiters) resolve()
}

async function waitForIdleOrDrop(state, job) {
  while (!state.gone && !job.dropped && isBusy(state)) {
    await new Promise((resolve) => {
      state.idleWaiters.add(resolve)
    })
  }
}

function deliverUnmodified(state, job) {
  if (job.dropped || job.delivered) return false
  if (agentIsGone(state.agent)) return false
  const original = state.originals[job.method]
  if (typeof original !== 'function') return false
  job.delivered = true
  try {
    original.call(state.agent, job.message, ...job.rest)
  } catch {
    // The host method's own failure must not become an unhandled rejection in
    // fire-and-forget controller work, and the message is not retried/doubled.
  }
  return true
}

function deliver(mount, state, job) {
  if (mount.disposed || state.gone) return false
  return deliverUnmodified(state, job)
}

function takeHeldJobs(state) {
  const held = []
  if (state.currentJob !== undefined) held.push(state.currentJob)
  if (state.queue.length > 0) held.push(...state.queue.splice(0, state.queue.length))
  return held
}

function abortCurrentDecision(state, kind) {
  const job = state.currentJob
  if (job === undefined || job.controller === undefined) return
  if (job.controller.signal.aborted) return
  job.controller.abort(abortReason(kind))
}

function deliverHeldUnmodified(state, held) {
  for (const job of held) {
    if (job.delivered || job.dropped) continue
    deliverUnmodified(state, job)
  }
}

/**
 * Closing the plugin must not swallow messages it has already accepted. Abort
 * a pending decision first so no stale automatic selection can commit, then
 * hand every still-held message to the host's original method unchanged and
 * in acceptance order. The worker only sees mount.disposed/state.gone after
 * this returns and cannot select or deliver a second time.
 */
function drainHeldOnClose(state) {
  if (state.gone) return
  const held = takeHeldJobs(state)
  abortCurrentDecision(state, 'closed')
  deliverHeldUnmodified(state, held)
}

/**
 * A volatile `enabled=false` switch keeps the mount (and its wrappers) alive.
 * Abort a pending judge/selection, hand the accepted messages to the host in
 * queue order exactly once, and leave the per-Agent state usable for the next
 * enable. No stop flag is set here: re-enabling must behave like a fresh
 * enabled controller.
 */
function drainHeldForDisable(state) {
  if (state.gone) return
  const held = takeHeldJobs(state)
  if (held.length === 0) return
  abortCurrentDecision(state, 'disabled')
  deliverHeldUnmodified(state, held)
  for (const job of held) job.dropped = true
  releaseIdleWaiters(state)
}

function stateHasPending(state) {
  return state.currentJob !== undefined || state.queue.length > 0
}

/**
 * The Loader commits volatile references before emitting this notification,
 * and the config store's own invalidation listener was registered before this
 * mount. Read the configuration only when a held message makes the answer
 * actionable; an idle controller must not eagerly normalize on every update.
 */
function handleVolatileUpdate(mount) {
  if (mount.disposed) return
  let pending = false
  for (const state of mount.states) {
    if (!state.gone && stateHasPending(state)) {
      pending = true
      break
    }
  }
  if (!pending) return
  let config
  try {
    config = mount.store.current()
  } catch {
    return
  }
  if (config === null || typeof config !== 'object' || config.enabled !== false) return
  for (const state of [...mount.states]) {
    if (state.gone || !stateHasPending(state)) continue
    try {
      drainHeldForDisable(state)
    } catch {
      // One Agent's failed handoff must not block the other Agents.
    }
  }
}

function abortDecidingJob(state, kind) {
  const job = state.currentJob
  if (job === undefined || job.controller === undefined) return
  if (job.stage !== 'judging' && job.stage !== 'selecting') return
  if (job.controller.signal.aborted) return
  job.controller.abort(abortReason(kind))
}

/**
 * A turn was cancelled. The host clears pending input unless it was asked to
 * keep it; mirror that for input this controller still holds outside the
 * inbox so a Stop cannot resurrect a discarded message.
 */
function dropHeldForAbortedTurn(state) {
  if (state.gone) return
  const pending = pendingInboxCount(state.agent)
  if (pending !== undefined && pending > 0) return
  for (const job of state.queue) job.dropped = true
  state.queue.length = 0
  const current = state.currentJob
  if (current !== undefined && current.stage === 'waiting') current.dropped = true
  releaseIdleWaiters(state)
}

function handleModelSelection(mount, state, data) {
  const selection = selectionOf(data)
  if (selection === undefined) return
  const self = state.selfCommit
  if (self !== undefined && selectionsMatch(selection, self.selection)) {
    // The append happens synchronously inside selectRoute(); we only know
    // whether this was our commit when that call settles. Defer the decision.
    self.sawEvent = true
    return
  }
  stopForManualTakeover(state, mount.store)
  abortDecidingJob(state, 'manual')
}

function handleSessionEvent(mount, session, event) {
  if (mount.disposed || event === null || typeof event !== 'object') return
  let state
  if (session !== null && typeof session === 'object') {
    state = mount.sessionStates.get(session)
  }
  if (state === undefined) {
    const id = typeof session?.id === 'string' ? session.id : undefined
    if (id !== undefined) state = mount.bySessionId.get(id)
  }
  if (state === undefined || state.gone) return
  if (event.type === 'model/selection') {
    handleModelSelection(mount, state, event.data)
    return
  }
  if (event.type === 'turn/end' && event.data?.reason?.kind === 'aborted') {
    dropHeldForAbortedTurn(state)
  }
}

async function processJob(mount, state, job) {
  if (mount.disposed || state.gone || job.dropped) return
  const agent = state.agent
  // Track the job from its first await so a cancelled turn can drop a message
  // that is only waiting for the running turn, before any judgement starts.
  state.currentJob = job
  let timer
  try {
    // A message that arrived while an earlier judgement was pending is kept
    // behind it for call order, but it is never judged or delayed further.
    if (job.passthrough === true) {
      deliver(mount, state, job)
      return
    }

    // Steering targets the nearest step of a running turn, which already has a
    // captured route: it must pass through immediately and untouched.
    if (job.method === 'steer' && isBusy(state)) {
      deliver(mount, state, job)
      return
    }

    // A follow-up sent while a turn runs waits for that turn to stop; never
    // select a route in the middle of a turn.
    if (isBusy(state)) {
      job.stage = 'waiting'
      await waitForIdleOrDrop(state, job)
      if (mount.disposed || state.gone || job.dropped) return
      if (job.method === 'steer' && isBusy(state)) {
        deliver(mount, state, job)
        return
      }
    }

    // Read configuration when this message actually starts, not when it was
    // queued: a save while waiting for the previous turn applies to it.
    let config
    try {
      config = observeConfig(state, mount.store)
    } catch {
      deliver(mount, state, job)
      return
    }
    const mode = mainModeOf(config)
    if (state.manualStopped || mode === FOLLOW) {
      deliver(mount, state, job)
      return
    }
    const current = readCurrent(agent)
    if (current === undefined) {
      deliver(mount, state, job)
      return
    }

    const controller = new AbortController()
    job.controller = controller
    job.stage = 'judging'
    timer = setTimeout(() => controller.abort(abortReason('timeout')), judgementTimeoutOf(config, mode))
    let resolved
    try {
      const pending = Promise.resolve().then(() => mount.resolveEffort({
        llm: mount.ctx.llm,
        route: { provider: current.provider, model: current.model, effort: mode },
        parent: agent,
        task: job.task,
        config,
        signal: controller.signal,
        taskId: job.taskId,
        onJudge: mount.onJudge,
      }))
      resolved = await abortable(pending, controller.signal)
    } catch {
      // Unsupported effort, a failed judge, a timeout or a manual takeover:
      // the user's message still goes out unchanged, with no fallback select.
      if (mount.disposed || state.gone || job.dropped) return
      deliver(mount, state, job)
      return
    }
    if (mount.disposed || state.gone || job.dropped) return
    if (state.manualStopped) {
      deliver(mount, state, job)
      return
    }
    const selection = selectionOf(resolved?.selection)
    if (selection === undefined
      || selection.provider !== current.provider
      || selection.model !== current.model) {
      // Judgement may choose the effort only, never replace the task route.
      deliver(mount, state, job)
      return
    }

    clearTimeout(timer)
    timer = undefined

    // Do not change the route while another turn is running. Waiting for a
    // turn is not judgement latency, so the judgement clock is already off.
    if (isBusy(state)) {
      job.stage = 'waiting'
      await waitForIdleOrDrop(state, job)
      if (mount.disposed || state.gone || job.dropped) return
      if (state.manualStopped) {
        deliver(mount, state, job)
        return
      }
    }

    job.stage = 'selecting'
    job.selfCommit = { selection, sawEvent: false }
    state.selfCommit = job.selfCommit
    timer = setTimeout(() => controller.abort(abortReason('timeout')), judgementTimeoutOf(config, mode))
    try {
      await abortable(selectRoute({
        agent,
        llm: mount.ctx.llm,
        selection,
        signal: controller.signal,
      }), controller.signal)
    } catch {
      // A matching event plus a failed selection means that event was the
      // user's, not our commit (a successful commit never rejects).
      if (mount.disposed || state.gone || job.dropped) return
      if (job.selfCommit.sawEvent && !state.manualStopped) {
        stopForManualTakeover(state, mount.store)
      }
      deliver(mount, state, job)
      return
    } finally {
      if (state.selfCommit === job.selfCommit) state.selfCommit = undefined
      job.selfCommit = undefined
    }
    if (mount.disposed || state.gone || job.dropped) return
    deliver(mount, state, job)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (state.currentJob === job) state.currentJob = undefined
    job.controller = undefined
    job.stage = 'done'
  }
}
function pump(mount, state) {
  if (state.pumping) return
  state.pumping = true
  void (async () => {
    try {
      while (!mount.disposed && !state.gone) {
        const job = state.queue.shift()
        if (job === undefined) break
        if (job.dropped) continue
        await processJob(mount, state, job)
      }
    } catch {
      // Controller work is fire-and-forget; never surface a rejection.
    } finally {
      state.pumping = false
      if (!mount.disposed && !state.gone && state.queue.length > 0) pump(mount, state)
    }
  })()
}

function enqueue(mount, state, job) {
  state.queue.push(job)
  pump(mount, state)
}

/** Whether an earlier accepted message is still held before entering the inbox. */
function hasPending(state) {
  return state.currentJob !== undefined || state.queue.length > 0
}

function wrappedCall(mount, state, method, original, args) {
  const message = args[0]
  const rest = args.slice(1)
  if (mount.disposed || state.gone) return original.call(state.agent, ...args)

  // Steering a running turn is urgent; never delay it behind a judgement.
  if (method === 'steer' && isBusy(state)) return original.call(state.agent, ...args)

  const task = userTaskText(message)
  const pending = hasPending(state)
  if (task === undefined) {
    if (!pending) return original.call(state.agent, ...args)
    // Preserve the call order of an interleaved non-task message instead of
    // letting it overtake a user task that is still being judged.
    enqueue(mount, state, {
      method,
      message,
      rest,
      passthrough: true,
      stage: 'queued',
      dropped: false,
      delivered: false,
    })
    return undefined
  }

  if (!pending) {
    let config
    try {
      config = observeConfig(state, mount.store)
    } catch {
      return original.call(state.agent, ...args)
    }
    const mode = mainModeOf(config)
    if (state.manualStopped || mode === FOLLOW) return original.call(state.agent, ...args)
    if (readCurrent(state.agent) === undefined) return original.call(state.agent, ...args)
  }

  enqueue(mount, state, {
    method,
    message,
    rest,
    task,
    taskId: nextTaskId(state.sessionId),
    passthrough: false,
    stage: 'queued',
    dropped: false,
    delivered: false,
  })
  return undefined
}

function restoreMethod(state, method) {
  const wrapper = state.wrappers[method]
  if (wrapper === undefined) return
  try {
    if (state.agent[method] !== wrapper) return
    if (state.owns[method] === true) state.agent[method] = state.originals[method]
    else delete state.agent[method]
  } catch {
    // The agent may already be sealed/disposed; the wrapper stays a no-op.
  }
}

function detachState(mount, state) {
  if (state.detached) return
  state.detached = true
  state.gone = true
  for (const job of state.queue) job.dropped = true
  state.queue.length = 0
  const current = state.currentJob
  if (current !== undefined) {
    current.dropped = true
    if (current.controller !== undefined && !current.controller.signal.aborted) {
      current.controller.abort(abortReason('disposed'))
    }
  }
  state.selfCommit = undefined
  releaseIdleWaiters(state)
  if (state.lifetimeCleanup !== undefined) {
    try {
      state.lifetimeCleanup()
    } catch {
      // The lifetime signal is already gone.
    }
    state.lifetimeCleanup = undefined
  }
  restoreMethod(state, 'followup')
  restoreMethod(state, 'steer')
  mount.attached.delete(state.agent)
  if (state.session !== undefined && mount.sessionStates.get(state.session) === state) {
    mount.sessionStates.delete(state.session)
  }
  if (state.sessionId !== undefined && mount.bySessionId.get(state.sessionId) === state) {
    mount.bySessionId.delete(state.sessionId)
  }
  mount.states.delete(state)
}

function attachState(mount, agent) {
  if (mount.disposed) return
  if (agent === null || typeof agent !== 'object') return
  if (mount.attached.has(agent)) return
  if (!isMainSession(agent)) return
  if (agentIsGone(agent)) return

  let session
  try {
    session = agent.session
  } catch {
    session = undefined
  }
  const sessionId = sessionIdOf(agent)
  if (sessionId !== undefined) {
    const existing = mount.bySessionId.get(sessionId)
    if (existing !== undefined && existing.agent !== agent) detachState(mount, existing)
  }

  const state = {
    agent,
    session,
    sessionId,
    originals: {},
    wrappers: {},
    owns: {},
    queue: [],
    pumping: false,
    currentJob: undefined,
    selfCommit: undefined,
    idleWaiters: new Set(),
    running: false,
    manualStopped: false,
    lastKey: undefined,
    stoppedKey: undefined,
    gone: false,
    detached: false,
    lifetimeCleanup: undefined,
  }

  for (const method of ['followup', 'steer']) {
    let original
    try {
      original = agent[method]
    } catch {
      continue
    }
    if (typeof original !== 'function') continue
    let own = false
    try {
      own = Object.hasOwn(agent, method)
    } catch {
      own = false
    }
    const wrapper = function mainEffortDispatch(...args) {
      // `wrappedCall` passes the original's own errors through unchanged; it
      // must never catch them and call the host a second time.
      return wrappedCall(mount, state, method, original, args)
    }
    try {
      agent[method] = wrapper
    } catch {
      continue
    }
    if (agent[method] !== wrapper) continue
    state.originals[method] = original
    state.wrappers[method] = wrapper
    state.owns[method] = own
  }
  if (Object.keys(state.wrappers).length === 0) return

  mount.attached.set(agent, state)
  if (session !== null && typeof session === 'object') mount.sessionStates.set(session, state)
  if (sessionId !== undefined) mount.bySessionId.set(sessionId, state)
  mount.states.add(state)

  try {
    const lifetime = agent.lifetimeSignal
    if (lifetime !== null && typeof lifetime === 'object'
      && typeof lifetime.addEventListener === 'function') {
      const onAbort = () => {
        try {
          detachState(mount, state)
        } catch {
          // Teardown must never throw out of a host abort notification.
        }
      }
      lifetime.addEventListener('abort', onAbort, { once: true })
      state.lifetimeCleanup = () => lifetime.removeEventListener('abort', onAbort)
    }
  } catch {
    // No lifetime signal: agent/disposed and the mount disposer still clean up.
  }
}

/**
 * Mount the main-session effort controller.
 *
 * @param {object} ctx - plugin context exposing `on()` and the host `llm` service
 * @param {object} store - lazy config store exposing `current()`
 * @param {{ onJudge?: Function, resolveEffort?: Function }} [options]
 *   `onJudge` is forwarded to `resolveEffort()` as supplied; `resolveEffort`
 *   overrides the imported implementation for tests.
 * @returns {() => void} idempotent disposer
 */
export function mountMainEffort(ctx, store, options = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('mountMainEffort: ctx must be a Cordis context exposing on()')
  }
  if (store === null || typeof store !== 'object' || typeof store.current !== 'function') {
    throw new TypeError('mountMainEffort: store must expose current()')
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('mountMainEffort: options must be an object when supplied')
  }
  const { onJudge } = options
  if (onJudge !== undefined && typeof onJudge !== 'function') {
    throw new TypeError('mountMainEffort: onJudge must be a function when supplied')
  }
  const resolveEffort = options.resolveEffort ?? defaultResolveEffort
  if (typeof resolveEffort !== 'function') {
    throw new TypeError('mountMainEffort: resolveEffort must be a function when supplied')
  }

  let disposed = false
  const mount = {
    ctx,
    store,
    onJudge,
    resolveEffort,
    disposed: false,
    attached: new WeakMap(),
    sessionStates: new WeakMap(),
    bySessionId: new Map(),
    states: new Set(),
  }
  const offs = []

  function listen(name, listener) {
    try {
      const off = ctx.on(name, listener)
      if (typeof off === 'function') offs.push(off)
    } catch (error) {
      for (const off of offs) {
        try {
          off()
        } catch {
          // Best-effort unwind only.
        }
      }
      offs.length = 0
      throw new Error(`mountMainEffort: could not listen for ${name} (${errorText(error)})`)
    }
  }

  listen('agent/created', (payload) => {
    try {
      const agent = payload?.agent ?? payload
      attachState(mount, agent)
    } catch {
      // Creation must never fail because of this controller.
    }
  })
  listen('agent/status', (payload) => {
    try {
      const agent = payload?.agent
      if (agent === null || typeof agent !== 'object') return
      const state = mount.attached.get(agent)
      if (state === undefined || state.gone) return
      const status = payload?.status
      if (status === 'running') state.running = true
      else if (status === 'idle') {
        state.running = false
        releaseIdleWaiters(state)
      }
    } catch {
      // A status notification must never throw into the host.
    }
  })
  listen('agent/disposed', (payload) => {
    try {
      const agent = payload?.agent ?? payload
      if (agent === null || typeof agent !== 'object') return
      const state = mount.attached.get(agent)
      if (state !== undefined) detachState(mount, state)
    } catch {
      // Disposal cleanup must never throw into the host.
    }
  })
  listen('session/event', (session, event) => {
    try {
      handleSessionEvent(mount, session, event)
    } catch {
      // Observation must never break a session append.
    }
  })
  listen('loader/volatile-update', () => {
    try {
      handleVolatileUpdate(mount)
    } catch {
      // A configuration update must never throw into the Loader.
    }
  })

  return function dispose() {
    if (disposed) return
    disposed = true
    mount.disposed = true
    for (const off of offs) {
      try {
        off()
      } catch {
        // The plugin scope may already be tearing down.
      }
    }
    offs.length = 0
    for (const state of [...mount.states]) {
      try {
        drainHeldOnClose(state)
      } catch {
        // A failing delivery must not prevent the remaining teardown.
      }
      try {
        detachState(mount, state)
      } catch {
        // Continue releasing the remaining Agents.
      }
    }
    mount.states.clear()
    mount.bySessionId.clear()
  }
}
