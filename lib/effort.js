/**
 * Resolve the reasoning-effort selection for one delegation route.
 *
 * `resolveEffort` is a read-only preflight for the dispatcher: it validates
 * the target route and returns the complete selection to place in the child's
 * `agentOptions`. It never calls `agent.model.select()`, registers listeners,
 * writes configuration, or starts a model request.
 *
 * Modes (`route.effort`):
 *   - 'default' (also omitted or empty): model default. Selection omits
 *     `reasoningEffort`; the call config is validated without an effort but
 *     an adapter default is never pinned into the selection.
 *   - 'inherit': at request start, read the parent's resolved effective
 *     effort from its request header only when the parent's current route
 *     intent is that same resolved route, then verify the target model
 *     supports that effort. Missing parent information or an unsupported
 *     effort falls back to the child's model default and returns a `reason`.
 *     The parent's pending effort label and `maxTokens` are not copied.
 *   - any other non-empty string (including the model-native 'auto'): an
 *     explicit manual effort validated exactly. Unknown/unsupported efforts
 *     reject rather than falling back.
 *   - 'dynamic': stage-2 dynamic policy. The target model's declared
 *     `resolveModelInfo().reasoning.efforts` are the only selectable tiers.
 *     Local rules or a single judge call choose one, with the configured
 *     failure fallback; the final tier is re-validated through
 *     `resolveCallConfig`. The target provider/model never changes.
 *
 * Error distinctions:
 *   - `UNKNOWN_MODEL`: the target is absent from the model catalog (or the
 *     host reports UNKNOWN_MODEL / NO_ADAPTER).
 *   - `MODEL_CAPABILITY_UNKNOWN`: the model catalog or exact-model metadata
 *     could not establish the route's capabilities.
 *   - `UNSUPPORTED_REASONING_EFFORT`: the host rejected an explicit or
 *     inherited effort for the exact model.
 *   - `EFFORT_NOT_APPLIED`: `resolveCallConfig` accepted but changed an
 *     explicit effort.
 *   - Caller cancellation propagates the signal's reason (or an AbortError-like
 *     error with code `EFFORT_ABORTED`).
 */
import { acquireCatalogCheck } from './select-route.js'
import { localEffort, resolveDynamicEffort } from './auto.js'

const MODE_DEFAULT = 'default'
const MODE_INHERIT = 'inherit'
const MODE_DYNAMIC = 'dynamic'

const NOT_FOUND_CODES = new Set(['UNKNOWN_MODEL', 'NO_ADAPTER'])

function errorMessage(error) {
  if (error === null || typeof error !== 'object') return String(error)
  const code = typeof error.code === 'string' && error.code.length > 0 ? `${error.code}: ` : ''
  return typeof error.message === 'string' ? `${code}${error.message}` : String(error)
}

function effortError(code, message, cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function callerAbortReason(signal) {
  if (signal !== undefined && signal.reason !== undefined) return signal.reason
  const error = new Error('resolveEffort: effort resolution was aborted')
  error.name = 'AbortError'
  error.code = 'EFFORT_ABORTED'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw callerAbortReason(signal)
}

/** Await one operation while letting the caller's signal interrupt a pending host promise. */
async function awaitAbortable(promise, signal) {
  if (signal === undefined) return await promise
  if (signal.aborted) throw callerAbortReason(signal)
  let rejectAbort
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject
  })
  abortPromise.catch(() => {})
  const onAbort = () => {
    rejectAbort(callerAbortReason(signal))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function unknownModel(provider, model, cause) {
  return effortError(
    'UNKNOWN_MODEL',
    `resolveEffort: ${provider}/${model} is not in the model catalog`,
    cause,
  )
}

function capabilityUnknown(provider, model, cause) {
  return effortError(
    'MODEL_CAPABILITY_UNKNOWN',
    `resolveEffort: unable to determine the capabilities of ${provider}/${model}`
      + `${cause === undefined ? '' : ` (${errorMessage(cause)})`}`,
    cause,
  )
}

/** Preserve a host rejection where it is already actionable; otherwise classify it. */
function rethrowHostError(error, provider, model, signal, allowUnsupported) {
  if (signal?.aborted) throw callerAbortReason(signal)
  if (error?.code === 'ABORTED') throw error
  if (NOT_FOUND_CODES.has(error?.code)) throw unknownModel(provider, model, error)
  if (allowUnsupported && error?.code === 'UNSUPPORTED_REASONING_EFFORT') throw error
  throw capabilityUnknown(provider, model, error)
}

function normalizeRoute(route) {
  if (route === null || typeof route !== 'object' || Array.isArray(route)) {
    throw new TypeError('resolveEffort: route must be an object with provider, model and effort')
  }
  const { provider, model, effort } = route
  if (typeof provider !== 'string' || provider.length === 0) {
    throw new TypeError('resolveEffort: route.provider must be a non-empty string')
  }
  if (typeof model !== 'string' || model.length === 0) {
    throw new TypeError('resolveEffort: route.model must be a non-empty string')
  }
  if (effort !== undefined && typeof effort !== 'string') {
    throw new TypeError('resolveEffort: route.effort must be a string when supplied')
  }
  return {
    provider,
    model,
    mode: effort === undefined || effort === '' ? MODE_DEFAULT : effort,
  }
}

function selectionOf(provider, model, reasoningEffort) {
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

async function ensureCatalog(llm, provider, model, signal) {
  throwIfAborted(signal)
  const catalogCheck = acquireCatalogCheck(llm, provider, model)
  let inCatalog
  try {
    inCatalog = await awaitAbortable(catalogCheck.promise, signal)
  } catch (error) {
    rethrowHostError(error, provider, model, signal, false)
  } finally {
    catalogCheck.release()
  }
  throwIfAborted(signal)
  if (inCatalog !== true) throw unknownModel(provider, model)
}

/**
 * Validate one exact route (and optional effort) through resolveCallConfig.
 * Returns the host's resolved config; only its validity matters here.
 */
async function resolveConfig(llm, provider, model, effort, signal) {
  throwIfAborted(signal)
  const config = selectionOf(provider, model, effort)
  let resolved
  try {
    resolved = await awaitAbortable(llm.resolveCallConfig(config, signal), signal)
  } catch (error) {
    rethrowHostError(error, provider, model, signal, true)
  }
  throwIfAborted(signal)
  if (resolved === null || typeof resolved !== 'object') {
    throw capabilityUnknown(provider, model, new Error('resolveCallConfig returned no call config'))
  }
  if (resolved.provider !== provider || resolved.model !== model) {
    throw capabilityUnknown(
      provider,
      model,
      new Error(`resolveCallConfig changed the route to ${String(resolved.provider)}/${String(resolved.model)}`),
    )
  }
  if (effort !== undefined && resolved.reasoningEffort !== effort) {
    throw effortError(
      'EFFORT_NOT_APPLIED',
      `resolveEffort: resolveCallConfig did not preserve reasoningEffort "${effort}" for ${provider}/${model}`
        + ` (got ${resolved.reasoningEffort === undefined ? 'none' : JSON.stringify(resolved.reasoningEffort)})`,
    )
  }
  return resolved
}

/** Read the target model's declared reasoning effort ids for dynamic Auto. */
async function readSupportedEfforts(llm, provider, model, signal) {
  if (typeof llm.resolveModelInfo !== 'function') {
    throw capabilityUnknown(provider, model, new Error('resolveModelInfo() is unavailable'))
  }
  throwIfAborted(signal)
  let info
  try {
    info = await awaitAbortable(llm.resolveModelInfo(provider, model, signal), signal)
  } catch (error) {
    rethrowHostError(error, provider, model, signal, false)
  }
  throwIfAborted(signal)
  const supported = []
  const seen = new Set()
  const raw = info?.reasoning?.efforts
  if (Array.isArray(raw)) {
    for (const tier of raw) {
      const id = tier?.id
      if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
      seen.add(id)
      supported.push(id)
    }
  }
  return supported
}

/**
 * Read the parent's resolved effort only when its resolved request route and
 * its current route intent are the same. The intent's effort label is ignored:
 * the request header's config is the already-resolved effective value.
 */
function parentResolvedEffort(parent) {
  if (parent === null || typeof parent !== 'object') return { missing: 'parent is unavailable' }
  let header
  try {
    header = typeof parent.session?.requestHeader === 'function'
      ? parent.session.requestHeader()
      : undefined
  } catch (error) {
    return { missing: `parent request header could not be read (${errorMessage(error)})` }
  }
  const config = header?.config
  if (config === null || typeof config !== 'object'
    || typeof config.provider !== 'string' || config.provider.length === 0
    || typeof config.model !== 'string' || config.model.length === 0) {
    return { missing: 'parent has no resolved request route' }
  }
  if (typeof config.reasoningEffort !== 'string' || config.reasoningEffort.length === 0) {
    return { missing: 'parent has no resolved reasoning effort' }
  }
  let intent
  try {
    intent = typeof parent.model?.current === 'function' ? parent.model.current() : undefined
  } catch (error) {
    return { missing: `parent current route could not be read (${errorMessage(error)})` }
  }
  if (intent === null || typeof intent !== 'object'
    || typeof intent.provider !== 'string' || intent.provider.length === 0
    || typeof intent.model !== 'string' || intent.model.length === 0) {
    return { missing: 'parent current route is unavailable' }
  }
  if (intent.provider !== config.provider || intent.model !== config.model) {
    return {
      missing: `parent current route ${intent.provider}/${intent.model} differs from its resolved request route ${config.provider}/${config.model}`,
    }
  }
  return { effort: config.reasoningEffort }
}

/**
 * Validate a route and resolve the child's effort selection.
 *
 * @param {object} options
 * @param {object} options.llm - host LLM service (`isModelInCatalog`, `resolveCallConfig`)
 * @param {{ provider: string, model: string, effort?: string }} options.route - target route and configured effort mode
 * @param {object | undefined} [options.parent] - real parent Agent, read only for `inherit`
 * @param {AbortSignal} [options.signal] - optional cancellation
 * @param {unknown} [options.task] - task text for dynamic effort
 * @param {unknown} [options.config] - plugin config carrying `auto` for dynamic effort
 * @param {boolean} [options.includeDecisionCode] - include the bounded Auto decision code
 * @param {unknown} [options.taskId] - task identity for dynamic judge caching
 * @param {string} [options.sessionId] - optional parent Session id for dynamic judge cache scoping
 * @param {unknown} [options.revision] - configuration revision forwarded to dynamic judgement
 * @param {object} [options.ledger] - optional judge budget owner forwarded to dynamic judgement
 * @param {Function} [options.recordEvent] - optional diagnostics callback forwarded to dynamic judgement
 * @param {(info: { provider: string, model: string, usage?: object, taskId?: unknown }) => void} [options.onJudge] - optional judge usage callback
 * @param {{ previousEffort?: string, previousSummary?: string, taskCard?: string }} [options.autoContext] - optional cross-turn context; only dynamic mode reads it
 * @returns {Promise<{ selection: { provider: string, model: string, reasoningEffort?: string }, reason?: string }>}
 */
export async function resolveEffort(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('resolveEffort: options must be an object')
  }
  const {
    llm, route, parent, signal, task, config, taskId, sessionId, onJudge, ledger, recordEvent, revision,
    autoContext, includeDecisionCode,
  } = options
  if (llm === null || typeof llm !== 'object'
    || typeof llm.isModelInCatalog !== 'function' || typeof llm.resolveCallConfig !== 'function') {
    throw new TypeError('resolveEffort: llm.isModelInCatalog() and llm.resolveCallConfig() are required')
  }
  const target = normalizeRoute(route)
  if (signal !== undefined) {
    if (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
      throw new TypeError('resolveEffort: signal must be an AbortSignal when supplied')
    }
    if (signal.aborted) throw callerAbortReason(signal)
  }

  await ensureCatalog(llm, target.provider, target.model, signal)

  if (target.mode === MODE_DYNAMIC) {
    const supported = await readSupportedEfforts(llm, target.provider, target.model, signal)
    const decision = await resolveDynamicEffort({
      llm,
      route: { provider: target.provider, model: target.model },
      supportedEfforts: supported,
      task,
      taskId,
      parent,
      sessionId,
      config,
      signal,
      onJudge,
      ledger,
      recordEvent,
      revision,
      autoContext,
      includeDecisionCode,
    })
    const effort = typeof decision?.effort === 'string' && decision.effort.length > 0
      ? decision.effort
      : undefined
    const reason = typeof decision?.reason === 'string' && decision.reason.length > 0
      ? { reason: decision.reason }
      : {}
    if (includeDecisionCode === true) reason.reasonCode = decision?.reasonCode
    if (effort === undefined) {
      await resolveConfig(llm, target.provider, target.model, undefined, signal)
      return { selection: selectionOf(target.provider, target.model), ...reason }
    }
    try {
      await resolveConfig(llm, target.provider, target.model, effort, signal)
      return { selection: selectionOf(target.provider, target.model, effort), ...reason }
    } catch (error) {
      if (signal?.aborted || (error?.code !== 'UNSUPPORTED_REASONING_EFFORT' && error?.code !== 'EFFORT_NOT_APPLIED')) throw error
    }
    // The host rejected the chosen tier on this exact target: revalidate
    // through the local rule once, then fall back to the model default.
    const local = localEffort(task, autoContext)
    const fallbackPrefix = `auto: selected effort is not supported by ${target.provider}/${target.model}`
    if (typeof local === 'string' && local !== effort && supported.includes(local)) {
      try {
        await resolveConfig(llm, target.provider, target.model, local, signal)
        return {
          selection: selectionOf(target.provider, target.model, local),
          reason: `${fallbackPrefix}; local rule selected "${local}"`,
          ...(includeDecisionCode === true ? { reasonCode: 'target-rejected' } : {}),
        }
      } catch (error) {
        if (signal?.aborted || (error?.code !== 'UNSUPPORTED_REASONING_EFFORT' && error?.code !== 'EFFORT_NOT_APPLIED')) throw error
      }
    }
    await resolveConfig(llm, target.provider, target.model, undefined, signal)
    return {
      selection: selectionOf(target.provider, target.model),
      reason: `${fallbackPrefix}; using model default`,
      ...(includeDecisionCode === true ? { reasonCode: 'target-rejected' } : {}),
    }
  }

  if (target.mode === MODE_DEFAULT) {
    await resolveConfig(llm, target.provider, target.model, undefined, signal)
    return { selection: selectionOf(target.provider, target.model) }
  }

  if (target.mode === MODE_INHERIT) {
    const inherited = parentResolvedEffort(parent)
    if (inherited.missing !== undefined) {
      await resolveConfig(llm, target.provider, target.model, undefined, signal)
      return {
        selection: selectionOf(target.provider, target.model),
        reason: `inherit: ${inherited.missing}; using the child model default`,
      }
    }
    try {
      await resolveConfig(llm, target.provider, target.model, inherited.effort, signal)
      return { selection: selectionOf(target.provider, target.model, inherited.effort) }
    } catch (error) {
      if (signal?.aborted || (error?.code !== 'UNSUPPORTED_REASONING_EFFORT' && error?.code !== 'EFFORT_NOT_APPLIED')) throw error
      await resolveConfig(llm, target.provider, target.model, undefined, signal)
      return {
        selection: selectionOf(target.provider, target.model),
        reason: `inherit: parent reasoning effort "${inherited.effort}" is not supported by ${target.provider}/${target.model}; using the child model default`,
      }
    }
  }

  // Any other non-empty string is a manual effort, including native 'auto'.
  await resolveConfig(llm, target.provider, target.model, target.mode, signal)
  return { selection: selectionOf(target.provider, target.model, target.mode) }
}
