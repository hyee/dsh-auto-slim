// slim-auto-read host fixture: alpha
// slim-auto-read host needle-value-9f3a
// inner-secret-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createSlimAutoReadTool } from '../lib/slim-auto-read.js'

const hostRoot = process.env.DSH_HOST_ROOT?.trim()
const PROBE = 'slim_auto_read_probe'
const CONTENT_PROBE = 'slim_auto_read_content_probe'
const WAIT_TOOL = 'wait_for_abort'
const HOST_PROBE = 'probe_host'

test('native nested execute keeps host scope, policy, observation, cancellation and rollout boundaries', {
  skip: !hostRoot && 'set DSH_HOST_ROOT to enable the installed-host probe',
  timeout: 60_000,
}, async (t) => {
  const requireHost = createRequire(join(resolve(hostRoot), 'package.json'))
  const hostImport = name => import(pathToFileURL(requireHost.resolve(name)).href)
  const [
    { Context }, { ToolsService, defineTool }, { ToolStep }, { NativeToolRegistry },
    { LocalFileSystem }, { LocalSubprocessRuntime }, fsTool, fsSearch,
    { getDshRuntimeVersion, evaluatePluginCompatibility },
  ] = await Promise.all([
    hostImport('@deepseek-ai/cordis'), hostImport('@deepseek-ai/dsh-tools'),
    hostImport('@deepseek-ai/dsh-tools/pipeline'), hostImport('@deepseek-ai/dsh-tool-registry-native'),
    hostImport('@deepseek-ai/dsh-fs-local'), hostImport('@deepseek-ai/dsh-subprocess-local'),
    hostImport('@deepseek-ai/dsh-tool-fs'), hostImport('@deepseek-ai/dsh-tool-fs-search'),
    hostImport('@deepseek-ai/dsh-app-boot'),
  ])
  const runtimeVersion = getDshRuntimeVersion()
  t.diagnostic(`slim-auto-read host probe runtime version: ${runtimeVersion}`)
  const pluginManifest = createRequire(import.meta.url)('../package.json')
  const compatibility = evaluatePluginCompatibility(pluginManifest)
  assert.equal(compatibility, undefined, `dsh-auto-slim@${pluginManifest.version} is incompatible with DSH ${runtimeVersion}: ${JSON.stringify(compatibility)}`)
  for (const name of ['dsh', 'dsh-app-boot', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-tool-fs', 'dsh-tool-fs-search', 'dsh-fs-local', 'dsh-subprocess-local']) {
    assert.equal(requireHost(`@deepseek-ai/${name}/package.json`).version, runtimeVersion, `@deepseek-ai/${name} must match runtime ${runtimeVersion}`)
  }

  const fixturePath = fileURLToPath(import.meta.url)
  const fixtureDir = dirname(fixturePath)
  const fixtureName = basename(fixturePath)
  const needle = ['needle', 'value', '9f3a'].join('-')
  const innerText = `inner-secret-${'x'.repeat(1500)}`
  const alphaLine = '// slim-auto-read host fixture: alpha'
  const matchLine = `// slim-auto-read host ${needle}`
  const innerLine = `// ${innerText}`
  const redactedText = '[redacted by post-execute]'
  const remoteDir = fixtureDir

  let ctx
  try {
    ctx = new Context()
    ctx.provide('systemPrompt', {
      tools() { return () => {} },
      section() { return () => {} },
      getSectionOrder() { return 0 },
    })
    await ctx.plugin(ToolsService)
    ctx.tools.setRoot(new NativeToolRegistry())
    new LocalFileSystem(ctx, { cwd: fixtureDir, diffBasisMaxBytes: 1024 * 1024 })
    const subprocess = new LocalSubprocessRuntime(ctx)
    const spawnSpecs = []
    const realSpawn = subprocess.spawn.bind(subprocess)
    subprocess.spawn = async (spec) => {
      spawnSpecs.push(spec)
      return await realSpawn(spec)
    }

    const cwdCalls = []
    ctx.provide('workingDirectory', {
      async ensure(agent, signal) {
        cwdCalls.push({ agent, signal })
        signal?.throwIfAborted()
        return fixtureDir
      },
    })
    let approvalOutcome = 'allowed-once'
    const approvals = []
    const policyOrder = []
    ctx.provide('approval', {
      async request(request) {
        approvals.push(request)
        policyOrder.push(`approval:${request.callId}`)
        return approvalOutcome
      },
    })
    const observations = []
    ctx.on('fs/observed', (target, observation, actor) => observations.push({ target, observation, actor }))

    const fsFiber = ctx.plugin(fsTool, { read: true, readImage: false, write: false, edit: false, applyPatch: false })
    await fsFiber
    await ctx.plugin(fsSearch, { sampleOverCapGlobResults: false })

    let readBarrier = null
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name !== 'read' && exec.name !== 'grep') return next()
      policyOrder.push(`pre:${exec.callId}`)
      if (readBarrier !== null && exec.name === 'read' && readBarrier.matches(exec)) {
        await readBarrier.arrive(exec)
      }
      return { kind: 'ask', reason: 'probe policy' }
    })
    let guardDeny
    const guards = []
    ctx.tools.guard((exec) => {
      if (exec.name !== 'read' && exec.name !== 'grep') return undefined
      guards.push(exec)
      policyOrder.push(`guard:${exec.callId}`)
      return guardDeny
    })
    let redactedTool
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.name === redactedTool) {
        return { kind: 'accept', content: [{ type: 'text', text: redactedText }] }
      }
      return next()
    })

    const remoteAgent = { id: 'remote-agent' }
    const remoteTarget = { id: 'remote-host', cwd: remoteDir }
    const rendered = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]

    // Test-only host registry selected through the public ctx.tools.setHosts() seam.
    class BoundHostProbe {
      view
      offered = new WeakMap()
      constructor(resolveTarget) { this.resolveTarget = resolveTarget }
      register() { throw new Error('probe host owns no tools') }
      include(view) {
        this.view = view
        return () => { if (this.view === view) this.view = undefined }
      }
      offer(definition) {
        if (definition.host === 'explicit' || definition.host === 'independent') return definition
        let copy = this.offered.get(definition)
        if (copy === undefined) {
          copy = {
            ...definition,
            host: 'bound',
            origin: definition,
            resolveHost: (_args, exec) => this.resolveTarget(exec),
          }
          this.offered.set(definition, copy)
        }
        return copy
      }
      get(name, scope) {
        const definition = this.view?.get(name, scope)
        return definition === undefined ? undefined : this.offer(definition)
      }
      getAll(scope) {
        return (this.view?.getAll(scope) ?? []).map(definition => this.offer(definition))
      }
    }
    ctx.tools.setHosts(new BoundHostProbe(exec => exec.agent === remoteAgent ? remoteTarget : undefined))

    const state = { nextCalls: [], nested: [] }
    ctx.tools.register(defineTool({
      name: PROBE,
      description: 'Test-only native composite probe',
      parameters: {},
      output: { schema: { type: 'json' }, render: rendered },
      async execute(_args, exec) {
        const nested = await ctx.tools.execute({
          calls: state.nextCalls,
          signal: exec.signal,
          agent: exec.agent,
          toolStep: exec.toolStep,
        })
        state.nested.push(nested)
        return { count: nested.results.length, errorCount: nested.results.filter(({ result }) => result.isError).length }
      },
    }))
    ctx.tools.register(defineTool({
      name: CONTENT_PROBE,
      description: 'Test-only consumer of final post-policy content',
      parameters: {},
      output: { schema: { type: 'json' }, render: rendered },
      async execute(_args, exec) {
        const nested = await ctx.tools.execute({
          calls: [{ id: 'redacted-read', name: 'read', arguments: JSON.stringify({ file_path: fixtureName }) }],
          signal: exec.signal,
          agent: exec.agent,
          toolStep: exec.toolStep,
        })
        state.nested.push(nested)
        const result = nested.results[0].result
        return { isError: result.isError, content: result.content }
      },
    }))
    let waitSignal
    let startWait
    const waitStarted = new Promise(resolveStarted => { startWait = resolveStarted })
    ctx.tools.register(defineTool({
      name: WAIT_TOOL,
      description: 'Test-only nested cancellation observer',
      parameters: {},
      output: { schema: { type: 'json' }, render: rendered },
      async execute(_args, exec) {
        waitSignal = exec.signal
        startWait()
        await new Promise((resolveAbort) => {
          if (exec.signal.aborted) resolveAbort()
          else exec.signal.addEventListener('abort', () => resolveAbort(), { once: true })
        })
        return { aborted: exec.signal.aborted }
      },
    }))
    ctx.tools.register(defineTool({
      name: HOST_PROBE,
      description: 'Test-only bound execution-host observer',
      parameters: {},
      host: 'bound',
      output: { schema: { type: 'json' }, render: rendered },
      async execute(_args, exec) {
        return {
          agentId: exec.agent?.id ?? null,
          hostId: exec.host?.id ?? null,
          cwd: exec.host?.cwd ?? null,
        }
      },
    }))

    const events = []
    const agent = {
      id: 'outer-agent',
      session: {
        append(type, data) {
          events.push({ type, data })
          return { seq: events.length }
        },
      },
    }
    const slimAutoReadTool = createSlimAutoReadTool({ defineTool, tools: ctx.tools })
    ctx.tools.register(slimAutoReadTool)
    assert.equal(typeof slimAutoReadTool.isConcurrencySafe, 'function')
    assert.equal(slimAutoReadTool.isConcurrencySafe({
      requests: [{ mode: 'read', path: fixtureName }],
    }), true)
    assert.equal(slimAutoReadTool.isConcurrencySafe({
      requests: [{ mode: 'read' }],
    }), false)
    const step = ToolStep.capture(ctx.tools, agent)
    const remoteStep = ToolStep.capture(ctx.tools, remoteAgent)
    const probeInput = (callId, signal, targetAgent = agent, targetStep = step, log) => ({
      calls: [{ id: callId, name: PROBE, arguments: '{}' }],
      signal,
      agent: targetAgent,
      toolStep: targetStep,
      ...(log === undefined ? {} : { log }),
    })
    const reset = () => {
      cwdCalls.length = 0
      approvals.length = 0
      guards.length = 0
      policyOrder.length = 0
      observations.length = 0
      spawnSpecs.length = 0
    }

    // Normal path: official read and grep run from inside a real tool execute.
    reset()
    state.nextCalls = [
      { id: 'child-read-1', name: 'read', arguments: JSON.stringify({ file_path: fixtureName }) },
      { id: 'child-grep-1', name: 'grep', arguments: JSON.stringify({ pattern: needle }) },
    ]
    state.nested = []
    const normal = await ctx.tools.execute(probeInput(
      'outer-normal', new AbortController().signal, agent, step, { turn: 1, step: 1 },
    ))
    assert.equal(normal.results.length, 1)
    assert.equal(normal.results[0].callId, 'outer-normal')
    assert.equal(normal.results[0].result.isError, false)
    assert.equal(normal.additionalContexts.length, 0)
    assert.equal(state.nested.length, 1)
    assert.deepEqual(state.nested[0].results.map(({ callId }) => callId), ['child-read-1', 'child-grep-1'])
    const readResult = state.nested[0].results[0].result
    const grepResult = state.nested[0].results[1].result
    assert.equal(readResult.isError, false)
    assert.equal(grepResult.isError, false)
    assert.equal(readResult.value.lines[0].text, alphaLine)
    assert.equal(readResult.value.lines[1].text, matchLine)
    assert.equal(readResult.value.lines[2].text, innerLine)
    assert.ok(readResult.content[0].text.includes(innerLine))
    assert.equal(readResult.value.path.toLowerCase(), fixturePath.toLowerCase())
    assert.deepEqual(grepResult.value.matches, [{ path: fixtureName, lineNumber: 2, line: matchLine }])
    assert.match(grepResult.content[0].text, /Found 1 match/)

    assert.equal(cwdCalls.length, 2)
    assert.ok(cwdCalls.every(({ agent: seenAgent, signal }) =>
      seenAgent === agent && signal instanceof AbortSignal && !signal.aborted))
    assert.equal(spawnSpecs.length, 1)
    assert.equal(spawnSpecs[0].cwd.toLowerCase(), fixtureDir.toLowerCase())
    assert.ok(spawnSpecs[0].argv.includes('--no-config'))
    assert.ok(spawnSpecs[0].argv.includes(`--regexp=${needle}`))
    assert.ok(spawnSpecs[0].signal instanceof AbortSignal && !spawnSpecs[0].signal.aborted)

    assert.equal(approvals.length, 2)
    const approvalByName = new Map(approvals.map(request => [request.toolName, request]))
    assert.equal(approvalByName.get('read').callId, 'child-read-1')
    assert.equal(approvalByName.get('grep').callId, 'child-grep-1')
    for (const request of approvals) {
      assert.equal(request.agent, agent)
      assert.equal(request.reason, 'probe policy')
      assert.ok(request.signal instanceof AbortSignal)
    }
    assert.equal(guards.length, 2)
    assert.ok(guards.every(exec => exec.agent === agent && exec.host === undefined && exec.parent === undefined))
    for (const callId of ['child-read-1', 'child-grep-1']) {
      const pre = policyOrder.indexOf(`pre:${callId}`)
      const approval = policyOrder.indexOf(`approval:${callId}`)
      const guard = policyOrder.indexOf(`guard:${callId}`)
      assert.ok(pre >= 0 && pre < approval && approval < guard, `policy order for ${callId}: ${policyOrder.join(', ')}`)
    }
    assert.equal(observations.length, 1)
    assert.equal(observations[0].observation.kind, 'present')
    assert.equal(observations[0].actor.agent, agent)
    assert.equal(ctx.fs.processPath(observations[0].target).toLowerCase(), fixturePath.toLowerCase())

    // Only the outer call is logged as model-visible tool/call + tool/result.
    assert.deepEqual(events.map(({ type }) => type), ['tool/call', 'tool/result'])
    assert.equal(events[0].data.name, PROBE)
    assert.equal(events[1].data.turn, 1)
    const visibleLog = JSON.stringify(events)
    assert.equal(visibleLog.includes(innerText), false)
    assert.equal(visibleLog.includes(needle), false)

    // Approval rejection denies the child without reaching guards or the tool body.
    reset()
    approvalOutcome = 'rejected'
    state.nextCalls = [{ id: 'child-read-denied', name: 'read', arguments: JSON.stringify({ file_path: fixtureName }) }]
    state.nested = []
    const rejected = await ctx.tools.execute(probeInput('outer-rejected', new AbortController().signal))
    const rejectedChild = state.nested[0].results[0].result
    assert.equal(rejected.results[0].result.isError, false)
    assert.equal(rejectedChild.isError, true)
    assert.equal(rejectedChild.error.info.code, 'APPROVAL_REJECTED')
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].agent, agent)
    assert.equal(guards.length, 0)
    assert.equal(cwdCalls.length, 0)
    assert.equal(observations.length, 0)
    assert.equal(events.length, 2)
    approvalOutcome = 'allowed-once'

    // A guard denial also stops the child before dispatch.
    reset()
    guardDeny = { reason: 'blocked by probe guard', info: { name: 'ProbeGuardError', code: 'PROBE_GUARD' } }
    state.nextCalls = [{ id: 'child-read-guarded', name: 'read', arguments: JSON.stringify({ file_path: fixtureName }) }]
    state.nested = []
    const guarded = await ctx.tools.execute(probeInput('outer-guarded', new AbortController().signal))
    const guardedChild = state.nested[0].results[0].result
    assert.equal(guarded.results[0].result.isError, false)
    assert.equal(guardedChild.isError, true)
    assert.equal(guardedChild.error.info.code, 'PROBE_GUARD')
    assert.match(guardedChild.content[0].text, /blocked by probe guard/)
    assert.equal(approvals.length, 1)
    assert.equal(guards.length, 1)
    assert.equal(guards[0].agent, agent)
    assert.equal(cwdCalls.length, 0)
    assert.equal(observations.length, 0)
    guardDeny = undefined

    // post-execute may replace content while canonical value stays raw. A consumer
    // of final content must not re-expose that value.
    state.nested = []
    redactedTool = 'read'
    let redacted
    try {
      redacted = await ctx.tools.execute({
        calls: [{ id: 'outer-redacted', name: CONTENT_PROBE, arguments: '{}' }],
        signal: new AbortController().signal,
        agent,
        toolStep: step,
      })
    } finally {
      redactedTool = undefined
    }
    const redactedOuter = redacted.results[0].result
    const redactedChild = state.nested[0].results[0].result
    assert.equal(redactedOuter.isError, false)
    assert.equal(redactedChild.isError, false)
    assert.equal(redactedChild.value.lines[2].text, innerLine)
    assert.deepEqual(redactedChild.content, [{ type: 'text', text: redactedText }])
    assert.deepEqual(redactedOuter.value.content, [{ type: 'text', text: redactedText }])
    assert.equal(JSON.stringify(redactedOuter).includes(innerText), false)

    // Cancellation reaches the nested tool and both outcomes report ABORTED.
    state.nested = []
    state.nextCalls = [{ id: 'child-cancelled', name: WAIT_TOOL, arguments: '{}' }]
    const controller = new AbortController()
    const pending = ctx.tools.execute(probeInput('outer-aborted', controller.signal))
    await waitStarted
    controller.abort(new Error('probe cancellation'))
    const aborted = await pending
    assert.equal(waitSignal.aborted, true)
    assert.equal(aborted.results[0].result.isError, true)
    assert.equal(aborted.results[0].result.error.info.code, 'ABORTED')
    const cancelledChild = state.nested[0].results[0].result
    assert.equal(cancelledChild.isError, true)
    assert.equal(cancelledChild.error.info.code, 'ABORTED')

    // A bound host resolves from the outer Agent; no parent token is needed for this propagation.
    state.nested = []
    state.nextCalls = [{ id: 'child-host', name: HOST_PROBE, arguments: '{}' }]
    const hosted = await ctx.tools.execute(probeInput(
      'outer-hosted', new AbortController().signal, remoteAgent, remoteStep,
    ))
    assert.equal(hosted.results[0].result.isError, false)
    const hostedChild = state.nested[0].results[0].result
    assert.equal(hostedChild.isError, false)
    assert.deepEqual(hostedChild.value, {
      agentId: remoteAgent.id,
      hostId: remoteTarget.id,
      cwd: remoteTarget.cwd,
    })

    // Compare the same dependent lookup via native tools and one composite call.
    const visibleResultText = outcome => {
      const result = outcome.results[0].result
      assert.equal(result.isError, false, JSON.stringify(result.content))
      return result.content.map(block => block.text).join('\n')
    }
    const invoke = (id, name, args, stepNumber) => ctx.tools.execute({
      calls: [{ id, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
      toolStep: step,
      log: { turn: 2, step: stepNumber },
    })
    events.length = 0
    const search = { pattern: needle, path: fixtureName }
    const baselineGrep = visibleResultText(await invoke('baseline-grep', 'grep', search, 1))
    assert.ok(baselineGrep.includes(`Line 2: ${matchLine}`))
    const baselineRead = visibleResultText(await invoke('baseline-read', 'read', {
      file_path: fixtureName, offset: 1, limit: 3,
    }, 2))
    assert.ok(baselineRead.includes(`1: ${alphaLine}`))
    assert.deepEqual(events.map(({ type }) => type), ['tool/call', 'tool/result', 'tool/call', 'tool/result'])

    reset()
    events.length = 0
    const combinedArgs = { requests: [{ mode: 'search', ...search, context_lines: 1 }] }
    const combined = visibleResultText(await invoke('combined', 'slim_auto_read', combinedArgs, 3))
    assert.ok(combined.includes(`Line 2: ${matchLine}`))
    assert.ok(combined.includes(`1: ${alphaLine}`))
    assert.equal(combined.split(matchLine).length - 1, 1, 'do not echo grep hits in read context')
    assert.ok(Buffer.byteLength(combined, 'utf8') <= 8192)
    assert.deepEqual(guards.map(exec => exec.name), ['grep', 'read'])
    assert.ok(guards.every(exec => exec.agent === agent && exec.toolStep === step))
    assert.deepEqual(approvals.map(request => request.toolName), ['grep', 'read'])
    assert.equal(observations.length, 1)
    assert.equal(observations[0].actor.agent, agent)
    assert.deepEqual(events.map(({ type }) => type), ['tool/call', 'tool/result'])
    assert.equal(events[0].data.name, 'slim_auto_read')

    reset()
    redactedTool = 'grep'
    try {
      const safe = visibleResultText(await invoke('combined-redacted', 'slim_auto_read', combinedArgs, 4))
      assert.ok(safe.includes(redactedText))
      assert.ok(!safe.includes(matchLine) && !safe.includes(alphaLine))
      assert.deepEqual(guards.map(exec => exec.name), ['grep'])
      assert.equal(observations.length, 0)
    } finally {
      redactedTool = undefined
    }

    // Two slim_auto_read calls in one real scheduler batch must overlap their inner reads.
    reset()
    const barrier = {
      waiting: 0,
      peak: 0,
      released: false,
      entered: [],
      waiters: [],
      matches: exec => exec.callId.includes(':outer-concurrent-'),
      arrive(exec) {
        const state = this
        return new Promise((resolve, reject) => {
          let settled = false
          const finish = (error) => {
            if (settled) return
            settled = true
            state.waiting -= 1
            const waiter = state.waiters.indexOf(finish)
            if (waiter >= 0) state.waiters.splice(waiter, 1)
            exec.signal.removeEventListener('abort', onAbort)
            if (error === undefined) resolve()
            else reject(error)
          }
          const onAbort = () => finish(exec.signal.reason ?? new Error('read barrier aborted'))
          state.waiters.push(finish)
          state.waiting += 1
          state.peak = Math.max(state.peak, state.waiting)
          state.entered.push(exec.callId)
          if (exec.signal.aborted) return onAbort()
          exec.signal.addEventListener('abort', onAbort, { once: true })
          if (state.waiting >= 2) {
            state.released = true
            for (const wake of state.waiters.splice(0)) wake()
          }
        })
      },
    }
    readBarrier = barrier
    const concurrencyController = new AbortController()
    let concurrencyTimedOut = false
    const concurrencyTimer = setTimeout(() => {
      concurrencyTimedOut = true
      concurrencyController.abort(new Error('concurrency barrier timed out: inner reads did not overlap'))
    }, 5000)
    try {
      const concurrent = await ctx.tools.execute({
        calls: [
          {
            id: 'outer-concurrent-a',
            name: 'slim_auto_read',
            arguments: JSON.stringify({ requests: [{ mode: 'read', path: fixtureName, offset: 1, limit: 1 }] }),
          },
          {
            id: 'outer-concurrent-b',
            name: 'slim_auto_read',
            arguments: JSON.stringify({ requests: [{ mode: 'read', path: fixtureName, offset: 2, limit: 1 }] }),
          },
        ],
        agent,
        toolStep: step,
        signal: concurrencyController.signal,
      })
      assert.equal(concurrencyTimedOut, false, 'inner reads overlapped before the timeout')
      assert.equal(concurrencyController.signal.aborted, false)
      assert.equal(barrier.released, true)
      assert.ok(barrier.peak >= 2, `expected overlapping inner reads, peak=${barrier.peak}, entered=${barrier.entered.join(', ')}`)
      assert.equal(barrier.entered.length, 2)
      assert.equal(concurrent.results.length, 2)
      assert.deepEqual(concurrent.results.map(({ callId }) => callId), ['outer-concurrent-a', 'outer-concurrent-b'])
      for (const { result } of concurrent.results) {
        assert.equal(result.isError, false, JSON.stringify(result.content))
        assert.equal(result.content.length, 1)
        assert.equal(result.content[0].type, 'text')
        assert.equal(result.content[0].text, result.value.text)
        assert.match(result.content[0].text, /^slim_auto_read results/)
        assert.deepEqual(result.value.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: false, complete: true })
      }
      const firstConcurrentText = concurrent.results[0].result.content[0].text
      const secondConcurrentText = concurrent.results[1].result.content[0].text
      assert.ok(firstConcurrentText.includes(`1: ${alphaLine}`))
      assert.equal(firstConcurrentText.includes(matchLine), false)
      assert.ok(secondConcurrentText.includes(`2: ${matchLine}`))
      assert.equal(secondConcurrentText.includes(alphaLine), false)
      assert.equal(approvals.length, 2)
      assert.deepEqual(approvals.map(request => request.toolName), ['read', 'read'])
      assert.ok(approvals.every(request => request.agent === agent && request.reason === 'probe policy' && request.signal instanceof AbortSignal))
      assert.equal(guards.length, 2)
      assert.ok(guards.every(exec => exec.name === 'read' && exec.agent === agent && exec.toolStep === step && exec.host === undefined && exec.parent === undefined))
      for (const request of approvals) {
        const pre = policyOrder.indexOf(`pre:${request.callId}`)
        const approval = policyOrder.indexOf(`approval:${request.callId}`)
        const guard = policyOrder.indexOf(`guard:${request.callId}`)
        assert.ok(pre >= 0 && pre < approval && approval < guard, `policy order for ${request.callId}: ${policyOrder.join(', ')}`)
      }
      assert.equal(observations.length, 2)
      assert.ok(observations.every(({ observation, actor }) => observation.kind === 'present' && actor.agent === agent))
      for (const { target } of observations) {
        assert.equal(ctx.fs.processPath(target).toLowerCase(), fixturePath.toLowerCase())
      }
    } finally {
      clearTimeout(concurrencyTimer)
      readBarrier = null
    }

    // A replacement made after the step was captured is not authorized by the old step.
    reset()
    await fsFiber.dispose()
    assert.equal(ctx.tools.get('read', agent), undefined)
    let replacementCalls = 0
    const removeReplacement = ctx.tools.register(defineTool({
      name: 'read',
      description: 'Unauthorized replacement probe',
      parameters: {},
      output: { schema: { type: 'json' }, render: rendered },
      async execute() {
        replacementCalls += 1
        return { called: true }
      },
    }))
    state.nextCalls = [{ id: 'child-replaced', name: 'read', arguments: JSON.stringify({ file_path: fixtureName }) }]
    state.nested = []
    const replaced = await ctx.tools.execute(probeInput('outer-replaced', new AbortController().signal))
    const replacedChild = state.nested[0].results[0].result
    assert.equal(replaced.results[0].result.isError, false)
    assert.equal(replacedChild.isError, true)
    assert.equal(replacedChild.error.info.code, 'UNKNOWN_TOOL')
    assert.equal(replacementCalls, 0)
    assert.equal(observations.length, 0)

    // Once the declared tool is also gone, the call still stays UNKNOWN_TOOL and uncalled.
    removeReplacement()
    state.nextCalls = [{ id: 'child-missing', name: 'read', arguments: JSON.stringify({ file_path: fixtureName }) }]
    state.nested = []
    const missing = await ctx.tools.execute(probeInput('outer-missing', new AbortController().signal))
    const missingChild = state.nested[0].results[0].result
    assert.equal(missing.results[0].result.isError, false)
    assert.equal(missingChild.isError, true)
    assert.equal(missingChild.error.info.code, 'UNKNOWN_TOOL')
    assert.equal(replacementCalls, 0)
    assert.equal(observations.length, 0)
  } finally {
    if (ctx !== undefined) await ctx.fiber.dispose()
  }
})
