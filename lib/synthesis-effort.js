import { resolveEffort as defaultResolveEffort } from './effort.js'
import { errorCode, errorMessage, isAborted, isNonArrayObject, isNonEmptyString, isObjectLike } from './runtime-contract.js'

const internalStates = new WeakMap()
const activeOverrides = new WeakMap()

function readSelection(value) {
  if (value === null || typeof value !== 'object') return undefined
  const { provider, model, reasoningEffort } = value
  if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return undefined
  if (reasoningEffort !== undefined && !isNonEmptyString(reasoningEffort)) return undefined
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

function sameSelection(left, right) {
  return left !== undefined && right !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null)
}

function localOnlyConfig(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return snapshot
  let auto
  try {
    auto = snapshot.auto
  } catch {
    return snapshot
  }
  if (!isNonArrayObject(auto)) return snapshot
  if (auto.mode === 'local') return snapshot
  return { ...snapshot, auto: { ...auto, mode: 'local' } }
}

function mainTaskIdOf(parent, mainTasks) {
  if (mainTasks === null || typeof mainTasks !== 'object'
    || typeof mainTasks.get !== 'function') {
    return undefined
  }
  let id
  try {
    id = mainTasks.get(parent)
  } catch {
    return undefined
  }
  return isNonEmptyString(id) ? id : undefined
}

function autoUsageCall(autoUsage, method, ...args) {
  if (autoUsage === null || autoUsage === undefined
    || (typeof autoUsage !== 'object' && typeof autoUsage !== 'function')) return undefined
  try {
    const call = autoUsage[method]
    if (typeof call !== 'function') return undefined
    return call.apply(autoUsage, args)
  } catch {
    return undefined
  }
}

function noteAutoDecision(autoUsage, autoTask, reason, selection, decisionStats) {
  if (autoTask === undefined) return
  autoUsageCall(autoUsage, 'noteDecision', {
    ...autoTask,
    ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
    ...(selection === undefined ? {} : { selection }),
    ...(decisionStats === undefined ? {} : { decisionStats }),
  })
}

function currentSelection(agent) {
  try {
    return readSelection(agent?.model?.current())
  } catch {
    return undefined
  }
}

function isAgentRunning(agent) {
  try {
    return agent?.status === 'running'
  } catch {
    return false
  }
}

function sessionOf(agent) {
  try {
    return agent?.session
  } catch {
    return undefined
  }
}

function sessionSeq(session) {
  try {
    return typeof session?.seq === 'number' || typeof session?.seq === 'bigint'
      ? Number(session.seq)
      : undefined
  } catch {
    return undefined
  }
}

function eventSeq(event) {
  if (event === null || typeof event !== 'object') return undefined
  const seq = event.seq
  if (typeof seq === 'number' && Number.isFinite(seq)) return seq
  if (typeof seq === 'bigint') return Number(seq)
  return undefined
}

function publishedSelectionSeq(session) {
  try {
    const event = session?.currentBatchPublication
    if (event?.type !== 'model/selection') return undefined
    return eventSeq(event)
  } catch {
    return undefined
  }
}

function stateOf(agent) {
  let state = internalStates.get(agent)
  if (state === undefined) {
    state = {
      selecting: 0,
      observing: 0,
      internalSeq: undefined,
      lastSelectionSeq: undefined,
      internalSelection: undefined,
      externalSelection: false,
    }
    internalStates.set(agent, state)
  }
  return state
}

export function isInternalSelection(agent) {
  if (!isObjectLike(agent)) return false
  const state = internalStates.get(agent)
  if (state === undefined) return false
  if (state.selecting > 0) return true
  if (state.internalSeq === undefined && state.internalSelection === undefined) return false
  const session = sessionOf(agent)
  const published = publishedSelectionSeq(session)
  if (published !== undefined) {
    return state.internalSeq !== undefined
      && published === state.internalSeq
      && state.externalSelection === false
  }
  if (!sameSelection(currentSelection(agent), state.internalSelection)) return false
  if (state.observing > 0) {
    if (state.externalSelection) return false
    if (state.internalSeq !== undefined && state.lastSelectionSeq !== undefined) {
      return state.lastSelectionSeq === state.internalSeq
    }
    return true
  }
  if (state.internalSeq !== undefined) {
    const currentSeq = sessionSeq(session)
    if (currentSeq !== undefined) return currentSeq === state.internalSeq + 1
  }
  return state.externalSelection === false
}

function commitInternalSelection(agent, selection) {
  const state = stateOf(agent)
  const session = sessionOf(agent)
  const before = sessionSeq(session)
  state.selecting += 1
  try {
    agent.model.select(selection)
  } finally {
    state.selecting -= 1
  }
  const after = sessionSeq(session)
  const committedSeq = before !== undefined && after !== undefined && after > before ? before : undefined
  state.internalSelection = readSelection(selection)
  state.externalSelection = false
  state.internalSeq = committedSeq
  state.lastSelectionSeq = committedSeq
}

async function selectionEventsSince(session, fromSeq) {
  if (fromSeq === undefined) return false
  if (typeof session?.readEvents === 'function') {
    try {
      const events = await session.readEvents(fromSeq)
      if (events !== null && typeof events === 'object' && typeof events.length === 'number') {
        for (let index = 0; index < events.length; index += 1) {
          if (events[index]?.type === 'model/selection') return true
        }
        return false
      }
    } catch {
    }
  }
  const current = sessionSeq(session)
  return current !== undefined && current > fromSeq
}

async function selectionChangedSince(agent, baseline) {
  const current = currentSelection(agent)
  if (!sameSelection(current, baseline?.selection)) return true
  return selectionEventsSince(sessionOf(agent), baseline?.seq)
}

export function captureMainSelectionBaseline(parent) {
  return {
    selection: currentSelection(parent),
    seq: sessionSeq(sessionOf(parent)),
  }
}

const SKIPPED_WARNING_PREFIX = 'synthesis effort'

function skipResult(requested, code, message, extra = {}) {
  return {
    aborted: false,
    applied: false,
    info: { requested, applied: false, status: 'skipped', code, message, ...extra },
    warnings: [`${SKIPPED_WARNING_PREFIX}: ${message}`],
  }
}

export async function applyMainSynthesisEffort(options = {}) {
  const { ctx, parent, signal, snapshot, llm, onJudge, taskText } = options
  const autoUsage = options.autoUsage
  const requested = options.mainEffort === undefined ? 'inherit' : options.mainEffort
  const resolveEffort = typeof options.resolveEffort === 'function'
    ? options.resolveEffort
    : defaultResolveEffort

  if (requested === 'inherit') {
    return {
      aborted: false,
      applied: false,
      info: { requested, applied: false, status: 'inherited' },
      warnings: [],
    }
  }
  if (!isNonEmptyString(requested)) {
    return skipResult(requested, 'INVALID_EFFORT', 'council.mainEffort must be a non-empty string; no synthesis effort was applied')
  }
  if (isAborted(signal)) return { aborted: true, applied: false, info: undefined, warnings: [] }
  if (!isAgentRunning(parent)) {
    return skipResult(requested, 'PARENT_NOT_RUNNING', `the main Agent is not running a turn; "${requested}" was not applied`)
  }
  if (typeof parent?.model?.select !== 'function') {
    return skipResult(requested, 'MODEL_SELECT_UNAVAILABLE', `the main Agent cannot select a model effort; "${requested}" was not applied`)
  }
  if (activeOverrides.has(parent)) {
    return skipResult(requested, 'EFFORT_ALREADY_ACTIVE', `another synthesis effort override is already active for the main Agent; "${requested}" was not applied`)
  }
  const baseline = options.baseline ?? captureMainSelectionBaseline(parent)
  if (baseline?.selection === undefined) {
    return skipResult(requested, 'SELECTION_UNAVAILABLE', 'the current main model selection is unavailable; no synthesis effort was applied')
  }
  if (await selectionChangedSince(parent, baseline)) {
    return skipResult(requested, 'EXTERNAL_SELECTION_CHANGED', `the main model selection changed while the council ran; "${requested}" was not applied`)
  }
  if (isAborted(signal)) return { aborted: true, applied: false, info: undefined, warnings: [] }

  const mainTaskId = mainTaskIdOf(parent, options.mainTasks)
  const session = sessionOf(parent)
  const sessionId = session?.id
  const autoTask = requested === 'dynamic' && mainTaskId !== undefined
    && autoUsage !== undefined && isNonEmptyString(sessionId)
    ? { sessionId, taskId: mainTaskId, scope: 'main', phase: 'synthesis' }
    : undefined
  const config = mainTaskId === undefined && requested === 'dynamic'
    ? localOnlyConfig(snapshot)
    : snapshot
  if (autoTask !== undefined) {
    autoUsageCall(autoUsage, 'trigger', autoTask)
  } else if (requested === 'dynamic' && mainTaskId === undefined
    && autoUsage !== undefined && isNonEmptyString(sessionId)) {
    autoUsageCall(autoUsage, 'markIncomplete', sessionId)
  }

  let resolved
  let resolvedSelection
  try {
    resolved = await resolveEffort({
      llm: llm ?? ctx?.llm,
      route: { provider: baseline.selection.provider, model: baseline.selection.model, effort: requested },
      parent,
      signal,
      task: typeof taskText === 'string' ? taskText : '',
      config,
      ...(mainTaskId === undefined ? {} : { taskId: mainTaskId }),
      sessionId: parent?.session?.id,
      ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
      ...(options.recordEvent === undefined ? {} : { recordEvent: options.recordEvent }),
      ...(options.revision === undefined ? {} : { revision: options.revision }),
      ...(typeof onJudge === 'function' ? { onJudge } : {}),
      ...(autoTask === undefined ? {} : { includeDecisionCode: true }),
    })
  } catch (error) {
    if (autoTask !== undefined && !isAborted(signal)) {
      noteAutoDecision(autoUsage, autoTask, 'decision-failed')
    }
    if (isAborted(signal)) return { aborted: true, applied: false, info: undefined, warnings: [] }
    return skipResult(
      requested,
      errorCode(error) ?? 'EFFORT_UNAVAILABLE',
      `"${requested}" synthesis effort could not be resolved: ${errorMessage(error)}`,
    )
  }
  resolvedSelection = readSelection(resolved?.selection)
  if (autoTask !== undefined) {
    noteAutoDecision(
      autoUsage,
      autoTask,
      resolved?.reasonCode,
      resolvedSelection,
      resolvedSelection === undefined ? undefined : resolved?.decisionStats,
    )
  }
  const noteSkip = () => {
    noteAutoDecision(autoUsage, autoTask, 'selection-failed', resolvedSelection)
  }
  if (isAborted(signal)) return { aborted: true, applied: false, info: undefined, warnings: [] }
  if (!isAgentRunning(parent)) {
    noteSkip('PARENT_NOT_RUNNING')
    return skipResult(requested, 'PARENT_NOT_RUNNING', `the main Agent is no longer running a turn; "${requested}" was not applied`)
  }
  if (activeOverrides.has(parent)) {
    noteSkip('EFFORT_ALREADY_ACTIVE')
    return skipResult(requested, 'EFFORT_ALREADY_ACTIVE', `another synthesis effort override is already active for the main Agent; "${requested}" was not applied`)
  }

  const offs = []
  let finished = false
  let fallbackScheduled = false
  let externalTakeover = false
  let committing = false
  let observationCounted = false
  let target
  let token
  let autoRelease

  const releaseAuto = () => {
    const release = autoRelease
    autoRelease = undefined
    if (typeof release !== 'function') return
    try {
      release()
    } catch {}
  }
  const bindAuto = (selection) => {
    if (autoTask === undefined || autoRelease !== undefined) return
    const release = autoUsageCall(autoUsage, 'bindSession', sessionId, {
      ...autoTask,
      agent: parent,
      ...(typeof resolved?.reasonCode === 'string' && resolved.reasonCode.length > 0
        ? { reason: resolved.reasonCode }
        : {}),
      selection,
    })
    autoRelease = typeof release === 'function' ? release : () => {}
  }
  const stopObserving = () => {
    if (!observationCounted) return
    observationCounted = false
    const state = internalStates.get(parent)
    if (state !== undefined) state.observing -= 1
  }
  const detach = () => {
    stopObserving()
    for (const off of offs.splice(0)) {
      try {
        if (typeof off === 'function') off()
      } catch {
      }
    }
  }
  const commitRefusal = (historyChanged) => {
    if (isAborted(signal)) return { aborted: true, applied: false, info: undefined, warnings: [] }
    if (finished) {
      return skipResult(requested, 'TURN_ENDED', `the main turn ended or the Agent was disposed before "${requested}" synthesis effort could be applied`)
    }
    if (!isAgentRunning(parent)) {
      return skipResult(requested, 'PARENT_NOT_RUNNING', `the main Agent is no longer running a turn; "${requested}" was not applied`)
    }
    if (activeOverrides.has(parent)) {
      return skipResult(requested, 'EFFORT_ALREADY_ACTIVE', `another synthesis effort override is already active for the main Agent; "${requested}" was not applied`)
    }
    if (historyChanged === true || externalTakeover || !sameSelection(currentSelection(parent), baseline.selection)) {
      return skipResult(requested, 'EXTERNAL_SELECTION_CHANGED', `the main model selection changed while resolving synthesis effort; "${requested}" was not applied`)
    }
    return undefined
  }
  const rollback = () => {
    try {
      if (target !== undefined && sameSelection(currentSelection(parent), target)) {
        committing = true
        try {
          commitInternalSelection(parent, baseline.selection)
        } finally {
          committing = false
        }
      }
    } catch {
    }
  }
  const restore = () => {
    if (finished) return
    finished = true
    try {
      if (target !== undefined && !externalTakeover && sameSelection(currentSelection(parent), target)) {
        committing = true
        try {
          commitInternalSelection(parent, baseline.selection)
        } finally {
          committing = false
        }
      }
    } catch {
    } finally {
      detach()
      releaseAuto()
      if (token !== undefined && activeOverrides.get(parent) === token) activeOverrides.delete(parent)
      if (typeof options.onFinished === 'function') {
        try {
          options.onFinished()
        } catch {
        }
      }
    }
  }
  const scheduleFallback = () => {
    if (finished || fallbackScheduled) return
    fallbackScheduled = true
    const run = () => {
      fallbackScheduled = false
      restore()
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(run)
    else Promise.resolve().then(run)
  }

  const listeners = [
    ['agent/turn-stopping', payload => {
      if (payload?.agent !== parent) return
      restore()
    }],
    ['agent/disposed', payload => {
      if (payload?.agent !== parent) return
      restore()
    }],
    ['session/event', (eventSession, event) => {
      if (eventSession !== session && eventSession?.id !== sessionId) return
      if (event?.type === 'model/selection') {
        if (committing) return
        const state = stateOf(parent)
        const seq = eventSeq(event)
        if (seq !== undefined) state.lastSelectionSeq = seq
        state.externalSelection = true
        externalTakeover = true
        releaseAuto()
        return
      }
      if (event?.type === 'turn/end') {
        releaseAuto()
        scheduleFallback()
      }
    }],
  ]
  try {
    for (const [name, listener] of listeners) {
      const off = ctx.on(name, listener)
      if (off !== undefined) offs.push(off)
    }
  } catch (error) {
    detach()
    noteSkip('OBSERVATION_UNAVAILABLE')
    return skipResult(requested, 'OBSERVATION_UNAVAILABLE', `synthesis effort lifecycle could not be observed: ${errorMessage(error)}`)
  }
  observationCounted = true
  stateOf(parent).observing += 1

  const historyChanged = await selectionChangedSince(parent, baseline)
  const refusal = commitRefusal(historyChanged)
  if (refusal !== undefined) {
    detach()
    if (refusal.aborted !== true) noteSkip(refusal.info.code)
    return refusal
  }

  const candidate = resolvedSelection
  if (candidate === undefined) {
    detach()
    noteSkip('EFFORT_RESULT_INVALID')
    return skipResult(requested, 'EFFORT_RESULT_INVALID', `"${requested}" synthesis effort did not resolve to a usable model selection`)
  }
  if (candidate.provider !== baseline.selection.provider || candidate.model !== baseline.selection.model) {
    detach()
    noteSkip('ROUTE_CHANGED')
    return skipResult(requested, 'ROUTE_CHANGED', `"${requested}" synthesis effort resolved to a different provider/model; the execution model is never changed, so it was not applied`)
  }
  const current = currentSelection(parent)
  if (sameSelection(candidate, current)) {
    if (autoTask === undefined) {
      detach()
      return {
        aborted: false,
        applied: false,
        info: { requested, applied: false, status: 'unchanged', selection: candidate },
        warnings: [],
      }
    }
    stopObserving()
    bindAuto(candidate)
    return {
      aborted: false,
      applied: false,
      restore,
      info: { requested, applied: false, status: 'unchanged', selection: candidate },
      warnings: [],
    }
  }
  target = candidate
  try {
    committing = true
    try {
      commitInternalSelection(parent, target)
    } finally {
      committing = false
    }
  } catch (error) {
    rollback()
    detach()
    noteSkip('EFFORT_APPLY_FAILED')
    return skipResult(requested, 'EFFORT_APPLY_FAILED', `"${requested}" synthesis effort could not be applied: ${errorMessage(error)}`)
  }

  if (!sameSelection(currentSelection(parent), target)) {
    rollback()
    detach()
    noteSkip('EFFORT_NOT_APPLIED')
    return skipResult(requested, 'EFFORT_NOT_APPLIED', `the main Agent did not accept "${requested}" synthesis effort; no temporary selection remains`)
  }

  token = Symbol('synthesis-effort')
  activeOverrides.set(parent, token)
  bindAuto(target)
  return {
    aborted: false,
    applied: true,
    restore,
    info: {
      requested,
      applied: true,
      status: 'applied',
      selection: target,
      previous: baseline.selection,
    },
    warnings: [],
  }
}
