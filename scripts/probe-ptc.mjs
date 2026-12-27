import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'ptc-compat-probe'
const MODEL = 'ptc-compat-model'
// rc.4 dsh-base registers read_image and skill, but no read_audio/read_video; only real host tools are expected.
const READ_TOOLS = ['glob', 'grep', 'read', 'read_image', 'skill', 'slim_auto_read']
const FEEDBACK_TOOL = 'slim_auto_feedback'
const ORDINARY_READONLY_TOOLS = [...READ_TOOLS, FEEDBACK_TOOL].sort()
const DOCUMENT_TOOLS = ['document_render', 'document_convert', 'document_recalculate']
const OFFICE_LOADED_TOOLS = [...ORDINARY_READONLY_TOOLS, ...DOCUMENT_TOOLS].sort()
const OFFICE_SKILL_ARGS = JSON.stringify({ name: 'office' })
const OFFICE_SKILL_PLUGIN = '@deepseek-ai/dsh-skill-office'
const DOCUMENT_TOOL_PLUGIN = '@deepseek-ai/dsh-tool-document'
const CHILD_TEXT = 'PTC_PROBE_CHILD_COMPLETED'
const COUNCIL_TOOL = 'slim_auto_council'
const COUNCIL_QUESTION = 'Which single observation proves a rejected outer run_code call created no council job?'
const COUNCIL_AUX_TEXT = 'PTC_PROBE_COUNCIL_AUX_ANSWER'
const CREATE_TIMEOUT_MS = 15_000
const RUN_TIMEOUT_MS = 20_000
const DISPOSE_TIMEOUT_MS = 5_000

function resultText(result) {
  const content = typeof result?.content === 'string' ? result.content
    : Array.isArray(result?.content) ? result.content.map(block => block?.text ?? '').join('\n') : ''
  return content.length > 0 ? content : String(result?.error?.message ?? '')
}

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
      if (state.councilSessions.has(options?.sessionId)) {
        await state.councilGate.promise
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: COUNCIL_AUX_TEXT }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: COUNCIL_AUX_TEXT } }
        yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (typeof state.childId === 'string' && options?.sessionId !== state.childId) {
        throw new Error('ptc probe received a request from an unexpected session')
      }
      state.childRequests += 1
      if (state.childRequests === 1) {
        state.skillCallIssued = true
        state.childId = options?.sessionId ?? null
        state.firstTools = tools
        state.firstMessageHasMarker = messageText.includes(marker)
        state.childDocumentToolsBeforeOffice = DOCUMENT_TOOLS.filter(name =>
          state.toolRegistrations?.get(name, state.childAgent) !== undefined)
        state.globalDocumentToolsAtFirstRequest = DOCUMENT_TOOLS.filter(name =>
          state.toolRegistrations?.get(name) !== undefined)
        const id = `ptc-probe-skill-${randomUUID()}`
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'skill', argumentsDelta: OFFICE_SKILL_ARGS }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'skill', arguments: OFFICE_SKILL_ARGS } }
        yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (state.childRequests === 2) {
        state.afterSkillTools = tools
        state.skillResultSeenBeforeRead = messageText.includes('<skill_content') && messageText.includes('Office tasks')
        state.childDocumentToolsAfterOffice = DOCUMENT_TOOLS.filter(name =>
          state.toolRegistrations?.get(name, state.childAgent) !== undefined)
        state.globalDocumentToolsAfterOffice = DOCUMENT_TOOLS.filter(name =>
          state.toolRegistrations?.get(name) !== undefined)
        const childTools = state.childAgent?.ctx?.tools
        state.documentGuard = {}
        for (const name of DOCUMENT_TOOLS) {
          const definition = typeof childTools?.get === 'function' ? childTools.get(name, state.childAgent) : undefined
          const denial = definition === undefined || typeof childTools?.checkGuards !== 'function'
            ? 'document tool or guard is unavailable'
            : childTools.checkGuards({ agent: state.childAgent, name, definition, arguments: {} })
          state.documentGuard[name] = denial === undefined
            ? null
            : typeof denial === 'string' ? denial : (denial?.reason ?? 'denied')
        }
        state.readCallIssued = true
        state.toolCallIssued = true
        const id = `ptc-probe-read-${randomUUID()}`
        const args = JSON.stringify({ file_path: targetFile })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'read', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'read', arguments: args } }
        yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (state.childRequests !== 3) {
        throw new Error(`ptc probe received unexpected child request ${state.childRequests}`)
      }
      state.finalTools = tools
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
    afterSkillTools: [], finalTools: [], childRequests: 0, skillCallIssued: false, readCallIssued: false,
    skillResultSeenBeforeRead: false, documentGuard: null, childAgent: undefined, firstMessageHasMarker: null,
    toolCallIssued: false, secondRequestSeesTarget: false, councilSessions: new Set(), councilGate: undefined,
    toolRegistrations: undefined, childDocumentToolsBeforeOffice: [], childDocumentToolsAfterOffice: [],
    globalDocumentToolsBeforeOffice: [], globalDocumentToolsAtFirstRequest: [], globalDocumentToolsAfterOffice: [],
    globalDocumentToolsAfterRun: [], parentDocumentToolsBeforeOffice: [], parentDocumentToolsAfterRun: [],
  }
  const marker = `PTC_COMPAT_PROBE_${randomUUID()}`
  const targetFile = join(process.cwd(), 'ptc-probe-target.txt')
  let parentHandle
  let parent
  let parentSessionId
  let child
  let probeScope
  let guardAgentHandle
  let guardSessionId
  let offGuardAgentCreated
  let jobs
  let councilExecution = null
  let program
  let councilGuard = null
  let offCreated
  let offGuard
  let disposeAdapter
  let skillOfficeFiber
  let documentToolFiber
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

    const sharedKey = { probe: 'ptc-shared-preset-scope' }
    await ctx.plugin({
      name: 'ptc-probe-shared-scope',
      inject: ['tools', 'systemPrompt'],
      apply(scopedBase) {
        probeScope = createScope(scopedBase, sharedKey)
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

    // The skill provider stays global, while document tools mount in the existing PTC probe scope,
    // matching the host preset-layer composition where global and parent queries stay empty.
    const skillOffice = await import(pathToFileURL(hostRequire.resolve(OFFICE_SKILL_PLUGIN)).href)
    const toolDocument = await import(pathToFileURL(hostRequire.resolve(DOCUMENT_TOOL_PLUGIN)).href)
    skillOfficeFiber = ctx.plugin(skillOffice, { pythonEnvironment: 'user' })
    await withTimeout(Promise.resolve(skillOfficeFiber), CREATE_TIMEOUT_MS, 'office skill plugin activation')
    documentToolFiber = probeScope.ctx.plugin(toolDocument, { activationSkills: ['office'] })
    await withTimeout(Promise.resolve(documentToolFiber), CREATE_TIMEOUT_MS, 'document tool plugin activation')
    state.toolRegistrations = ctx.tools?.registrations
    expect(state.toolRegistrations !== undefined && typeof state.toolRegistrations.get === 'function',
      'host tools registrations view is unavailable for document scope checks')
    state.globalDocumentToolsBeforeOffice = DOCUMENT_TOOLS.filter(name => state.toolRegistrations?.get(name) !== undefined)
    state.parentDocumentToolsBeforeOffice = DOCUMENT_TOOLS.filter(name => state.toolRegistrations?.get(name, parent) !== undefined)

    offCreated = ctx.on('agent/created', (payload) => {
      const candidate = payload?.agent
      if (candidate === null || typeof candidate !== 'object') return
      if (candidate.session?.header?.parentSession !== parentSessionId) return
      child = candidate
      state.childAgent = candidate
      state.childId = candidate.session.id
      bindScopeParent(candidate, sharedKey)
      state.mounted = true
      state.ptcBefore = candidate.ctx.tools.getAll(candidate).map(tool => tool.name)
    }, { prepend: true })

    const parentTools = parent.ctx.tools
    const orchestratorTool = parentTools?.get('slim_auto_orchestrator', parent) ?? parentTools?.get('slim_auto_orchestrator')
    expect(orchestratorTool !== undefined && typeof parentTools?.execute === 'function',
      'orchestrator tool is not mounted on the parent tools root')
    if (orchestratorTool !== undefined) {
      const controller = new AbortController()
      batch = await withTimeout(parentTools.execute({
        calls: [{
          type: 'tool-call',
          id: `ptc-probe-${randomUUID()}`,
          name: 'slim_auto_orchestrator',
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
    expect(state.childRequests === 3,
      `child model requests ${state.childRequests}, expected 3 for office skill, read and final answer`)
    expect(state.skillCallIssued && state.readCallIssued && state.toolCallIssued,
      'child model did not issue the office skill call followed by the read tool call')
    expect(!state.firstTools.some(name => DOCUMENT_TOOLS.includes(name)),
      `Office document tools were visible before the office skill load: ${JSON.stringify(state.firstTools)}`)
    expect(state.skillResultSeenBeforeRead,
      'the real office skill result did not reach the child model before its next tool call')
    expect([...state.afterSkillTools].sort().join(',') === OFFICE_LOADED_TOOLS.join(','),
      `child model tools after loading office ${JSON.stringify(state.afterSkillTools)} were not exactly ${JSON.stringify(OFFICE_LOADED_TOOLS)}`)
    expect([...state.finalTools].sort().join(',') === OFFICE_LOADED_TOOLS.join(','),
      `child model tools after the read ${JSON.stringify(state.finalTools)} were not exactly ${JSON.stringify(OFFICE_LOADED_TOOLS)}`)
    expect(state.documentGuard !== null
      && DOCUMENT_TOOLS.every(name => state.documentGuard[name] === null),
    `active Office document tools were not authorized in the restricted synthetic Native child root: ${JSON.stringify(state.documentGuard)}`)
    state.globalDocumentToolsAfterRun = DOCUMENT_TOOLS.filter(name => state.toolRegistrations?.get(name) !== undefined)
    state.parentDocumentToolsAfterRun = DOCUMENT_TOOLS.filter(name => state.toolRegistrations?.get(name, parent) !== undefined)
    expect(state.childDocumentToolsBeforeOffice.length === 0,
      `child scope exposed document registrations before office load: ${JSON.stringify(state.childDocumentToolsBeforeOffice)}`)
    expect(state.childDocumentToolsAfterOffice.length === DOCUMENT_TOOLS.length
      && DOCUMENT_TOOLS.every(name => state.childDocumentToolsAfterOffice.includes(name)),
    `child scope did not expose all document registrations after office load: ${JSON.stringify(state.childDocumentToolsAfterOffice)}`)
    expect(state.globalDocumentToolsBeforeOffice.length === 0
      && state.globalDocumentToolsAtFirstRequest.length === 0
      && state.globalDocumentToolsAfterOffice.length === 0
      && state.globalDocumentToolsAfterRun.length === 0,
    `global tools registrations unexpectedly include document tools: ${JSON.stringify({
      beforeOffice: state.globalDocumentToolsBeforeOffice,
      atFirstRequest: state.globalDocumentToolsAtFirstRequest,
      afterOffice: state.globalDocumentToolsAfterOffice,
      afterRun: state.globalDocumentToolsAfterRun,
    })}`)
    expect(state.parentDocumentToolsBeforeOffice.length === 0 && state.parentDocumentToolsAfterRun.length === 0,
      `parent scope unexpectedly exposes document tools: ${JSON.stringify({
        beforeOffice: state.parentDocumentToolsBeforeOffice,
        afterRun: state.parentDocumentToolsAfterRun,
      })}`)
    expect(state.secondRequestSeesTarget, 'the real read tool result did not reach the child model')
    const events = child?.session?.snapshotEvents?.() ?? []
    const readResults = events.filter(event => event.type === 'tool/result'
      && event.data?.message?.isError !== true && JSON.stringify(event).includes(marker))
    expect(readResults.length >= 1, 'child session has no successful read result carrying the target marker')
    const firstReadCall = events.find(event => event.type === 'tool/call' && event.data?.name === 'read')
    expect(firstReadCall !== undefined, 'child session has no native read tool/call event')
    const skillCallEvent = events.find(event => event.type === 'tool/call' && event.data?.name === 'skill')
    expect(skillCallEvent !== undefined && skillCallEvent.data?.arguments === OFFICE_SKILL_ARGS,
      `child session has no native office skill tool/call event: ${JSON.stringify(skillCallEvent?.data ?? null)}`)
    const skillCallId = skillCallEvent?.data?.callId
    const skillResultEvent = events.find(event => event.type === 'tool/result'
      && event.data?.message?.toolCallId === skillCallId)
    const skillResultSerialized = JSON.stringify(skillResultEvent ?? null)
    expect(skillCallId !== undefined && skillResultEvent !== undefined
      && skillResultEvent.data?.message?.isError !== true
      && skillResultSerialized.includes('skill_content') && skillResultSerialized.includes('Office tasks'),
    `child session has no successful real office skill result: ${skillResultSerialized.slice(0, 800)}`)

    guardSessionId = `ptc-probe-council-${randomUUID()}`
    offGuardAgentCreated = ctx.on('agent/created', ({ agent }) => {
      const sessionId = agent?.session?.id
      if (typeof sessionId !== 'string') return
      if (sessionId === guardSessionId) bindScopeParent(agent, sharedKey)
      else if (agent.session.header?.parentSession === guardSessionId) state.councilSessions.add(sessionId)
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
      councilBinding: bindings.includes('slim_auto_council'),
      outerAllowed: check('run_code', {}) === undefined,
      innerReadDenied: /explicitly requested a council review.*slim_auto_council/i.test(readDenial?.reason ?? ''),
      slimCouncilAllowed: check('slim_auto_council', { question: 'Review this isolated PTC probe.' }) === undefined,
    }
    expect(councilGuard.onlyRealTransport && councilGuard.readBinding && councilGuard.councilBinding,
      'PTC council guard: expected real run_code projection with read and slim_auto_council bindings')
    expect(councilGuard.readAllowedBeforeCouncil && councilGuard.outerAllowed
      && councilGuard.innerReadDenied && councilGuard.slimCouncilAllowed,
    'PTC council guard: expected read to become council-gated while the outer transport and council binding remained allowed')
    expect(calls.every(call => call.sessionId !== guardSessionId),
      'PTC council guard: the guard-only agent unexpectedly made a model call')

    jobs = (typeof ctx.get === 'function' ? ctx.get('jobs') : undefined) ?? ctx.jobs
    if (!jobs || ['list', 'wait', 'kill'].some(name => typeof jobs[name] !== 'function')) {
      throw new Error('host jobs service is unavailable for the PTC council execution probe')
    }
    const councilCode = [
      `const receipt = await tools.${COUNCIL_TOOL}({ question: ${JSON.stringify(COUNCIL_QUESTION)} })`,
      'inspect(receipt)',
    ].join('\n')
    state.councilGate = Promise.withResolvers()
    const executeOuter = async (callId, args) => {
      const controller = new AbortController()
      try {
        const executed = await withTimeout(guardTools.execute({
          calls: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: JSON.stringify(args) }],
          signal: controller.signal,
          agent: guardAgent,
        }), RUN_TIMEOUT_MS, 'ptc probe outer run_code execution')
        return executed?.results?.[0]?.result
      } finally {
        controller.abort()
      }
    }

    const invalidId = `ptc-probe-outer-invalid-${randomUUID()}`
    const invalidResult = await executeOuter(invalidId, {
      code: councilCode,
      description: 'PTC probe council precheck with empty justification',
      sandbox_permissions: 'workspace-write',
      justification: '',
    })
    const invalidText = resultText(invalidResult)
    const invalidDispatchEvents = guardAgent.session.snapshotEvents()
      .filter(event => event.type.startsWith('tool/ptc-dispatch') && event.data?.rootCallId === invalidId)
    const jobsAfterInvalid = jobs.list(guardSessionId)
    expect(invalidResult?.isError === true, `PTC council execution: outer call with empty justification was not rejected: ${JSON.stringify(invalidResult ?? null).slice(0, 1200)}`)
    expect(/invalid justification/i.test(invalidText), `PTC council execution: outer precheck did not report invalid justification: ${JSON.stringify(invalidText.slice(0, 800))}`)
    expect(jobsAfterInvalid.length === 0, `PTC council execution: rejected outer call created jobs: ${JSON.stringify(jobsAfterInvalid)}`)
    expect(invalidDispatchEvents.length === 0, `PTC council execution: rejected outer call logged ${invalidDispatchEvents.length} PTC dispatch events`)

    const correctedId = `ptc-probe-outer-corrected-${randomUUID()}`
    const correctedResult = await executeOuter(correctedId, {
      code: councilCode,
      description: 'PTC probe corrected council call without invalid fields',
    })
    const correctedText = resultText(correctedResult)
    expect(correctedResult?.isError !== true, `PTC council execution: corrected run_code failed: ${JSON.stringify(correctedResult ?? null).slice(0, 1600)}`)
    const correctedEvents = guardAgent.session.snapshotEvents()
    const registered = correctedEvents.filter(event => event.type === 'job/registered' && event.data?.kind === 'council')
    const starts = correctedEvents.filter(event => event.type === 'tool/ptc-dispatch-start' && event.data?.name === COUNCIL_TOOL)
    const dispatches = correctedEvents.filter(event => event.type === 'tool/ptc-dispatch' && event.data?.name === COUNCIL_TOOL)
    const job = registered[0]?.data
    const jobId = job?.jobId
    const start = starts[0]?.data
    const dispatch = dispatches[0]?.data
    expect(registered.length === 1 && typeof jobId === 'string' && jobId.startsWith('council-'), `PTC council execution: expected one registered council job, got ${JSON.stringify(registered.map(event => event.data))}`)
    expect(starts.length === 1 && dispatches.length === 1, `PTC council execution: expected one inner council dispatch start/settle, got ${starts.length}/${dispatches.length}`)
    expect(job?.owner === guardSessionId && job?.toolCall?.rootCallId === correctedId && job?.toolCall?.callId === start?.subCallId, `PTC council execution: job correlation ${JSON.stringify({ owner: job?.owner, root: job?.toolCall?.rootCallId, call: job?.toolCall?.callId })} did not match the guard agent and corrected outer call ${JSON.stringify(correctedId)}`)
    expect(start?.rootCallId === correctedId && start?.parentCallId === correctedId && start?.arguments?.question === COUNCIL_QUESTION, `PTC council execution: inner council dispatch ${JSON.stringify(start)} did not correlate with the corrected call and question`)
    expect(dispatch?.subCallId === start?.subCallId && dispatch?.isError === false, `PTC council execution: inner council dispatch did not settle successfully for ${JSON.stringify(start?.subCallId)}`)
    expect(typeof jobId === 'string' && correctedText.includes(jobId) && /running/i.test(correctedText), `PTC council execution: corrected outer result lacks the running receipt for ${JSON.stringify(jobId)}: ${JSON.stringify(correctedText.slice(0, 1000))}`)
    const ownedBeforeWait = jobs.list(guardSessionId)
    expect(ownedBeforeWait.length === 1 && ownedBeforeWait[0].id === jobId && ownedBeforeWait[0].kind === 'council' && ownedBeforeWait[0].owner === guardSessionId && ownedBeforeWait[0].status === 'running', `PTC council execution: expected one running owned council job before release, got ${JSON.stringify(ownedBeforeWait)}`)

    let terminal = null
    if (typeof jobId === 'string') {
      const waiting = jobs.wait(jobId, RUN_TIMEOUT_MS, guardSessionId)
      state.councilGate.resolve()
      terminal = await withTimeout(waiting, RUN_TIMEOUT_MS + 1000, 'ptc probe council settlement')
      expect(terminal?.status === 'completed', `PTC council execution: council job ended ${JSON.stringify(terminal?.status)} detail=${JSON.stringify(terminal?.detail ?? null)}`)
    }
    const finalEvents = guardAgent.session.snapshotEvents()
    const registeredAfter = finalEvents.filter(event => event.type === 'job/registered' && event.data?.kind === 'council')
    const settledAfter = finalEvents.filter(event => event.type === 'job/settled' && event.data?.jobId === jobId)
    const finalJobs = jobs.list(guardSessionId)
    expect(registeredAfter.length === 1, `PTC council execution: council job registered ${registeredAfter.length} times`)
    expect(settledAfter.length === 1 && settledAfter[0].data?.status === 'completed', `PTC council execution: expected one completed job/settled event, got ${JSON.stringify(settledAfter.map(event => event.data))}`)
    expect(finalJobs.length === 1 && finalJobs[0].id === jobId && finalJobs[0].status === 'completed', `PTC council execution: expected one completed owned job after settlement, got ${JSON.stringify(finalJobs)}`)

    councilExecution = {
      sessionId: guardSessionId,
      invalid: { callId: invalidId, error: invalidText, jobs: jobsAfterInvalid.length, dispatchEvents: invalidDispatchEvents.length },
      corrected: { callId: correctedId, receipt: correctedText, starts: starts.length, dispatches: dispatches.length, jobId: jobId ?? null, status: ownedBeforeWait[0]?.status ?? null, terminal: terminal?.status ?? null },
      job: { owner: job?.owner ?? null, rootCallId: job?.toolCall?.rootCallId ?? null, callId: job?.toolCall?.callId ?? null, registered: registeredAfter.length, settled: settledAfter.length, remaining: finalJobs.length },
    }
  } catch (error) {
    failures.push(`probe-ptc: ${errorMessage(error)}`)
  } finally {
    state.councilGate?.resolve()
    for (const [name, fiber] of [['document-tool', documentToolFiber], ['skill-office', skillOfficeFiber]]) {
      if (fiber === undefined) continue
      try {
        await withTimeout(Promise.resolve(fiber.dispose()), DISPOSE_TIMEOUT_MS, `ptc probe ${name} plugin dispose`)
      } catch (error) {
        failures.push(`probe-ptc ${name} plugin cleanup: ${errorMessage(error)}`)
      }
    }
    if (typeof offCreated === 'function') {
      try { offCreated() } catch (error) { failures.push(`probe-ptc created listener cleanup: ${errorMessage(error)}`) }
    }
    if (typeof offGuardAgentCreated === 'function') {
      try { offGuardAgentCreated() } catch (error) { failures.push(`probe-ptc guard-agent listener cleanup: ${errorMessage(error)}`) }
    }
    if (jobs !== undefined && typeof guardSessionId === 'string' && typeof jobs.list === 'function') {
      try {
        const pending = jobs.list(guardSessionId).filter(job => job.status === 'running' || job.status === 'stopping')
        for (const job of pending) {
          jobs.kill(job.id, guardSessionId, 'ptc probe cleanup')
          const terminal = await withTimeout(jobs.wait(job.id, RUN_TIMEOUT_MS, guardSessionId), RUN_TIMEOUT_MS + 1000, 'ptc probe council cleanup wait')
          if (terminal?.status === 'running' || terminal?.status === 'stopping') failures.push(`probe-ptc council job cleanup: job ${job.id} remained ${terminal.status}`)
        }
      } catch (error) {
        failures.push(`probe-ptc council job cleanup: ${errorMessage(error)}`)
      }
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
    childRequests: state.childRequests,
    officeSkill: {
      expectedAfterSkill: OFFICE_LOADED_TOOLS,
      modelToolsAfterSkill: state.afterSkillTools,
      modelToolsAfterRead: state.finalTools,
      skillResultSeenBeforeRead: state.skillResultSeenBeforeRead,
      documentToolsHiddenBeforeSkill: !state.firstTools.some(name => DOCUMENT_TOOLS.includes(name)),
      documentGuard: state.documentGuard,
      childDocumentRegistrations: {
        beforeOffice: state.childDocumentToolsBeforeOffice,
        afterOffice: state.childDocumentToolsAfterOffice,
      },
      globalDocumentRegistrations: {
        beforeOffice: state.globalDocumentToolsBeforeOffice,
        atFirstRequest: state.globalDocumentToolsAtFirstRequest,
        afterOffice: state.globalDocumentToolsAfterOffice,
        afterRun: state.globalDocumentToolsAfterRun,
      },
      parentDocumentRegistrations: {
        beforeOffice: state.parentDocumentToolsBeforeOffice,
        afterRun: state.parentDocumentToolsAfterRun,
      },
    },
    reportToParentVisible: state.firstTools.includes(FEEDBACK_TOOL),
    toolCallIssued: state.toolCallIssued,
    councilGuard,
    councilExecution,
    secondRequestSawReadResult: state.secondRequestSeesTarget,
    orchestrator: {
      status: batch?.results?.[0]?.result?.value?.status ?? null,
      isError: batch?.results?.[0]?.result?.isError === true,
    },
    modelCalls: calls.map(call => ({ sessionId: call.sessionId, tools: call.tools, parent: call.parent })),
    failures,
  }
}
