import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { defaultConfig } from '../lib/normalize-config.js'
import { createTaskRegistry as makeRegistry } from '../lib/task-registry.js'

const hostRoot = process.env.DSH_HOST_ROOT?.trim()
const name = 'slim_auto_read'
// Share real role claims with the entry without starting a model or dispatching work.
const registry = makeRegistry()
export const createTaskRegistry = () => registry

const hostProbe = {
  skip: !hostRoot && 'set DSH_HOST_ROOT to enable the installed-host probe',
  timeout: 60_000,
}

async function hostFixture(t, taskRegistry) {
  const anchor = pathToFileURL(resolve(hostRoot, 'package.json'))
  const host = createRequire(anchor)
  const load = id => import(pathToFileURL(host.resolve('@deepseek-ai/' + id)).href)
  const { Context } = await load('cordis')
  const { SessionDataService, ArraySessionData } = await load('dsh-session-data')
  const { checkSessionLog } = await load('dsh-session')
  const { ToolStep } = await load('dsh-tools/pipeline')
  const { defineTool } = await load('dsh-tools')
  const { PtcToolRegistry } = await load('dsh-tool-registry-ptc')
  const { NativeToolRegistry } = await load('dsh-tool-registry-native')
  class MemoryData extends SessionDataService {
    async createData(header) {
      return new ArraySessionData(checkSessionLog(header.id, header, undefined, undefined, 'snapshot'), this)
    }
  }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(MemoryData)
  for (const id of ['session-store', 'session-projection', 'agent', 'system-prompt', 'tools', 'llm', 'agent-loop',
    'fs-local', 'subprocess-local', 'working-directory', 'subagent', 'sandbox-local', 'sandbox-policy', 'ptc-runtime-node']) {
    await ctx.plugin((await load('dsh-' + id)).default)
  }
  const program = new PtcToolRegistry(ctx, { name: 'run_code', host: 'bound' })
  const removePtc = program.mountRoot()
  await ctx.plugin(await load('dsh-tool-fs'), { read: true, readImage: false, write: false, edit: false, applyPatch: false })
  await ctx.plugin(await load('dsh-tool-fs-search'), { sampleOverCapGlobResults: false })

  const cwd = resolve(import.meta.dirname, '..')
  const selection = { provider: 'offline', model: 'offline' }
  const create = async (sessionId, parentSession) => {
    if (parentSession) {
      const task = taskRegistry.reserve({ role: sessionId, parentId: parentSession, prompt: sessionId, cwd })
      taskRegistry.claim(sessionId, { role: sessionId, parentId: parentSession, taskId: task.id, selection })
    }
    return (await ctx.agents.create({ sessionId, agentOptions: selection, meta: { cwd, parentSession } })).agent
  }
  const capture = agent => ToolStep.capture(ctx.tools, agent)
  return { anchor, ctx, defineTool, program, removePtc, NativeToolRegistry, create, capture }
}

test('production slim_auto_read registration follows real PTC and Native roots without masking other owners', hostProbe, async t => {
  const { anchor, ctx, defineTool, program, removePtc, NativeToolRegistry, create, capture } = await hostFixture(t, registry)
  const existing = await create('existing')
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './task-registry.js' && context.parentURL.endsWith('/lib/host-entry.js')) {
        return { url: import.meta.url, shortCircuit: true }
      }
      if (specifier.startsWith('@deepseek-ai/') && context.parentURL.startsWith(new URL('../lib/', import.meta.url).href)) {
        return next(specifier, { ...context, parentURL: anchor.href })
      }
      return next(specifier, context)
    },
  })
  const entry = await import('dsh-auto-slim').finally(() => hooks.deregister())
  const plugin = ctx.plugin(entry, {})
  await plugin
  const owned = ctx.tools.getRegistration(name)
  assert.ok(owned)
  const root = await create('root')
  const writers = [await create('designer', root.id), await create('fixer', root.id)]
  const explorer = await create('explorer', root.id)
  function checkPtc(agent) {
    const step = capture(agent)
    assert.ok(program.declaredBy(step))
    assert.ok(!program.renderSdk(step).includes('tools.slim_auto_read:'), agent.id)
    const bindings = program.bindings(agent, step)
    if (writers.includes(agent)) assert.ok(bindings.some(tool => tool.name === 'slim_auto_feedback'), agent.id)
    assert.ok(!bindings.some(tool => tool.name === name), agent.id)
    assert.equal(ctx.tools.getRegistration(name, agent), undefined)
    for (const id of ['read', 'grep']) assert.ok(bindings.some(tool => tool.name === id))
    return step
  }
  const pinned = checkPtc(existing)
  for (const agent of [root, ...writers]) checkPtc(agent)
  const foreign = defineTool({ name, description: 'Foreign owner', parameters: {},
    output: { schema: { type: 'json' } }, execute: assert.fail })
  const lift = existing.ctx.tools.register(foreign)
  assert.ok(program.bindings(existing, capture(existing)).includes(foreign))
  assert.ok(!program.bindings(existing, pinned).includes(foreign))
  lift()
  checkPtc(existing)

  async function checkNative(agent) {
    const toolStep = capture(agent)
    assert.ok(toolStep.declares(owned), agent.id)
    const requests = [{ mode: 'read', path: 'test/host-ptc-registration.test.mjs', limit: 1 }]
    const { results } = await ctx.tools.execute({ agent, toolStep, signal: AbortSignal.timeout(10_000),
      calls: [{ type: 'tool-call', id: 'batch-' + agent.id, name, arguments: JSON.stringify({ requests }) }] })
    assert.equal(results[0].result.isError, false)
    assert.equal(results[0].result.value.summary.complete, true)
  }
  await checkNative(explorer)
  removePtc()
  const removeNative = ctx.tools.setRoot(new NativeToolRegistry())
  await checkNative(root)
  for (const writer of writers) assert.ok(capture(writer).declares(owned))
  removeNative()
  program.mountRoot()
  for (const agent of [existing, root, ...writers]) checkPtc(agent)
  assert.ok(capture(explorer).declares(owned))

  await plugin.dispose()
  assert.equal(ctx.tools.getRegistration(name), undefined)
  ctx.tools.register(foreign)
  for (const agent of [existing, root, ...writers]) assert.ok(program.bindings(agent, capture(agent)).includes(foreign))
})

test('background result body follows post-execute content in real PTC and Native calls', hostProbe, async t => {
  const registry = makeRegistry()
  const { ctx, defineTool, removePtc, NativeToolRegistry, create, capture } = await hostFixture(t, registry)
  const { mountOrchestrator } = await import('../lib/orchestrator.js')
  const root = await create('result-parent')
  const tool = 'slim_auto_orchestrator'
  const sentinel = 'unfiltered-background-result-87e4db'
  const text = 'x'.repeat(4_000) + sentinel
  const taskId = 'projection-task'
  const offset = 40_960
  const metadata = { taskId, childId: 'projection-child', attemptId: 'projection-attempt',
    offset, totalLength: 65_536, nextOffset: offset + text.length }
  const page = Object.freeze({ ...metadata, text })
  const expected = { status: 'result', ...metadata }
  const unmount = mountOrchestrator(ctx, { current: defaultConfig }, {
    defineTool, registry, dispatcher: {
      execute: assert.fail,
      readBackgroundResult(parent, id, start = 0) {
        if (parent === root && id === taskId && start === offset) return page
      },
    },
  })
  ctx.effect(() => () => { unmount(); registry.dispose() })

  const redacted = [{ type: 'text', text: '[background result redacted by policy]' }]
  let redact = false
  const shows = (result, marker) => result.content.some(block => block.type === 'text' && block.text.includes(marker))
  root.ctx.on('tools/post-execute', (exec, result, next) => {
    if (exec.name !== tool) return next()
    assert.deepEqual(result.value, expected)
    assert.ok(shows(result, sentinel), 'post-execute must receive the projected body')
    return redact ? { kind: 'accept', content: redacted } : next()
  })

  const args = { intent: 'result', taskId, offset }
  const code = [
    `const result = await tools.${tool}(${JSON.stringify(args)})`,
    'inspect(JSON.stringify(result))',
    'inspect(result.text)',
    'inspect(result)',
  ].join('\n')
  for (const name of ['run_code', tool]) {
    const ptc = name === 'run_code'
    if (!ptc) {
      removePtc()
      ctx.tools.setRoot(new NativeToolRegistry())
    }
    for (const filtered of [false, true]) {
      redact = filtered
      const marker = filtered ? redacted[0].text : sentinel
      const input = ptc ? { code, description: 'Inspect a background result page' } : args
      const { results } = await ctx.tools.execute({ agent: root, toolStep: capture(root), signal: AbortSignal.timeout(15_000),
        calls: [{ type: 'tool-call', id: `${name}-result-${filtered}`, name, arguments: JSON.stringify(input) }] })
      const { result } = results[0]
      assert.equal(result.isError, false, result.error?.message)
      if (ptc) {
        const [json, body, ...inspectLines] = result.value.logs.join('').split('\n')
        assert.deepEqual(JSON.parse(json), expected)
        assert.equal(body, 'undefined')
        assert.ok(inspectLines.join('\n').includes(marker), 'inspect(result) must show the final projection')
      } else {
        assert.deepEqual(result.value, expected)
        if (filtered) assert.deepEqual(result.content, redacted)
      }
      assert.ok(shows(result, marker), `${name} must display the final projection`)
      if (filtered) assert.ok(!JSON.stringify(result).includes(sentinel), `${name} exposed the unfiltered body`)
    }
  }
})
