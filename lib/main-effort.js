
import { resolveEffort as defaultResolveEffort } from './effort.js'
import { selectRoute } from './select-route.js'
import { isPathWriteToolName, isShellToolName } from './tool-names.js'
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

function abortCardUpdate(state) {
  const controller = state.cardController
  state.cardController = undefined
  if (controller !== undefined && !controller.signal.aborted) {
    try {
      controller.abort(abortReason('task-card'))
    } catch {
    }
  }
  state.cardVersion += 1
}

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

function recordCommitted(state, mode, selection, job, config) {
  if (mode !== 'dynamic') return
  const task = typeof job.task === 'string' && job.task.length > 0 ? job.task : undefined
  if (task === undefined) return
  if (job.stepKey !== undefined) {
    state.stepTurn = {
      task, taskId: job.taskId, key: job.stepKey, base: selection,
      step: 0, phase: 'working', activity: 'working',
    }
  }
  const continuation = taskIsContinuation(task)
  if (!continuation && taskIsSmallQuestion(task)) return
  abortCardUpdate(state)
  state.lastAutoEffort = typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
    ? selection.reasoningEffort
    : undefined
  if (!continuation) {
    state.lastTaskSummary = taskSummaryOf(task)
  }
  state.lastTurnTask = task
  state.lastTurnRoute = { provider: selection.provider, model: selection.model }
  state.lastTurnConfig = config
  state.lastTurnTaskId = job.taskId
  state.lastTurnRevision = state.lastRevision
  state.turnAssistant = ''
}

function finishTurn(mount, state) {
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
  if (!left || !right) return false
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

function mainModeOf(config) {
  if (config === null || typeof config !== 'object') return FOLLOW
  if (config.enabled === false) return FOLLOW
  const effort = config.mainEffort
  if (typeof effort !== 'string' || effort.length === 0 || effort === FOLLOW) return FOLLOW
  return effort
}

function configKey(config) {
  if (config === null || typeof config !== 'object') return FOLLOW
  return JSON.stringify([
    config.enabled !== false,
    typeof config.mainEffort === 'string' ? config.mainEffort : FOLLOW,
  ])
}

function stepConfigKey(config) {
  if (mainModeOf(config) !== 'dynamic') return undefined
  const trigger = config.auto?.trigger
  if (trigger === 'step' || trigger === 'adaptive') return JSON.stringify([config.activeScheme, config.auto])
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
  try {
    return normalizeAutoSettings(config?.auto).timeoutMs + DYNAMIC_FALLBACK_GRACE_MS
  } catch {
    return base + DYNAMIC_FALLBACK_GRACE_MS
  }
}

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

function stopForManualTakeover(state, store) {
  state.manualStopped = true
  stopSteps(state)
  resetAutoContext(state)
  try {
    state.lastKey = configKey(effectiveConfigFor(state, store))
  } catch {
  }
  state.stoppedKey = state.lastKey
}

function noteManualTakeover(mount, state) {
  if (state.sessionId !== undefined && typeof mount.store.setManual === 'function') {
    try {
      const result = mount.store.setManual(state.sessionId)
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {})
      }
    } catch {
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

function reportEffortStatus(mount, state, mode, status) {
  if (!isExplicitEffort(mode) || state.sessionId === undefined) return
  if (typeof mount.store?.reportEffortStatus !== 'function') return
  try {
    mount.store.reportEffortStatus(state.sessionId, mode, status)
  } catch {
  }
}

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

function isUserRequest(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return false
  if (message.role !== undefined && message.role !== 'user') return false
  const source = message.source
  return source !== null && typeof source === 'object'
    && source.kind === 'user'
    && source.form === undefined
}

function isRetryRequest(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return false
  if (message.role !== undefined && message.role !== 'user') return false
  return message.source?.kind === 'retry'
}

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
    }
  }
  return taskId
}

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

function reportUnconfirmedDelivery(mount, state, job) {
  try {
    const event = { type: 'main.delivery.unconfirmed', state: 'unconfirmed', at: Date.now() }
    if (typeof state.sessionId === 'string' && state.sessionId.length > 0) event.sessionId = state.sessionId
    if (typeof job.taskId === 'string' && job.taskId.length > 0) event.taskId = job.taskId
    if (typeof mount.recordEvent === 'function') {
      const result = mount.recordEvent(event)
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
        Promise.resolve(result).catch(() => {})
      }
    }
  } catch {
  }
  try {
    const logger = mount.ctx?.logger
    if (logger !== undefined && logger !== null && typeof logger.warn === 'function') {
      const result = logger.warn(
        `auto-slim: main-session ${job.method} delivery is unconfirmed (attempted once; the host call threw or its promise rejected). `
        + 'It will not be replayed automatically; check the agent inbox and session state before resending.',
      )
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
        Promise.resolve(result).catch(() => {})
      }
    }
  } catch {
  }
}

function deliver(mount, state, job) {
  if (job.dropped || job.attempted || job.delivered) return false
  if (agentIsGone(state.agent)) return false
  const original = state.originals[job.method]
  if (typeof original !== 'function') return false
  job.attempted = true
  let result
  try {
    result = original.call(state.agent, job.message, ...job.rest)
  } catch {
    reportUnconfirmedDelivery(mount, state, job)
    return false
  }
  if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
    void Promise.resolve(result).then(
      () => {
        job.delivered = true
      },
      () => {
        reportUnconfirmedDelivery(mount, state, job)
      },
    )
    return true
  }
  job.delivered = true
  return true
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

function deliverHeldUnmodified(mount, state, held) {
  for (const job of held) {
    if (job.attempted || job.delivered || job.dropped) continue
    deliver(mount, state, job)
  }
}

function drainHeldOnClose(mount, state) {
  if (state.gone) return
  const held = takeHeldJobs(state)
  abortCurrentDecision(state, 'closed')
  deliverHeldUnmodified(mount, state, held)
}

function drainHeldForDisable(mount, state) {
  if (state.gone) return
  const held = takeHeldJobs(state)
  if (held.length === 0) return
  abortCurrentDecision(state, 'disabled')
  deliverHeldUnmodified(mount, state, held)
  for (const job of held) job.dropped = true
  releaseIdleWaiters(state)
}

function handleVolatileUpdate(mount) {
  if (mount.disposed) return
  for (const state of [...mount.states]) {
    if (state.gone) continue
    const pending = hasPending(state)
    if (!pending && !state.stepTurn && state.cardController === undefined && state.lastTurnConfig?.auto?.taskCard !== true) continue
    let config
    try {
      config = effectiveConfigFor(state, mount.store)
      if (state.stepTurn && state.stepTurn.key !== stepConfigKey(config)) stopSteps(state)
      if (state.currentJob?.stepKey && state.currentJob.stepKey !== stepConfigKey(config)) abortSupersededDecision(state)
    } catch {
      stopSteps(state)
      continue
    }
    if (config === null || typeof config !== 'object' || config.enabled !== false) continue
    resetAutoContext(state)
    if (!pending) continue
    try {
      drainHeldForDisable(mount, state)
    } catch {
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
  if (typeof mount.isInternalSelection === 'function' && mount.isInternalSelection(state.agent)) return
  const selection = selectionOf(data)
  if (selection === undefined) return
  const self = state.selfCommit
  if (self !== undefined && selectionsMatch(selection, self.selection)) {
    self.sawEvent = true
    if (self.turn && self.turn === state.stepTurn) state.lastSelection = self.turn.applied = selection
    return
  }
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
  const turn = state.stepTurn
  if (turn && event.data?.turn === turn.turn && event.data?.step === turn.step) {
    if (event.type === 'tool/call') {
      const { name } = event.data
      turn.activity = isPathWriteToolName(name) ? 'editing' : isShellToolName(name) ? 'executing' : 'working'
    } else if (event.type === 'tool/result') {
      turn.failed ||= event.data.message?.isError === true
    }
  }
  if (event.type === 'assistant/message') {
    accumulateTurnAssistant(state, event.data)
    return
  }
  if (event.type === 'turn/end') {
    if (turn) {
      turn.controller?.abort(abortReason('ended'))
      // Session append is locked here, including on paths that skipped turn-stopping.
      queueMicrotask(() => { if (state.stepTurn === turn) stopSteps(state) })
    }
    if (event.data?.reason?.kind === 'aborted') {
      dropHeldForAbortedTurn(state)
      resetAutoContext(state)
      return
    }
    finishTurn(mount, state)
  }
}

function handleSessionSettings(mount, sessionId, next, patch) {
  if (mount.disposed) return
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  const state = mount.bySessionId.get(sessionId)
  if (state === undefined || state.gone) return
  if (next === null || typeof next !== 'object') return
  stopSteps(state)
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
    state.lastAutoEffort = undefined
    clearTurnRecord(state)
    state.turnAssistant = ''
  }
  if (patch?.enabled === true || typeof patch?.mainEffort === 'string') {
    state.manualStopped = false
    state.stoppedKey = undefined
  }
  if (next.enabled === false) {
    drainHeldForDisable(mount, state)
    return
  }
  state.intentVersion += 1
  abortSupersededDecision(state)
}

function abortSupersededDecision(state) {
  const job = state.currentJob
  if (job === undefined || job.controller === undefined) return
  if (job.stage !== 'judging' && job.stage !== 'selecting') return
  if (job.stage === 'selecting' && job.committed === true) return
  if (job.controller.signal.aborted) return
  job.controller.abort(abortReason('superseded'))
}

function resolveMain(mount, state, current, config, signal, { task, taskId }, autoContext) {
  const mode = mainModeOf(config)
  return abortable(Promise.resolve().then(() => mount.resolveEffort({
    llm: mount.ctx.llm,
    route: { provider: current.provider, model: current.model, effort: mode },
    parent: state.agent, task, config, signal, taskId,
    ...(autoContext === undefined ? {} : { autoContext }),
    ...(mode === 'dynamic' && mount.autoUsage !== undefined ? { includeDecisionCode: true } : {}),
    ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
    ...(mount.ledger === undefined ? {} : { ledger: mount.ledger }),
    ...(mount.recordEvent === undefined ? {} : { recordEvent: mount.recordEvent }),
    ...(state.lastRevision === undefined ? {} : { revision: state.lastRevision }),
    onJudge: mount.onJudge,
  })), signal)
}

function stopSteps(state) {
  const turn = state.stepTurn
  if (!turn) return
  state.stepTurn = undefined
  turn.controller?.abort(abortReason('superseded'))
  if (state.manualStopped || !turn.applied || selectionsMatch(turn.applied, turn.base)) return
  const current = readSelection(state.agent)
  if (!current || !selectionsMatch(current, turn.applied)) return
  const self = state.selfCommit = { selection: turn.base, sawEvent: false }
  try {
    state.agent.model.select(turn.base)
    state.lastSelection = turn.base
  } catch {
    // The session may already be closed during teardown.
  } finally {
    if (state.selfCommit === self) state.selfCommit = undefined
  }
}

async function prepareNextStep(mount, state, payload, decision) {
  const turn = state.stepTurn
  const { agent, step, modelSelection } = payload
  if (!turn || decision.kind !== 'enter' || payload.signal.aborted) return
  if (!Number.isSafeInteger(step) || !Number.isSafeInteger(payload.turn) || step <= turn.step) return
  // Tool continuations can enter with no new messages. Retries keep the captured selection.
  if (!decision.messages.length && turn.failed === undefined) return
  if (step === 1) turn.turn = payload.turn
  if (payload.turn !== turn.turn) return
  turn.step = step
  const phase = turn.failed ? 'tool-failure' : turn.activity
  turn.failed = undefined
  const config = effectiveConfigFor(state, mount.store)
  if (turn.key !== stepConfigKey(config)) return stopSteps(state)
  const task = decision.messages.map(userTaskText).findLast(Boolean) ?? turn.task
  if (config.auto.trigger === 'adaptive' && turn.phase === phase && task === turn.task) return
  turn.task = task
  turn.phase = phase
  const current = turn.applied ?? turn.base
  if (!selectionsMatch(current, modelSelection)) return
  const controller = turn.controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, payload.signal])
  const valid = () => !signal.aborted && !mount.disposed && !state.gone && state.stepTurn === turn
    && turn.key === stepConfigKey(effectiveConfigFor(state, mount.store))
    && selectionsMatch(current, readSelection(agent))
  const timer = setTimeout(() => controller.abort(abortReason('timeout')), judgementTimeoutOf(config, 'dynamic'))
  let self
  try {
    if (!valid()) return
    const taskId = stableTaskId('main-step', turn.taskId, payload.turn, step)
    const context = { ...autoContextOf(state), step, phase }
    const resolved = await resolveMain(mount, state, current, config, signal, { task, taskId }, context)
    const selection = selectionOf(resolved?.selection)
    if (!valid() || !selection || selection.provider !== current.provider || selection.model !== current.model) return
    if (resolved.decisionStats) {
      try { mount.autoUsage?.noteDecision({ sessionId: state.sessionId, decisionStats: resolved.decisionStats }) } catch {}
    }
    if (selectionsMatch(selection, current)) return
    await selectRoute({
      agent, llm: mount.ctx.llm, selection, signal,
      beforeCommit() {
        if (!valid()) throw abortReason('superseded')
        self = state.selfCommit = { selection, turn }
      },
    })
    if (!self.sawEvent && state.stepTurn === turn && selectionsMatch(readSelection(agent), selection)) {
      state.lastSelection = turn.applied = selection
    }
  } finally {
    clearTimeout(timer)
    if (state.selfCommit === self) state.selfCommit = undefined
    turn.controller = undefined
  }
}

async function processJob(mount, state, job) {
  if (mount.disposed || state.gone || job.dropped) return
  const agent = state.agent
  state.currentJob = job
  let timer
  try {
    if (job.passthrough === true) {
      deliver(mount, state, job)
      return
    }

    if (job.method === 'steer' && isBusy(state)) {
      deliver(mount, state, job)
      return
    }

    abortCardUpdate(state)

    for (;;) {
      if (mount.disposed || state.gone || job.dropped) return

      if (isBusy(state)) {
        job.stage = 'waiting'
        await waitForIdleOrDrop(state, job)
        if (mount.disposed || state.gone || job.dropped) return
        if (job.method === 'steer' && isBusy(state)) {
          deliver(mount, state, job)
          return
        }
      }

      let config
      try {
        config = observeConfig(state, mount.store)
      } catch {
        deliver(mount, state, job)
        return
      }
      const mode = mainModeOf(config)
      if (mode !== 'dynamic') resetAutoContext(state)
      if (state.manualStopped || mode === FOLLOW) {
        deliver(mount, state, job)
        return
      }
      const recordAdvice = mode === 'dynamic' && mount.autoUsage !== undefined
      const current = readSelection(agent)
      if (current === undefined) {
        deliver(mount, state, job)
        return
      }
      state.lastSelection = current
      const autoContext = mode === 'dynamic' ? autoContextOf(state) : undefined

      const intentVersion = state.intentVersion
      job.stepKey = stepConfigKey(config)
      const controller = new AbortController()
      job.controller = controller
      job.stage = 'judging'
      timer = setTimeout(() => controller.abort(abortReason('timeout')), judgementTimeoutOf(config, mode))
      let resolved
      try {
        resolved = await resolveMain(mount, state, current, config, controller.signal, job, autoContext)
      } catch {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        job.controller = undefined
        if (mount.disposed || state.gone || job.dropped) return
        if (state.intentVersion !== intentVersion) {
          continue
        }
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
        deliver(mount, state, job)
        return
      }
      const selection = selectionOf(resolved?.selection)
      if (selection === undefined
        || selection.provider !== current.provider
        || selection.model !== current.model) {
        if (!state.manualStopped) reportEffortStatus(mount, state, mode, 'failed')
        deliver(mount, state, job)
        return
      }

      for (;;) {
        if (isBusy(state)) {
          job.stage = 'waiting'
          await waitForIdleOrDrop(state, job)
        }
        if (mount.disposed || state.gone || job.dropped) return
        if (state.manualStopped) {
          deliver(mount, state, job)
          return
        }
        if (state.intentVersion !== intentVersion) break
        if (recordAdvice && resolved.decisionStats && !job.adviceRecorded) {
          job.adviceRecorded = true
          try { mount.autoUsage.noteDecision({ sessionId: state.sessionId, decisionStats: resolved.decisionStats }) } catch {}
        }


        job.stage = 'selecting'
        job.committed = false
        const selfCommit = { selection, sawEvent: false }
        state.selfCommit = selfCommit
        timer = setTimeout(() => controller.abort(abortReason('timeout')), judgementTimeoutOf(config, mode))
        try {
          await abortable(selectRoute({
            agent,
            llm: mount.ctx.llm,
            selection,
            signal: controller.signal,
            beforeCommit: () => {
              if (isBusy(state)) throw abortReason('busy')
              if (job.stepKey && job.stepKey !== stepConfigKey(effectiveConfigFor(state, mount.store))) throw abortReason('superseded')
              job.committed = true
            },
          }), controller.signal)
        } catch (error) {
          if (mount.disposed || state.gone || job.dropped) return
          if (!job.committed && state.intentVersion !== intentVersion) break
          if (error?.code === ABORT_CODE && error.kind === 'busy') continue
          if (!job.committed || !selfCommit.sawEvent) {
            if (selfCommit.sawEvent && !state.manualStopped && !selectionsMatch(current, selection)) {
              state.lastSelection = selection
              noteManualTakeover(mount, state)
            }
            if (!state.manualStopped) reportEffortStatus(mount, state, mode, 'failed')
            deliver(mount, state, job)
            return
          }
        } finally {
          clearTimeout(timer)
          timer = undefined
          if (state.selfCommit === selfCommit) state.selfCommit = undefined
        }
        if (mount.disposed || state.gone || job.dropped) return
        if (!state.manualStopped) {
          state.lastSelection = selection
          reportEffortStatus(mount, state, mode, 'ok')
          recordCommitted(state, mode, selection, job, config)
        }
        deliver(mount, state, job)
        return
      }
      job.controller = undefined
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

function hasPending(state) {
  return state.currentJob !== undefined || state.queue.length > 0
}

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

  const identity = promptIdentityOf(message)
  if (heldPromptJob(state, identity) !== undefined) return undefined

  const task = userTaskText(message)
  const pending = hasPending(state)
  const taskId = reserveMainTask(mount, state, message)

  if (method === 'steer' && isBusy(state)) return original.call(state.agent, ...args)

  if (task === undefined) {
    if (!pending) {
      return original.call(state.agent, ...args)
    }
    enqueue(mount, state, {
      method,
      message,
      rest,
      taskId,
      promptIdentity: identity,
      passthrough: true,
      stage: 'queued',
      dropped: false,
      attempted: false,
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
      return original.call(state.agent, ...args)
    }
    const current = readSelection(state.agent)
    if (current === undefined) {
      return original.call(state.agent, ...args)
    }
    state.lastSelection = current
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
    attempted: false,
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
  }
}

function detachState(mount, state) {
  if (state.detached) return
  state.detached = true
  stopSteps(state)
  state.gone = true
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
    stepTurn: undefined,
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
        }
      }
      lifetime.addEventListener('abort', onAbort, { once: true })
      state.lifetimeCleanup = () => lifetime.removeEventListener('abort', onAbort)
    }
  } catch {
  }
}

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
    }
  })
  listen('agent/pre-step', async (payload, next) => {
    const state = mount.attached.get(payload.agent)
    const turn = state?.stepTurn
    if (!turn) return next()
    const decision = await next()
    if (state.stepTurn === turn) {
      try { await prepareNextStep(mount, state, payload, decision) } catch {}
    }
    return decision
  })
  listen('agent/turn-stopping', ({ agent }) => {
    const state = mount.attached.get(agent)
    if (state) stopSteps(state)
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
    }
  })
  listen('agent/disposed', (payload) => {
    try {
      const agent = payload?.agent ?? payload
      if (agent === null || typeof agent !== 'object') return
      const state = mount.attached.get(agent)
      if (state !== undefined) detachState(mount, state)
    } catch {
    }
  })
  listen('session/event', (session, event) => {
    try {
      handleSessionEvent(mount, session, event)
    } catch {
    }
  })
  listen('loader/volatile-update', () => {
    try {
      handleVolatileUpdate(mount)
    } catch {
    }
  })
  if (typeof store.subscribeSession === 'function') {
    try {
      const off = store.subscribeSession((sessionId, next, patch) => {
        try {
          handleSessionSettings(mount, sessionId, next, patch)
        } catch {
        }
      })
      if (typeof off === 'function') offs.push(off)
    } catch {
    }
  }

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
        }
      }
    }
  } catch {
  }

  return function dispose() {
    if (disposed) return
    disposed = true
    mount.disposed = true
    for (const off of offs) {
      try {
        off()
      } catch {
      }
    }
    offs.length = 0
    for (const state of [...mount.states]) {
      try {
        drainHeldOnClose(mount, state)
      } catch {
      }
      try {
        detachState(mount, state)
      } catch {
      }
    }
    mount.states.clear()
    mount.bySessionId.clear()
  }
}
