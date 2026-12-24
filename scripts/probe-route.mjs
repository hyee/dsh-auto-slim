/**
 * Probe real model routing through a booted DSH 0.3.0-rc.4 profile.
 *
 * `probeRoute(ctx, hostRequire)` runs inside the isolated smoke child after
 * `runProfile()` returns the real host context. It creates one real Session
 * and Agent, registers an in-memory mock LLM adapter for a private provider,
 * and keeps every model call local: an outermost `llm/stream` guard admits
 * only this probe's marked, tool-free Agent requests.
 *
 * Four turns compare model/selection, request/header, llm/stream evidence,
 * the Session log, and the mock adapter's request:
 *
 *   1. probe-a@low   2. probe-a@high
 *   3. probe-b (omitted effort, adapter default medium)
 *   4. probe-b@max (same model, explicit maximum)
 *
 * `selectRoute()` must then reject probe-a@max without evidence, selection
 * event, request, or adapter side effects. Finally, real-Agent concurrency is
 * checked without installing an `agent/request` listener:
 *
 *   - A manual `agent.model.select()` during `selectRoute()` validation makes
 *     the old validation reject `SELECTION_STALE`, leaves the manual value in
 *     force, and produces no adapter request.
 *   - An ABA manual selection (away and back to the same route) must still
 *     reject the paused validation through the Session event before release.
 *   - A manual selection after a step fixed its route does not rewrite that
 *     step and takes effect on the next step.
 *
 * The coordinator under test is the loaded plugin's own exported
 * `selectRoute()`, read from its loader entry, so this probe calls the same
 * module instance that registers the `auto-slim/evidence` observers.
 * The stage-4 default mainEffort is dynamic; the probe forces `follow` for
 * its fixed-route turns and restores the caller's value in finally.
 *
 * The returned JSON report carries `pass`, `failures`, and per-phase evidence.
 */
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'probe-local'
const MODEL_A = 'probe-a'
const MODEL_B = 'probe-b'
const MODELS = {
  [MODEL_A]: { name: 'Probe A', efforts: ['low', 'high'], defaultEffort: 'low' },
  [MODEL_B]: { name: 'Probe B', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
}
const TURNS = [
  ['explicit-low', MODEL_A, 'low', 'low'],
  ['explicit-high', MODEL_A, 'high', 'high'],
  ['switch-model-omit-effort', MODEL_B, undefined, 'medium'],
  ['same-model-explicit-max', MODEL_B, 'max', 'max'],
].map(([label, model, reasoningEffort, effectiveEffort]) => ({
  label,
  selection: { provider: MOCK_PROVIDER, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
  effective: { provider: MOCK_PROVIDER, model, reasoningEffort: effectiveEffort },
}))
const TURN_TIMEOUT_MS = 10_000
const RACE_TIMEOUT_MS = 10_000
const CREATE_TIMEOUT_MS = 15_000
const DISPOSE_TIMEOUT_MS = 5_000
const MAX_BLOCKED_SAMPLES = 5
const GUARD_CHECK_PROVIDER = 'probe-guard-check'
const GUARD_CHECK_MODEL = 'probe-guard-check-model'
// The shared auto-slim/evidence channel also carries entry.* diagnostics (for
// example an unbound entry.surface while a request header is assembled). The
// probe asserts only these route facts, so keep just those records in
// emission order; their count and timing are what the route checks inspect.
const ROUTE_EVIDENCE_EVENTS = new Set(['model/selection', 'request/header', 'llm/stream'])

function errorMessage(error) {
  if (error === null || typeof error !== 'object') return String(error)
  const code = typeof error.code === 'string' && error.code.length > 0 ? `${error.code}: ` : ''
  return typeof error.message === 'string' ? `${code}${error.message}` : String(error)
}

/** Keep only the public route fields a route source can supply. */
function projectRoute(source) {
  if (source === null || typeof source !== 'object') return undefined
  const { provider, model, reasoningEffort } = source
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return {
    provider,
    model,
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
  }
}

function sameRoute(actual, expected) {
  return actual !== undefined
    && expected !== undefined
    && actual.provider === expected.provider
    && actual.model === expected.model
    && actual.reasoningEffort === expected.reasoningEffort
}

function formatRoute(route) {
  if (route === undefined) return 'unavailable'
  return `${route.provider}/${route.model}@${route.reasoningEffort ?? '(omitted)'}`
}

function countType(events, type) {
  return events.filter(event => event.type === type).length
}

function serviceOf(ctx, name) {
  const viaGet = typeof ctx.get === 'function' ? ctx.get(name) : undefined
  return viaGet ?? ctx[name]
}

async function withTimeout(promise, milliseconds, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds} ms`)), milliseconds)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Hold the mock adapter's stream open, keeping one step in flight. */
function createStreamGate() {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  return {
    entered: entered.promise,
    awaitRelease: resume.promise,
    markEntered: entered.resolve,
    release: resume.resolve,
  }
}

/**
 * Pause `selectRoute()` inside its own `resolveCallConfig()` call. The wrapper
 * drops the validation signal: after release the old candidate would succeed
 * on its own, so only the stale-selection check can reject it.
 */
function pausableLlm(llm) {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  return {
    entered: entered.promise,
    resume: resume.resolve,
    llm: {
      isModelInCatalog: (provider, model) => llm.isModelInCatalog(provider, model),
      resolveCallConfig: async (config) => {
        entered.resolve()
        await resume.promise
        return llm.resolveCallConfig(config)
      },
    },
  }
}

/** A terminal failure stream: the request never reaches an adapter or network. */
function blockedStream(reason, options) {
  const provider = typeof options?.provider === 'string' ? options.provider : 'unknown'
  const model = typeof options?.model === 'string' ? options.model : 'unknown'
  return (async function* blocked() {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { code: 'PROBE_BLOCKED', message: `probe-route blocked ${reason} (${provider}/${model})` },
      },
    }
  })()
}

function createMockAdapter(LlmAdapter, calls, gateQueue) {
  return new (class ProbeAdapter extends LlmAdapter {
    async listModels(provider) {
      return Object.entries(MODELS).map(([id, spec]) => ({
        provider,
        id,
        name: spec.name,
        description: 'probe-route in-memory mock',
      }))
    }

    async resolveModel(provider, model) {
      const spec = MODELS[model]
      if (spec === undefined) {
        throw new Error(`probe-route mock adapter has no model "${model}" for provider "${provider}"`)
      }
      return {
        provider,
        id: model,
        name: spec.name,
        context: { contextWindow: 131072 },
        reasoning: {
          efforts: spec.efforts.map(effort => ({ id: effort, name: effort })),
          defaultEffort: spec.defaultEffort,
        },
      }
    }

    async *stream(options) {
      const route = projectRoute(options) ?? {
        provider: typeof options?.provider === 'string' ? options.provider : 'unknown',
        model: typeof options?.model === 'string' ? options.model : 'unknown',
      }
      calls.push({
        ...route,
        ...(typeof options?.sessionId === 'string' ? { sessionId: options.sessionId } : {}),
        ...(typeof options?.purpose === 'string' ? { purpose: options.purpose } : {}),
      })
      if (options?.provider !== MOCK_PROVIDER) {
        throw new Error(`probe-route mock adapter received non-local provider "${String(options?.provider)}"`)
      }
      const gate = gateQueue.shift()
      if (gate !== undefined) {
        gate.markEntered()
        await gate.awaitRelease
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

export async function probeRoute(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('probeRoute: ctx must be a Cordis context exposing on()')
  }
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') {
    throw new TypeError('probeRoute: hostRequire must be a Node require() bound to the host')
  }
  if (ctx.loader === undefined || ctx.loader === null || typeof ctx.loader.entries !== 'function') {
    throw new TypeError('probeRoute: ctx.loader.entries() is required to read the loaded auto-slim plugin')
  }
  // Take the coordinator from the same loaded module that owns the observers;
  // a second import of lib/select-route.js would be a different module instance.
  const pluginEntry = [...ctx.loader.entries()].find(entry => entry.options?.id === 'auto-slim')
  const selectRoute = pluginEntry?.moduleNamespace?.selectRoute
  if (typeof selectRoute !== 'function') {
    throw new TypeError('probeRoute: the loaded auto-slim plugin must export selectRoute()')
  }

  const failures = []
  const check = (condition, message) => {
    if (!condition) failures.push(message)
    return condition
  }
  const calls = []
  const evidence = []
  const turns = []
  const blocked = { nonLocal: 0, other: 0, samples: [] }
  const gates = []
  const gateQueue = []
  let hostVersions = {}
  let sessionId
  let titlePinned = false
  let preflight = { catalog: {}, resolved: [] }
  let guardCheck = null
  let unsupportedMax = null
  let selectionRace = null
  let abaSelection = null
  let stepSelection = null
  let agentHandle
  let offEvidence
  let offGuard
  let disposeAdapter
  let configStore
  let initialMainEffort
  let configChanged = false
  const configGuard = { initialMainEffort: null, forcedMainEffort: null, restoredMainEffort: null, restored: false }

  try {
    hostVersions = { dsh: hostRequire('@deepseek-ai/dsh/package.json').version, dshLlm: hostRequire('@deepseek-ai/dsh-llm/package.json').version }
    check(hostVersions.dsh === HOST_VERSION, `expected @deepseek-ai/dsh@${HOST_VERSION}, found ${hostVersions.dsh}`)
    check(hostVersions.dshLlm === HOST_VERSION, `expected @deepseek-ai/dsh-llm@${HOST_VERSION}, found ${hostVersions.dshLlm}`)

    const llmModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    const { LlmAdapter, createUserMessage, isAgentLoopRequest } = llmModule
    if (typeof LlmAdapter !== 'function' || typeof createUserMessage !== 'function') {
      throw new Error('@deepseek-ai/dsh-llm does not export LlmAdapter and createUserMessage')
    }

    const llm = serviceOf(ctx, 'llm')
    const agents = serviceOf(ctx, 'agents')
    if (llm === undefined || llm === null || typeof llm.registerAdapter !== 'function') {
      throw new Error('ctx.llm with registerAdapter() is unavailable; @deepseek-ai/dsh-llm is not mounted')
    }
    if (agents === undefined || agents === null || typeof agents.create !== 'function') {
      throw new Error('ctx.agents with create() is unavailable; the Agent loop is not mounted')
    }

    // The stage-4 default mainEffort is dynamic. Keep this route probe's
    // fixed explicit/default effort assertions by forcing follow for its real
    // turns, then restore the caller's value in finally.
    const getConfigStore = pluginEntry?.moduleNamespace?.getConfigStore
    if (typeof getConfigStore !== 'function') {
      throw new Error('probeRoute: the loaded auto-slim plugin does not export getConfigStore()')
    }
    configStore = getConfigStore(pluginEntry.fiber.ctx)
    if (configStore === undefined) throw new Error('probeRoute: the loaded auto-slim plugin has no config store')
    initialMainEffort = configStore.current().mainEffort
    configGuard.initialMainEffort = initialMainEffort ?? null
    configGuard.forcedMainEffort = 'follow'
    const pluginFiberUid = pluginEntry.fiber?.uid
    await pluginEntry.update({ config: { ...configStore.current(), mainEffort: 'follow' } })
    configChanged = true
    check(configStore.current().mainEffort === 'follow',
      `probe-route: expected mainEffort follow, got ${JSON.stringify(configStore.current().mainEffort)}`)
    check(pluginEntry.fiber?.uid === pluginFiberUid, 'probe-route: mainEffort update remounted the plugin')
    check(getConfigStore(pluginEntry.fiber.ctx) === configStore, 'probe-route: mainEffort update replaced the config store')

    // Outermost guard: only this probe's tool-free main turns may reach an
    // adapter. Every real provider route and every auxiliary call is refused
    // here, before any downstream listener or provider can observe it.
    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      const marked = typeof isAgentLoopRequest === 'function' && isAgentLoopRequest(options)
      if (provider === MOCK_PROVIDER && !hasPurpose && marked) return next()
      const reason = provider !== MOCK_PROVIDER ? 'non-local provider' : hasPurpose ? 'auxiliary purpose' : 'unmarked request'
      if (provider !== MOCK_PROVIDER) blocked.nonLocal++
      else blocked.other++
      if (blocked.samples.length < MAX_BLOCKED_SAMPLES) {
        blocked.samples.push({ reason, provider: provider || null, model: typeof options?.model === 'string' ? options.model : null, purpose: hasPurpose ? options.purpose : null })
      }
      return blockedStream(reason, options)
    }, { global: true, prepend: true })

    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, gateQueue))
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined

    sessionId = `probe-route-${randomUUID()}`
    offEvidence = ctx.on('auto-slim/evidence', (record) => {
      if (record !== null && typeof record === 'object' && record.sessionId === sessionId
        && ROUTE_EVIDENCE_EVENTS.has(record.event)) {
        evidence.push({ ...record })
      }
    })

    agentHandle = await withTimeout(agents.create({ sessionId, agentOptions: { provider: MOCK_PROVIDER, model: MODEL_A }, meta: { cwd: process.cwd() } }), CREATE_TIMEOUT_MS, 'agent creation')

    const agent = agentHandle.agent
    const session = agent.session
    const userMessage = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const snapshot = () => {
      const events = session.snapshotEvents()
      return {
        current: projectRoute(agent.model.current()),
        header: projectRoute(session.requestHeader()?.config),
        evidence: evidence.length,
        calls: calls.length,
        events: events.length,
        selections: countType(events, 'model/selection'),
      }
    }
    const collect = start => ({
      records: evidence.slice(start.evidence),
      calls: calls.slice(start.calls),
      events: session.snapshotEvents().slice(start.events),
    })
    const expectRoute = (actual, expected, message) => check(sameRoute(actual, expected), `${message}: got ${formatRoute(actual)}, expected ${formatRoute(expected)}`)
    const expectCount = (actual, expected, message) => check(actual === expected, `${message}: expected ${expected}, got ${actual}`)
    const inspectEvidence = (label, records, routes) => {
      const order = routes.map(([event]) => event)
      const actual = records.map(record => record.event)
      check(actual.join(' -> ') === order.join(' -> '), `${label}: evidence expected ${order.join(' -> ')}, got ${actual.join(' -> ') || '(none)'} (${records.length})`)
      for (const [index, [event, route]] of routes.entries()) {
        const record = records[index]
        expectRoute(projectRoute(record), route, `${label}: ${event} evidence`)
        if (event !== 'model/selection') {
          check(record !== undefined && Object.hasOwn(record, 'reasoningEffort'), `${label}: ${event} evidence must carry the effective reasoningEffort`)
        }
      }
    }
    const inspectSession = (label, events, headerRoute, selectionRoute) => {
      const headers = events.filter(event => event.type === 'request/header')
      const selections = events.filter(event => event.type === 'model/selection')
      expectCount(headers.length, 1, `${label}: Session request/header events`)
      expectCount(selections.length, selectionRoute === undefined ? 0 : 1, `${label}: Session model/selection events`)
      expectCount(countType(events, 'assistant/message'), 1, `${label}: assistant/message events`)
      expectCount(countType(events, 'tool/call'), 0, `${label}: tool/call events`)
      expectRoute(projectRoute(headers[0]?.data?.header?.config), headerRoute, `${label}: Session request/header`)
      if (selectionRoute !== undefined) {
        expectRoute(projectRoute(selections[0]?.data), selectionRoute, `${label}: Session model/selection`)
      }
      return headers[0]?.data?.header
    }
    const settle = promise => promise.then(() => undefined, error => error)
    const startPausedSelection = selection => {
      const paused = pausableLlm(llm)
      return { paused, attempt: settle(selectRoute({ agent, llm: paused.llm, selection })) }
    }

    // Pin the title so the base profile does not schedule an auxiliary title
    // request. If the service is absent, no automatic title provider exists.
    const sessionTitle = serviceOf(ctx, 'sessionTitle')
    if (typeof sessionTitle?.rename === 'function') {
      try { sessionTitle.rename(session, 'probe route'); titlePinned = true } catch (error) { failures.push(`probe-route: could not pin the session title: ${errorMessage(error)}`) }
    }

    // Confirm the route contract before any turn is driven.
    for (const model of [MODEL_A, MODEL_B]) {
      try {
        preflight.catalog[model] = await llm.isModelInCatalog(MOCK_PROVIDER, model)
      } catch (error) {
        failures.push(`preflight isModelInCatalog(${model}) failed: ${errorMessage(error)}`)
      }
      check(preflight.catalog[model] === true, `isModelInCatalog("${MOCK_PROVIDER}", "${model}") should be true, got ${String(preflight.catalog[model])}`)
    }
    for (const turn of TURNS) {
      try {
        const route = projectRoute(await llm.resolveCallConfig(turn.selection))
        preflight.resolved.push({ label: turn.label, ...(route ?? {}) })
        check(sameRoute(route, turn.effective), `resolveCallConfig for ${turn.label}: expected ${formatRoute(turn.effective)}, got ${formatRoute(route)}`)
      } catch (error) {
        preflight.resolved.push({ label: turn.label, error: errorMessage(error) })
        failures.push(`resolveCallConfig for ${turn.label} failed: ${errorMessage(error)}`)
      }
    }

    for (const [index, turn] of TURNS.entries()) {
      const label = `turn ${index + 1} (${turn.label})`
      const start = snapshot()
      await selectRoute({ agent, llm, selection: turn.selection })
      agent.followup(userMessage(`probe-route turn ${index + 1} (${turn.label}). Reply with ok.`))
      await withTimeout(agent.whenIdle(), TURN_TIMEOUT_MS, label)

      const phase = collect(start)
      const selectionRecord = phase.records.find(record => record.event === 'model/selection')
      const call = phase.calls[0]
      const callRoute = projectRoute(call)
      inspectEvidence(label, phase.records, [['model/selection', turn.selection], ['request/header', turn.effective], ['llm/stream', turn.effective]])
      for (const record of phase.records) {
        check(record.sessionId === sessionId, `${label}: ${String(record.event)} evidence sessionId ${JSON.stringify(record.sessionId)} != ${JSON.stringify(sessionId)}`)
      }
      check(selectionRecord !== undefined && Object.hasOwn(selectionRecord, 'reasoningEffort') === Object.hasOwn(turn.selection, 'reasoningEffort'),
        `${label}: model/selection evidence reasoningEffort presence should match the selection`)

      const header = inspectSession(label, phase.events, turn.effective, turn.selection)
      check((header?.adapterDefaults?.reasoningEffort === true) === (turn.selection.reasoningEffort === undefined),
        `${label}: Session adapterDefaults.reasoningEffort expected ${turn.selection.reasoningEffort === undefined}, got ${header?.adapterDefaults?.reasoningEffort === true}`)

      expectCount(phase.calls.length, 1, `${label}: mock adapter calls`)
      expectRoute(callRoute, turn.effective, `${label}: mock adapter received`)
      check(call?.sessionId === sessionId, `${label}: mock adapter sessionId ${JSON.stringify(call?.sessionId)}`)
      check(call?.purpose === undefined, `${label}: mock adapter purpose ${JSON.stringify(call?.purpose)}`)

      turns.push({
        label: turn.label,
        selection: turn.selection,
        effective: turn.effective,
        adapter: callRoute ?? null,
        adapterCallCount: phase.calls.length,
        header: header === undefined ? null : { ...projectRoute(header.config), adapterDefaulted: header.adapterDefaults?.reasoningEffort === true },
        evidence: phase.records,
      })
    }

    if (turns.length === TURNS.length) {
      check(evidence.length === TURNS.length * 3,
        `expected ${TURNS.length * 3} evidence records for the probe session, got ${evidence.length}`)
    }

    const expectedOldRoute = TURNS[TURNS.length - 1].effective
    const unsupportedSelection = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'max' }
    const beforeUnsupported = snapshot()
    expectRoute(beforeUnsupported.current, expectedOldRoute, 'unsupported-max baseline current')

    const unsupportedError = await settle(selectRoute({ agent, llm, selection: unsupportedSelection }))
    const afterUnsupported = snapshot()
    unsupportedMax = {
      selection: unsupportedSelection, rejected: unsupportedError !== undefined,
      errorCode: typeof unsupportedError?.code === 'string' ? unsupportedError.code : null,
      errorMessage: unsupportedError === undefined ? null : errorMessage(unsupportedError),
      evidenceDelta: afterUnsupported.evidence - beforeUnsupported.evidence,
      adapterCallDelta: afterUnsupported.calls - beforeUnsupported.calls,
      selectionEventDelta: afterUnsupported.selections - beforeUnsupported.selections,
      current: afterUnsupported.current ?? null, header: afterUnsupported.header ?? null,
    }
    check(unsupportedMax.rejected, 'probe-a@max should be rejected, but selectRoute resolved')
    check(unsupportedMax.errorCode === 'UNSUPPORTED_REASONING_EFFORT', `probe-a@max rejection expected UNSUPPORTED_REASONING_EFFORT, got ${String(unsupportedMax.errorCode)}`)
    expectCount(unsupportedMax.evidenceDelta, 0, 'probe-a@max rejection evidence delta')
    expectCount(unsupportedMax.adapterCallDelta, 0, 'probe-a@max rejection adapter call delta')
    expectCount(unsupportedMax.selectionEventDelta, 0, 'probe-a@max rejection model/selection delta')
    expectRoute(afterUnsupported.current, expectedOldRoute, 'probe-a@max rejection left agent.model.current()')
    expectRoute(afterUnsupported.header, expectedOldRoute, 'probe-a@max rejection left the Session header')

    // A manual host selection during validation must win over the old check.
    const candidate = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'high' }
    const manualSelection = { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'high' }
    const raceBaseline = snapshot()
    const { paused, attempt } = startPausedSelection(candidate)
    let raceError
    try {
      await withTimeout(paused.entered, RACE_TIMEOUT_MS, 'selection race pause in resolveCallConfig')
      agent.model.select(manualSelection)
      paused.resume()
      raceError = await withTimeout(attempt, RACE_TIMEOUT_MS, 'stale selection validation')
    } finally {
      paused.resume()
    }
    const afterRace = snapshot()
    const raceRecords = evidence.slice(raceBaseline.evidence)
    const raceSelectionEvents = session.snapshotEvents().slice(raceBaseline.events).filter(event => event.type === 'model/selection')
    selectionRace = {
      candidate, manualSelection, rejected: raceError !== undefined,
      errorCode: typeof raceError?.code === 'string' ? raceError.code : null,
      errorMessage: raceError === undefined ? null : errorMessage(raceError),
      evidenceDelta: afterRace.evidence - raceBaseline.evidence,
      adapterCallDelta: afterRace.calls - raceBaseline.calls,
      selectionEventDelta: afterRace.selections - raceBaseline.selections,
      current: afterRace.current ?? null, header: afterRace.header ?? null, evidence: raceRecords,
    }
    check(selectionRace.rejected, 'stale selection: selectRoute should reject after a manual host selection, but it resolved')
    check(selectionRace.errorCode === 'SELECTION_STALE', `stale selection: expected SELECTION_STALE, got ${String(selectionRace.errorCode)}`)
    expectCount(selectionRace.evidenceDelta, 1, 'stale selection evidence delta')
    inspectEvidence('stale selection', raceRecords, [['model/selection', manualSelection]])
    expectCount(raceSelectionEvents.length, 1, 'stale selection Session model/selection events')
    expectRoute(projectRoute(raceSelectionEvents[0]?.data), manualSelection, 'stale selection Session model/selection')
    expectCount(selectionRace.selectionEventDelta, 1, 'stale selection model/selection delta')
    expectCount(selectionRace.adapterCallDelta, 0, 'stale selection adapter call delta')
    expectRoute(afterRace.current, manualSelection, 'stale selection agent.model.current()')
    expectRoute(afterRace.header, expectedOldRoute, 'stale selection Session header')

    // ABA: a manual selection away from and back to the current value must
    // still reject the paused validation through the Session event, before
    // the wrapper is released; a late write cannot resurrect stale intent.
    const abaBaseline = snapshot()
    const abaInitial = abaBaseline.current
    expectRoute(abaBaseline.current, manualSelection, 'ABA selection baseline current')
    const abaCandidate = { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'low' }
    const abaIntermediate = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'high' }
    const { paused: abaPaused, attempt: abaAttempt } = startPausedSelection(abaCandidate)
    let abaError
    let abaTimedOut = false
    try {
      await withTimeout(abaPaused.entered, RACE_TIMEOUT_MS, 'ABA pause in resolveCallConfig')
      agent.model.select(abaIntermediate)
      agent.model.select(abaInitial)
      try {
        abaError = await withTimeout(abaAttempt, RACE_TIMEOUT_MS, 'ABA stale selection validation')
      } catch (error) {
        abaTimedOut = true
        abaError = error
      }
    } finally {
      abaPaused.resume()
    }
    const abaRejectedBeforeRelease = !abaTimedOut && abaError !== undefined
    try {
      await withTimeout(abaAttempt, RACE_TIMEOUT_MS, 'ABA validation after release')
    } catch {
      // The pre-release timeout above already records that the rejection was late.
    }
    const afterAba = snapshot()
    const abaRecords = evidence.slice(abaBaseline.evidence)
    const abaSelectionEvents = session.snapshotEvents().slice(abaBaseline.events).filter(event => event.type === 'model/selection')
    abaSelection = {
      initial: abaInitial, candidate: abaCandidate, intermediate: abaIntermediate,
      rejected: abaRejectedBeforeRelease, rejectedBeforeRelease: abaRejectedBeforeRelease, timedOut: abaTimedOut,
      errorCode: typeof abaError?.code === 'string' ? abaError.code : null,
      errorMessage: abaError === undefined ? null : errorMessage(abaError),
      evidenceDelta: afterAba.evidence - abaBaseline.evidence,
      adapterCallDelta: afterAba.calls - abaBaseline.calls,
      selectionEventDelta: afterAba.selections - abaBaseline.selections,
      current: afterAba.current ?? null, header: afterAba.header ?? null, evidence: abaRecords,
    }
    check(abaRejectedBeforeRelease, 'ABA selection: expected SELECTION_STALE before the paused resolveCallConfig is released')
    check(abaError?.code === 'SELECTION_STALE', `ABA selection: expected SELECTION_STALE, got ${String(abaError?.code)}`)
    expectCount(abaSelection.evidenceDelta, 2, 'ABA selection evidence delta')
    inspectEvidence('ABA selection', abaRecords, [['model/selection', abaIntermediate], ['model/selection', abaInitial]])
    expectCount(abaSelectionEvents.length, 2, 'ABA selection Session model/selection events')
    expectRoute(projectRoute(abaSelectionEvents[0]?.data), abaIntermediate, 'ABA selection first Session model/selection')
    expectRoute(projectRoute(abaSelectionEvents[1]?.data), abaInitial, 'ABA selection restored Session model/selection')
    expectCount(abaSelection.selectionEventDelta, 2, 'ABA selection model/selection delta')
    expectCount(abaSelection.adapterCallDelta, 0, 'ABA selection adapter call delta')
    expectRoute(afterAba.current, abaInitial, 'ABA selection agent.model.current()')
    expectRoute(afterAba.header, expectedOldRoute, 'ABA selection Session header')

    // A step that already fixed its route keeps it; the manual selection made
    // while it runs applies to the next step. No agent/request rewrite.
    const inFlightRoute = snapshot().current
    const laterSelection = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' }
    const inFlightGate = createStreamGate()
    gates.push(inFlightGate)
    gateQueue.push(inFlightGate)
    const stepStart = snapshot()

    agent.followup(userMessage('probe-route in-flight selection step. Reply with ok.'))
    await withTimeout(inFlightGate.entered, TURN_TIMEOUT_MS, 'in-flight step start')
    agent.model.select(laterSelection)
    const afterLater = snapshot()
    expectRoute(afterLater.current, laterSelection, 'mid-step selection agent.model.current()')
    expectRoute(afterLater.header, inFlightRoute, 'mid-step selection Session header')
    inFlightGate.release()
    await withTimeout(agent.whenIdle(), TURN_TIMEOUT_MS, 'in-flight selection step')

    const step = collect(stepStart)
    const stepAfter = snapshot()
    const stepHeader = inspectSession('in-flight step', step.events, inFlightRoute, laterSelection)
    inspectEvidence('in-flight step', step.records, [['request/header', inFlightRoute], ['llm/stream', inFlightRoute], ['model/selection', laterSelection]])
    expectCount(step.calls.length, 1, 'in-flight step mock adapter calls')
    expectRoute(projectRoute(step.calls[0]), inFlightRoute, 'in-flight step mock adapter received')
    check(step.calls[0]?.sessionId === sessionId, `in-flight step: mock adapter sessionId ${JSON.stringify(step.calls[0]?.sessionId)}`)
    expectRoute(stepAfter.current, laterSelection, 'after in-flight step agent.model.current()')
    expectRoute(stepAfter.header, inFlightRoute, 'after in-flight step Session header')

    const nextStart = snapshot()
    agent.followup(userMessage('probe-route next-step selection. Reply with ok.'))
    await withTimeout(agent.whenIdle(), TURN_TIMEOUT_MS, 'next selection step')
    const next = collect(nextStart)
    const nextAfter = snapshot()
    const nextHeader = inspectSession('next step', next.events, laterSelection, undefined)
    inspectEvidence('next step', next.records, [['request/header', laterSelection], ['llm/stream', laterSelection]])
    expectCount(next.calls.length, 1, 'next step mock adapter calls')
    expectRoute(projectRoute(next.calls[0]), laterSelection, 'next step mock adapter received')
    check(next.calls[0]?.sessionId === sessionId, `next step: mock adapter sessionId ${JSON.stringify(next.calls[0]?.sessionId)}`)
    expectRoute(nextAfter.current, laterSelection, 'next step agent.model.current()')

    stepSelection = {
      inFlight: {
        route: inFlightRoute ?? null, adapter: projectRoute(step.calls[0]) ?? null, header: projectRoute(stepHeader?.config) ?? null,
        selectedDuringStep: laterSelection, currentAfterStep: stepAfter.current ?? null,
      },
      nextStep: {
        selection: laterSelection, adapter: projectRoute(next.calls[0]) ?? null, header: projectRoute(nextHeader?.config) ?? null, current: nextAfter.current ?? null,
      },
    }

    // Prove the outer guard is live without risking a real provider: this
    // route has no adapter, so even a broken guard can only fail locally.
    let guardFinish
    let guardError
    try {
      for await (const chunk of llm.stream({
        provider: GUARD_CHECK_PROVIDER,
        model: GUARD_CHECK_MODEL,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'probe-route guard check' }] }],
      })) {
        if (chunk.type === 'finish') guardFinish = chunk.reason
      }
    } catch (error) {
      guardError = errorMessage(error)
    }
    const guardBlocked = guardFinish?.kind === 'error' && guardFinish.failure?.code === 'PROBE_BLOCKED'
    check(guardBlocked,
      `non-local guard check: expected a PROBE_BLOCKED finish, got ${guardError ?? (guardFinish === undefined ? 'no finish' : `${guardFinish.kind}${guardFinish.failure?.code === undefined ? '' : `:${guardFinish.failure.code}`}`)}`)
    guardCheck = {
      provider: GUARD_CHECK_PROVIDER, model: GUARD_CHECK_MODEL, blocked: guardBlocked,
      finishKind: guardFinish?.kind ?? null, finishCode: guardFinish?.failure?.code ?? null,
    }
  } catch (error) {
    failures.push(`probe-route: ${errorMessage(error)}`)
  } finally {
    // Release any paused mock stream before disposing the Agent so cleanup
    // cannot wait on a gate that no longer has a waiter.
    for (const gate of gates) gate.release()
    if (agentHandle !== undefined) {
      try {
        await withTimeout(agentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'agent dispose')
      } catch (error) {
        failures.push(`probe-route: agent dispose failed: ${errorMessage(error)}`)
      }
    }
    if (configChanged && configStore !== undefined) {
      try {
        await pluginEntry.update({ config: { ...configStore.current(), mainEffort: initialMainEffort } })
        configGuard.restoredMainEffort = configStore.current().mainEffort ?? null
        configGuard.restored = configGuard.restoredMainEffort === initialMainEffort
        check(configGuard.restored,
          `probe-route: mainEffort restore left ${JSON.stringify(configGuard.restoredMainEffort)}, expected ${JSON.stringify(initialMainEffort)}`)
      } catch (error) {
        failures.push(`probe-route: mainEffort restore failed: ${errorMessage(error)}`)
      }
    }
    for (const [name, dispose] of [['evidence listener', offEvidence], ['llm/stream guard', offGuard], ['mock adapter', disposeAdapter]]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push(`probe-route: ${name} cleanup failed: ${errorMessage(error)}`) }
    }
  }

  return {
    pass: failures.length === 0, probe: 'model-route', host: hostVersions, sessionId: sessionId ?? null, titlePinned,
    mock: { provider: MOCK_PROVIDER, models: Object.fromEntries(Object.entries(MODELS).map(([id, spec]) => [id, { efforts: spec.efforts, defaultEffort: spec.defaultEffort }])) },
    preflight, turns, evidenceCount: evidence.length,
    isolation: {
      blockedNonLocal: blocked.nonLocal - (guardCheck?.blocked === true ? 1 : 0),
      blockedOther: blocked.other,
      blockedSamples: blocked.samples.filter(sample => !(sample.provider === GUARD_CHECK_PROVIDER && sample.model === GUARD_CHECK_MODEL)),
    },
    guardCheck, configGuard, unsupportedMax, selectionRace, abaSelection, stepSelection, failures,
  }
}
