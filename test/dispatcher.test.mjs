// Unit tests for lib/dispatcher.js.
//
// Evidence boundary: these tests use fake Cordis services (a subagent host
// and an LLM catalog surface) plus the real in-memory task registry
// (lib/task-registry.js) and the real roles/effort modules behind the
// dispatcher. They do not boot a real DSH host or start a real subagent/Session.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDispatcher } from '../lib/dispatcher.js'
import { normalizeConfig } from '../lib/normalize-config.js'
import { rolePrompt } from '../lib/roles.js'
import { createTaskRegistry } from '../lib/task-registry.js'

const CWD = '/repo'

function assignment({
  model = { provider: 'p', model: 'm1' },
  effort = 'default',
  enabled = true,
  fallbacks = [],
  prompt = '',
} = {}) {
  return {
    enabled,
    model,
    effort,
    fallbacks,
    externalTools: 'all',
    ...(prompt === '' ? {} : { prompt }),
  }
}

function makeConfig(specialists = {}, enabled = true) {
  return normalizeConfig({
    enabled,
    specialistsFirst: true,
    delegationStrategy: 'balanced',
    activeScheme: 'default',
    schemes: [{ id: 'default', name: 'Default', specialists }],
    externalToolPolicies: {},
  })
}

function createParent({
  id = 'parent-1',
  cwd = CWD,
  route = { provider: 'p', model: 'parent-model', reasoningEffort: 'high' },
} = {}) {
  return {
    session: {
      id,
      header: { cwd },
    },
    model: { current: () => route },
  }
}

function createLlm({ catalog, resolve } = {}) {
  const catalogCalls = []
  const configCalls = []
  return {
    catalogCalls,
    configCalls,
    async isModelInCatalog(provider, model) {
      catalogCalls.push({ provider, model })
      return typeof catalog === 'function' ? await catalog(provider, model) : true
    },
    async resolveCallConfig(config, signal) {
      configCalls.push({ ...config })
      return typeof resolve === 'function' ? await resolve(config, signal) : { ...config }
    },
  }
}

/** Record calls around the real task registry so tests assert its real behavior. */
function createRegistrySpy({ onClaim, onResume } = {}) {
  const inner = createTaskRegistry()
  const calls = { reserve: [], finish: [], lookup: [], claim: [], forget: [], resume: [], rollback: [] }
  return {
    inner,
    calls,
    reserve(input) {
      calls.reserve.push(input)
      const handle = inner.reserve(input)
      return {
        id: handle.id,
        finish(status) {
          calls.finish.push({ id: handle.id, status })
          return handle.finish(status)
        },
      }
    },
    lookup(childId) {
      calls.lookup.push(childId)
      return inner.lookup(childId)
    },
    claim(childId, input) {
      calls.claim.push({ childId, ...input })
      if (typeof onClaim === 'function') onClaim(childId, input)
      return inner.claim(childId, input)
    },
    resume(childId, input) {
      calls.resume.push({ childId, ...input })
      const handle = inner.resume(childId, input)
      if (typeof onResume === 'function') onResume(childId, input, handle)
      return {
        id: handle.id,
        finish(status) {
          calls.finish.push({ id: handle.id, status })
          return handle.finish(status)
        },
        rollback() {
          calls.rollback.push({ id: handle.id })
          return handle.rollback()
        },
      }
    },
    forget(childId) {
      calls.forget.push(childId)
      return inner.forget(childId)
    },
  }
}

function seedEndedChild(registry, {
  childId,
  parentId = 'parent-1',
  role = 'explorer',
  selection,
  prompt = `seed task ${childId}`,
  scope = [],
} = {}) {
  const task = registry.inner.reserve({ parentId, role, prompt, scope, cwd: CWD })
  registry.inner.claim(childId, { parentId, role, selection, taskId: task.id })
  task.finish('completed')
}

function createEventBus() {
  const listeners = new Map()
  return {
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
    total() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
}

function createSubagents(events, parentId, {
  start,
  send,
  selectModel,
  emitStart = true,
  emitEnd = true,
  lateEnd = false,
} = {}) {
  const starts = []
  const sends = []
  const selects = []
  let runSequence = 0
  let callSequence = 0
  return {
    starts,
    sends,
    selects,
    api: {
      async startActivation(spec) {
        starts.push(spec)
        const runId = `run-${++runSequence}`
        const childId = spec.childId
        let manualEvents = false
        const tools = {
          runId,
          startEvent(overrides = {}) {
            events.emit('subagent/start', {
              runId,
              provider: 'spawn',
              parentSessionId: parentId,
              id: childId,
              local: true,
              ...overrides,
            })
          },
          endEvent(stopReason, overrides = {}) {
            events.emit('subagent/end', {
              runId,
              provider: 'spawn',
              parentSessionId: parentId,
              id: childId,
              local: true,
              stopReason,
              ...overrides,
            })
          },
          toolCall(name, callId = `call-${++callSequence}`) {
            events.emit('session/event', { id: childId }, {
              type: 'tool/call',
              seq: callSequence,
              time: callSequence,
              data: { turn: 1, step: 1, callId, name, arguments: '{}' },
            })
          },
          manual() {
            manualEvents = true
          },
        }
        let activation = typeof start === 'function'
          ? await start(spec, tools)
          : settledActivation(spec.childId, 'ok')
        if (manualEvents) return activation
        if (emitStart) tools.startEvent()
        if (emitEnd) {
          activation = {
            ...activation,
            result: activation.result.then(result => {
              if (lateEnd) {
                setTimeout(() => tools.endEvent(result?.stopReason ?? 'missing'), 0)
              } else {
                tools.endEvent(result?.stopReason ?? 'missing')
              }
              return result
            }),
          }
        }
        return activation
      },
      async sendMessage(parent, childId, content, options) {
        sends.push({ parent, childId, content, options })
        return typeof send === 'function' ? await send(parent, childId, content, options) : 'message-1'
      },
      async selectModel(childId, selection, authority, signal) {
        selects.push({ childId, selection, authority, signal })
        return typeof selectModel === 'function'
          ? await selectModel(childId, selection, authority, signal)
          : selection
      },
    },
  }
}

function settledActivation(childId, text, stopReason = 'completed') {
  return {
    childId,
    name: childId,
    result: Promise.resolve({ output: [{ type: 'text', text }], stopReason }),
    async dispose() {},
  }
}

function environment({
  config,
  configs,
  parent,
  llm = {},
  host = {},
  registry: registryOptions,
  onJudge,
  store: providedStore,
} = {}) {
  const parentAgent = parent ?? createParent()
  const sequence = configs ?? [config ?? makeConfig({ explorer: assignment() })]
  let reads = 0
  const store = providedStore ?? {
    current() {
      const index = Math.min(reads, sequence.length - 1)
      reads += 1
      return sequence[index]
    },
    get reads() {
      return reads
    },
  }
  const registry = createRegistrySpy(registryOptions)
  const llmService = createLlm(llm)
  const events = createEventBus()
  const subagents = createSubagents(events, parentAgent.session.id, host)
  const ctx = {
    on: (name, listener) => events.on(name, listener),
    subagents: subagents.api,
    llm: llmService,
  }
  const dispatcher = createDispatcher(ctx, store, registry, { onJudge })
  return {
    parent: parentAgent,
    store,
    registry,
    llm: llmService,
    host: subagents,
    events,
    ctx,
    dispatcher,
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createSessionStore(globalConfig, overrides = new Map()) {
  const calls = []
  return {
    globalConfig,
    overrides,
    calls,
    current() {
      return globalConfig
    },
    effectiveConfig(sessionId) {
      calls.push(sessionId)
      const override = overrides.get(sessionId)
      return override === undefined ? globalConfig : { ...globalConfig, ...override }
    },
  }
}

function withTimeout(promise, label, milliseconds = 1000) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds} ms`)), milliseconds)
    }),
  ]).finally(() => clearTimeout(timer))
}

test('first dispatch pre-claims the generated child, forwards the role prompt, and returns the completed result', async () => {
  const events = []
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    registry: { onClaim: childId => events.push(`claim:${childId}`) },
    host: {
      start(spec) {
        events.push(`start:${spec.childId}`)
        return settledActivation(spec.childId, 'done')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Inspect the parser.',
    description: 'parser recon',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.role, 'explorer')
  assert.equal(result.text, 'done')
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.selection, { provider: 'p', model: 'm1', reasoningEffort: 'low' })
  assert.equal(typeof result.childId, 'string')
  assert.match(result.childId, /^[0-9a-f-]{36}$/)

  assert.deepEqual(env.registry.calls.reserve, [{
    parentId: 'parent-1',
    role: 'explorer',
    prompt: 'Inspect the parser.',
    scope: ['src'],
    cwd: CWD,
  }])
  assert.equal(env.registry.calls.claim.length, 1)
  const claim = env.registry.calls.claim[0]
  assert.equal(claim.childId, result.childId)
  assert.equal(claim.parentId, 'parent-1')
  assert.equal(claim.role, 'explorer')
  assert.deepEqual(claim.selection, result.selection)
  assert.equal(typeof claim.taskId, 'string')
  assert.deepEqual(env.registry.calls.finish, [{ id: claim.taskId, status: 'completed' }])
  assert.deepEqual(events, [`claim:${result.childId}`, `start:${result.childId}`])
  assert.ok(env.registry.inner.lookup(result.childId))

  assert.equal(env.host.starts.length, 1)
  const spec = env.host.starts[0]
  assert.equal(spec.childId, result.childId)
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.parent, env.parent)
  assert.deepEqual(spec.prompt, [{ type: 'text', text: rolePrompt('explorer', 'Inspect the parser.') }])
  assert.equal(spec.prompt[0].text.includes('parser recon'), false)
  assert.equal(spec.label, 'parser recon')
  assert.deepEqual(spec.agentOptions, result.selection)
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.maxDepth, 1)
  assert.ok(spec.signal instanceof AbortSignal)
  assert.equal(env.store.reads, 1)
  assert.equal(env.events.total(), 0)
})

test('a role with model inherit uses the parent current route', async () => {
  const env = environment({
    config: makeConfig({ explorer: assignment({ model: 'inherit', effort: 'low' }) }),
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'completed')
  assert.deepEqual(result.selection, { provider: 'p', model: 'parent-model', reasoningEffort: 'low' })
  assert.deepEqual(env.host.starts[0].agentOptions, result.selection)
})

test('a preflight failure moves to the next configured fallback without starting the failed route', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'bad' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'good', effort: 'high' }],
      }),
    }),
    llm: { catalog: (provider, model) => model !== 'bad' },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'completed')
  assert.deepEqual(result.selection, { provider: 'p', model: 'good', reasoningEffort: 'high' })
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.host.starts[0].agentOptions.model, 'good')
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.forget.length, 0)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
})

test('a runtime error finishes the failed task, reserves a fresh task, and starts the fallback', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    host: {
      start(spec) {
        if (spec.agentOptions.model === 'm1') {
          return {
            childId: spec.childId,
            result: Promise.resolve({ output: [], stopReason: 'error' }),
            async dispose() {},
          }
        }
        return settledActivation(spec.childId, 'fallback ok')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'fallback ok')
  assert.equal(result.selection.model, 'm2')
  assert.equal(env.host.starts.length, 2)
  assert.equal(env.registry.calls.claim.length, 2)
  assert.notEqual(env.registry.calls.claim[0].taskId, env.registry.calls.claim[1].taskId)
  assert.notEqual(env.registry.calls.claim[0].childId, env.registry.calls.claim[1].childId)
  assert.equal(env.registry.calls.forget.length, 0)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'completed'])
  assert.equal(result.childId, env.registry.calls.claim[1].childId)
  assert.ok(env.registry.inner.lookup(env.registry.calls.claim[0].childId))
  assert.ok(env.registry.inner.lookup(result.childId))
})

test('all routes failing preflight returns failed with attempts and finishes the task', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'bad1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'bad2', effort: 'high' }],
      }),
    }),
    llm: { catalog: () => false },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.role, 'explorer')
  assert.equal(result.code, 'UNKNOWN_MODEL')
  assert.equal(result.attempts.length, 2)
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.registry.calls.claim.length, 0)
  assert.equal(env.registry.calls.forget.length, 0)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
})

test('a rejected startActivation releases the claim/task and the fallback claims a fresh task', async () => {
  let failedChildId
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    host: {
      start(spec) {
        if (spec.agentOptions.model === 'm1') {
          failedChildId = spec.childId
          const error = new Error('start failed')
          error.code = 'START_FAILED'
          throw error
        }
        return settledActivation(spec.childId, 'ok')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'ok')
  assert.deepEqual(env.registry.calls.forget, [failedChildId])
  assert.equal(env.registry.inner.lookup(failedChildId), undefined)
  assert.ok(env.registry.inner.lookup(result.childId))
  assert.equal(env.host.starts.length, 2)
  assert.equal(env.registry.calls.claim.length, 2)
  assert.notEqual(env.registry.calls.claim[0].taskId, env.registry.calls.claim[1].taskId)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
})

test('a child id that differs from the reserved id fails and disposes the wrong activation', async () => {
  let disposed = 0
  let actualChildId
  let claimedChildId
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec) {
        claimedChildId = spec.childId
        actualChildId = `${spec.childId}-other`
        return {
          childId: actualChildId,
          result: Promise.resolve({ output: [{ type: 'text', text: 'wrong' }], stopReason: 'completed' }),
          async dispose() {
            disposed += 1
          },
        }
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CHILD_ID_MISMATCH')
  assert.equal(result.childId, actualChildId)
  assert.equal(disposed, 1)
  assert.deepEqual(env.registry.calls.forget, [claimedChildId])
  assert.equal(env.registry.inner.lookup(claimedChildId), undefined)
  assert.equal(env.host.starts.length, 1)
})

test('cancellation disposes the child, waits for its terminal result, and starts no fallback', async () => {
  const started = deferred()
  const terminal = deferred()
  let disposeCalls = 0
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    host: {
      start(spec) {
        started.resolve(spec)
        return {
          childId: spec.childId,
          result: terminal.promise,
          async dispose() {
            disposeCalls += 1
            terminal.resolve({ output: [], stopReason: 'aborted' })
          },
        }
      },
    },
  })
  const controller = new AbortController()
  const execution = env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  }, controller.signal)

  const spec = await withTimeout(started.promise, 'start')
  controller.abort()
  const result = await withTimeout(execution, 'cancelled dispatch')

  assert.equal(result.status, 'aborted')
  assert.equal(result.childId, spec.childId)
  assert.equal(disposeCalls, 1)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.ok(env.registry.inner.lookup(spec.childId))
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['aborted'])
  assert.equal(env.events.total(), 0)
})

test('reports CANCEL_CONFIRMATION_FAILED when both disposal and the terminal result fail', async () => {
  const started = deferred()
  const terminal = deferred()
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm2' }, effort: 'low' }),
    }),
    host: {
      start(spec) {
        started.resolve(spec)
        return {
          childId: spec.childId,
          result: terminal.promise,
          async dispose() {
            terminal.reject(new Error('result lost'))
            throw new Error('teardown failed')
          },
        }
      },
    },
  })
  const controller = new AbortController()
  const execution = env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  }, controller.signal)

  await withTimeout(started.promise, 'start')
  controller.abort()
  const result = await withTimeout(execution, 'unconfirmed cancellation')

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CANCEL_CONFIRMATION_FAILED')
  assert.equal(env.host.starts.length, 1)
})

test('pipeline rereads config per stage and passes only the previous stage text', async () => {
  const firstConfig = makeConfig({
    explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
  })
  const secondConfig = makeConfig({
    explorer: assignment({ model: { provider: 'p', model: 'm2' }, effort: 'high' }),
  })
  const env = environment({
    configs: [firstConfig, secondConfig],
    host: {
      start(spec) {
        const text = spec.agentOptions.model === 'm1' ? 'STAGE_ONE_RESULT' : 'FINAL_RESULT'
        return settledActivation(spec.childId, text)
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    pipeline: [
      { role: 'explorer', prompt: 'STAGE_ONE_TASK' },
      { role: 'explorer', prompt: 'STAGE_TWO_TASK' },
    ],
    description: 'pipeline label',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.role, 'explorer')
  assert.equal(result.text, 'FINAL_RESULT')
  assert.equal(result.stages.length, 2)
  assert.deepEqual(result.stages.map(stage => stage.status), ['completed', 'completed'])
  assert.equal(env.store.reads, 2)
  assert.equal(env.host.starts.length, 2)
  assert.deepEqual(env.host.starts.map(spec => spec.agentOptions.model), ['m1', 'm2'])
  assert.deepEqual(env.host.starts.map(spec => spec.agentOptions.reasoningEffort), ['low', 'high'])
  const firstPrompt = env.host.starts[0].prompt[0].text
  const secondPrompt = env.host.starts[1].prompt[0].text
  assert.ok(firstPrompt.includes('STAGE_ONE_TASK'))
  assert.ok(secondPrompt.includes('STAGE_ONE_RESULT'))
  assert.ok(secondPrompt.includes('STAGE_TWO_TASK'))
  assert.equal(secondPrompt.includes('STAGE_ONE_TASK'), false)
  assert.equal(env.registry.calls.reserve.length, 2)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed', 'completed'])
  assert.notEqual(env.registry.calls.claim[0].taskId, env.registry.calls.claim[1].taskId)
  assert.equal(env.host.starts[0].delivery, 'caller')
})

test('session effective config gates first dispatch and continuation by parent.session.id', async () => {
  const globalConfig = makeConfig({
    explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
  })
  const store = createSessionStore(globalConfig)
  const parent = createParent({ id: 'session-A' })
  const env = environment({ store, parent })
  const selection = { provider: 'p', model: 'm1', reasoningEffort: 'low' }

  store.overrides.set('session-A', { enabled: false })
  const denied = await env.dispatcher.execute(env.parent, { role: 'explorer', prompt: 'task' })
  assert.equal(denied.status, 'failed')
  assert.equal(denied.code, 'ROLE_CONFIG_DISABLED')
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.registry.calls.reserve.length, 0)

  // Global default off, but this session is explicitly enabled.
  globalConfig.enabled = false
  store.overrides.set('session-A', { enabled: true })
  const allowed = await env.dispatcher.execute(env.parent, { role: 'explorer', prompt: 'task 2' })
  assert.equal(allowed.status, 'completed')
  assert.equal(allowed.text, 'ok')
  assert.equal(env.host.starts.length, 1)

  seedEndedChild(env.registry, {
    childId: 'child-A',
    parentId: 'session-A',
    role: 'explorer',
    selection,
  })
  globalConfig.enabled = true
  store.overrides.set('session-A', { enabled: false })
  const deniedContinue = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    childId: 'child-A',
    prompt: 'increment',
  })
  assert.equal(deniedContinue.status, 'failed')
  assert.equal(deniedContinue.code, 'ROLE_CONFIG_DISABLED')
  assert.equal(env.host.sends.length, 0)

  globalConfig.enabled = false
  store.overrides.set('session-A', { enabled: true })
  const continued = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    childId: 'child-A',
    prompt: 'increment',
  })
  assert.equal(continued.status, 'accepted')
  assert.equal(continued.childId, 'child-A')
  assert.equal(env.host.sends.length, 1)
  assert.equal(store.calls.length >= 4, true)
  assert.equal(store.calls.every(sessionId => sessionId === 'session-A'), true)
})

test('every pipeline stage reads effective config for parent.session.id', async () => {
  const parent = createParent({ id: 'session-A' })
  const globalConfig = makeConfig({
    explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
  })
  const calls = []
  let reads = 0
  const store = {
    current() {
      return globalConfig
    },
    effectiveConfig(sessionId) {
      calls.push(sessionId)
      reads += 1
      return reads === 1 ? globalConfig : { ...globalConfig, enabled: false }
    },
  }
  const env = environment({
    store,
    parent,
    host: {
      start(spec) {
        return settledActivation(spec.childId, 'STAGE_ONE')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    pipeline: [
      { role: 'explorer', prompt: 'STAGE_ONE_TASK' },
      { role: 'explorer', prompt: 'STAGE_TWO_TASK' },
    ],
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'ROLE_CONFIG_DISABLED')
  assert.deepEqual(calls, ['session-A', 'session-A'])
  assert.equal(env.host.starts.length, 1)
  assert.equal(result.stages.length, 2)
  assert.equal(result.stages[0].status, 'completed')
  assert.equal(result.stages[1].status, 'failed')
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
})

test('a session switch during an in-flight dispatch does not release its task lock', async () => {
  const started = deferred()
  const terminal = deferred()
  const globalConfig = makeConfig({
    explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
  })
  const store = createSessionStore(globalConfig)
  const env = environment({
    store,
    host: {
      start(spec) {
        started.resolve(spec)
        return {
          childId: spec.childId,
          name: spec.childId,
          result: terminal.promise,
          async dispose() {},
        }
      },
    },
  })

  const execution = env.dispatcher.execute(env.parent, { role: 'explorer', prompt: 'long task' })
  const spec = await started.promise
  store.overrides.set('parent-1', { enabled: false })
  assert.ok(env.registry.inner.lookup(spec.childId))
  assert.equal(env.registry.calls.finish.length, 0)

  const blocked = await env.dispatcher.execute(env.parent, { role: 'explorer', prompt: 'new task' })
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.code, 'ROLE_CONFIG_DISABLED')
  assert.equal(env.host.starts.length, 1)

  terminal.resolve({ output: [{ type: 'text', text: 'finished' }], stopReason: 'completed' })
  const result = await execution
  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'finished')
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
  assert.ok(env.registry.inner.lookup(spec.childId))
})

test('pipeline stops at the first failed stage and reports the completed prefix', async () => {
  let startsSoFar = 0
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'default' }),
    }),
    host: {
      start(spec) {
        startsSoFar += 1
        if (startsSoFar === 1) return settledActivation(spec.childId, 'first done')
        return {
          childId: spec.childId,
          result: Promise.resolve({ output: [], stopReason: 'error' }),
          async dispose() {},
        }
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    pipeline: [
      { role: 'explorer', prompt: 'one' },
      { role: 'explorer', prompt: 'two' },
      { role: 'explorer', prompt: 'three' },
    ],
    description: 'pipe',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CHILD_ERROR')
  assert.equal(result.stages.length, 2)
  assert.equal(result.stages[0].status, 'completed')
  assert.equal(result.stages[0].text, 'first done')
  assert.equal(result.stages[1].status, 'failed')
  assert.equal(result.stages[1].stopReason, 'error')
  assert.equal(env.host.starts.length, 2)
  assert.equal(env.store.reads, 2)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed', 'failed'])
})

test('continuation sends only the increment through sendMessage and reports accepted, not completed', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
  })
  const selection = { provider: 'p', model: 'm1', reasoningEffort: 'low' }
  seedEndedChild(env.registry, {
    childId: 'child-existing',
    role: 'explorer',
    selection,
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    childId: 'child-existing',
    prompt: 'Follow-up: only this increment.',
    description: 'inc',
  })

  assert.equal(result.status, 'accepted')
  assert.equal(result.role, 'explorer')
  assert.equal(result.childId, 'child-existing')
  assert.equal(result.messageId, 'message-1')
  assert.deepEqual(result.selection, selection)
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.host.sends.length, 1)
  assert.equal(env.host.sends[0].parent, env.parent)
  assert.equal(env.host.sends[0].childId, 'child-existing')
  assert.deepEqual(env.host.sends[0].content, [{ type: 'text', text: 'Follow-up: only this increment.' }])
  assert.deepEqual(env.registry.calls.lookup, ['child-existing'])
  assert.equal(env.registry.calls.reserve.length, 0)
  assert.equal(env.registry.calls.claim.length, 0)
  assert.equal(env.registry.calls.finish.length, 0)
  assert.ok(env.registry.inner.lookup('child-existing'))
})

test('continuation refuses unknown, cross-parent, and wrong-role children without spawning', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
  })
  const selection = { provider: 'p', model: 'm1', reasoningEffort: 'low' }

  let result = await env.dispatcher.execute(env.parent, {
    role: 'explorer', childId: 'missing', prompt: 'increment',
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CHILD_NOT_FOUND')
  assert.equal(env.registry.calls.reserve.length, 0)
  assert.equal(env.host.starts.length, 0)

  seedEndedChild(env.registry, {
    childId: 'child-other-parent',
    parentId: 'another-parent',
    selection,
  })
  result = await env.dispatcher.execute(env.parent, {
    role: 'explorer', childId: 'child-other-parent', prompt: 'increment',
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CHILD_PARENT_MISMATCH')
  assert.match(result.message, /start a new full task/i)
  assert.equal(env.registry.calls.reserve.length, 0)
  assert.equal(env.host.sends.length, 0)

  seedEndedChild(env.registry, {
    childId: 'child-other-role',
    role: 'fixer',
    selection,
  })
  result = await env.dispatcher.execute(env.parent, {
    role: 'explorer', childId: 'child-other-role', prompt: 'increment',
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CHILD_ROLE_MISMATCH')
  assert.match(result.message, /start a new full task/i)
  assert.equal(env.registry.calls.reserve.length, 0)
  assert.equal(env.host.sends.length, 0)
  assert.equal(env.host.starts.length, 0)
})

test('continuation refuses when the role route or effort no longer matches the child selection', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm2' }, effort: 'high' }),
    }),
  })
  seedEndedChild(env.registry, {
    childId: 'child-old',
    role: 'explorer',
    selection: { provider: 'p', model: 'm1', reasoningEffort: 'low' },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer', childId: 'child-old', prompt: 'increment',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CHILD_ROUTE_CHANGED')
  assert.match(result.message, /start a new full task/i)
  assert.equal(env.host.sends.length, 0)
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.registry.calls.reserve.length, 0)
  assert.equal(env.registry.calls.finish.length, 0)
})

test('continuation reports CHILD_CONTINUATION_UNAVAILABLE when the host refuses and does not respawn', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      send() {
        const error = new Error('child is gone')
        error.code = 'CONTINUATION_UNAVAILABLE'
        throw error
      },
    },
  })
  seedEndedChild(env.registry, {
    childId: 'child-existing',
    role: 'explorer',
    selection: { provider: 'p', model: 'm1', reasoningEffort: 'low' },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer', childId: 'child-existing', prompt: 'increment',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CHILD_CONTINUATION_UNAVAILABLE')
  assert.equal(result.causeCode, 'CONTINUATION_UNAVAILABLE')
  assert.match(result.message, /start a new full task/i)
  assert.equal(env.host.sends.length, 1)
  assert.equal(env.host.starts.length, 0)
})

test('rejects inheritContext, malformed arguments, and pipeline plus childId without touching the registry', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
  })
  const invalid = [
    [{ role: 'explorer', prompt: 'task', inheritContext: true }, 'INHERIT_CONTEXT_UNSUPPORTED'],
    [{ pipeline: [] }, 'INVALID_ARGUMENT'],
    [{ pipeline: [{ role: 'explorer' }] }, 'INVALID_ARGUMENT'],
    [{ role: 'explorer', prompt: 'task', childId: 'c', pipeline: [{ role: 'explorer', prompt: 'p' }] }, 'INVALID_ARGUMENT'],
    [{ role: 'explorer', prompt: 'task', scope: [1] }, 'INVALID_ARGUMENT'],
    [{ role: 'explorer', childId: '', prompt: 'task' }, 'INVALID_ARGUMENT'],
    [{ role: 'explorer', prompt: '   ' }, 'INVALID_ARGUMENT'],
    [{ role: 'unknown-role', prompt: 'task' }, 'UNKNOWN_ROLE'],
  ]
  for (const [args, code] of invalid) {
    const result = await env.dispatcher.execute(env.parent, args)
    assert.equal(result.status, 'failed', JSON.stringify(args))
    assert.equal(result.code, code, JSON.stringify(args))
  }
  assert.equal(env.registry.calls.reserve.length, 0)
  assert.equal(env.registry.calls.claim.length, 0)
  assert.equal(env.host.starts.length, 0)
})

test('an identical call while a task is active does not claim, start, or release the original task', async () => {
  const started = deferred()
  const terminal = deferred()
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec) {
        started.resolve(spec)
        return {
          childId: spec.childId,
          result: terminal.promise,
          async dispose() {
            terminal.resolve({ output: [], stopReason: 'aborted' })
          },
        }
      },
    },
  })
  const args = { role: 'explorer', prompt: 'task', description: 'd' }

  const firstExecution = env.dispatcher.execute(env.parent, args)
  const firstSpec = await withTimeout(started.promise, 'start')
  const duplicate = await withTimeout(env.dispatcher.execute(env.parent, args), 'duplicate')
  assert.equal(duplicate.status, 'accepted')
  assert.equal(duplicate.code, 'TASK_IN_PROGRESS')
  assert.match(duplicate.message, /already active/i)
  assert.equal(duplicate.childId, undefined)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.finish.length, 0)

  terminal.resolve({ output: [{ type: 'text', text: 'original done' }], stopReason: 'completed' })
  const first = await withTimeout(firstExecution, 'original execution')
  assert.equal(first.status, 'completed')
  assert.equal(first.childId, firstSpec.childId)
  assert.equal(first.text, 'original done')
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
  assert.ok(env.registry.inner.lookup(firstSpec.childId))
  assert.equal(env.events.total(), 0)
})

test('dispose aborts active work, waits for it to settle, and rejects later execute calls', async () => {
  const started = deferred()
  const terminal = deferred()
  let disposeCalls = 0
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec) {
        started.resolve(spec)
        return {
          childId: spec.childId,
          result: terminal.promise,
          async dispose() {
            disposeCalls += 1
            terminal.resolve({ output: [], stopReason: 'aborted' })
          },
        }
      },
    },
  })

  const execution = env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })
  await withTimeout(started.promise, 'start')
  const shutdown = env.dispatcher.dispose()
  const result = await withTimeout(execution, 'disposed dispatch')
  await withTimeout(shutdown, 'dispose wait')

  assert.equal(result.status, 'aborted')
  assert.equal(result.code, 'DISPATCHER_DISPOSED')
  assert.equal(disposeCalls, 1)

  const after = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })
  assert.equal(after.status, 'failed')
  assert.equal(after.code, 'DISPATCHER_DISPOSED')
})

test('requires ctx.on and accepts only a function onJudge', () => {
  const env = environment()
  assert.throws(
    () => createDispatcher({ subagents: env.host.api, llm: env.llm }, env.store, env.registry),
    /on\(\)/,
  )
  assert.throws(
    () => createDispatcher(env.ctx, env.store, env.registry, { onJudge: 'not a function' }),
    /onJudge/,
  )
  assert.doesNotThrow(
    () => createDispatcher(env.ctx, env.store, env.registry, { onJudge: () => {} }),
  )
})

test('missing subagent/start prevents a completed result and any retry', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    host: { emitStart: false },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COMPLETION_UNVERIFIED')
  assert.match(result.message, /subagent\/start/)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  assert.equal(env.events.total(), 0)
})

test('missing subagent/end prevents a completed result and any retry', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    host: { emitEnd: false },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COMPLETION_UNVERIFIED')
  assert.match(result.message, /subagent\/end/)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  assert.equal(env.events.total(), 0)
})

test('a late subagent/end does not retroactively verify a completed result', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    host: { lateEnd: true },
  })

  const result = await withTimeout(env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  }), 'late-end dispatch')
  await new Promise(resolve => setTimeout(resolve, 15))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'COMPLETION_UNVERIFIED')
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  assert.equal(env.events.total(), 0)
})

test('mismatched lifecycle evidence is not accepted as completed', async () => {
  const mutations = [
    tools => { tools.startEvent({ parentSessionId: 'other-parent' }); tools.endEvent('completed') },
    tools => { tools.startEvent(); tools.endEvent('completed', { parentSessionId: 'other-parent' }) },
    tools => { tools.startEvent(); tools.endEvent('completed', { runId: 'other-run' }) },
    tools => { tools.startEvent(); tools.endEvent('error') },
    tools => { tools.endEvent('completed'); tools.startEvent() },
    tools => { tools.startEvent(); tools.startEvent(); tools.endEvent('completed') },
    tools => { tools.startEvent(); tools.endEvent('completed'); tools.endEvent('completed') },
  ]
  for (const mutate of mutations) {
    const env = environment({
      config: makeConfig({
        explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
      }),
      host: {
        start(spec, tools) {
          tools.manual()
          mutate(tools)
          return settledActivation(spec.childId, 'ok')
        },
      },
    })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'task',
      description: 'd',
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.code, 'COMPLETION_UNVERIFIED')
    assert.equal(env.host.starts.length, 1)
    assert.equal(env.events.total(), 0)
  }
})

test('refuses to start a child when temporary lifecycle observation cannot be installed', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
  })
  const dispatcher = createDispatcher({
    on() {
      throw new Error('event observation unavailable')
    },
    subagents: env.host.api,
    llm: env.llm,
  }, env.store, env.registry)

  const result = await dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task',
    description: 'd',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'EVENT_OBSERVATION_UNAVAILABLE')
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.forget.length, 1)
  assert.equal(env.registry.calls.finish.length, 0)
})

test('a write-capable role error after a side-effecting tool call refuses automatic fallback', async () => {
  const env = environment({
    config: writeConfig(),
    host: {
      start(spec, tools) {
        if (spec.agentOptions.model === 'm1') {
          tools.manual()
          tools.startEvent()
          tools.toolCall('write', 'call-1')
          tools.endEvent('error')
          return settledActivation(spec.childId, 'failed', 'error')
        }
        return settledActivation(spec.childId, 'should not run')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'edit source',
    description: 'd',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'SIDE_EFFECTS_OBSERVED')
  assert.equal(result.stopReason, 'error')
  assert.match(result.message, /write/)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.equal(env.registry.calls.forget.length, 0)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  assert.ok(env.registry.inner.lookup(env.registry.calls.claim[0].childId))
  assert.equal(env.events.total(), 0)
})

test('a write-capable role error after only read-only tool events may fall back', async () => {
  const env = environment({
    config: writeConfig(),
    host: {
      start(spec, tools) {
        if (spec.agentOptions.model === 'm1') {
          tools.manual()
          tools.startEvent()
          tools.toolCall('read', 'call-1')
          tools.toolCall('glob', 'call-2')
          tools.toolCall('grep', 'call-3')
          tools.endEvent('error')
          return settledActivation(spec.childId, 'failed', 'error')
        }
        return settledActivation(spec.childId, 'fallback ok')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'edit source',
    description: 'd',
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'fallback ok')
  assert.equal(result.selection.model, 'm2')
  assert.equal(env.host.starts.length, 2)
  assert.notEqual(env.registry.calls.claim[0].taskId, env.registry.calls.claim[1].taskId)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'completed'])
  assert.equal(env.events.total(), 0)
})

test('a write-capable role error without verified events refuses automatic fallback', async () => {
  const env = environment({
    config: writeConfig(),
    host: {
      emitEnd: false,
      start(spec) {
        if (spec.agentOptions.model === 'm1') return settledActivation(spec.childId, 'failed', 'error')
        return settledActivation(spec.childId, 'should not run')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'edit source',
    description: 'd',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'SIDE_EFFECTS_UNVERIFIED')
  assert.equal(result.stopReason, 'error')
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  assert.equal(env.events.total(), 0)
})

function writeConfig() {
  return makeConfig({
    fixer: assignment({
      model: { provider: 'p', model: 'm1' },
      effort: 'low',
      fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
    }),
  })
}

test('first dispatch renders only its role custom guidance and records a pre-registered child name', async () => {
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        prompt: 'EXPLORER_CUSTOM_GUIDANCE',
      }),
      fixer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        prompt: 'FIXER_CUSTOM_GUIDANCE',
      }),
    }),
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Inspect the parser.',
    description: 'parser recon',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  const spec = env.host.starts[0]
  assert.deepEqual(spec.prompt, [{
    type: 'text',
    text: rolePrompt('explorer', 'Inspect the parser.', 'EXPLORER_CUSTOM_GUIDANCE'),
  }])
  assert.equal(spec.prompt[0].text.includes('EXPLORER_CUSTOM_GUIDANCE'), true)
  assert.equal(spec.prompt[0].text.includes('FIXER_CUSTOM_GUIDANCE'), false)
  assert.match(spec.prompt[0].text, /Role-specific guidance \(advisory\)/)
  assert.match(spec.prompt[0].text, /cannot override host permissions/i)

  assert.match(spec.name, /^explorer-[0-9a-f]{8}$/)
  assert.equal(env.registry.calls.claim[0].name, spec.name)
  const denial = env.registry.inner.guard({
    name: 'send_message',
    arguments: { agent: spec.name, message: 'bypass by name' },
    agent: { id: 'parent-1', session: { header: { cwd: CWD } } },
  })
  assert.match(denial, /blocked native send_message/i)
})

test('each pipeline stage receives only its own role custom guidance from that stage config', async () => {
  const firstConfig = makeConfig({
    explorer: assignment({
      model: { provider: 'p', model: 'm1' },
      effort: 'low',
      prompt: 'EXPLORER_STAGE_ONE_GUIDE',
    }),
    fixer: assignment({
      model: { provider: 'p', model: 'm2' },
      effort: 'low',
      prompt: 'FIXER_BLEED_FROM_STAGE_ONE',
    }),
  })
  const secondConfig = makeConfig({
    explorer: assignment({
      model: { provider: 'p', model: 'm1' },
      effort: 'low',
      prompt: 'EXPLORER_BLEED_FROM_STAGE_TWO',
    }),
    fixer: assignment({
      model: { provider: 'p', model: 'm2' },
      effort: 'low',
      prompt: 'FIXER_STAGE_TWO_GUIDE',
    }),
  })
  const env = environment({
    configs: [firstConfig, secondConfig],
    host: {
      start(spec) {
        const text = spec.agentOptions.model === 'm1' ? 'STAGE_ONE_RESULT' : 'FINAL_RESULT'
        return settledActivation(spec.childId, text)
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    pipeline: [
      { role: 'explorer', prompt: 'STAGE_ONE_TASK' },
      { role: 'fixer', prompt: 'STAGE_TWO_TASK' },
    ],
    description: 'pipeline label',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(env.store.reads, 2)
  assert.equal(env.host.starts.length, 2)
  const [first, second] = env.host.starts
  assert.match(first.name, /^explorer-[0-9a-f]{8}$/)
  assert.match(second.name, /^fixer-[0-9a-f]{8}$/)
  assert.notEqual(first.name, second.name)
  assert.equal(env.registry.calls.claim[0].name, first.name)
  assert.equal(env.registry.calls.claim[1].name, second.name)

  const firstText = first.prompt[0].text
  const secondText = second.prompt[0].text
  assert.equal(firstText.includes('EXPLORER_STAGE_ONE_GUIDE'), true)
  assert.equal(firstText.includes('STAGE_ONE_TASK'), true)
  assert.equal(firstText.includes('FIXER_BLEED_FROM_STAGE_ONE'), false)
  assert.equal(firstText.includes('FIXER_STAGE_TWO_GUIDE'), false)
  assert.equal(secondText.includes('FIXER_STAGE_TWO_GUIDE'), true)
  assert.equal(secondText.includes('STAGE_ONE_RESULT'), true)
  assert.equal(secondText.includes('STAGE_TWO_TASK'), true)
  assert.equal(secondText.includes('EXPLORER_STAGE_ONE_GUIDE'), false)
  assert.equal(secondText.includes('EXPLORER_BLEED_FROM_STAGE_TWO'), false)
  assert.equal(secondText.includes('STAGE_ONE_TASK'), false)
})

test('continuation passes the current role guidance without resending the original task', async () => {
  const oldConfig = makeConfig({
    explorer: assignment({
      model: { provider: 'p', model: 'm1' },
      effort: 'low',
      prompt: 'OLD_ROLE_GUIDANCE',
    }),
  })
  const newConfig = makeConfig({
    explorer: assignment({
      model: { provider: 'p', model: 'm1' },
      effort: 'low',
      prompt: 'NEW_ROLE_GUIDANCE',
    }),
  })
  const env = environment({ configs: [oldConfig, newConfig] })

  const first = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'ORIGINAL_FULL_TASK',
  })
  assert.equal(first.status, 'completed')
  assert.equal(env.host.starts[0].prompt[0].text.includes('OLD_ROLE_GUIDANCE'), true)
  assert.equal(env.host.starts[0].prompt[0].text.includes('NEW_ROLE_GUIDANCE'), false)

  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    childId: first.childId,
    prompt: 'INCREMENT_ONLY',
  })
  assert.equal(result.status, 'accepted')
  assert.equal(env.host.sends.length, 1)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)

  const sent = env.host.sends[0].content[0].text
  assert.equal(sent.includes('Role-specific guidance (advisory)'), true)
  assert.equal(sent.includes('NEW_ROLE_GUIDANCE'), true)
  assert.equal(sent.includes('INCREMENT_ONLY'), true)
  assert.equal(sent.includes('OLD_ROLE_GUIDANCE'), false)
  assert.equal(sent.includes('ORIGINAL_FULL_TASK'), false)
  assert.match(sent, /cannot override host permissions/i)
})

function guardWrite(registry, agentId, file, header = {}) {
  return registry.inner.guard({
    name: 'write',
    arguments: { file_path: file },
    agent: { id: agentId, session: { header: { cwd: CWD, ...header } } },
  })
}

function emitRun(env, kind, { runId, childId, parentId = 'parent-1', stopReason, ...overrides }) {
  env.events.emit(kind, {
    runId,
    provider: 'spawn',
    parentSessionId: parentId,
    id: childId,
    local: true,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...overrides,
  })
}

test('B01: continuation re-arms the parent and child write-scope guard until the real run ends', async () => {
  const firstStarted = deferred()
  const firstTerminal = deferred()
  let eventBus
  let firstRunId
  let continuationRuns = 0
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec, tools) {
        tools.manual()
        firstRunId = tools.runId
        firstStarted.resolve({ spec, tools })
        return {
          childId: spec.childId,
          name: spec.childId,
          result: firstTerminal.promise,
          async dispose() {},
        }
      },
      send(parent, childId) {
        continuationRuns += 1
        eventBus.emit('subagent/start', {
          runId: `continuation-run-${continuationRuns}`,
          provider: 'spawn',
          parentSessionId: parent.session.id,
          id: childId,
          local: true,
        })
        return `message-${continuationRuns}`
      },
    },
  })
  eventBus = env.events

  const execution = env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first full task',
    scope: ['src'],
  })
  const { spec, tools } = await withTimeout(firstStarted.promise, 'first start')
  const childId = spec.childId
  const child = { parentSession: 'parent-1' }

  tools.startEvent()
  // First delegated round: the child may write inside its scope; the parent may not.
  assert.equal(guardWrite(env.registry, childId, 'src/file.js', child), undefined)
  assert.match(guardWrite(env.registry, childId, 'other/file.js', child), /outside the write scope/i)
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)

  tools.endEvent('completed')
  firstTerminal.resolve({ output: [{ type: 'text', text: 'first done' }], stopReason: 'completed' })
  const first = await withTimeout(execution, 'first dispatch')
  assert.equal(first.status, 'completed')

  // After the terminal event the execution locks are gone, but the child identity stays.
  assert.equal(env.events.total(), 0)
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardWrite(env.registry, childId, 'other/file.js', child), undefined)

  const second = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'increment one',
  })
  assert.equal(second.status, 'accepted')
  assert.equal(second.childId, childId)
  assert.equal(second.messageId, 'message-1')
  assert.equal(env.host.sends.length, 1)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.resume.length, 1)
  const resumed = env.registry.calls.resume[0]
  assert.equal(resumed.childId, childId)
  assert.equal(resumed.parentId, 'parent-1')
  assert.equal(resumed.role, 'fixer')
  assert.equal(resumed.prompt, 'increment one')
  assert.deepEqual(resumed.scope, [])
  assert.deepEqual(resumed.selection, { provider: 'p', model: 'm1', reasoningEffort: 'low' })
  const resumedTaskId = env.registry.inner.lookup(childId).taskId
  assert.equal(env.events.total(), 2)

  // `accepted` only queued the increment: both guards stay armed while the run is live.
  assert.equal(guardWrite(env.registry, childId, 'src/file.js', child), undefined)
  assert.match(guardWrite(env.registry, childId, 'other/file.js', child), /outside the write scope/i)
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)

  const duplicate = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'increment two',
  })
  assert.equal(duplicate.status, 'failed')
  assert.equal(duplicate.code, 'CHILD_TASK_ACTIVE')
  assert.equal(env.host.sends.length, 1)
  assert.equal(env.registry.inner.lookup(childId).taskId, resumedTaskId)

  // Late or mismatched lifecycle events must not release the continuation lock.
  emitRun(env, 'subagent/end', { runId: firstRunId, childId, stopReason: 'completed' })
  emitRun(env, 'subagent/end', { runId: 'continuation-run-1', childId, parentId: 'other-parent', stopReason: 'completed' })
  emitRun(env, 'subagent/end', { runId: 'unknown-run', childId, stopReason: 'completed' })
  emitRun(env, 'subagent/end', { runId: 'continuation-run-1', childId: 'other-child', stopReason: 'completed' })
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)
  assert.equal(env.registry.calls.finish.some(entry => entry.id === resumedTaskId), false)

  emitRun(env, 'subagent/end', { runId: 'continuation-run-1', childId, stopReason: 'completed' })
  assert.equal(env.events.total(), 0)
  assert.deepEqual(
    env.registry.calls.finish.find(entry => entry.id === resumedTaskId),
    { id: resumedTaskId, status: 'completed' },
  )
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardWrite(env.registry, childId, 'other/file.js', child), undefined)

  // The ended child remains continuable and the next round receives its own lock.
  const third = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'increment three',
  })
  assert.equal(third.status, 'accepted')
  assert.equal(third.messageId, 'message-2')
  const thirdTaskId = env.registry.inner.lookup(childId).taskId
  assert.notEqual(thirdTaskId, resumedTaskId)
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)
  emitRun(env, 'subagent/end', { runId: 'continuation-run-2', childId, stopReason: 'completed' })
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(env.events.total(), 0)
})

test('B01: continuation scope may only narrow the original authorization and inherits when omitted', async () => {
  let continuationRuns = 0
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      send(parent, childId) {
        continuationRuns += 1
        emitRun(env, 'subagent/start', {
          runId: `scope-run-${continuationRuns}`,
          childId,
          parentId: parent.session.id,
        })
        return `message-${continuationRuns}`
      },
    },
  })
  const child = { parentSession: 'parent-1' }
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'scoped task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const narrowed = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'narrow increment',
    scope: ['src/deep'],
  })
  assert.equal(narrowed.status, 'accepted')
  assert.match(guardWrite(env.registry, 'parent-1', 'src/deep/file.js'), /delegated/i)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardWrite(env.registry, childId, 'src/deep/file.js', child), undefined)
  assert.match(guardWrite(env.registry, childId, 'src/file.js', child), /outside the write scope/i)
  emitRun(env, 'subagent/end', { runId: 'scope-run-1', childId, stopReason: 'completed' })
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/deep/file.js'), undefined)

  const before = env.registry.inner.lookup(childId)
  const escalation = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'widen the scope',
    scope: ['docs'],
  })
  assert.equal(escalation.status, 'failed')
  assert.equal(escalation.code, 'SCOPE_ESCALATION')
  assert.equal(env.host.sends.length, 1)
  assert.deepEqual(env.registry.inner.lookup(childId), before)
  assert.equal(env.events.total(), 0)

  // Omitting the scope inherits the original authorization, not the previous narrowing.
  const inherited = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'inherit increment',
  })
  assert.equal(inherited.status, 'accepted')
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)
  assert.match(guardWrite(env.registry, 'parent-1', 'src/deep/file.js'), /delegated/i)
  assert.match(guardWrite(env.registry, childId, 'other/file.js', child), /outside the write scope/i)
  emitRun(env, 'subagent/end', { runId: 'scope-run-2', childId, stopReason: 'aborted' })
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(
    env.registry.calls.finish.filter(entry => entry.status === 'aborted').length,
    1,
  )

  const explicitInherit = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'explicit inherit increment',
    scope: [],
  })
  assert.equal(explicitInherit.status, 'accepted')
  assert.deepEqual(env.registry.calls.resume.at(-1).scope, [])
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)
  emitRun(env, 'subagent/end', { runId: 'scope-run-3', childId, stopReason: 'completed' })
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
})

test('B01: a refused or aborted increment rolls the continuation task back and keeps the child resumable', async () => {
  let sendMode = 'refuse'
  let sends = 0
  let activeController
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    registry: {
      onResume() {
        if (sendMode === 'abort-before-send') activeController.abort(new Error('parent cancelled'))
      },
    },
    host: {
      send() {
        sends += 1
        if (sendMode === 'abort-during-send') {
          activeController.abort(new Error('parent cancelled'))
          throw new Error('cancelled before acceptance')
        }
        if (sendMode === 'refuse') {
          const error = new Error('child is gone')
          error.code = 'CONTINUATION_UNAVAILABLE'
          throw error
        }
        return 'message-ok'
      },
    },
  })
  const child = { parentSession: 'parent-1' }
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId
  const before = env.registry.inner.lookup(childId)

  sendMode = 'refuse'
  const refused = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'refused increment',
  })
  assert.equal(refused.status, 'failed')
  assert.equal(refused.code, 'CHILD_CONTINUATION_UNAVAILABLE')
  assert.equal(sends, 1)
  assert.equal(env.registry.calls.rollback.length, 1)
  assert.deepEqual(env.registry.inner.lookup(childId), before)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardWrite(env.registry, childId, 'other/file.js', child), undefined)
  assert.equal(env.events.total(), 0)

  // Abort after resume but before sending: nothing reaches the host.
  sendMode = 'abort-before-send'
  activeController = new AbortController()
  const abortedBefore = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'cancelled before send',
  }, activeController.signal)
  assert.equal(abortedBefore.status, 'aborted')
  assert.equal(sends, 1)
  assert.equal(env.registry.calls.rollback.length, 2)
  assert.deepEqual(env.registry.inner.lookup(childId), before)
  assert.equal(env.events.total(), 0)

  // Abort while sendMessage is waiting: the continuation task is rolled back.
  sendMode = 'abort-during-send'
  activeController = new AbortController()
  const abortedDuring = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'cancelled during send',
  }, activeController.signal)
  assert.equal(abortedDuring.status, 'aborted')
  assert.equal(sends, 2)
  assert.equal(env.registry.calls.rollback.length, 3)
  assert.deepEqual(env.registry.inner.lookup(childId), before)
  assert.equal(env.events.total(), 0)

  // The same child can still be continued after the rolled-back attempts.
  sendMode = 'ok'
  const continued = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'retry increment',
  })
  assert.equal(continued.status, 'accepted')
  assert.equal(sends, 3)
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)
  emitRun(env, 'subagent/start', { runId: 'retry-run', childId })
  emitRun(env, 'subagent/end', { runId: 'retry-run', childId, stopReason: 'completed' })
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(env.events.total(), 0)
})

test('B01: the continuation lock finishes with the run terminal status and ignores unpaired ends', async () => {
  let continuationRuns = 0
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      send(parent, childId) {
        continuationRuns += 1
        emitRun(env, 'subagent/start', {
          runId: `terminal-run-${continuationRuns}`,
          childId,
          parentId: parent.session.id,
        })
        return `message-${continuationRuns}`
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const running = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'will fail',
  })
  assert.equal(running.status, 'accepted')
  const failedTaskId = env.registry.inner.lookup(childId).taskId
  emitRun(env, 'subagent/end', { runId: 'stale-run', childId, stopReason: 'completed' })
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)
  emitRun(env, 'subagent/end', { runId: 'terminal-run-1', childId, stopReason: 'error' })
  assert.deepEqual(
    env.registry.calls.finish.find(entry => entry.id === failedTaskId),
    { id: failedTaskId, status: 'failed' },
  )
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.ok(env.registry.inner.lookup(childId))

  const second = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'will abort',
  })
  assert.equal(second.status, 'accepted')
  const abortedTaskId = env.registry.inner.lookup(childId).taskId
  emitRun(env, 'subagent/end', { runId: 'terminal-run-2', childId, stopReason: 'aborted' })
  assert.deepEqual(
    env.registry.calls.finish.find(entry => entry.id === abortedTaskId),
    { id: abortedTaskId, status: 'aborted' },
  )
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.events.total(), 0)
})

test('T01: INVALID_ACTIVATION fails without fake completion, scope lock, or continuable child identity', async () => {
  const variants = [
    {
      label: 'null activation',
      build: () => null,
      disposeCalls: 0,
    },
    {
      label: 'activation without result or dispose',
      build: spec => ({ childId: spec.childId }),
      disposeCalls: 0,
    },
    {
      label: 'activation with a non-thenable result',
      build: (spec, onDispose) => ({ childId: spec.childId, result: { then: 1 }, dispose: onDispose }),
      disposeCalls: 1,
    },
    {
      label: 'activation with a non-string child id',
      build: (spec, onDispose) => ({
        childId: 42,
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: onDispose,
      }),
      disposeCalls: 1,
    },
    {
      label: 'invalid activation whose dispose throws',
      build: (spec, onDispose) => ({
        childId: 42,
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose() {
          onDispose()
          throw new Error('teardown failed')
        },
      }),
      disposeCalls: 1,
    },
    {
      label: 'invalid activation after completed-looking events',
      evidence: true,
      build: () => null,
      disposeCalls: 0,
    },
  ]

  for (const variant of variants) {
    let disposeCalls = 0
    const env = environment({
      config: makeConfig({
        explorer: assignment({
          model: { provider: 'p', model: 'm1' },
          effort: 'low',
          fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
        }),
      }),
      host: {
        start(spec, tools) {
          tools.manual()
          if (variant.evidence) {
            tools.startEvent()
            tools.endEvent('completed')
          }
          return variant.build(spec, () => {
            disposeCalls += 1
          })
        },
      },
    })

    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: `task for ${variant.label}`,
      scope: ['src'],
    })
    assert.equal(result.status, 'failed', variant.label)
    assert.equal(result.code, 'INVALID_ACTIVATION', variant.label)
    assert.equal(env.host.starts.length, 1, variant.label)
    assert.equal(disposeCalls, variant.disposeCalls, variant.label)
    assert.equal(env.events.total(), 0, variant.label)

    const claimedId = env.registry.calls.claim[0].childId
    assert.equal(env.registry.inner.lookup(claimedId), undefined, variant.label)
    const continued = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      childId: claimedId,
      prompt: 'continue an invalid child',
    })
    assert.equal(continued.status, 'failed', variant.label)
    assert.equal(continued.code, 'CHILD_NOT_FOUND', variant.label)
    assert.equal(env.host.sends.length, 0, variant.label)

    // No active execution lock survives the invalid handle.
    const probe = env.registry.inner.reserve({
      parentId: 'parent-1',
      role: 'oracle',
      prompt: `probe after ${variant.label}`,
      scope: ['src'],
      cwd: CWD,
    })
    assert.equal(probe.finish('completed'), true, variant.label)
  }
})

test('B05: an effort-only change selects the new strength on the same child before sending', async () => {
  const low = makeConfig({
    fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
  })
  const high = makeConfig({
    fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'high' }),
  })
  const order = []
  const env = environment({
    configs: [low, high],
    host: {
      selectModel(childId, selection) {
        order.push('select')
        return selection
      },
      send() {
        order.push('send')
        return 'message-1'
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId
  assert.equal(env.host.selects.length, 0)
  const before = env.registry.inner.lookup(childId)

  const continued = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'continue at the new effort',
  })
  assert.equal(continued.status, 'accepted')
  assert.equal(continued.childId, childId)
  assert.equal(continued.messageId, 'message-1')
  assert.deepEqual(continued.selection, { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.deepEqual(order, ['select', 'send'])
  assert.equal(env.host.selects.length, 1)
  const selected = env.host.selects[0]
  assert.equal(selected.childId, childId)
  assert.deepEqual(selected.selection, { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.deepEqual(selected.authority, { kind: 'ancestor', agent: env.parent })
  assert.ok(selected.signal instanceof AbortSignal)
  assert.equal(env.registry.calls.resume.length, 1)
  assert.deepEqual(env.registry.calls.resume[0].selection, {
    provider: 'p',
    model: 'm1',
    reasoningEffort: 'high',
  })
  assert.notEqual(env.registry.inner.lookup(childId).taskId, before.taskId)
  assert.equal(env.registry.inner.lookup(childId).selection.reasoningEffort, 'high')
  assert.match(guardWrite(env.registry, 'parent-1', 'src/file.js'), /delegated/i)

  emitRun(env, 'subagent/start', { runId: 'effort-run', childId })
  emitRun(env, 'subagent/end', { runId: 'effort-run', childId, stopReason: 'completed' })
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(env.events.total(), 0)
  assert.deepEqual(env.registry.inner.lookup(childId).selection, {
    provider: 'p',
    model: 'm1',
    reasoningEffort: 'high',
  })

  // A further continuation at the same effort does not re-select.
  const again = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'same effort increment',
  })
  assert.equal(again.status, 'accepted')
  assert.equal(env.host.selects.length, 1)
  assert.equal(env.host.sends.length, 2)
  emitRun(env, 'subagent/start', { runId: 'effort-run-2', childId })
  emitRun(env, 'subagent/end', { runId: 'effort-run-2', childId, stopReason: 'completed' })
  assert.equal(env.events.total(), 0)
})

test('B05: a provider or model change is refused before selecting, registering, or sending', async () => {
  for (const changed of [
    { provider: 'q', model: 'm1' },
    { provider: 'p', model: 'm2' },
  ]) {
    const oldConfig = makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    })
    const newConfig = makeConfig({
      fixer: assignment({ model: changed, effort: 'low' }),
    })
    const env = environment({ configs: [oldConfig, newConfig] })
    const first = await env.dispatcher.execute(env.parent, {
      role: 'fixer',
      prompt: 'first task',
      scope: ['src'],
    })
    assert.equal(first.status, 'completed')
    const childId = first.childId
    const before = env.registry.inner.lookup(childId)

    const refused = await env.dispatcher.execute(env.parent, {
      role: 'fixer',
      childId,
      prompt: 'continue on a different route',
    })
    assert.equal(refused.status, 'failed', JSON.stringify(changed))
    assert.equal(refused.code, 'CHILD_ROUTE_CHANGED', JSON.stringify(changed))
    assert.match(refused.message, /provider|model|permission/i)
    assert.match(refused.message, /start a new full task/i)
    assert.equal(env.host.selects.length, 0)
    assert.equal(env.host.sends.length, 0)
    assert.equal(env.registry.calls.resume.length, 0)
    assert.deepEqual(env.registry.inner.lookup(childId), before)
    assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  }
})

test('B05: a failed effort selection rolls the continuation back to the previous identity and selection', async () => {
  const low = makeConfig({
    fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
  })
  const high = makeConfig({
    fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'high' }),
  })
  let failSelect = true
  const env = environment({
    configs: [low, high],
    host: {
      selectModel() {
        if (failSelect) {
          const error = new Error('effort high is unavailable')
          error.code = 'MODEL_UNAVAILABLE'
          throw error
        }
        return undefined
      },
      send() {
        return 'message-1'
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId
  const before = env.registry.inner.lookup(childId)

  const failed = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'change to high',
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.code, 'CHILD_EFFORT_CHANGE_FAILED')
  assert.equal(failed.causeCode, 'MODEL_UNAVAILABLE')
  assert.match(failed.message, /no increment was sent/i)
  assert.match(failed.message, /start a new full task/i)
  assert.equal(env.host.selects.length, 1)
  assert.equal(env.host.sends.length, 0)
  assert.equal(env.registry.calls.resume.length, 1)
  assert.equal(env.registry.calls.rollback.length, 1)
  assert.deepEqual(env.registry.inner.lookup(childId), before)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(env.events.total(), 0)

  // The same child remains continuable; the retry re-selects and proceeds.
  failSelect = false
  const retried = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'retry the change to high',
  })
  assert.equal(retried.status, 'accepted')
  assert.equal(env.host.selects.length, 2)
  assert.equal(env.registry.calls.rollback.length, 1)
  assert.deepEqual(env.registry.inner.lookup(childId).selection, {
    provider: 'p',
    model: 'm1',
    reasoningEffort: 'high',
  })
  emitRun(env, 'subagent/start', { runId: 'effort-retry-run', childId })
  emitRun(env, 'subagent/end', { runId: 'effort-retry-run', childId, stopReason: 'completed' })
  assert.equal(env.events.total(), 0)
})

test('B05: a send failure after selecting the new effort restores the child selection and registry identity', async () => {
  const low = makeConfig({
    fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
  })
  const high = makeConfig({
    fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'high' }),
  })
  let failSend = true
  const env = environment({
    configs: [low, high],
    host: {
      send() {
        if (failSend) {
          const error = new Error('child is gone')
          error.code = 'CONTINUATION_UNAVAILABLE'
          throw error
        }
        return 'message-1'
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId
  const before = env.registry.inner.lookup(childId)

  const failed = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'change to high then fail to send',
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.code, 'CHILD_CONTINUATION_UNAVAILABLE')
  assert.equal(env.host.sends.length, 1)
  // Selected high first, then restored the previous low selection.
  assert.equal(env.host.selects.length, 2)
  assert.deepEqual(env.host.selects[0].selection, {
    provider: 'p',
    model: 'm1',
    reasoningEffort: 'high',
  })
  assert.deepEqual(env.host.selects[1].selection, {
    provider: 'p',
    model: 'm1',
    reasoningEffort: 'low',
  })
  assert.equal(env.registry.calls.rollback.length, 1)
  assert.deepEqual(env.registry.inner.lookup(childId), before)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(env.events.total(), 0)

  failSend = false
  const retried = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'retry the change to high',
  })
  assert.equal(retried.status, 'accepted')
  assert.equal(env.host.selects.length, 3)
  assert.deepEqual(env.host.selects[2].selection, {
    provider: 'p',
    model: 'm1',
    reasoningEffort: 'high',
  })
  assert.deepEqual(env.registry.inner.lookup(childId).selection, {
    provider: 'p',
    model: 'm1',
    reasoningEffort: 'high',
  })
  emitRun(env, 'subagent/start', { runId: 'effort-restore-run', childId })
  emitRun(env, 'subagent/end', { runId: 'effort-restore-run', childId, stopReason: 'completed' })
  assert.equal(env.events.total(), 0)
})

function effortConfigs() {
  return {
    low: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    high: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'high' }),
    }),
  }
}

test('B05: an unconfirmed host effort change retires the child instead of restoring the old effort', async () => {
  const { low, high } = effortConfigs()
  let failSelect = true
  const env = environment({
    configs: [low, high],
    host: {
      selectModel(childId, selection) {
        if (failSelect) {
          const error = new Error('the host could not confirm the recorded effort')
          error.code = 'PERSISTENCE_UNCONFIRMED'
          throw error
        }
        return selection
      },
      send() {
        return 'message-1'
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const failed = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'change to high without confirmation',
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.code, 'CHILD_EFFORT_CHANGE_FAILED')
  assert.equal(failed.causeCode, 'PERSISTENCE_UNCONFIRMED')
  assert.equal(failed.selectionUnconfirmed, true)
  assert.match(failed.message, /start a new full task/i)
  assert.equal(env.host.selects.length, 1)
  assert.equal(env.host.sends.length, 0)
  assert.equal(env.registry.inner.lookup(childId), undefined)
  assert.equal(env.registry.calls.forget.includes(childId), true)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(env.events.total(), 0)

  // The uncertain child cannot be continued again under its old effort.
  failSelect = false
  const retried = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'try to reuse the uncertain child',
  })
  assert.equal(retried.status, 'failed')
  assert.equal(retried.code, 'CHILD_NOT_FOUND')
  assert.equal(env.host.selects.length, 1)
  assert.equal(env.host.sends.length, 0)

  // A new full task still works and gets a fresh child identity.
  const rebuilt = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'rebuilt task',
    scope: ['src'],
  })
  assert.equal(rebuilt.status, 'completed')
  assert.notEqual(rebuilt.childId, childId)
})

test('B05: a send failure whose host effort restore fails retires the child identity', async () => {
  const { low, high } = effortConfigs()
  const env = environment({
    configs: [low, high],
    host: {
      selectModel(childId, selection) {
        if (selection.reasoningEffort === 'low') {
          const error = new Error('the host could not restore the previous effort')
          error.code = 'PERSISTENCE_UNCONFIRMED'
          throw error
        }
        return selection
      },
      send() {
        const error = new Error('child is gone')
        error.code = 'CONTINUATION_UNAVAILABLE'
        throw error
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const failed = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'change to high then fail to send and restore',
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.code, 'CHILD_CONTINUATION_UNAVAILABLE')
  assert.equal(failed.effortRollbackFailed, true)
  assert.equal(env.host.selects.length, 2)
  assert.deepEqual(env.host.selects[0].selection.reasoningEffort, 'high')
  assert.deepEqual(env.host.selects[1].selection.reasoningEffort, 'low')
  assert.equal(env.host.sends.length, 1)
  assert.equal(env.registry.inner.lookup(childId), undefined)
  assert.equal(env.registry.calls.forget.includes(childId), true)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)

  const retried = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'try to reuse the uncertain child',
  })
  assert.equal(retried.status, 'failed')
  assert.equal(retried.code, 'CHILD_NOT_FOUND')
  assert.equal(env.host.selects.length, 2)
  assert.equal(env.host.sends.length, 1)
})

test('B05: continuation observation failure keeps ordinary rollback but retires unconfirmed host effort', async () => {
  for (const restoreFails of [false, true]) {
    const { low, high } = effortConfigs()
    const label = restoreFails ? 'restore fails' : 'restore succeeds'
    const env = environment({
      configs: [low, high],
      host: {
        selectModel(childId, selection) {
          if (restoreFails && selection.reasoningEffort === 'low') {
            const error = new Error('the host could not restore the previous effort')
            error.code = 'PERSISTENCE_UNCONFIRMED'
            throw error
          }
          return selection
        },
        send() {
          return 'message-1'
        },
      },
    })
    const first = await env.dispatcher.execute(env.parent, {
      role: 'fixer',
      prompt: 'first task',
      scope: ['src'],
    })
    assert.equal(first.status, 'completed', label)
    const childId = first.childId
    const before = env.registry.inner.lookup(childId)
    const dispatcher = createDispatcher({
      on() {
        throw new Error('continuation lifecycle observation unavailable')
      },
      subagents: env.host.api,
      llm: env.llm,
    }, env.store, env.registry)

    const failed = await dispatcher.execute(env.parent, {
      role: 'fixer',
      childId,
      prompt: 'change to high but observation fails',
    })
    assert.equal(failed.status, 'failed', label)
    assert.equal(failed.code, 'EVENT_OBSERVATION_UNAVAILABLE', label)
    assert.equal(env.host.selects.length, 2, label)
    assert.equal(env.host.sends.length, 0, label)
    if (restoreFails) {
      assert.equal(failed.effortRollbackFailed, true, label)
      assert.equal(env.registry.inner.lookup(childId), undefined, label)
      assert.equal(env.registry.calls.forget.includes(childId), true, label)
      assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined, label)
    } else {
      assert.deepEqual(env.registry.inner.lookup(childId), before, label)
      assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined, label)
      assert.equal(env.registry.calls.forget.length, 0, label)
    }
    assert.equal(env.events.total(), 0, label)
  }
})

test('B05: an abort after the host effort change retires the child when restore fails', async () => {
  const { low, high } = effortConfigs()
  const controller = new AbortController()
  const env = environment({
    configs: [low, high],
    host: {
      selectModel(childId, selection) {
        if (selection.reasoningEffort === 'low') {
          const error = new Error('the host could not restore the previous effort')
          error.code = 'PERSISTENCE_UNCONFIRMED'
          throw error
        }
        controller.abort()
        return selection
      },
      send() {
        return 'message-1'
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'first task',
    scope: ['src'],
  })
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const aborted = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'change to high then abort',
  }, controller.signal)
  assert.equal(aborted.status, 'aborted')
  assert.equal(aborted.effortRollbackFailed, true)
  assert.equal(env.host.selects.length, 2)
  assert.deepEqual(env.host.selects[0].selection.reasoningEffort, 'high')
  assert.deepEqual(env.host.selects[1].selection.reasoningEffort, 'low')
  assert.equal(env.host.sends.length, 0)
  assert.equal(env.registry.inner.lookup(childId), undefined)
  assert.equal(env.registry.calls.forget.includes(childId), true)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
})
