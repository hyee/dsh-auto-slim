/**
 * Dynamic Auto effort policy for dsh-auto-slim stage 2.
 *
 * `resolveDynamicEffort()` chooses one of the target model's declared
 * reasoning-effort ids, or omits the effort to use the model default. It never
 * changes the target provider/model and never sends an effort policy token to a
 * model.
 *
 * Modes:
 *   - local: classify the task text with a small deterministic rule. The chosen
 *     tier is used only when it appears in the target's `resolveModelInfo()`
 *     reasoning efforts; otherwise the model default is used with a reason.
 *   - model: ask a judge model once per task, choosing among the target's
 *     declared effort ids. The judge route follows the target route by default
 *     (`'model'`, empty, or a legacy bare id on the target provider) or is an
 *     explicitly configured { provider, model } / 'provider/model'. A judge
 *     failure (timeout, request error, invalid output) follows the configured
 *     failure policy: local rules, or the model default, with a reason.
 *
 * Judge calls are prepared with `llm.prepareCall({provider, model, maxTokens},
 * signal)` and streamed with `prepared.stream({...prepared.config, messages,
 * system, tools: [], signal})`. They carry no session id and no agent-loop
 * mark. The user message is a bounded, redacted task summary; code blocks,
 * logs, URLs and secret-shaped values are removed before the request, and the
 * raw task text is never forwarded as a truncated prompt.
 *
 * An optional `ledger` owns the per-task judge budget:
 * `await ledger.judgeOnce({ taskId, revision, sessionId }, fn)` returns
 * `{ ok: true, effort }` or `{ ok: false, reason }`. `fn` is a no-argument
 * async function that performs the real judge call. The ledger is responsible
 * for persistent placeholders, sharing one in-flight decision, rejecting
 * duplicates and passing a rejection from `fn` through. Each waiter keeps its
 * own cancellation through the caller's signal; a cancelled waiter stops
 * waiting without aborting the shared ledger work.
 *
 * Without a ledger the in-memory decision cache is bounded to
 * AUTO_DECISION_CACHE_LIMIT completed outcomes, keyed by (llm, parent/session,
 * taskId). A separate consumed set keeps only task keys so a task whose judge
 * was already started is never judged again after cancellation or cache
 * eviction; no task text is retained in that set. `onJudge` runs once per
 * actual prepareCall attempt and omits `usage` unless the stream reported it.
 * Its payload may carry the parent `sessionId` (from options.sessionId or
 * parent.session.id) without putting that id on the judge's own LLM request.
 * Optional `recordEvent` receives `auto.judge.used` for actual calls and
 * `auto.judge.skipped` otherwise, with only short reason codes and no task
 * text. Once a ledger is entered it owns both judge event types, so this
 * module emits only pre-judge skips (local mode, missing prerequisites or no
 * safe summary) in that configuration.
 */
import { randomUUID } from 'node:crypto'

export const AUTO_DECISION_CACHE_LIMIT = 64
export const AUTO_DEFAULT_TIMEOUT_MS = 5000
export const AUTO_MIN_TIMEOUT_MS = 100
export const AUTO_MAX_TIMEOUT_MS = 60000

const JUDGE_MAX_TOKENS = 256
const JUDGE_SUMMARY_MAX_CHARS = 200
const JUDGE_TIMEOUT_CODE = 'EFFORT_JUDGE_TIMEOUT'

const URL_PATTERN = /\bhttps?:\/\/[^\s]+/gi
const FENCED_BLOCK_PATTERN = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g
const INLINE_CODE_PATTERN = /`[^`\n]*`/g
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
const BEARER_PATTERN = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi
const SECRET_TOKEN_PATTERN = /\b(?:sk|pk|rk|gh[pousr]|github_pat|xox[baprs]|AKIA|ASIA|AIza|ya29)[-_A-Za-z0-9]{8,}\b/g
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g
const SECRET_ASSIGNMENT_PATTERN = /\b(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|authorization|credential|private[_-]?key|access[_-]?key)\b\s*[:=]\s*["']?[^\s"'`,;)]+/gi
const AUTH_HEADER_PATTERN = /^(?:authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:/i
const LOG_PREFIX_PATTERN = /^\s*(?:\[(?:error|warn|warning|info|debug|trace|fatal)\]|(?:ERROR|WARN|WARNING|INFO|DEBUG|TRACE|FATAL)\b|\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2})/
const STACK_LINE_PATTERN = /^\s*(?:at\s+\S.*(?:\(|:\d+)|File ".*", line \d+|Traceback\b|Caused by:|>>>)/
const CODE_LINE_PATTERN = /^\s*(?:(?:const|let|var|function|class|import|export|return|if|for|while|switch|try|catch|def|from|package|public|private|protected|static|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b|[{}]|<\/?[a-z][\w:-]*[^>]*>|\/\/|\/\*|\*\/|#!)/
const FILE_PATTERN = /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/])?(?:[\w.@+-]+[\\/])+[\w.@+-]+|[\w@+-]+\.(?:mjs|cjs|jsx|tsx|jsonc|json|mdx|md|scss|less|html|htm|vue|svelte|yaml|yml|toml|java|kts|kt|swift|php|py|go|rs|cpp|hpp|cc|cxx|cs|ts|js|c|h|sql|sh|ps1|bat|cmd|xml|txt|lock)\b/gi
const ARCHITECTURE_PATTERN = /\b(?:architect(?:ure|ural)?|system[-\s]?design|system[-\s]?wide|redesign|root[-\s]?cause|multi[-\s]?module|cross[-\s]?module|long[-\s]?chain|trade[-\s]?offs?|migration\s+plan)\b|架构|系统设计|跨模块|多模块|根因|长期方案|多方案|复杂设计|方案比较|重构方案/i
const HIGH_PATTERN = /\b(?:multi[-\s]?file|multiple\s+files?|cross[-\s]?file|across\s+files?|refactor(?:ing)?|migrat(?:e|ing|ion)|integrat(?:e|ing|ion)|investigat(?:e|ing|ion)|debug(?:ging)?|analy[sz](?:e|ing|is)|design(?:\s+(?:choice|decision|trade))?|trade[-\s]?offs?|explain)\b|跨文件|多文件|多个文件|重构|迁移|集成|排查|定位|分析|设计取舍|解释|设计/i
const LOW_PATTERN = /\b(?:single[-\s]?point|one\s+file|small\s+(?:change|edit|fix)|typo|rename|bump|format|lint|config(?:uration)?\s+(?:change|update)|fix\s+(?:a\s+)?typo)\b|单点|单文件|小改动|改名|拼写|配置修改|跑(?:一下)?命令/i

const parentScopes = new WeakMap()
const judgeCache = new WeakMap()
let nextParentScope = 0

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAbortError(error) {
  return error !== null && typeof error === 'object'
    && (error.name === 'AbortError' || error.code === 'EFFORT_ABORTED' || error.code === 'ABORTED')
}

function callerAbortReason(signal) {
  if (signal !== undefined && signal.reason !== undefined) return signal.reason
  const error = new Error('resolveEffort: dynamic effort resolution was aborted')
  error.name = 'AbortError'
  error.code = 'EFFORT_ABORTED'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw callerAbortReason(signal)
}

function judgeTimeoutError(timeoutMs) {
  const error = new Error(`judge timed out after ${timeoutMs} ms`)
  error.code = JUDGE_TIMEOUT_CODE
  return error
}

/** Await a shared promise while letting this caller's signal cancel its wait. */
async function awaitWithSignal(promise, signal) {
  if (signal === undefined) return await promise
  throwIfAborted(signal)
  let rejectAbort
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject
  })
  abortPromise.catch(() => {})
  const onAbort = () => rejectAbort(callerAbortReason(signal))
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function reportJudge(onJudge, payload) {
  if (typeof onJudge !== 'function') return
  try {
    const result = onJudge(payload)
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      result.catch(() => {})
    }
  } catch {
    // Usage reporting must not change the selected effort.
  }
}

function reportEvent(recordEvent, payload) {
  if (typeof recordEvent !== 'function') return
  try {
    const result = recordEvent(payload)
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      result.catch(() => {})
    }
  } catch {
    // Diagnostics must not change the selected effort.
  }
}

function emitJudgeEvent(recordEvent, { type, revision, taskId, reason }) {
  if (typeof recordEvent !== 'function') return
  const event = { type }
  if (revision !== undefined) event.revision = revision
  if (taskId !== undefined) event.taskId = taskId
  event.reason = reason
  event.at = Date.now()
  reportEvent(recordEvent, event)
}

/**
 * Apply the shared config-auto defaults and bounds:
 * timeoutMs is an integer in [100, 60000] and defaults to 5000; mode and
 * failure default to 'local'; judgeModel defaults to following the task route.
 *
 * @param {unknown} auto - `config.auto`
 * @returns {{ mode: 'local' | 'model', judgeModel: unknown, timeoutMs: number, failure: 'local' | 'default' }}
 */
export function normalizeAutoSettings(auto) {
  const source = isPlainObject(auto) ? auto : {}
  const timeoutMs = Number.isInteger(source.timeoutMs)
    && source.timeoutMs >= AUTO_MIN_TIMEOUT_MS
    && source.timeoutMs <= AUTO_MAX_TIMEOUT_MS
    ? source.timeoutMs
    : AUTO_DEFAULT_TIMEOUT_MS
  return {
    mode: source.mode === 'model' ? 'model' : 'local',
    judgeModel: source.judgeModel === undefined || source.judgeModel === null ? 'model' : source.judgeModel,
    timeoutMs,
    failure: source.failure === 'default' ? 'default' : 'local',
  }
}

/**
 * Resolve the judge route without silently changing providers.
 * '' / 'model' / undefined follow the task route; a bare id uses the task
 * provider; 'provider/model' and { provider, model } are explicit.
 */
export function resolveJudgeRoute(judgeModel, route) {
  const target = isPlainObject(route)
    && typeof route.provider === 'string' && route.provider.length > 0
    && typeof route.model === 'string' && route.model.length > 0
    ? { provider: route.provider, model: route.model }
    : undefined
  if (judgeModel === undefined || judgeModel === null) return target
  if (typeof judgeModel === 'string') {
    const wanted = judgeModel.trim()
    if (wanted === '' || /^model$/i.test(wanted)) return target
    const separator = wanted.indexOf('/')
    if (separator >= 0) {
      if (separator === 0 || separator === wanted.length - 1) return undefined
      return { provider: wanted.slice(0, separator), model: wanted.slice(separator + 1) }
    }
    return target === undefined ? undefined : { provider: target.provider, model: wanted }
  }
  if (isPlainObject(judgeModel)
    && typeof judgeModel.provider === 'string' && judgeModel.provider.length > 0
    && typeof judgeModel.model === 'string' && judgeModel.model.length > 0) {
    return { provider: judgeModel.provider, model: judgeModel.model }
  }
  return undefined
}

function fileTargets(text) {
  const targets = new Set()
  const withoutUrls = text.replace(URL_PATTERN, ' ')
  for (const match of withoutUrls.matchAll(FILE_PATTERN)) {
    const target = match[0].replace(/[.,;:!?]+$/, '').toLowerCase()
    if (target.length > 0) targets.add(target)
  }
  return targets
}

/**
 * Local effort heuristic: architecture/root-cause/system work -> max;
 * multi-file or investigation/design work -> high; one target or a short
 * low-risk task -> low; anything else stays undecided for the model default.
 *
 * @param {unknown} task - task text
 * @returns {'low' | 'high' | 'max' | undefined}
 */
export function localEffort(task) {
  if (typeof task !== 'string') return undefined
  const text = task.trim()
  if (text.length === 0) return undefined
  if (ARCHITECTURE_PATTERN.test(text)) return 'max'
  const targets = fileTargets(text)
  if (targets.size >= 2 || HIGH_PATTERN.test(text)) return 'high'
  if (LOW_PATTERN.test(text) || targets.size === 1) return 'low'
  return text.length <= 200 ? 'low' : undefined
}

function judgeSystemPrompt(efforts) {
  return [
    'You choose the reasoning effort for a delegated task.',
    `Choose exactly one id from these supported efforts: ${efforts.join(', ')}.`,
    'Use the least effort that can complete the task reliably. Choose more for multi-file changes, investigation or design judgment, and architecture or root-cause work.',
    'Reply with only the chosen id. No explanation, punctuation, quotes, or extra words.',
  ].join('\n')
}

function parseJudgeEffort(text, efforts) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  const exact = efforts.find(effort => effort === trimmed)
  if (exact !== undefined) return exact
  const folded = trimmed.toLowerCase()
  const matches = efforts.filter(effort => effort.toLowerCase() === folded)
  return matches.length === 1 ? matches[0] : undefined
}

function normalizedEfforts(efforts) {
  const result = []
  const seen = new Set()
  if (!Array.isArray(efforts)) return result
  for (const effort of efforts) {
    if (typeof effort !== 'string' || effort.length === 0 || seen.has(effort)) continue
    seen.add(effort)
    result.push(effort)
  }
  return result
}

function firstSentence(text) {
  const match = /^(.{1,400}?[.!?。！？])(?=\s|$)/.exec(text)
  return match === null ? undefined : match[1]
}

/**
 * Build the only task content a judge may see: a bounded summary derived from
 * prose lines, with code blocks, logs, URLs and secret-shaped values removed.
 * Returns undefined when nothing safe remains; raw truncated task text is
 * never used as a fallback.
 */
function summarizeTask(task) {
  if (typeof task !== 'string') return undefined
  let text = task.replace(/\r\n?/g, '\n')
  text = text.replace(PRIVATE_KEY_PATTERN, '\n')
  text = text.replace(FENCED_BLOCK_PATTERN, '\n')
  text = text.replace(INLINE_CODE_PATTERN, ' ')
  text = text.replace(URL_PATTERN, ' ')

  const kept = []
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    if (AUTH_HEADER_PATTERN.test(trimmed)) continue
    const line = trimmed
      .replace(BEARER_PATTERN, '[redacted]')
      .replace(SECRET_TOKEN_PATTERN, '[redacted]')
      .replace(JWT_PATTERN, '[redacted]')
      .replace(SECRET_ASSIGNMENT_PATTERN, '[redacted]')
    if (LOG_PREFIX_PATTERN.test(line) || STACK_LINE_PATTERN.test(line)
      || CODE_LINE_PATTERN.test(line)) continue
    if (/^\s*[\[{].*[\]}]\s*$/.test(line)) continue
    if (/^[A-Za-z0-9+/=_-]{80,}$/.test(line)) continue
    kept.push(line)
  }
  const joined = kept.join(' ').replace(/\s+/g, ' ').trim()
  if (joined.length === 0) return undefined
  const summary = firstSentence(joined) ?? joined
  if (summary.length <= JUDGE_SUMMARY_MAX_CHARS) return summary
  return `${summary.slice(0, JUDGE_SUMMARY_MAX_CHARS).trimEnd()}…`
}

const JUDGE_REASON_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

function normalizeOutcome(value) {
  if (!isPlainObject(value)) return undefined
  if (value.ok === true) {
    if (typeof value.effort !== 'string' || value.effort.length === 0) return undefined
    return { ok: true, effort: value.effort }
  }
  if (value.ok === false) {
    if (typeof value.reason !== 'string' || !JUDGE_REASON_PATTERN.test(value.reason)) return undefined
    return { ok: false, reason: value.reason }
  }
  return undefined
}

function outcomeEventReason(outcome, signal) {
  if (outcome?.ok === true) return 'ok'
  if (signal?.aborted) return 'aborted'
  switch (outcome?.reason) {
    case 'timeout':
      return 'timeout'
    case 'invalid-output':
      return 'invalid-output'
    case 'no-stream':
      return 'no-stream'
    case 'incomplete':
      return 'incomplete'
    case 'invalid-finish':
      return 'invalid-finish'
    default:
      return 'error'
  }
}

function cacheBucket(llm) {
  let bucket = judgeCache.get(llm)
  if (bucket === undefined) {
    bucket = { pending: new Map(), outcomes: new Map(), consumed: new Set() }
    judgeCache.set(llm, bucket)
  }
  return bucket
}

function rememberOutcome(bucket, key, outcome) {
  bucket.outcomes.set(key, outcome)
  while (bucket.outcomes.size > AUTO_DECISION_CACHE_LIMIT) {
    bucket.outcomes.delete(bucket.outcomes.keys().next().value)
  }
}

function sessionIdOf(sessionId, parent) {
  if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId
  if (parent === null || typeof parent !== 'object') return undefined
  try {
    const parentSessionId = parent.session?.id
    return typeof parentSessionId === 'string' && parentSessionId.length > 0 ? parentSessionId : undefined
  } catch {
    return undefined
  }
}

function parentScope(parent, resolvedSessionId) {
  if (resolvedSessionId !== undefined) return `session:${resolvedSessionId}`
  if (parent === null || typeof parent !== 'object') return 'no-parent'
  let scope = parentScopes.get(parent)
  if (scope === undefined) {
    scope = `parent:${++nextParentScope}`
    parentScopes.set(parent, scope)
  }
  return scope
}

function closeIterator(iterator) {
  if (iterator === null || typeof iterator !== 'object' || typeof iterator.return !== 'function') return
  try {
    const result = iterator.return()
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      result.catch(() => {})
    }
  } catch {
    // The judge stream is already settled or aborted.
  }
}

/**
 * Run one judge attempt. Resolves to `{ ok: true, effort }` or
 * `{ ok: false, reason }` for every outcome except caller cancellation, which
 * throws the caller's abort reason. The optional onJudge hook fires once when
 * prepareCall was actually attempted, with no fabricated usage field.
 */
async function judgeAttempt({
  llm, route, taskText, efforts, timeoutMs, signal, onJudge, taskId, revision, recordEvent,
  parentSessionId,
}) {
  const provider = route.provider
  const model = route.model
  const state = { attempted: false, usage: undefined }
  const controller = new AbortController()
  let timedOut = false
  let timer
  let outcome
  let rejectAttempt
  const attemptAborted = new Promise((_, reject) => {
    rejectAttempt = reject
  })
  attemptAborted.catch(() => {})
  const onAttemptAbort = () => {
    rejectAttempt(controller.signal.reason ?? judgeTimeoutError(timeoutMs))
  }
  const onCallerAbort = () => {
    if (!controller.signal.aborted) controller.abort(callerAbortReason(signal))
  }
  const dispatch = payload => reportJudge(onJudge, payload)

  try {
    throwIfAborted(signal)
    timer = setTimeout(() => {
      if (controller.signal.aborted) return
      timedOut = true
      controller.abort(judgeTimeoutError(timeoutMs))
    }, timeoutMs)
    controller.signal.addEventListener('abort', onAttemptAbort, { once: true })
    if (signal !== undefined) signal.addEventListener('abort', onCallerAbort, { once: true })

    const system = judgeSystemPrompt(efforts)
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: taskText }],
      source: { kind: 'user' },
    }

    throwIfAborted(signal)
    if (controller.signal.aborted) throw controller.signal.reason
    const prepared = await Promise.race([
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason
        state.attempted = true
        return llm.prepareCall({ provider, model, maxTokens: JUDGE_MAX_TOKENS }, controller.signal)
      }),
      attemptAborted,
    ])
    if (controller.signal.aborted) throw controller.signal.reason
    if (!isPlainObject(prepared) || typeof prepared.stream !== 'function' || !isPlainObject(prepared.config)) {
      return (outcome = { ok: false, reason: 'no-stream' })
    }

    const options = {
      ...prepared.config,
      messages: [message],
      system,
      tools: [],
      signal: controller.signal,
    }
    const iterator = prepared.stream(options)[Symbol.asyncIterator]()
    let answer = ''
    let finish
    try {
      while (true) {
        const step = await Promise.race([iterator.next(), attemptAborted])
        if (step.done) break
        const chunk = step.value
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          answer += chunk.text
        } else if (chunk?.type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object') {
          state.usage = chunk.usage
        } else if (chunk?.type === 'finish') {
          finish = chunk.reason
          break
        }
      }
    } finally {
      closeIterator(iterator)
    }
    clearTimeout(timer)
    timer = undefined
    throwIfAborted(signal)
    if (timedOut) return (outcome = { ok: false, reason: 'timeout' })
    if (finish === undefined) {
      return (outcome = { ok: false, reason: 'incomplete' })
    }
    if (finish?.kind !== 'stop' && finish?.kind !== 'max-tokens') {
      return (outcome = { ok: false, reason: 'invalid-finish' })
    }
    const effort = parseJudgeEffort(answer, efforts)
    if (effort === undefined) {
      return (outcome = { ok: false, reason: 'invalid-output' })
    }
    return (outcome = { ok: true, effort })
  } catch (error) {
    if (signal?.aborted) throw callerAbortReason(signal)
    if (timedOut) return (outcome = { ok: false, reason: 'timeout' })
    if (error?.code === JUDGE_TIMEOUT_CODE) {
      return (outcome = { ok: false, reason: 'timeout' })
    }
    return (outcome = { ok: false, reason: 'request-failed' })
  } finally {
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', onAttemptAbort)
    signal?.removeEventListener('abort', onCallerAbort)
    if (state.attempted) {
      const usage = state.usage
      dispatch({
        provider,
        model,
        ...(parentSessionId === undefined ? {} : { sessionId: parentSessionId }),
        ...(usage === undefined ? {} : {
          usage: usage !== null && typeof usage === 'object' ? { ...usage } : usage,
        }),
        taskId,
      })
      emitJudgeEvent(recordEvent, {
        type: 'auto.judge.used',
        revision,
        taskId,
        reason: outcomeEventReason(outcome, signal),
      })
    }
  }
}

function localDecision(task, supported, route) {
  if (supported.length === 0) {
    return {
      reason: `auto: ${route.provider}/${route.model} declares no supported reasoning efforts; using model default`,
    }
  }
  const local = localEffort(task)
  if (local === undefined) {
    return { reason: 'auto: local rule could not classify the task; using model default' }
  }
  if (!supported.includes(local)) {
    return {
      reason: `auto: local rule selected "${local}", but ${route.provider}/${route.model} supports only ${supported.join(', ')}; using model default`,
    }
  }
  return { effort: local }
}

function afterSkip(prefix, task, supported, route) {
  if (supported.length === 0) {
    return {
      reason: `${prefix}; ${route.provider}/${route.model} declares no supported reasoning efforts; using model default`,
    }
  }
  const local = localEffort(task)
  if (local === undefined) {
    return { reason: `${prefix}; local rule could not classify the task; using model default` }
  }
  if (!supported.includes(local)) {
    return {
      reason: `${prefix}; local rule selected "${local}", but ${route.provider}/${route.model} supports only ${supported.join(', ')}; using model default`,
    }
  }
  return { effort: local, reason: `${prefix}; local rule selected "${local}"` }
}

function failureDetail(reason, settings) {
  if (typeof reason !== 'string' || reason.length === 0) return 'the judge outcome is unavailable'
  // Only judge outcomes are short codes; descriptive prerequisite messages are
  // authored here and carry no task text.
  if (!JUDGE_REASON_PATTERN.test(reason)) return reason
  switch (reason) {
    case 'timeout':
      return `timed out after ${settings.timeoutMs} ms`
    case 'invalid-output':
      return 'returned an invalid effort'
    case 'no-stream':
      return 'prepareCall returned no prepared stream'
    case 'incomplete':
      return 'stream ended without a finish chunk'
    case 'invalid-finish':
      return 'finished without a usable stop reason'
    case 'request-failed':
      return 'judge request failed'
    case 'judge-failed':
      return 'the judge call failed'
    case 'judge-invalid':
      return 'the judge returned an invalid result'
    case 'judge-pending':
      return 'the judge is still pending'
    case 'closed':
      return 'the judge ledger is closed'
    case 'storage-unavailable':
      return 'the judge ledger storage is unavailable'
    case 'persistence':
      return 'the judge ledger could not persist its state'
    default:
      return 'the judge outcome is unavailable'
  }
}

function afterJudge(outcome, settings, task, supported, route) {
  if (outcome.ok) {
    if (supported.includes(outcome.effort)) return { effort: outcome.effort }
    return afterSkip(
      `auto: judged effort is not supported by ${route.provider}/${route.model} (supported: ${supported.length === 0 ? 'none' : supported.join(', ')})`,
      task,
      supported,
      route,
    )
  }
  const failure = failureDetail(outcome.reason, settings)
  if (settings.failure === 'local') return afterSkip(`auto: judge failed (${failure})`, task, supported, route)
  return { reason: `auto: judge failed (${failure}); using model default` }
}

/**
 * Resolve a dynamic-effort decision.
 *
 * @param {object} options
 * @param {object} [options.llm] - host LLM service (needs prepareCall for judge calls)
 * @param {{ provider: string, model: string }} options.route - the task's actual target route
 * @param {readonly string[]} options.supportedEfforts - target `resolveModelInfo().reasoning.efforts` ids
 * @param {unknown} options.task - task text; only a bounded, sanitized summary reaches a judge
 * @param {unknown} [options.taskId] - task identity for the bounded judge cache and ledger
 * @param {unknown} [options.parent] - parent Agent for parent-scoped caching
 * @param {unknown} [options.sessionId] - explicit parent Session id for cache scoping
 * @param {object} [options.config] - plugin config carrying `auto`
 * @param {AbortSignal} [options.signal] - caller cancellation
 * @param {unknown} [options.revision] - configuration revision recorded on ledger keys and judge events
 * @param {{ judgeOnce: (key: { taskId: unknown, revision: unknown, sessionId: unknown }, fn: () => Promise<{ ok: true, effort: string } | { ok: false, reason: string }>) => Promise<{ ok: true, effort: string } | { ok: false, reason: string }> }} [options.ledger] - optional persistent judge budget owner
 * @param {(event: { type: 'auto.judge.used' | 'auto.judge.skipped', revision?: unknown, taskId?: unknown, reason: string, at: number }) => void} [options.recordEvent] - optional diagnostics callback; receives only short codes
 * @param {(info: { provider: string, model: string, sessionId?: string, usage?: object, taskId?: unknown }) => void} [options.onJudge] - once per actual judge attempt; sessionId is for attribution only and is not sent on the judge LLM request
 * @returns {Promise<{ effort?: string, reason?: string }>}
 */
export async function resolveDynamicEffort(options) {
  if (!isPlainObject(options)) throw new TypeError('resolveDynamicEffort: options must be an object')
  const { llm, route, supportedEfforts, task, taskId, parent, sessionId, config, signal, onJudge, ledger } = options
  const revision = options.revision
  const recordEvent = typeof options.recordEvent === 'function' ? options.recordEvent : undefined
  if (!isPlainObject(route) || typeof route.provider !== 'string' || route.provider.length === 0
    || typeof route.model !== 'string' || route.model.length === 0) {
    throw new TypeError('resolveDynamicEffort: route must provide non-empty provider and model')
  }
  if (signal !== undefined) {
    if (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
      throw new TypeError('resolveDynamicEffort: signal must be an AbortSignal when supplied')
    }
    if (signal.aborted) throw callerAbortReason(signal)
  }
  const settings = normalizeAutoSettings(config?.auto)
  const supported = normalizedEfforts(supportedEfforts)
  const target = { provider: route.provider, model: route.model }
  const taskText = typeof task === 'string' ? task.trim() : ''
  const emitSkipped = reason => emitJudgeEvent(recordEvent, {
    type: 'auto.judge.skipped',
    revision,
    taskId,
    reason,
  })

  if (settings.mode === 'local') {
    emitSkipped('local-mode')
    return localDecision(task, supported, target)
  }

  const judgeRoute = resolveJudgeRoute(settings.judgeModel, target)
  const unavailable = reason => afterJudge({ ok: false, reason }, settings, task, supported, target)
  if (taskText.length === 0) {
    emitSkipped('no-task')
    return unavailable('no task text is available for model judgment')
  }
  if (supported.length === 0) {
    emitSkipped('no-efforts')
    return unavailable('target model declares no supported reasoning efforts')
  }
  if (judgeRoute === undefined) {
    emitSkipped('judge-route')
    return unavailable('judge model route is invalid or unavailable')
  }
  if (llm === null || typeof llm !== 'object' || typeof llm.prepareCall !== 'function') {
    emitSkipped('llm-unavailable')
    return unavailable('llm.prepareCall() is unavailable')
  }
  throwIfAborted(signal)

  const taskSummary = summarizeTask(taskText)
  if (taskSummary === undefined) {
    emitSkipped('no-summary')
    return unavailable('no usable task summary is available for model judgment')
  }

  const judgeSessionId = sessionIdOf(sessionId, parent)
  const taskKey = typeof taskId === 'string' && taskId.length > 0
    ? `${parentScope(parent, judgeSessionId)}\u0000${taskId}`
    : undefined

  const ledgerReady = ledger !== null
    && (typeof ledger === 'object' || typeof ledger === 'function')
    && typeof ledger.judgeOnce === 'function'
  if (ledgerReady) {
    let invoked = false
    const runJudge = async () => {
      invoked = true
      return await judgeAttempt({
        llm,
        route: judgeRoute,
        taskText: taskSummary,
        efforts: supported,
        timeoutMs: settings.timeoutMs,
        signal: undefined,
        onJudge,
        taskId,
        revision,
        // The ledger owns auto.judge.used/skipped while it owns the budget.
        recordEvent: undefined,
        parentSessionId: judgeSessionId,
      })
    }
    let raw
    try {
      raw = await awaitWithSignal(
        Promise.resolve().then(() => ledger.judgeOnce(
          { taskId, revision, sessionId: judgeSessionId },
          runJudge,
        )),
        signal,
      )
    } catch (error) {
      if (signal?.aborted) throw callerAbortReason(signal)
      if (isAbortError(error)) throw error
      return afterSkip('auto: judge state could not be read', task, supported, target)
    }
    if (!invoked) {
      const stored = normalizeOutcome(raw)
      if (stored === undefined) {
        return afterSkip('auto: judge returned no usable verdict', task, supported, target)
      }
      if (stored.ok) {
        return afterJudge(stored, settings, task, supported, target)
      }
      return afterSkip('auto: judge was already attempted for this task; not judging again', task, supported, target)
    }
    const outcome = normalizeOutcome(raw)
    if (outcome === undefined) {
      return afterJudge({ ok: false, reason: 'judge returned no usable verdict' }, settings, task, supported, target)
    }
    return afterJudge(outcome, settings, task, supported, target)
  }

  const runDirect = () => judgeAttempt({
    llm,
    route: judgeRoute,
    taskText: taskSummary,
    efforts: supported,
    timeoutMs: settings.timeoutMs,
    signal,
    onJudge,
    taskId,
    revision,
    recordEvent,
    parentSessionId: judgeSessionId,
  })

  if (taskKey === undefined) {
    const outcome = await runDirect()
    return afterJudge(outcome, settings, task, supported, target)
  }

  const bucket = cacheBucket(llm)
  if (bucket.pending.has(taskKey)) {
    const outcome = await awaitWithSignal(bucket.pending.get(taskKey), signal)
    emitSkipped('shared')
    return afterJudge(outcome, settings, task, supported, target)
  }
  if (bucket.outcomes.has(taskKey)) {
    const outcome = bucket.outcomes.get(taskKey)
    emitSkipped('cached')
    return afterJudge(outcome, settings, task, supported, target)
  }
  if (bucket.consumed.has(taskKey)) {
    emitSkipped('budget-used')
    return afterSkip('auto: judge was already attempted for this task; not judging again', task, supported, target)
  }
  bucket.consumed.add(taskKey)
  const attempt = runDirect()
  bucket.pending.set(taskKey, attempt)
  attempt.then(
    outcome => {
      if (bucket.pending.get(taskKey) === attempt) bucket.pending.delete(taskKey)
      rememberOutcome(bucket, taskKey, outcome)
    },
    () => {
      if (bucket.pending.get(taskKey) === attempt) bucket.pending.delete(taskKey)
    },
  ).catch(() => {})
  const outcome = await awaitWithSignal(attempt, signal)
  return afterJudge(outcome, settings, task, supported, target)
}
