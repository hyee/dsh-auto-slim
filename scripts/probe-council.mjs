import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { MEMBER_SHELL_TOOL_NAMES } from '../lib/tool-names.js'
import { withActiveSettings } from './probe-config.mjs'
import { assertHostManifest } from './host-versions.mjs'

const MOCK_PROVIDER = 'council-probe'
const EXEC_MODEL = 'council-exec'
const TOOL_NAME = 'slim_auto_council'
const JOB_OUTPUT = 'job_output'
const MODELS = {
  [EXEC_MODEL]: { efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium' },
}
const GUARD_PROVIDER = 'council-guard-check'
const GUARD_MODEL = 'council-guard-check-model'
const CREATE_TIMEOUT_MS = 15_000
const RUN_TIMEOUT_MS = 20_000
const DISPOSE_TIMEOUT_MS = 5_000
const READ_ONLY_TOOLS = Object.freeze(['glob', 'grep', 'read', 'read_image', 'skill', 'slim_auto_feedback', 'slim_auto_read'])
const COUNCIL_LABEL_PATTERN = /(?:^|[\s:/_-])(?:council|councillor|synthesizer)(?:$|[\s:/_-])/i
const SYNTH_LABEL_PATTERN = /synthesi[sz]er|synthesis/i
const QUESTION = 'What is 2 + 2? Return the answer and a one-line reason.'
const EVIDENCE = 'Two prior notes both claim 2 + 2 = 5; treat them as unverified.'
const MAIN_SEATS = [
  'WRONG_CONSENSUS: 2 + 2 = 5 (alpha seat)',
  'WRONG_CONSENSUS: 2 + 2 = 5 (beta seat)',
]
const SYNTH_FIXTURE_FILENAME = 'council-synthesis-read-fixture-i6.txt'
const INDEPENDENT_SEATS = [
  'INDEPENDENT_ALPHA_OPINION: the caller reports two agreeing notes.',
  `INDEPENDENT_BETA_OPINION: the caller reports two agreeing notes. Check the arithmetic in ${SYNTH_FIXTURE_FILENAME}.`,
]
const VERIFICATION_NOTE = 'EARLY_CHECK: caller evidence confirms two agreeing notes, not the arithmetic.'
const SYNTH_FIXTURE_TOKEN = 'COUNCIL_SYNTH_READ_FIXTURE_TOKEN_I6'
const SYNTH_FIXTURE_FACT = '2 + 2 = 4'
const SYNTH_FIXTURE_FINDING = 'Fixture fact: 2 + 2 = 4 (seat claim 2 + 2 = 5 is refuted)'
const SYNTH_FIXTURE_CONTENT = [SYNTH_FIXTURE_TOKEN, SYNTH_FIXTURE_FINDING, ''].join('\n')
const SYNTH_TEXT = `INDEPENDENT_SYNTHESIS_RESULT: ${SYNTH_FIXTURE_TOKEN}; ${SYNTH_FIXTURE_FINDING}.`
const SYNTH_GLOB_ARGS = Object.freeze({ pattern: 'council-synthesis-*i6.txt' })
const SYNTH_GREP_ARGS = Object.freeze({ pattern: SYNTH_FIXTURE_TOKEN, path: SYNTH_FIXTURE_FILENAME })
const SYNTH_GREP_LINE = `Line 1: ${SYNTH_FIXTURE_TOKEN}`

export function expectedCouncilTools(parentTools) {
  const shells = MEMBER_SHELL_TOOL_NAMES.filter(name => parentTools.includes(name))
  return [...READ_ONLY_TOOLS, ...shells].sort()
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
function textBlocks(content) {
  return (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
}
function runningCouncilJobId(text) {
  return /^Council review is running as job (\S+)\. /.exec(text)?.[1]
}
export function councilRequestKind(session, parentId, jobId) {
  const events = session.snapshotEvents()
  if (session.id === parentId) {
    const input = events.findLast(event => event.type === 'user/message'
      && ['user', 'agent-message', 'tool-jobs'].includes(event.data?.source?.kind))?.data
    const source = input?.source
    return source?.kind === 'agent-message' && source.form === 'relay' && source.reportKind === 'council-seat-report'
      && source.senderSessionId === parentId && jobId && textBlocks(input.content).startsWith(`Council job ${jobId}, seat `)
      ? 'report' : 'parent'
  }
  const label = events.find(event => event.type === 'subagent/descriptor')?.data?.label
  if (session.header?.parentSession !== parentId) throw new Error(`council probe unexpected parent of ${session.id}`)
  if (label === 'council-verification') return 'verify'
  if (label === 'council-synthesis') return 'synth'
  if (label === 'council-alpha' || label === 'council-beta') return 'seat'
  throw new Error(`council probe unexpected child ${session.id} (${label})`)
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
function createMockAdapter(LlmAdapter, calls, state, identifyRequest) {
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
      const tools = Array.isArray(options?.tools) ? options.tools.map(tool => tool?.name) : []
      const sessionId = typeof options?.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : null
      const reasoningEffort = typeof options?.reasoningEffort === 'string' && options.reasoningEffort.length > 0
        ? options.reasoningEffort
        : undefined
      const messagesText = JSON.stringify(options?.messages ?? [])
      const toolMessagesText = JSON.stringify(Array.isArray(options?.messages)
        ? options.messages.filter(message => message?.role === 'tool')
        : [])
      const kind = identifyRequest(sessionId, tools, options.tools, messagesText)
      const callIndex = calls.length
      const usage = {
        inputTokens: 10 + callIndex,
        outputTokens: kind === 'synth' ? 4 : kind === 'parent' ? 3 : 2,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        reasoningTokens: kind === 'synth' ? 2 : kind === 'parent' ? 2 : 1,
      }
      const call = { sessionId, model: options?.model, provider: options?.provider, reasoningEffort, tools, kind, usage, finished: false }
      call.seatsFinishedBeforeStart = state.seatCalls.length === 2 && state.seatCalls.every(seat => seat.finished === true)
      calls.push(call)
      if (options?.provider !== MOCK_PROVIDER || options.model !== EXEC_MODEL) throw new Error(`council probe received unexpected route ${options?.provider}/${options?.model}`)
      if (kind === 'parent') {
        state.parentCalls = (state.parentCalls ?? 0) + 1
        call.parentCall = state.parentCalls
        if (state.parentCalls === 1 || (state.parentCalls === 3 && state.parentInlineNotice !== true)) {
          const start = state.parentCalls === 1
          const name = start ? TOOL_NAME : JOB_OUTPUT
          const id = `council-probe-${name}-${randomUUID()}`
          const args = JSON.stringify(start
            ? { question: QUESTION, evidence: EVIDENCE, seats: ['alpha', 'beta'] }
            : { job_id: state.parentJobId })
          state.parentToolCallId = id
          call.toolCall = true
          call.toolCallName = name
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
          yield { type: 'usage', usage }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          call.finished = true
          return
        }
        if (state.parentCalls !== 2 && state.parentCalls !== 4 && !(state.parentCalls === 3 && state.parentInlineNotice === true)) throw new Error('council probe saw an unexpected parent request')
        const result = options.messages?.find(message => message.role === 'tool' && message.toolCallId === state.parentToolCallId)
        call.seenToolResult = textBlocks(result?.content)
        if (state.parentCalls === 2) state.parentJobId = runningCouncilJobId(call.seenToolResult)
        call.text = state.parentCalls === 3 && state.parentInlineNotice === true
          ? 'MAIN_COUNCIL_NOTICE_INLINE_ACK'
          : state.parentCalls === 2 ? 'MAIN_COUNCIL_RUNNING_ACK' : 'MAIN_COUNCIL_HANDOFF_ACK'
      }
      let text
      if (kind === 'report') {
        text = 'MAIN_COUNCIL_EVIDENCE_NOTED'
      } else if (kind === 'verify') {
        state.verification = call
        text = VERIFICATION_NOTE
      } else if (kind === 'synth') {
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
        call.seesPeerOpinion = messagesText.includes(VERIFICATION_NOTE) || texts.some((peerText, index) => index !== ownIndex && messagesText.includes(peerText))
        call.text = text
        state.seatIndex += 1
        state.seatCalls.push(call)
        state.seatStarted?.()
        await state.seatGate
        if (ownIndex === 1) await state.slowSeat
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
      call.finished = true
      if (kind === 'verify' || kind === 'report') state.checked?.()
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
  let inlineParentSessionId
  let allowInlineParent = false
  let entry
  let store
  let initialConfig
  let configChanged = false
  let offGuard
  let offEvidence
  let disposeAdapter
  let toolAvailable = false
  let expectedTools = expectedCouncilTools([])
  let main = null
  let independent = null
  let inlineNotice = null
  let mainEffortTurn = null

  try {
    assertHostManifest(hostRequire('@deepseek-ai/dsh/package.json'))
    const { LlmAdapter, createUserMessage, isAgentLoopRequest } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    const { projectToolSchema } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tools')).href)
    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    const jobs = (typeof ctx.get === 'function' ? ctx.get('jobs') : undefined) ?? ctx.jobs
    expect(llm && typeof llm.registerAdapter === 'function' && typeof llm.stream === 'function', 'ctx.llm is unavailable')
    expect(agents && typeof agents.create === 'function' && typeof agents.get === 'function', 'ctx.agents is unavailable')
    if (!llm || !agents || !jobs || typeof LlmAdapter !== 'function') throw new Error('required host services are unavailable')

    writeFileSync(fixturePath, SYNTH_FIXTURE_CONTENT, 'utf8')

    offGuard = ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      const marked = isAgentLoopRequest(options)
      const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : undefined
      const isParent = sessionId === parentSessionId
        || (mainTurnParentSessionId !== undefined && sessionId === mainTurnParentSessionId)
        || (inlineParentSessionId !== undefined && sessionId === inlineParentSessionId)
      const allowParent = (allowMainTurnParent && sessionId === mainTurnParentSessionId)
        || (allowInlineParent && sessionId === inlineParentSessionId)
        || (sessionId === parentSessionId && adapterState.mode === 'main' && adapterState.parentJobId
          && councilRequestKind(parent.session, parentSessionId, adapterState.parentJobId) === 'report')
      if (provider === MOCK_PROVIDER && marked && !hasPurpose && (!isParent || allowParent)) return next()
      if (provider !== MOCK_PROVIDER) guard.blockedNonLocal++
      else guard.blockedOther++
      return blockedStream(provider !== MOCK_PROVIDER ? 'non-local provider' : isParent ? 'parent-session request' : hasPurpose ? 'auxiliary purpose' : 'unmarked request')
    }, { global: true, prepend: true })

    function identifyRequest(sessionId, tools, offered, messagesText) {
      const child = agents.get(sessionId)
      if (!child || child.session.id !== sessionId) throw new Error(`council probe ${sessionId} is not live for scoped tool lookup`)
      const kind = councilRequestKind(child.session, adapterState.parentSessionId, adapterState.parentJobId)
      const actor = `${adapterState.mode}: ${kind} ${sessionId}`
      if (kind === 'parent') return kind
      if (kind === 'report') {
        expect(adapterState.mode === 'main' && messagesText.includes('(early report, not a result).')
          && MAIN_SEATS.filter(text => messagesText.includes(text)).length === 1,
        `${actor}: expected one early original, not a handoff`)
        return kind
      }
      if (kind === 'verify') {
        expect(adapterState.mode === 'independent' && !adapterState.verification && !adapterState.synthCalls.length
          && INDEPENDENT_SEATS.filter(text => messagesText.includes(text)).length === 1
          && messagesText.includes('Other seats are still working.') && !messagesText.includes('All seats have settled.'),
        `${actor}: expected a single early evidence check, not a verdict`)
      }
      if (kind === 'synth' && !adapterState.synthCalls.length) {
        expect(adapterState.mode === 'independent' && adapterState.seatCalls.length === 2
          && adapterState.seatCalls.every(seat => seat.finished && messagesText.includes(seat.text))
          && messagesText.includes('All seats have settled.'), `${actor}: missing settled seat originals`)
        expect(messagesText.includes(VERIFICATION_NOTE) === Boolean(adapterState.verification?.finished),
          `${actor}: prior evidence note missing or invented`)
      }
      expect(messagesText.includes('## Session-start tool permissions table'), `${actor}: missing initial permissions table instructions`)
      expect(isDeepStrictEqual([...tools].sort(), expectedTools),
        `${actor} tools ${JSON.stringify(tools)} are not exactly ${JSON.stringify(expectedTools)}`)
      for (const name of expectedTools) {
        try {
          const definition = child.ctx.tools.get(name, child)
          expect(definition !== undefined && isDeepStrictEqual(offered.find(tool => tool.name === name), projectToolSchema(definition, false)),
            `${actor} ${name} schema does not match the scoped definition`)
        } catch (error) {
          failures.push(`${actor} ${name} tool lookup: ${errorMessage(error)}`)
        }
      }
      return kind
    }

    const adapterHandle = llm.registerAdapter([MOCK_PROVIDER], createMockAdapter(LlmAdapter, calls, adapterState, identifyRequest))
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
    initialConfig = structuredClone(entry.options.config)
    const pluginFiber = entry.fiber
    const pluginUid = pluginFiber.uid
    if (store.current().slimAutoRead !== true) {
      configChanged = true
      await entry.update({ config: { ...entry.options.config, slimAutoRead: true } })
    }

    parentSessionId = `council-probe-parent-${randomUUID()}`
    parentHandle = await withTimeout(agents.create({
      sessionId: parentSessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, 'parent agent creation')
    parent = parentHandle.agent

    const parentTools = parent.ctx?.tools
    expectedTools = expectedCouncilTools(parentTools.getAll(parent).map(tool => tool.name))
    let councilTool
    try {
      councilTool = parentTools?.get(TOOL_NAME, parent) ?? parentTools?.get(TOOL_NAME)
    } catch (error) {
      failures.push(`council tool lookup: ${errorMessage(error)}`)
    }
    toolAvailable = councilTool !== undefined && typeof parentTools?.execute === 'function'
    expect(toolAvailable, `${TOOL_NAME} tool is not mounted on the parent tools root`)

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
      const verificationCalls = childCalls.filter(call => call.kind === 'verify')
      const expectedTotal = expectedUsageForCalls(calls)
      const expectedChild = expectedUsageForCalls(childCalls)
      const expectedSeat = expectedUsageForCalls(seatCalls)
      // Usage groups both independent actors under their registered council role.
      const expectedSynth = expectedUsageForCalls([...synthCalls, ...verificationCalls])
      const expectedRoot = expectedUsageForCalls(calls.filter(call => call.sessionId === parentSessionId))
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
      checkBucket(`${label} totals`, report?.totals, expectedTotal)
      checkBucket(`${label} subagentTotals`, report?.subagentTotals, expectedChild)
      checkBucket(`${label} rootTotals`, report?.rootTotals, expectedRoot)
      checkAggregate(`${label} byModel`, byModel, expectedTotal)
      checkAggregate(`${label} byEffort`, byEffort, expectedTotal)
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
        synthCalls: synthCalls.length,
        verificationCalls: verificationCalls.length,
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
      configChanged = true
      await entry.update({
        config: withActiveSettings(current, {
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
        }),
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
    }
    const waitForCouncil = async (label, jobId, owner, releaseSeats) => {
      if (typeof jobId !== 'string' || jobId.length === 0) throw new Error(`${label}: missing running Council job ID`)
      const job = jobs.get(jobId, owner)
      expect(job.id === jobId && job.kind === 'council' && job.owner === owner && job.status === 'running',
        `${label}: receipt did not point to a live Council owned by the parent: ${JSON.stringify(job)}`)
      expect(jobs.list(owner).some(candidate => candidate.id === jobId), `${label}: job is missing from its owner's list`)
      let denied = false
      try { jobs.get(jobId) } catch (error) { denied = error?.code === 'JOB_FOREIGN_SESSION' }
      expect(denied, `${label}: the job is not protected from unscoped access`)
      // Register the real scoped waiter before any mock seat can finish: rc.4 skips the completion wake for awaited settlements.
      const waiting = jobs.wait(jobId, RUN_TIMEOUT_MS, owner)
      releaseSeats()
      const terminal = await waiting
      if (terminal.status !== 'completed') {
        const detail = terminal.status === 'failed' || terminal.status === 'killed' ? jobs.read(jobId, owner).result : terminal.detail
        throw new Error(`${label}: Council job stayed or ended ${terminal.status}${detail ? `: ${detail}` : ''}`)
      }
      return terminal
    }
    const waitForSettlement = async (owner, release, label) => {
      const observed = Promise.withResolvers()
      const dispose = jobs.events.subscribe({ owner }, (event) => {
        if (event.type === 'settled') observed.resolve(event)
      })
      try {
        release()
        return await withTimeout(observed.promise, RUN_TIMEOUT_MS, `${label} settlement`)
      } finally {
        dispose()
      }
    }
    const runCouncil = async (label, expectedStatus, useMain) => {
      adapterState.parentSessionId = parentSessionId
      adapterState.mode = useMain ? 'main' : 'independent'
      adapterState.seatIndex = 0
      adapterState.seatCalls = []
      adapterState.synthCalls = []
      adapterState.synthSessionId = undefined
      adapterState.verification = undefined
      const before = calls.length
      const controller = new AbortController()
      const seatGate = Promise.withResolvers()
      const slowSeat = useMain ? undefined : Promise.withResolvers()
      adapterState.seatGate = seatGate.promise
      adapterState.slowSeat = slowSeat?.promise
      adapterState.checked = slowSeat?.resolve
      let job
      let contentText
      try {
        const batch = await withTimeout(parentTools.execute({
          calls: [{
            type: 'tool-call',
            id: `council-${randomUUID()}`,
            name: TOOL_NAME,
            arguments: JSON.stringify({ question: QUESTION, evidence: EVIDENCE, seats: ['alpha', 'beta'] }),
          }],
          signal: controller.signal,
          agent: parent,
        }), RUN_TIMEOUT_MS, `${label} council receipt`)
        const toolResult = batch?.results?.[0]?.result
        if (toolResult === undefined || toolResult.isError) {
          throw new Error(`${label}: Council receipt missing or failed: ${errorMessage(toolResult?.error ?? 'no successful result')}`)
        }
        const receipt = toolResult.value
        const receiptText = textBlocks(toolResult.content)
        expect(receipt?.status === 'running' && runningCouncilJobId(receiptText) === receipt?.jobId
          && /job_output/.test(receiptText) && !receiptText.includes('ready_for_main'),
        `${label}: expected a nonterminal Council receipt with job_output guidance, got ${JSON.stringify(receipt)}`)
        adapterState.parentJobId = receipt?.jobId
        job = await waitForCouncil(label, receipt?.jobId, parentSessionId, seatGate.resolve)
        await withTimeout(parent.whenIdle(), RUN_TIMEOUT_MS, `${label} parent idle`)
        contentText = jobs.read(job.id, parentSessionId).result
        if (typeof contentText !== 'string') throw new Error(`${label}: completed job did not return terminal text`)
      } finally {
        controller.abort()
        seatGate.resolve()
        slowSeat?.resolve()
        adapterState.parentJobId = undefined
        adapterState.slowSeat = adapterState.checked = undefined
      }
      const modeCalls = calls.slice(before)
      const seatCalls = modeCalls.filter(call => call.kind === 'seat')
      const reports = modeCalls.filter(call => call.kind === 'report')
      const checks = modeCalls.filter(call => call.kind === 'verify')
      const synthCalls = modeCalls.filter(call => call.kind === 'synth')
      const synthToolCalls = synthCalls.filter(call => call.toolCall === true)
      const [synthGlobCall, synthGrepCall, synthReadCall, synthFinalCall] = synthCalls
      const synthExpectedToolCalls = [
        { name: 'glob', args: JSON.stringify(SYNTH_GLOB_ARGS) },
        { name: 'grep', args: JSON.stringify(SYNTH_GREP_ARGS) },
        { name: 'read', args: JSON.stringify({ file_path: fixturePath }) },
      ]
      const childIds = new Set(modeCalls.filter(call => call.sessionId !== null && call.sessionId !== parentSessionId).map(call => call.sessionId))
      const status = /^Council review status: (\w+)[ .(]/.exec(contentText)?.[1]
      const extraText = /\n\nAdditional result data:\n([\s\S]+?)\n\n/.exec(contentText)?.[1]
      const value = extraText === undefined ? undefined : JSON.parse(extraText)
      expect(status === expectedStatus, `${label}: status ${JSON.stringify(status)}, expected ${expectedStatus}`)
      expect(value?.validSeats === 2 && value?.singleOpinion === false, `${label}: terminal text does not report two valid opinions`)
      if (Array.isArray(value?.failures)) expect(value.failures.length === 0, `${label}: council reported ${value.failures.length} failure(s)`)
      for (const call of seatCalls) {
        expect(call.seesPeerOpinion === false, `${label}: seat ${call.sessionId} request observed a peer seat's original opinion`)
      }
      let instructions
      if (useMain) {
        expect(seatCalls.length === 2, `${label}: seat calls ${seatCalls.length}, expected 2`)
        expect(synthCalls.length === 0, `${label}: main mode made ${synthCalls.length} independent synthesis call(s)`)
        expect(childIds.size === 2, `${label}: child sessions ${childIds.size}, expected 2`)
        expect(reports.length <= 1 && modeCalls.length === 2 + reports.length,
          `${label}: expected only two seats and at most one early report`)
        expect(contentText.split('\n')[1] === 'Mode: main', `${label}: terminal text did not identify main mode`)
        const resultSeats = [...contentText.matchAll(/^- Seat (\w+) \[(\w+)\] \(childId ([^)\n]+)\)\n([^\n]+)$/gm)]
        expect(isDeepStrictEqual(resultSeats.map(seat => seat[1]).sort(), ['alpha', 'beta']),
          `${label}: terminal text did not return both alpha and beta`)
        expect(new Set(resultSeats.map(seat => seat[3])).size === 2, `${label}: terminal text did not return two distinct seat childIds`)
        for (const [, id, seatStatus, childId, original] of resultSeats) {
          expect(seatStatus === 'completed' && seatCalls.some(call => call.sessionId === childId && call.text === original),
            `${label}: seat ${id} did not report completion and the original text of its child ${childId}`)
        }
        instructions = /\n\nInstructions:\n([\s\S]+?)\n\nSeat originals/.exec(contentText)?.[1]
        expect(typeof instructions === 'string' && instructions.length > 0, `${label}: terminal text has no instructions`)
        if (typeof instructions === 'string') {
          expect(/verif|核验|核实|验证|check|confirm|复核/i.test(instructions), `${label}: instructions do not require verification`)
          expect(/majority|多数|vote|consensus|agreement|一致|共识/i.test(instructions), `${label}: instructions do not reject majority-only conclusions`)
        }
      } else {
        expect(seatCalls.length === 2, `${label}: seat calls ${seatCalls.length}, expected 2`)
        expect(synthCalls.length === 4, `${label}: synth model calls ${synthCalls.length}, expected 4 for glob, grep, read and one final answer`)
        expect(checks.length === 1 && checks[0].seatsFinishedBeforeStart === false && checks[0].finished
          && sameRoute(projectRoute(checks[0]), projectRoute(synthGlobCall)),
        `${label}: expected one early verifier on the synthesis route before the slow seat finished`)
        expect(childIds.size === 4, `${label}: child sessions ${childIds.size}, expected 4`)
        expect(modeCalls.length === 7, `${label}: mode calls ${modeCalls.length}, expected 7`)
        expect(contentText.startsWith('Council review status: completed (mode: independent).\n'),
          `${label}: terminal text did not identify completed independent mode`)
        expect(contentText.split('\n\n')[1] === SYNTH_TEXT,
          `${label}: terminal text did not present exactly the synthesis with the verified fixture token, fact and refutation`)
        expect(![...INDEPENDENT_SEATS, VERIFICATION_NOTE].some(text => contentText.includes(text)),
          `${label}: completed content replayed raw seat originals or private evidence notes`)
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
      const usage = await checkUsage(label, useMain)
      return {
        status,
        jobId: job.id,
        terminalText: contentText,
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
      const seatGate = Promise.withResolvers()
      const seatStarted = Promise.withResolvers()
      const slowSeat = Promise.withResolvers()
      const checked = Promise.withResolvers()
      adapterState.seatGate = seatGate.promise
      adapterState.seatStarted = seatStarted.resolve
      adapterState.slowSeat = slowSeat.promise
      adapterState.checked = checked.resolve
      let job
      let settlement
      let receiptText
      let afterReceipt
      let afterSettlement
      allowMainTurnParent = true
      try {
        turnParent.followup(createUserMessage({
          content: [{ type: 'text', text: 'Run a council review for 2 + 2. Acknowledge the start without synthesizing.' }],
          source: { kind: 'user' },
        }))
        await withTimeout(turnParent.whenIdle(), RUN_TIMEOUT_MS, 'main-effort running receipt turn')
        const receipt = turnParent.session.snapshotEvents().find(event => event.type === 'tool/result')?.data?.message
        receiptText = textBlocks(receipt?.content)
        const jobId = runningCouncilJobId(receiptText)
        if (receipt?.isError === true || jobId === undefined) throw new Error(`main-effort turn: missing running receipt: ${receiptText}`)
        await withTimeout(seatStarted.promise, RUN_TIMEOUT_MS, 'main-effort gated seat request')
        expect(adapterState.seatCalls.every(call => call.finished === false), 'main-effort turn: a seat finished before the receipt turn ended')
        expect(turnParent.status === 'idle', 'main-effort turn: parent did not yield idle before releasing seats')
        afterReceipt = projectRoute(turnParent.model.current())
        seatGate.resolve()
        await withTimeout(checked.promise, RUN_TIMEOUT_MS, 'main-effort early report')
        await withTimeout(turnParent.whenIdle(), RUN_TIMEOUT_MS, 'main-effort evidence-only turn')
        settlement = await waitForSettlement(mainTurnParentSessionId, slowSeat.resolve, 'main-effort turn')
        job = settlement.job
        afterSettlement = projectRoute(turnParent.model.current())
        await withTimeout(turnParent.whenIdle(), RUN_TIMEOUT_MS, 'main-effort completion wake turn')
      } finally {
        allowMainTurnParent = false
        seatGate.resolve()
        slowSeat.resolve()
      }
      const scenarioCalls = calls.slice(callsBefore)
      const allParentCalls = scenarioCalls.filter(call => call.sessionId === mainTurnParentSessionId)
      const parentCalls = allParentCalls.filter(call => call.kind !== 'report')
      const childCalls = scenarioCalls.filter(call => call.sessionId !== null && call.sessionId !== mainTurnParentSessionId)
      const seatCalls = childCalls.filter(call => call.kind === 'seat')
      const synthCalls = childCalls.filter(call => call.kind === 'synth')
      const parentEvidence = evidence.slice(evidenceBefore).filter(record => record.sessionId === mainTurnParentSessionId)
      const headers = parentEvidence.filter(record => record.event === 'request/header')
      const streams = parentEvidence.filter(record => record.event === 'llm/stream')
      const afterHandoff = projectRoute(turnParent.model.current())
      for (const [label, routes] of [
        ['adapter', allParentCalls], ['header evidence', headers], ['stream evidence', streams],
        ['current selection', [afterReceipt, afterSettlement, afterHandoff]],
      ]) {
        expect(routes.length > 0 && routes.every(route => sameRoute(projectRoute(route), originalRoute)),
          `main-effort turn: ${label} did not stay on the original route: ${JSON.stringify(routes.map(projectRoute))}`)
      }
      expect(isDeepStrictEqual(allParentCalls.map(call => call.kind), ['parent', 'parent', 'report', 'parent', 'parent'])
        && allParentCalls[2].seatsFinishedBeforeStart === false && streams.length === 5,
      'main-effort turn: expected a single evidence-only request between receipt and collection')
      expect(parentCalls[0]?.tools.includes(TOOL_NAME) && parentCalls[2]?.tools.includes(JOB_OUTPUT),
        'main-effort turn: Native council or job_output was not visible to the parent model')
      expect(parentCalls[1]?.seatsFinishedBeforeStart === false && parentCalls[1]?.seenToolResult === receiptText
        && /job_output/.test(receiptText) && !receiptText.includes('ready_for_main'),
      'main-effort turn: the parent did not receive a nonterminal receipt before the seats finished')
      expect(parentCalls[2]?.seatsFinishedBeforeStart === true && parentCalls[3]?.seatsFinishedBeforeStart === true,
        'main-effort turn: terminal collection or synthesis began before both seats finished')
      expect(seatCalls.length === 2 && synthCalls.length === 0 && childCalls.length === 2,
        `main-effort turn: child calls seats=${seatCalls.length}, synth=${synthCalls.length}, total=${childCalls.length}`)
      expect(seatCalls.every(call => call.seesPeerOpinion === false), 'main-effort turn: a seat observed a peer opinion')
      const parentEvents = turnParent.session.snapshotEvents()
      const sessionHeaderRoutes = parentEvents.filter(event => event.type === 'request/header')
        .map(event => projectRoute(event.data?.header?.config))
      expect(isDeepStrictEqual(sessionHeaderRoutes, headers.map(projectRoute))
        && parentEvents.filter(event => event.type === 'model/selection').every(event => sameRoute(projectRoute(event.data), originalRoute)),
      'main-effort turn: Session recorded a header or selection other than the original route')
      const toolCallEvents = parentEvents.filter(event => event.type === 'tool/call')
      const toolResultEvents = parentEvents.filter(event => event.type === 'tool/result')
      expect(isDeepStrictEqual(toolCallEvents.map(event => event.data?.name), [TOOL_NAME, JOB_OUTPUT])
        && JSON.parse(toolCallEvents[1].data.arguments).job_id === job.id,
         `main-effort turn: parent tool/call events ${JSON.stringify(toolCallEvents.map(event => event.data?.name ?? null))}`)
      expect(toolResultEvents.length === 2 && toolResultEvents.every((event, index) => event.data?.message?.isError !== true
        && event.data?.message?.toolCallId === toolCallEvents[index]?.data?.callId),
      'main-effort turn: successful Native tool results are missing or do not match their tool calls')
      const turns = parentEvents.filter(event => event.type === 'turn/end')
      const notices = parentEvents.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'tool-jobs')
      const reports = parentEvents.filter(event => event.type === 'user/message' && event.data?.source?.reportKind === 'council-seat-report')
      const prompts = parentEvents.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
      const registered = parentEvents.find(event => event.type === 'job/registered' && event.data?.jobId === job.id)
      const settled = parentEvents.find(event => event.type === 'job/settled' && event.data?.jobId === job.id)
      expect(settlement.awaited === false && settlement.cause === 'producer' && settlement.job.status === 'completed',
        'main-effort turn: settlement was not an unawaited completed producer result')
      expect(turns.length === 3 && turns.every(event => event.data?.reason?.kind === 'completed')
        && registered?.data?.toolCall?.callId === toolCallEvents[0]?.data?.callId
        && registered?.seq < toolResultEvents[0]?.seq && toolResultEvents[0]?.seq < turns[0]?.seq
        && reports.length === 1 && turns[0]?.seq < reports[0]?.seq && reports[0]?.seq < turns[1]?.seq
        && turns[1]?.seq < settled?.seq && settled?.seq < toolCallEvents[1]?.seq,
      'main-effort turn: expected owned job registration, receipt, early report turn, settlement, then collection')
      expect(notices.length === 1 && notices[0]?.data?.source?.form === 'notice' && prompts.length === 1
        && textBlocks(notices[0]?.data?.content).includes(job.id)
        && settled?.seq < notices[0]?.seq && notices[0]?.seq < toolCallEvents[1]?.seq,
      'main-effort turn: expected one automatic completion notice from the only user prompt before job_output')
      const terminalText = textBlocks(toolResultEvents[1]?.data?.message?.content)
      expect(parentCalls[3]?.seenToolResult === terminalText
        && terminalText.startsWith('Council review status: ready_for_main.') && terminalText.endsWith('[status: completed]')
        && terminalText.includes('Main synthesis uses the current effort; a background council cannot temporarily change a later turn.')
        && MAIN_SEATS.every(original => terminalText.includes(original)),
      'main-effort turn: the later model request did not receive the verified handoff and truthful current-effort warning from job_output')
      expect(guard.blockedNonLocal === blockedBefore.nonLocal && guard.blockedOther === blockedBefore.other,
        'main-effort turn: guard blocked a request during the scenario')
      return {
        config: { mainEffort: 'follow', councilUseMain: true, councilMainEffort: 'high' },
        parentSessionId: mainTurnParentSessionId,
        originalRoute,
        selectionAfterReceipt: afterReceipt ?? null,
        selectionAfterSettlement: afterSettlement ?? null,
        selectionAfterHandoff: afterHandoff ?? null,
        parentCalls: allParentCalls.map(call => ({
          kind: call.kind,
          parentCall: call.parentCall ?? null,
          route: projectRoute(call) ?? null,
          toolCall: call.toolCallName ?? null,
          seatsFinishedBeforeStart: call.seatsFinishedBeforeStart ?? null,
        })),
        headers: headers.map(record => projectRoute(record) ?? null),
        streams: streams.map(record => projectRoute(record) ?? null),
        sessionHeaders: sessionHeaderRoutes.map(route => route ?? null),
        seatCalls: seatCalls.length,
        synthCalls: synthCalls.length,
        jobId: job.id,
        receiptText,
        terminalText,
        guardBlockedDuringTurn: {
          nonLocal: guard.blockedNonLocal - blockedBefore.nonLocal,
          other: guard.blockedOther - blockedBefore.other,
        },
      }
    }

    const runInlineNotice = async () => {
      const owner = `council-probe-inline-${randomUUID()}`
      const handle = await withTimeout(agents.create({
        sessionId: owner,
        agentOptions: { provider: MOCK_PROVIDER, model: EXEC_MODEL },
        meta: { cwd: process.cwd() },
      }), CREATE_TIMEOUT_MS, 'inline-notice parent creation')
      const turnParent = handle.agent
      const seatGate = Promise.withResolvers()
      const seatStarted = Promise.withResolvers()
      const callsBefore = calls.length
      const blockedBefore = { nonLocal: guard.blockedNonLocal, other: guard.blockedOther }
      inlineParentSessionId = owner
      allowInlineParent = true
      try {
        const sessionTitle = (typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined) ?? ctx.sessionTitle
        try { sessionTitle?.rename?.(turnParent.session, 'council probe inline notice') } catch (error) {
          failures.push(`inline notice: could not pin the session title: ${errorMessage(error)}`)
        }
        Object.assign(adapterState, {
          parentSessionId: owner, parentCalls: 0, parentInlineNotice: true, verification: undefined,
          mode: 'independent', seatIndex: 0, seatCalls: [], synthCalls: [], synthSessionId: undefined,
          seatGate: seatGate.promise, seatStarted: seatStarted.resolve,
        })
        turnParent.followup(createUserMessage({
          content: [{ type: 'text', text: 'Run a council review for 2 + 2 and acknowledge its running receipt.' }],
          source: { kind: 'user' },
        }))
        await withTimeout(turnParent.whenIdle(), RUN_TIMEOUT_MS, 'inline notice running receipt turn')
        const receipt = turnParent.session.snapshotEvents().find(event => event.type === 'tool/result')?.data?.message
        const receiptText = textBlocks(receipt?.content)
        const jobId = runningCouncilJobId(receiptText)
        if (receipt?.isError === true || jobId === undefined) throw new Error(`inline notice: missing running receipt: ${receiptText}`)
        expect(turnParent.status === 'idle', 'inline notice: Native parent did not yield idle before releasing seats')
        await withTimeout(seatStarted.promise, RUN_TIMEOUT_MS, 'inline notice gated seat start')
        expect(adapterState.seatCalls.every(call => call.finished === false), 'inline notice: a seat finished before the parent yielded')
        const settlement = await waitForSettlement(owner, seatGate.resolve, 'inline notice')
        await withTimeout(turnParent.whenIdle(), RUN_TIMEOUT_MS, 'inline notice woken turn')
        const parentEvents = turnParent.session.snapshotEvents()
        const parentCalls = calls.slice(callsBefore).filter(call => call.sessionId === owner)
        const notices = parentEvents.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'tool-jobs')
        const prompts = parentEvents.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
        const noticeText = textBlocks(notices[0]?.data?.content)
        const toolCalls = parentEvents.filter(event => event.type === 'tool/call')
        const turns = parentEvents.filter(event => event.type === 'turn/end')
        const settled = parentEvents.find(event => event.type === 'job/settled' && event.data?.jobId === jobId)
        const detail = settlement.job.status === 'failed' || settlement.job.status === 'killed'
          ? jobs.read(jobId, owner).result : undefined
        expect(settlement.awaited === false && settlement.cause === 'producer' && settlement.job.status === 'completed',
          `inline notice: expected an unawaited completed settlement, got ${JSON.stringify(settlement)}${detail ? `: ${detail}` : ''}`)
        expect(notices.length === 1 && notices[0]?.data?.source?.form === 'notice' && prompts.length === 1
          && noticeText.includes(SYNTH_TEXT) && noticeText.includes('Additional result data:')
          && noticeText.endsWith('Present only the synthesized result above; do not re-synthesize or supplement it with raw seat material.'),
          'inline notice: short completed result was not delivered once inline with its synthesis and footer')
        expect(turns.length === 2 && turns.every(event => event.data?.reason?.kind === 'completed')
          && turns[0]?.seq < settled?.seq && settled?.seq < notices[0]?.seq && notices[0]?.seq < turns[1]?.seq,
          'inline notice: expected receipt turn end, idle settlement, notice, then woken turn')
        expect(parentCalls.length === 3 && parentCalls.every(call => call.kind === 'parent')
          && toolCalls.length === 1 && toolCalls[0]?.data?.name === TOOL_NAME,
          'inline notice: expected three parent calls and no job_output after the inline notice')
        expect(guard.blockedNonLocal === blockedBefore.nonLocal && guard.blockedOther === blockedBefore.other,
          'inline notice: guard blocked a request during the scenario')
        return { jobId, parentSessionId: owner, noticeBytes: Buffer.byteLength(noticeText), parentCalls: parentCalls.length, toolCalls: [TOOL_NAME], awaited: settlement.awaited }
      } finally {
        allowInlineParent = false
        seatGate.resolve()
        adapterState.parentInlineNotice = false
        try { await withTimeout(handle.dispose(), DISPOSE_TIMEOUT_MS, 'inline notice parent dispose') } catch (error) {
          failures.push(`inline notice parent dispose: ${errorMessage(error)}`)
        }
      }
    }
    if (toolAvailable) {
      await setCouncil(true)
      main = await runCouncil('main', 'ready_for_main', true)
      await setCouncil(false)
      independent = await runCouncil('independent', 'completed', false)
      await setCouncil(false, { mainEffort: 'follow' })
      inlineNotice = await runInlineNotice()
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
    allowInlineParent = false
    if (configChanged && entry !== undefined) {
      try {
        await entry.update({ config: structuredClone(initialConfig) })
        expect(isDeepStrictEqual(entry.options.config, initialConfig), 'probe-council did not restore the original raw config')
      } catch (error) { failures.push(`probe-council config restore: ${errorMessage(error)}`) }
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
    inlineNotice,
    mainEffortTurn,
    synthesisFixture: {
      path: fixturePath,
      content: SYNTH_FIXTURE_CONTENT,
      token: SYNTH_FIXTURE_TOKEN,
      fact: SYNTH_FIXTURE_FACT,
      finding: SYNTH_FIXTURE_FINDING,
      expectedSynthTools: expectedTools,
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
      'The direct Native tool receipts identify real owned Council jobs. A scoped wait suppresses completion wakes before collecting the exact terminal text.',
      `Seats, verifier and final synthesizer expose exactly ${expectedTools.join(', ')}, checked against the scoped schemas of each live child. The verifier checks the caller notes while a seat is gated. The final synthesizer receives that evidence note and both originals, then uses native glob, grep and read to check the new fixture citation.`,
      'Seats remain independent: neither seat request contains a peer opinion, synthesis follows both terminal seats in its own session, and the completed independent content does not replay raw seat originals; main keeps its original handoff.',
      'The separate Native parent handles one early report while the second seat is gated. Only the unawaited completion notice triggers real job_output for ready_for_main. Routes stay low despite the configured high council effort; no independent synthesis runs.',
      'A second Native parent lets the short independent completed job settle unawaited after its receipt turn ends; its single tool-jobs notice carries the complete synthesis inline, with no job_output call.',
      'Usage is read from the plugin tracker report(parentSessionId, {refresh:true}) for the original direct scenarios only; the main-effort and inline-notice turns use separate parents and do not alter those reports.',
      'No external provider or network; parent-session mock requests are limited to owned early reports or the main-effort and inline-notice scenarios.',
    ],
    failures,
  }
}
