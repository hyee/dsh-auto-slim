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
  const sessions = entry.getSessionSettings(plugin.ctx)

  const checkToggle = mode => t.test(`${mode} session switch hides and restores root tools on the next step`, async () => {
    const expected = ['slim_auto_council', 'slim_auto_delegate', 'slim_auto_orchestrator',
      ...(mode === 'Native' ? [name] : []), 'slim_auto_resume', 'slim_auto_task_status', 'slim_auto_workspace_status']
    async function check(agent, enabled) {
      const { tools, sections, contexts } = await ctx.systemPrompt.assemble({
        scope: agent, session: agent.session, toolStep: capture(agent),
      })
      let names = tools.map(tool => tool.name)
      if (mode === 'PTC') {
        assert.deepEqual(names, ['run_code'])
        const sdk = sections.find(section => section.name === 'tools:sdk').text
        names = Array.from(sdk.matchAll(/^tools\.(\w+):/gm), match => match[1])
      }
      assert.deepEqual(names.filter(id => id.startsWith('slim_auto')).sort(), enabled ? expected : [], agent.id)
      for (const id of ['read', 'grep', 'glob']) assert.ok(names.includes(id), `${agent.id}: ${id}`)
      if (enabled) {
        for (const id of ['auto-slim:delegation', 'auto-slim:council']) {
          assert.ok(sections.some(section => section.name === id && section.text), id)
        }
      } else {
        for (const { name, text } of [...sections, ...contexts]) {
          if (name.startsWith('auto-slim:')) assert.equal(text, '', name)
          assert.doesNotMatch(text, /slim_auto|dsh-auto-slim/, name)
        }
      }
    }
    await check(root, true)
    for (const enabled of [false, true]) {
      sessions.setSession(root.session.id, { enabled })
      await check(root, enabled)
      await check(existing, true)
    }
  })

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
  await checkToggle('PTC')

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
  await checkToggle('Native')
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

for (const mode of ['PTC', 'Native']) {
  test(`read-only child loads only the requested MCP tool for its next step on a real ${mode} host`, hostProbe, async t => {
    const registry = makeRegistry()
    const { anchor, ctx, defineTool, program, removePtc, NativeToolRegistry, create, capture } = await hostFixture(t, registry)
    if (mode === 'Native') {
      removePtc()
      ctx.tools.setRoot(new NativeToolRegistry())
    }

    // shortcut: DSH 0.4.0-rc.1 ships these modules beside its types entry, use public exports if added.
    const mcp = pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/dsh-mcp-client/types'))
    const { McpToolLoader } = await import(new URL('./tool-loading.js', mcp))
    const { McpStatusCell } = await import(new URL('./status.js', mcp))
    const loader = 'mcp__docs__load_tools'
    const target = raw => defineTool({ name: `mcp__docs__${raw}`, description: 'Offline document lookup', parameters: {},
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      execute: async (_, { agent }) => `${raw} for ${agent.id}` })
    const page = target('get_page')
    const unused = target('unused')
    let withdraw
    await ctx.inject(['tools'], server => {
      const docs = new McpToolLoader(server, 'docs', 80, new McpStatusCell(assert.fail))
      withdraw = docs.publish(new Map([['get_page', page], ['unused', unused]]))
    })

    const { mountOrchestrator } = await import('../lib/orchestrator.js')
    const config = defaultConfig()
    config.externalToolPolicies.docs = 'read-only'
    const unmount = mountOrchestrator(ctx, { current: () => config }, { defineTool, registry, dispatcher: { execute: assert.fail } })
    ctx.effect(() => () => { unmount(); registry.dispose() })
    const root = await create('docs-parent')
    assert.equal(program.declaredBy(capture(root)), mode === 'PTC')
    const child = await create('explorer', root.id)
    const mcpNames = step => step.declarations.map(tool => tool.name).filter(name => name.startsWith('mcp__')).sort()
    async function invoke(toolStep, id, name, args = {}) {
      const { results } = await ctx.tools.execute({ agent: child, toolStep, signal: AbortSignal.timeout(10_000),
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] })
      return results[0].result
    }
    async function denied(step, id) {
      const result = await invoke(step, id, page.name)
      assert.equal(result.isError, true)
      assert.equal(result.error.message, `auto-slim: role "explorer" has no verified ${page.name} tool available.`)
    }

    const before = capture(child)
    assert.deepEqual(mcpNames(before), [loader])
    assert.equal(ctx.tools.getRegistration(page.name, child), undefined)
    const load = await invoke(before, 'load', loader, { tools: ['get_page'] })
    assert.equal(load.isError, false, load.error?.message)
    assert.equal(load.value, `Loaded: ${page.name}.`)
    assert.equal(ctx.tools.getRegistration(page.name, child), page)
    assert.equal(ctx.tools.getRegistration(unused.name, child), undefined)
    await denied(before, 'too-early')

    const next = capture(child)
    assert.deepEqual(mcpNames(next), [page.name, loader])
    const read = await invoke(next, 'read-page', page.name)
    assert.equal(read.isError, false, read.error?.message)
    assert.equal(read.value, `get_page for ${child.id}`)
    const sibling = await create('oracle', root.id)
    assert.equal(ctx.tools.getRegistration(page.name, root), undefined)
    assert.equal(ctx.tools.getRegistration(page.name, sibling), undefined)
    assert.deepEqual(mcpNames(capture(sibling)), [loader])

    withdraw()
    assert.deepEqual(mcpNames(capture(child)), [])
    await denied(next, 'withdrawn')
  })
}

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
      assert.equal(result.isError, false, `[name=${name}, filtered=${filtered}] ${result.error?.message ?? 'expected isError === false'}`)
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
