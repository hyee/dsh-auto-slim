/**
 * Real rc.4 PTC child-surface probe. Runs in the isolated smoke child.
 *
 * The probe mounts the host's real PtcToolRegistry on one claimed child's own
 * scope through a prepended agent/created listener, before dsh-auto-slim's
 * listener runs. Without the compatibility fix, the plugin sees only the
 * reserved run_code entry and refuses the child before its first step. With
 * the fix, the read-only explorer starts with its policy-approved native tools
 * (read/glob/grep) plus the model-visible `report_to_parent` feedback tool,
 * executes one real read through that per-child root, and returns the
 * completion text to the orchestrator tool. All model calls use a local mock
 * adapter; no external provider or network is used.
 */
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'ptc-compat-probe'
const MODEL = 'ptc-compat-model'
const READ_TOOLS = ['glob', 'grep', 'read']
// Ordinary specialist children also expose the plugin-provided, model-visible
// feedback tool. It is not a host read tool and must not appear on roots,
// council seats, or a synthesizer.
const FEEDBACK_TOOL = 'report_to_parent'
const ORDINARY_READONLY_TOOLS = [...READ_TOOLS, FEEDBACK_TOOL].sort()
const CHILD_TEXT = 'PTC_PROBE_CHILD_COMPLETED'
const CREATE_TIMEOUT_MS = 15_000
const RUN_TIMEOUT_MS = 20_000
const DISPOSE_TIMEOUT_MS = 5_000

function errorMessage(error) {
  return error !== null && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : String(error)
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

function createMockAdapter(LlmAdapter, calls, state, targetFile, marker) {
  return new (class PtcProbeAdapter extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: MODEL, name: MODEL, description: 'ptc compatibility probe mock' }]
    }
    async resolveModel(provider, model) {
      if (model !== MODEL) throw new Error(`ptc probe has no model "${model}" for provider "${provider}"`)
      return {
        provider, id: model, name: model, context: { contextWindow: 131072 },
        reasoning: { efforts: [{ id: 'low', name: 'low' }], defaultEffort: 'low' },
      }
    }
    async *stream(options) {
      const route = {
        provider: typeof options?.provider === 'string' ? options.provider : undefined,
        model: typeof options?.model === 'string' ? options.model : undefined,
      }
      const tools = Array.isArray(options?.tools)
        ? options.tools.map(tool => (tool !== null && typeof tool === 'object' && typeof tool.name === 'string' ? tool.name : '')).filter(Boolean)
        : []
      const messageText = JSON.stringify(options?.messages ?? [])
      const isParent = options?.sessionId === state.parentSessionId
      const call = { ...route, sessionId: options?.sessionId ?? null, tools, parent: isParent }
      calls.push(call)
      if (options?.provider !== MOCK_PROVIDER) {
        throw new Error(`ptc probe mock adapter received non-local provider "${String(options?.provider)}"`)
      }
      if (isParent) throw new Error('the direct orchestrator probe must not invoke the parent model')
      if (typeof state.childId === 'string' && options?.sessionId !== state.childId) {
        throw new Error('ptc probe received a request from an unexpected session')
      }
      if (!state.toolCallIssued) {
        state.toolCallIssued = true
        state.childId = options?.sessionId ?? null
        state.firstTools = tools
        state.firstMessageHasMarker = messageText.includes(marker)
        const id = `ptc-probe-read-${randomUUID()}`
        const args = JSON.stringify({ file_path: targetFile })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'read', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'read', arguments: args } }
        yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      state.secondRequestSeesTarget = messageText.includes(marker)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: CHILD_TEXT }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: CHILD_TEXT } }
      yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

export async function probePtc(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('probePtc: ctx must be a Cordis context exposing on()')
  }
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') {
    throw new TypeError('probePtc: hostRequire must be a Node require() bound to the host')
  }

  const failures = []
  const expect = (condition, message) => { if (!condition) failures.push(message) }
  const calls = []
  const state = {
    parentSessionId: undefined, childId: undefined, mounted: false, ptcBefore: [], firstTools: [],
    firstMessageHasMarker: null, toolCallIssued: false, secondRequestSeesTarget: false,
  }
  const marker = `PTC_COMPAT_PROBE_${randomUUID()}`
  const targetFile = join(process.cwd(), 'ptc-probe-target.txt')
  let parentHandle
  let parent
  let parentSessionId
  let child
  let probeScope
  let guardAgentHandle
  let offGuardAgentCreated
  let program
  let councilGuard = null
  let offCreated
  let offGuard
  let disposeAdapter
  let batch

  try {
    expect(hostRequire('@deepseek-ai/dsh/package.json').version === HOST_VERSION, 'host version mismatch')
    const { LlmAdapter, createUserMessage, isAgentLoopRequest } = await import(
      pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href
    )
    const { PtcToolRegistry } = await import(
      pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tool-registry-ptc')).href
    )
    const { createScope, bindScopeParent } = await import(
      pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-scope')).href
    )
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    expect(llm && typeof llm.registerAdapter === 'function', 'ctx.llm is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    expect(typeof LlmAdapter === 'function' && typeof PtcToolRegistry === 'function'
      && typeof createScope === 'function' && typeof bindScopeParent === 'function',
    'host probe modules are unavailable')
    if (!llm || !agents || typeof LlmAdapter !== 'function' || typeof PtcToolRegistry !== 'function'
      || typeof createScope !== 'function' || typeof bindScopeParent !== 'function') {
      throw new Error('required host services are unavailable')
    }

    writeFileSync(targetFile, `${marker}\n`)

    // Production preset compositions mount their root in the shared preset
    // generation scope, which child agent scopes inherit. Emulate that layout:
    // one shared ancestor root, no root yet on the child's own scope.
    const sharedKey = { probe: 'ptc-shared-preset-scope' }
    await ctx.plugin({
      name: 'ptc-probe-shared-scope',
      inject: ['tools', 'systemPrompt'],
      apply(scopedBase) {
        probeScope = createScope(scopedBase, sharedKey)
        // Mirror the production preset adapter (super-code): a plain host root
        // wrapping a real PtcToolRegistry. The wrapper intentionally exposes
        // no bindings(), so the plugin must use the host's scoped registration
        // view as its compatibility source.
        program = new PtcToolRegistry(probeScope.ctx, { name: 'run_code' })
        let registrations
        const source = {
          get: (name, scope) => registrations?.get(name, scope),
          getAll: scope => registrations?.getAll(scope) ?? [],
        }
        program.include(source)
        const wrapper = {
          register: definition => program.register(definition),
          include: (incoming) => {
            registrations = incoming
            return () => {}
          },
          get: (name, scope) => program.get(name, scope),
          getAll: scope => program.getAll(scope),
        }
        probeScope.ctx.tools.setRoot(wrapper)
      },
    })

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      if (provider === MOCK_PROVIDER && !hasPurpose && isAgentLoopRequest(options)) return next()
      return (async function* () {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: 'ptc probe blocked a non-local or auxiliary request' } },
        }
      })()
    }, { global: true, prepend: true })

    const adapterHandle = llm.registerAdapter(
      [MOCK_PROVIDER],
      createMockAdapter(LlmAdapter, calls, state, targetFile, marker),
    )
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined

    parentSessionId = `ptc-probe-parent-${randomUUID()}`
    state.parentSessionId = parentSessionId
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'ptc probe parent creation')
    parent = parentHandle.agent

    // Link this claimed child to the shared PTC preset scope before the
    // plugin's own agent/created listener runs. The parent and every other
    // session retain the host's original native root.
    offCreated = ctx.on('agent/created', (payload) => {
      const candidate = payload?.agent
      if (candidate === null || typeof candidate !== 'object') return
      if (candidate.session?.header?.parentSession !== parentSessionId) return
      child = candidate
      state.childId = candidate.session.id
      bindScopeParent(candidate, sharedKey)
      state.mounted = true
      state.ptcBefore = candidate.ctx.tools.getAll(candidate).map(tool => tool.name)
    }, { prepend: true })

    const parentTools = parent.ctx.tools
    const orchestratorTool = parentTools?.get('orchestrator', parent) ?? parentTools?.get('orchestrator')
    expect(orchestratorTool !== undefined && typeof parentTools?.execute === 'function',
      'orchestrator tool is not mounted on the parent tools root')
    if (orchestratorTool !== undefined) {
      const controller = new AbortController()
      batch = await withTimeout(parentTools.execute({
        calls: [{
          type: 'tool-call',
          id: `ptc-probe-${randomUUID()}`,
          name: 'orchestrator',
          arguments: JSON.stringify({
            role: 'explorer',
            prompt: 'Read ptc-probe-target.txt once and reply with the probe completion text.',
            description: 'ptc-compat-probe',
          }),
        }],
        signal: controller.signal,
        agent: parent,
      }), RUN_TIMEOUT_MS, 'ptc probe orchestrator execution')
    }

    const toolResult = batch?.results?.[0]?.result
    const value = toolResult?.value
    const serialized = JSON.stringify({ value, content: toolResult?.content, error: toolResult?.error })
    expect(toolResult !== undefined, 'orchestrator returned no tool result')
    expect(toolResult?.isError !== true, `orchestrator tool error: ${errorMessage(toolResult?.error ?? 'unknown')}`)
    expect(value?.status === 'completed', `orchestrator status ${JSON.stringify(value?.status)}; result=${serialized.slice(0, 2000)}`)
    expect(serialized.includes(CHILD_TEXT), 'child completion text did not reach the orchestrator result')
    expect(state.mounted && state.ptcBefore.length === 1 && state.ptcBefore[0] === 'run_code',
      `PTC root was not visible before the plugin listener: ${JSON.stringify(state.ptcBefore)}`)
    expect(state.firstTools.length === ORDINARY_READONLY_TOOLS.length
      && [...state.firstTools].sort().join(',') === ORDINARY_READONLY_TOOLS.join(','),
    `child model tools ${JSON.stringify(state.firstTools)} were not exactly ${JSON.stringify(ORDINARY_READONLY_TOOLS)}`)
    expect(state.firstTools.includes(FEEDBACK_TOOL),
      `child model tools ${JSON.stringify(state.firstTools)} did not expose the ordinary-role feedback tool ${FEEDBACK_TOOL}`)
    expect(!state.firstTools.includes('run_code'), 'child model still saw the raw run_code transport')
    expect(state.toolCallIssued, 'child model never issued the read tool call')
    expect(state.secondRequestSeesTarget, 'the real read tool result did not reach the child model')
    const events = child?.session?.snapshotEvents?.() ?? []
    const readResults = events.filter(event => event.type === 'tool/result'
      && JSON.stringify(event).includes(marker))
    expect(readResults.length >= 1, 'child session has no successful read result carrying the target marker')
    const firstReadCall = events.find(event => event.type === 'tool/call' && event.data?.name === 'read')
    expect(firstReadCall !== undefined, 'child session has no native read tool/call event')

    // Separate parentless session: select the real PTC projection before the
    // mounted plugin registers its root tools. Never execute program code or
    // the council itself; ask the live ToolGuard chain about these invocations.
    const guardSessionId = `ptc-probe-council-${randomUUID()}`
    offGuardAgentCreated = ctx.on('agent/created', ({ agent }) => {
      if (agent?.session?.id === guardSessionId) bindScopeParent(agent, sharedKey)
    }, { prepend: true })
    guardAgentHandle = await withTimeout(agents.create({
      sessionId: guardSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'ptc council guard agent creation')
    const guardAgent = guardAgentHandle.agent
    const guardTools = guardAgent.ctx.tools
    if (typeof guardTools?.checkGuards !== 'function') throw new Error('real ToolGuard chain is unavailable')
    const projected = guardTools.getAll(guardAgent)
    const bindings = program.bindings(guardAgent).map(tool => tool.name)
    const visible = projected.map(tool => tool.name)
    const onlyRealTransport = visible.length === 1 && visible[0] === 'run_code'
      && projected[0] === program.get('run_code')
    const check = (name, args) => guardTools.checkGuards({ agent: guardAgent, name, arguments: args })
    const readArgs = { file_path: targetFile }
    const readAllowedBeforeCouncil = check('read', readArgs) === undefined
    guardAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '/council Review this isolated PTC probe.' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const readDenial = check('read', readArgs)
    councilGuard = {
      visible, onlyRealTransport, readAllowedBeforeCouncil,
      readBinding: bindings.includes('read'),
      councilBinding: bindings.includes('slim_council'),
      outerAllowed: check('run_code', {}) === undefined,
      innerReadDenied: /explicitly requested a council review.*slim_council/i.test(readDenial?.reason ?? ''),
      slimCouncilAllowed: check('slim_council', { question: 'Review this isolated PTC probe.' }) === undefined,
      executed: false,
    }
    expect(councilGuard.onlyRealTransport && councilGuard.readBinding && councilGuard.councilBinding,
      'PTC council guard: expected real run_code projection with read and slim_council bindings')
    expect(councilGuard.readAllowedBeforeCouncil && councilGuard.outerAllowed
      && councilGuard.innerReadDenied && councilGuard.slimCouncilAllowed,
    'PTC council guard: expected read to become council-gated while the outer transport and council binding remained allowed')
    expect(calls.every(call => call.sessionId !== guardSessionId),
      'PTC council guard: the guard-only agent unexpectedly made a model call')
  } catch (error) {
    failures.push(`probe-ptc: ${errorMessage(error)}`)
  } finally {
    if (typeof offCreated === 'function') {
      try { offCreated() } catch (error) { failures.push(`probe-ptc created listener cleanup: ${errorMessage(error)}`) }
    }
    if (typeof offGuardAgentCreated === 'function') {
      try { offGuardAgentCreated() } catch (error) { failures.push(`probe-ptc guard-agent listener cleanup: ${errorMessage(error)}`) }
    }
    if (guardAgentHandle !== undefined) {
      try {
        await withTimeout(guardAgentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'ptc council guard agent dispose')
      } catch (error) {
        failures.push(`probe-ptc council guard agent dispose: ${errorMessage(error)}`)
      }
    }
    if (parentHandle !== undefined) {
      try {
        await withTimeout(parentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'ptc probe parent dispose')
      } catch (error) {
        failures.push(`probe-ptc parent dispose: ${errorMessage(error)}`)
      }
    }
    if (probeScope !== undefined) {
      try {
        await withTimeout(probeScope.dispose(), DISPOSE_TIMEOUT_MS, 'ptc probe shared scope dispose')
      } catch (error) {
        failures.push(`probe-ptc shared scope dispose: ${errorMessage(error)}`)
      }
    }
    for (const [name, dispose] of [['guard', offGuard], ['adapter', disposeAdapter]]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push(`probe-ptc ${name} cleanup: ${errorMessage(error)}`) }
    }
  }

  return {
    pass: failures.length === 0,
    probe: 'ptc-child-surface',
    parent: parentSessionId ?? null,
    child: state.childId ?? null,
    hostPtcEntryVisibleBeforePlugin: state.ptcBefore,
    childModelTools: state.firstTools,
    reportToParentVisible: state.firstTools.includes(FEEDBACK_TOOL),
    toolCallIssued: state.toolCallIssued,
    councilGuard,
    secondRequestSawReadResult: state.secondRequestSeesTarget,
    orchestrator: {
      status: batch?.results?.[0]?.result?.value?.status ?? null,
      isError: batch?.results?.[0]?.result?.isError === true,
    },
    modelCalls: calls.map(call => ({ sessionId: call.sessionId, tools: call.tools, parent: call.parent })),
    failures,
  }
}
