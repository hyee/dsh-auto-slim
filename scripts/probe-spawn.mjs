/**
 * Real rc.4 spawn-isolation probe. Runs in the isolated smoke child.
 * Reads one role route from the live ConfigStore, hot-updates it A -> B through
 * the Loader, starts two real `spawn` children from one parent session, and
 * checks cancellation with a paused mock stream. All model calls are local.
 */
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'spawn-probe'
const MODEL_A = 'spawn-a'
const MODEL_B = 'spawn-b'
const ROLE = 'explorer'
const MODELS = {
  [MODEL_A]: { efforts: ['low', 'high'], defaultEffort: 'low' },
  [MODEL_B]: { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
}
const GUARD_PROVIDER = 'spawn-guard-check'
const GUARD_MODEL = 'spawn-guard-check-model'
const CREATE_TIMEOUT_MS = 15_000
const TURN_TIMEOUT_MS = 10_000
const DISPOSE_TIMEOUT_MS = 5_000
const SIGNAL_WAIT_MS = 500
const LATE_WAIT_MS = 200

function errorMessage(error) {
  if (error === null || typeof error !== 'object') return String(error)
  return typeof error.message === 'string' ? error.message : String(error)
}
function projectRoute(source) {
  if (source === null || typeof source !== 'object') return undefined
  const { provider, model, reasoningEffort } = source
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model, ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}) }
}
function sameRoute(actual, expected) {
  return actual !== undefined && expected !== undefined && actual.provider === expected.provider
    && actual.model === expected.model && actual.reasoningEffort === expected.reasoningEffort
}
async function withTimeout(promise, milliseconds, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds} ms`)), milliseconds) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
async function settleWithin(promise, milliseconds) {
  let timer
  try {
    return await Promise.race([
      promise.then(value => ({ settled: true, value }), error => ({ settled: true, error })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ settled: false }), milliseconds) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
function roleRoute(config, role) {
  const scheme = config.schemes?.find(candidate => candidate.id === config.activeScheme) ?? config.schemes?.[0]
  const assignment = scheme?.specialists?.[role]
  if (assignment === undefined || assignment.model === 'inherit' || typeof assignment.model !== 'object') return undefined
  return {
    provider: assignment.model.provider,
    model: assignment.model.model,
    ...(typeof assignment.effort === 'string' && assignment.effort !== 'default' ? { reasoningEffort: assignment.effort } : {}),
  }
}
function createMockAdapter(LlmAdapter, calls, gateQueue, forbidden) {
  return new (class SpawnProbeAdapter extends LlmAdapter {
    async listModels(provider) {
      return Object.entries(MODELS).map(([id]) => ({ provider, id, name: id, description: 'spawn probe in-memory mock' }))
    }
    async resolveModel(provider, model) {
      const spec = MODELS[model]
      if (spec === undefined) throw new Error(`spawn probe mock adapter has no model "${model}" for provider "${provider}"`)
      return {
        provider, id: model, name: model, context: { contextWindow: 131072 },
        reasoning: { efforts: spec.efforts.map(effort => ({ id: effort, name: effort })), defaultEffort: spec.defaultEffort },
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
        leakedForbidden: JSON.stringify(options?.messages ?? []).includes(forbidden),
      })
      if (options?.provider !== MOCK_PROVIDER) throw new Error(`spawn probe mock adapter received non-local provider "${String(options?.provider)}"`)
      const gate = gateQueue.shift()
      if (gate !== undefined) {
        gate.markEntered(options?.sessionId)
        await gate.awaitRelease
      }
      if (options?.signal?.aborted) {
        const error = new Error('spawn probe stream aborted')
        error.name = 'AbortError'
        throw error
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

export async function probeSpawn(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') throw new TypeError('probeSpawn: ctx must be a Cordis context exposing on()')
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') throw new TypeError('probeSpawn: hostRequire must be a Node require() bound to the host')

  const failures = []
  const expect = (condition, message) => { if (!condition) failures.push(message) }
  const calls = []
  const evidence = []
  const gates = []
  const gateQueue = []
  const children = []
  const activations = []
  const guard = { blockedNonLocal: 0, blockedOther: 0, guardCheckBlocked: false }
  let cancellation = null
  let parentHandle
  let parent
  let parentSessionId
  let parentPrivateText
  let parentPrivateRecorded = false
  let entry
  let store
  let initialConfig
  let configChanged = false
  let offEvidence
  let offGuard
  let disposeAdapter

  try {
    expect(hostRequire('@deepseek-ai/dsh/package.json').version === HOST_VERSION, 'host version mismatch')
    const { LlmAdapter, createUserMessage, isAgentLoopRequest } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    const subagents = (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents
    expect(llm && typeof llm.registerAdapter === 'function', 'ctx.llm.registerAdapter() is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    expect(subagents && typeof subagents.startActivation === 'function', 'ctx.subagents.startActivation() is unavailable')
    if (!llm || !agents || !subagents || typeof LlmAdapter !== 'function') throw new Error('required host services are unavailable')

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      const marked = isAgentLoopRequest(options)
      if (provider === MOCK_PROVIDER && !hasPurpose && marked) return next()
      if (provider !== MOCK_PROVIDER) guard.blockedNonLocal++
      else guard.blockedOther++
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: 'spawn probe blocked a non-local or auxiliary request' } } }
      })()
    }, { global: true, prepend: true })

    parentPrivateText = `SPAWN_PARENT_PRIVATE_${randomUUID()}`
    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, gateQueue, parentPrivateText))
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined
    offEvidence = ctx.on('auto-slim/evidence', (record) => { if (record !== null && typeof record === 'object') evidence.push({ ...record }) })

    entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
    expect(entry !== undefined, 'entry auto-slim not found')
    const getConfigStore = entry?.moduleNamespace?.getConfigStore
    expect(typeof getConfigStore === 'function', 'entry module does not export getConfigStore')
    store = typeof getConfigStore === 'function' ? getConfigStore(entry.fiber?.ctx) : undefined
    expect(store !== undefined, 'getConfigStore(entry.fiber.ctx) returned no store')
    if (entry === undefined || store === undefined) throw new Error('plugin config store is unavailable')
    const pluginFiber = entry.fiber
    const pluginUid = pluginFiber.uid
    initialConfig = store.current()

    parentSessionId = `spawn-probe-parent-${randomUUID()}`
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: MODEL_A },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'parent agent creation')
    parent = parentHandle.agent
    parent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: parentPrivateText }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    parentPrivateRecorded = JSON.stringify(parent.session.snapshotEvents()).includes(parentPrivateText)
    expect(parentPrivateRecorded, 'parent private message was not recorded')

    const expectRoute = (actual, expected, label) => expect(sameRoute(actual, expected), `${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
    const eventOf = (childId, event) => evidence.find(record => (record.sessionId === childId || record.childId === childId) && record.event === event)
    const assertNoRemount = () => {
      const current = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
      expect(current === entry && current?.fiber === pluginFiber && current?.fiber?.uid === pluginUid
        && getConfigStore(current?.fiber?.ctx) === store && agents.get(parentSessionId) === parent,
      'plugin or parent remounted after config update')
    }
    const updateRole = async (model, effort) => {
      const next = structuredClone(store.current())
      const scheme = next.schemes.find(candidate => candidate.id === next.activeScheme) ?? next.schemes[0]
      const assignment = scheme?.specialists?.[ROLE]
      if (scheme === undefined || assignment === undefined) throw new Error(`active scheme or role ${ROLE} is missing`)
      scheme.specialists[ROLE] = { ...assignment, enabled: true, model: { provider: MOCK_PROVIDER, model }, effort }
      configChanged = true
      await entry.update({ config: next })
      assertNoRemount()
      const route = roleRoute(store.current(), ROLE)
      if (route === undefined) throw new Error(`role ${ROLE} route is not explicit`)
      return route
    }
    const spawnAndInspect = async (label, route, expectedSelection, expectedEffective) => {
      const controller = new AbortController()
      const activation = await withTimeout(subagents.startActivation({
        provider: 'spawn', parent, prompt: [{ type: 'text', text: `spawn probe ${label}. Reply with ok.` }],
        maxDepth: 1, agentOptions: route, delivery: 'caller', signal: controller.signal, label: `spawn-probe-${label}`,
      }), CREATE_TIMEOUT_MS, `spawn ${label} start`)
      activations.push(activation)
      const child = agents.get(activation.childId)
      if (child === undefined) throw new Error(`spawn ${label}: child agent not live after start`)
      const result = await withTimeout(activation.result, TURN_TIMEOUT_MS, `spawn ${label} result`)
      const events = child.session.snapshotEvents()
      const header = child.session.header
      const selection = projectRoute(events.find(event => event.type === 'model/selection')?.data)
      const childCalls = calls.filter(call => call.sessionId === activation.childId)
      const effective = projectRoute(childCalls[0])
      const start = eventOf(activation.childId, 'subagent/start')
      const end = eventOf(activation.childId, 'subagent/end')
      const leaked = JSON.stringify(events).includes(parentPrivateText) || childCalls.some(call => call.leakedForbidden === true)
      expect(result?.stopReason === 'completed', `spawn ${label}: result ${JSON.stringify(result?.stopReason)}, expected completed`)
      expect(header?.parentSession === parentSessionId, `spawn ${label}: parentSession ${JSON.stringify(header?.parentSession)} != ${JSON.stringify(parentSessionId)}`)
      expectRoute(selection, expectedSelection, `spawn ${label}: model/selection`)
      expectRoute(effective, expectedEffective, `spawn ${label}: adapter`)
      expect(childCalls.length === 1, `spawn ${label}: adapter calls ${childCalls.length}, expected 1`)
      expect(start?.parentSessionId === parentSessionId && start?.childId === activation.childId, `spawn ${label}: subagent/start evidence mismatch`)
      expect(end?.stopReason === 'completed', `spawn ${label}: subagent/end evidence mismatch`)
      expectRoute(projectRoute(eventOf(activation.childId, 'request/header')), expectedEffective, `spawn ${label}: request/header evidence`)
      expectRoute(projectRoute(eventOf(activation.childId, 'llm/stream')), expectedEffective, `spawn ${label}: llm/stream evidence`)
      expect(!leaked, `spawn ${label}: child carries the parent private message`)
      children.push({
        label, childId: activation.childId, parentSessionId: header?.parentSession ?? null, selection, effective,
        adapterCalls: childCalls.length, result: result?.stopReason ?? null,
        evidence: {
          start: start ? { parentSessionId: start.parentSessionId, childId: start.childId } : null,
          end: end ? { stopReason: end.stopReason } : null,
          header: projectRoute(eventOf(activation.childId, 'request/header')) ?? null,
          stream: projectRoute(eventOf(activation.childId, 'llm/stream')) ?? null,
        },
        privateMessageLeaked: leaked,
      })
    }

    const routeA = await updateRole(MODEL_A, 'default')
    expectRoute(routeA, { provider: MOCK_PROVIDER, model: MODEL_A }, 'role route A')
    await spawnAndInspect('a', routeA, { provider: MOCK_PROVIDER, model: MODEL_A }, { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' })
    const routeB = await updateRole(MODEL_B, 'max')
    expectRoute(routeB, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, 'role route B')
    await spawnAndInspect('b', routeB, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' })

    expect(agents.get(parentSessionId) === parent && parent.session.id === parentSessionId, 'parent agent or session changed after spawns')
    expect(children.length === 2 && children[0].childId !== children[1].childId, 'two spawns did not produce distinct child ids')

    const cancelController = new AbortController()
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const gate = {
      sessionId: undefined,
      entered: entered.promise,
      awaitRelease: release.promise,
      markEntered(sessionId) { gate.sessionId = sessionId; entered.resolve() },
      release: release.resolve,
    }
    gates.push(gate)
    gateQueue.push(gate)
    const cancelActivation = await withTimeout(subagents.startActivation({
      provider: 'spawn', parent, prompt: [{ type: 'text', text: 'spawn probe cancel. Reply with ok.' }],
      maxDepth: 1, agentOptions: routeB, delivery: 'caller', signal: cancelController.signal, label: 'spawn-probe-cancel',
    }), CREATE_TIMEOUT_MS, 'cancel spawn start')
    activations.push(cancelActivation)
    const cancelChild = agents.get(cancelActivation.childId)
    if (cancelChild === undefined) throw new Error('spawn cancel: child agent not live after start')
    await withTimeout(gate.entered, TURN_TIMEOUT_MS, 'cancel mock stream entered')
    expect(gate.sessionId === cancelActivation.childId, `spawn cancel: gate paused ${JSON.stringify(gate.sessionId)}`)
    cancelController.abort()
    const signalOutcome = await settleWithin(cancelActivation.result, SIGNAL_WAIT_MS)
    let disposeUsed = false
    if (!signalOutcome.settled) {
      disposeUsed = true
      cancelActivation.dispose().catch(() => {})
    }
    gate.release()
    const finalOutcome = signalOutcome.settled ? signalOutcome : await settleWithin(cancelActivation.result, TURN_TIMEOUT_MS)
    const finalStopReason = finalOutcome.settled ? finalOutcome.value?.stopReason ?? null : null
    expect(finalOutcome.settled, 'spawn cancel: result did not settle')
    expect(finalStopReason === 'aborted', `spawn cancel: result ${JSON.stringify(finalStopReason)}, expected aborted`)
    const cancelEvents = cancelChild.session.snapshotEvents()
    const cancelEnd = eventOf(cancelActivation.childId, 'subagent/end')
    expect(cancelEnd?.stopReason === 'aborted', `spawn cancel: end ${JSON.stringify(cancelEnd?.stopReason)}`)
    await new Promise(resolve => setTimeout(resolve, LATE_WAIT_MS))
    const lateEvents = cancelChild.session.snapshotEvents()
    const lateEnd = eventOf(cancelActivation.childId, 'subagent/end')
    const latePreserved = lateEvents.length === cancelEvents.length && lateEnd?.stopReason === 'aborted'
      && finalStopReason === 'aborted'
    expect(latePreserved, 'spawn cancel: late mock stream return changed the aborted state')
    cancellation = {
      childId: cancelActivation.childId, parentSessionId: cancelChild.session.header?.parentSession ?? null,
      route: projectRoute(calls.find(call => call.sessionId === cancelActivation.childId)),
      signalSettled: signalOutcome.settled, disposeUsed, finalStopReason,
      endStopReason: cancelEnd?.stopReason ?? null, lateReturnPreserved: latePreserved,
      waitsMs: { signal: SIGNAL_WAIT_MS, late: LATE_WAIT_MS },
    }

    let guardCheckBlocked = false
    try {
      for await (const chunk of llm.stream({ provider: GUARD_PROVIDER, model: GUARD_MODEL, messages: [] })) {
        if (chunk.type === 'finish') guardCheckBlocked = chunk.reason?.failure?.code === 'PROBE_BLOCKED'
      }
    } catch {}
    guard.guardCheckBlocked = guardCheckBlocked
    expect(guardCheckBlocked, 'non-local llm/stream guard check failed')
  } catch (error) {
    failures.push(`probe-spawn: ${errorMessage(error)}`)
  } finally {
    for (const gate of gates) gate.release()
    for (const activation of activations) {
      try { await withTimeout(activation.dispose(), DISPOSE_TIMEOUT_MS, 'activation cleanup') } catch (error) { failures.push(`probe-spawn cleanup: ${errorMessage(error)}`) }
    }
    if (configChanged && entry !== undefined) {
      try { await entry.update({ config: structuredClone(initialConfig) }) } catch (error) { failures.push(`probe-spawn config restore: ${errorMessage(error)}`) }
    }
    if (parentHandle !== undefined) {
      try { await withTimeout(parentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'parent dispose') } catch (error) { failures.push(`probe-spawn parent dispose: ${errorMessage(error)}`) }
    }
    for (const [name, dispose] of [['evidence', offEvidence], ['guard', offGuard], ['adapter', disposeAdapter]]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push(`probe-spawn ${name} cleanup: ${errorMessage(error)}`) }
    }
  }

  return {
    pass: failures.length === 0,
    probe: 'spawn',
    parent: { sessionId: parentSessionId ?? null, privateMessageRecorded: parentPrivateRecorded },
    role: ROLE,
    children,
    cancellation,
    guard: { blockedNonLocal: guard.blockedNonLocal - (guard.guardCheckBlocked ? 1 : 0), blockedOther: guard.blockedOther, guardCheckBlocked: guard.guardCheckBlocked },
    notes: [
      'Role routes are read from the live ConfigStore and passed as agentOptions to startActivation; automatic role routing is not wired in this P0.5 plugin.',
      'Spawn uses the real host provider with an in-memory mock adapter and a global llm/stream guard; cancellation waits are probe bounds, not host hard timeouts.',
    ],
    failures,
  }
}
