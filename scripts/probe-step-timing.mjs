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
    const batch = ['late', 'cancel', 'reject', 'preset'].includes(kind)
    const automatic = kind !== 'empty' && kind !== 'rewrite'
    const ctx = new Context()
    const both = Promise.withResolvers(), judging = Promise.withResolvers(), verdict = Promise.withResolvers()
    const paused = Promise.withResolvers(), resume = Promise.withResolvers(), ended = Promise.withResolvers()
    const requests = [], proposed = [], started = [], ends = [], attempts = [], stops = []
    let tools = 0, results = 0, judges = 0, locked = false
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
          if (++tools === 2) both.resolve()
          await both.promise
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
          if (main) requests.push(request.reasoningEffort)
          else {
            judges++
            judging.resolve(request.signal)
            await verdict.promise
          }
          if (main && batch && requests.length === 1) {
            for (const index of [0, 1]) {
              const block = { type: 'tool-call', id: 'read-' + index, name: 'probe_read', arguments: '{}' }
              yield { type: 'block-start', index, blockType: block.type }
              yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
              yield { type: 'block-end', index, block }
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          } else if (main && batch && requests.length === 2) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'probe retry' } } }
          } else {
            const text = main ? 'ok' : 'high'
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        }
      }())
      const { agent } = await ctx.agents.create({ agentOptions: select(mode === 'local' ? 'high' : 'low') })
      let config = { enabled: true, mainEffort: 'dynamic', auto: { mode, trigger, taskCard: false } }
      if (automatic) unmount = mountMainEffort(ctx, { current: () => config })
      agent.ctx.on('session/event', (session, event) => {
        if (session !== agent.session) return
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
        if (step === 2) {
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
        return reason.kind === 'error' && attempts.length === 2 ? { kind: 'retry' } : next()
      })
      agent.ctx.on('agent/turn-stopping', () => { stops.push(started.length) })

      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Fix a typo' }], source: { kind: 'user' } }))
      if (automatic && mode === 'model') {
        assert.ok(await Promise.race([judging.promise, ended.promise]) instanceof AbortSignal)
        assert.deepEqual(requests, [])
        if (kind === 'manual') agent.model.select(select('max'))
        verdict.resolve()
      }
      if (batch && kind !== 'reject') {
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
      assert.equal(judges, automatic && mode === 'model' ? 1 : 0)
      assert.equal(tools, batch ? 2 : 0)
      assert.equal(results, tools)
      assert.equal(locked, kind === 'rewrite')
      assert.equal(terminal, ({ cancel: 'aborted', reject: 'blocked', rewrite: 'error' })[kind] ?? 'completed')
      const continued = kind === 'late' || kind === 'preset'
      const effort = kind === 'manual' ? 'max' : automatic && mode === 'model' ? 'high' : 'low'
      assert.deepEqual(proposed, batch ? [effort, effort] : [effort])
      assert.deepEqual(started, continued ? [1, 2] : kind === 'empty' ? [] : [1])
      assert.deepEqual(ends, started)
      assert.deepEqual(stops, continued ? [2] : batch || !automatic ? [] : [1])
      assert.deepEqual(attempts.map(a => [a.turn, a.step]), continued ? [[1, 1], [1, 2], [1, 2]] : automatic ? [[1, 1]] : [])
      assert.ok(attempts.every(a => a.attemptId))
      assert.equal(new Set(attempts.map(a => a.attemptId)).size, attempts.length)
      assert.deepEqual(requests, continued ? [effort, effort, effort] : automatic ? [effort] : [])
      const current = agent.model.current().reasoningEffort
      if (automatic) assert.equal(current, kind === 'late' ? 'max' : effort)
      return { terminal, proposed, started, tools, results, stops, requests, current, judges,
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
    observations[mode] = { turn, step, adaptive, preset }
  }
  const empty = await scenario('empty')
  const rewrite = await scenario('rewrite')
  const manual = await scenario('manual')
  const rejected = await scenario('reject', 'model', 'step')
  const cancelled = await scenario('cancel', 'model', 'step')
  return {
    version, effectiveTrigger: 'turn',
    main: { turn: 'supported', step: 'unsupported', adaptive: 'unsupported' },
    otherExecutors: 'unverified',
    reason: 'Selecting max in awaited pre-step left continuation and retry unchanged. Revalidate after changing host.',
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
