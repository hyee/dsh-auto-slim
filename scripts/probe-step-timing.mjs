import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mountMainEffort } from '../lib/main-effort.js'

const route = { provider: 'timing-probe', model: 'offline' }
const select = reasoningEffort => ({ ...route, reasoningEffort })
const unknown = { status: 'unverified', effectiveTrigger: 'turn' }

export async function probeStepTiming(root = process.env.DSH_HOST_ROOT) {
  if (!root?.trim()) return { ...unknown, reason: 'Set DSH_HOST_ROOT to run the isolated AgentLoop probe.' }
  const host = createRequire(resolve(root, 'package.json'))
  const version = host('@deepseek-ai/dsh-agent-loop/package.json').version
  assert.equal(host('@deepseek-ai/dsh/package.json').version, version, 'CLI and AgentLoop versions differ')
  const load = name => {
    const pkg = '@deepseek-ai/' + name
    if (name !== 'cordis') assert.equal(host(pkg + '/package.json').version, version, 'Mixed DSH packages: timing unverified')
    return import(pathToFileURL(host.resolve(pkg)).href)
  }
  const { Context } = await load('cordis')
  const { AgentLoop } = await load('dsh-agent-loop')
  const { AgentRegistry } = await load('dsh-agent')
  const { checkSessionLog } = await load('dsh-session')
  const { ArraySessionData, SessionDataService } = await load('dsh-session-data')
  const { SessionStore } = await load('dsh-session-store')
  const { SessionProjectionRegistry } = await load('dsh-session-projection')
  const { SystemPrompt } = await load('dsh-system-prompt')
  const { ToolsService, defineTool } = await load('dsh-tools')
  const { NativeToolRegistry } = await load('dsh-tool-registry-native')
  const { LlmRuntime, LlmAdapter, createUserMessage, isAgentLoopRequest } = await load('dsh-llm')

  class MemoryData extends SessionDataService {
    async createData(header) {
      return new ArraySessionData(checkSessionLog(header.id, header, undefined, undefined, 'snapshot'), this)
    }
  }

  async function scenario(kind, mode = 'model', trigger = 'turn') {
    const chain = kind === 'chain'
    const batch = chain || ['late', 'cancel', 'reject', 'preset'].includes(kind)
    const automatic = kind !== 'empty' && kind !== 'rewrite'
    const entry = mode === 'local' ? 'high' : 'low'
    const taskEffort = mode === 'local' ? 'low' : 'high'
    const ctx = new Context()
    const both = Promise.withResolvers(), judging = Promise.withResolvers(), verdict = Promise.withResolvers()
    const paused = Promise.withResolvers(), resume = Promise.withResolvers(), ended = Promise.withResolvers()
    const requests = [], proposed = [], started = [], ends = [], attempts = [], stops = []
    const suggestions = [], selections = [], failures = [], phases = [], judgedSteps = []
    let tools = 0, results = 0, locked = false
    let unmount
    try {
      for (const plugin of [MemoryData, SessionStore, SessionProjectionRegistry, AgentRegistry, SystemPrompt, ToolsService, LlmRuntime, AgentLoop]) {
        await ctx.plugin(plugin)
      }
      ctx.tools.setRoot(new NativeToolRegistry())
      ctx.tools.register(defineTool({
        name: 'probe_read', description: 'In-memory rendezvous', parameters: {},
        isConcurrencySafe: () => true,
        output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'ok' }] },
        async execute() {
          const call = ++tools
          if (call === 2) both.resolve()
          await both.promise
          if (chain && (call === 1 || call === 7)) throw new Error('probe-private-failure')
          return 'ok'
        },
      }))
      ctx.on('llm/stream', (request, next) => {
        if (request.sessionId) assert.ok(isAgentLoopRequest(request))
        return next()
      })
      ctx.llm.registerAdapter([route.provider], new class extends LlmAdapter {
        async listModels(provider) { return [await this.resolveModel(provider, route.model)] }
        async resolveModel(provider, id) {
          return { provider, id, name: id, context: { contextWindow: 8192 },
            reasoning: { efforts: ['off', 'low', 'high', 'max'].map(id => ({ id, name: id })), defaultEffort: 'low' } }
        }
        async *stream(request) {
          const main = !!request.sessionId
          assert.equal(request.provider, route.provider)
          assert.equal(request.model, route.model)
          let text = 'ok'
          if (main) requests.push(request.reasoningEffort)
          else {
            const prompt = JSON.stringify([request.system, request.messages])
            assert.doesNotMatch(prompt, /probe-private|probe_read/)
            const context = prompt.match(/Current step: (\d+); phase: ([a-z-]+)/)
            judgedSteps.push(context ? Number(context[1]) : null)
            phases.push(context?.[2] ?? 'entry')
            text = context?.[2] === 'tool-failure' ? 'max' : 'high'
            judging.resolve(request.signal)
            await verdict.promise
          }
          if (main && batch && (requests.length === 1 || (chain && [3, 5, 6].includes(requests.length)))) {
            for (const index of [0, 1]) {
              const block = { type: 'tool-call', id: `read-${requests.length}-${index}`, name: 'probe_read', arguments: '{}' }
              yield { type: 'block-start', index, blockType: block.type }
              yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
              yield { type: 'block-end', index, block }
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          } else if (main && batch && (requests.length === 2 || (chain && requests.length === 4))) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'probe retry' } } }
          } else {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        }
      }())
      const { agent } = await ctx.agents.create({ agentOptions: select(entry) })
      let config = { enabled: true, mainEffort: 'dynamic', auto: { mode, trigger, taskCard: false } }
      if (automatic) unmount = mountMainEffort(ctx, { current: () => config }, {
        autoUsage: { noteDecision: ({ decisionStats }) => suggestions.push(decisionStats.level) },
      })
      agent.ctx.on('session/event', (session, event) => {
        if (session !== agent.session) return
        if (event.type === 'model/selection') selections.push(event.data.reasoningEffort)
        if (event.type === 'tool/result' && event.data.message.isError) failures.push(event.data.step)
        if (event.type === 'step/start') started.push(event.data.step)
        if (event.type === 'step/end') ends.push(event.data.step)
        if (event.type === 'tool/result') results++
        if (event.type === 'turn/end') ended.resolve(event.data.reason.kind)
        // Hold the observer until the second proposal to prove the host does not await it.
        if (kind === 'late' && event.type === 'step/end' && event.data.step === 1) return resume.promise
      })
      agent.ctx.on('agent/error', ({ error }) => {
        locked = /proposed reasoning effort.*step preparation fixed/.test(error.message)
      })
      agent.ctx.on('agent/pre-step', async ({ step, modelSelection, signal }, next) => {
        proposed.push(modelSelection.reasoningEffort)
        if (kind === 'empty') return { kind: 'enter', messages: [] }
        if (step === 2 && kind === 'reject') return { kind: 'reject' }
        const decision = await next()
        if (step === 2 && !chain) {
          paused.resolve(signal)
          const effort = await resume.promise
          if (!signal.aborted && kind !== 'preset') agent.model.select(select(effort))
        }
        return decision
      })
      if (kind === 'rewrite') {
        agent.ctx.on('agent/request', async (_, next) => ({ ...await next(), reasoningEffort: 'max' }))
      }
      agent.ctx.on('agent/request-finish', async ({ turn, step, attemptId, reason }, next) => {
        attempts.push({ turn, step, attemptId })
        return reason.kind === 'error' && (attempts.length === 2 || (chain && attempts.length === 4)) ? { kind: 'retry' } : next()
      })
      agent.ctx.on('agent/turn-stopping', () => { stops.push(started.length) })

      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Fix a typo' }], source: { kind: 'user' } }))
      if (automatic && mode === 'model') {
        assert.ok(await Promise.race([judging.promise, ended.promise]) instanceof AbortSignal)
        assert.deepEqual(proposed, [entry], 'the first selection is frozen before the task judgement')
        assert.deepEqual(requests, [])
        if (kind === 'manual') agent.model.select(select('max'))
        verdict.resolve()
      }
      if (batch && !chain && kind !== 'reject') {
        const signal = await Promise.race([paused.promise, ended.promise])
        assert.ok(signal instanceof AbortSignal)
        assert.equal(results, 2)
        assert.equal(requests.length, 1)
        if (kind === 'cancel') agent.cancel({ kind: 'user' })
        if (kind === 'preset') {
          config = { ...config, auto: { mode: 'model', trigger: 'step', judgeModel: 'other' } }
          ctx.emit('loader/volatile-update')
        }
        assert.equal(signal.aborted, kind === 'cancel')
        resume.resolve('max')
      }
      const terminal = await ended.promise
      await agent.whenIdle()
      const raised = mode === 'local' ? 'high' : 'max'
      const adjusting = chain && trigger !== 'turn'
      // The task judgement has no step. Outside the chain, a second proposal is
      // rejected, cancelled or superseded before the plugin resumes from next().
      const judgements = chain ? { turn: [null], step: [null, 2, 3, 4, 5], adaptive: [null, 2, 3, 5] }[trigger]
        : automatic ? [null] : []
      assert.deepEqual(judgedSteps, mode === 'model' ? judgements : [], `${kind}/${mode}/${trigger} judges`)
      assert.equal(suggestions.length, kind === 'manual' ? 0 : judgements.length)
      assert.equal(tools, chain ? 8 : batch ? 2 : 0)
      assert.equal(results, tools)
      assert.deepEqual(failures, chain ? [1, 4] : [])
      assert.equal(locked, kind === 'rewrite')
      assert.equal(terminal, ({ cancel: 'aborted', reject: 'blocked', rewrite: 'error' })[kind] ?? 'completed')
      const continued = kind === 'late' || kind === 'preset'
      const expected = chain ? [entry, taskEffort, adjusting ? raised : taskEffort, taskEffort, taskEffort]
        : batch ? [entry, taskEffort] : [entry]
      assert.deepEqual(proposed, expected)
      assert.deepEqual(started, chain ? [1, 2, 3, 4, 5] : continued ? [1, 2] : kind === 'empty' ? [] : [1])
      assert.deepEqual(ends, started)
      assert.deepEqual(stops, chain ? [5] : continued ? [2] : batch || !automatic ? [] : [1])
      const steps = chain ? [1, 2, 2, 3, 3, 4, 5] : continued ? [1, 2, 2] : automatic ? [1] : []
      assert.deepEqual(attempts.map(a => [a.turn, a.step]), steps.map(step => [1, step]))
      assert.ok(attempts.every(a => a.attemptId))
      assert.equal(new Set(attempts.map(a => a.attemptId)).size, attempts.length)
      assert.deepEqual(requests, steps.map(step => expected[step - 1]))
      const current = agent.model.current().reasoningEffort
      if (chain) {
        assert.deepEqual(selections, adjusting ? [taskEffort, raised, taskEffort, raised, taskEffort] : [taskEffort])
        assert.equal(current, taskEffort)
      } else {
        const final = kind === 'manual' || kind === 'late' ? 'max' : entry
        assert.deepEqual(selections, kind === 'manual' ? [final] : automatic ? [taskEffort, final] : [])
        assert.equal(current, final)
      }
      return { terminal, proposed, started, tools, results, stops, requests, current, judges: judgedSteps.length, selections, suggestions, phases,
        requestSteps: attempts.map(a => a.step), locked }
    } finally {
      verdict.resolve()
      resume.resolve()
      both.resolve()
      unmount?.()
      await ctx.fiber.dispose()
    }
  }

  const observations = {}
  for (const mode of ['local', 'model']) {
    const turn = await scenario('final', mode)
    const step = await scenario('late', mode, 'step')
    const adaptive = await scenario('late', mode, 'adaptive')
    const preset = await scenario('preset', mode, 'adaptive')
    const chain = {}
    for (const trigger of ['turn', 'step', 'adaptive']) chain[trigger] = await scenario('chain', mode, trigger)
    observations[mode] = { turn, step, adaptive, preset, chain }
  }
  const empty = await scenario('empty')
  const rewrite = await scenario('rewrite')
  const manual = await scenario('manual')
  const rejected = await scenario('reject', 'model', 'step')
  const cancelled = await scenario('cancel', 'model', 'step')
  return {
    version, effectiveTrigger: 'next-step',
    main: { turn: 'supported', step: 'supported', adaptive: 'supported' },
    otherExecutors: 'unverified',
    reason: 'Pre-step changes the next step only; both the original step and the changed step retain their own effort on retry.',
    observations, empty, rewrite, manual, rejected, cancelled,
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await probeStepTiming()))
  } catch (error) {
    console.log(JSON.stringify({ ...unknown, code: error.code, reason: 'Host probe failed. Revalidate before enabling step timing.' }))
    process.exitCode = 1
  }
}
