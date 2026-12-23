/**
 * Main-agent synthesis reasoning-effort override.
 *
 * The host captures a step's model selection before `agent/pre-step`, and
 * `agent/request` may not change provider/model/effort after that capture.
 * So a temporary effort for main-model synthesis must be committed with
 * `agent.model.select()` before the next step's pre-step, and restored while
 * no request is in flight:
 *
 *   - `agent/turn-stopping` fires after the step ends and before `turn/end`
 *     on normal turn completion; restore there synchronously.
 *   - Error/abort turns skip `agent/turn-stopping`, so `session/event`
 *     `turn/end` schedules a deferred fallback (never call `model.select()`
 *     synchronously inside that event: session append is still publishing).
 *
 * The override marks its own selection commits so `isInternalSelection(agent)`
 * can let a manual-takeover watcher ignore the temporary selection and its
 * restoration. Selection history is checked through the public async
 * `session.readEvents()` API and through `session/event` publication tracking
 * (never the deprecated synchronous `snapshotEvents()`/`eventAt()` readers).
 * Any other selection event observed before restoration means a user or
 * external owner took over, so the old selection is not restored.
 *
 * Main-mode synthesis reuses the running main task's judgement budget through
 * `options.mainTasks` (the WeakMap published by `mountMainEffort`). When that
 * task id cannot be verified, dynamic Auto is resolved with a local-rule copy
 * of the snapshot (the caller's config is never mutated), so synthesis never
 * opens a fresh judge budget.
 */
import { resolveEffort as defaultResolveEffort } from './effort.js'

const internalStates = new WeakMap()
const activeOverrides = new WeakMap()

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function errorCode(error) {
  return error !== null && typeof error === 'object'
    && typeof error.code === 'string' && error.code.length > 0
    ? error.code
    : undefined
}

function errorMessage(error) {
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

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

/**
 * Main-mode synthesis may never open a fresh Auto judgement budget. When the
 * still-running main task id cannot be verified, resolve dynamic effort with a
 * copy whose Auto mode is local; the frozen snapshot is never mutated.
 */
function localOnlyConfig(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return snapshot
  let auto
  try {
    auto = snapshot.auto
  } catch {
    return snapshot
  }
  if (auto === null || typeof auto !== 'object' || Array.isArray(auto)) return snapshot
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
  return typeof id === 'string' && id.length > 0 ? id : undefined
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

/**
 * Whether the agent's current/last model-selection event was committed by this
 * module's temporary synthesis-effort override (apply or restore).
 * @param {object} agent - the main Agent being observed.
 * @returns {boolean} true while observing a selection committed by this module.
 */
export function isInternalSelection(agent) {
  if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return false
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
    // After the listeners detach, the log cursor tells whether any event has
    // been appended after our own selection commit.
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
      // Fall back to the append cursor when history cannot be read.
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

/**
 * Capture the main Agent's selection and session cursor before council work.
 * @param {object} parent - the live main Agent invoking the council tool.
 * @returns {{ selection: object|undefined, seq: number|undefined }} baseline
 */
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

/**
 * Resolve and temporarily apply the configured main-synthesis effort.
 *
 * Only a verified `ready_for_main` caller should invoke this. It never changes
 * provider/model, never edits an in-flight request, and leaves the previous
 * selection untouched on skip/abort.
 *
 * @param {object} options
 * @param {object} options.ctx - Cordis context with `on` and `llm`.
 * @param {object} options.parent - live main Agent (`status`, `model`, `session`).
 * @param {AbortSignal|undefined} options.signal - council execution signal.
 * @param {object} options.snapshot - fixed council configuration snapshot.
 * @param {object} options.llm - host LLM service used by resolveEffort.
 * @param {string} options.mainEffort - council.mainEffort value.
 * @param {{ selection?: object, seq?: number }} [options.baseline] - captured at council start.
 * @param {Function} [options.onJudge] - judge attribution hook.
 * @param {string} [options.taskText] - synthesis task text for dynamic judgement.
 * @param {WeakMap} [options.mainTasks] - parent Agent to current main task id.
 * @param {object} [options.ledger] - task ledger forwarded to resolveEffort.
 * @param {Function} [options.recordEvent] - diagnostic sink forwarded to resolveEffort.
 * @param {number} [options.revision] - frozen config revision forwarded to resolveEffort.
 * @param {Function} [options.resolveEffort] - override for tests.
 * @returns {Promise<{ aborted: boolean, applied: boolean, info: object, warnings: string[] }>}
 */
export async function applyMainSynthesisEffort(options = {}) {
  const { ctx, parent, signal, snapshot, llm, onJudge, taskText } = options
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
  if (signal?.aborted === true) return { aborted: true, applied: false, info: undefined, warnings: [] }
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
  if (signal?.aborted === true) return { aborted: true, applied: false, info: undefined, warnings: [] }

  // Main synthesis shares the running main task's judgement budget. Without
  // a verified main task id, dynamic Auto must remain local: creating another
  // task id here would silently grant the synthesis a fresh judge call.
  const mainTaskId = mainTaskIdOf(parent, options.mainTasks)
  const config = mainTaskId === undefined && requested === 'dynamic'
    ? localOnlyConfig(snapshot)
    : snapshot

  let resolved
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
    })
  } catch (error) {
    if (signal?.aborted === true) return { aborted: true, applied: false, info: undefined, warnings: [] }
    return skipResult(
      requested,
      errorCode(error) ?? 'EFFORT_UNAVAILABLE',
      `"${requested}" synthesis effort could not be resolved: ${errorMessage(error)}`,
    )
  }
  if (signal?.aborted === true) return { aborted: true, applied: false, info: undefined, warnings: [] }
  if (!isAgentRunning(parent)) {
    return skipResult(requested, 'PARENT_NOT_RUNNING', `the main Agent is no longer running a turn; "${requested}" was not applied`)
  }
  if (activeOverrides.has(parent)) {
    return skipResult(requested, 'EFFORT_ALREADY_ACTIVE', `another synthesis effort override is already active for the main Agent; "${requested}" was not applied`)
  }

  const session = sessionOf(parent)
  const sessionId = session?.id
  const offs = []
  let finished = false
  let fallbackScheduled = false
  let externalTakeover = false
  let committing = false
  let observationCounted = false
  let target
  let token

  const detach = () => {
    if (observationCounted) {
      observationCounted = false
      const state = internalStates.get(parent)
      if (state !== undefined) state.observing -= 1
    }
    for (const off of offs.splice(0)) {
      try {
        if (typeof off === 'function') off()
      } catch {
        // Listener cleanup is best effort.
      }
    }
  }
  const commitRefusal = (historyChanged) => {
    if (signal?.aborted === true) return { aborted: true, applied: false, info: undefined, warnings: [] }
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
      // A failed rollback must not hide the apply error.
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
      // Session/agent may already be closed; there is no future request to clean.
    } finally {
      detach()
      if (token !== undefined && activeOverrides.get(parent) === token) activeOverrides.delete(parent)
      if (typeof options.onFinished === 'function') {
        try {
          options.onFinished()
        } catch {
          // Completion notification is best effort.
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

  // Never call model.select() synchronously from a session/event turn/end
  // observer: Session.append rejects reentrant publication. Turn-stopping runs
  // outside any append, and abnormal turn ends use the deferred fallback.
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
        return
      }
      if (event?.type === 'turn/end') scheduleFallback()
    }],
  ]
  try {
    for (const [name, listener] of listeners) {
      const off = ctx.on(name, listener)
      if (off !== undefined) offs.push(off)
    }
  } catch (error) {
    detach()
    return skipResult(requested, 'OBSERVATION_UNAVAILABLE', `synthesis effort lifecycle could not be observed: ${errorMessage(error)}`)
  }
  observationCounted = true
  stateOf(parent).observing += 1

  // Listeners are active for the final history read: a selection change is
  // observed by the listener and/or the read, while turn-stopping or disposal
  // during the await sets `finished` and detaches. Verify once after the await
  // so an event that landed mid-read cannot be followed by a late commit.
  const historyChanged = await selectionChangedSince(parent, baseline)
  const refusal = commitRefusal(historyChanged)
  if (refusal !== undefined) {
    detach()
    return refusal
  }

  target = readSelection(resolved?.selection)
  if (target === undefined) {
    detach()
    return skipResult(requested, 'EFFORT_RESULT_INVALID', `"${requested}" synthesis effort did not resolve to a usable model selection`)
  }
  if (target.provider !== baseline.selection.provider || target.model !== baseline.selection.model) {
    detach()
    return skipResult(requested, 'ROUTE_CHANGED', `"${requested}" synthesis effort resolved to a different provider/model; the execution model is never changed, so it was not applied`)
  }
  const current = currentSelection(parent)
  if (sameSelection(target, current)) {
    detach()
    return {
      aborted: false,
      applied: false,
      info: { requested, applied: false, status: 'unchanged', selection: target },
      warnings: [],
    }
  }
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
    return skipResult(requested, 'EFFORT_APPLY_FAILED', `"${requested}" synthesis effort could not be applied: ${errorMessage(error)}`)
  }

  if (!sameSelection(currentSelection(parent), target)) {
    rollback()
    detach()
    return skipResult(requested, 'EFFORT_NOT_APPLIED', `the main Agent did not accept "${requested}" synthesis effort; no temporary selection remains`)
  }

  token = Symbol('synthesis-effort')
  activeOverrides.set(parent, token)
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
