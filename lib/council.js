/**
 * Explicit council orchestration for dsh-auto-slim (`slim_council` tool).
 *
 * `execute(parent, args, signal, { callId?, rootCallId?, toolStep? })` takes
 * `{ question, evidence?, seats? }`, reads one fixed
 * `store.effectiveConfig(sessionId)` snapshot (falling back to `current()`),
 * pins that snapshot's revision and one `councilRunId`, dispatches the
 * selected 2–5 seats (alpha–epsilon) as read-only `councillor-<seat>`
 * children, waits for their real terminal results, and only then either:
 *   - main mode: returns `ready_for_main` with every seat's original text,
 *     failure state, and verification instructions for the main Agent, or
 *   - independent mode: starts the dedicated `council` synthesizer, whose
 *     only tools are the host `read`, `grep`, and `glob` tools for locating
 *     and checking cited source, and returns its verified text.
 *
 * Seats are claimed in the task registry before spawning so the existing
 * `agent/created` role policy (councillor-* read-only; council host
 * read/grep/glob only) applies. Capacity is read from
 * `ctx.subagents.capacityOf(parent)`; pending seats wait up to the frozen
 * snapshot's `council.admissionWaitMs` on a monotonic deadline, wake on real
 * `subagent/end` events (never busy polling)
 * and are admitted in canonical seat order. A seat not admitted before the
 * deadline is an explicit start failure ("启动失败：容量等待超时") that keeps
 * its execution retry budget and blocks synthesis. Running seats are never
 * interrupted by that deadline. Each seat owns one logical `taskId` for all
 * of its attempts; attempts share it and carry increasing `attemptId`s.
 * Every attempt's raw output and failure state is retained in the returned
 * seat's `attemptHistory` and in synthesizer input; raw output is never put
 * into diagnostic events. A seat gets at most one retry (two child attempts).
 * Every completed child is cross-checked against its real
 * `subagent/start`/`subagent/end` pair observed through temporary listeners
 * installed before `startActivation()` and removed afterwards. Cancellation
 * disposes active children and confirms their terminal state without retrying
 * or resurrecting a result.
 *
 * An optional `options.ledger` (lib/task-ledger.js) owns persistent attempt
 * state: every seat attempt and the independent synthesizer call
 * `beginAttempt()` / `observe()` and stop conservatively when either refuses.
 * `options.recordEvent` receives sanitized diagnostics (`council.snapshot.pinned`
 * and `dispatch.requested`; without a ledger also `child.started` /
 * `attempt.terminal`). `options.mainTasks` is the shared parent→main-task map
 * forwarded to main synthesis so it reuses the main task's judge budget.
 * Optional `options.onProgress(event)` receives only supplementary progress
 * the durable ledger cannot know: `waiting` when a seat actually queues for
 * capacity, `starting` when that wait is granted (never a running claim), and
 * `failed`/`cancelled` when a seat or the independent synthesizer stops before
 * a ledger attempt is created, or after an earlier attempt without opening the
 * next one. Events use real parent/task/role identities (`councillor-*` or
 * `council`), fixed short codes, and a 1-based `attempt` when the round has a
 * waiting or prior attempt. Pre-opened first-seat attempts and every
 * ledger-observed lifecycle state stay ledger-owned; callback exceptions and
 * async rejections are isolated from results and public diagnostics.
 *
 * The module never inspects the parent's conversation and never copies history
 * into a child; seat prompts contain only the question, caller-provided
 * evidence, and each role's configured guidance.
 */
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { resolveEffort } from './effort.js'
import { DEFAULT_ADMISSION_WAIT_MS, DEFAULT_COUNCIL_WAIT_MINUTES, MAX_ADMISSION_WAIT_MS } from './normalize-config.js'
import { applyMainSynthesisEffort, captureMainSelectionBaseline } from './synthesis-effort.js'
import {
  abortInfo,
  codedError as dispatchError,
  errorCode,
  errorMessage,
  failedResult,
  isNonArrayObject as isPlainObject,
  isNonEmptyString,
  isObjectLike,
  linkSignal,
  RUNTIME_REASONS,
  shortReason,
  temperatureOf,
} from './runtime-contract.js'
import { serviceOf } from './ptc-surface.js'
import { stableTaskId } from './task-ledger.js'
import {
  awaitActivation,
  confirmedNotStartedCode,
  discardActivation,
  holdUnconfirmedChild,
  inspectActivationHandle,
  isTerminalStopReason,
  observeChildLifecycle,
  observedChildStart,
  stopActivation,
  verifyChildTerminalEvidence,
} from './child-lifecycle.js'

export { isInternalSelection } from './synthesis-effort.js'

const SEAT_IDS = Object.freeze(['alpha', 'beta', 'gamma', 'delta', 'epsilon'])
const COUNCILLOR_PREFIX = 'councillor-'
const COUNCIL_ROLE = 'council'
const SPAWN_PROVIDER = 'spawn'
const MAX_SEAT_ATTEMPTS = 2
const ADMISSION_TIMEOUT_MESSAGE = 'launch failed: capacity admission wait timed out (启动失败：容量等待超时)'
const CAPACITY_UNAVAILABLE_MESSAGE = 'subagent capacity could not be determined; this seat was not started'
const DURABLE_ID = /^[\x21-\x7E]{1,512}$/
const REPLAY_LEDGER_REASONS = new Set([
  'duplicate',
  'attempt-active',
  'unreconciled',
  'retry-denied',
  'continuation-denied',
])
const FIRST_SEAT_SLOT = 'council-first-seat-slot'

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

/** Monotonic milliseconds; admission waits must not follow wall-clock jumps. */
function monotonicNow() {
  return performance.now()
}

/** Copy only whitelisted diagnostics fields; `at` is always an ISO string. */
function diagnosticEvent(type, fields = {}) {
  const event = { type }
  if (fields.revision !== undefined) event.revision = fields.revision
  for (const field of ['taskId', 'attemptId', 'childId', 'councilRunId', 'state', 'stage']) {
    if (fields[field] !== undefined) event[field] = fields[field]
  }
  if (fields.reason !== undefined) event.reason = shortReason(fields.reason)
  event.at = new Date().toISOString()
  return event
}

/**
 * Publish one sanitized diagnostic synchronously. A throwing or rejecting
 * listener never changes a council result. Raw seat output, prompts and
 * exception text are never part of an event.
 */
function emitDiagnostic(recordEvent, event) {
  if (typeof recordEvent !== 'function') return
  try {
    const result = recordEvent(event)
    if (result !== null && (typeof result === 'object' || typeof result === 'function')
      && typeof result.then === 'function') {
      result.catch(() => {})
    }
  } catch {
    // Diagnostics must not change a council outcome.
  }
}

/**
 * Revision of the exact snapshot the council pinned. The store's revision
 * counter is authoritative when present; a store may also embed the revision
 * in the snapshot itself.
 */
function snapshotRevision(store, snapshot) {
  try {
    if (typeof store?.revision === 'function') {
      const value = store.revision()
      if (Number.isInteger(value) && value >= 0) return value
    }
  } catch {
    // Fall through to the snapshot's own metadata.
  }
  if (isPlainObject(snapshot) && Number.isInteger(snapshot.revision) && snapshot.revision >= 0) {
    return snapshot.revision
  }
  return undefined
}

/** A usable ledger/request identifier, or undefined. */
function requestIdentifier(execInfo, field) {
  if (!isPlainObject(execInfo)) return undefined
  const value = execInfo[field]
  return typeof value === 'string' && DURABLE_ID.test(value) ? value : undefined
}

/** Host-synthetic per-step fallback ids (outer "call-N" and "<outer>:ptc:<n>" inner forms). */
const SYNTHETIC_HOST_CALL_ID = /^call-\d+(?::ptc:\d+)*$/

/** True only when callId or rootCallId uses the host's repeatable synthetic fallback shape. */
function isSyntheticHostFallbackCall(callId, rootCallId) {
  return (isNonEmptyString(callId) && SYNTHETIC_HOST_CALL_ID.test(callId))
    || (isNonEmptyString(rootCallId) && SYNTHETIC_HOST_CALL_ID.test(rootCallId))
}

/** A real host ToolStep object/function supplied through trusted exec info, or undefined. */
function hostToolStepOf(execInfo) {
  if (!isPlainObject(execInfo)) return undefined
  try {
    const value = execInfo.toolStep
    return isObjectLike(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Conservative token estimate for a preflight input-capacity guard when no
 * host tokenizer is exposed: about two UTF-8 bytes per token. The host
 * remains authoritative; this only refuses inputs that clearly cannot fit and
 * never truncates seat output.
 */
function estimateInputTokens(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 2)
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

function normalizeRoleConfig(value, label, code) {
  if (!isPlainObject(value)) throw dispatchError(code, `${label} must be an object`)
  let model
  if (value.model === 'inherit') model = 'inherit'
  else if (isPlainObject(value.model) && isNonEmptyString(value.model.provider) && isNonEmptyString(value.model.model)) {
    model = { provider: value.model.provider, model: value.model.model, temperature: temperatureOf(value.model.temperature) }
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

function admissionWaitMsOf(council) {
  const value = council.admissionWaitMs
  if (value === undefined) return DEFAULT_ADMISSION_WAIT_MS
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ADMISSION_WAIT_MS) {
    throw dispatchError(
      'COUNCIL_CONFIG_INVALID',
      `council.admissionWaitMs must be a positive safe integer no greater than ${MAX_ADMISSION_WAIT_MS}`,
    )
  }
  return value
}

function prepareCouncil(snapshot, args) {
  const council = snapshot?.council
  if (!isPlainObject(council)) throw dispatchError('COUNCIL_CONFIG_INVALID', 'configuration has no council section')
  if (council.enabled === false) throw dispatchError('COUNCIL_DISABLED', 'council is disabled in configuration')
  if (!isPlainObject(council.seats)) throw dispatchError('COUNCIL_CONFIG_INVALID', 'council.seats must be an object')
  const mode = council.useMain === true ? 'main' : 'independent'
  const admissionWaitMs = admissionWaitMsOf(council)
  const maxWaitMinutes = council.maxWaitMinutes === undefined ? DEFAULT_COUNCIL_WAIT_MINUTES : council.maxWaitMinutes
  if (!Number.isSafeInteger(maxWaitMinutes) || maxWaitMinutes < 1 || maxWaitMinutes > DEFAULT_COUNCIL_WAIT_MINUTES) {
    throw dispatchError('COUNCIL_CONFIG_INVALID', `council.maxWaitMinutes must be an integer from 1 to ${DEFAULT_COUNCIL_WAIT_MINUTES}`)
  }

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
  return { mode, selected, seats, synthesizer, admissionWaitMs, maxWaitMinutes, ...(mode === 'main' ? { mainEffort } : {}) }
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

function attemptDetail(attempt) {
  const parts = []
  if (attempt.stopReason !== undefined) parts.push(`stopReason=${attempt.stopReason}`)
  if (attempt.code !== undefined) parts.push(`code=${attempt.code}`)
  if (typeof attempt.message === 'string' && attempt.message.length > 0) parts.push(attempt.message)
  return parts.join('; ')
}

/**
 * Render every recorded attempt of one seat: raw output is preserved exactly
 * (including output from failed or unverified attempts) and always paired
 * with its failure state. Nothing is truncated or dropped here; the caller's
 * preflight capacity guard refuses an over-limit synthesis instead.
 */
function appendSeatAttempts(lines, seat) {
  const history = Array.isArray(seat.attemptHistory) ? seat.attemptHistory : []
  if (history.length === 0) {
    if (seat.status === 'completed' && typeof seat.text === 'string') {
      lines.push(seat.text.length > 0 ? seat.text : '(empty response)')
      return
    }
    const detail = [
      seat.stopReason === undefined ? undefined : `stopReason=${seat.stopReason}`,
      seat.code === undefined ? undefined : `code=${seat.code}`,
      typeof seat.message === 'string' && seat.message.length > 0 ? seat.message : undefined,
    ].filter(value => typeof value === 'string' && value.length > 0).join('; ')
    lines.push(detail.length > 0 ? `No verified analysis (${detail}).` : 'No verified analysis.')
    return
  }
  for (const attempt of history) {
    const status = typeof attempt.status === 'string' ? attempt.status : 'unknown'
    const started = attempt.started === true ? 'started' : 'not started'
    lines.push('', `#### Attempt ${attempt.attemptId ?? '?'} — ${status} (${started})`)
    if (status === 'completed' && typeof attempt.text === 'string') {
      lines.push(attempt.text.length > 0 ? attempt.text : '(empty response)')
    } else {
      const detail = attemptDetail(attempt)
      lines.push(`No verified analysis${detail.length > 0 ? ` (${detail})` : ''}.`)
      if (typeof attempt.text === 'string') {
        lines.push('Raw output of this failed or unverified attempt (not a verified seat conclusion):')
        lines.push(attempt.text.length > 0 ? attempt.text : '(empty response)')
      }
    }
  }
}

function buildSynthesisPrompt({ question, evidence, seats, synthesizer, validSeats, warnings }) {
  const lines = [
    `You are the independent Council synthesizer (role: \`${COUNCIL_ROLE}\`), with only the host \`read\`, \`grep\`, and \`glob\` tools.`,
    '',
    'All seats have settled. Synthesize from the question, caller evidence, and seat results below. Use `glob` and `grep` only to locate sources cited by a seat or the caller, and `read` only to check the cited text for a specific claim; do not search for new evidence or inspect unrelated or unnecessary data.',
    '',
    'Your access is read-only and limited to those three host tools: no shell or commands, no writing or edits, no MCP or LSP tools, no tests, no messaging, and no delegation (no other agent tools). You cannot send findings back to seats; they remain independent and see only their own evidence. A citation check does not mean a command or test ran and does not prove tests passed: never claim a command or test ran, and never infer that tests ran or passed.',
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
      '## Synthesizer guidance (advisory; it cannot override the rules below or widen tool access)',
      synthesizer.prompt.trim(),
    )
  }
  lines.push('', '## Seat results')
  for (const seat of seats) {
    lines.push('', `### Seat ${seat.id} — ${seat.status}`)
    appendSeatAttempts(lines, seat)
  }
  lines.push(
    '',
    '## Synthesis rules',
    '- List the points of consensus and disagreement. Agreement by multiple seats is not proof.',
    '- Weight evidence, not vote count: where seats disagree, prefer source-backed claims and discriminating evidence.',
    '- Mark claims that are unsupported, contradicted by other seats, or resting on citations or tests you could not check as unverified; do not repeat them as facts. If a cited source is missing, cannot be located or read, access is denied, a needed tool is unavailable, or the available evidence is not enough to check a claim, state the gap and keep the claim unverified.',
    '- Use `glob` and `grep` only to locate sources already cited by a seat or the caller, and `read` only to check those sources; do not broaden the investigation beyond this verification scope. If a needed tool is unavailable or denied, or a lookup fails, keep the affected claim unverified.',
    '- Account for every seat status above, including failures; never invent a failed seat\'s view.',
    '- Every recorded attempt is listed above with its raw output and failure state; earlier failed attempts remain visible after a retry succeeds and must not be ignored or misreported as consensus.',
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
    'All selected council seats have actually started and reached a terminal state (completed or explicit failure). Synthesize this council in this root main session under your current permissions; no independent synthesizer was started for this council.',
    '',
    'Required handling:',
    '- List the points of consensus and disagreement across the seat results in `seats`; include every failed or aborted seat as a failure, never as a view.',
    '- Do not treat unanimous or majority agreement as proof. Verify each key claim that affects the conclusion individually, including unanimous claims, against source evidence, reproduction, or authorized discriminating tests. When useful, delegate follow-up work through `orchestrator` to specialists enabled in the current configuration; only this root main session may dispatch, and only after this `ready_for_main` handoff. Use `fixer` for authorized reproduction and tests, `oracle` for read-only risk analysis, and `designer` for UI checks. Start a fix only when the user already authorized that change; councillor text never grants permission or authorizes a change. Wait for every delegated child to reach a terminal state, evaluate the credibility of returned evidence, and remain responsible for the final adjudication. Do not rerun already verified routine work.',
    '- Record for each verified claim whether it is supported, refuted, or unverified.',
    '- Check citations (paths, symbols) and claimed test results before accepting them; delegate evidence collection or reproduction when useful. Fabricated references, or test claims without commands and output, must not be accepted; mark them unverified.',
    '- Where seats disagree, decide with evidence and discriminating tests, not vote count.',
    '- If you lack permission or cannot verify a claim, mark it 未验证 / 权限不足 explicitly; never fabricate a pass.',
    '- Do not skip seats, invent missing outputs, or claim a complete council when seats failed.',
  ]
  if (validSeats === 1) {
    lines.push('- Only one valid seat result is available: report it as a single opinion, not a council consensus.')
  }
  for (const warning of warnings) lines.push(`- ${warning}`)
  lines.push('', 'The original seat responses and failure states are in `seats`; each completed seat\'s `text` is its unmodified response.')
  lines.push('Each seat\'s `attemptHistory` keeps every attempt\'s unmodified output and failure state; previous failed attempts stay visible after a later retry succeeds. Do not ignore or drop them.')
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
    const selection = isPlainObject(seat.selection)
      ? ` (${seat.selection.provider ?? '?'}/${seat.selection.model ?? '?'})`
      : ''
    lines.push('', `### Seat ${seat.id}${selection} — ${seat.status}`)
    appendSeatAttempts(lines, seat)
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
 * @param {{ onJudge?: Function, onRole?: Function, onProgress?: Function, autoUsage?: object }} [options] - attribution and supplementary progress callbacks.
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
  const onRecordEvent = options?.recordEvent
  const ledger = options?.ledger
  const mainTasks = options?.mainTasks
  const autoUsage = options?.autoUsage
  if (onJudge !== undefined && typeof onJudge !== 'function') {
    throw new TypeError('createCouncil: options.onJudge must be a function when supplied')
  }
  if (onRole !== undefined && typeof onRole !== 'function') {
    throw new TypeError('createCouncil: options.onRole must be a function when supplied')
  }
  if (onRecordEvent !== undefined && typeof onRecordEvent !== 'function') {
    throw new TypeError('createCouncil: options.recordEvent must be a function when supplied')
  }
  if (ledger !== undefined && (ledger === null || typeof ledger !== 'object'
    || typeof ledger.beginAttempt !== 'function' || typeof ledger.observe !== 'function')) {
    throw new TypeError('createCouncil: options.ledger must expose beginAttempt() and observe()')
  }
  if (mainTasks !== undefined && (mainTasks === null || typeof mainTasks !== 'object'
    || typeof mainTasks.get !== 'function')) {
    throw new TypeError('createCouncil: options.mainTasks must be a WeakMap-like object when supplied')
  }
  const onProgress = options?.onProgress
  if (onProgress !== undefined && typeof onProgress !== 'function') {
    throw new TypeError('createCouncil: options.onProgress must be a function when supplied')
  }
  const cancelGraceMs = options?.cancelGraceMs ?? options?.cancellationGraceMs
    ?? options?.activationGraceMs ?? options?.disposeGraceMs ?? options?.graceMs
  if (cancelGraceMs !== undefined
    && (typeof cancelGraceMs !== 'number' || !Number.isFinite(cancelGraceMs) || cancelGraceMs < 0)) {
    throw new TypeError('createCouncil: options.cancelGraceMs must be a non-negative finite number when supplied')
  }
  const activationWaitOptions = cancelGraceMs === undefined ? undefined : { graceMs: cancelGraceMs }

  let disposed = false
  let disposeComplete = false
  let shutdown
  const active = new Set()
  const pendingEfforts = new Set()
  const activeTaskIds = new Set()
  /**
   * Retained execution locks for children that emitted a real subagent/start
   * but whose terminal state is still unconfirmed. Each entry owns its
   * watcher and releases the lock on matching end or council dispose.
   */
  const pendingRetentions = new Set()

  // Actual host ToolStep object -> stable step identity. A committed open
  // ("start") model step boundary seq is preferred; otherwise one opaque
  // local token per actual step object keeps distinct steps apart. Only
  // consulted for host-synthetic fallback call ids, which may repeat.
  const councilStepAnchors = new WeakMap()
  let councilStepSequence = 0

  function councilStepIdentityOf(parent, toolStep) {
    if (toolStep === null || (typeof toolStep !== 'object' && typeof toolStep !== 'function')) return undefined
    const anchored = councilStepAnchors.get(toolStep)
    if (anchored !== undefined) return anchored
    let identity
    try {
      const agents = serviceOf(parent?.ctx, 'agents')
      if (agents !== null && agents !== undefined && typeof agents.turnBoundaryOf === 'function') {
        const projection = agents.turnBoundaryOf(parent.session)
        const boundary = projection?.lastStepBoundary
        if (boundary !== null && typeof boundary === 'object' && boundary.kind === 'start'
          && Number.isSafeInteger(boundary.seq) && boundary.seq >= 0) {
          identity = `seq:${boundary.seq}`
        }
      }
    } catch {
      identity = undefined
    }
    if (identity === undefined) identity = `local:${++councilStepSequence}`
    councilStepAnchors.set(toolStep, identity)
    return identity
  }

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

  /**
   * Supplementary progress for states the durable ledger cannot know (real
   * capacity waits and failures before any ledger attempt exists). Only fixed
   * short codes and real seat/synthesizer identities are exposed; callback
   * exceptions and async rejections never change a council result.
   */
  function notifyProgress(context, taskId, role, stage, reasonCode, attempt) {
    if (typeof onProgress !== 'function') return
    if (!isNonEmptyString(context.parentId) || !isNonEmptyString(taskId)) return
    const event = { parentId: context.parentId, taskId, role, stage }
    if (reasonCode !== undefined) event.reasonCode = reasonCode
    if (attempt !== undefined) {
      if (!Number.isSafeInteger(attempt) || attempt < 1) return
      event.attempt = attempt
    }
    try {
      const result = onProgress(event)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {})
      }
    } catch {
      // Progress must never change a council result or its diagnostics.
    }
  }

  function forgetClaim(childId) {
    try {
      return registry.forget(childId)
    } catch {
      return false
    }
  }

  /** Send one council diagnostic through the optional recordEvent seam. */
  function eventOf(context, type, fields = {}) {
    emitDiagnostic(onRecordEvent, diagnosticEvent(type, {
      ...(context.revision === undefined ? {} : { revision: context.revision }),
      ...(context.councilRunId === undefined ? {} : { councilRunId: context.councilRunId }),
      ...fields,
    }))
  }

  /**
   * Create the ledger attempt for one logical seat/synthesis attempt. Without
   * a ledger the attempt id is a local monotonically increasing `a<n>`.
   */
  async function beginLedgerAttempt(context, { taskId, attemptNumber, role, stage, retry }) {
    if (ledger === undefined) return { ok: true, attemptId: `a${attemptNumber}` }
    const input = {
      taskId,
      parentId: context.parentId,
      role,
      scopeKeys: [],
      councilRunId: context.councilRunId,
      stage,
      retry: retry === true,
    }
    if (context.requestId !== undefined) input.requestId = context.requestId
    if (context.revision !== undefined) input.revision = context.revision
    try {
      const result = await ledger.beginAttempt(input)
      if (isPlainObject(result) && result.ok === true && isNonEmptyString(result.attemptId)) {
        return { ok: true, attemptId: result.attemptId }
      }
      const reason = isPlainObject(result) && isNonEmptyString(result.reason)
        ? shortReason(result.reason, 'redacted')
        : 'refused'
      return { ok: false, reason }
    } catch {
      return { ok: false, reason: 'ledger-error' }
    }
  }

  /**
   * Record one attempt state in the ledger. A missing ledger succeeds
   * vacuously; a refusing, throwing or malformed ledger returns false so the
   * caller can conservatively block synthesis.
   */
  async function observeLedger(context, ref, state, extra = {}) {
    if (ledger === undefined) return true
    const input = { taskId: ref.taskId, attemptId: ref.attemptId, state }
    if (extra.childId !== undefined) input.childId = extra.childId
    if (extra.reason !== undefined) input.reason = shortReason(extra.reason, 'redacted')
    if (context.revision !== undefined) input.revision = context.revision
    if (context.councilRunId !== undefined) input.councilRunId = context.councilRunId
    try {
      return (await ledger.observe(input)) === true
    } catch {
      return false
    }
  }

  /** Observe one attempt's terminal state, matching the ledger's one-way states. */
  async function observeTerminal(context, ref, outcome) {
    if (ledger === undefined) return true
    const base = outcome.childId === undefined ? {} : { childId: outcome.childId }
    if (outcome.kind === 'completed') {
      return observeLedger(context, ref, 'succeeded', base)
    }
    if (outcome.kind === 'aborted') {
      return observeLedger(context, ref, 'cancelled', {
        ...base,
        reason: outcome.code ?? 'COUNCIL_ABORTED',
      })
    }
    if (outcome.kind === 'unverified') {
      return observeLedger(context, ref, 'unreconciled', {
        ...base,
        reason: outcome.code ?? 'TERMINAL_UNVERIFIED',
      })
    }
    return observeLedger(context, ref, 'failed', {
      ...base,
      reason: outcome.code ?? 'SEAT_FAILED',
    })
  }

  /** Raw capacity snapshot plus the locally derived free-slot count. */
  function readCapacity(context) {
    try {
      const capacity = ctx.subagents.capacityOf(context.parent)
      if (!isObjectLike(capacity) || !Number.isFinite(capacity.running) || !Number.isFinite(capacity.limit)) {
        return { known: false, running: 0, limit: 0, available: 0 }
      }
      const running = Math.max(0, capacity.running)
      const limit = Math.max(0, capacity.limit)
      return { known: true, running, limit, available: Math.max(0, limit - running) }
    } catch {
      return { known: false, running: 0, limit: 0, available: 0 }
    }
  }

  async function resolveSelectionForRole(context, roleConfig, taskText, taskId) {
    const route = routeFor(roleConfig, context.parentRoute)
    const autoTask = route.effort === 'dynamic' && autoUsage !== undefined
      ? { sessionId: context.parentId, taskId, scope: 'council' } : undefined
    if (autoTask !== undefined) {
      try { autoUsage.trigger(autoTask) } catch { /* Advisory. */ }
    }
    let resolved
    try {
      resolved = await resolveEffort({
        llm: context.llm,
        route,
        parent: context.parent,
        signal: context.signal,
        task: taskText,
        config: context.snapshot,
        taskId,
        sessionId: context.parent.session.id,
        onJudge: context.judgeHook,
        ...(autoTask === undefined ? {} : { includeDecisionCode: true }),
        ...(ledger === undefined ? {} : { ledger }),
        ...(onRecordEvent === undefined ? {} : { recordEvent: onRecordEvent }),
        ...(context.revision === undefined ? {} : { revision: context.revision }),
        ...(mainTasks === undefined ? {} : { mainTasks }),
      })
    } catch (error) {
      if (autoTask !== undefined && !context.signal.aborted) {
        try { autoUsage.noteDecision({ ...autoTask, reason: 'decision-failed' }) } catch { /* Advisory. */ }
      }
      throw error
    }
    const selection = readSelection(resolved?.selection)
    if (selection === undefined) {
      throw dispatchError('INVALID_SELECTION', 'resolveEffort returned no usable selection')
    }
    const decision = autoTask === undefined ? undefined : { ...autoTask, selection, reason: resolved.reasonCode }
    if (decision !== undefined) {
      try { autoUsage.noteDecision(decision) } catch { /* Advisory. */ }
    }
    return { selection, autoTask: decision }
  }

  async function runAttempt(context, input) {
    const { parent, parentId, cwd, signal } = context
    const { role, promptText, label, selection, autoTask, onChildStarted, temperature } = input
    const attemptRef = isObjectLike(input.attemptRef) ? input.attemptRef : {}
    const taskId = attemptRef.taskId
    const attemptId = attemptRef.attemptId
    const stage = attemptRef.stage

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
    let unbindAuto
    const closeTask = status => {
      unbindAuto?.()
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
      unbindAuto?.()
      if (forgetClaim(childId) === false) {
        closeTask('failed')
        return false
      }
      taskOpen = false
      activeTaskIds.delete(task.id)
      return true
    }
    let retainObservation = false
    /** Keep the seat lock through exact lifecycle proof or local teardown. */
    function retainUnconfirmedChild(childId, observation, options) {
      if (disposeComplete || !taskOpen) return
      retainObservation = true
      holdUnconfirmedChild({
        ...options, childId, parentId, observation, pendingRetentions,
        observe: (state, extra) => observeLedger(context, attemptRef, state, extra),
        onStarted() {
          onChildStarted?.(childId)
          notifyRole({ childId, role, parentId })
          if (ledger === undefined) eventOf(context, 'child.started', { taskId, attemptId, childId, stage })
        },
        releaseLock: (status, forget) => forget ? releaseWithForget(childId) : closeTask(status),
      })
    }

    try {
      const childId = randomUUID()
      try {
        registry.claim(childId, { parentId, role, selection, taskId: task.id,
          ...(temperature === undefined ? {} : { temperature }),
        })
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

      const observation = observeChildLifecycle(ctx, childId)
      if (observation.error !== undefined) {
        releaseWithForget(childId)
        return { kind: 'failed', started: false, code: 'EVENT_OBSERVATION_UNAVAILABLE', message: errorMessage(observation.error), retryable: false }
      }
      try {
        if (signal.aborted) {
          releaseWithForget(childId)
          return { kind: 'aborted', started: false, code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED', message: 'council was cancelled before the child started', retryable: false }
        }

        // The earlier capacity check does not reserve a slot across async
        // preflight; the host remains authoritative at activation.
        if (stage === 'council-synthesis') {
          const liveCapacity = capacityAvailable(context)
          if (!liveCapacity.known || liveCapacity.available <= 0) {
            releaseWithForget(childId)
            return { kind: 'failed', started: false, code: 'COUNCIL_CAPACITY_BLOCKED',
              message: 'capacity changed during independent synthesis preflight; synthesis was not started', retryable: false }
          }
        }
        if (autoTask !== undefined) {
          try { unbindAuto = autoUsage.bindSession(childId, autoTask) } catch { /* Advisory. */ }
        }
        eventOf(context, 'dispatch.requested', { taskId, attemptId, stage })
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
          const startRejectedCode = confirmedNotStartedCode(error, signal)
          const started = observedChildStart(observation, parentId) !== undefined
          if (started || startRejectedCode === undefined) {
            const reason = started ? 'started-before-reject' : RUNTIME_REASONS.START_UNCONFIRMED
            let ledgerRefused = false
            if (started) {
              onChildStarted?.(childId)
              notifyRole({ childId, role, parentId })
              if (ledger === undefined) {
                eventOf(context, 'child.started', { taskId, attemptId, childId, stage })
              } else {
                const dispatched = await observeLedger(context, attemptRef, 'dispatched', { childId })
                const unreconciled = await observeLedger(context, attemptRef, 'unreconciled', { childId, reason })
                ledgerRefused = dispatched !== true || unreconciled !== true
              }
              retainUnconfirmedChild(childId, observation)
            } else {
              retainUnconfirmedChild(childId, observation, { pendingReason: reason })
              notifyProgress(context, taskId, role, 'unreconciled', 'START_REJECTED_UNRECONCILED', attemptRef.attemptNumber)
            }
            return {
              kind: 'unverified',
              started,
              verifiedTerminal: false,
              childId,
              code: 'START_REJECTED_UNRECONCILED',
              message: started
                ? 'host startActivation rejected after a real subagent/start; no retry was started and synthesis is refused'
                : 'host startActivation rejected without proof the child never started; the claim and task lock stay pending until its matching lifecycle pair or council teardown; no retry or synthesis was started',
              reason,
              retryable: false,
              ledgerSettled: ledger !== undefined,
              ...(ledgerRefused ? { ledgerRefused: true } : {}),
            }
          }
          const released = releaseWithForget(childId)
          if (signal.aborted) {
            return { kind: 'aborted', started: false, code: 'COUNCIL_ABORTED', message: 'council was cancelled while starting the child', retryable: false }
          }
          return {
            kind: 'failed', started: false, code: startRejectedCode,
            message: `host rejected startup before publishing a child (${startRejectedCode})`, retryable: released,
          }
        }

        const handle = inspectActivationHandle(activation)
        const mismatch = isNonEmptyString(handle.childId) && handle.childId !== childId
        if (!handle.valid || mismatch) {
          const stopped = await discardActivation(activation, activationWaitOptions)
          const started = observedChildStart(observation, parentId) !== undefined
          const code = mismatch ? 'CHILD_ID_MISMATCH' : 'INVALID_ACTIVATION'
          const diagnostic = mismatch
            ? 'host startActivation returned a child id that does not match the reservation'
            : 'host startActivation returned an invalid activation handle'
          const base = { kind: 'unverified', started, verifiedTerminal: false, childId, code, retryable: false }
          if (mismatch && (!handle.valid || !stopped.confirmed)) {
            // No receipt runId: neither child's events can prove this stop.
            const recorded = await observeLedger(context, attemptRef, 'unreconciled', { reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
            retainUnconfirmedChild(childId, observation, { teardownOnly: true })
            return {
              ...base, reason: RUNTIME_REASONS.STOP_UNCONFIRMED, ledgerSettled: ledger !== undefined,
              ...(recorded ? {} : { ledgerRefused: true }),
              message: `${diagnostic}; the reserved claim and task lock are retained until council teardown because the receipt cannot be tied to a stopped run`,
            }
          }
          const reservedRunOpen = started && (!mismatch || !verifyChildTerminalEvidence(observation, parentId).ok)
          if (reservedRunOpen || !stopped.confirmed || (!mismatch && handle.childId !== childId)) {
            let ledgerRefused = false
            if (started) {
              if (ledger !== undefined) {
                const dispatched = await observeLedger(context, attemptRef, 'dispatched', { childId })
                const reason = mismatch ? 'child-id-mismatch' : 'invalid-activation'
                const unreconciled = await observeLedger(context, attemptRef, 'unreconciled', { childId, reason })
                ledgerRefused = dispatched !== true || unreconciled !== true
              }
              retainUnconfirmedChild(childId, observation, { forgetOnRelease: mismatch })
            } else {
              retainUnconfirmedChild(childId, observation, { pendingReason: RUNTIME_REASONS.STOP_UNCONFIRMED })
              notifyProgress(context, taskId, role, 'unreconciled', code, attemptRef.attemptNumber)
            }
            return {
              ...base, reason: RUNTIME_REASONS.STOP_UNCONFIRMED, ledgerSettled: ledger !== undefined,
              ...(ledgerRefused ? { ledgerRefused: true } : {}),
              message: `${diagnostic}; the claim and task lock are held until its matching lifecycle pair or council teardown`,
            }
          }
          releaseWithForget(childId)
          // The exact returned receipt was stopped; it still yields no usable
          // answer and is not a trustworthy identity for council synthesis.
          const recorded = await observeLedger(context, attemptRef, 'failed', { reason: mismatch ? 'child-id-mismatch' : 'invalid-activation' })
          return { ...base, childId: undefined, message: diagnostic, ledgerSettled: ledger !== undefined,
            ...(recorded ? {} : { ledgerRefused: true }) }
        }

        // The child is real and tied to this reservation: announce the trusted role.
        notifyRole({ childId, role, parentId })
        if (typeof onChildStarted === 'function') onChildStarted(childId)
        if (ledger === undefined) {
          eventOf(context, 'child.started', { taskId, attemptId, childId, stage })
        } else {
          // Dispatch is only recorded for a real host-established child id.
          const dispatched = await observeLedger(context, attemptRef, 'dispatched', { childId })
          if (dispatched !== true) {
            const stopped = await discardActivation(activation, activationWaitOptions)
            if (stopped.confirmed !== true) {
              await observeLedger(context, attemptRef, 'unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
              retainUnconfirmedChild(childId, observation)
              return {
                kind: 'unverified',
                started: true,
                verifiedTerminal: false,
                childId,
                code: 'LEDGER_REFUSED',
                message: 'the task ledger refused to record dispatch of this child and its disposal could not be confirmed; the claim and task lock are retained',
                reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
                retryable: false,
                ledgerRefused: true,
                ...(ledger === undefined ? {} : { ledgerSettled: true }),
              }
            }
            closeTask('failed')
            return {
              kind: 'unverified',
              started: true,
              verifiedTerminal: false,
              childId,
              code: 'LEDGER_REFUSED',
              message: 'the task ledger refused to record dispatch of this child; its terminal state is not trusted',
              retryable: false,
              ledgerRefused: true,
            }
          }
          const running = await observeLedger(context, attemptRef, 'running', { childId })
          if (running !== true) {
            const stopped = await discardActivation(activation, activationWaitOptions)
            if (stopped.confirmed !== true) {
              await observeLedger(context, attemptRef, 'unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
              retainUnconfirmedChild(childId, observation)
              return {
                kind: 'unverified',
                started: true,
                verifiedTerminal: false,
                childId,
                code: 'LEDGER_REFUSED',
                message: 'the task ledger refused to record the running child and its disposal could not be confirmed; the claim and task lock are retained',
                reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
                retryable: false,
                ledgerRefused: true,
                ...(ledger === undefined ? {} : { ledgerSettled: true }),
              }
            }
            closeTask('failed')
            return {
              kind: 'unverified',
              started: true,
              verifiedTerminal: false,
              childId,
              code: 'LEDGER_REFUSED',
              message: 'the task ledger refused to record the running child; its terminal state is not trusted',
              retryable: false,
              ledgerRefused: true,
            }
          }
        }

        const settled = await awaitActivation(activation, signal, activationWaitOptions)

        // A returned activation must be cross-checked against the real
        // lifecycle pair AND its terminal result. Any gap is unverified:
        // dispose first, never retry, and never synthesize on this attempt.
        const result = settled.result
        const stopReason = isPlainObject(result) && isTerminalStopReason(result.stopReason)
          ? result.stopReason
          : undefined
        const rawText = isPlainObject(result) && Array.isArray(result.output)
          ? outputText(result.output)
          : undefined
        if (settled.aborted && settled.unconfirmed === true) {
          let ledgerRefused = false
          if (ledger !== undefined) {
            const unreconciled = await observeLedger(context, attemptRef, 'unreconciled', { childId, reason: 'cancel-unconfirmed' })
            ledgerRefused = unreconciled !== true
          }
          // Disposal/result did not confirm the child ended, whether or not a
          // start was observed yet. Retain the claim and task lock; the
          // watcher also accepts a late start+end and council dispose releases
          // it when no end ever arrives.
          retainUnconfirmedChild(childId, observation)
          return {
            kind: 'unverified',
            started: true,
            verifiedTerminal: false,
            childId,
            ...(rawText === undefined ? {} : { text: rawText }),
            code: 'CANCEL_CONFIRMATION_FAILED',
            message: 'cancellation could not be confirmed; the task lock remains until the matching lifecycle end or teardown',
            retryable: false,
            ...(ledger === undefined ? {} : { ledgerSettled: true }),
            ...(ledgerRefused ? { ledgerRefused: true } : {}),
          }
        }
        if (settled.resultRejected || stopReason === undefined) {
          const stopped = await stopActivation(activation, activationWaitOptions)
          if (stopped.confirmed !== true) {
            // Stopping is not confirmed: do not close the task or allow a
            // retry. Record the unresolved state and retain the lock.
            let ledgerRefused = false
            if (ledger !== undefined) {
              const unreconciled = await observeLedger(context, attemptRef, 'unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
              ledgerRefused = unreconciled !== true
            }
            retainUnconfirmedChild(childId, observation)
            return {
              kind: 'unverified',
              started: true,
              verifiedTerminal: false,
              childId,
              ...(rawText === undefined ? {} : { text: rawText }),
              code: settled.resultRejected ? 'ACTIVATION_RESULT_UNVERIFIED' : 'RESULT_UNVERIFIED',
              message: (settled.resultRejected
                ? 'activation result rejected; terminal state could not be verified'
                : 'activation result carried no usable stopReason; terminal state could not be verified')
                + ' (the disposal could not be confirmed; the claim and task lock are retained)',
              reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
              retryable: false,
              ...(ledger === undefined ? {} : { ledgerSettled: true }),
              ...(ledgerRefused ? { ledgerRefused: true } : {}),
            }
          }
          closeTask(settled.aborted ? 'aborted' : 'failed')
          return {
            kind: 'unverified',
            started: true,
            verifiedTerminal: false,
            childId,
            ...(rawText === undefined ? {} : { text: rawText }),
            code: settled.resultRejected ? 'ACTIVATION_RESULT_UNVERIFIED' : 'RESULT_UNVERIFIED',
            message: settled.resultRejected
              ? 'activation result rejected; terminal state could not be verified'
              : 'activation result carried no usable stopReason; terminal state could not be verified',
            retryable: false,
          }
        }
        const evidence = verifyChildTerminalEvidence(observation, parentId, stopReason, { parentLabel: 'council' })
        if (!evidence.ok) {
          const stopped = await stopActivation(activation, activationWaitOptions)
          if (stopped.confirmed !== true) {
            let ledgerRefused = false
            if (ledger !== undefined) {
              const unreconciled = await observeLedger(context, attemptRef, 'unreconciled', { childId, reason: RUNTIME_REASONS.STOP_UNCONFIRMED })
              ledgerRefused = unreconciled !== true
            }
            retainUnconfirmedChild(childId, observation)
            return {
              kind: 'unverified',
              started: true,
              verifiedTerminal: false,
              childId,
              stopReason,
              ...(rawText === undefined ? {} : { text: rawText }),
              code: settled.aborted ? 'ABORT_UNVERIFIED' : 'TERMINAL_UNVERIFIED',
              message: `real subagent/start+end evidence could not confirm the terminal state: ${evidence.reason}; the disposal could not be confirmed either and the claim and task lock are retained`,
              reason: RUNTIME_REASONS.STOP_UNCONFIRMED,
              retryable: false,
              ...(ledger === undefined ? {} : { ledgerSettled: true }),
              ...(ledgerRefused ? { ledgerRefused: true } : {}),
            }
          }
          closeTask(settled.aborted ? 'aborted' : 'failed')
          return {
            kind: 'unverified',
            started: true,
            verifiedTerminal: false,
            childId,
            stopReason,
            ...(rawText === undefined ? {} : { text: rawText }),
            code: settled.aborted ? 'ABORT_UNVERIFIED' : 'TERMINAL_UNVERIFIED',
            message: `real subagent/start+end evidence could not confirm the terminal state: ${evidence.reason}`,
            retryable: false,
          }
        }
        const emitTerminalEvent = code => {
          if (ledger !== undefined) return
          eventOf(context, 'attempt.terminal', {
            taskId,
            attemptId,
            childId,
            stage,
            ...(code === undefined ? {} : { reason: code }),
          })
        }
        if (settled.aborted) {
          closeTask('aborted')
          const code = errorCode(signal.reason) ?? 'COUNCIL_ABORTED'
          emitTerminalEvent(code)
          return {
            kind: 'aborted',
            started: true,
            verifiedTerminal: true,
            childId,
            stopReason,
            ...(rawText === undefined ? {} : { text: rawText }),
            code,
            message: 'council was cancelled',
            retryable: false,
          }
        }
        if (stopReason === 'completed') {
          const text = outputText(result.output)
          if (text.trim().length === 0) {
            closeTask('failed')
            emitTerminalEvent('EMPTY_COMPLETION')
            return {
              kind: 'failed',
              started: true,
              verifiedTerminal: true,
              childId,
              stopReason: 'completed',
              text,
              code: 'EMPTY_COMPLETION',
              message: 'child completed with no usable text',
              retryable: true,
            }
          }
          closeTask('completed')
          emitTerminalEvent(undefined)
          return { kind: 'completed', started: true, verifiedTerminal: true, childId, text, stopReason: 'completed' }
        }
        if (stopReason === 'aborted') {
          closeTask('aborted')
          emitTerminalEvent('CHILD_ABORTED')
          return {
            kind: 'aborted',
            started: true,
            verifiedTerminal: true,
            childId,
            stopReason: 'aborted',
            ...(rawText === undefined ? {} : { text: rawText }),
            code: 'CHILD_ABORTED',
            message: 'child ended with stopReason aborted',
            retryable: false,
          }
        }
        closeTask('failed')
        const code = stopReason === 'error' ? 'CHILD_ERROR' : 'CHILD_NOT_COMPLETED'
        emitTerminalEvent(code)
        return {
          kind: 'failed',
          started: true,
          verifiedTerminal: true,
          childId,
          stopReason,
          ...(rawText === undefined ? {} : { text: rawText }),
          code,
          message: `child ended with stopReason ${JSON.stringify(stopReason)}`,
          retryable: true,
        }
      } finally {
        if (!retainObservation) observation.dispose()
        if (!retainObservation && taskOpen) closeTask('failed')
      }
    } catch (error) {
      closeTask('failed')
      return { kind: 'failed', started: false, code: errorCode(error) ?? 'COUNCIL_CHILD_FAILED', message: errorMessage(error), retryable: false }
    }
  }

  function historyEntryFor(attemptId, outcome) {
    const entry = {
      attemptId,
      status: outcome.kind === 'completed' ? 'completed'
        : outcome.kind === 'aborted' ? 'aborted'
          : outcome.kind === 'unverified' ? 'unverified' : 'failed',
      started: outcome.started === true,
      verifiedTerminal: outcome.verifiedTerminal === true,
    }
    if (outcome.childId !== undefined) entry.childId = outcome.childId
    if (outcome.stopReason !== undefined) entry.stopReason = outcome.stopReason
    if (outcome.code !== undefined) entry.code = outcome.code
    if (outcome.message !== undefined) entry.message = outcome.message
    if (outcome.reason !== undefined) entry.reason = outcome.reason
    if (typeof outcome.text === 'string') entry.text = outcome.text
    if (outcome.ledgerRefused === true) entry.ledgerRefused = true
    return entry
  }

  async function runSeat(context, seatId, seatConfig, seatTaskId, firstAttempt) {
    const role = `${COUNCILLOR_PREFIX}${seatId}`
    const base = { id: seatId, role, taskId: seatTaskId }
    const { signal } = context
    const promptText = buildSeatPrompt(seatId, seatConfig, context.question, context.evidence)
    const history = []
    let selection
    let autoTask
    let startedOnce = false
    let terminalVerified = false
    let lastChildId
    let lastStopReason
    let lastOutcome
    let ledgerRefused = false
    let admissionFailure
    let stoppedByAbort = false
    // The first selected seat's attempt is pre-opened as the meeting's ledger
    // fence. Its terminal state is always observed by execute(), so only
    // non-fenced waits and failures need supplementary progress signals.
    const fenceCovered = ledger !== undefined && firstAttempt !== undefined && firstAttempt.seatId === seatId

    for (let attemptNumber = 1; attemptNumber <= MAX_SEAT_ATTEMPTS; attemptNumber += 1) {
      if (signal.aborted) {
        stoppedByAbort = true
        if (!(attemptNumber === 1 && fenceCovered)) {
          notifyProgress(
            context,
            seatTaskId,
            role,
            'cancelled',
            'COUNCIL_ABORTED',
            history.length > 0 ? attemptNumber : undefined,
          )
        }
        break
      }
      if (attemptNumber > 1 && (lastOutcome?.retryable !== true || lastOutcome?.ledgerRefused === true)) break

      // One capacity permit covers admission, preflight resolution and the
      // real child's lifetime; it is released when the attempt settles.
      const admission = await context.gate.acquire(seatId, seatTaskId, {
        onWaiting: () => {
          notifyProgress(context, seatTaskId, role, 'waiting', undefined, attemptNumber)
        },
      })
      if (admission.ok !== true) {
        admissionFailure = admission
        if (!(attemptNumber === 1 && fenceCovered)) {
          const aborted = signal.aborted || admission.code === 'COUNCIL_ABORTED'
          const includeAttempt = admission.waited === true || history.length > 0
          notifyProgress(
            context,
            seatTaskId,
            role,
            aborted ? 'cancelled' : 'failed',
            aborted
              ? 'COUNCIL_ABORTED'
              : admission.code === 'ADMISSION_TIMEOUT' ? 'ADMISSION_TIMEOUT' : 'CAPACITY_UNAVAILABLE',
            includeAttempt ? attemptNumber : undefined,
          )
        }
        break
      }
      const didWait = admission.waited === true
      if (didWait) {
        notifyProgress(context, seatTaskId, role, 'starting', undefined, attemptNumber)
      }
      const permit = admission.permit
      let outcome
      let attemptRef
      let stop = false
      try {
        if (signal.aborted) {
          stoppedByAbort = true
          stop = true
          if (!(attemptNumber === 1 && fenceCovered)) {
            const includeAttempt = didWait || history.length > 0
            notifyProgress(
              context,
              seatTaskId,
              role,
              'cancelled',
              'COUNCIL_ABORTED',
              includeAttempt ? attemptNumber : undefined,
            )
          }
        } else {
          let begun
          if (attemptNumber === 1 && firstAttempt !== undefined && firstAttempt.seatId === seatId) {
            // The first selected seat's attempt was opened before scheduling as
            // the meeting's ledger fence; use it only once admission succeeded.
            firstAttempt.consumed = true
            begun = { ok: true, attemptId: firstAttempt.attemptId }
          } else {
            begun = await beginLedgerAttempt(context, {
              taskId: seatTaskId,
              attemptNumber,
              role,
              stage: `council-seat:${seatId}`,
              retry: attemptNumber > 1,
            })
          }
          if (begun.ok !== true) {
            admissionFailure = {
              code: 'LEDGER_REFUSED',
              message: `the task ledger refused a new ${attemptNumber > 1 ? 'retry ' : ''}attempt (${begun.reason})`,
            }
            stop = true
          } else {
            attemptRef = { taskId: seatTaskId, attemptId: begun.attemptId, stage: `council-seat:${seatId}` }
            if (ledger !== undefined) {
              const admitted = await observeLedger(context, attemptRef, 'admitted')
              if (admitted !== true) {
                outcome = {
                  kind: 'unverified',
                  started: false,
                  verifiedTerminal: false,
                  code: 'LEDGER_REFUSED',
                  message: 'the task ledger refused to record capacity admission',
                  retryable: false,
                  ledgerRefused: true,
                }
              }
            }
            if (outcome === undefined && signal.aborted) {
              outcome = {
                kind: 'aborted',
                started: false,
                verifiedTerminal: false,
                code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED',
                message: 'council was cancelled before this seat attempt started',
                retryable: false,
              }
            }
            if (outcome === undefined && selection === undefined) {
              try {
                const resolved = await resolveSelectionForRole(context, seatConfig, promptText, seatTaskId)
                selection = resolved.selection
                autoTask = resolved.autoTask
              } catch (error) {
                if (signal.aborted) {
                  outcome = {
                    kind: 'aborted',
                    started: false,
                    verifiedTerminal: false,
                    code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED',
                    message: 'council was cancelled while resolving the seat route or effort',
                    retryable: false,
                  }
                } else {
                  outcome = {
                    kind: 'failed',
                    started: false,
                    verifiedTerminal: false,
                    code: errorCode(error) ?? 'SEAT_PREFLIGHT_FAILED',
                    message: `seat route or effort could not be resolved: ${errorMessage(error)}`,
                    retryable: true,
                  }
                }
              }
            }
            if (outcome === undefined && signal.aborted) {
              outcome = {
                kind: 'aborted',
                started: false,
                verifiedTerminal: false,
                code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED',
                message: 'council was cancelled before the seat child started',
                retryable: false,
              }
            }
            if (outcome === undefined) {
              outcome = await runAttempt(context, {
                role,
                promptText,
                label: `council-${seatId}`,
                temperature: seatConfig.model?.temperature,
                selection,
                autoTask,
                attemptRef: { ...attemptRef, attemptNumber },
                onChildStarted: () => permit.markHosted(),
              })
            }
            if (ledger !== undefined && outcome.ledgerSettled !== true && outcome.ledgerRefused === true) {
              // Best-effort reconciliation; the attempt still blocks synthesis.
              await observeTerminal(context, attemptRef, outcome)
              ledgerRefused = true
            } else if (ledger !== undefined && outcome.ledgerSettled !== true) {
              const recorded = await observeTerminal(context, attemptRef, outcome)
              if (recorded !== true) {
                ledgerRefused = true
                outcome = {
                  ...outcome,
                  kind: 'unverified',
                  ledgerRefused: true,
                  retryable: false,
                  code: 'LEDGER_REFUSED',
                  message: 'the task ledger refused to record this attempt; its state is not trusted',
                }
              }
            }
          }
        }
        if (outcome !== undefined) {
          lastOutcome = outcome
          if (outcome.childId !== undefined) lastChildId = outcome.childId
          if (outcome.started === true) {
            startedOnce = true
            if (outcome.stopReason !== undefined) lastStopReason = outcome.stopReason
            terminalVerified = outcome.verifiedTerminal === true
          }
          if (attemptRef !== undefined) history.push(historyEntryFor(attemptRef.attemptId, outcome))
          if (outcome.ledgerRefused === true) ledgerRefused = true
          if (outcome.kind === 'completed' && ledgerRefused !== true) {
            return {
              ...base,
              status: 'completed',
              started: true,
              verifiedTerminal: true,
              childId: outcome.childId,
              text: outcome.text,
              stopReason: 'completed',
              selection,
              attempts: history.length,
              attemptHistory: history,
            }
          }
          if (outcome.kind === 'aborted' && signal.aborted) stoppedByAbort = true
        }
      } catch (error) {
        lastOutcome = {
          kind: 'failed',
          started: false,
          verifiedTerminal: false,
          code: errorCode(error) ?? 'SEAT_ATTEMPT_FAILED',
          message: errorMessage(error),
          retryable: false,
        }
        if (attemptRef !== undefined) history.push(historyEntryFor(attemptRef.attemptId, lastOutcome))
        if (ledger !== undefined) ledgerRefused = true
      } finally {
        permit.release()
      }

      if (stop || ledgerRefused) break
      if (lastOutcome?.kind !== 'failed') break
      if (lastOutcome.retryable !== true || attemptNumber >= MAX_SEAT_ATTEMPTS) break
    }

    const resultBase = {
      ...base,
      attempts: history.length,
      attemptHistory: history,
      ...(lastOutcome?.reason === undefined ? {} : { reason: lastOutcome.reason }),
    }
    const selectionInfo = selection === undefined ? {} : { selection }
    const lastReference = {
      ...(lastChildId === undefined ? {} : { childId: lastChildId }),
      ...(lastStopReason === undefined ? {} : { stopReason: lastStopReason }),
    }
    if (ledgerRefused) {
      return {
        ...resultBase,
        status: 'unverified',
        started: startedOnce,
        verifiedTerminal: startedOnce ? terminalVerified : false,
        ...lastReference,
        ...selectionInfo,
        ledgerRefused: true,
        code: lastOutcome?.code ?? 'LEDGER_REFUSED',
        message: lastOutcome?.message ?? 'the task ledger refused to record this seat attempt',
      }
    }
    if (signal.aborted || stoppedByAbort) {
      return {
        ...resultBase,
        status: lastOutcome?.kind === 'unverified' ? 'unverified' : startedOnce ? (terminalVerified ? 'aborted' : 'unverified') : 'not_started',
        started: startedOnce,
        verifiedTerminal: startedOnce ? terminalVerified : false,
        ...lastReference,
        ...selectionInfo,
        code: errorCode(signal.reason) ?? lastOutcome?.code ?? 'COUNCIL_ABORTED',
        message: 'council was cancelled',
      }
    }
    if (admissionFailure !== undefined) {
      if (history.length === 0) {
        return {
          ...resultBase,
          status: 'failed',
          started: false,
          verifiedTerminal: false,
          ...selectionInfo,
          code: admissionFailure.code,
          message: admissionFailure.message,
        }
      }
      return {
        ...resultBase,
        status: 'failed',
        started: startedOnce,
        verifiedTerminal: startedOnce ? terminalVerified : false,
        ...lastReference,
        ...selectionInfo,
        code: admissionFailure.code,
        message: `${admissionFailure.message}; the retry was not dispatched (previous attempt: ${lastOutcome?.code ?? 'failed'})`,
      }
    }
    if (lastOutcome?.kind === 'unverified') {
      return {
        ...resultBase,
        status: 'unverified',
        started: startedOnce,
        verifiedTerminal: false,
        ...lastReference,
        ...selectionInfo,
        code: lastOutcome.code ?? 'TERMINAL_UNVERIFIED',
        message: lastOutcome.message ?? 'child terminal state could not be verified',
      }
    }
    if (lastOutcome?.kind === 'aborted') {
      return {
        ...resultBase,
        status: startedOnce ? 'aborted' : 'not_started',
        started: startedOnce,
        verifiedTerminal: startedOnce ? terminalVerified : false,
        ...lastReference,
        ...selectionInfo,
        code: errorCode(signal.reason) ?? lastOutcome.code ?? 'COUNCIL_ABORTED',
        message: lastOutcome.message ?? 'council was cancelled',
      }
    }
    return {
      ...resultBase,
      status: 'failed',
      started: startedOnce,
      verifiedTerminal: startedOnce ? terminalVerified : false,
      ...lastReference,
      ...selectionInfo,
      code: lastOutcome?.code ?? 'SEAT_FAILED',
      message: lastOutcome?.message ?? 'seat did not complete',
    }
  }

  function capacityAvailable(context) {
    return readCapacity(context)
  }

  /**
   * Capacity admission gate for one council meeting.
   *
   * Pending seats wait for a free slot until the meeting's monotonic
   * `council.admissionWaitMs` deadline. Wakes are event-driven (a real
   * `subagent/end` in the tree, a permit release, cancellation, or the single
   * deadline timer) so there is no busy polling. Seats are granted in FIFO
   * order (initial alpha–epsilon order, then retries in request order).
   * A permit covers preflight resolution until the host confirms the real
   * child: before that it counts as locally occupied capacity, afterwards the
   * host's own `capacityOf()` accounts for it.
   */
  function createAdmissionGate(context) {
    const { signal } = context
    const deadline = monotonicNow() + context.admissionWaitMs
    const queue = []
    const permits = new Set()
    let preflightCount = 0
    let timer
    let closed = false

    function abortedRefusal() {
      const info = abortInfo(signal)
      return {
        ok: false,
        code: info.code ?? 'COUNCIL_ABORTED',
        message: info.message ?? 'council was cancelled',
      }
    }

    function emitGated(taskId, reason) {
      if (taskId === undefined) return
      eventOf(context, 'dispatch.gated', { taskId, reason })
    }

    function makePermit() {
      preflightCount += 1
      const permit = {
        released: false,
        hosted: false,
        markHosted() {
          if (permit.released || permit.hosted) return
          permit.hosted = true
          preflightCount -= 1
        },
        release() {
          if (permit.released) return
          if (!permit.hosted) preflightCount -= 1
          permit.released = true
          permits.delete(permit)
          if (!closed) pump()
        },
      }
      permits.add(permit)
      return permit
    }

    function drain(refusalFor) {
      while (queue.length > 0) {
        const waiter = queue.shift()
        waiter.settled = true
        waiter.resolve({ ...refusalFor(waiter), waited: waiter.waitingNotified === true })
      }
    }

    function expire() {
      drain(waiter => {
        emitGated(waiter.taskId, 'ADMISSION_TIMEOUT')
        return { ok: false, code: 'ADMISSION_TIMEOUT', message: ADMISSION_TIMEOUT_MESSAGE }
      })
    }

    function armTimer() {
      if (timer !== undefined || closed || queue.length === 0) return
      const delay = Math.max(0, deadline - monotonicNow())
      timer = setTimeout(() => {
        timer = undefined
        if (!closed) expire()
      }, delay)
      if (typeof timer.unref === 'function') timer.unref()
    }

    function pump() {
      if (closed || queue.length === 0) return
      if (signal.aborted) {
        drain(() => abortedRefusal())
        return
      }
      if (monotonicNow() >= deadline) {
        expire()
        return
      }
      const capacity = readCapacity(context)
      if (!capacity.known) {
        drain(waiter => {
          emitGated(waiter.taskId, 'CAPACITY_UNAVAILABLE')
          return { ok: false, code: 'CAPACITY_UNAVAILABLE', message: CAPACITY_UNAVAILABLE_MESSAGE }
        })
        return
      }
      let available = capacity.available - preflightCount
      while (available > 0 && queue.length > 0) {
        const waiter = queue.shift()
        const permit = makePermit()
        waiter.settled = true
        waiter.resolve({ ok: true, permit, waited: waiter.waitingNotified === true })
        available -= 1
      }
      if (queue.length > 0) armTimer()
    }

    function acquire(seatId, taskId, hooks) {
      return new Promise(resolve => {
        if (closed) {
          resolve({ ok: false, code: 'COUNCIL_ABORTED', message: 'council admission gate is closed' })
          return
        }
        if (signal.aborted) {
          resolve(abortedRefusal())
          return
        }
        if (queue.length === 0) {
          // A free slot is granted immediately; the deadline only bounds
          // waiting, never an admission that needs no wait.
          const capacity = readCapacity(context)
          if (!capacity.known) {
            emitGated(taskId, 'CAPACITY_UNAVAILABLE')
            resolve({ ok: false, code: 'CAPACITY_UNAVAILABLE', message: CAPACITY_UNAVAILABLE_MESSAGE })
            return
          }
          if (capacity.available - preflightCount > 0) {
            resolve({ ok: true, permit: makePermit() })
            return
          }
          if (monotonicNow() >= deadline) {
            emitGated(taskId, 'ADMISSION_TIMEOUT')
            resolve({ ok: false, code: 'ADMISSION_TIMEOUT', message: ADMISSION_TIMEOUT_MESSAGE })
            return
          }
        }
        const waiter = { seatId, taskId, resolve, settled: false, waitingNotified: false }
        queue.push(waiter)
        armTimer()
        pump()
        if (!waiter.settled && !waiter.waitingNotified) {
          waiter.waitingNotified = true
          if (hooks !== null && typeof hooks === 'object' && typeof hooks.onWaiting === 'function') {
            try {
              hooks.onWaiting()
            } catch {
              // Progress callbacks must not affect admission.
            }
          }
        }
      })
    }

    const onAbort = () => {
      if (!closed) drain(() => abortedRefusal())
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })

    let offCapacity
    try {
      const disposer = ctx.on('subagent/end', () => {
        if (!closed) pump()
      })
      if (typeof disposer === 'function') offCapacity = disposer
    } catch {
      offCapacity = undefined
    }

    function dispose() {
      if (closed) return
      closed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      try {
        signal.removeEventListener('abort', onAbort)
      } catch {
        // Listener cleanup must not turn a settled council into a failure.
      }
      try {
        if (typeof offCapacity === 'function') offCapacity()
      } catch {
        // Listener cleanup must not turn a settled council into a failure.
      }
      drain(() => abortedRefusal())
      permits.clear()
    }

    return { acquire, dispose }
  }

  async function scheduleSeats(context, selected, seatConfigs, seatTasks, firstAttempt) {
    const results = new Array(selected.length)
    const gate = createAdmissionGate(context)
    context.gate = gate
    try {
      await Promise.all(selected.map(async (seat, index) => {
        const taskId = seatTasks.get(seat)
        try {
          results[index] = await runSeat(context, seat, seatConfigs[seat], taskId, firstAttempt)
        } catch {
          results[index] = {
            id: seat,
            role: `${COUNCILLOR_PREFIX}${seat}`,
            taskId,
            status: 'failed',
            started: false,
            verifiedTerminal: false,
            code: 'COUNCIL_SEAT_WORKER_FAILED',
            message: 'seat worker failed unexpectedly',
            attempts: 0,
            attemptHistory: [],
          }
        }
      }))
    } finally {
      gate.dispose()
    }
    return results
  }

  /**
   * Preflight guard against a synthesis prompt that clearly cannot fit the
   * synthesizer model's reported context window. It never truncates: either
   * the complete input is attempted or the council reports that it cannot be
   * fully synthesized. Without host context metadata the host stays
   * authoritative (a rejected call is then an explicit synthesis failure).
   */
  async function synthesisInputLimit(context, selection, promptText) {
    const estimatedTokens = estimateInputTokens(promptText)
    if (typeof context.llm?.resolveModelInfo !== 'function') return { exceeded: false, estimatedTokens }
    let info
    try {
      info = await context.llm.resolveModelInfo(selection.provider, selection.model, context.signal)
    } catch {
      return { exceeded: false, estimatedTokens }
    }
    const contextWindow = info?.context?.contextWindow
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return { exceeded: false, estimatedTokens }
    return { exceeded: estimatedTokens > contextWindow, estimatedTokens, contextWindow }
  }

  async function runSynthesizer(context, synthesizer, seats, validSeats, warnings, sameModel) {
    const base = { mode: 'independent', seats, validSeats, singleOpinion: validSeats === 1, sameModel, warnings }
    const { signal } = context
    // One logical synthesis task per meeting; a retry (none exists here) would
    // share it. The ledger attempt opens before any route/effort preflight.
    const synthesisTaskId = stableTaskId('council-synthesis', context.councilRunId)
    if (signal.aborted) {
      notifyProgress(context, synthesisTaskId, COUNCIL_ROLE, 'cancelled', 'COUNCIL_ABORTED')
      return { status: 'aborted', ...base, ...councilAbortInfo(signal) }
    }

    const capacity = capacityAvailable(context)
    if (capacity.known !== true || capacity.available <= 0) {
      notifyProgress(context, synthesisTaskId, COUNCIL_ROLE, 'failed', 'COUNCIL_CAPACITY_BLOCKED')
      return failedResult('COUNCIL_CAPACITY_BLOCKED', capacity.known
        ? 'no capacity is available for the independent synthesizer; synthesis was not started'
        : 'subagent capacity could not be determined for the independent synthesizer; synthesis was not started', base)
    }

    const begun = await beginLedgerAttempt(context, {
      taskId: synthesisTaskId,
      attemptNumber: 1,
      role: COUNCIL_ROLE,
      stage: 'council-synthesis',
      retry: false,
    })
    if (begun.ok !== true) {
      return failedResult('COUNCIL_SYNTHESIS_UNVERIFIED', `the task ledger refused the synthesizer attempt (${begun.reason}); synthesis was not started`, {
        ...base,
        synthesizer: {
          taskId: synthesisTaskId,
          role: COUNCIL_ROLE,
          status: 'unverified',
          started: false,
          code: 'LEDGER_REFUSED',
          message: `task ledger refused the attempt (${begun.reason})`,
        },
      })
    }
    const attemptId = begun.attemptId
    const attemptRef = { taskId: synthesisTaskId, attemptId, stage: 'council-synthesis', attemptNumber: 1 }
    if (ledger !== undefined) {
      const admitted = await observeLedger(context, attemptRef, 'admitted')
      if (admitted !== true) {
        return failedResult('COUNCIL_SYNTHESIS_UNVERIFIED', 'the task ledger refused to record synthesizer admission; synthesis was not started', {
          ...base,
          synthesizer: {
            taskId: synthesisTaskId,
            attemptId,
            role: COUNCIL_ROLE,
            status: 'unverified',
            started: false,
            code: 'LEDGER_REFUSED',
            message: 'task ledger refused to record capacity admission',
          },
        })
      }
    }
    if (signal.aborted) {
      await observeTerminal(context, attemptRef, { kind: 'aborted', code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED' })
      return { status: 'aborted', ...base, ...councilAbortInfo(signal) }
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
    let autoTask
    try {
      const resolved = await resolveSelectionForRole(context, synthesizer, promptText, synthesisTaskId)
      selection = resolved.selection
      autoTask = resolved.autoTask
    } catch (error) {
      if (signal.aborted) {
        await observeTerminal(context, attemptRef, { kind: 'aborted', code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED' })
        return { status: 'aborted', ...base, ...councilAbortInfo(signal) }
      }
      await observeTerminal(context, attemptRef, { kind: 'failed', code: errorCode(error) ?? 'PREFLIGHT_FAILED' })
      return failedResult('COUNCIL_SYNTHESIS_PREFLIGHT_FAILED', `synthesizer route or effort could not be resolved: ${errorMessage(error)}`, {
        ...base,
        synthesizer: {
          taskId: synthesisTaskId,
          attemptId,
          role: COUNCIL_ROLE,
          status: 'failed',
          started: false,
          code: 'PREFLIGHT_FAILED',
          message: 'synthesizer route or effort could not be resolved',
        },
      })
    }
    if (signal.aborted) {
      await observeTerminal(context, attemptRef, { kind: 'aborted', code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED' })
      return { status: 'aborted', ...base, ...councilAbortInfo(signal) }
    }

    const inputLimit = await synthesisInputLimit(context, selection, promptText)
    if (signal.aborted) {
      await observeTerminal(context, attemptRef, { kind: 'aborted', code: errorCode(signal.reason) ?? 'COUNCIL_ABORTED' })
      return { status: 'aborted', ...base, ...councilAbortInfo(signal) }
    }
    if (inputLimit.exceeded === true) {
      await observeTerminal(context, attemptRef, { kind: 'failed', code: 'INPUT_LIMIT' })
      return failedResult(
        'COUNCIL_SYNTHESIS_INPUT_LIMIT',
        `the complete seat originals and failure states need about ${inputLimit.estimatedTokens} input tokens, which exceeds the synthesizer context window of ${inputLimit.contextWindow} tokens; the council cannot be fully synthesized. Nothing was truncated and the synthesizer was not started; retry with shorter seat output or a larger-context synthesizer model. The complete originals remain in seats.`,
        {
          ...base,
          inputLimit: { estimatedTokens: inputLimit.estimatedTokens, contextWindow: inputLimit.contextWindow },
          synthesizer: {
            taskId: synthesisTaskId,
            attemptId,
            role: COUNCIL_ROLE,
            status: 'failed',
            started: false,
            code: 'INPUT_LIMIT',
            selection,
          },
        },
      )
    }

    const outcome = await runAttempt(context, {
      role: COUNCIL_ROLE,
      promptText,
      label: 'council-synthesis',
      temperature: synthesizer.model?.temperature,
      selection,
      autoTask,
      attemptRef,
    })
    let ledgerRefused = outcome.ledgerRefused === true
    if (ledger !== undefined && outcome.ledgerSettled !== true) {
      if (ledgerRefused) {
        await observeTerminal(context, attemptRef, outcome)
      } else if ((await observeTerminal(context, attemptRef, outcome)) !== true) {
        ledgerRefused = true
      }
    }
    const synthesizerInfo = {
      taskId: synthesisTaskId,
      attemptId,
      ...(outcome.childId === undefined ? {} : { childId: outcome.childId }),
      role: COUNCIL_ROLE,
      status: outcome.kind === 'completed' && !ledgerRefused
        ? 'completed'
        : outcome.kind === 'aborted'
          ? 'aborted'
          : outcome.kind === 'unverified' || ledgerRefused ? 'unverified' : 'failed',
      ...(outcome.verifiedTerminal === undefined ? {} : { verifiedTerminal: outcome.verifiedTerminal }),
      started: outcome.started === true,
      ...(outcome.stopReason === undefined ? {} : { stopReason: outcome.stopReason }),
      ...(ledgerRefused
        ? { code: 'LEDGER_REFUSED', message: 'the task ledger refused to record verified synthesizer evidence' }
        : {
            ...(outcome.code === undefined ? {} : { code: outcome.code }),
            ...(outcome.message === undefined ? {} : { message: outcome.message }),
          }),
      ...(ledgerRefused ? { ledgerRefused: true } : {}),
      selection,
      attempts: 1,
    }
    if (ledgerRefused) {
      return failedResult('COUNCIL_SYNTHESIS_UNVERIFIED', 'the task ledger refused to record verified synthesizer evidence; no council conclusion was formed', {
        ...base,
        synthesizer: synthesizerInfo,
      })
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

  async function executeInner(parent, args, signal, execInfo, meeting) {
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
    let revision
    try {
      if (typeof parent.session.id === 'string' && parent.session.id.length > 0
        && typeof store.effectiveConfig === 'function') {
        snapshot = store.effectiveConfig(parent.session.id)
      }
      if (snapshot === undefined || snapshot === null) snapshot = store.current()
      // Pin the revision of exactly the snapshot read above, before any await.
      revision = snapshotRevision(store, snapshot)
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
    meeting.armDeadline(prepared.maxWaitMinutes)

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
    const trustedCallId = requestIdentifier(execInfo, 'callId')
    const trustedRootCallId = requestIdentifier(execInfo, 'rootCallId')
    // A host tool callId is a stable request identity: a replay of the same
    // call maps to the same council run and ledger tasks. rootCallId may be
    // shared by several calls in one turn, so it never isolates a run.
    // The host's per-step fallback ids (outer "call-N" and PTC
    // "<outer>:ptc:<n>" derivations) can repeat on distinct real model steps:
    // anchor only those with the trusted host ToolStep. Opaque non-synthetic
    // trace ids and calls without a host step keep their existing ids exactly.
    let stepIdentity
    if (trustedCallId !== undefined
      && isSyntheticHostFallbackCall(trustedCallId, trustedRootCallId)) {
      const toolStep = hostToolStepOf(execInfo)
      if (toolStep !== undefined) stepIdentity = councilStepIdentityOf(parent, toolStep)
    }
    const councilRunId = trustedCallId === undefined
      ? randomUUID()
      : stepIdentity === undefined
        ? stableTaskId('council-run', sessionId, trustedCallId)
        : stableTaskId('council-run', sessionId, trustedCallId, stepIdentity)
    const requestId = trustedCallId === undefined
      ? trustedRootCallId ?? councilRunId
      : stepIdentity === undefined
        ? trustedCallId
        : stableTaskId('council-request', sessionId, trustedCallId, stepIdentity)
    if (isObjectLike(meeting)) {
      meeting.councilRunId = councilRunId
      if (revision !== undefined) meeting.revision = revision
    }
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
      revision,
      councilRunId,
      requestId,
      admissionWaitMs: prepared.admissionWaitMs,
    }

    // The first selected seat always uses one seat-independent slot taskId,
    // so changing the seat list or configuration on replay cannot move the
    // fence onto an unrecorded seat. Its real seat role is still what the
    // ledger receives in the attempt record; every other seat keeps its own
    // stable seat-scoped key.
    const seatTasks = new Map(prepared.selected.map((seatId, index) => [
      seatId,
      index === 0
        ? stableTaskId('council-seat-slot', councilRunId, FIRST_SEAT_SLOT)
        : stableTaskId('council-seat', councilRunId, seatId),
    ]))

    // With a ledger, the first selected seat's attempt is opened before any
    // scheduling as the meeting's durable fence. A replay (sequential or
    // concurrent) of the same trusted callId is refused here before any child
    // starts, including when an earlier meeting recorded only some seats.
    let firstAttempt
    if (ledger !== undefined) {
      const firstSeatId = prepared.selected[0]
      const firstTaskId = seatTasks.get(firstSeatId)
      const begun = await beginLedgerAttempt(context, {
        taskId: firstTaskId,
        attemptNumber: 1,
        role: `${COUNCILLOR_PREFIX}${firstSeatId}`,
        stage: `council-seat:${firstSeatId}`,
        retry: false,
      })
      if (begun.ok !== true) {
        const replay = REPLAY_LEDGER_REASONS.has(begun.reason)
        return failedResult(
          replay ? 'COUNCIL_DUPLICATE_REQUEST' : 'COUNCIL_LEDGER_REFUSED',
          replay
            ? 'this council request is already recorded in the task ledger; the replay did not start seats or synthesize another result'
            : `the task ledger refused to record the council request (${begun.reason}); no seat was started`,
          { mode, ...(replay ? { duplicate: true } : {}) },
        )
      }
      firstAttempt = {
        seatId: firstSeatId,
        taskId: firstTaskId,
        attemptId: begun.attemptId,
        stage: `council-seat:${firstSeatId}`,
        consumed: false,
      }
    }

    emitDiagnostic(onRecordEvent, diagnosticEvent('council.snapshot.pinned', {
      ...(revision === undefined ? {} : { revision }),
      councilRunId,
    }))
    const synthesisBaseline = mode === 'main' && prepared.mainEffort !== 'inherit'
      ? captureMainSelectionBaseline(parent)
      : undefined

    const seats = await scheduleSeats(context, prepared.selected, prepared.seats, seatTasks, firstAttempt)
    if (firstAttempt !== undefined && firstAttempt.consumed !== true) {
      // The fenced first seat never reached admission: close its pre-opened
      // attempt without a child so the ledger state is explicit.
      const firstSeat = seats.find(entry => entry.id === firstAttempt.seatId)
      const cancelled = signal.aborted || firstSeat?.status === 'not_started'
      await observeTerminal(context, firstAttempt, cancelled
        ? { kind: 'aborted', code: firstSeat?.code ?? 'COUNCIL_ABORTED' }
        : { kind: 'failed', code: firstSeat?.code ?? 'SEAT_NOT_STARTED' })
    }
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
      seat.ledgerRefused === true
      || seat.status === 'unverified'
      || (seat.started === true && seat.verifiedTerminal !== true))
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

    // An admission wait failure blocks synthesis strictly, even when the same
    // seat already has an earlier verified failed attempt: the retry was
    // never dispatched, so the selected seat list was not fully exercised.
    const admissionWaitFailed = seats.some(seat =>
      seat.code === 'ADMISSION_TIMEOUT' || seat.code === 'CAPACITY_UNAVAILABLE')
    const allVerifiedTerminal = !admissionWaitFailed && seats.every(seat =>
      seat.started === true
      && seat.verifiedTerminal === true
      && (seat.status === 'completed' || seat.status === 'failed' || seat.status === 'aborted'))
    if (!allVerifiedTerminal) {
      const admissionTimedOut = seats.some(seat => seat.code === 'ADMISSION_TIMEOUT')
      const capacityUnavailable = seats.some(seat => seat.code === 'CAPACITY_UNAVAILABLE')
      const ledgerStartRefused = seats.some(seat => seat.code === 'LEDGER_REFUSED' && seat.started !== true)
      const code = admissionTimedOut
        ? 'COUNCIL_ADMISSION_TIMEOUT'
        : capacityUnavailable
          ? 'COUNCIL_CAPACITY_BLOCKED'
          : ledgerStartRefused
            ? 'COUNCIL_LEDGER_REFUSED'
            : 'COUNCIL_SEATS_NOT_STARTED'
      const message = admissionTimedOut
        ? 'not all selected seats were admitted within council.admissionWaitMs; seats not admitted were recorded as start failures (启动失败：容量等待超时) and no synthesis or ready_for_main was attempted'
        : capacityUnavailable
          ? 'not all selected seats could be started because council capacity could not be determined; no synthesis or ready_for_main was attempted'
          : ledgerStartRefused
            ? 'not all selected seats could be started because the task ledger refused an attempt; no synthesis or ready_for_main was attempted'
            : 'not all selected seats were actually started with a verified terminal state; no synthesis or ready_for_main is allowed'
      return failedResult(
        code,
        message,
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
    if (mode === 'main' && execInfo?.background === true) {
      // A background council may settle after the initiating turn has ended.
      // Never change the main model selection on whichever turn is now active.
      const warnings = prepared.mainEffort === 'inherit' ? base.warnings
        : [...base.warnings, 'Main synthesis uses the current effort; a background council cannot temporarily change a later turn.']
      return { ...base, status: 'ready_for_main', warnings, instructions: buildMainInstructions(seats, valid.length, warnings) }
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
        ...(mainTasks === undefined ? {} : { mainTasks }),
        ...(ledger === undefined ? {} : { ledger }),
        ...(onRecordEvent === undefined ? {} : { recordEvent: onRecordEvent }),
        ...(revision === undefined ? {} : { revision }),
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

  function execute(parent, args, signal, execInfo) {
    if (disposed) {
      return Promise.resolve(failedResult('COUNCIL_DISPOSED', 'council dispatcher has been disposed'))
    }
    let linked
    try {
      linked = linkSignal(signal, 'COUNCIL_ABORTED', 'council was aborted')
    } catch (error) {
      return Promise.resolve(failedResult('COUNCIL_INVALID_ARGUMENT', errorMessage(error)))
    }
    const entry = { controller: linked.controller, done: undefined }
    let deadlineTimer
    const meeting = {
      armDeadline(minutes) {
        const deadline = Date.now() + minutes * 60_000
        const check = () => {
          if (linked.controller.signal.aborted) return
          const remaining = deadline - Date.now()
          if (remaining <= 0) linked.controller.abort(dispatchError('COUNCIL_WAIT_TIMEOUT', `Council reached the configured wait limit (${minutes} min).`))
          else {
            // 99999 minutes exceeds the platform's single-timer range.
            deadlineTimer = setTimeout(check, Math.min(remaining, MAX_ADMISSION_WAIT_MS))
            deadlineTimer.unref?.()
          }
        }
        check()
      },
    }
    const done = (async () => {
      let result
      try {
        result = await executeInner(parent, args, linked.controller.signal, execInfo, meeting)
      } catch (error) {
        result = failedResult(errorCode(error) ?? 'COUNCIL_FAILED', errorMessage(error))
      } finally {
        clearTimeout(deadlineTimer)
        try {
          linked.detach()
        } catch {
          // Detach failures never belong to the council result.
        }
      }
      if (meeting.councilRunId === undefined) return result
      return {
        ...result,
        councilRunId: meeting.councilRunId,
        ...(meeting.revision === undefined ? {} : { revision: meeting.revision }),
      }
    })()
    entry.done = done
    active.add(entry)
    void done.then(() => {
      active.delete(entry)
    })
    return done
  }

  /** Dispose every retained lock currently registered, snapshotting the set. */
  function drainPendingRetentions() {
    const writes = []
    for (const retention of [...pendingRetentions]) {
      try {
        const write = retention.dispose()
        if (write !== undefined) writes.push(write)
      } catch {
        // Teardown must release as much as it can without masking other cleanup.
      }
    }
    return writes
  }

  function dispose() {
    if (shutdown !== undefined) return shutdown
    disposed = true
    const pending = [...active]
    const retainedWrites = drainPendingRetentions()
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
    shutdown = (async () => {
      await Promise.allSettled(pending.map(entry => entry.done))
      // An active seat or synthesizer can enter its retention path after the
      // abort signal but before its execute() settles. Drain that late
      // retention only after every active execution is done, then resolve.
      retainedWrites.push(...drainPendingRetentions())
      await Promise.allSettled(retainedWrites)
      disposeComplete = true
      return undefined
    })()
    return shutdown
  }

  return { execute, dispose }
}
