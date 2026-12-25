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
 * Active modes (`config.enabled !== false` and an effective `mainEffort`
 * other than `follow`; a session-scoped config with no value defaults to
 * dynamic):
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
 *   - A manual `model/selection` change for the session aborts an in-flight
 *     judgement and stops automatic selection for that conversation until the
 *     user explicitly writes that session's menu (selects an effort or turns
 *     it off then on). Judge/auto parameter tuning, role prompts, council
 *     options, delegation strategy and global default changes do not lift
 *     that manual takeover. The plugin's own commit, an internal council
 *     selection/restore reported by `isInternalSelection(agent)`, the host's
 *     initial route assignment, and a re-application of the route already in
 *     force are not manual takeovers; genuine host changes call
 *     `store.setManual(sessionId)` when available.
 *   - A non-disable configuration change during a judgement does not cancel
 *     that already started operation: the captured snapshot decides that
 *     turn, and the new configuration is used from the next message. Changes
 *     are applied only to future operations; already sent requests are never
 *     rewritten.
 *   - A session-menu write has its own per-session intent version. If it
 *     arrives before a held message's selection is prepared (during judging,
 *     catalog/capability validation, selection validation before the
 *     synchronous `model.select()` commit, or a later wait for idle), the
 *     stale decision is discarded without dropping the message and that same
 *     message is decided once under the latest selection. A selection that
 *     has been synchronously committed or a request already delivered is
 *     never rewritten. The version also distinguishes A→B→A reselections from
 *     the old intent.
 *   - Cancellation is never resurrected: a disposed Agent, an aborted
 *     lifetime signal, or a cancelled turn that cleared the host inbox drops
 *     held work and prevents a late judge completion from selecting or
 *     delivering anything. Closing the plugin is different: it aborts pending
 *     judgements so no stale automatic selection is committed, but hands every
 *     accepted message to the host's original method unchanged and in order.
 *   - A legacy/global volatile update that leaves an Agent's effective config
 *     disabled is also honored without an unmount. When that Agent still has a
 *     held message, the update aborts its pending judge/selection and hands the
 *     held messages to the host unchanged in queue order, exactly once. The
 *     mount and its wrappers stay active, no manual stop is recorded, and
 *     re-enabling judges new messages normally. Idle controllers never
 *     normalize configuration for this notification.
 *   - Session-scoped settings from the newer store (`effectiveConfig(id)` and
 *     `subscribeSession(fn)`) are authoritative per Agent. A menu write only
 *     touches its own session: an effectively disabled session drains held
 *     work, while an explicit effort selection or enable clears that
 *     Agent's manual stop even if it remains effectively disabled. A
 *     session-scoped config with no `mainEffort`
 *     defaults to dynamic; an explicit `follow` (the persisted old default)
 *     stays manual. Global default or parameter changes never clear it.
 *     Stores without these methods fall back to `current()`.
 *   - The current main run gets one task id synchronously when its request is
 *     accepted, keyed by session plus the browser `source.rpcId`, then the
 *     host message id, then a generated UUID. Running/held supplements, busy
 *     steers and empty retries share that id; a new top-level request after
 *     the previous task finished starts a new one. The id is also published
 *     through `options.mainTasks` for council main-synthesis reuse. A second
 *     distinct message with the same rpcId is not delivered while the first
 *     is still held asynchronously.
 *
 * `whenIdle()` is deliberately not wrapped. Input held here is not in the
 * host inbox yet, so `agent.whenIdle()` can resolve while a judgement is still
 * pending; callers that need a barrier over accepted input must observe the
 * host's own status or session events after this controller delivers.
 *
 * Dynamic Auto also keeps a small per-session context in memory only:
 * `previousEffort` from the last committed automatic selection, a sanitized
 * `previousSummary` of the standing user task and an optional `taskCard`.
 * A standalone small question never replaces it and a continuation never
 * replaces the task summary. When `auto.mode` is `model` and `auto.taskCard`
 * is true, a non-aborted `turn/end` starts at most one fire-and-forget card
 * update from the turn's short assistant excerpt; a late result may only
 * update the card when no newer turn, menu write, manual takeover, disable or
 * teardown has superseded it. Nothing is persisted or shared across sessions.
 *
 * No host settings document is read here. The only configuration access is the
 * plugin's own store (`effectiveConfig(id)` when provided, otherwise
 * `current()`), read for the session in question.
 */

import { resolveEffort as defaultResolveEffort } from './effort.js'
import { selectRoute } from './select-route.js'
import {
  isContinuationMessage,
  isStandaloneSmallQuestion,
  normalizeAutoSettings,
  summarizeTask,
  updateTaskCard as defaultUpdateTaskCard,
} from './auto.js'
import { randomUUID } from 'node:crypto'
import { stableTaskId } from './task-ledger.js'

const SKIPPED_ORIGINS = new Set(['subagent', 'side', 'rewind'])
const FOLLOW = 'follow'
const EFFORT_POLICIES = new Set(['dynamic', 'default', 'follow'])
const DEFAULT_JUDGEMENT_TIMEOUT_MS = 5000
const DYNAMIC_FALLBACK_GRACE_MS = 1000
const ABORT_CODE = 'MAIN_EFFORT_CANCELLED'
const TURN_ASSISTANT_MAX_CHARS = 600
const TASK_CARD_MAX_CHARS = 120

function abortReason(kind) {
  const error = new Error(`main-effort: ${kind}`)
  error.code = ABORT_CODE
  error.kind = kind
  return error
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Forget the per-turn trigger and any standing automatic effort. The task
 * summary and task card belong to the task, not to the turn, and stay unless
 * their own lifecycle says otherwise.
 */
function resetAutoContext(state) {
  abortCardUpdate(state)
  state.lastAutoEffort = undefined
  clearTurnRecord(state)
  state.turnAssistant = ''
}

function clearTurnRecord(state) {
  state.lastTurnTask = undefined
  state.lastTurnRoute = undefined
  state.lastTurnConfig = undefined
  state.lastTurnTaskId = undefined
  state.lastTurnRevision = undefined
}

/**
 * Stop the one in-flight task-card request for this Session and make every
 * result produced for the previous version stale. A late card may never
 * overwrite a newer state.
 */
function abortCardUpdate(state) {
  const controller = state.cardController
  state.cardController = undefined
  if (controller !== undefined && !controller.signal.aborted) {
    try {
      controller.abort(abortReason('task-card'))
    } catch {
      // Card bookkeeping must never affect message delivery.
    }
  }
  state.cardVersion += 1
}

/** The in-memory Auto context, with absent keys omitted for older callers. */
function autoContextOf(state) {
  const context = {}
  if (typeof state.lastAutoEffort === 'string' && state.lastAutoEffort.length > 0) {
    context.previousEffort = state.lastAutoEffort
  }
  if (typeof state.lastTaskSummary === 'string' && state.lastTaskSummary.length > 0) {
    context.previousSummary = state.lastTaskSummary
  }
  if (typeof state.taskCard === 'string' && state.taskCard.length > 0) {
    context.taskCard = state.taskCard
  }
  return Object.keys(context).length === 0 ? undefined : context
}

function taskIsContinuation(task) {
  try {
    return isContinuationMessage(task) === true
  } catch {
    return false
  }
}

function taskIsSmallQuestion(task) {
  try {
    return isStandaloneSmallQuestion(task) === true
  } catch {
    return false
  }
}

function taskSummaryOf(task) {
  try {
    const summary = summarizeTask(task)
    return typeof summary === 'string' && summary.length > 0 ? summary : undefined
  } catch {
    return undefined
  }
}

function boundedTaskCard(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= TASK_CARD_MAX_CHARS) return trimmed
  return `${trimmed.slice(0, TASK_CARD_MAX_CHARS - 1).trimEnd()}…`
}

function assistantTextOf(data) {
  const content = data?.message?.content ?? data?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string' || block.text.trim() === '') continue
    parts.push(block.text)
  }
  return parts.join('\n')
}

function accumulateTurnAssistant(state, data) {
  const text = assistantTextOf(data)
  if (text.length === 0) return
  if (state.turnAssistant.length >= TURN_ASSISTANT_MAX_CHARS) return
  const separator = state.turnAssistant.length === 0 ? '' : '\n'
  const remaining = TURN_ASSISTANT_MAX_CHARS - state.turnAssistant.length - separator.length
  if (remaining <= 0) return
  state.turnAssistant += `${separator}${text.slice(0, remaining)}`
}

/**
 * Remember one committed automatic selection. Only a genuinely dynamic run
 * contributes. A standalone small question keeps the standing task context;
 * a continuation may refresh the effort but never replaces the task summary.
 */
function recordCommitted(state, mode, selection, job, config) {
  if (mode !== 'dynamic') return
  const task = typeof job.task === 'string' && job.task.length > 0 ? job.task : undefined
  if (task === undefined) return
  const continuation = taskIsContinuation(task)
  if (!continuation && taskIsSmallQuestion(task)) return
  // A new task starts a new turn: an older card request is now stale.
  abortCardUpdate(state)
  // A committed dynamic selection is the effective effort for the next
  // judgement. An omitted effort means the model default, so it must clear
  // the previous task's level rather than inherit it.
  state.lastAutoEffort = typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
    ? selection.reasoningEffort
    : undefined
  if (!continuation) {
    // A new task replaces the remembered summary even when nothing safe
    // remains to remember: an older task's summary must not stand in for it.
    state.lastTaskSummary = taskSummaryOf(task)
  }
  state.lastTurnTask = task
  state.lastTurnRoute = { provider: selection.provider, model: selection.model }
  state.lastTurnConfig = config
  state.lastTurnTaskId = job.taskId
  state.lastTurnRevision = state.lastRevision
  state.turnAssistant = ''
}

/**
 * Turn end is the only place a task-card update starts. It is fire-and-forget:
 * delivery has already happened, and a failed, aborted or empty card only
 * leaves the previous card in place.
 */
function finishTurn(mount, state, turn) {
  const task = state.lastTurnTask
  const config = state.lastTurnConfig
  const turnRoute = state.lastTurnRoute
  const taskId = state.lastTurnTaskId
  const revision = state.lastTurnRevision
  const assistant = state.turnAssistant
  clearTurnRecord(state)
  state.turnAssistant = ''
  if (mount.disposed || state.gone || state.manualStopped) return
  if (typeof task !== 'string' || task.length === 0) return
  if (config === null || typeof config !== 'object') return
  if (mainModeOf(config) !== 'dynamic') return
  if (turnRoute === undefined) return
  let auto
  try {
    auto = config.auto
  } catch {
    auto = undefined
  }
  if (auto === null || typeof auto !== 'object') return
  if (auto.mode !== 'model' || auto.taskCard !== true) return
  if (typeof mount.updateTaskCard !== 'function') return

  abortCardUpdate(state)
  const controller = new AbortController()
  state.cardController = controller
  const version = state.cardVersion
  const previousCard = state.taskCard
  const route = turnRoute
  void Promise.resolve()
    .then(() => {
      if (mount.disposed || state.gone || state.manualStopped || controller.signal.aborted) return undefined
      return mount.updateTaskCard({
        llm: mount.ctx.llm,
        route,
        config,
        previousCard,
        task,
        assistant,
        ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
        signal: controller.signal,
        onJudge: mount.onJudge,
        ...(mount.recordEvent === undefined ? {} : { recordEvent: mount.recordEvent }),
        ...(revision === undefined ? {} : { revision }),
        ...(taskId === undefined ? {} : { taskId }),
        ...(state.sessionId === undefined || !Number.isSafeInteger(turn) ? {} : {
          callId: stableTaskId('aux-task-card', state.sessionId, turn),
        }),
      })
    })
    .then((card) => {
      const nextCard = boundedTaskCard(card)
      if (nextCard === undefined) return
      if (mount.disposed || state.gone || state.manualStopped) return
      if (state.cardVersion !== version || state.cardController !== controller) return
      state.taskCard = nextCard
    })
    .catch(() => {})
    .finally(() => {
      if (state.cardController === controller) state.cardController = undefined
    })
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

/**
 * Legacy global stores have no per-session menu notification, so only their
 * explicit mode (`mainEffort` / `enabled`) can clear a takeover. Judge and
 * auto parameters are never part of this key: tuning a timeout, failure
 * policy or judge model must not resume automatic selection. Session-scoped
 * stores clear a takeover only through the session menu notification.
 */
function configKey(config) {
  if (config === null || typeof config !== 'object') return FOLLOW
  return JSON.stringify([
    config.enabled !== false,
    typeof config.mainEffort === 'string' ? config.mainEffort : FOLLOW,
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
 * Read the current configuration. A session-scoped store's takeover is lifted
 * only by that session's menu write (`handleSessionSettings`); global defaults
 * and parameter tuning never lift it. Legacy stores without session methods
 * keep their old explicit-mode recovery through `configKey`.
 */
function observeConfig(state, store) {
  const config = effectiveConfigFor(state, store)
  state.lastRevision = revisionOf(store)
  const key = configKey(config)
  if (!isSessionScopedStore(store)
    && state.manualStopped && state.stoppedKey !== undefined && key !== state.stoppedKey) {
    state.manualStopped = false
  }
  state.lastKey = key
  return config
}

function revisionOf(store) {
  if (typeof store?.revision !== 'function') return undefined
  try {
    return store.revision()
  } catch {
    return undefined
  }
}

/**
 * Record that the user took over the conversation's model/effort choice.
 * The baseline is read now (not at the last message) so a configuration save
 * that happened before the takeover cannot be mistaken for one after it.
 */
function stopForManualTakeover(state, store) {
  state.manualStopped = true
  resetAutoContext(state)
  try {
    state.lastKey = configKey(effectiveConfigFor(state, store))
  } catch {
    // Keep the last observed baseline; the stop itself still holds.
  }
  state.stoppedKey = state.lastKey
}

/**
 * Tell the owning store that the host user took over this Session's model
 * choice. `setManual` does not notify session subscribers by contract.
 */
function noteManualTakeover(mount, state) {
  if (state.sessionId !== undefined && typeof mount.store.setManual === 'function') {
    try {
      const result = mount.store.setManual(state.sessionId)
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {})
      }
    } catch {
      // Bookkeeping must not break the session event that triggered it.
    }
  }
  stopForManualTakeover(state, mount.store)
}

function readSelection(agent) {
  try {
    return selectionOf(agent?.model?.current?.())
  } catch {
    return undefined
  }
}

function isSessionScopedStore(store) {
  return typeof store?.effectiveConfig === 'function'
    || typeof store?.subscribeSession === 'function'
    || typeof store?.setManual === 'function'
}

function isExplicitEffort(mode) {
  return typeof mode === 'string' && mode.length > 0 && !EFFORT_POLICIES.has(mode)
}

/**
 * Publish one explicit adapter effort's application result for the session
 * menu. Policy tokens (`dynamic`, `default`, `follow`) have no adapter level
 * to mark, and stores without the status hook are left untouched.
 */
function reportEffortStatus(mount, state, mode, status) {
  if (!isExplicitEffort(mode) || state.sessionId === undefined) return
  if (typeof mount.store?.reportEffortStatus !== 'function') return
  try {
    mount.store.reportEffortStatus(state.sessionId, mode, status)
  } catch {
    // Status bookkeeping must never affect message delivery.
  }
}

/**
 * Validate one menu-selected adapter effort through the live Agent's current
 * route and the host LLM service. The adapter decides its legal levels:
 * nothing here is a hardcoded allow-list, and native `auto` is treated as a
 * real adapter level rather than a plugin policy token.
 */
async function validateMenuEffort(mount, sessionId, value, signal) {
  if (EFFORT_POLICIES.has(value)) return 'supported'
  const state = mount.bySessionId.get(sessionId)
  if (state === undefined || state.gone) return 'pending'
  const current = readSelection(state.agent)
  if (current === undefined) return 'unavailable'
  try {
    const revision = revisionOf(mount.store)
    const resolved = await mount.resolveEffort({
      llm: mount.ctx.llm,
      route: { provider: current.provider, model: current.model, effort: value },
      parent: state.agent,
      signal,
      ...(mount.ledger === undefined ? {} : { ledger: mount.ledger }),
      ...(mount.recordEvent === undefined ? {} : { recordEvent: mount.recordEvent }),
      ...(revision === undefined ? {} : { revision }),
    })
    const selection = selectionOf(resolved?.selection)
    if (selection === undefined
      || selection.provider !== current.provider
      || selection.model !== current.model) {
      return 'unavailable'
    }
    if (selection.reasoningEffort !== value) return 'unsupported'
    return 'supported'
  } catch (error) {
    const code = error?.code
    if (code === 'UNSUPPORTED_REASONING_EFFORT' || code === 'EFFORT_NOT_APPLIED') return 'unsupported'
    return 'unavailable'
  }
}

/**
 * Read the effective configuration for one Session. Newer stores merge the
 * session-menu values over the global defaults; older/fake stores without
 * `effectiveConfig` fall back to `current()`. A session-scoped config that
 * leaves `mainEffort` absent defaults to dynamic; the persisted old default
 * `follow` is an explicit value and stays manual.
 */
function effectiveConfigFor(state, store) {
  let config
  let fromSession = false
  if (state.sessionId !== undefined && typeof store?.effectiveConfig === 'function') {
    const value = store.effectiveConfig(state.sessionId)
    if (value !== undefined && value !== null) {
      config = value
      fromSession = true
    }
  }
  if (!fromSession && typeof store?.current === 'function') config = store.current()
  if (isSessionScopedStore(store)
    && config !== null && typeof config === 'object'
    && config.enabled !== false
    && (typeof config.mainEffort !== 'string' || config.mainEffort.length === 0)) {
    return { ...config, mainEffort: 'dynamic' }
  }
  return config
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

/** A real top-level user request, even when it only carries attachments. */
function isUserRequest(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return false
  if (message.role !== undefined && message.role !== 'user') return false
  const source = message.source
  return source !== null && typeof source === 'object'
    && source.kind === 'user'
    && source.form === undefined
}

/** An empty/retry message repeats the current task; it never opens a new budget. */
function isRetryRequest(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return false
  if (message.role !== undefined && message.role !== 'user') return false
  return message.source?.kind === 'retry'
}

/**
 * Stable identity for one accepted message while it is held asynchronously.
 * The browser RPC id is preferred; other host messages use their durable id.
 */
function promptIdentityOf(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined
  const rpcId = message.source?.rpcId
  if (typeof rpcId === 'string' && rpcId.length > 0) return `rpc:${rpcId}`
  const id = message.id
  if (typeof id === 'string' && id.length > 0) return `message:${id}`
  return undefined
}

function newMainTaskId(state, message) {
  const sessionId = state.sessionId ?? ''
  const rpcId = message?.source?.rpcId
  if (typeof rpcId === 'string' && rpcId.length > 0) {
    return stableTaskId('main', sessionId, 'rpc', rpcId)
  }
  const id = message?.id
  if (typeof id === 'string' && id.length > 0) {
    return stableTaskId('main', sessionId, 'message', id)
  }
  return stableTaskId('main', sessionId, 'uuid', randomUUID())
}

/**
 * Assign or reuse the main task id synchronously at acceptance time. A new
 * top-level request gets a fresh id only when no turn is running and no
 * earlier message is still held; running/held supplements, busy steers and
 * retries share the current task (and its Auto judgement budget).
 */
function reserveMainTask(mount, state, message) {
  let taskId = state.mainTaskId
  if (isRetryRequest(message)) {
    if (taskId === undefined) return undefined
  } else if (isUserRequest(message)) {
    const active = isBusy(state) || hasLivePending(state)
    if (!active || taskId === undefined) taskId = newMainTaskId(state, message)
    state.mainTaskId = taskId
  } else {
    return undefined
  }
  if (taskId === undefined) return undefined
  if (mount.mainTasks !== undefined) {
    try {
      mount.mainTasks.set(state.agent, taskId)
    } catch {
      // Task bookkeeping must never affect message delivery.
    }
  }
  return taskId
}

/** Find an earlier accepted message with the same identity that is still held. */
function heldPromptJob(state, identity) {
  if (identity === undefined) return undefined
  const current = state.currentJob
  if (current !== undefined && !current.delivered && !current.dropped
    && current.promptIdentity === identity) {
    return current
  }
  for (const job of state.queue) {
    if (!job.delivered && !job.dropped && job.promptIdentity === identity) return job
  }
  return undefined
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

function autoAttribution(state, job) {
  return { sessionId: state.sessionId, taskId: job.taskId, scope: 'main' }
}

function releaseAutoBinding(state) {
  const release = state.autoRelease
  state.autoRelease = undefined
  try { release?.() } catch { /* Usage observation is advisory. */ }
}

function bindAutoRequest(mount, state, decision) {
  releaseAutoBinding(state)
  if (decision !== undefined) {
    try { state.autoRelease = mount.autoUsage?.bindSession(state.sessionId, decision) } catch { /* Advisory. */ }
  }
}

function retryAutoDecision(mount, state, taskId) {
  if (state.autoLatest === undefined || state.autoLatest.taskId !== taskId || state.manualStopped) return undefined
  try {
    if (mainModeOf(effectiveConfigFor(state, mount.store)) === 'dynamic') return state.autoLatest
  } catch { /* An unknown mode cannot prove Auto owns the retry. */ }
  return undefined
}

function markAutoDecision(mount, job, reason, selection) {
  if (job.autoDecision === undefined) return
  job.autoDecision = { ...job.autoDecision, reason, selection }
  try { mount.autoUsage?.noteDecision(job.autoDecision) } catch { /* Advisory. */ }
}

function deliver(mount, state, job) {
  if (mount.disposed || state.gone || job.dropped || job.delivered) return false
  if (mount.autoUsage !== undefined && !isBusy(state)) {
    if (isRetryRequest(job.message)) bindAutoRequest(mount, state, retryAutoDecision(mount, state, job.taskId))
    else if (isUserRequest(job.message)) {
      state.autoLatest = job.autoDecision
      bindAutoRequest(mount, state, state.autoLatest)
    }
  }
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
 * Session-menu writes arrive through `subscribeSession` instead of this event.
 */
function handleVolatileUpdate(mount) {
  if (mount.disposed) return
  let relevant = false
  for (const state of mount.states) {
    if (!state.gone && (stateHasPending(state) || state.cardController !== undefined)) {
      relevant = true
      break
    }
  }
  if (!relevant) return
  for (const state of [...mount.states]) {
    if (state.gone) continue
    const pending = stateHasPending(state)
    if (!pending && state.cardController === undefined) continue
    let config
    try {
      config = effectiveConfigFor(state, mount.store)
    } catch {
      continue
    }
    if (config === null || typeof config !== 'object' || config.enabled !== false) continue
    resetAutoContext(state)
    if (!pending) continue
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
  // The main-mode council temporarily selects and restores a synthesizer
  // route; those commits are orchestration, not a user takeover.
  if (typeof mount.isInternalSelection === 'function' && mount.isInternalSelection(state.agent)) return
  const selection = selectionOf(data)
  if (selection === undefined) return
  const self = state.selfCommit
  if (self !== undefined && selectionsMatch(selection, self.selection)) {
    // The append happens synchronously inside selectRoute(); we only know
    // whether this was our commit when that call settles. Defer the decision.
    self.sawEvent = true
    return
  }
  // The host may pin a new session's initial default route after creation.
  // Recording that (or re-applying the route already in force) is not a user
  // hand-over; only a real route change takes the session out of Auto.
  if (state.lastSelection === undefined) {
    state.lastSelection = selection
    return
  }
  if (selectionsMatch(selection, state.lastSelection)) return
  state.lastSelection = selection
  abortDecidingJob(state, 'manual')
  noteManualTakeover(mount, state)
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
  if (event.type === 'assistant/message') {
    accumulateTurnAssistant(state, event.data)
    return
  }
  if (event.type === 'turn/end') {
    releaseAutoBinding(state)
    if (event.data?.reason?.kind === 'aborted') {
      dropHeldForAbortedTurn(state)
      resetAutoContext(state)
      return
    }
    finishTurn(mount, state, event.data?.turn)
  }
}

/**
 * The session menu writes through the store, not through `loader/volatile-update`.
 * The patch records what the user wrote; the effective view determines whether
 * selections are allowed. Only the named Agent is refreshed. If disabled, hand
 * its held messages to the host; otherwise supersede any unprepared decision
 * without dropping the message.
 */
function handleSessionSettings(mount, sessionId, next, patch) {
  if (mount.disposed) return
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  const state = mount.bySessionId.get(sessionId)
  if (state === undefined || state.gone) return
  if (next === null || typeof next !== 'object') return
  // Every menu write starts a new intent: an in-flight card belongs to the
  // previous selection and must not land after this write.
  abortCardUpdate(state)
  let effectiveMode
  try {
    effectiveMode = mainModeOf(effectiveConfigFor(state, mount.store))
  } catch {
    effectiveMode = undefined
  }
  const targetMode = next.enabled === false
    ? FOLLOW
    : (typeof next.mainEffort === 'string' && next.mainEffort.length > 0
      ? next.mainEffort
      : effectiveMode)
  if (targetMode !== 'dynamic') {
    // Leaving dynamic Auto (or switching it off) makes the remembered effort
    // stale; the task summary and card still describe the same task.
    state.lastAutoEffort = undefined
    clearTurnRecord(state)
    state.turnAssistant = ''
  }
  // An explicit choice supersedes manual takeover even when this session
  // still inherits a disabled global switch. Disabling alone preserves it.
  if (patch?.enabled === true || typeof patch?.mainEffort === 'string') {
    state.manualStopped = false
    state.stoppedKey = undefined
  }
  if (next.enabled === false) {
    drainHeldForDisable(state)
    return
  }
  // Every published menu write is a new user intent. A held message that has
  // not been prepared yet is re-decided under this version; the old result
  // cannot commit even when a later write returns to the same effort (A→B→A).
  state.intentVersion += 1
  abortSupersededDecision(state)
}

/**
 * Cancel an in-flight judgement whose session-menu intent was superseded.
 * The accepted message is kept for the next pass; only the stale decision dies.
 */
function abortSupersededDecision(state) {
  const job = state.currentJob
  if (job === undefined || job.controller === undefined) return
  if (job.stage !== 'judging' && job.stage !== 'selecting') return
  // selectRoute() may still be awaiting catalog/config validation. Once its
  // synchronous model.select() commit has begun, the selection is prepared
  // and must not be invalidated by a menu write.
  if (job.stage === 'selecting' && job.committed === true) return
  if (job.controller.signal.aborted) return
  job.controller.abort(abortReason('superseded'))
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

    // A new turn starts here: any card still being built for the previous
    // turn is stale and must not land after this turn begins.
    abortCardUpdate(state)

    for (;;) {
      if (mount.disposed || state.gone || job.dropped) return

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
      // queued: a save or menu selection while waiting applies to it.
      let config
      try {
        config = observeConfig(state, mount.store)
      } catch {
        deliver(mount, state, job)
        return
      }
      const mode = mainModeOf(config)
      job.autoDecision = undefined // A superseded intent must not claim the delivered request.
      if (mode !== 'dynamic') resetAutoContext(state)
      if (state.manualStopped || mode === FOLLOW) {
        deliver(mount, state, job)
        return
      }
      if (mode === 'dynamic' && mount.autoUsage !== undefined) {
        job.autoDecision = autoAttribution(state, job)
        try { mount.autoUsage.trigger(job.autoDecision) } catch { /* Advisory. */ }
      } else {
        job.autoDecision = undefined
      }
      const current = readSelection(agent)
      if (current === undefined) {
        markAutoDecision(mount, job, 'decision-failed')
        deliver(mount, state, job)
        return
      }
      state.lastSelection = current
      // Only dynamic Auto consumes cross-turn context. With nothing remembered
      // the key is omitted entirely, keeping first-turn call shapes unchanged.
      const autoContext = mode === 'dynamic' ? autoContextOf(state) : undefined

      // The menu intent this pass decides for. Any later menu write makes a
      // result for this version stale before it can be applied.
      const intentVersion = state.intentVersion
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
          ...(autoContext === undefined ? {} : { autoContext }),
          ...(job.autoDecision === undefined ? {} : { includeDecisionCode: true }),
          ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
          ...(mount.ledger === undefined ? {} : { ledger: mount.ledger }),
          ...(mount.recordEvent === undefined ? {} : { recordEvent: mount.recordEvent }),
          ...(state.lastRevision === undefined ? {} : { revision: state.lastRevision }),
          onJudge: mount.onJudge,
        }))
        resolved = await abortable(pending, controller.signal)
      } catch {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        job.controller = undefined
        if (mount.disposed || state.gone || job.dropped) return
        if (state.intentVersion !== intentVersion) {
          // Cancel the old judgement, not the accepted user message.
          continue
        }
        // Unsupported effort, a failed judge, a timeout or a manual takeover:
        // the user's message still goes out unchanged, with no fallback select.
        markAutoDecision(mount, job, 'decision-failed')
        if (!state.manualStopped) reportEffortStatus(mount, state, mode, 'failed')
        deliver(mount, state, job)
        return
      }
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (mount.disposed || state.gone || job.dropped) return
      if (state.intentVersion !== intentVersion) {
        job.controller = undefined
        continue
      }
      if (state.manualStopped) {
        markAutoDecision(mount, job, 'selection-failed')
        deliver(mount, state, job)
        return
      }
      const selection = selectionOf(resolved?.selection)
      if (selection === undefined
        || selection.provider !== current.provider
        || selection.model !== current.model) {
        // Judgement may choose the effort only, never replace the task route.
        markAutoDecision(mount, job, 'decision-failed')
        if (!state.manualStopped) reportEffortStatus(mount, state, mode, 'failed')
        deliver(mount, state, job)
        return
      }

      // Record the returned Auto level even if the host never applies it.
      markAutoDecision(mount, job, resolved.reasonCode, selection)

      // Do not change the route while another turn is running. Waiting for a
      // turn is not judgement latency, so the judgement clock is already off.
      if (isBusy(state)) {
        job.stage = 'waiting'
        await waitForIdleOrDrop(state, job)
        if (mount.disposed || state.gone || job.dropped) return
        if (state.manualStopped) {
          markAutoDecision(mount, job, 'selection-failed')
          deliver(mount, state, job)
          return
        }
        if (state.intentVersion !== intentVersion) {
          // Nothing has been prepared yet; discard the old decision and let
          // the same held message use the latest menu selection.
          job.controller = undefined
          continue
        }
      }

      job.stage = 'selecting'
      job.committed = false
      job.selfCommit = { selection, sawEvent: false }
      state.selfCommit = job.selfCommit
      timer = setTimeout(() => controller.abort(abortReason('timeout')), judgementTimeoutOf(config, mode))
      try {
        await abortable(selectRoute({
          agent,
          llm: mount.ctx.llm,
          selection,
          signal: controller.signal,
          beforeCommit: () => {
            job.committed = true
          },
        }), controller.signal)
      } catch {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        // A matching event plus a failed selection means that event was the
        // user's, not our commit (a successful commit never rejects).
        if (mount.disposed || state.gone || job.dropped) return
        if (job.committed === true && job.selfCommit.sawEvent === true) {
          // Committed synchronously, then a caller abort raced with the host
          // event. The selection is already in force.
          if (!state.manualStopped) {
            state.lastSelection = selection
            reportEffortStatus(mount, state, mode, 'ok')
            recordCommitted(state, mode, selection, job, config)
          }
          markAutoDecision(mount, job, resolved.reasonCode, selection)
          deliver(mount, state, job)
          return
        }
        if (job.committed !== true && state.intentVersion !== intentVersion) {
          // A menu write arrived while selectRoute() was still awaiting
          // catalog/config validation: nothing was prepared, so re-decide.
          job.controller = undefined
          continue
        }
        markAutoDecision(mount, job, 'selection-failed')
        if (job.selfCommit.sawEvent && !state.manualStopped) {
          state.lastSelection = job.selfCommit.selection
          noteManualTakeover(mount, state)
        }
        if (!state.manualStopped) reportEffortStatus(mount, state, mode, 'failed')
        deliver(mount, state, job)
        return
      } finally {
        if (state.selfCommit === job.selfCommit) state.selfCommit = undefined
        job.selfCommit = undefined
      }
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (mount.disposed || state.gone || job.dropped) return
      if (!state.manualStopped) {
        state.lastSelection = selection
        reportEffortStatus(mount, state, mode, 'ok')
        recordCommitted(state, mode, selection, job, config)
      }
      markAutoDecision(mount, job, resolved.reasonCode, selection)
      deliver(mount, state, job)
      return
    }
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

/** Whether any accepted message is still waiting for a real delivery attempt. */
function hasLivePending(state) {
  const current = state.currentJob
  if (current !== undefined && current.dropped !== true) return true
  for (const job of state.queue) {
    if (job.dropped !== true) return true
  }
  return false
}

function wrappedCall(mount, state, method, original, args) {
  const message = args[0]
  const rest = args.slice(1)
  if (mount.disposed || state.gone) return original.call(state.agent, ...args)

  // The same client RPC id must not deliver two distinct message objects while
  // the first is held asynchronously (judging, validation or waiting for idle).
  const identity = promptIdentityOf(message)
  if (heldPromptJob(state, identity) !== undefined) return undefined

  const task = userTaskText(message)
  const pending = hasPending(state)
  const taskId = reserveMainTask(mount, state, message)

  // Steering a running turn is urgent; never delay it behind a judgement.
  if (method === 'steer' && isBusy(state)) return original.call(state.agent, ...args)

  if (task === undefined) {
    if (!pending) {
      if (mount.autoUsage !== undefined && !isBusy(state)) {
        if (isRetryRequest(message)) bindAutoRequest(mount, state, retryAutoDecision(mount, state, taskId))
        else if (isUserRequest(message)) {
          state.autoLatest = undefined
          releaseAutoBinding(state)
        }
      }
      return original.call(state.agent, ...args)
    }
    // Preserve the call order of an interleaved non-task message instead of
    // letting it overtake a user task that is still being judged.
    enqueue(mount, state, {
      method,
      message,
      rest,
      taskId,
      promptIdentity: identity,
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
    if (state.manualStopped || mode === FOLLOW) {
      if (!isBusy(state)) {
        state.autoLatest = undefined
        releaseAutoBinding(state)
      }
      return original.call(state.agent, ...args)
    }
    const current = readSelection(state.agent)
    if (current === undefined && (mode !== 'dynamic' || mount.autoUsage === undefined)) {
      return original.call(state.agent, ...args)
    }
    if (current !== undefined) state.lastSelection = current
  }

  enqueue(mount, state, {
    method,
    message,
    rest,
    task,
    taskId,
    promptIdentity: identity,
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
  releaseAutoBinding(state)
  state.autoLatest = undefined
  resetAutoContext(state)
  state.lastTaskSummary = undefined
  state.taskCard = undefined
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
    lastSelection: readSelection(agent),
    lastAutoEffort: undefined,
    lastTaskSummary: undefined,
    taskCard: undefined,
    lastTurnTask: undefined,
    lastTurnRoute: undefined,
    lastTurnConfig: undefined,
    lastTurnTaskId: undefined,
    lastTurnRevision: undefined,
    turnAssistant: '',
    cardController: undefined,
    cardVersion: 0,
    idleWaiters: new Set(),
    running: false,
    manualStopped: false,
    intentVersion: 0,
    mainTaskId: undefined,
    lastRevision: undefined,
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
 * @param {object} store - config store exposing `current()` or
 *   `effectiveConfig(sessionId)`, optionally `subscribeSession(fn)` and
 *   `setManual(sessionId)`; with the session-menu store it may also expose
 *   `registerEffortValidator(fn)` and `reportEffortStatus(id, value, status)`
 *   so menu effort selection is validated through the live Agent and `llm`
 *   and request-time failures stay visible.
 * @param {{ onJudge?: Function, isInternalSelection?: Function, resolveEffort?: Function,
 *   ledger?: object, recordEvent?: Function, mainTasks?: WeakMap,
 *   updateTaskCard?: Function }} [options]
 *   `onJudge` is forwarded to `resolveEffort()` as supplied; `resolveEffort`
 *   overrides the imported implementation for tests; `isInternalSelection(agent)`
 *   identifies the main-mode council's temporary route selections and restores
 *   so they are not treated as external manual takeovers. `ledger` and
 *   `recordEvent` are forwarded to `resolveEffort()` together with the
 *   revision read from `store.revision()`; `mainTasks` is a WeakMap receiving
 *   the current main task id for each parent Agent. `updateTaskCard` overrides
 *   the imported task-card builder for tests; it is only called for dynamic
 *   Auto when `auto.mode` is `model` and `auto.taskCard` is true.
 * @returns {() => void} idempotent disposer
 */
export function mountMainEffort(ctx, store, options = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('mountMainEffort: ctx must be a Cordis context exposing on()')
  }
  if (store === null || typeof store !== 'object'
    || (typeof store.current !== 'function' && typeof store.effectiveConfig !== 'function')) {
    throw new TypeError('mountMainEffort: store must expose current() or effectiveConfig(sessionId)')
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('mountMainEffort: options must be an object when supplied')
  }
  const { onJudge, isInternalSelection, ledger, recordEvent, mainTasks, updateTaskCard, autoUsage } = options
  if (onJudge !== undefined && typeof onJudge !== 'function') {
    throw new TypeError('mountMainEffort: onJudge must be a function when supplied')
  }
  if (isInternalSelection !== undefined && typeof isInternalSelection !== 'function') {
    throw new TypeError('mountMainEffort: isInternalSelection must be a function when supplied')
  }
  if (ledger !== undefined
    && (ledger === null || (typeof ledger !== 'object' && typeof ledger !== 'function'))) {
    throw new TypeError('mountMainEffort: ledger must be an object when supplied')
  }
  if (recordEvent !== undefined && typeof recordEvent !== 'function') {
    throw new TypeError('mountMainEffort: recordEvent must be a function when supplied')
  }
  if (mainTasks !== undefined
    && (mainTasks === null || typeof mainTasks !== 'object' || typeof mainTasks.set !== 'function')) {
    throw new TypeError('mountMainEffort: mainTasks must be a WeakMap when supplied')
  }
  if (updateTaskCard !== undefined && typeof updateTaskCard !== 'function') {
    throw new TypeError('mountMainEffort: updateTaskCard must be a function when supplied')
  }
  const cardUpdater = updateTaskCard ?? defaultUpdateTaskCard
  const resolveEffort = options.resolveEffort ?? defaultResolveEffort
  if (typeof resolveEffort !== 'function') {
    throw new TypeError('mountMainEffort: resolveEffort must be a function when supplied')
  }

  let disposed = false
  const mount = {
    ctx,
    store,
    onJudge,
    autoUsage,
    isInternalSelection,
    ledger,
    recordEvent,
    mainTasks,
    updateTaskCard: cardUpdater,
    resolveEffort,
    disposed: false,
    attached: new WeakMap(),
    sessionStates: new WeakMap(),
    bySessionId: new Map(),
    states: new Set(),
  }
  const offs = []
  if (typeof store.registerEffortValidator === 'function') {
    try {
      const off = store.registerEffortValidator((sessionId, value, signal) => validateMenuEffort(mount, sessionId, value, signal))
      if (typeof off === 'function') offs.push(off)
    } catch {
      // A store refusing registration still uses request-time validation.
    }
  }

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
  if (typeof store.subscribeSession === 'function') {
    try {
      const off = store.subscribeSession((sessionId, next, patch) => {
        try {
          handleSessionSettings(mount, sessionId, next, patch)
        } catch {
          // A session-menu update must never throw into the store.
        }
      })
      if (typeof off === 'function') offs.push(off)
    } catch {
      // Older or partial stores can still use the global configuration path.
    }
  }

  // HMR replaces this plugin while existing sessions keep their live Agents;
  // agent/created will not fire again for them. The orchestrator surface
  // already reattaches itself for that reason, but the main-effort controller
  // used to rely solely on agent/created: after any plugin reload every
  // pre-existing root session silently lost automatic effort selection while
  // the session API still reported mainEffort: 'dynamic'. Reattach the
  // parent-less live Agents here, exactly like agent/created would.
  try {
    let agents
    try {
      agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    } catch {
      agents = undefined
    }
    if (agents === undefined || agents === null) {
      try {
        agents = ctx.agents
      } catch {
        agents = undefined
      }
    }
    if (agents !== null && typeof agents === 'object' && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        if (disposed) break
        try {
          attachState(mount, agent)
        } catch {
          // One unusable live Agent must not prevent the others from attaching.
        }
      }
    }
  } catch {
    // Live-Agent enumeration is best-effort; agent/created still attaches new ones.
  }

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
