import { probeJudgeEffort, resolveJudgeRoute } from './auto.js'
import { serviceOf } from './ptc-surface.js'
import { isPlainObject, temperatureOf } from './runtime-contract.js'
import { isSameOriginWrite } from './session-settings.js'

export const MODEL_CHECK_PATH = '/api/dsh-auto-slim/model-check'
const MAX_BODY = 48 * 1024
const MAX_TARGETS = 32
const MODEL_TIMEOUT_MS = 10_000
const RUN_TIMEOUT_MS = 55_000
const PARALLEL = 3
const POLICY = new Set(['default', 'follow', 'inherit', 'dynamic'])
const TARGET_ID = /^(?:main|synthesis|main-synthesis|seat-(?:alpha|beta|gamma|delta|epsilon)|(?:explorer|oracle|designer|fixer|observer|librarian)(?:-[1-3])?)$/
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS })
const failed = code => ({ status: 'failed', code })
const skipped = code => ({ status: 'skipped', code })
const ok = extra => ({ status: 'passed', ...extra })

function safeText(value, max = 256) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value)
}
function exactKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
function routeOf(value) {
  return safeText(value?.provider) && safeText(value?.model) ? { provider: value.provider, model: value.model } : undefined
}
function validFixedRoute(value) {
  return (exactKeys(value, ['provider', 'model']) || (exactKeys(value, ['provider', 'model', 'temperature'])
    && temperatureOf(value.temperature) !== undefined)) && !!routeOf(value)
}
function readPlan(value) {
  if (!exactKeys(value, ['targets', 'auto']) || !Array.isArray(value.targets)
    || value.targets.length < 1 || value.targets.length > MAX_TARGETS) return undefined
  const ids = new Set()
  for (const target of value.targets) {
    if (!exactKeys(target, ['id', 'route', 'effort']) || typeof target.id !== 'string' || !TARGET_ID.test(target.id)
      || ids.has(target.id) || !safeText(target.effort, 64)) return undefined
    if (target.route !== 'inherit' && target.route !== null
      && !validFixedRoute(target.route)) return undefined
    ids.add(target.id)
  }
  if (!ids.has('main')) return undefined
  const auto = value.auto
  if (auto !== null && (!exactKeys(auto, ['judgeModel', 'timeoutMs']) || !Number.isInteger(auto.timeoutMs)
    || auto.timeoutMs < 100 || auto.timeoutMs > 60_000 || (auto.judgeModel !== null
      && !(safeText(auto.judgeModel) || validFixedRoute(auto.judgeModel))))) return undefined
  return value
}

// Await host APIs even when they don't accept a signal. Late results cannot dispatch a stream.
function abortable(signal, operation) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void Promise.resolve().then(() => { signal.throwIfAborted(); return operation() }).then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) },
    )
  })
}
function errorResult(error, signal) {
  if (signal.aborted && signal.reason?.name !== 'TimeoutError') return skipped('cancelled')
  if (error?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') return failed('timeout')
  switch (error?.code) {
    case 'UNKNOWN_MODEL': case 'NO_ADAPTER': return failed('modelUnavailable')
    case 'UNSUPPORTED_REASONING_EFFORT': return failed('effortUnsupported')
    default: return failed('requestFailed')
  }
}
function cached(map, key, operation) {
  if (!map.has(key)) map.set(key, operation())
  return map.get(key)
}

async function probeModel(llm, route, effort, temperature, signal) {
  let iterator
  try {
    const prepared = await abortable(signal, () => llm.prepareCall({ ...route, maxTokens: 256,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      ...(temperature === undefined ? {} : { temperature }),
    }, signal))
    const config = prepared?.config
    if (config?.provider !== route.provider || config?.model !== route.model
      || (effort !== undefined && config.reasoningEffort !== effort)
      || (temperature !== undefined && config.temperature !== temperature)) return failed('selectionMismatch')
    signal.throwIfAborted()
    iterator = prepared.stream({ ...config, messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with the word OK.' }] }],
      tools: [], signal })[Symbol.asyncIterator]()
    let text = false
    while (true) {
      const { done, value } = await abortable(signal, () => iterator.next())
      if (done) return failed('invalidReply')
      if (value?.type === 'text-delta' && typeof value.text === 'string' && value.text.trim()) text = true
      if (value?.type !== 'finish') continue
      const reason = value.reason
      if (reason?.kind === 'error') return errorResult(reason.failure, signal)
      if (reason?.kind !== 'stop' && reason?.kind !== 'max-tokens') return failed('requestFailed')
      return text ? ok(safeText(config.reasoningEffort, 64) ? { effort: config.reasoningEffort } : {}) : failed('invalidReply')
    }
  } catch (error) {
    return errorResult(error, signal)
  } finally {
    try { void Promise.resolve(iterator?.return?.()).catch(() => {}) } catch { /* Adapter cleanup is best effort. */ }
  }
}

// The second sample shares the original route deadline. A failed or timed-out
// sample does not erase a successful availability check or count as a latency.
async function sampleModel(llm, route, effort, temperature, signal, now) {
  const started = now()
  const result = await probeModel(llm, route, effort, temperature, signal)
  if (result.status !== 'passed') return result
  let sum = now() - started
  let latencySamples = 1
  if (!signal.aborted) {
    const nextStarted = now()
    const next = await probeModel(llm, route, effort, temperature, signal)
    if (next.status === 'passed') {
      sum += now() - nextStarted
      latencySamples += 1
    }
  }
  return { ...result, averageLatencyMs: Math.round(sum / latencySamples), latencySamples }
}

/** Exercise actual model streams and the production judge, without sessions or storage writes. */
export async function runModelChecks({ llm, defaultSelection, plan, signal, now = () => performance.now() }) {
  const { targets, auto } = plan
  const defaultRoute = routeOf(defaultSelection)
  const main = targets.find(row => row.id === 'main')
  const manualEffort = effort => POLICY.has(effort) ? undefined : effort
  const mainEffort = main?.effort === 'follow' ? defaultSelection?.reasoningEffort : manualEffort(main?.effort)
  const memberships = new Map(), metadata = new Map(), streams = new Map(), judgements = new Map()
  const routeKey = route => JSON.stringify([route.provider, route.model])
  const hasModel = route => cached(memberships, routeKey(route), () => abortable(
    AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]), () => llm.isModelInCatalog(route.provider, route.model)))
  const infoOf = route => cached(metadata, routeKey(route), () => {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)])
    return abortable(limit, () => llm.resolveModelInfo(route.provider, route.model, limit))
  })
  async function effectiveEffort(target, route) {
    if (target.id === 'main') return mainEffort
    if (target.effort !== 'inherit') return manualEffort(target.effort)
    if (!defaultRoute) return undefined
    if (target.id === 'main-synthesis') return mainEffort
    const limit = AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)])
    try {
      const baseline = await cached(metadata, 'default-effort', () => abortable(limit, () => llm.resolveCallConfig({ ...defaultRoute,
        ...(mainEffort === undefined ? {} : { reasoningEffort: mainEffort }),
      }, limit)))
      if (baseline?.provider !== defaultRoute.provider || baseline?.model !== defaultRoute.model
        || !safeText(baseline.reasoningEffort, 64)) return undefined
      const resolved = await abortable(limit, () => llm.resolveCallConfig({ ...route, reasoningEffort: baseline.reasoningEffort }, limit))
      if (resolved?.provider === route.provider && resolved?.model === route.model
        && resolved.reasoningEffort === baseline.reasoningEffort) return baseline.reasoningEffort
    } catch (error) {
      if (error?.code !== 'UNSUPPORTED_REASONING_EFFORT') throw error
    }
    return undefined
  }
  async function checkJudge(targetRoute) {
    if (auto === null) return skipped('localRules')
    const judgeRoute = auto.judgeModel === null ? undefined : resolveJudgeRoute(auto.judgeModel, targetRoute)
    if (!judgeRoute) return failed('incompleteConfiguration')
    const label = result => ({ ...result, ...routeOf(judgeRoute) })
    try {
      const info = await infoOf(targetRoute)
      const efforts = [...new Set((Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [])
        .map(item => item?.id).filter(id => safeText(id, 64)))].slice(0, 32)
      if (!efforts.length) return label(skipped('noEffortLevels'))
      if (await hasModel(judgeRoute) !== true) return label(failed('modelUnavailable'))
      const verdict = await cached(judgements, JSON.stringify([routeKey(judgeRoute), judgeRoute.temperature, efforts]), () => probeJudgeEffort({
        llm, route: judgeRoute, efforts, timeoutMs: auto.timeoutMs, signal,
      }))
      if (!verdict.ok) return label(failed(verdict.reason === 'selection-mismatch' ? 'selectionMismatch' : verdict.reason === 'timeout' ? 'timeout'
        : /^(?:invalid-output|invalid-finish|incomplete)$/.test(verdict.reason) ? 'invalidJudgement' : 'requestFailed'))
      const limit = AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)])
      const resolved = await abortable(limit, () => llm.resolveCallConfig({ ...targetRoute, reasoningEffort: verdict.effort }, limit))
      return label(resolved?.provider === targetRoute.provider && resolved?.model === targetRoute.model
        && resolved.reasoningEffort === verdict.effort ? ok({ effort: verdict.effort }) : failed('selectionMismatch'))
    } catch (error) {
      return label(errorResult(error, signal))
    }
  }
  const needsJudge = id => id === 'main' && auto !== null && !targets.some(target => target.effort === 'dynamic')
  const rows = targets.map(({ id, route, effort }) => ({ id,
    ...(route === 'inherit' ? defaultRoute : routeOf(route)), modelCheck: skipped('notRun'),
    ...(effort === 'dynamic' || needsJudge(id) ? { judge: skipped(auto === null ? 'localRules' : 'notRun') } : {}),
  }))
  let cursor = 0
  async function work() {
    while (!signal.aborted && cursor < rows.length) {
      const index = cursor++
      const row = rows[index], target = targets[index], route = routeOf(row)
      if (!route) {
        row.modelCheck = target.route === 'inherit' ? skipped('defaultUnavailable') : failed('incompleteConfiguration')
        continue
      }
      let catalogued = false
      try {
        catalogued = await hasModel(route) === true
        if (!catalogued) row.modelCheck = failed('modelUnavailable')
        else {
          const effort = await effectiveEffort(target, route)
          const temperature = target.route?.temperature
          row.modelCheck = await cached(streams, JSON.stringify([routeKey(route), effort, temperature]), () => sampleModel(llm, route, effort, temperature,
            AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]), now))
        }
      } catch (error) {
        row.modelCheck = errorResult(error, signal)
      }
      if (catalogued && row.judge && !signal.aborted) row.judge = await checkJudge(route)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, rows.length) }, work))
  return { rows, interrupted: signal.aborted }
}

export function createModelCheckHandler(ctx) {
  const lifetime = new AbortController()
  let active = false
  async function handle(request) {
    const url = new URL(request.url)
    if (url.pathname !== MODEL_CHECK_PATH) return json({ error: 'notFound' }, 404)
    if (request.method !== 'POST') return json({ error: 'methodNotAllowed' }, 405)
    if (!isSameOriginWrite(request, url)) return json({ error: 'forbidden' }, 403)
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return json({ error: 'invalidRequest' }, 415)
    if (Number(request.headers.get('content-length')) > MAX_BODY) return json({ error: 'invalidRequest' }, 413)
    if (lifetime.signal.aborted) return json({ error: 'unavailable' }, 503)
    let plan
    try {
      const body = await request.text()
      if (Buffer.byteLength(body, 'utf8') > MAX_BODY) return json({ error: 'invalidRequest' }, 413)
      plan = readPlan(JSON.parse(body))
    } catch { /* Malformed bodies never reach the model service. */ }
    if (!plan) return json({ error: 'invalidRequest' }, 400)
    if (active) return json({ error: 'busy' }, 409)
    const signal = AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)])
    if (signal.aborted) return json({ error: 'cancelled' }, 409)
    active = true
    try {
      const llm = serviceOf(ctx, 'llm')
      if (!llm || typeof llm.prepareCall !== 'function') return json({ error: 'unavailable' }, 503)
      let defaultSelection
      try { defaultSelection = serviceOf(ctx, 'agentDefaultModel')?.currentSelection() } catch { /* Fixed routes can still be tested. */ }
      return json(await runModelChecks({ llm, defaultSelection, plan, signal }))
    } catch {
      return json({ error: 'unavailable' }, 503)
    } finally {
      active = false
    }
  }
  return { handle, dispose: () => lifetime.abort() }
}

export function mountModelCheckApi(connection, ctx) {
  const { handle, dispose } = createModelCheckHandler(ctx)
  const unregister = connection.fetch.register({ path: MODEL_CHECK_PATH, methods: ['POST'], requestBody: 'buffered', fetch: handle })
  return () => { dispose(); unregister() }
}