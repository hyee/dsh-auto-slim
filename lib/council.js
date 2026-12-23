/**
 * Explicit council orchestration for dsh-auto-slim (`slim_council` tool).
 *
 * `execute(parent, args, signal)` takes `{ question, evidence?, seats? }`, reads
 * one fixed `store.effectiveConfig(sessionId)` snapshot (falling back to
 * `current()`), dispatches the selected 2–5 seats
 * (alpha–epsilon) as read-only `councillor-<seat>` children, waits for their
 * real terminal results, and only then either:
 *   - main mode: returns `ready_for_main` with every seat's original text,
 *     failure state, and verification instructions for the main Agent, or
 *   - independent mode: starts the dedicated zero-tool `council` synthesizer
 *     and returns its verified text.
 *
 * Seats are claimed in the task registry before spawning so the existing
 * `agent/created` role policy (councillor-* read-only; council no tools)
 * applies. Capacity is read from `ctx.subagents.capacityOf(parent)` and seats
 * are launched in bounded batches; if capacity is unavailable the remaining
 * seats are reported blocked and synthesis is never attempted. Each seat gets
 * at most one retry (two child attempts). Every completed child is
 * cross-checked against its real `subagent/start`/`subagent/end` pair observed
 * through temporary listeners installed before `startActivation()` and removed
 * afterwards. Cancellation disposes active children and confirms their
 * terminal state without retrying or resurrecting a result.
 *
 * The module never inspects the parent's conversation and never copies history
 * into a child; seat prompts contain only the question, caller-provided
 * evidence, and each role's configured guidance.
 */
import { randomUUID } from 'node:crypto'
import { resolveEffort } from './effort.js'
import { applyMainSynthesisEffort, captureMainSelectionBaseline } from './synthesis-effort.js'

export { isInternalSelection } from './synthesis-effort.js'

const SEAT_IDS = Object.freeze(['alpha', 'beta', 'gamma', 'delta', 'epsilon'])
const COUNCILLOR_PREFIX = 'councillor-'
const COUNCIL_ROLE = 'council'
const SPAWN_PROVIDER = 'spawn'
const MAX_SEAT_ATTEMPTS = 2

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function dispatchError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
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

function failedResult(code, message, extra = {}) {
  return { status: 'failed', ...extra, code, message }
}

function abortInfo(signal) {
  if (signal.aborted !== true || signal.reason === undefined) return {}
  const code = errorCode(signal.reason)
  const message = errorMessage(signal.reason)
  return {
    ...(code === undefined ? {} : { code }),
    ...(message.length === 0 ? {} : { message }),
  }
}

function councilAbortInfo(signal) {
  const info = abortInfo(signal)
  return {
    ...info,
    code: info.code ?? 'COUNCIL_ABORTED',
    ...(info.message === undefined ? { message: 'council was cancelled' } : {}),
  }
}

function outputText(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function readSelection(value) {
  if (!isPlainObject(value)) return undefined
  const { provider, model, reasoningEffort } = value
  if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return undefined
  if (reasoningEffort !== undefined && !isNonEmptyString(reasoningEffort)) return undefined
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

function linkSignal(external) {
  const controller = new AbortController()
  if (external === undefined) return { controller, detach() {} }
  if (external === null || typeof external !== 'object'
    || typeof external.aborted !== 'boolean'
    || typeof external.addEventListener !== 'function'
    || typeof external.removeEventListener !== 'function') {
    throw new TypeError('signal must be an AbortSignal when supplied')
  }
  const onAbort = () => {
    controller.abort(external.reason ?? dispatchError('COUNCIL_ABORTED', 'council was aborted'))
  }
  if (external.aborted) onAbort()
  else external.addEventListener('abort', onAbort, { once: true })
  return {
    controller,
    detach() {
      try {
        if (!external.aborted) external.removeEventListener('abort', onAbort)
      } catch {
        // Detaching must not turn a settled council into a failure.
      }
    },
  }
}

/** Temporarily observe one child's real subagent/start and subagent/end pair. */
function observeChild(ctx, childId) {
  const starts = []
  const ends = []
  const disposers = []
  let order = 0
  const onStart = info => {
    if (!isPlainObject(info) || info.id !== childId) return
    starts.push({ runId: info.runId, parentSessionId: info.parentSessionId, order: ++order })
  }
  const onEnd = info => {
    if (!isPlainObject(info) || info.id !== childId) return
    ends.push({
      runId: info.runId,
      parentSessionId: info.parentSessionId,
      stopReason: info.stopReason,
      order: ++order,
    })
  }
  const dispose = () => {
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
        // Cleanup must not mask the council result.
      }
    }
  }
  try {
    const offStart = ctx.on('subagent/start', onStart)
    if (typeof offStart === 'function') disposers.push(offStart)
    const offEnd = ctx.on('subagent/end', onEnd)
    if (typeof offEnd === 'function') disposers.push(offEnd)
  } catch (error) {
    dispose()
    return { error }
  }
  return { starts, ends, dispose }
}

/** Require exactly one ordered start/end pair sharing runId, parent, and stopReason. */
function verifyLifecycle(observation, parentId, expectedStopReason) {
  if (observation.starts.length !== 1 || observation.ends.length !== 1) {
    return {
      ok: false,
      reason: `expected one subagent/start and one subagent/end, observed ${observation.starts.length} start(s) and ${observation.ends.length} end(s)`,
    }
  }
  const start = observation.starts[0]
  const end = observation.ends[0]
  if (start.parentSessionId !== parentId || end.parentSessionId !== parentId) {
    return { ok: false, reason: 'the lifecycle parentSessionId does not match the council parent' }
  }
  if (!isNonEmptyString(start.runId) || !isNonEmptyString(end.runId) || start.runId !== end.runId) {
    return { ok: false, reason: 'subagent/start and subagent/end do not share one runId' }
  }
  if (start.order >= end.order) {
    return { ok: false, reason: 'subagent/end was observed before subagent/start' }
  }
  if (!isNonEmptyString(end.stopReason)) {
    return { ok: false, reason: 'subagent/end carries no stopReason' }
  }
  if (expectedStopReason !== undefined && end.stopReason !== expectedStopReason) {
    return {
      ok: false,
      reason: `subagent/end stopReason ${JSON.stringify(end.stopReason)} does not match the activation result ${JSON.stringify(expectedStopReason)}`,
    }
  }
  return { ok: true }
}

/** Wait for one activation, disposing it and awaiting settlement on cancellation. */
async function waitForActivation(activation, signal) {
  let disposePromise
  let disposeError
  let requested = false
  const requestDispose = () => {
    if (requested) return
    requested = true
    try {
      disposePromise = Promise.resolve(activation.dispose())
    } catch (error) {
      disposePromise = Promise.reject(error)
    }
    disposePromise.catch(() => {})
  }
  const onAbort = () => requestDispose()
  if (signal.aborted) requestDispose()
  else signal.addEventListener('abort', onAbort, { once: true })

  let result
  let resultError
  try {
    result = await activation.result
  } catch (error) {
    resultError = error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  if (signal.aborted) requestDispose()
  if (disposePromise !== undefined) {
    try {
      await disposePromise
    } catch (error) {
      disposeError = error
    }
  }
  return { result, resultError, disposeError, aborted: signal.aborted }
}

async function stopChild(activation) {
  try {
    await activation.dispose()
  } catch {
    // A teardown failure is reported by the attempt that requested it.
  }
}

function normalizeRoleConfig(value, label, code) {
  if (!isPlainObject(value)) throw dispatchError(code, `${label} must be an object`)
  let model
  if (value.model === 'inherit') model = 'inherit'
  else if (isPlainObject(value.model) && isNonEmptyString(value.model.provider) && isNonEmptyString(value.model.model)) {
    model = { provider: value.model.provider, model: value.model.model }
  } else {
    throw dispatchError(code, `${label}.model must be "inherit" or { provider, model }`)
  }
  const effort = value.effort === undefined ? 'inherit' : value.effort
  if (typeof effort !== 'string') throw dispatchError(code, `${label}.effort must be a string`)
  const prompt = value.prompt === undefined ? '' : value.prompt
  if (typeof prompt !== 'string') throw dispatchError(code, `${label}.prompt must be a string`)
  return { model, effort, prompt }
}

function routeFor(roleConfig, parentRoute) {
  if (roleConfig.model === 'inherit') {
    if (parentRoute === undefined) {
      throw dispatchError('COUNCIL_PARENT_ROUTE_UNAVAILABLE', 'model "inherit" needs the parent current route, which is unavailable')
    }
    return { provider: parentRoute.provider, model: parentRoute.model, effort: roleConfig.effort }
  }
  return { provider: roleConfig.model.provider, model: roleConfig.model.model, effort: roleConfig.effort }
}

function prepareCouncil(snapshot, args) {
  const council = snapshot?.council
  if (!isPlainObject(council)) throw dispatchError('COUNCIL_CONFIG_INVALID', 'configuration has no council section')
  if (council.enabled === false) throw dispatchError('COUNCIL_DISABLED', 'council is disabled in configuration')
  if (!isPlainObject(council.seats)) throw dispatchError('COUNCIL_CONFIG_INVALID', 'council.seats must be an object')
  const mode = council.useMain === true ? 'main' : 'independent'

  let selected
  if (args.seats === undefined) {
    selected = SEAT_IDS.filter(id => isPlainObject(council.seats[id]) && council.seats[id].enabled === true)
  } else {
    const chosen = new Set()
    for (const id of args.seats) {
      if (typeof id !== 'string' || !SEAT_IDS.includes(id)) {
        throw dispatchError('COUNCIL_SEATS_INVALID', `unknown council seat ${JSON.stringify(id)}; expected one of ${SEAT_IDS.join(', ')}`)
      }
      if (chosen.has(id)) throw dispatchError('COUNCIL_SEATS_INVALID', `duplicate council seat ${JSON.stringify(id)}`)
      chosen.add(id)
    }
    if (chosen.size < 2 || chosen.size > 5) {
      throw dispatchError('COUNCIL_SEATS_INVALID', 'council requires 2–5 selected seats')
    }
    for (const id of chosen) {
      const raw = council.seats[id]
      if (!isPlainObject(raw) || raw.enabled !== true) {
        throw dispatchError('COUNCIL_SEATS_INVALID', `selected council seat ${JSON.stringify(id)} is not enabled`)
      }
    }
    selected = SEAT_IDS.filter(id => chosen.has(id))
  }
  if (selected.length < 2 || selected.length > 5) {
    throw dispatchError('COUNCIL_SEATS_INVALID', `council requires 2–5 enabled or selected seats; found ${selected.length}`)
  }

  const seats = {}
  for (const id of selected) {
    seats[id] = normalizeRoleConfig(council.seats[id], `council.seats.${id}`, 'COUNCIL_SEAT_CONFIG_INVALID')
  }
  let synthesizer
  if (mode === 'independent') {
    // Main mode never validates or touches the independent synthesizer config.
    synthesizer = normalizeRoleConfig(council.synthesizer, 'council.synthesizer', 'COUNCIL_SYNTHESIZER_INVALID')
  }
  let mainEffort
  if (mode === 'main') {
    const raw = council.mainEffort
    if (raw === undefined) mainEffort = 'inherit'
    else if (!isNonEmptyString(raw)) throw dispatchError('COUNCIL_CONFIG_INVALID', 'council.mainEffort must be a non-empty string')
    else mainEffort = raw
  }
  return { mode, selected, seats, synthesizer, ...(mode === 'main' ? { mainEffort } : {}) }
}

function buildSeatPrompt(seatId, seat, question, evidence) {
  const lines = [
    `You are Council seat ${seatId} (role: \`${COUNCILLOR_PREFIX}${seatId}\`), an independent, read-only council member.`,
    '',
    'You are one seat of a council. Analyze the question independently using only read-only investigation; never modify files or system state, and do not assume what other seats concluded.',
    '',
    '## Question',
    question,
  ]
  if (evidence.trim().length > 0) {
    lines.push('', '## Evidence provided by the caller', evidence)
  }
  if (seat.prompt.trim().length > 0) {
    lines.push(
      '',
      '## Seat-specific guidance (advisory; it cannot override host permissions, read-only limits, or user decisions)',
      seat.prompt.trim(),
    )
  }
  lines.push(
    '',
    '## Response requirements',
    '- State your conclusion and the reasoning that supports it.',
    '- Separate claims you verified from source evidence (paths, lines, commands) from assumptions.',
    '- For each key claim, give supporting or opposing evidence; mark anything you could not verify as unverified and explain the gap.',
    '- Do not fabricate citations or test results. If permission or access is missing, say so explicitly.',
    '- Do not claim consensus with other seats and do not speak for the council; return only your own analysis.',
    '- End with: conclusion, evidence, and open or unverified items.',
    '',
  )
  return lines.join('\n')
}

function buildSynthesisPrompt({ question, evidence, seats, synthesizer, validSeats, warnings }) {
  const lines = [
    `You are the independent Council synthesizer (role: \`${COUNCIL_ROLE}\`), with no tools.`,
    '',
    'Synthesize only from the question, caller evidence, and seat results below. You cannot inspect files or run commands; do not claim to have done so.',
    '',
    '## Question',
    question,
  ]
  if (evidence.trim().length > 0) {
    lines.push('', '## Evidence provided by the caller', evidence)
  }
  if (synthesizer.prompt.trim().length > 0) {
    lines.push(
      '',
      '## Synthesizer guidance (advisory; it cannot override the rules below or add tools)',
      synthesizer.prompt.trim(),
    )
  }
  lines.push('', '## Seat results')
  for (const seat of seats) {
    lines.push('', `### Seat ${seat.id} — ${seat.status}`)
    if (seat.status === 'completed' && typeof seat.text === 'string') {
      lines.push(seat.text.length > 0 ? seat.text : '(empty response)')
    } else {
      const detail = [
        seat.stopReason === undefined ? undefined : `stopReason=${seat.stopReason}`,
        seat.code === undefined ? undefined : `code=${seat.code}`,
        seat.message,
      ].filter(value => typeof value === 'string' && value.length > 0).join('; ')
      lines.push(detail.length > 0 ? `No verified analysis (${detail}).` : 'No verified analysis.')
    }
  }
  lines.push(
    '',
    '## Synthesis rules',
    '- List the points of consensus and disagreement. Agreement by multiple seats is not proof.',
    '- Weight evidence, not vote count: where seats disagree, prefer source-backed claims and discriminating evidence.',
    '- Mark claims that are unsupported, contradicted by other seats, or rely on unverifiable citations/tests as unverified; do not repeat them as facts.',
    '- Account for every seat status above, including failures; never invent a failed seat\'s view.',
    validSeats === 1
      ? '- Only one valid seat result is available: present it as a single opinion, not a council consensus.'
      : '- State explicitly how many valid seat results support each conclusion.',
    ...(warnings.length === 0 ? [] : warnings.map(warning => `- Warning: ${warning}`)),
    '- End with a concise synthesis, the evidence for each key claim, disagreements, and unverified items.',
    '',
  )
  return lines.join('\n')
}

function buildMainInstructions(seats, validSeats, warnings) {
  const lines = [
    'All selected council seats have actually started and reached a terminal state (completed or explicit failure). Synthesize this council yourself under your current permissions; no independent synthesizer was started for this council.',
    '',
    'Required handling:',
    '- List the points of consensus and disagreement across the seat results in `seats`; include every failed or aborted seat as a failure, never as a view.',
    '- Do not treat unanimous or majority agreement as proof. Verify each key claim that affects the conclusion individually, including unanimous claims, against source evidence, reproduction, or authorized discriminating tests.',
    '- Record for each verified claim whether it is supported, refuted, or unverified.',
    '- Check citations (paths, symbols) and claimed test results yourself. Fabricated references, or test claims without commands and output, must not be accepted; mark them unverified.',
    '- Where seats disagree, decide with evidence and discriminating tests, not vote count.',
    '- If you lack permission or cannot verify a claim, mark it 未验证 / 权限不足 explicitly; never fabricate a pass.',
    '- Do not skip seats, invent missing outputs, or claim a complete council when seats failed.',
  ]
  if (validSeats === 1) {
    lines.push('- Only one valid seat result is available: report it as a single opinion, not a council consensus.')
  }
  for (const warning of warnings) lines.push(`- ${warning}`)
  lines.push('', 'The original seat responses and failure states are in `seats`; each completed seat\'s `text` is its unmodified response.')
  return lines.join('\n')
}

function buildMainSynthesisTaskText(context, seats) {
  const lines = [
    'Synthesize the council results yourself as the main agent and produce the final answer.',
    '',
    '## Question',
    context.question,
  ]
  if (context.evidence.trim().length > 0) {
    lines.push('', '## Evidence provided by the caller', context.evidence)
  }
  lines.push('', '## Council seat results')
  for (const seat of seats) {
    if (seat.status === 'completed' && typeof seat.text === 'string') {
      lines.push(`### Seat ${seat.id} (${seat.selection?.provider ?? '?'}/${seat.selection?.model ?? '?'})`, seat.text)
    } else {
      const detail = [seat.code, seat.stopReason].filter(value => typeof value === 'string' && value.length > 0).join(', ')
      lines.push(`### Seat ${seat.id}`, `No verified analysis (${seat.status}${detail.length > 0 ? `: ${detail}` : ''}).`)
    }
  }
  lines.push('', 'Return a verified synthesis with consensus, disagreements, and unverified items; do not treat agreement as proof.')
  return lines.join('\n')
}

function councilWarnings(seats, validSeats) {
  const warnings = []
  const groups = new Map()
  for (const seat of seats) {
    if (seat.status !== 'completed' || !isPlainObject(seat.selection)) continue
    const key = `${seat.selection.provider}/${seat.selection.model}`
    const ids = groups.get(key) ?? []
    ids.push(seat.id)
    groups.set(key, ids)
  }
  for (const [key, ids] of groups) {
    if (ids.length > 1) {
      warnings.push(`same-model correlation: seats ${ids.join(', ')} were sampled from ${key}; agreement among runs of the same model is not independent confirmation`)
    }
  }
  if (validSeats === 1) {
    warnings.unshift('single opinion: only one valid seat result is available; it is not a council consensus')
  }
  return { warnings, sameModel: [...groups.values()].some(ids => ids.length > 1) }
}

/**
 * Create the explicit council dispatcher.
 *
 * @param {object} ctx - Cordis context exposing `on`, `subagents` (startActivation, capacityOf) and `llm`.
 * @param {{ effectiveConfig?: (sessionId: string) => object, current?: () => object }} store - config store; exactly one effective snapshot is read per execute.
 * @param {{ reserve: Function, claim: Function, forget: Function }} registry - task registry.
 * @param {{ onJudge?: Function, onRole?: Function }} [options] - attribution callbacks.
 * @returns {{ execute: (parent: object, args: object, signal?: AbortSignal) => Promise<object>, dispose: () => Promise<void> }}
 */
export function createCouncil(ctx, store, registry, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    throw new TypeError('createCouncil: ctx must be a Cordis context')
  }
  if (typeof ctx.on !== 'function') {
    throw new TypeError('createCouncil: ctx must expose on() to observe child lifecycle events')
  }
  if (store === null || typeof store !== 'object'
    || (typeof store.effectiveConfig !== 'function' && typeof store.current !== 'function')) {
    throw new TypeError('createCouncil: store must expose effectiveConfig(sessionId) or current()')
  }
  if (registry === null || typeof registry !== 'object'
    || typeof registry.reserve !== 'function' || typeof registry.claim !== 'function'
    || typeof registry.forget !== 'function') {
    throw new TypeError('createCouncil: registry must expose reserve(), claim() and forget()')
  }
  const onJudge = options?.onJudge
  const onRole = options?.onRole
  if (onJudge !== undefined && typeof onJudge !== 'function') {
    throw new TypeError('createCouncil: options.onJudge must be a function when supplied')
  }
  if (onRole !== undefined && typeof onRole !== 'function') {
    throw new TypeError('createCouncil: options.onRole must be a function when supplied')
  }

  let disposed = false
  let shutdown
  const active = new Set()
  const pendingEfforts = new Set()
  const activeTaskIds = new Set()

  function notifyRole(payload) {
    if (typeof onRole !== 'function') return
    try {
      const result = onRole(payload)
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.catch(() => {})
      }
    } catch {
      // Attribution must not change the council result.
    }
  }

  function forgetClaim(childId) {
    try {
      return registry.forget(childId)
    } catch {
      return false
    }
  }

  async function resolveSelectionForRole(context, roleConfig, taskText, taskId) {
    const route = routeFor(roleConfig, context.parentRoute)
    const resolved = await resolveEffort({
      llm: context.llm,
      route,
      parent: context.parent,
      signal: context.signal,
      task: taskText,
      config: context.snapshot,
      taskId,
      sessionId: context.parent.session.id,
      onJudge: context.judgeHook,
    })
    const selection = readSelection(resolved?.selection)
    if (selection === undefined) {
      throw dispatchError('INVALID_SELECTION', 'resolveEffort returned no usable selection')
    }
    return selection
  }

  async function runAttempt(context, input) {
    const { parent, parentId, cwd, signal } = context
    const { role, promptText, label, selection } = input

    let task
    try {
      task = registry.reserve({ parentId, role, prompt: promptText, scope: [], cwd })
    } catch (error) {
      return { kind: 'failed', started: false, code: errorCode(error) ?? 'REGISTRY_RESERVE_FAILED', message: errorMessage(error), retryable: false }
    }
    if (!isPlainObject(task) || !isNonEmptyString(task.id) || typeof task.finish !== 'function') {
      return { kind: 'failed', started: false, code: 'REGISTRY_INVALID', message: 'registry.reserve() must return { id, finish(status) }', retryable: false }
    }
    if (activeTaskIds.has(task.id)) {
      return { kind: 'failed', started: false, code: 'TASK_IN_PROGRESS', message: 'an identical council task is already active; this child was not started', retryable: false }
    }
    activeTaskIds.add(task.id)
    let taskOpen = true
    const closeTask = status => {
      if (!taskOpen) return
      taskOpen = false
      activeTaskIds.delete(task.id)
      try {
        const result = task.finish(status)
        if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
          void Promise.resolve(result).catch(() => {})
        }
      } catch {
        // Registry bookkeeping cannot change the observed child outcome.
      }
    }
    const releaseWithForget = childId => {
      if (forgetClaim(childId) === false) {
        closeTask('failed')
        return false
      }
      taskOpen = false
      activeTaskIds.delete(task.id)
      return true
    }

    try {
      const childId = randomUUID()
      try {
        registry.claim(childId, { parentId, role, selection, taskId: task.id })
      } catch (error) {
        const code = errorCode(error)
        if (code === 'TASK_ALREADY_CLAIMED' || code === 'TASK_NOT_ACTIVE' || code === 'TASK_MISMATCH') {
          // The reservation was not ours to finish (another active owner).
          taskOpen = false
          activeTaskIds.delete(task.id)
        } else {
          closeTask('failed')
        }
        return { kind: 'failed', started: false, code: 'REGISTRY_CLAIM_FAILED', message: errorMessage(error), retryable: false }
      }

      const observation = observeChild(ctx, childId)
      if (observation.error !== undefined) {
        releaseWithForget(childId)
        return { kind: 'failed', started: false, code: 'EVENT_OBSERVATION_UNAVAILABLE', message: errorMessage(observation.error), retryable: false }
      }
      try {
        if (signal.aborted) {
          releaseWithForget(childId)
          return { kind: 'aborted', started: false, code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED', message: 'council was cancelled before the child started', retryable: false }
        }

        let activation
        try {
          activation = await ctx.subagents.startActivation({
            childId,
            provider: SPAWN_PROVIDER,
            parent,
            prompt: [{ type: 'text', text: promptText }],
            label,
            agentOptions: selection,
            delivery: 'caller',
            maxDepth: 1,
            signal,
          })
        } catch (error) {
          releaseWithForget(childId)
          if (signal.aborted) {
            return { kind: 'aborted', started: false, code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED', message: 'council was cancelled while starting the child', retryable: false }
          }
          return { kind: 'failed', started: false, code: errorCode(error) ?? 'ACTIVATION_START_FAILED', message: errorMessage(error), retryable: true }
        }

        let actualChildId
        let valid = false
        try {
          actualChildId = activation?.childId
          valid = activation !== null && typeof activation === 'object'
            && typeof actualChildId === 'string'
            && typeof activation.dispose === 'function'
            && activation.result !== null && typeof activation.result === 'object'
            && typeof activation.result.then === 'function'
        } catch {
          valid = false
        }
        if (!valid) {
          if (activation !== null && typeof activation === 'object' && typeof activation.dispose === 'function') {
            await stopChild(activation)
          }
          closeTask('failed')
          return {
            kind: 'unverified',
            started: true,
            verifiedTerminal: false,
            code: 'INVALID_ACTIVATION',
            message: 'host startActivation returned an invalid activation handle; terminal state cannot be verified',
            retryable: false,
          }
        }
        if (actualChildId !== childId) {
          await stopChild(activation)
          releaseWithForget(childId)
          return {
            kind: 'unverified',
            started: true,
            verifiedTerminal: false,
            childId: actualChildId,
            code: 'CHILD_ID_MISMATCH',
            message: 'host established a child with an unexpected id; terminal state cannot be verified',
            retryable: false,
          }
        }

        // The child is real and tied to this reservation: announce the trusted role.
        notifyRole({ childId, role, parentId })

        const settled = await waitForActivation(activation, signal)

        // A returned activation must be cross-checked against the real
        // lifecycle pair AND its terminal result. Any gap is unverified:
        // dispose first, never retry, and never synthesize on this attempt.
        const result = settled.result
        const stopReason = isPlainObject(result) && isNonEmptyString(result.stopReason)
          ? result.stopReason
          : undefined
        if (settled.resultError !== undefined || stopReason === undefined) {
          await stopChild(activation)
          closeTask(settled.aborted ? 'aborted' : 'failed')
          return {
            kind: 'unverified',
            started: true,
            verifiedTerminal: false,
            childId,
            code: settled.resultError !== undefined ? 'ACTIVATION_RESULT_UNVERIFIED' : 'RESULT_UNVERIFIED',
            message: settled.resultError !== undefined
              ? `activation result rejected; terminal state could not be verified: ${errorMessage(settled.resultError)}`
              : 'activation result carried no usable stopReason; terminal state could not be verified',
            retryable: false,
          }
        }
        const evidence = verifyLifecycle(observation, parentId, stopReason)
        if (!evidence.ok) {
          await stopChild(activation)
          closeTask(settled.aborted ? 'aborted' : 'failed')
          return {
            kind: 'unverified',
            started: true,
            verifiedTerminal: false,
            childId,
            stopReason,
            code: settled.aborted ? 'ABORT_UNVERIFIED' : 'TERMINAL_UNVERIFIED',
            message: `real subagent/start+end evidence could not confirm the terminal state: ${evidence.reason}`,
            retryable: false,
          }
        }
        if (settled.aborted) {
          closeTask('aborted')
          return {
            kind: 'aborted',
            started: true,
            verifiedTerminal: true,
            childId,
            stopReason,
            code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED',
            message: 'council was cancelled',
            retryable: false,
          }
        }
        if (stopReason === 'completed') {
          const text = outputText(result.output)
          if (text.trim().length === 0) {
            closeTask('failed')
            return {
              kind: 'failed',
              started: true,
              verifiedTerminal: true,
              childId,
              stopReason: 'completed',
              code: 'EMPTY_COMPLETION',
              message: 'child completed with no usable text',
              retryable: true,
            }
          }
          closeTask('completed')
          return { kind: 'completed', started: true, verifiedTerminal: true, childId, text, stopReason: 'completed' }
        }
        if (stopReason === 'aborted') {
          closeTask('aborted')
          return { kind: 'aborted', started: true, verifiedTerminal: true, childId, stopReason: 'aborted', code: 'CHILD_ABORTED', message: 'child ended with stopReason aborted', retryable: false }
        }
        closeTask('failed')
        return {
          kind: 'failed',
          started: true,
          verifiedTerminal: true,
          childId,
          stopReason,
          code: stopReason === 'error' ? 'CHILD_ERROR' : 'CHILD_NOT_COMPLETED',
          message: `child ended with stopReason ${JSON.stringify(stopReason)}`,
          retryable: true,
        }
      } finally {
        observation.dispose()
        if (taskOpen) closeTask('failed')
      }
    } catch (error) {
      closeTask('failed')
      return { kind: 'failed', started: false, code: errorCode(error) ?? 'COUNCIL_CHILD_FAILED', message: errorMessage(error), retryable: false }
    }
  }

  async function runSeat(context, seatId, seatConfig) {
    const role = `${COUNCILLOR_PREFIX}${seatId}`
    const base = { id: seatId, role }
    const { signal } = context
    if (signal.aborted) {
      return { ...base, status: 'not_started', started: false, code: 'COUNCIL_ABORTED', message: 'council was cancelled before this seat started', attempts: 0 }
    }
    const promptText = buildSeatPrompt(seatId, seatConfig, context.question, context.evidence)
    const effortTaskId = randomUUID()
    let selection
    let startedOnce = false
    let terminalVerified = false
    let lastChildId
    let lastStopReason
    let lastOutcome
    let attempts = 0
    for (let attempt = 1; attempt <= MAX_SEAT_ATTEMPTS; attempt += 1) {
      if (signal.aborted) break
      attempts = attempt
      if (selection === undefined) {
        try {
          selection = await resolveSelectionForRole(context, seatConfig, promptText, effortTaskId)
        } catch (error) {
          if (signal.aborted) break
          lastOutcome = {
            kind: 'failed',
            started: false,
            verifiedTerminal: false,
            code: errorCode(error) ?? 'SEAT_PREFLIGHT_FAILED',
            message: `seat route or effort could not be resolved: ${errorMessage(error)}`,
            retryable: true,
          }
          continue
        }
      }
      const outcome = await runAttempt(context, {
        role,
        promptText,
        label: `council-${seatId}`,
        selection,
        signal,
      })
      lastOutcome = outcome
      if (outcome.started === true) {
        startedOnce = true
        if (outcome.childId !== undefined) lastChildId = outcome.childId
        if (outcome.stopReason !== undefined) lastStopReason = outcome.stopReason
      }
      if (outcome.kind === 'unverified') {
        return {
          ...base,
          status: 'unverified',
          started: startedOnce,
          verifiedTerminal: false,
          ...(lastChildId === undefined ? {} : { childId: lastChildId }),
          ...(lastStopReason === undefined ? {} : { stopReason: lastStopReason }),
          ...(selection === undefined ? {} : { selection }),
          code: outcome.code ?? 'TERMINAL_UNVERIFIED',
          message: outcome.message ?? 'child terminal state could not be verified',
          attempts,
        }
      }
      if (outcome.kind === 'completed') {
        return {
          ...base,
          status: 'completed',
          started: true,
          verifiedTerminal: outcome.verifiedTerminal === true,
          childId: outcome.childId,
          text: outcome.text,
          stopReason: 'completed',
          selection,
          attempts,
        }
      }
      if (outcome.kind === 'aborted') {
        return {
          ...base,
          status: startedOnce ? 'aborted' : 'not_started',
          started: startedOnce,
          verifiedTerminal: startedOnce ? outcome.verifiedTerminal === true : false,
          ...(lastChildId === undefined ? {} : { childId: lastChildId }),
          ...(lastStopReason === undefined ? {} : { stopReason: lastStopReason }),
          ...(selection === undefined ? {} : { selection }),
          code: errorCode(signal.reason) ?? outcome.code ?? 'COUNCIL_ABORTED',
          message: outcome.message ?? 'council was cancelled',
          attempts,
        }
      }
      if (outcome.started === true) terminalVerified = outcome.verifiedTerminal === true
      if (outcome.retryable !== true || attempt >= MAX_SEAT_ATTEMPTS || signal.aborted) break
    }

    if (signal.aborted) {
      return {
        ...base,
        status: startedOnce ? (terminalVerified ? 'aborted' : 'unverified') : 'not_started',
        started: startedOnce,
        verifiedTerminal: startedOnce ? terminalVerified : false,
        ...(lastChildId === undefined ? {} : { childId: lastChildId }),
        ...(lastStopReason === undefined ? {} : { stopReason: lastStopReason }),
        ...(selection === undefined ? {} : { selection }),
        code: errorCode(signal.reason) ?? lastOutcome?.code ?? 'COUNCIL_ABORTED',
        message: 'council was cancelled',
        attempts,
      }
    }
    return {
      ...base,
      status: 'failed',
      started: startedOnce,
      verifiedTerminal: startedOnce ? terminalVerified : false,
      ...(lastChildId === undefined ? {} : { childId: lastChildId }),
      ...(lastStopReason === undefined ? {} : { stopReason: lastStopReason }),
      ...(selection === undefined ? {} : { selection }),
      code: lastOutcome?.code ?? 'SEAT_FAILED',
      message: lastOutcome?.message ?? 'seat did not complete',
      attempts,
    }
  }

  function seatResultForCancelled(seatId) {
    return {
      id: seatId,
      role: `${COUNCILLOR_PREFIX}${seatId}`,
      status: 'not_started',
      started: false,
      code: 'COUNCIL_ABORTED',
      message: 'council was cancelled before this seat started',
      attempts: 0,
    }
  }

  function capacityAvailable(context) {
    try {
      const capacity = ctx.subagents.capacityOf(context.parent)
      if (!isObjectLike(capacity) || !Number.isFinite(capacity.running) || !Number.isFinite(capacity.limit)) {
        return { known: false, available: 0 }
      }
      return { known: true, available: Math.max(0, Math.floor(capacity.limit - capacity.running)) }
    } catch {
      return { known: false, available: 0 }
    }
  }

  async function scheduleSeats(context, selected, seatConfigs) {
    const results = new Array(selected.length)
    const pending = selected.map((seat, index) => ({ seat, index }))
    const running = new Set()
    const { signal } = context
    const launch = item => {
      const promise = Promise.resolve()
        .then(() => runSeat(context, item.seat, seatConfigs[item.seat]))
        .then(result => {
          results[item.index] = result
        }, () => {
          results[item.index] = {
            id: item.seat,
            role: `${COUNCILLOR_PREFIX}${item.seat}`,
            status: 'failed',
            started: false,
            code: 'COUNCIL_SEAT_WORKER_FAILED',
            message: 'seat worker failed unexpectedly',
            attempts: 0,
          }
        })
        .finally(() => {
          running.delete(promise)
        })
      running.add(promise)
    }

    while (pending.length > 0 || running.size > 0) {
      if (signal.aborted) {
        while (pending.length > 0) {
          const item = pending.shift()
          results[item.index] = seatResultForCancelled(item.seat)
        }
      } else {
        const capacity = capacityAvailable(context)
        let available = capacity.available
        while (available > 0 && pending.length > 0 && !signal.aborted) {
          launch(pending.shift())
          available -= 1
        }
        if (pending.length > 0 && running.size === 0 && !signal.aborted) {
          while (pending.length > 0) {
            const item = pending.shift()
            results[item.index] = {
              id: item.seat,
              role: `${COUNCILLOR_PREFIX}${item.seat}`,
              status: 'blocked',
              started: false,
              code: capacity.known ? 'NO_CAPACITY' : 'CAPACITY_UNAVAILABLE',
              message: capacity.known
                ? 'no council capacity was available for this seat'
                : 'subagent capacity could not be determined for this seat',
              attempts: 0,
            }
          }
          break
        }
      }
      if (running.size > 0) {
        await Promise.race([...running])
        continue
      }
      if (pending.length === 0) break
    }

    for (let index = 0; index < results.length; index += 1) {
      if (results[index] === undefined) {
        results[index] = { ...seatResultForCancelled(selected[index]), code: 'COUNCIL_NOT_STARTED', message: 'seat was not started' }
      }
    }
    return results
  }

  async function runSynthesizer(context, synthesizer, seats, validSeats, warnings, sameModel) {
    const base = { mode: 'independent', seats, validSeats, singleOpinion: validSeats === 1, sameModel, warnings }
    const { parent, signal } = context
    if (signal.aborted) return { status: 'aborted', ...base, ...councilAbortInfo(signal) }

    const capacity = capacityAvailable(context)
    if (capacity.known !== true || capacity.available <= 0) {
      return failedResult('COUNCIL_CAPACITY_BLOCKED', 'no capacity is available for the independent synthesizer; synthesis was not started', base)
    }

    const promptText = buildSynthesisPrompt({
      question: context.question,
      evidence: context.evidence,
      seats,
      synthesizer,
      validSeats,
      warnings,
    })
    let selection
    try {
      selection = await resolveSelectionForRole(context, synthesizer, promptText, randomUUID())
    } catch (error) {
      if (signal.aborted) return { status: 'aborted', ...base, ...councilAbortInfo(signal) }
      return failedResult('COUNCIL_SYNTHESIS_PREFLIGHT_FAILED', `synthesizer route or effort could not be resolved: ${errorMessage(error)}`, base)
    }
    if (signal.aborted) return { status: 'aborted', ...base, ...councilAbortInfo(signal) }

    const outcome = await runAttempt(context, {
      role: COUNCIL_ROLE,
      promptText,
      label: 'council-synthesis',
      selection,
      signal,
    })
    const synthesizerInfo = {
      ...(outcome.childId === undefined ? {} : { childId: outcome.childId }),
      role: COUNCIL_ROLE,
      status: outcome.kind === 'completed'
        ? 'completed'
        : outcome.kind === 'aborted'
          ? 'aborted'
          : outcome.kind === 'unverified' ? 'unverified' : 'failed',
      ...(outcome.verifiedTerminal === undefined ? {} : { verifiedTerminal: outcome.verifiedTerminal }),
      started: outcome.started === true,
      ...(outcome.stopReason === undefined ? {} : { stopReason: outcome.stopReason }),
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
      ...(outcome.message === undefined ? {} : { message: outcome.message }),
      selection,
      attempts: 1,
    }
    if (outcome.kind === 'aborted' || signal.aborted) {
      return { status: 'aborted', ...base, ...councilAbortInfo(signal), synthesizer: synthesizerInfo }
    }
    if (outcome.kind !== 'completed') {
      const code = outcome.code === 'EMPTY_COMPLETION'
        ? 'COUNCIL_SYNTHESIS_EMPTY'
        : outcome.kind === 'unverified'
          ? 'COUNCIL_SYNTHESIS_UNVERIFIED'
          : 'COUNCIL_SYNTHESIS_FAILED'
      return failedResult(
        code,
        code === 'COUNCIL_SYNTHESIS_EMPTY'
          ? 'the independent synthesizer returned no usable text; no council conclusion was formed'
          : `the independent synthesizer did not complete verifiably (${outcome.code ?? 'unknown'}: ${outcome.message ?? 'no detail'})`,
        { ...base, synthesizer: synthesizerInfo },
      )
    }
    if (outcome.text.trim().length === 0) {
      return failedResult('COUNCIL_SYNTHESIS_EMPTY', 'the independent synthesizer returned no usable text; no council conclusion was formed', {
        ...base,
        synthesizer: synthesizerInfo,
      })
    }
    return { status: 'completed', ...base, text: outcome.text, synthesizer: synthesizerInfo }
  }

  async function executeInner(parent, args, signal) {
    if (!isPlainObject(args)) return failedResult('COUNCIL_INVALID_ARGUMENT', 'args must be an object')
    if (typeof args.question !== 'string' || args.question.trim().length === 0) {
      return failedResult('COUNCIL_INVALID_ARGUMENT', 'question must be a non-empty string')
    }
    if (args.evidence !== undefined && typeof args.evidence !== 'string') {
      return failedResult('COUNCIL_INVALID_ARGUMENT', 'evidence must be a string when supplied')
    }
    if (args.seats !== undefined && !Array.isArray(args.seats)) {
      return failedResult('COUNCIL_INVALID_ARGUMENT', 'seats must be an array of alpha–epsilon seat ids')
    }
    if (parent === null || typeof parent !== 'object'
      || !isObjectLike(parent.session) || !isNonEmptyString(parent.session.id)
      || !isObjectLike(parent.model) || typeof parent.model.current !== 'function') {
      return failedResult('COUNCIL_INVALID_PARENT', 'council execute requires the live parent Agent with session.id and model.current()')
    }
    if (signal.aborted) return { status: 'aborted', ...councilAbortInfo(signal) }

    let snapshot
    try {
      if (typeof parent.session.id === 'string' && parent.session.id.length > 0
        && typeof store.effectiveConfig === 'function') {
        snapshot = store.effectiveConfig(parent.session.id)
      }
      if (snapshot === undefined || snapshot === null) snapshot = store.current()
    } catch (error) {
      return failedResult('COUNCIL_CONFIG_UNAVAILABLE', `configuration could not be read: ${errorMessage(error)}`)
    }
    let mode
    try {
      mode = snapshot?.council?.useMain === true ? 'main' : 'independent'
    } catch {
      mode = undefined
    }
    let prepared
    try {
      prepared = prepareCouncil(snapshot, args)
    } catch (error) {
      return failedResult(errorCode(error) ?? 'COUNCIL_CONFIG_INVALID', errorMessage(error), mode === undefined ? {} : { mode })
    }
    mode = prepared.mode

    let subagents
    let llm
    try {
      subagents = ctx.subagents
      llm = ctx.llm
    } catch (error) {
      return failedResult('COUNCIL_SERVICES_UNAVAILABLE', `host services could not be read: ${errorMessage(error)}`, { mode })
    }
    if (!isObjectLike(subagents) || typeof subagents.startActivation !== 'function' || typeof subagents.capacityOf !== 'function') {
      return failedResult('COUNCIL_SERVICES_UNAVAILABLE', 'ctx.subagents.startActivation() and capacityOf() are unavailable', { mode })
    }
    if (!isObjectLike(llm) || typeof llm.isModelInCatalog !== 'function' || typeof llm.resolveCallConfig !== 'function') {
      return failedResult('COUNCIL_SERVICES_UNAVAILABLE', 'ctx.llm model catalog services are unavailable', { mode })
    }

    // Fixed parent route snapshot for "inherit" model seats/synthesizer.
    let parentRoute
    try {
      const current = parent.model.current()
      if (isObjectLike(current) && isNonEmptyString(current.provider) && isNonEmptyString(current.model)) {
        parentRoute = { provider: current.provider, model: current.model }
      }
    } catch {
      parentRoute = undefined
    }

    const sessionId = parent.session.id
    const judgeHook = typeof onJudge === 'function'
      ? payload => {
          const merged = isObjectLike(payload) ? { ...payload, sessionId } : { sessionId }
          try {
            const result = onJudge(merged)
            if (result !== null && typeof result === 'object' && typeof result.then === 'function') result.catch(() => {})
          } catch {
            // Usage attribution must not change the effort decision.
          }
        }
      : undefined
    const context = {
      parent,
      parentId: sessionId,
      cwd: parent.session.header?.cwd ?? process.cwd(),
      snapshot,
      parentRoute,
      signal,
      llm,
      judgeHook,
      question: args.question,
      evidence: typeof args.evidence === 'string' ? args.evidence.trim() : '',
    }
    const synthesisBaseline = mode === 'main' && prepared.mainEffort !== 'inherit'
      ? captureMainSelectionBaseline(parent)
      : undefined

    const seats = await scheduleSeats(context, prepared.selected, prepared.seats)
    if (signal.aborted) {
      return { status: 'aborted', mode, ...councilAbortInfo(signal), seats }
    }

    const valid = seats.filter(seat =>
      seat.status === 'completed'
      && seat.started === true
      && seat.verifiedTerminal === true
      && typeof seat.text === 'string'
      && seat.text.trim().length > 0)
    const warningInfo = councilWarnings(seats, valid.length)

    // Any returned activation whose terminal state was not cross-checked with
    // the real lifecycle pair and result fails the whole council closed.
    const unverified = seats.filter(seat =>
      seat.status === 'unverified' || (seat.started === true && seat.verifiedTerminal !== true))
    if (unverified.length > 0) {
      return failedResult(
        'COUNCIL_SEAT_UNVERIFIED',
        `terminal state could not be verified for seat(s) ${unverified.map(seat => seat.id).join(', ')}; synthesis and ready_for_main are refused`,
        {
          mode,
          seats,
          validSeats: valid.length,
          warnings: warningInfo.warnings,
          singleOpinion: valid.length === 1,
          sameModel: warningInfo.sameModel,
        },
      )
    }

    const allVerifiedTerminal = seats.every(seat =>
      seat.started === true
      && seat.verifiedTerminal === true
      && (seat.status === 'completed' || seat.status === 'failed' || seat.status === 'aborted'))
    if (!allVerifiedTerminal) {
      const capacityBlocked = seats.some(seat => seat.status === 'blocked' && (seat.code === 'NO_CAPACITY' || seat.code === 'CAPACITY_UNAVAILABLE'))
      return failedResult(
        capacityBlocked ? 'COUNCIL_CAPACITY_BLOCKED' : 'COUNCIL_SEATS_NOT_STARTED',
        capacityBlocked
          ? 'not all selected seats could be started because council capacity was unavailable; no synthesis was attempted'
          : 'not all selected seats were actually started with a verified terminal state; no synthesis or ready_for_main is allowed',
        {
          mode,
          seats,
          validSeats: valid.length,
          warnings: warningInfo.warnings,
          singleOpinion: valid.length === 1,
          sameModel: warningInfo.sameModel,
        },
      )
    }
    if (valid.length === 0) {
      return failedResult('COUNCIL_NO_VALID_OPINIONS', 'no seat produced a verified valid result; no council conclusion was formed', {
        mode,
        seats,
        validSeats: 0,
        warnings: warningInfo.warnings,
        singleOpinion: false,
        sameModel: warningInfo.sameModel,
      })
    }

    const base = {
      mode,
      seats,
      validSeats: valid.length,
      singleOpinion: valid.length === 1,
      sameModel: warningInfo.sameModel,
      warnings: warningInfo.warnings,
    }
    if (mode === 'main') {
      let effortFinished = false
      const effortHandle = { restore: undefined }
      const effort = await applyMainSynthesisEffort({
        ctx,
        parent,
        signal,
        snapshot,
        llm,
        mainEffort: prepared.mainEffort,
        baseline: synthesisBaseline,
        onJudge: judgeHook,
        taskText: buildMainSynthesisTaskText(context, seats),
        onFinished: () => {
          effortFinished = true
          pendingEfforts.delete(effortHandle)
        },
      })
      if (effort.aborted === true || signal.aborted) {
        return { status: 'aborted', mode, ...councilAbortInfo(signal), seats }
      }
      if (effort.applied === true && typeof effort.restore === 'function' && !effortFinished) {
        effortHandle.restore = effort.restore
        pendingEfforts.add(effortHandle)
      }
      const warnings = effort.warnings.length === 0
        ? warningInfo.warnings
        : [...warningInfo.warnings, ...effort.warnings]
      return {
        status: 'ready_for_main',
        mode,
        seats,
        validSeats: valid.length,
        singleOpinion: valid.length === 1,
        sameModel: warningInfo.sameModel,
        warnings,
        ...(effort.info !== undefined && effort.info.status !== 'inherited' ? { synthesisEffort: effort.info } : {}),
        instructions: buildMainInstructions(seats, valid.length, warnings),
      }
    }
    return runSynthesizer(context, prepared.synthesizer, seats, valid.length, warningInfo.warnings, warningInfo.sameModel)
  }

  function execute(parent, args, signal) {
    if (disposed) {
      return Promise.resolve(failedResult('COUNCIL_DISPOSED', 'council dispatcher has been disposed'))
    }
    let linked
    try {
      linked = linkSignal(signal)
    } catch (error) {
      return Promise.resolve(failedResult('COUNCIL_INVALID_ARGUMENT', errorMessage(error)))
    }
    const entry = { controller: linked.controller, done: undefined }
    const done = (async () => {
      try {
        return await executeInner(parent, args, linked.controller.signal)
      } catch (error) {
        return failedResult(errorCode(error) ?? 'COUNCIL_FAILED', errorMessage(error))
      } finally {
        try {
          linked.detach()
        } catch {
          // Detach failures never belong to the council result.
        }
      }
    })()
    entry.done = done
    active.add(entry)
    void done.then(() => {
      active.delete(entry)
    })
    return done
  }

  function dispose() {
    if (shutdown !== undefined) return shutdown
    disposed = true
    const pending = [...active]
    for (const entry of pending) {
      try {
        entry.controller.abort(dispatchError('COUNCIL_DISPOSED', 'council dispatcher was disposed'))
      } catch {
        // Aborting cannot reject this loop.
      }
    }
    for (const effort of [...pendingEfforts]) {
      try {
        effort.restore?.()
      } catch {
        // Restoration failures must not keep dispose from settling.
      }
    }
    pendingEfforts.clear()
    shutdown = Promise.allSettled(pending.map(entry => entry.done)).then(() => undefined)
    return shutdown
  }

  return { execute, dispose }
}
