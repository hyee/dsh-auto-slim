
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
const TURN_ASSISTANT_MAX_CHARS = 600
const TASK_CARD_MAX_CHARS = 120

function abortReason(kind) {
  const error = new Error(`main-effort: ${kind}`)
  error.code = 'MAIN_EFFORT_CANCELLED'
  error.kind = kind
  return error
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function resetAutoContext(state) {
  abortCardUpdate(state)
  state.lastAutoEffort = undefined
}

function abortCardUpdate(state) {
  state.cardTask?.controller?.abort(abortReason('task-card'))
  state.cardTask = undefined
}

function autoContextOf(state) {
  const context = {}
  if (state.lastAutoEffort) context.previousEffort = state.lastAutoEffort
  if (state.lastTaskSummary) context.previousSummary = state.lastTaskSummary
  if (state.taskCard) context.taskCard = state.taskCard
  return Object.keys(context).length === 0 ? undefined : context
}

function boundedTaskCard(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= TASK_CARD_MAX_CHARS) return trimmed
  return `${trimmed.slice(0, TASK_CARD_MAX_CHARS - 1).trimEnd()}…`
}

function messageText(message) {
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
    .map(block => block.text).join('\n')
}

function recordTask(state, turn, selection) {
  const { task, taskId, revision, config } = turn
  const continuation = isContinuationMessage(task)
  if (!continuation && isStandaloneSmallQuestion(task)) return
  // Remember the successful advice for short follow-ups, not as proof of a request.
  state.lastAutoEffort = selection.reasoningEffort
  if (!continuation) state.lastTaskSummary = summarizeTask(task)
  if (config.auto?.mode === 'model' && config.auto.taskCard === true) {
    state.cardTask = {
      key: turn.key,
      input: { task, taskId, revision, config, assistant: '', route: { provider: selection.provider, model: selection.model } },
    }
  }
}

async function finishTurn(mount, state) {
  const card = state.cardTask
  if (!card || card.controller) return
  const controller = card.controller = new AbortController()
  try {
    // session/event runs inside the host's append. Do not start a model call there.
    await Promise.resolve()
    if (controller.signal.aborted) return
    const value = await mount.updateTaskCard({
      ...card.input,
      llm: mount.ctx.llm,
      previousCard: state.taskCard,
      sessionId: state.sessionId,
      signal: controller.signal,
      onJudge: mount.onJudge,
      recordEvent: mount.recordEvent,
    })
    const next = boundedTaskCard(value)
    if (next && !controller.signal.aborted) state.taskCard = next
  } catch {
    // A failed update leaves the previous card intact.
  } finally {
    if (state.cardTask === card) state.cardTask = undefined
  }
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

function isMainSession(agent) {
  const session = agent?.session
  if (!session) return false
  const origin = session.header?.origin ?? session.origin
  const depth = session.header?.delegationDepth ?? session.delegationDepth
  return !SKIPPED_ORIGINS.has(origin) && !(depth > 0)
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

function decisionKey(config) {
  const mode = mainModeOf(config)
  return JSON.stringify([mode, config?.activeScheme, mode === 'dynamic' ? config.auto : undefined])
}

function judgementTimeoutOf(config, mode) {
  if (mode === 'dynamic') return normalizeAutoSettings(config.auto).timeoutMs + DYNAMIC_FALLBACK_GRACE_MS
  const timeout = config.auto?.timeoutMs
  return Number.isSafeInteger(timeout) && timeout > 0 ? timeout : DEFAULT_JUDGEMENT_TIMEOUT_MS
}

function revisionOf(store) {
  if (typeof store?.revision !== 'function') return undefined
  try {
    return store.revision()
  } catch {
    return undefined
  }
}

function noteManualTakeover(mount, state) {
  state.manualStopped = true
  stopSteps(state, 'manual')
  resetAutoContext(state)
  const { store } = mount
  if (!isSessionScopedStore(store)) state.stoppedKey = configKey(store.current())
  if (state.sessionId !== undefined && typeof store.setManual === 'function') {
    Promise.resolve(store.setManual(state.sessionId)).catch(() => {})
  }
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
  const config = (state.sessionId === undefined ? undefined : store.effectiveConfig?.(state.sessionId))
    ?? store.current?.()
  if (isSessionScopedStore(store) && config && config.enabled !== false && !config.mainEffort) {
    return { ...config, mainEffort: 'dynamic' }
  }
  return config
}

function isUserRequest(message) {
  return message?.role === 'user' && message.source?.kind === 'user' && message.source.form === undefined
}

function newMainTaskId(state, message) {
  const sessionId = state.sessionId ?? ''
  const rpcId = message.source.rpcId
  if (typeof rpcId === 'string' && rpcId.length > 0) {
    return stableTaskId('main', sessionId, 'rpc', rpcId)
  }
  const id = message.id
  if (typeof id === 'string' && id.length > 0) {
    return stableTaskId('main', sessionId, 'message', id)
  }
  return stableTaskId('main', sessionId, 'uuid', randomUUID())
}

async function abortable(promise, signal) {
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, cancelled])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function handleVolatileUpdate(mount) {
  for (const state of mount.states) {
    if (!state.stepTurn && !state.cardTask) continue
    try {
      const config = effectiveConfigFor(state, mount.store)
      const key = decisionKey(config)
      if (state.stepTurn && state.stepTurn.key !== key) {
        stopSteps(state, config?.enabled === false ? 'disabled' : 'superseded')
      }
      if (mainModeOf(config) !== 'dynamic') resetAutoContext(state)
      else if (state.cardTask && state.cardTask.key !== key) abortCardUpdate(state)
    } catch {
      stopSteps(state)
      abortCardUpdate(state)
    }
  }
}

function handleModelSelection(mount, state, data) {
  const selection = selectionOf(data)
  if (!selection) return
  const previous = state.lastSelection
  state.lastSelection = selection
  if (selectionsMatch(selection, state.selfCommit)) {
    if (state.stepTurn) state.stepTurn.applied = selection
    return
  }
  if (mount.isInternalSelection?.(state.agent)) return
  if (previous && !selectionsMatch(previous, selection)) noteManualTakeover(mount, state)
}

function handleSessionEvent(mount, session, event) {
  const state = mount.sessionStates.get(session)
  if (!state) return
  if (event.type === 'model/selection') {
    handleModelSelection(mount, state, event.data)
    return
  }
  const turn = state.stepTurn
  if (turn && event.data.turn === turn.turn && event.data.step === turn.step) {
    if (event.type === 'step/start' && turn.startingEntry) {
      // A captured choice is still unconsumed if pre-step is cancelled.
      turn.base = turn.startingEntry
      turn.startingEntry = undefined
    } else if (event.type === 'tool/call') {
      const { name } = event.data
      turn.activity = isPathWriteToolName(name) ? 'editing' : isShellToolName(name) ? 'executing' : 'working'
    } else if (event.type === 'tool/result') {
      turn.failed ||= event.data.message?.isError === true
    }
  }
  if (event.type === 'assistant/message' && state.cardTask && !state.cardTask.controller) {
    const card = state.cardTask.input
    const text = messageText(event.data.message)
    if (text) card.assistant = [card.assistant, text].filter(Boolean).join('\n').slice(0, TURN_ASSISTANT_MAX_CHARS)
  }
  if (event.type === 'turn/end') {
    if (turn) {
      turn.controller?.abort(abortReason('ended'))
      // Append is locked here. The council also restores on a microtask if stopping was skipped.
      const restore = () => { if (state.stepTurn === turn) stopSteps(state) }
      if (mount.isInternalSelection?.(state.agent)) queueMicrotask(() => queueMicrotask(restore))
      else queueMicrotask(restore)
    }
    if (event.data.reason?.kind === 'aborted') resetAutoContext(state)
    else void finishTurn(mount, state)
  }
}

function handleSessionSettings(mount, sessionId, next, patch) {
  const state = mount.bySessionId.get(sessionId)
  if (!state) return
  abortCardUpdate(state)
  const mode = mainModeOf(next)
  if (mode !== 'dynamic') state.lastAutoEffort = undefined
  if (patch?.enabled === true || typeof patch?.mainEffort === 'string') {
    state.manualStopped = false
    state.stoppedKey = undefined
  }
  const turn = state.stepTurn
  // A menu preference is not a host model selection. Replace only an outstanding decision;
  // its pre-step still owns the next selection and the same task budget.
  if (turn?.controller && !state.selfCommit && patch?.mainEffort && mode !== FOLLOW && mode !== 'dynamic') {
    turn.config = effectiveConfigFor(state, mount.store)
    turn.key = decisionKey(turn.config)
    turn.controller.abort(abortReason('superseded'))
  } else {
    stopSteps(state, next.enabled === false ? 'disabled' : 'superseded')
  }
}

function resolveMain(mount, state, current, config, signal, turn, initial) {
  const mode = mainModeOf(config)
  const taskId = initial ? turn.taskId : stableTaskId('main-step', turn.taskId, turn.turn, turn.step)
  const autoContext = initial ? autoContextOf(state) : { ...autoContextOf(state), step: turn.step, phase: turn.phase }
  return abortable(Promise.resolve().then(() => mount.resolveEffort({
    llm: mount.ctx.llm,
    route: { provider: current.provider, model: current.model, effort: mode },
    parent: state.agent, task: turn.task, config, signal, taskId,
    ...(mode === 'dynamic' && autoContext !== undefined ? { autoContext } : {}),
    ...(mode === 'dynamic' && mount.autoUsage !== undefined ? { includeDecisionCode: true } : {}),
    ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
    ...(mount.ledger === undefined ? {} : { ledger: mount.ledger }),
    ...(mount.recordEvent === undefined ? {} : { recordEvent: mount.recordEvent }),
    ...(turn.revision === undefined ? {} : { revision: turn.revision }),
    onJudge: mount.onJudge,
  })), signal)
}

function stopSteps(state, kind = 'superseded') {
  const turn = state.stepTurn
  if (!turn) return
  state.stepTurn = undefined
  turn.controller?.abort(abortReason(kind))
  if (state.manualStopped || !turn.applied || selectionsMatch(turn.applied, turn.base)) return
  if (!selectionsMatch(readSelection(state.agent), turn.applied)) return
  state.selfCommit = turn.base
  try {
    state.agent.model.select(turn.base)
    state.lastSelection = turn.base
  } catch {
    // The session may already be closed during teardown.
  } finally {
    state.selfCommit = undefined
  }
}

async function prepareNextStep(mount, state, payload, decision) {
  const { agent, step, modelSelection: current } = payload
  if (decision.kind !== 'enter' || payload.signal.aborted || state.gone) return
  let turn = state.stepTurn
  const initial = turn?.turn !== payload.turn
  const users = decision.messages.filter(isUserRequest)
  const text = users.map(messageText).findLast(Boolean)
  if (initial) {
    // Only the admitted batch owns a new main task. Steers and retries keep its identity.
    const message = users.at(-1)
    if (step !== 1 || !message || state.mainTurn === payload.turn) return
    state.mainTurn = payload.turn
    const taskId = newMainTaskId(state, message)
    mount.mainTasks?.set(agent, taskId)
    if (!text) return
    abortCardUpdate(state)
    const config = effectiveConfigFor(state, mount.store)
    if (state.stoppedKey !== undefined && state.stoppedKey !== configKey(config)) state.manualStopped = false
    const mode = mainModeOf(config)
    if (mode !== 'dynamic') state.lastAutoEffort = undefined
    if (state.manualStopped || mode === FOLLOW) return
    turn = state.stepTurn = {
      turn: payload.turn, step, task: text, taskId, base: current,
      config, key: decisionKey(config), revision: revisionOf(mount.store),
      phase: 'working', activity: 'working',
    }
  } else {
    // Tool continuations can enter with no new messages. Retries keep the captured selection.
    if (step <= turn.step || (!decision.messages.length && turn.failed === undefined)) return
    turn.step = step
    if (selectionsMatch(current, turn.pendingEntry)) {
      turn.startingEntry = current
      turn.pendingEntry = undefined
    }
    const trigger = turn.config.auto?.trigger
    if (mainModeOf(turn.config) !== 'dynamic' || (trigger !== 'step' && trigger !== 'adaptive')) return
    const phase = turn.failed ? 'tool-failure' : turn.activity
    turn.failed = undefined
    const task = text || turn.task
    if (trigger === 'adaptive' && turn.phase === phase && task === turn.task) return
    turn.task = task
    turn.phase = phase
  }
  if (!selectionsMatch(current, turn.applied ?? turn.base)) return
  let config
  do {
    config = turn.config
    await selectForStep(mount, state, payload, turn, initial)
  } while (state.stepTurn === turn && !payload.signal.aborted && config !== turn.config)
}

async function selectForStep(mount, state, payload, turn, initial) {
  const { agent, modelSelection: current } = payload
  const { config } = turn
  const mode = mainModeOf(config)
  const controller = turn.controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, payload.signal])
  const valid = () => !signal.aborted && state.stepTurn === turn
    && turn.key === decisionKey(effectiveConfigFor(state, mount.store))
    && selectionsMatch(current, readSelection(agent))
  const timer = setTimeout(() => controller.abort(abortReason('timeout')), judgementTimeoutOf(config, mode))
  try {
    if (!valid()) return
    const resolved = await resolveMain(mount, state, current, config, signal, turn, initial)
    if (!valid()) return
    const selection = selectionOf(resolved?.selection)
    if (!selection || selection.provider !== current.provider || selection.model !== current.model) {
      reportEffortStatus(mount, state, mode, 'failed')
      return
    }
    if (mode === 'dynamic' && resolved.decisionStats) {
      try { mount.autoUsage?.noteDecision({ sessionId: state.sessionId, decisionStats: resolved.decisionStats }) } catch {}
    }
    if (!selectionsMatch(selection, current)) {
      await selectRoute({
        agent, llm: mount.ctx.llm, selection, signal,
        beforeCommit() {
          if (!valid()) throw abortReason('superseded')
          state.selfCommit = selection
        },
      })
      if (state.stepTurn !== turn || !selectionsMatch(readSelection(agent), selection)) return
      state.lastSelection = turn.applied = selection
    }
    if (signal.aborted) return
    if (initial || mode !== 'dynamic') turn.pendingEntry = selection
    reportEffortStatus(mount, state, mode, 'ok')
    if (initial && mode === 'dynamic') recordTask(state, turn, selection)
  } catch {
    if (state.stepTurn === turn && config === turn.config && !payload.signal.aborted) {
      reportEffortStatus(mount, state, mode, 'failed')
    }
  } finally {
    clearTimeout(timer)
    state.selfCommit = undefined
    turn.controller = undefined
  }
}

function detachState(mount, state) {
  if (state.gone) return
  state.gone = true
  stopSteps(state, 'disposed')
  resetAutoContext(state)
  state.lifetimeCleanup?.()
  mount.attached.delete(state.agent)
  mount.sessionStates.delete(state.agent.session)
  mount.bySessionId.delete(state.sessionId)
  mount.states.delete(state)
}

function attachState(mount, agent) {
  if (mount.disposed || mount.attached.has(agent) || !isMainSession(agent) || agent.lifetimeSignal?.aborted) return
  const { session } = agent
  const sessionId = session.id ?? session.header?.id ?? agent.id
  const existing = mount.bySessionId.get(sessionId)
  if (existing) detachState(mount, existing)
  const state = {
    agent,
    sessionId,
    mainTurn: undefined,
    stepTurn: undefined,
    selfCommit: undefined,
    lastSelection: readSelection(agent),
    lastAutoEffort: undefined,
    lastTaskSummary: undefined,
    taskCard: undefined,
    cardTask: undefined,
    manualStopped: false,
    stoppedKey: undefined,
    gone: false,
    lifetimeCleanup: undefined,
  }
  mount.attached.set(agent, state)
  mount.sessionStates.set(session, state)
  if (sessionId !== undefined) mount.bySessionId.set(sessionId, state)
  mount.states.add(state)

  const lifetime = agent.lifetimeSignal
  if (lifetime) {
    const onAbort = () => detachState(mount, state)
    lifetime.addEventListener('abort', onAbort, { once: true })
    state.lifetimeCleanup = () => lifetime.removeEventListener('abort', onAbort)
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
      attachState(mount, payload?.agent ?? payload)
    } catch {
    }
  })
  listen('agent/pre-step', async (payload, next) => {
    const state = mount.attached.get(payload.agent)
    if (!state) return next()
    const decision = await next()
    // The host captured modelSelection before this waterfall. Never replace its decision.
    try { await prepareNextStep(mount, state, payload, decision) } catch {}
    return decision
  })
  listen('agent/turn-stopping', ({ agent, turn }) => {
    const state = mount.attached.get(agent)
    if (!state?.stepTurn || state.stepTurn.turn !== turn) return
    // A temporary synthesis selection is still owned by the council until its stopping hook.
    if (!mount.isInternalSelection?.(agent)) stopSteps(state, 'ended')
  })
  listen('agent/disposed', (payload) => {
    try {
      const state = mount.attached.get(payload?.agent ?? payload)
      if (state) detachState(mount, state)
    } catch {
    }
  })
  listen('session/event', (session, event) => {
    try {
      handleSessionEvent(mount, session, event)
    } catch {
    }
  })
  listen('loader/volatile-update', () => handleVolatileUpdate(mount))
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
    const agents = ctx.get?.('agents') ?? ctx.agents
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        try {
          attachState(mount, agent)
        } catch {
        }
      }
    }
  } catch {
  }

  return function dispose() {
    if (mount.disposed) return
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
        detachState(mount, state)
      } catch {
      }
    }
    mount.states.clear()
    mount.bySessionId.clear()
  }
}
