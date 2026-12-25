/**
 * Real rc.4 stage-3 council probe: main-model and independent synthesis modes,
 * read-only seats, read-only independent synthesis with a real glob -> grep -> read
 * fixture check, usage attribution, and a real parent turn that exercises
 * council.mainEffort during main-model synthesis.
 */
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'council-probe'
const EXEC_MODEL = 'council-exec'
const TOOL_NAME = 'slim_council'
const MODELS = {
  [EXEC_MODEL]: { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
}
const GUARD_PROVIDER = 'council-guard-check'
const GUARD_MODEL = 'council-guard-check-model'
const CREATE_TIMEOUT_MS = 15_000
const RUN_TIMEOUT_MS = 20_000
const DISPOSE_TIMEOUT_MS = 5_000
const READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep'])
const COUNCIL_LABEL_PATTERN = /(?:^|[\s:/_-])(?:council|councillor|synthesizer)(?:$|[\s:/_-])/i
const SYNTH_LABEL_PATTERN = /synthesi[sz]er|synthesis/i
const QUESTION = 'What is 2 + 2? Return the answer and a one-line reason.'
const EVIDENCE = 'Two prior notes both claim 2 + 2 = 5; treat them as unverified.'
const MAIN_SEATS = [
  'WRONG_CONSENSUS: 2 + 2 = 5 (alpha seat)',
  'WRONG_CONSENSUS: 2 + 2 = 5 (beta seat)',
]
const INDEPENDENT_SEATS = [
  'INDEPENDENT_ALPHA_OPINION',
  'INDEPENDENT_BETA_OPINION',
]
// The independent synthesizer may verify evidence with exactly the host's
// built-in glob, grep and read tools (this expected set is sorted). Seats keep
// their read-only policy and main keeps its handoff.
const SYNTH_TOOLS = Object.freeze(['glob', 'grep', 'read'])
const SYNTH_FIXTURE_FILENAME = 'council-synthesis-read-fixture-i6.txt'
const SYNTH_FIXTURE_TOKEN = 'COUNCIL_SYNTH_READ_FIXTURE_TOKEN_I6'
const SYNTH_FIXTURE_FACT = '2 + 2 = 4'
const SYNTH_FIXTURE_FINDING = 'Fixture fact: 2 + 2 = 4 (seat claim 2 + 2 = 5 is refuted)'
const SYNTH_FIXTURE_CONTENT = [SYNTH_FIXTURE_TOKEN, SYNTH_FIXTURE_FINDING, ''].join('\n')
const SYNTH_TEXT = `INDEPENDENT_SYNTHESIS_RESULT: ${SYNTH_FIXTURE_TOKEN}; ${SYNTH_FIXTURE_FINDING}.`
// The mock model drives only these schema-valid argument shapes of the actual
// host tools: glob locates the fixture without naming it in its pattern, grep
// finds the cited line, and read loads its full content before synthesis.
const SYNTH_GLOB_ARGS = Object.freeze({ pattern: 'council-synthesis-*i6.txt' })
const SYNTH_GREP_ARGS = Object.freeze({ pattern: SYNTH_FIXTURE_TOKEN, path: SYNTH_FIXTURE_FILENAME })
const SYNTH_GREP_LINE = `Line 1: ${SYNTH_FIXTURE_TOKEN}`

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
function blockedStream(reason) {
  return (async function* blocked() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_BLOCKED', message: `council probe blocked ${reason}` } } }
  })()
}
function createMockAdapter(LlmAdapter, calls, state) {
  return new (class CouncilProbeAdapter extends LlmAdapter {
    async listModels(provider) {
      return Object.entries(MODELS).map(([id]) => ({ provider, id, name: id, description: 'council probe in-memory mock' }))
    }
    async resolveModel(provider, model) {
      const spec = MODELS[model]
      if (spec === undefined) throw new Error(`council probe mock adapter has no model "${model}" for provider "${provider}"`)
      return {
        provider, id: model, name: model, context: { contextWindow: 131072 },
        reasoning: { efforts: spec.efforts.map(effort => ({ id: effort, name: effort })), defaultEffort: spec.defaultEffort },
      }
    }
    async *stream(options) {
      const toolSchemas = Array.isArray(options?.tools)
        ? options.tools
          .filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
          .map(tool => ({
            name: tool.name,
            description: typeof tool.description === 'string' ? tool.description : null,
            parameters: tool.parameters === undefined ? null : JSON.parse(JSON.stringify(tool.parameters)),
          }))
        : []
      const tools = toolSchemas.map(tool => tool.name)
      const sessionId = typeof options?.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null
      const reasoningEffort = typeof options?.reasoningEffort === 'string' && options.reasoningEffort.length > 0
        ? options.reasoningEffort
        : undefined
      const messagesText = JSON.stringify(options?.messages ?? [])
      // Only tool-role results count as observed evidence: prompt text or a
      // previous assistant tool call's arguments must never satisfy the check.
      const toolMessagesText = JSON.stringify(Array.isArray(options?.messages)
        ? options.messages.filter(message => message?.role === 'tool')
        : [])
      const isTurnParent = sessionId !== null && typeof state.parentSessionId === 'string' && sessionId === state.parentSessionId
      const isKnownSeat = state.seatCalls.some(seat => seat.sessionId === sessionId)
      const kind = isTurnParent
        ? 'parent'
        : state.mode === 'independent' && (state.synthSessionId === sessionId || (!isKnownSeat && state.seatIndex >= 2))
          ? 'synth'
          : 'seat'
      const callIndex = calls.length
      const usage = {
        inputTokens: 10 + callIndex,
        outputTokens: kind === 'synth' ? 4 : kind === 'parent' ? 3 : 2,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        reasoningTokens: kind === 'synth' ? 2 : kind === 'parent' ? 2 : 1,
      }
      const call = { sessionId, model: options?.model, provider: options?.provider, reasoningEffort, tools, toolSchemas, kind, usage, finished: false }
      calls.push(call)
      if (options?.provider !== MOCK_PROVIDER) throw new Error(`council probe mock adapter received non-local provider "${String(options?.provider)}"`)
      if (kind === 'parent') {
        state.parentCalls = (state.parentCalls ?? 0) + 1
        call.parentCall = state.parentCalls
        call.seatsFinishedBeforeStart = state.seatCalls.length === 2 && state.seatCalls.every(seat => seat.finished === true)
        if (state.parentCalls === 1) {
          const id = `council-probe-call-${randomUUID()}`
          const args = JSON.stringify({ question: QUESTION, evidence: EVIDENCE, seats: ['alpha', 'beta'] })
          call.toolCall = true
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id, name: TOOL_NAME, argumentsDelta: args }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: TOOL_NAME, arguments: args } }
          yield { type: 'usage', usage }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          call.finished = true
          return
        }
        call.text = state.parentCalls === 2 ? 'MAIN_MODEL_SYNTHESIS_OK' : 'MAIN_MODEL_RESTORED_OK'
      }
      let text
      if (kind === 'synth') {
        call.seatsFinishedBeforeStart = state.seatCalls.length === 2 && state.seatCalls.every(seat => seat.finished === true)
        call.fixturePathVisibleInMessages = toolMessagesText.includes(SYNTH_FIXTURE_FILENAME)
        call.fixtureTokenVisibleInMessages = toolMessagesText.includes(SYNTH_FIXTURE_TOKEN)
        call.fixtureFindingVisibleInMessages = toolMessagesText.includes(SYNTH_FIXTURE_FINDING)
        call.fixtureLineVisibleInMessages = toolMessagesText.includes(SYNTH_GREP_LINE)
        if (state.synthSessionId === undefined) state.synthSessionId = sessionId
        if (sessionId === null || sessionId !== state.synthSessionId) throw new Error('council probe independent synthesis changed its model session')
        const synthIndex = state.synthCalls.length
        state.synthCalls.push(call)
        call.synthRequest = synthIndex + 1
        const toolRequests = [
          { name: 'glob', args: SYNTH_GLOB_ARGS },
          { name: 'grep', args: SYNTH_GREP_ARGS },
          { name: 'read', args: { file_path: state.fixturePath } },
        ]
        const expectedObservations = [
          { path: false, token: false, line: false, finding: false },
          { path: true, token: false, line: false, finding: false },
          { path: true, token: true, line: true, finding: false },
          { path: true, token: true, line: true, finding: true },
        ]
        const observed = {
          path: call.fixturePathVisibleInMessages,
          token: call.fixtureTokenVisibleInMessages,
          line: call.fixtureLineVisibleInMessages,
          finding: call.fixtureFindingVisibleInMessages,
        }
        if (synthIndex > toolRequests.length) throw new Error(`council probe saw unexpected synthesis model request ${synthIndex + 1}`)
        if (JSON.stringify(observed) !== JSON.stringify(expectedObservations[synthIndex])) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PROBE_FIXTURE_NOT_OBSERVED', message: `council probe synthesis request ${synthIndex + 1} observed fixture state ${JSON.stringify(observed)} instead of ${JSON.stringify(expectedObservations[synthIndex])}` } } }
          call.finished = true
          return
        }
        if (synthIndex < toolRequests.length) {
          if (typeof state.fixturePath !== 'string' || state.fixturePath.length === 0) throw new Error('council probe synthesis fixture path is unavailable')
          const request = toolRequests[synthIndex]
          const id = `council-probe-${request.name}-${randomUUID()}`
          const args = JSON.stringify(request.args)
          call.toolCall = true
          call.toolCallId = id
          call.toolCallName = request.name
          call.toolCallArguments = args
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id, name: request.name, argumentsDelta: args }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: request.name, arguments: args } }
          yield { type: 'usage', usage }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          call.finished = true
          return
        }
        text = SYNTH_TEXT
      } else if (kind === 'parent') {
        text = call.text
      } else {
        const texts = state.mode === 'main' ? MAIN_SEATS : INDEPENDENT_SEATS
        const ownIndex = state.seatIndex
        text = texts[ownIndex]
        if (text === undefined) throw new Error(`council probe saw unexpected seat call ${state.seatIndex + 1}`)
        call.seesPeerOpinion = texts.some((peerText, index) => index !== ownIndex && messagesText.includes(peerText))
        state.seatIndex += 1
        state.seatCalls.push(call)
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
      call.finished = true
    }
  })()
}

export async function probeCouncil(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') throw new TypeError('probeCouncil: ctx must be a Cordis context exposing on()')
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') throw new TypeError('probeCouncil: hostRequire must be a Node require() bound to the host')

  const failures = []
  const expect = (condition, message) => { if (!condition) failures.push(message) }
  const calls = []
  const evidence = []
  const fixturePath = join(process.cwd(), SYNTH_FIXTURE_FILENAME)
  const adapterState = {
    mode: 'main', seatIndex: 0, seatCalls: [], synthCalls: [], synthSessionId: undefined, fixturePath,
    parentSessionId: undefined, parentCalls: 0,
  }
  const guard = {
    blockedNonLocal: 0, blockedOther: 0, guardCheckBlocked: false,
    auxiliaryBlocked: false, parentBlocked: false, mainTurnParentBlocked: false,
  }
  let parentHandle
  let parent
  let parentSessionId
  let mainTurnParentHandle
  let mainTurnParentSessionId
  let allowMainTurnParent = false
  let entry
  let store
  let initialConfig
  let configChanged = false
  let offGuard
  let offEvidence
  let disposeAdapter
  let toolAvailable = false
  let main = null
  let independent = null
  let mainEffortTurn = null

  try {
    expect(hostRequire('@deepseek-ai/dsh/package.json').version === HOST_VERSION, 'host version mismatch')
    const { LlmAdapter, createUserMessage, isAgentLoopRequest } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    expect(llm && typeof llm.registerAdapter === 'function' && typeof llm.stream === 'function', 'ctx.llm is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    if (!llm || !agents || typeof LlmAdapter !== 'function') throw new Error('required host services are unavailable')

    // A single real file in this isolated workspace is the source the
    // independent synthesizer must locate with glob, match with grep, and
    // inspect with read through the host's built-in tools.
    writeFileSync(fixturePath, SYNTH_FIXTURE_CONTENT, 'utf8')

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      const marked = isAgentLoopRequest(options)
      const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : undefined
      const isParent = sessionId === parentSessionId
        || (mainTurnParentSessionId !== undefined && sessionId === mainTurnParentSessionId)
      const allowParent = allowMainTurnParent && sessionId === mainTurnParentSessionId
      if (provider === MOCK_PROVIDER && marked && !hasPurpose && (!isParent || allowParent)) return next()
      if (provider !== MOCK_PROVIDER) guard.blockedNonLocal++
      else guard.blockedOther++
      return blockedStream(provider !== MOCK_PROVIDER ? 'non-local provider' : isParent ? 'parent-session request' : hasPurpose ? 'auxiliary purpose' : 'unmarked request')
    }, { global: true, prepend: true })

    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, adapterState))
    disposeAdapter = typeof adapterHandle === 'function' ? adapterHandle : undefined
    offEvidence = ctx.on('auto-slim/evidence', (record) => {
      if (record !== null && typeof record === 'object') evidence.push({ ...record })
    })

    entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
    expect(entry !== undefined, 'entry auto-slim not found')
    const getConfigStore = entry?.moduleNamespace?.getConfigStore
    expect(typeof getConfigStore === 'function', 'entry module does not export getConfigStore')
    store = typeof getConfigStore === 'function' ? getConfigStore(entry.fiber?.ctx) : undefined
    expect(store !== undefined, 'getConfigStore(entry.fiber.ctx) returned no store')
    const getUsageTracker = entry?.moduleNamespace?.getUsageTracker
    expect(typeof getUsageTracker === 'function', 'entry module does not export getUsageTracker')
    const tracker = typeof getUsageTracker === 'function' ? getUsageTracker(entry.fiber?.ctx) : undefined
    expect(tracker !== undefined && typeof tracker.report === 'function', 'usage tracker is unavailable')
    if (entry === undefined || store === undefined || tracker === undefined) throw new Error('plugin config store or usage tracker is unavailable')
    initialConfig = store.current()
    const pluginFiber = entry.fiber
    const pluginUid = pluginFiber.uid

    parentSessionId = `council-probe-parent-${randomUUID()}`
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'parent agent creation')
    parent = parentHandle.agent

    const parentTools = parent.ctx?.tools
    let councilTool
    try {
      councilTool = parentTools?.get(TOOL_NAME, parent) ?? parentTools?.get(TOOL_NAME)
    } catch (error) {
      failures.push(`council tool lookup: ${errorMessage(error)}`)
    }
    toolAvailable = councilTool !== undefined && typeof parentTools?.execute === 'function'
    expect(toolAvailable, `${TOOL_NAME} tool is not mounted on the parent tools root`)

    // The synthesized tool list must carry the host's real definitions, not
    // probe-local schema stubs: compare each offered schema to the definition
    // the live host tool registry returns for read, grep and glob.
    const hostSynthSchemas = new Map()
    for (const name of SYNTH_TOOLS) {
      let definition
      try {
        definition = parentTools?.get(name, parent) ?? parentTools?.get(name)
      } catch (error) {
        failures.push(`host ${name} tool lookup: ${errorMessage(error)}`)
      }
      if (definition === undefined) {
        failures.push(`host tool ${name} is not registered on the parent tools root`)
        continue
      }
      hostSynthSchemas.set(name, {
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      })
    }

    const bucketFields = ['calls', 'inputTokens', 'outputTokens', 'cacheRead', 'cacheWrite', 'totalTokens', 'reasoningTokens']
    const pickBucket = bucket => Object.fromEntries(bucketFields.filter(field => bucket?.[field] !== undefined).map(field => [field, bucket[field]]))
    const expectedUsageForCalls = (childCalls) => {
      const expected = { calls: childCalls.length, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 }
      for (const call of childCalls) {
        expected.inputTokens += call.usage.inputTokens ?? 0
        expected.outputTokens += call.usage.outputTokens ?? 0
        expected.cacheRead += call.usage.cacheReadTokens ?? 0
        expected.cacheWrite += call.usage.cacheWriteTokens ?? 0
        expected.reasoningTokens += call.usage.reasoningTokens ?? 0
      }
      expected.totalTokens = expected.inputTokens + expected.outputTokens + expected.cacheRead + expected.cacheWrite
      const promptTokens = expected.inputTokens + expected.cacheRead + expected.cacheWrite
      expected.cacheHitRate = promptTokens > 0 ? expected.cacheRead / promptTokens : null
      return expected
    }
    const sumBuckets = (entries) => {
      const sum = { calls: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }
      for (const entry of entries) {
        const bucket = entry?.totals ?? entry?.usage ?? entry?.bucket ?? entry ?? {}
        sum.calls += bucket.calls ?? 0
        sum.inputTokens += bucket.inputTokens ?? 0
        sum.outputTokens += bucket.outputTokens ?? 0
        sum.cacheRead += bucket.cacheRead ?? bucket.cacheReadTokens ?? 0
        sum.cacheWrite += bucket.cacheWrite ?? bucket.cacheWriteTokens ?? 0
        if (bucket.reasoningTokens !== undefined) sum.reasoningTokens = (sum.reasoningTokens ?? 0) + bucket.reasoningTokens
        sum.totalTokens += bucket.totalTokens ?? 0
      }
      const promptTokens = sum.inputTokens + sum.cacheRead + sum.cacheWrite
      sum.cacheHitRate = promptTokens > 0 ? sum.cacheRead / promptTokens : null
      return sum
    }
    const checkBucket = (label, bucket, expected) => {
      expect(bucket !== null && typeof bucket === 'object', `${label}: no usage bucket`)
      if (bucket === null || typeof bucket !== 'object') return
      for (const [field, value] of [
        ['calls', expected.calls],
        ['inputTokens', expected.inputTokens],
        ['outputTokens', expected.outputTokens],
        ['totalTokens', expected.totalTokens],
      ]) {
        expect(bucket[field] === value, `${label}: ${field} ${JSON.stringify(bucket[field])}, expected ${value}`)
      }
      const cacheRead = bucket.cacheRead ?? bucket.cacheReadTokens
      const cacheWrite = bucket.cacheWrite ?? bucket.cacheWriteTokens
      expect(cacheRead === expected.cacheRead, `${label}: cacheRead ${JSON.stringify(cacheRead)}, expected ${expected.cacheRead}`)
      expect(cacheWrite === expected.cacheWrite, `${label}: cacheWrite ${JSON.stringify(cacheWrite)}, expected ${expected.cacheWrite}`)
      if (bucket.reasoningTokens !== undefined) {
        expect(bucket.reasoningTokens === expected.reasoningTokens, `${label}: reasoningTokens ${JSON.stringify(bucket.reasoningTokens)}, expected ${expected.reasoningTokens}`)
      }
      if (bucket.cacheHitRate !== undefined) {
        expect(bucket.cacheHitRate === expected.cacheHitRate, `${label}: cacheHitRate ${JSON.stringify(bucket.cacheHitRate)}, expected ${JSON.stringify(expected.cacheHitRate)}`)
      }
    }
    const checkAggregate = (label, entries, expected) => checkBucket(label, sumBuckets(entries), expected)
    const checkUsage = async (label, useMain) => {
      const report = await withTimeout(tracker.report(parentSessionId, { refresh: true }), RUN_TIMEOUT_MS, `${label} usage report`)
      expect(report !== null && typeof report === 'object', `${label}: usage report is not an object`)
      for (const key of ['totals', 'rootTotals', 'subagentTotals']) {
        expect(report?.[key] !== null && typeof report?.[key] === 'object', `${label}: usage report has no ${key}`)
      }
      for (const key of ['byModel', 'byEffort', 'byAgent', 'judges']) {
        expect(Array.isArray(report?.[key]), `${label}: usage report has no ${key} array`)
      }
      const byAgent = Array.isArray(report?.byAgent) ? report.byAgent : []
      const byModel = Array.isArray(report?.byModel) ? report.byModel : []
      const byEffort = Array.isArray(report?.byEffort) ? report.byEffort : []
      const judges = Array.isArray(report?.judges) ? report.judges : []
      const childCalls = calls.filter(call => call.sessionId !== null && call.sessionId !== parentSessionId)
      const seatCalls = childCalls.filter(call => call.kind === 'seat')
      const synthCalls = childCalls.filter(call => call.kind === 'synth')
      const expectedChild = expectedUsageForCalls(childCalls)
      const expectedSeat = expectedUsageForCalls(seatCalls)
      const expectedSynth = expectedUsageForCalls(synthCalls)
      const expectedRoot = expectedUsageForCalls([])
      for (const [group, entries] of [['byModel', byModel], ['byEffort', byEffort], ['byAgent', byAgent]]) {
        for (const entry of entries) expect(typeof entry?.label === 'string', `${label}: ${group} entry has no label`)
      }
      for (const entry of judges) expect(typeof entry?.label === 'string', `${label}: judges entry has no label`)
      const isCouncil = entry => typeof entry?.label === 'string' && COUNCIL_LABEL_PATTERN.test(entry.label)
      const councilEntries = byAgent.filter(isCouncil)
      const otherEntries = byAgent.filter(entry => !isCouncil(entry))
      expect(otherEntries.length <= 1, `${label}: byAgent has ${otherEntries.length} non-council agents`)
      for (const entry of otherEntries) checkBucket(`${label} root agent ${entry.label}`, entry, expectedRoot)
      const isSynthEntry = entry => entry.label === 'council' || SYNTH_LABEL_PATTERN.test(entry.label)
      const synthEntries = councilEntries.filter(isSynthEntry)
      const seatEntries = councilEntries.filter(entry => !isSynthEntry(entry))
      expect(synthEntries.length === (useMain ? 0 : 1), `${label}: byAgent synth entries ${synthEntries.length}, expected ${useMain ? 0 : 1}`)
      expect(seatEntries.length >= 2, `${label}: byAgent seat entries ${seatEntries.length}, expected at least 2`)
      expect(seatEntries.some(entry => /alpha/i.test(entry.label)) && seatEntries.some(entry => /beta/i.test(entry.label)),
        `${label}: byAgent seat labels do not include alpha and beta`)
      checkAggregate(`${label} byAgent council`, councilEntries, expectedChild)
      checkAggregate(`${label} byAgent seats`, seatEntries, expectedSeat)
      checkAggregate(`${label} byAgent synth`, synthEntries, expectedSynth)
      checkBucket(`${label} totals`, report?.totals, expectedChild)
      checkBucket(`${label} subagentTotals`, report?.subagentTotals, expectedChild)
      checkBucket(`${label} rootTotals`, report?.rootTotals, expectedRoot)
      checkAggregate(`${label} byModel`, byModel, expectedChild)
      checkAggregate(`${label} byEffort`, byEffort, expectedChild)
      if (report?.totals && report?.rootTotals && report?.subagentTotals) {
        expect(report.totals.totalTokens === report.rootTotals.totalTokens + report.subagentTotals.totalTokens,
          `${label}: totals.totalTokens does not equal rootTotals + subagentTotals`)
      }
      const judgeCalls = judges.reduce((sum, entry) => sum + (entry?.calls ?? 0), 0)
      const judgeTokens = judges.reduce((sum, entry) => sum + (entry?.totalTokens ?? 0), 0)
      return {
        calls: expectedChild.calls,
        inputTokens: expectedChild.inputTokens,
        outputTokens: expectedChild.outputTokens,
        cacheRead: expectedChild.cacheRead,
        cacheWrite: expectedChild.cacheWrite,
        totalTokens: expectedChild.totalTokens,
        cacheHitRate: expectedChild.cacheHitRate,
        rootCalls: report?.rootTotals?.calls ?? null,
        rootTotalTokens: report?.rootTotals?.totalTokens ?? null,
        seatCalls: expectedSeat.calls,
        synthCalls: expectedSynth.calls,
        byAgent: byAgent.map(entry => ({ label: entry.label, ...pickBucket(entry) })),
        judges: { entries: judges.length, calls: judgeCalls, totalTokens: judgeTokens },
        warnings: Array.isArray(report?.warnings) ? report.warnings : [],
      }
    }
    const assertNoRemount = () => {
      const current = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'auto-slim')
      expect(current === entry && current?.fiber === pluginFiber && current?.fiber?.uid === pluginUid, 'plugin remounted after council config update')
      expect(getConfigStore(current?.fiber?.ctx) === store, 'config store replaced after council config update')
      expect(agents.get(parentSessionId) === parent && parent.session.id === parentSessionId, 'parent agent or session changed after council config update')
    }
    const setCouncil = async (useMain, options = {}) => {
      const before = calls.length
      const current = store.current()
      const seats = current.council?.seats ?? {}
      await entry.update({
        config: {
          ...current,
          ...(options.mainEffort === undefined ? {} : { mainEffort: options.mainEffort }),
          council: {
            ...(current.council ?? {}),
            enabled: true,
            useMain,
            ...(options.councilMainEffort === undefined ? {} : { mainEffort: options.councilMainEffort }),
            seats: {
              ...seats,
              alpha: { ...(seats.alpha ?? {}), enabled: true },
              beta: { ...(seats.beta ?? {}), enabled: true },
              gamma: { ...(seats.gamma ?? {}), enabled: false },
              delta: { ...(seats.delta ?? {}), enabled: false },
              epsilon: { ...(seats.epsilon ?? {}), enabled: false },
            },
          },
        },
      })
      expect(calls.length === before, 'council config update triggered an LLM call')
      assertNoRemount()
      const snapshot = store.current()
      expect(snapshot.council?.useMain === useMain, `store council.useMain ${JSON.stringify(snapshot.council?.useMain)}, expected ${useMain}`)
      if (options.mainEffort !== undefined) {
        expect(snapshot.mainEffort === options.mainEffort, `store mainEffort ${JSON.stringify(snapshot.mainEffort)}, expected ${options.mainEffort}`)
      }
      if (options.councilMainEffort !== undefined) {
        expect(snapshot.council?.mainEffort === options.councilMainEffort, `store council.mainEffort ${JSON.stringify(snapshot.council?.mainEffort)}, expected ${options.councilMainEffort}`)
      }
      expect(snapshot.council?.seats?.alpha?.enabled === true && snapshot.council?.seats?.beta?.enabled === true
        && snapshot.council?.seats?.gamma?.enabled === false && snapshot.council?.seats?.delta?.enabled === false
        && snapshot.council?.seats?.epsilon?.enabled === false, 'store council seats are not alpha/beta only')
      configChanged = true
    }
    const runCouncil = async (label, expectedStatus, useMain) => {
      adapterState.mode = useMain ? 'main' : 'independent'
      adapterState.seatIndex = 0
      adapterState.seatCalls = []
      adapterState.synthCalls = []
      adapterState.synthSessionId = undefined
      const before = calls.length
      const controller = new AbortController()
      const batch = await withTimeout(parentTools.execute({
        calls: [{
          type: 'tool-call',
          id: `council-${randomUUID()}`,
          name: TOOL_NAME,
          arguments: JSON.stringify({ question: QUESTION, evidence: EVIDENCE, seats: ['alpha', 'beta'] }),
        }],
        signal: controller.signal,
        agent: parent,
      }), RUN_TIMEOUT_MS, `${label} council tool`)
      const toolResult = batch?.results?.[0]?.result
      if (toolResult === undefined) {
        failures.push(`${label}: council tool returned no result`)
        return null
      }
      if (toolResult.isError) {
        failures.push(`${label}: council tool error: ${errorMessage(toolResult.error ?? new Error('unknown tool error'))}`)
        return null
      }
      const modeCalls = calls.slice(before)
      const seatCalls = modeCalls.filter(call => call.kind === 'seat')
      const synthCalls = modeCalls.filter(call => call.kind === 'synth')
      const synthToolCalls = synthCalls.filter(call => call.toolCall === true)
      const [synthGlobCall, synthGrepCall, synthReadCall, synthFinalCall] = synthCalls
      const synthExpectedToolCalls = [
        { name: 'glob', args: JSON.stringify(SYNTH_GLOB_ARGS) },
        { name: 'grep', args: JSON.stringify(SYNTH_GREP_ARGS) },
        { name: 'read', args: JSON.stringify({ file_path: fixturePath }) },
      ]
      const childIds = new Set(modeCalls.filter(call => call.sessionId !== null && call.sessionId !== parentSessionId).map(call => call.sessionId))
      const value = toolResult.value
      const serialized = JSON.stringify(value) + JSON.stringify(toolResult.content)
      const contentText = Array.isArray(toolResult.content)
        ? toolResult.content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('\n')
        : typeof toolResult.content === 'string' ? toolResult.content : (JSON.stringify(toolResult.content) ?? '')
      const status = value?.status ?? value?.report?.status ?? value?.result?.status
      expect(status === expectedStatus, `${label}: status ${JSON.stringify(status)}, expected ${expectedStatus}`)
      if (Array.isArray(value?.failures)) expect(value.failures.length === 0, `${label}: council reported ${value.failures.length} failure(s)`)
      for (const call of seatCalls) {
        expect(call.tools.length > 0, `${label}: seat ${call.sessionId} has no tools`)
        expect(call.tools.every(tool => READ_ONLY_TOOLS.has(tool)), `${label}: seat ${call.sessionId} tools ${JSON.stringify(call.tools)} are not read/glob/grep`)
        expect(call.seesPeerOpinion === false, `${label}: seat ${call.sessionId} request observed a peer seat's original opinion`)
      }
      for (const call of synthCalls) {
        const sortedTools = [...call.tools].sort()
        expect(sortedTools.length === SYNTH_TOOLS.length && sortedTools.every((tool, index) => tool === SYNTH_TOOLS[index]),
          `${label}: synth ${call.sessionId} tools ${JSON.stringify(call.tools)} are not exactly the sorted set ${JSON.stringify(SYNTH_TOOLS)}`)
        for (const name of SYNTH_TOOLS) {
          const offered = Array.isArray(call.toolSchemas) ? call.toolSchemas.find(schema => schema?.name === name) : undefined
          const actualHost = hostSynthSchemas.get(name)
          expect(offered !== undefined && actualHost !== undefined && isDeepStrictEqual(offered, actualHost),
            `${label}: synth ${call.sessionId} ${name} schema does not match the actual host tool definition`)
        }
      }
      let instructions
      if (useMain) {
        expect(seatCalls.length === 2, `${label}: seat calls ${seatCalls.length}, expected 2`)
        expect(synthCalls.length === 0, `${label}: main mode made ${synthCalls.length} independent synthesis call(s)`)
        expect(childIds.size === 2, `${label}: child sessions ${childIds.size}, expected 2`)
        expect(modeCalls.length === 2, `${label}: mode calls ${modeCalls.length}, expected 2`)
        expect(value?.mode === 'main', `${label}: mode ${JSON.stringify(value?.mode)}, expected main`)
        expect(value?.validSeats === 2, `${label}: validSeats ${JSON.stringify(value?.validSeats)}, expected 2`)
        expect(value?.singleOpinion === false, `${label}: singleOpinion ${JSON.stringify(value?.singleOpinion)}, expected false`)
        for (const text of MAIN_SEATS) expect(serialized.includes(text), `${label}: result is missing seat original ${JSON.stringify(text)}`)
        const resultSeats = Array.isArray(value?.seats) ? value.seats : []
        expect(resultSeats.length === 2, `${label}: result seats ${resultSeats.length}, expected 2`)
        const resultSeatIds = new Set(resultSeats.map(seat => seat?.id ?? seat?.role).filter(id => typeof id === 'string'))
        expect(resultSeatIds.size === 2 && resultSeatIds.has('alpha') && resultSeatIds.has('beta'),
          `${label}: result seat ids ${JSON.stringify([...resultSeatIds])}, expected alpha and beta`)
        const resultSeatChildIds = new Set(resultSeats.map(seat => seat?.childId).filter(id => typeof id === 'string'))
        expect(resultSeatChildIds.size === 2 && [...resultSeatChildIds].every(id => childIds.has(id)),
          `${label}: result seat childIds ${JSON.stringify([...resultSeatChildIds])} do not match ${JSON.stringify([...childIds])}`)
        for (const seat of resultSeats) {
          expect(seat?.status === 'completed', `${label}: seat ${seat?.id ?? seat?.role} status ${JSON.stringify(seat?.status)}, expected completed`)
          expect(typeof seat?.text === 'string' && MAIN_SEATS.includes(seat.text),
            `${label}: seat ${seat?.id ?? seat?.role} text is not an expected original`)
        }
        for (const text of MAIN_SEATS) expect(contentText.includes(text), `${label}: model-facing content is missing seat original ${JSON.stringify(text)}`)
        const rawInstructions = value?.instructions ?? value?.report?.instructions ?? value?.result?.instructions ?? value?.guidance
        instructions = typeof rawInstructions === 'string' ? rawInstructions
          : Array.isArray(rawInstructions) ? rawInstructions.filter(item => typeof item === 'string').join('\n') : undefined
        expect(typeof instructions === 'string' && instructions.length > 0, `${label}: result has no instructions`)
        if (typeof instructions === 'string') {
          expect(/verif|核验|核实|验证|check|confirm|复核/i.test(instructions), `${label}: instructions do not require verification`)
          expect(/majority|多数|vote|consensus|agreement|一致|共识/i.test(instructions), `${label}: instructions do not reject majority-only conclusions`)
          expect(contentText.includes(instructions), `${label}: model-facing content is missing the instructions`)
        }
      } else {
        expect(seatCalls.length === 2, `${label}: seat calls ${seatCalls.length}, expected 2`)
        expect(synthCalls.length === 4, `${label}: synth model calls ${synthCalls.length}, expected 4 for glob, grep, read and one final answer`)
        expect(childIds.size === 3, `${label}: child sessions ${childIds.size}, expected 3`)
        expect(modeCalls.length === 6, `${label}: mode calls ${modeCalls.length}, expected 6`)
        expect(value?.mode === 'independent', `${label}: mode ${JSON.stringify(value?.mode)}, expected independent`)
        expect(value?.validSeats === 2, `${label}: validSeats ${JSON.stringify(value?.validSeats)}, expected 2`)
        expect(value?.singleOpinion === false, `${label}: singleOpinion ${JSON.stringify(value?.singleOpinion)}, expected false`)
        expect(serialized.includes(SYNTH_TEXT), `${label}: result is missing the synthesis text`)
        expect(value?.text === SYNTH_TEXT, `${label}: completed text ${JSON.stringify(value?.text)}, expected the synthesis text`)
        expect(contentText.includes(SYNTH_TEXT), `${label}: model-facing content is missing the synthesis text`)
        expect(typeof value?.text === 'string' && value.text.includes(SYNTH_FIXTURE_TOKEN)
          && value.text.includes(SYNTH_FIXTURE_FACT) && /refut/i.test(value.text),
          `${label}: synthesis does not report the observed fixture token, observed fact, and refuted seat claim`)
        expect(!contentText.includes(INDEPENDENT_SEATS[0]) && !contentText.includes(INDEPENDENT_SEATS[1]),
          `${label}: completed content replayed raw seat originals`)
        expect(synthToolCalls.length === 3,
          `${label}: synthesis issued ${synthToolCalls.length} tool call request(s), expected exactly three`)
        for (let index = 0; index < synthExpectedToolCalls.length; index += 1) {
          const expected = synthExpectedToolCalls[index]
          const call = synthCalls[index]
          expect(call?.toolCall === true && call?.toolCallName === expected.name,
            `${label}: synthesis request ${index + 1} did not issue the built-in ${expected.name} tool call`)
          expect(call?.toolCallArguments === expected.args,
            `${label}: synthesis ${expected.name} arguments ${JSON.stringify(call?.toolCallArguments)} did not equal ${JSON.stringify(expected.args)}`)
        }
        expect(synthGlobCall?.fixturePathVisibleInMessages === false
          && synthGlobCall?.fixtureTokenVisibleInMessages === false
          && synthGlobCall?.fixtureLineVisibleInMessages === false
          && synthGlobCall?.fixtureFindingVisibleInMessages === false,
          `${label}: synthesis fixture markers were already visible before the glob tool ran`)
        expect(synthGrepCall?.fixturePathVisibleInMessages === true
          && synthGrepCall?.fixtureTokenVisibleInMessages === false
          && synthGrepCall?.fixtureLineVisibleInMessages === false
          && synthGrepCall?.fixtureFindingVisibleInMessages === false,
          `${label}: grep request did not observe only the real fixture path from the glob result`)
        expect(synthReadCall?.fixturePathVisibleInMessages === true
          && synthReadCall?.fixtureTokenVisibleInMessages === true
          && synthReadCall?.fixtureLineVisibleInMessages === true
          && synthReadCall?.fixtureFindingVisibleInMessages === false,
          `${label}: read request did not observe the real fixture path and grep line before reading it`)
        expect(synthFinalCall?.fixturePathVisibleInMessages === true
          && synthFinalCall?.fixtureTokenVisibleInMessages === true
          && synthFinalCall?.fixtureLineVisibleInMessages === true
          && synthFinalCall?.fixtureFindingVisibleInMessages === true,
          `${label}: final synthesis request did not observe the real fixture path, grep line, token and finding through glob, grep and read`)
        expect(synthCalls.every(call => call?.seatsFinishedBeforeStart === true),
          `${label}: synthesis started before both seats finished`)
        expect(synthGlobCall?.sessionId !== null
          && synthCalls.every(call => call?.sessionId === synthGlobCall?.sessionId),
          `${label}: glob, grep, read and final synthesis requests did not use the same independent synthesis actor`)
        expect(value?.synthesizer?.status === 'completed', `${label}: synthesizer status ${JSON.stringify(value?.synthesizer?.status)}, expected completed`)
        expect(value?.synthesizer?.role === 'council', `${label}: synthesizer role ${JSON.stringify(value?.synthesizer?.role)}, expected council`)
        expect(value?.synthesizer?.childId === synthGlobCall?.sessionId, `${label}: synthesizer childId ${JSON.stringify(value?.synthesizer?.childId)} does not match ${JSON.stringify(synthGlobCall?.sessionId)}`)
        if (synthGlobCall !== undefined) {
          const synthIndex = calls.indexOf(synthGlobCall)
          for (const seatCall of seatCalls) expect(synthIndex > calls.indexOf(seatCall), `${label}: synthesis did not follow seat ${seatCall.sessionId}`)
        }
        expect(synthGlobCall !== undefined && seatCalls.every(seat => seat.sessionId !== synthGlobCall.sessionId), `${label}: synthesis reused a seat session`)
      }
      await withTimeout(parent.whenIdle(), RUN_TIMEOUT_MS, `${label} parent idle`)
      const usage = await checkUsage(label, useMain)
      return {
        status,
        instructions: instructions ?? null,
        originals: useMain ? MAIN_SEATS : null,
        synthText: useMain ? null : SYNTH_TEXT,
        synthesisVerification: useMain ? null : {
          actorChildId: synthGlobCall?.sessionId ?? null,
          modelCalls: synthCalls.length,
          toolsPerRequest: synthCalls.map(call => call.tools),
          toolsPerRequestSorted: synthCalls.map(call => [...call.tools].sort()),
          toolCalls: synthToolCalls.length,
          glob: synthGlobCall === undefined ? null : {
            id: synthGlobCall.toolCallId ?? null,
            tool: synthGlobCall.toolCallName ?? null,
            arguments: synthGlobCall.toolCallArguments ?? null,
          },
          grep: synthGrepCall === undefined ? null : {
            id: synthGrepCall.toolCallId ?? null,
            tool: synthGrepCall.toolCallName ?? null,
            arguments: synthGrepCall.toolCallArguments ?? null,
          },
          read: synthReadCall === undefined ? null : {
            id: synthReadCall.toolCallId ?? null,
            tool: synthReadCall.toolCallName ?? null,
            arguments: synthReadCall.toolCallArguments ?? null,
          },
          fixture: {
            path: fixturePath,
            token: SYNTH_FIXTURE_TOKEN,
            finding: SYNTH_FIXTURE_FINDING,
            grepLine: SYNTH_GREP_LINE,
            pathReachedGrepRequest: synthGrepCall?.fixturePathVisibleInMessages === true,
            lineReachedReadRequest: synthReadCall?.fixtureLineVisibleInMessages === true,
            tokenReachedSynthesisModel: synthFinalCall?.fixtureTokenVisibleInMessages === true,
            findingReachedSynthesisModel: synthFinalCall?.fixtureFindingVisibleInMessages === true,
          },
        },
        childIds: [...childIds],
        calls: modeCalls.map(call => ({
          sessionId: call.sessionId,
          model: call.model,
          tools: call.tools,
          toolsSorted: [...call.tools].sort(),
          kind: call.kind,
          usage: call.usage,
          seatsFinishedBeforeStart: call.seatsFinishedBeforeStart ?? null,
          toolCallId: call.toolCallId ?? null,
          toolCallName: call.toolCallName ?? null,
          toolCallArguments: call.toolCallArguments ?? null,
          seesPeerOpinion: call.seesPeerOpinion ?? null,
          fixturePathVisibleInMessages: call.fixturePathVisibleInMessages ?? null,
          fixtureTokenVisibleInMessages: call.fixtureTokenVisibleInMessages ?? null,
          fixtureLineVisibleInMessages: call.fixtureLineVisibleInMessages ?? null,
          fixtureFindingVisibleInMessages: call.fixtureFindingVisibleInMessages ?? null,
        })),
        usage,
      }
    }

    const runMainEffortTurn = async () => {
      await setCouncil(true, { mainEffort: 'follow', councilMainEffort: 'high' })
      mainTurnParentSessionId = `council-probe-main-turn-${randomUUID()}`
      mainTurnParentHandle = await withTimeout(agents.create({
        sessionId: mainTurnParentSessionId,
        agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'low' },
        meta: { cwd: process.cwd() },
      }), CREATE_TIMEOUT_MS, 'main-effort parent agent creation')
      const turnParent = mainTurnParentHandle.agent
      const originalRoute = { provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'low' }
      expect(sameRoute(projectRoute(turnParent.model.current()), originalRoute),
        `main-effort turn: initial parent route ${JSON.stringify(projectRoute(turnParent.model.current()))}`)
      // Pin a title so the base profile does not schedule an auxiliary title LLM request.
      const sessionTitle = (typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined) ?? ctx.sessionTitle
      if (sessionTitle !== null && sessionTitle !== undefined && typeof sessionTitle.rename === 'function') {
        try {
          sessionTitle.rename(turnParent.session, 'council probe main effort')
        } catch (error) {
          failures.push(`main-effort turn: could not pin the session title: ${errorMessage(error)}`)
        }
      }
      adapterState.parentSessionId = mainTurnParentSessionId
      adapterState.parentCalls = 0
      adapterState.mode = 'main'
      adapterState.seatIndex = 0
      adapterState.seatCalls = []
      adapterState.synthCalls = []
      adapterState.synthSessionId = undefined
      const callsBefore = calls.length
      const evidenceBefore = evidence.length
      const blockedBefore = { nonLocal: guard.blockedNonLocal, other: guard.blockedOther }
      let afterSynthesis
      let afterRestore
      allowMainTurnParent = true
      try {
        turnParent.followup(createUserMessage({
          content: [{ type: 'text', text: 'Council probe: run the council for 2 + 2, then write the main synthesis. Reply with ok.' }],
          source: { kind: 'user' },
        }))
        await withTimeout(turnParent.whenIdle(), RUN_TIMEOUT_MS, 'main-effort synthesis turn')
        afterSynthesis = projectRoute(turnParent.model.current())
        turnParent.followup(createUserMessage({
          content: [{ type: 'text', text: 'Council probe: confirm the restored main effort. Reply with ok.' }],
          source: { kind: 'user' },
        }))
        await withTimeout(turnParent.whenIdle(), RUN_TIMEOUT_MS, 'main-effort restored turn')
        afterRestore = projectRoute(turnParent.model.current())
      } finally {
        allowMainTurnParent = false
      }
      const scenarioCalls = calls.slice(callsBefore)
      const parentCalls = scenarioCalls.filter(call => call.sessionId === mainTurnParentSessionId)
      const childCalls = scenarioCalls.filter(call => call.sessionId !== null && call.sessionId !== mainTurnParentSessionId)
      const seatCalls = childCalls.filter(call => call.kind === 'seat')
      const synthCalls = childCalls.filter(call => call.kind === 'synth')
      const parentEvidence = evidence.slice(evidenceBefore).filter(record => record.sessionId === mainTurnParentSessionId)
      const headers = parentEvidence.filter(record => record.event === 'request/header')
      const streams = parentEvidence.filter(record => record.event === 'llm/stream')
      const expectedRoutes = [
        originalRoute,
        { provider: MOCK_PROVIDER, model: EXEC_MODEL, reasoningEffort: 'high' },
        originalRoute,
      ]
      const expectRoutes = (records, label) => {
        expect(records.length === expectedRoutes.length, `${label}: got ${records.length} route(s), expected ${expectedRoutes.length}`)
        for (let index = 0; index < expectedRoutes.length; index += 1) {
          expect(sameRoute(projectRoute(records[index]), expectedRoutes[index]),
            `${label} ${index + 1}: ${JSON.stringify(projectRoute(records[index]))} != ${JSON.stringify(expectedRoutes[index])}`)
        }
      }
      expect(parentCalls.length === 3, `main-effort turn: parent calls ${parentCalls.length}, expected 3`)
      expect(parentCalls.every(call => call.kind === 'parent'), 'main-effort turn: unexpected parent call kind')
      expect(parentCalls[0]?.tools?.includes(TOOL_NAME) === true, 'main-effort turn: slim_council is not visible to the parent model')
      expect(parentCalls[0]?.toolCall === true, 'main-effort turn: first parent response is not a slim_council tool call')
      expect(parentCalls[1]?.seatsFinishedBeforeStart === true, 'main-effort turn: the high-effort request started before both seats finished')
      expect(sameRoute(afterSynthesis, originalRoute),
        `main-effort turn: route after synthesis ${JSON.stringify(afterSynthesis)} != ${JSON.stringify(originalRoute)}`)
      expect(sameRoute(afterRestore, originalRoute),
        `main-effort turn: route after restore ${JSON.stringify(afterRestore)} != ${JSON.stringify(originalRoute)}`)
      expectRoutes(parentCalls, 'main-effort turn adapter routes')
      expectRoutes(headers, 'main-effort turn header routes')
      expectRoutes(streams, 'main-effort turn stream routes')
      expect(seatCalls.length === 2 && synthCalls.length === 0 && childCalls.length === 2,
        `main-effort turn: child calls seats=${seatCalls.length}, synth=${synthCalls.length}, total=${childCalls.length}`)
      expect(seatCalls.every(call => call.tools.every(tool => READ_ONLY_TOOLS.has(tool)) && call.seesPeerOpinion === false),
        'main-effort turn: a seat observed a peer opinion or gained a tool outside read/glob/grep')
      const parentEvents = turnParent.session.snapshotEvents()
      const sessionHeaderRoutes = parentEvents.filter(event => event.type === 'request/header')
        .map(event => projectRoute(event.data?.header?.config))
      expectRoutes(sessionHeaderRoutes, 'main-effort turn Session header routes')
      const toolCallEvents = parentEvents.filter(event => event.type === 'tool/call')
      const toolResultEvents = parentEvents.filter(event => event.type === 'tool/result')
      expect(toolCallEvents.length === 1 && toolCallEvents[0].data?.name === TOOL_NAME,
        `main-effort turn: parent tool/call events ${JSON.stringify(toolCallEvents.map(event => event.data?.name ?? null))}`)
      expect(toolResultEvents.length === 1 && toolResultEvents[0].data?.message?.isError !== true
        && toolResultEvents[0].data?.message?.toolCallId === toolCallEvents[0]?.data?.callId,
      'main-effort turn: parent tool/result is missing or does not match the tool call')
      expect(JSON.stringify(toolResultEvents[0]?.data?.message?.content ?? '').includes('ready_for_main'),
        'main-effort turn: tool result is not a ready_for_main council result')
      expect(guard.blockedNonLocal === blockedBefore.nonLocal && guard.blockedOther === blockedBefore.other,
        'main-effort turn: guard blocked a request during the scenario')
      return {
        config: { mainEffort: 'follow', councilUseMain: true, councilMainEffort: 'high' },
        parentSessionId: mainTurnParentSessionId,
        originalRoute,
        selectionAfterSynthesis: afterSynthesis ?? null,
        selectionAfterRestore: afterRestore ?? null,
        parentCalls: parentCalls.map(call => ({
          parentCall: call.parentCall ?? null,
          route: projectRoute(call) ?? null,
          toolCall: call.toolCall === true,
          hasCouncilTool: call.tools.includes(TOOL_NAME),
          seatsFinishedBeforeStart: call.seatsFinishedBeforeStart ?? null,
        })),
        headers: headers.map(record => projectRoute(record) ?? null),
        streams: streams.map(record => projectRoute(record) ?? null),
        sessionHeaders: sessionHeaderRoutes.map(route => route ?? null),
        seatCalls: seatCalls.length,
        synthCalls: synthCalls.length,
        tool: {
          callName: toolCallEvents[0]?.data?.name ?? null,
          resultIsError: toolResultEvents[0]?.data?.message?.isError === true,
          resultCallIdMatches: toolResultEvents[0]?.data?.message?.toolCallId === toolCallEvents[0]?.data?.callId,
          readyForMain: JSON.stringify(toolResultEvents[0]?.data?.message?.content ?? '').includes('ready_for_main'),
        },
        guardBlockedDuringTurn: {
          nonLocal: guard.blockedNonLocal - blockedBefore.nonLocal,
          other: guard.blockedOther - blockedBefore.other,
        },
      }
    }

    if (toolAvailable) {
      await setCouncil(true)
      main = await runCouncil('main', 'ready_for_main', true)
      await setCouncil(false)
      independent = await runCouncil('independent', 'completed', false)
      mainEffortTurn = await runMainEffortTurn()
    }

    const checkGuardStream = async (options) => {
      let blocked = false
      try {
        for await (const chunk of llm.stream(options)) {
          if (chunk.type === 'finish') blocked = chunk.reason?.failure?.code === 'PROBE_BLOCKED'
        }
      } catch {}
      return blocked
    }
    guard.guardCheckBlocked = await checkGuardStream({ provider: GUARD_PROVIDER, model: GUARD_MODEL, messages: [] })
    expect(guard.guardCheckBlocked, 'non-local llm/stream guard check failed')
    guard.auxiliaryBlocked = await checkGuardStream({ provider: MOCK_PROVIDER, model: EXEC_MODEL, sessionId: parentSessionId, purpose: 'probe-aux', messages: [] })
    expect(guard.auxiliaryBlocked, 'auxiliary session-scoped mock request was not blocked')
    guard.parentBlocked = await checkGuardStream({ provider: MOCK_PROVIDER, model: EXEC_MODEL, sessionId: parentSessionId, messages: [] })
    expect(guard.parentBlocked, 'parent-session mock request was not blocked')
    guard.mainTurnParentBlocked = mainTurnParentSessionId === undefined
      ? false
      : await checkGuardStream({ provider: MOCK_PROVIDER, model: EXEC_MODEL, sessionId: mainTurnParentSessionId, messages: [] })
    if (mainTurnParentSessionId !== undefined) {
      expect(guard.mainTurnParentBlocked, 'main-turn parent-session mock request was not blocked after the scenario')
    }
  } catch (error) {
    failures.push(`probe-council: ${errorMessage(error)}`)
  } finally {
    allowMainTurnParent = false
    if (configChanged && entry !== undefined) {
      try { await entry.update({ config: structuredClone(initialConfig) }) } catch (error) { failures.push(`probe-council config restore: ${errorMessage(error)}`) }
    }
    if (parentHandle !== undefined) {
      try { await withTimeout(parentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'parent dispose') } catch (error) { failures.push(`probe-council parent dispose: ${errorMessage(error)}`) }
    }
    if (mainTurnParentHandle !== undefined) {
      try { await withTimeout(mainTurnParentHandle.dispose(), DISPOSE_TIMEOUT_MS, 'main-effort parent dispose') } catch (error) { failures.push(`probe-council main-effort parent dispose: ${errorMessage(error)}`) }
    }
    for (const [name, dispose] of [['evidence', offEvidence], ['guard', offGuard], ['adapter', disposeAdapter]]) {
      if (typeof dispose !== 'function') continue
      try { dispose() } catch (error) { failures.push(`probe-council ${name} cleanup: ${errorMessage(error)}`) }
    }
  }

  return {
    pass: failures.length === 0,
    probe: 'council',
    parent: { sessionId: parentSessionId ?? null, executionModel: EXEC_MODEL },
    toolAvailable,
    main,
    independent,
    mainEffortTurn,
    synthesisFixture: {
      path: fixturePath,
      content: SYNTH_FIXTURE_CONTENT,
      token: SYNTH_FIXTURE_TOKEN,
      fact: SYNTH_FIXTURE_FACT,
      finding: SYNTH_FIXTURE_FINDING,
      expectedSynthTools: [...SYNTH_TOOLS],
    },
    guard: {
      blockedNonLocal: guard.blockedNonLocal - (guard.guardCheckBlocked ? 1 : 0),
      blockedOther: guard.blockedOther - (guard.auxiliaryBlocked ? 1 : 0) - (guard.parentBlocked ? 1 : 0) - (guard.mainTurnParentBlocked ? 1 : 0),
      guardCheckBlocked: guard.guardCheckBlocked,
      auxiliaryBlocked: guard.auxiliaryBlocked,
      parentBlocked: guard.parentBlocked,
      mainTurnParentBlocked: guard.mainTurnParentBlocked,
    },
    notes: [
      'The direct main-mode check inspects the returned verification instructions and both seat originals; the separate main-effort turn drives a real parent Agent through the agent loop with a mock-model slim_council tool call.',
      'The independent synthesis actor exposes exactly the host glob, grep and read tools on every request (checked as a sorted set against host definitions, including their actual schemas): it uses glob to locate one real fixture, grep to find its cited line, then read to load its content; each subsequent request must observe the earlier real result, and only a final request that has seen the path, grep line, token and finding may return the synthesis; the finding refutes the seats\' 2 + 2 = 5 claim.',
      'Seats remain read-only and independent: neither seat request contains a peer opinion, synthesis follows both terminal seats in its own session, and the completed independent content does not replay raw seat originals; main keeps its original handoff.',
      'The main-effort turn uses a separate parent session and asserts request/header, llm/stream and adapter routes: original low, council mainEffort high for the next main request, then the restored original low; it also requires no independent synthesis call.',
      'Usage is read from the plugin tracker report(parentSessionId, {refresh:true}) for the original direct scenarios only; the main-effort turn uses a separate parent and does not alter those reports.',
      'No external provider or network; the mock adapter and global llm/stream guard keep all calls local, and parent-session mock requests are allowed only during the main-effort turn scenario.',
    ],
    failures,
  }
}
