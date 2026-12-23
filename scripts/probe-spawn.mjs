/**
 * Real rc.4 spawn-isolation probe. Runs in the isolated smoke child.
 * Hot-updates explicit explorer routes through the Loader and configures
 * model="inherit" oracle/designer roles with manual effort and prompt markers,
 * plus librarian's allowed model-visible tools, then starts real `spawn` and
 * `orchestrator` children from one parent session. It verifies per-role
 * routing, tool policy and prompt isolation, and checks cancellation with a
 * paused mock stream. All model calls are local.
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
const READONLY_TOOLS = ['read', 'glob', 'grep']
const DELEGATION_TOOLS = ['subagent', 'subagent_fork', 'workflow', 'orchestrator', 'slim_council']
const LIBRARIAN_TOOLS = ['read', 'glob', 'grep', 'web_search', 'web_fetch', 'exa_search', 'exa_fetch']
const ROLE_PROMPT_KEYS = {
  oracle: { own: ['oracleGuide', 'oracleTask'], foreign: ['designerGuide', 'designerTask'] },
  designer: { own: ['designerGuide', 'designerTask'], foreign: ['oracleGuide', 'oracleTask'] },
}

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
async function waitFor(predicate, milliseconds, label) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline) {
    const value = predicate()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`${label} timed out after ${milliseconds} ms`)
}
function activeScheme(config) {
  return config.schemes?.find(candidate => candidate.id === config.activeScheme) ?? config.schemes?.[0]
}
function roleAssignment(config, role) {
  return activeScheme(config)?.specialists?.[role]
}
function roleRoute(config, role) {
  const assignment = roleAssignment(config, role)
  if (assignment === undefined || assignment.model === 'inherit' || typeof assignment.model !== 'object') return undefined
  return {
    provider: assignment.model.provider,
    model: assignment.model.model,
    ...(typeof assignment.effort === 'string' && assignment.effort !== 'default' ? { reasoningEffort: assignment.effort } : {}),
  }
}
function visibleToolNames(tools, scope) {
  if (typeof tools?.getAll !== 'function') return undefined
  try {
    const listed = scope === undefined ? tools.getAll() : tools.getAll(scope)
    if (!Array.isArray(listed)) return undefined
    return new Set(listed
      .map(entry => typeof entry === 'string' ? entry : entry?.name)
      .filter(name => typeof name === 'string' && name !== ''))
  } catch {
    return undefined
  }
}
function createMockAdapter(LlmAdapter, calls, gateQueue, forbidden, promptMarkers) {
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
      const messageText = JSON.stringify(options?.messages ?? [])
      calls.push({
        ...route,
        ...(typeof options?.sessionId === 'string' ? { sessionId: options.sessionId } : {}),
        tools: Array.isArray(options?.tools) ? options.tools.map(tool => tool.name) : [],
        leakedForbidden: messageText.includes(forbidden),
        promptHits: Object.fromEntries(Object.entries(promptMarkers).map(([key, marker]) => [key, messageText.includes(marker)])),
      })
      if (options?.provider !== MOCK_PROVIDER) throw new Error(`spawn probe mock adapter received non-local provider "${String(options?.provider)}"`)
      const gate = gateQueue[0]
      if (gate !== undefined && options?.sessionId !== gate.skipSessionId) {
        gateQueue.shift()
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
  const dropGate = gate => {
    const index = gateQueue.indexOf(gate)
    if (index !== -1) gateQueue.splice(index, 1)
  }
  const children = []
  const activations = []
  const orchestratorExecutions = []
  const pendingToolExecutions = []
  const guard = { blockedNonLocal: 0, blockedOther: 0, guardCheckBlocked: false }
  let orchestratorToolAvailable = false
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
    const probeMarkers = {
      oracleGuide: `SPAWN_PROBE_ORACLE_GUIDE_${randomUUID()}`,
      oracleTask: `SPAWN_PROBE_ORACLE_TASK_${randomUUID()}`,
      designerGuide: `SPAWN_PROBE_DESIGNER_GUIDE_${randomUUID()}`,
      designerTask: `SPAWN_PROBE_DESIGNER_TASK_${randomUUID()}`,
    }
    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, gateQueue, parentPrivateText, probeMarkers))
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
    const setAssignment = async (role, patch) => {
      const next = structuredClone(store.current())
      const scheme = activeScheme(next)
      const assignment = scheme?.specialists?.[role]
      if (scheme === undefined || assignment === undefined) throw new Error(`active scheme or role ${role} is missing`)
      scheme.specialists[role] = { ...assignment, enabled: true, ...patch }
      configChanged = true
      await entry.update({ config: next })
      assertNoRemount()
      return roleAssignment(store.current(), role)
    }
    const updateRole = async (model, effort) => {
      await setAssignment(ROLE, { model: { provider: MOCK_PROVIDER, model }, effort })
      const route = roleRoute(store.current(), ROLE)
      if (route === undefined) throw new Error(`role ${ROLE} route is not explicit`)
      return route
    }
    const inspectChildStart = (label, child, childId, expectedSelection, expectedEffective, options = {}) => {
      const { readOnly = false, forbidDelegation = false, promptText, promptRole, allowedTools, hostTools } = options
      const events = child.session.snapshotEvents()
      const eventsText = JSON.stringify(events)
      const header = child.session.header
      const selection = projectRoute(events.find(event => event.type === 'model/selection')?.data)
      const childCalls = calls.filter(call => call.sessionId === childId)
      const childCall = childCalls[0]
      const effective = projectRoute(childCall)
      const start = eventOf(childId, 'subagent/start')
      const leaked = eventsText.includes(parentPrivateText) || childCalls.some(call => call.leakedForbidden === true)
      const tools = childCall?.tools ?? []
      const forbiddenTools = tools.filter(name => !READONLY_TOOLS.includes(name))
      const recursiveDelegationTools = tools.filter(name => DELEGATION_TOOLS.includes(name))
      const toolsOutsideAllowed = allowedTools === undefined ? undefined : tools.filter(name => !allowedTools.includes(name))
      const promptVisible = promptText === undefined ? null : eventsText.includes(promptText)
      const promptCheck = promptRole === undefined ? undefined : ROLE_PROMPT_KEYS[promptRole]
      let promptIsolation
      expect(header?.parentSession === parentSessionId, `${label}: parentSession ${JSON.stringify(header?.parentSession)} != ${JSON.stringify(parentSessionId)}`)
      expectRoute(selection, expectedSelection, `${label}: model/selection`)
      expectRoute(effective, expectedEffective, `${label}: adapter`)
      expect(childCalls.length === 1, `${label}: adapter calls ${childCalls.length}, expected 1`)
      expect(start?.parentSessionId === parentSessionId && start?.childId === childId
        && start?.provider === 'spawn' && start?.local === true, `${label}: subagent/start evidence mismatch`)
      expectRoute(projectRoute(eventOf(childId, 'request/header')), expectedEffective, `${label}: request/header evidence`)
      expectRoute(projectRoute(eventOf(childId, 'llm/stream')), expectedEffective, `${label}: llm/stream evidence`)
      expect(!leaked, `${label}: child carries the parent private message`)
      if (readOnly) expect(tools.length > 0 && forbiddenTools.length === 0, `${label}: read-only tools ${JSON.stringify(tools)}`)
      if (forbidDelegation) {
        expect(tools.length > 0 && tools.some(name => !READONLY_TOOLS.includes(name)), `${label}: writable role tools ${JSON.stringify(tools)}`)
        expect(recursiveDelegationTools.length === 0, `${label}: recursive delegation tools ${JSON.stringify(recursiveDelegationTools)}`)
      }
      if (allowedTools !== undefined) {
        expect(tools.length > 0 && toolsOutsideAllowed.length === 0,
          `${label}: model-visible tools outside allowed list ${JSON.stringify(toolsOutsideAllowed)} (all=${JSON.stringify(tools)})`)
        if (hostTools !== undefined) {
          const fabricatedTools = tools.filter(name => !hostTools.has(name))
          const missingAllowed = allowedTools.filter(name => hostTools.has(name) && !tools.includes(name))
          expect(fabricatedTools.length === 0, `${label}: tools are not host-visible ${JSON.stringify(fabricatedTools)}`)
          expect(missingAllowed.length === 0, `${label}: host-available allowed tools are missing ${JSON.stringify(missingAllowed)}`)
        }
      }
      if (promptText !== undefined) expect(promptVisible === true, `${label}: child prompt is missing`)
      if (promptCheck !== undefined) {
        const hits = childCall?.promptHits ?? {}
        const ownInEvents = promptCheck.own.every(key => eventsText.includes(probeMarkers[key]))
        const foreignInEvents = promptCheck.foreign.some(key => eventsText.includes(probeMarkers[key]))
        const ownInRequest = promptCheck.own.every(key => hits[key] === true)
        const foreignInRequest = promptCheck.foreign.some(key => hits[key] === true)
        expect(ownInEvents && ownInRequest, `${label}: own prompt markers missing (events=${ownInEvents}, adapter=${ownInRequest})`)
        expect(!foreignInEvents && !foreignInRequest, `${label}: another role's prompt marker leaked (events=${foreignInEvents}, adapter=${foreignInRequest})`)
        promptIsolation = { ownVisible: ownInEvents && ownInRequest, foreignLeaked: foreignInEvents || foreignInRequest }
      }
      return {
        childId, parentSessionId: header?.parentSession ?? null, selection, effective, adapterCalls: childCalls.length,
        ...(readOnly || forbidDelegation || allowedTools !== undefined ? { tools } : {}),
        ...(readOnly ? { forbiddenTools } : {}),
        ...(forbidDelegation ? { recursiveDelegationTools } : {}),
        ...(allowedTools !== undefined ? { toolsOutsideAllowed } : {}),
        ...(promptText !== undefined ? { promptVisible } : {}),
        ...(promptIsolation !== undefined ? { promptIsolation } : {}),
        evidence: {
          start: start ? { parentSessionId: start.parentSessionId, childId: start.childId, provider: start.provider, local: start.local } : null,
          header: projectRoute(eventOf(childId, 'request/header')) ?? null,
          stream: projectRoute(eventOf(childId, 'llm/stream')) ?? null,
        },
        privateMessageLeaked: leaked,
      }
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
      const report = inspectChildStart(`spawn ${label}`, child, activation.childId, expectedSelection, expectedEffective)
      const end = eventOf(activation.childId, 'subagent/end')
      report.evidence.end = end ? { stopReason: end.stopReason } : null
      expect(result?.stopReason === 'completed', `spawn ${label}: result ${JSON.stringify(result?.stopReason)}, expected completed`)
      expect(end?.stopReason === 'completed', `spawn ${label}: subagent/end ${JSON.stringify(end?.stopReason)}`)
      children.push({ ...report, label, result: result?.stopReason ?? null })
    }

    const parentTools = parent.ctx.tools
    const hostTools = visibleToolNames(parentTools, parent) ?? visibleToolNames(parentTools)
    let orchestratorTool
    try {
      orchestratorTool = parentTools?.get('orchestrator', parent) ?? parentTools?.get('orchestrator')
    } catch (error) {
      failures.push(`orchestrator tool lookup: ${errorMessage(error)}`)
    }
    orchestratorToolAvailable = orchestratorTool !== undefined && typeof parentTools?.execute === 'function'
    expect(orchestratorToolAvailable, 'orchestrator tool is not mounted on the parent tools root')
    const runOrchestrator = async (label, expectedSelection, expectedEffective, options = {}) => {
      if (!orchestratorToolAvailable) return
      const role = options.role ?? ROLE
      const taskText = options.taskText ?? `spawn probe orchestrator ${label}. Report only.`
      const args = { role, prompt: taskText, description: `spawn-probe-orchestrator-${label}` }
      const controller = new AbortController()
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const gate = {
        skipSessionId: parentSessionId,
        sessionId: undefined,
        entered: entered.promise,
        awaitRelease: release.promise,
        markEntered(sessionId) { gate.sessionId = sessionId; entered.resolve() },
        release: release.resolve,
      }
      gates.push(gate)
      gateQueue.push(gate)
      const executePromise = parentTools.execute({
        calls: [{ type: 'tool-call', id: `orchestrator-${randomUUID()}`, name: 'orchestrator', arguments: JSON.stringify(args) }],
        signal: controller.signal,
        agent: parent,
      }).then(value => ({ value }), error => ({ error }))
      pendingToolExecutions.push(executePromise)
      const gateWait = Promise.race([
        gate.entered,
        executePromise.then(outcome => outcome.error === undefined ? new Promise(() => {}) : Promise.reject(outcome.error)),
      ])
      try {
        await withTimeout(gateWait, TURN_TIMEOUT_MS, `orchestrator ${label} child request`)
      } catch (error) {
        const settled = await settleWithin(executePromise, 0)
        const result = settled.settled ? settled.value?.value?.results?.[0]?.result : undefined
        if (settled.settled && settled.value?.error !== undefined) {
          failures.push(`orchestrator ${label}: tool execute failed: ${errorMessage(settled.value.error)}`)
        } else if (result?.isError) {
          failures.push(`orchestrator ${label}: tool error: ${result.error?.message ?? 'unknown'}`)
        } else {
          failures.push(`orchestrator ${label}: ${errorMessage(error)}`)
        }
        dropGate(gate)
        gate.release()
        return
      }
      const childId = gate.sessionId
      const child = agents.get(childId)
      if (child === undefined) {
        failures.push(`orchestrator ${label}: child agent not live after gate`)
        dropGate(gate)
        gate.release()
        return
      }
      const startReport = inspectChildStart(`orchestrator ${label}`, child, childId, expectedSelection, expectedEffective, {
        readOnly: options.readOnly === true,
        forbidDelegation: options.forbidDelegation === true,
        promptText: taskText,
        promptRole: options.promptRole,
        allowedTools: options.allowedTools,
        hostTools: options.hostTools,
      })
      gate.release()
      const outcome = await executePromise
      const toolResult = outcome.value?.results?.[0]?.result
      if (outcome.error !== undefined) failures.push(`orchestrator ${label}: tool execute failed: ${errorMessage(outcome.error)}`)
      else if (toolResult === undefined) failures.push(`orchestrator ${label}: tool returned no result`)
      else if (toolResult.isError) failures.push(`orchestrator ${label}: tool error: ${toolResult.error?.message ?? 'unknown'}`)
      let end
      try {
        end = await waitFor(() => eventOf(childId, 'subagent/end'), TURN_TIMEOUT_MS, `orchestrator ${label} end`)
      } catch (error) {
        failures.push(`orchestrator ${label}: ${errorMessage(error)}`)
      }
      expect(end?.stopReason === 'completed', `orchestrator ${label}: subagent/end ${JSON.stringify(end?.stopReason)}`)
      startReport.evidence.end = end ? { stopReason: end.stopReason } : null
      const turnEnd = child.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data?.reason?.kind
      expect(turnEnd === 'completed', `orchestrator ${label}: turn/end ${JSON.stringify(turnEnd)}`)
      try {
        await withTimeout(parent.whenIdle(), TURN_TIMEOUT_MS, `orchestrator ${label} parent idle`)
      } catch (error) {
        failures.push(`orchestrator ${label}: ${errorMessage(error)}`)
      }
      orchestratorExecutions.push({
        label, ...startReport, args, terminal: end?.stopReason ?? null, turnEndReason: turnEnd ?? null,
        toolResult: toolResult?.isError
          ? { isError: true, error: toolResult.error?.message ?? null }
          : { isError: false, receipt: toolResult?.value ?? null },
      })
    }

    const routeA = await updateRole(MODEL_A, 'default')
    expectRoute(routeA, { provider: MOCK_PROVIDER, model: MODEL_A }, 'role route A')
    await spawnAndInspect('a', routeA, { provider: MOCK_PROVIDER, model: MODEL_A }, { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' })
    await runOrchestrator('a', { provider: MOCK_PROVIDER, model: MODEL_A }, { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' }, { readOnly: true })
    const routeB = await updateRole(MODEL_B, 'max')
    expectRoute(routeB, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, 'role route B')
    await spawnAndInspect('b', routeB, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' })
    await runOrchestrator('b', { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, { provider: MOCK_PROVIDER, model: MODEL_B, reasoningEffort: 'max' }, { readOnly: true })

    // Follow-main roles share this parent session: they inherit MODEL_A from
    // parent.model.current(); oracle/designer also carry prompt markers.
    for (const [role, effort, prompt] of [
      ['oracle', 'low', probeMarkers.oracleGuide],
      ['designer', 'high', probeMarkers.designerGuide],
      ['librarian', 'low'],
    ]) {
      const assignment = await setAssignment(role, {
        model: 'inherit', effort, fallbacks: [],
        ...(prompt === undefined ? {} : { prompt }),
      })
      expect(assignment?.model === 'inherit' && assignment?.effort === effort
        && (prompt === undefined || assignment?.prompt === prompt),
        `${role}: follow-main assignment was not applied to the live ConfigStore`)
    }
    const oracleExpected = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' }
    const designerExpected = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'high' }
    const librarianExpected = { provider: MOCK_PROVIDER, model: MODEL_A, reasoningEffort: 'low' }
    const parentRoute = projectRoute(parent.model.current())
    expect(parentRoute?.provider === MOCK_PROVIDER && parentRoute?.model === MODEL_A,
      `parent current route ${JSON.stringify(parentRoute)} cannot drive inherit roles`)
    await runOrchestrator('oracle-inherit-low', oracleExpected, oracleExpected, {
      role: 'oracle', taskText: `${probeMarkers.oracleTask}. Report only.`, readOnly: true, promptRole: 'oracle',
    })
    await runOrchestrator('designer-inherit-high', designerExpected, designerExpected, {
      role: 'designer', taskText: `${probeMarkers.designerTask}. Report only.`, forbidDelegation: true, promptRole: 'designer',
    })
    await runOrchestrator('librarian', librarianExpected, librarianExpected, {
      role: 'librarian', taskText: 'spawn probe librarian tool policy. Report only.',
      allowedTools: LIBRARIAN_TOOLS, hostTools,
    })

    const allChildIds = [...children.map(child => child.childId), ...orchestratorExecutions.map(execution => execution.childId)]
    expect(agents.get(parentSessionId) === parent && parent.session.id === parentSessionId, 'parent agent or session changed after spawns')
    expect(children.length === 2 && orchestratorExecutions.length === (orchestratorToolAvailable ? 5 : 0)
      && new Set(allChildIds).size === allChildIds.length, 'spawn/orchestrator children did not have the expected distinct child ids')
    expect(orchestratorExecutions.every(execution => execution.parentSessionId === parentSessionId),
      'orchestrator children did not all share the parent session')

    const cancelController = new AbortController()
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const gate = {
      skipSessionId: parentSessionId,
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
    for (const pending of pendingToolExecutions) {
      try { await withTimeout(pending, DISPOSE_TIMEOUT_MS, 'orchestrator cleanup') } catch (error) { failures.push(`probe-spawn orchestrator cleanup: ${errorMessage(error)}`) }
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
    orchestrator: { toolAvailable: orchestratorToolAvailable, executions: orchestratorExecutions },
    cancellation,
    guard: { blockedNonLocal: guard.blockedNonLocal - (guard.guardCheckBlocked ? 1 : 0), blockedOther: guard.blockedOther, guardCheckBlocked: guard.guardCheckBlocked },
    notes: [
      'Explicit explorer routes and model="inherit" oracle/designer/librarian roles are resolved from the live ConfigStore by the mounted orchestrator for children of one parent session; explorer/oracle stay on trusted read tools, designer keeps non-read tools without recursive delegation, and librarian gets only read/glob/grep plus host-present web_search/web_fetch/exa_search/exa_fetch (no write, command or delegation tools).',
      'Spawn uses the real host provider with an in-memory mock adapter and a global llm/stream guard; cancellation waits are probe bounds, not host hard timeouts.',
      'The orchestrator assertion executes the mounted `orchestrator` tool through parent.ctx.tools.execute; an absent tool fails the probe and is never replaced by a manual spawn.',
    ],
    failures,
  }
}
