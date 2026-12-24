// Unit tests for lib/dispatcher.js.
//
// Evidence boundary: these tests use fake Cordis services (a subagent host
// and an LLM catalog surface) plus the real in-memory task registry
// (lib/task-registry.js) and the real roles/effort modules behind the
// dispatcher. They do not boot a real DSH host or start a real subagent/Session.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDispatcher } from '../lib/dispatcher.js'
import { createTaskLedger, stableTaskId } from '../lib/task-ledger.js'
import { normalizeConfig } from '../lib/normalize-config.js'
import { displayPath, resolvePhysicalPath } from '../lib/path-identity.js'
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
  const wrapHandle = (handle, withRollback) => ({
    id: handle.id,
    finish(status) {
      calls.finish.push({ id: handle.id, status })
      return handle.finish(status)
    },
    ...(withRollback
      ? {
        rollback() {
          calls.rollback.push({ id: handle.id })
          return handle.rollback()
        },
      }
      : {}),
    ...(handle.logicalTaskId === undefined ? {} : { logicalTaskId: handle.logicalTaskId }),
    ...(handle.stage === undefined ? {} : { stage: handle.stage }),
    ...(handle.scopeKeys === undefined ? {} : { scopeKeys: handle.scopeKeys }),
  })
  const reserveWithStatus = (input) => {
    calls.reserve.push(input)
    const result = inner.reserveWithStatus(input)
    return { created: result.created, handle: wrapHandle(result.handle, false) }
  }
  return {
    inner,
    calls,
    reserve(input) {
      return reserveWithStatus(input).handle
    },
    reserveWithStatus(input) {
      return reserveWithStatus(input)
    },
    lookup(childId) {
      calls.lookup.push(childId)
      return inner.lookup(childId)
    },
    identityOf(childId) {
      return inner.identityOf(childId)
    },
    activeTaskIdOf(childId) {
      return inner.activeTaskIdOf(childId)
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
      return wrapHandle(handle, true)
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
  capacity,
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
          toolCall(name, callId = `call-${++callSequence}`, args = '{}') {
            events.emit('session/event', { id: childId }, {
              type: 'tool/call',
              seq: callSequence,
              time: callSequence,
              data: { turn: 1, step: 1, callId, name, arguments: args },
            })
          },
          toolCallEvent(data) {
            callSequence += 1
            events.emit('session/event', { id: childId }, {
              type: 'tool/call',
              seq: callSequence,
              time: callSequence,
              data,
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
      ...(capacity === null
        ? {}
        : {
          capacityOf(agent) {
            return typeof capacity === 'function'
              ? capacity(agent)
              : { running: 0, limit: 4 }
          },
        }),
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
  ledger,
  recordEvent,
  mainTasks,
  onProgress,
  dispatcherOptions,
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
  const dispatcher = createDispatcher(ctx, store, registry, {
    onJudge,
    ...(ledger === undefined ? {} : { ledger }),
    ...(recordEvent === undefined ? {} : { recordEvent }),
    ...(mainTasks === undefined ? {} : { mainTasks }),
    ...(onProgress === undefined ? {} : { onProgress }),
    ...(dispatcherOptions === undefined ? {} : dispatcherOptions),
  })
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

/**
 * Real in-memory task ledger plus a transparent recorder. The ledger itself
 * performs every state decision; tests can inspect the exact durable attempt
 * history and optionally override one method to inject a storage failure.
 */
function createRecordingLedger(t, { recordEvent, beginAttempt, observe } = {}) {
  const events = []
  const real = createTaskLedger({}, {
    recordEvent: event => {
      events.push(event)
      if (typeof recordEvent === 'function') return recordEvent(event)
      return undefined
    },
  })
  t.after(() => real.close())
  const begins = []
  const observes = []
  return {
    real,
    events,
    begins,
    observes,
    get mode() {
      return real.mode
    },
    get degraded() {
      return real.degraded
    },
    beginAttempt(input) {
      begins.push(input)
      return typeof beginAttempt === 'function' ? beginAttempt(input, real) : real.beginAttempt(input)
    },
    observe(input) {
      observes.push(input)
      return typeof observe === 'function' ? observe(input, real) : real.observe(input)
    },
    judgeOnce(input, fn) {
      return real.judgeOnce(input, fn)
    },
    close() {
      return real.close()
    },
  }
}

const EXEC_INFO = Object.freeze({
  spawn: (callId, rootCallId = 'root-call-1') => ({ callId, rootCallId }),
})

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
    logicalTaskId: result.taskId,
    stage: 'spawn',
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
  assert.equal(env.registry.calls.reserve.length, 2)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.forget.length, 0)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'completed'])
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
  assert.equal(env.registry.calls.reserve.length, 2)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'failed'])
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

function guardShell(registry, agentId, name = 'bash', header = {}) {
  return registry.inner.guard({
    name,
    arguments: { command: 'echo ok' },
    agent: { id: agentId, session: { header: { cwd: CWD, ...header } } },
  })
}

let scopeProbeSequence = 0

/** An overlapping active reservation must be rejected by the registry itself. */
function expectScopeConflict(registry, scope, label) {
  scopeProbeSequence += 1
  assert.throws(
    () => registry.inner.reserve({
      parentId: 'parent-1',
      role: 'fixer',
      prompt: `${label} conflict probe ${scopeProbeSequence}`,
      scope,
      cwd: CWD,
    }),
    error => error?.code === 'SCOPE_CONFLICT',
    `${label}: overlapping scope ${JSON.stringify(scope)} must be rejected with SCOPE_CONFLICT`,
  )
}

/** A free scope can be reserved; release the probe task immediately. */
function expectScopeAvailable(registry, scope, label) {
  scopeProbeSequence += 1
  const handle = registry.inner.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: `${label} available probe ${scopeProbeSequence}`,
    scope,
    cwd: CWD,
  })
  assert.equal(handle.finish('completed'), true, `${label}: probe reservation must finish`)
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

test('B01: continuation re-arms the active scope reservation and conflict exclusion until the real run ends', async () => {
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
  // First delegated round: the child task is the active reservation, overlapping
  // write scopes are rejected, and the runtime guard no longer blocks writes or
  // shell tools for either the parent or the scoped child.
  const firstActiveTaskId = env.registry.inner.activeTaskIdOf(childId)
  assert.equal(typeof firstActiveTaskId, 'string')
  assert.equal(env.registry.inner.lookup(childId).taskId, firstActiveTaskId)
  expectScopeConflict(env.registry, ['src'], 'first delegated round')
  assert.equal(guardWrite(env.registry, childId, 'src/file.js', child), undefined)
  assert.equal(guardWrite(env.registry, childId, 'other/file.js', child), undefined)
  assert.equal(guardShell(env.registry, childId, 'bash', child), undefined)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)

  tools.endEvent('completed')
  firstTerminal.resolve({ output: [{ type: 'text', text: 'first done' }], stopReason: 'completed' })
  const first = await withTimeout(execution, 'first dispatch')
  assert.equal(first.status, 'completed')

  // After the terminal event the active reservation is gone, the scope is free
  // again, and the child identity stays for continuation.
  assert.equal(env.events.total(), 0)
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'completed first round')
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

  // `accepted` already holds the continuation reservation while the run is live.
  assert.equal(env.registry.inner.activeTaskIdOf(childId), resumedTaskId)
  expectScopeConflict(env.registry, ['src'], 'live continuation')
  assert.equal(guardWrite(env.registry, childId, 'src/file.js', child), undefined)
  assert.equal(guardWrite(env.registry, childId, 'other/file.js', child), undefined)
  assert.equal(guardShell(env.registry, childId, 'bash', child), undefined)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)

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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), resumedTaskId)
  expectScopeConflict(env.registry, ['src'], 'late continuation end')
  assert.equal(env.registry.calls.finish.some(entry => entry.id === resumedTaskId), false)

  emitRun(env, 'subagent/end', { runId: 'continuation-run-1', childId, stopReason: 'completed' })
  assert.equal(env.events.total(), 0)
  assert.deepEqual(
    env.registry.calls.finish.find(entry => entry.id === resumedTaskId),
    { id: resumedTaskId, status: 'completed' },
  )
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended continuation')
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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), thirdTaskId)
  expectScopeConflict(env.registry, ['src'], 'third continuation')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)
  emitRun(env, 'subagent/end', { runId: 'continuation-run-2', childId, stopReason: 'completed' })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended third continuation')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(env.events.total(), 0)
})

test('B01: continuation scope may only narrow the original authorization and inherits when omitted', async () => {
  let continuationRuns = 0
  const resumedScopeKeys = []
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    registry: {
      onResume(_childId, _input, handle) {
        resumedScopeKeys.push(handle.scopeKeys)
      },
    },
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
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  assert.deepEqual(resumedScopeKeys[0], ['posix:/repo/src/deep'])
  expectScopeConflict(env.registry, ['src/deep/file.js'], 'narrowed increment')
  expectScopeAvailable(env.registry, ['src/file.js'], 'outside narrowed scope')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/deep/file.js'), undefined)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardWrite(env.registry, childId, 'src/deep/file.js', child), undefined)
  assert.equal(guardWrite(env.registry, childId, 'src/file.js', child), undefined)
  assert.equal(guardShell(env.registry, childId, 'bash', child), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)
  emitRun(env, 'subagent/end', { runId: 'scope-run-1', childId, stopReason: 'completed' })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src/deep'], 'ended narrowed increment')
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
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  assert.deepEqual(resumedScopeKeys[1], ['posix:/repo/src'])
  expectScopeConflict(env.registry, ['src/file.js'], 'inherited increment')
  expectScopeConflict(env.registry, ['src/deep/file.js'], 'inherited increment nested')
  expectScopeAvailable(env.registry, ['docs'], 'outside inherited scope')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/deep/file.js'), undefined)
  assert.equal(guardWrite(env.registry, childId, 'other/file.js', child), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)
  emitRun(env, 'subagent/end', { runId: 'scope-run-2', childId, stopReason: 'aborted' })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended aborted increment')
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
  assert.deepEqual(resumedScopeKeys.at(-1), ['posix:/repo/src'])
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  expectScopeConflict(env.registry, ['src/file.js'], 'explicit inheritance')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  emitRun(env, 'subagent/end', { runId: 'scope-run-3', childId, stopReason: 'completed' })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended explicit inheritance')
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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'refused increment rollback')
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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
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
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  expectScopeConflict(env.registry, ['src'], 'retry increment')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)
  emitRun(env, 'subagent/start', { runId: 'retry-run', childId })
  emitRun(env, 'subagent/end', { runId: 'retry-run', childId, stopReason: 'completed' })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended retry increment')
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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), failedTaskId)
  expectScopeConflict(env.registry, ['src'], 'error continuation')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)
  emitRun(env, 'subagent/end', { runId: 'terminal-run-1', childId, stopReason: 'error' })
  assert.deepEqual(
    env.registry.calls.finish.find(entry => entry.id === failedTaskId),
    { id: failedTaskId, status: 'failed' },
  )
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended failed continuation')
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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended aborted continuation')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.events.total(), 0)
})

test('B01: a completed scoped write-capable run reports observed out-of-scope write calls and shell calls as advisory scopeAudit', async () => {
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec, tools) {
        tools.manual()
        tools.startEvent()
        // Real tool/call arguments are raw JSON strings. All of these calls are
        // observed while the scoped task is active; none blocks the task.
        tools.toolCall('write', 'call-inside', JSON.stringify({ file_path: 'src/inside.js' }))
        tools.toolCall('write', 'call-outside', JSON.stringify({ file_path: 'other/outside.js' }))
        tools.toolCall('bash', 'call-shell', JSON.stringify({ command: 'npm test' }))
        tools.toolCall('write', 'call-broken', '{not json')
        tools.endEvent('completed')
        return settledActivation(spec.childId, 'done')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Edit src only and run the checks.',
    description: 'scope audit',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'done')
  assert.deepEqual(result.scopeAudit, {
    outOfScopePaths: ['/repo/other/outside.js'],
    ambiguousWriteTools: ['write'],
    shellTools: ['bash'],
  })
})

test('B01: in-scope observed write calls do not produce a scopeAudit notice', async () => {
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec, tools) {
        tools.manual()
        tools.startEvent()
        tools.toolCall('write', 'call-inside', JSON.stringify({ file_path: 'src/inside.js' }))
        tools.toolCall('read', 'call-read', JSON.stringify({ file_path: 'docs/readme.md' }))
        tools.endEvent('completed')
        return settledActivation(spec.childId, 'done')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Edit src only.',
    description: 'clean scope',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(Object.hasOwn(result, 'scopeAudit'), false)
})

test('B01: scopeAudit evaluates each observed tool call immediately and does not retain raw arguments', async () => {
  let argumentReads = 0
  const liveArgs = { file_path: 'src/inside.js' }
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec, tools) {
        tools.manual()
        tools.startEvent()
        tools.toolCallEvent({
          turn: 1,
          step: 1,
          callId: 'call-immediate',
          name: 'write',
          get arguments() {
            argumentReads += 1
            return liveArgs
          },
        })
        assert.equal(argumentReads, 1)
        // A retained argument reference would turn the later audit out of scope.
        liveArgs.file_path = 'other/outside.js'
        tools.endEvent('completed')
        return settledActivation(spec.childId, 'done')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Edit src only.',
    description: 'immediate audit',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(argumentReads, 1)
  assert.equal(Object.hasOwn(result, 'scopeAudit'), false)
})

test('B01: unscoped and read-only delegations skip scopeAudit collection without reading arguments', async () => {
  const config = makeConfig({
    explorer: assignment(),
    fixer: assignment(),
  })
  for (const variant of [
    { label: 'unscoped fixer', role: 'fixer', scope: undefined },
    { label: 'read-only explorer with scope', role: 'explorer', scope: ['src'] },
  ]) {
    let argumentReads = 0
    const env = environment({
      config,
      host: {
        start(spec, tools) {
          tools.manual()
          tools.startEvent()
          tools.toolCallEvent({
            turn: 1,
            step: 1,
            callId: 'call-skip-audit',
            name: 'write',
            get arguments() {
              argumentReads += 1
              return JSON.stringify({ file_path: 'other/outside.js' })
            },
          })
          tools.endEvent('completed')
          return settledActivation(spec.childId, 'done')
        },
      },
    })

    const result = await env.dispatcher.execute(env.parent, {
      role: variant.role,
      prompt: 'Skip audit collection.',
      description: 'skip audit',
      ...(variant.scope === undefined ? {} : { scope: variant.scope }),
    })

    assert.equal(result.status, 'completed', variant.label)
    assert.equal(argumentReads, 0, variant.label)
    assert.equal(Object.hasOwn(result, 'scopeAudit'), false, variant.label)
  }
})

test('B01: audit exceptions are contained, keep valid findings, and do not fail a completed dispatch', async () => {
  const env = environment({
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec, tools) {
        tools.manual()
        tools.startEvent()
        tools.toolCallEvent({
          turn: 1,
          step: 1,
          callId: 'call-broken-getter',
          name: 'write',
          get arguments() {
            throw new Error('audit argument read failed')
          },
        })
        const hostileArgs = {}
        Object.defineProperty(hostileArgs, 'file_path', {
          enumerable: true,
          get() {
            throw new Error('audit path read failed')
          },
        })
        tools.toolCall('edit', 'call-broken-path', hostileArgs)
        tools.toolCall('write', 'call-outside', JSON.stringify({ file_path: 'other/outside.js' }))
        tools.toolCall('bash', 'call-shell', JSON.stringify({ command: 'npm test' }))
        tools.endEvent('completed')
        return settledActivation(spec.childId, 'done')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Edit src only.',
    description: 'audit exceptions',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'done')
  assert.deepEqual(result.scopeAudit, {
    outOfScopePaths: ['/repo/other/outside.js'],
    ambiguousWriteTools: [],
    shellTools: ['bash'],
  })
})

test('B01: audit exceptions do not turn retry-safe observed calls into fallback blockers', async () => {
  const env = environment({
    config: writeConfig(),
    host: {
      start(spec, tools) {
        if (spec.agentOptions.model === 'm1') {
          tools.manual()
          tools.startEvent()
          tools.toolCallEvent({
            turn: 1,
            step: 1,
            callId: 'call-read-audit-failure',
            name: 'read',
            get arguments() {
              throw new Error('audit argument read failed')
            },
          })
          tools.endEvent('error')
          return settledActivation(spec.childId, 'failed', 'error')
        }
        return settledActivation(spec.childId, 'fallback ok')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Edit source.',
    description: 'safe fallback',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'fallback ok')
  assert.equal(result.selection.model, 'm2')
  assert.equal(env.host.starts.length, 2)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'completed'])
})

test('B01: audit exceptions do not hide unsafe observed calls from retry safety', async () => {
  const env = environment({
    config: writeConfig(),
    host: {
      start(spec, tools) {
        if (spec.agentOptions.model === 'm1') {
          tools.manual()
          tools.startEvent()
          tools.toolCallEvent({
            turn: 1,
            step: 1,
            callId: 'call-write-audit-failure',
            name: 'write',
            get arguments() {
              throw new Error('audit argument read failed')
            },
          })
          tools.endEvent('error')
          return settledActivation(spec.childId, 'failed', 'error')
        }
        return settledActivation(spec.childId, 'should not run')
      },
    },
  })

  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Edit source.',
    description: 'unsafe fallback',
    scope: ['src'],
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'SIDE_EFFECTS_OBSERVED')
  assert.match(result.message, /write/)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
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
      unconfirmedDispose: true,
    },
    {
      label: 'invalid activation after completed-looking events',
      evidence: true,
      build: () => null,
      disposeCalls: 0,
      retainsChild: true,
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
    assert.equal(env.host.starts.length, 1, variant.label)
    assert.equal(disposeCalls, variant.disposeCalls, variant.label)
    const claimedId = env.registry.calls.claim[0].childId
    if (variant.unconfirmedDispose === true) {
      // A throwing disposal is not a confirmed stop. Even without a start
      // event the invalid handle's claim and task/scope lock are retained so
      // a late child cannot race an ordinary release or fallback.
      assert.equal(result.code, 'TASK_UNRECONCILED', variant.label)
      assert.equal(result.reason, 'stop-unconfirmed', variant.label)
      assert.equal(result.childId, claimedId, variant.label)
      assert.ok(env.events.total() > 0, variant.label)
      assert.ok(env.registry.inner.lookup(claimedId), variant.label)
      assert.equal(typeof env.registry.inner.activeTaskIdOf(claimedId), 'string', variant.label)
      assert.equal(env.host.sends.length, 0, variant.label)
      const blocked = await env.dispatcher.execute(env.parent, {
        role: 'explorer',
        childId: claimedId,
        prompt: 'continue while invalid activation disposal is unconfirmed',
      })
      assert.equal(blocked.code, 'CHILD_TASK_ACTIVE', variant.label)
      assert.throws(
        () => env.registry.inner.reserve({
          parentId: 'parent-1',
          role: 'oracle',
          prompt: `held probe after ${variant.label}`,
          scope: ['src'],
          cwd: CWD,
        }),
        error => error.code === 'SCOPE_CONFLICT',
        variant.label,
      )
      await env.dispatcher.dispose()
      assert.equal(env.events.total(), 0, variant.label)
      assert.equal(env.registry.inner.activeTaskIdOf(claimedId), undefined, variant.label)
      assert.ok(env.registry.inner.lookup(claimedId), variant.label)
      assert.ok(env.registry.calls.finish.some(entry => entry.status === 'aborted'), variant.label)
      continue
    }
    assert.equal(result.code, 'INVALID_ACTIVATION', variant.label)
    assert.equal(env.events.total(), 0, variant.label)

    if (variant.retainsChild === true) {
      // A real start followed by a matching real end leaves a verifiable
      // child identity, while its execution lock is released once the end is
      // observed. The invalid handle itself still reports INVALID_ACTIVATION.
      assert.equal(result.childId, claimedId, variant.label)
      assert.ok(env.registry.inner.lookup(claimedId), variant.label)
      assert.equal(env.registry.inner.activeTaskIdOf(claimedId), undefined, variant.label)
      assert.equal(env.host.sends.length, 0, variant.label)
    } else {
      assert.equal(env.registry.inner.lookup(claimedId), undefined, variant.label)
      const continued = await env.dispatcher.execute(env.parent, {
        role: 'explorer',
        childId: claimedId,
        prompt: 'continue an invalid child',
      })
      assert.equal(continued.status, 'failed', variant.label)
      assert.equal(continued.code, 'CHILD_NOT_FOUND', variant.label)
      assert.equal(env.host.sends.length, 0, variant.label)
    }

    // No active execution lock survives the invalid handle once no real
    // start remains open (or its matching end was already observed).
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
  assert.equal(env.registry.inner.activeTaskIdOf(childId), env.registry.inner.lookup(childId).taskId)
  expectScopeConflict(env.registry, ['src'], 'B05 continuation')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)

  emitRun(env, 'subagent/start', { runId: 'effort-run', childId })
  emitRun(env, 'subagent/end', { runId: 'effort-run', childId, stopReason: 'completed' })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended B05 continuation')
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

async function settle(milliseconds = 10) {
  await new Promise(resolve => setTimeout(resolve, milliseconds))
}

function ledgerConfig({ fallback = false } = {}) {
  return makeConfig({
    explorer: assignment({
      model: { provider: 'p', model: fallback ? 'bad' : 'm1' },
      effort: 'low',
      fallbacks: fallback ? [{ provider: 'p', model: 'good', effort: 'high' }] : [],
    }),
  })
}

test('ledger: first dispatch records one logical task, the real child lifecycle, and gates replays of the same call', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: ledgerConfig(),
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const args = { role: 'explorer', prompt: 'Inspect the parser.', description: 'd', scope: ['src'] }
  const info = EXEC_INFO.spawn('call-first')
  const first = await env.dispatcher.execute(env.parent, args, undefined, info)

  assert.equal(first.status, 'completed')
  assert.match(first.taskId, /^[0-9a-f]{64}$/)
  assert.equal(first.attemptId, 'a1')
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(ledger.begins.length, 1)
  const begin = ledger.begins[0]
  assert.equal(begin.taskId, first.taskId)
  assert.equal(begin.parentId, 'parent-1')
  assert.equal(begin.role, 'explorer')
  assert.equal(begin.stage, 'spawn')
  assert.equal(begin.revision, 0)
  assert.equal(typeof begin.requestId, 'string')
  assert.equal(begin.retry, undefined)
  assert.equal(begin.continuation, undefined)
  assert.deepEqual(begin.scopeKeys, ['posix:/repo/src'])

  assert.deepEqual(
    ledger.observes.map(entry => entry.state),
    ['admitted', 'dispatched', 'running', 'succeeded'],
  )
  assert.equal(ledger.observes[0].childId, undefined)
  assert.equal(ledger.observes[1].childId, first.childId)
  assert.equal(ledger.observes[2].childId, first.childId)
  assert.equal(ledger.observes[3].childId, first.childId)
  assert.ok(ledger.events.some(event => event.type === 'task.recorded'
    && event.taskId === first.taskId && event.attemptId === 'a1' && event.state === 'planned'))
  assert.ok(ledger.events.some(event => event.type === 'child.started'
    && event.taskId === first.taskId && event.attemptId === 'a1' && event.childId === first.childId))
  assert.ok(ledger.events.some(event => event.type === 'attempt.terminal'
    && event.taskId === first.taskId && event.attemptId === 'a1'
    && event.state === 'succeeded' && event.childId === first.childId))

  // Replaying the same host call id after completion cannot start another child.
  const gatesBefore = recorded.filter(event => event.type === 'dispatch.gated').length
  const replay = await env.dispatcher.execute(env.parent, args, undefined, info)
  assert.equal(replay.status, 'failed')
  assert.equal(replay.code, 'TASK_DUPLICATE')
  assert.equal(replay.reason, 'duplicate')
  assert.equal(replay.taskId, first.taskId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(ledger.begins.length, 2)
  assert.equal(ledger.begins[1].taskId, first.taskId)
  assert.equal(ledger.begins[1].retry, undefined)
  const gatesAfter = recorded.filter(event => event.type === 'dispatch.gated')
  assert.equal(gatesAfter.length, gatesBefore + 1)
  assert.equal(gatesAfter.at(-1).reason, 'duplicate')
  assert.equal(gatesAfter.at(-1).taskId, first.taskId)

  // A different host call is a different logical task and may run normally.
  const next = await env.dispatcher.execute(env.parent, args, undefined, EXEC_INFO.spawn('call-second'))
  assert.equal(next.status, 'completed')
  assert.notEqual(next.taskId, first.taskId)
  assert.equal(env.host.starts.length, 2)
  assert.equal(next.attemptId, 'a1')
})

test('ledger: direct internal calls without a trusted callId keep independent logical tasks', async (t) => {
  const ledger = createRecordingLedger(t)
  const env = environment({ config: ledgerConfig(), ledger })
  const args = { role: 'explorer', prompt: 'Inspect parser internals.', description: 'd' }
  const first = await env.dispatcher.execute(env.parent, args)
  const second = await env.dispatcher.execute(env.parent, args)
  assert.equal(first.status, 'completed')
  assert.equal(second.status, 'completed')
  assert.match(first.taskId, /^[0-9a-f]{64}$/)
  assert.match(second.taskId, /^[0-9a-f]{64}$/)
  assert.notEqual(first.taskId, second.taskId)
  assert.equal(ledger.begins[0].requestId === ledger.begins[1].requestId, false)
  assert.equal(env.host.starts.length, 2)
})

test('ledger: a preflight failure retries the same logical task with retry only after the failed attempt is recorded', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: ledgerConfig({ fallback: true }),
    ledger,
    recordEvent: event => recorded.push(event),
    llm: { catalog: (provider, model) => model !== 'bad' },
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Inspect with a fallback.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-preflight'))

  assert.equal(result.status, 'completed')
  assert.equal(result.selection.model, 'good')
  assert.equal(result.attemptId, 'a2')
  assert.equal(ledger.begins.length, 2)
  assert.equal(ledger.begins[0].taskId, result.taskId)
  assert.equal(ledger.begins[1].taskId, result.taskId)
  assert.equal(ledger.begins[0].requestId, ledger.begins[1].requestId)
  assert.equal(ledger.begins[0].retry, undefined)
  assert.equal(ledger.begins[1].retry, true)
  assert.equal(ledger.begins[1].continuation, undefined)
  assert.equal(ledger.begins[1].stage, 'spawn')
  assert.deepEqual(
    ledger.observes.map(entry => `${entry.attemptId}:${entry.state}`),
    ['a1:admitted', 'a1:failed', 'a2:admitted', 'a2:dispatched', 'a2:running', 'a2:succeeded'],
  )
  assert.equal(ledger.observes[1].childId, undefined)
  assert.equal(ledger.observes[3].childId, result.childId)
  assert.equal(ledger.observes[5].childId, result.childId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'completed'])
  assert.notEqual(env.registry.calls.finish[0].id, env.registry.calls.finish[1].id)
  const preDispatchGate = ledger.events.find(event => event.type === 'dispatch.gated'
    && event.attemptId === 'a1')
  assert.equal(preDispatchGate.taskId, result.taskId)
  assert.equal(preDispatchGate.reason, 'UNKNOWN_MODEL')
  assert.equal(preDispatchGate.state, 'failed')
  assert.equal(recorded.filter(event => event.type === 'dispatch.gated'
    && event.attemptId === 'a1').length, 1)
})

test('ledger: a runtime failure keeps the logical task and uses a fresh lock and attempt for the fallback child', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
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
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Run with a runtime fallback.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-runtime'))

  assert.equal(result.status, 'completed')
  assert.equal(result.attemptId, 'a2')
  assert.equal(ledger.begins.length, 2)
  assert.equal(ledger.begins[0].taskId, result.taskId)
  assert.equal(ledger.begins[1].taskId, result.taskId)
  assert.equal(ledger.begins[1].requestId, ledger.begins[0].requestId)
  assert.equal(ledger.begins[1].retry, true)
  assert.deepEqual(
    ledger.observes.map(entry => `${entry.attemptId}:${entry.state}`),
    ['a1:admitted', 'a1:dispatched', 'a1:running', 'a1:failed',
      'a2:admitted', 'a2:dispatched', 'a2:running', 'a2:succeeded'],
  )
  assert.equal(ledger.observes[3].childId, env.registry.calls.claim[0].childId)
  assert.equal(ledger.observes[7].childId, result.childId)
  assert.notEqual(env.registry.calls.claim[0].taskId, env.registry.calls.claim[1].taskId)
  assert.notEqual(env.registry.calls.claim[0].childId, env.registry.calls.claim[1].childId)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'completed'])
  const failedTerminal = ledger.events.find(event => event.type === 'attempt.terminal'
    && event.attemptId === 'a1')
  assert.equal(failedTerminal.state, 'failed')
  assert.ok(recorded.some(event => event.type === 'attempt.terminal'
    && event.attemptId === 'a1' && event.childId === env.registry.calls.claim[0].childId))
})

test('ledger: a write-capable failure with observed side effects records failure and never authorizes a retry', async (t) => {
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: writeConfig(),
    host: {
      start(spec, tools) {
        tools.toolCall('write')
        return {
          childId: spec.childId,
          result: Promise.resolve({ output: [], stopReason: 'error' }),
          async dispose() {},
        }
      },
    },
    ledger,
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Write with an unsafe tool.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-unsafe'))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'SIDE_EFFECTS_OBSERVED')
  assert.equal(ledger.begins.length, 1)
  assert.deepEqual(
    ledger.observes.map(entry => entry.state),
    ['admitted', 'dispatched', 'running', 'failed'],
  )
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
})

test('ledger: a startActivation rejection before any start is retried as the same logical task after the failure is recorded', async (t) => {
  const ledger = createRecordingLedger(t)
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
          const error = new Error('start rejected before a child was established')
          error.code = 'START_REJECTED'
          throw error
        }
        return settledActivation(spec.childId, 'fallback ok')
      },
    },
    ledger,
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Start rejection with fallback.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-start-reject'))

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'fallback ok')
  assert.equal(result.attemptId, 'a2')
  assert.equal(ledger.begins.length, 2)
  assert.equal(ledger.begins[0].taskId, result.taskId)
  assert.equal(ledger.begins[1].taskId, result.taskId)
  assert.equal(ledger.begins[1].requestId, ledger.begins[0].requestId)
  assert.equal(ledger.begins[1].retry, true)
  assert.deepEqual(
    ledger.observes.map(entry => `${entry.attemptId}:${entry.state}`),
    ['a1:admitted', 'a1:failed', 'a2:admitted', 'a2:dispatched', 'a2:running', 'a2:succeeded'],
  )
  assert.equal(ledger.observes[1].childId, undefined)
  assert.equal(env.host.starts.length, 2)
  assert.equal(env.registry.calls.claim.length, 2)
  assert.equal(env.registry.calls.forget.length, 1)
  assert.equal(env.registry.calls.forget[0], env.registry.calls.claim[0].childId)
  assert.notEqual(env.registry.calls.claim[0].taskId, env.registry.calls.claim[1].taskId)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
})

test('ledger: capacity is preflighted before an attempt, judge, or child can start', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: ledgerConfig(),
    host: { capacity: () => ({ running: 2, limit: 2 }) },
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'No capacity task.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-capacity'))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'NO_CAPACITY')
  assert.equal(result.reason, 'no-capacity')
  assert.equal(ledger.begins.length, 0)
  assert.equal(ledger.observes.length, 0)
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.llm.catalogCalls.length, 0)
  assert.equal(env.llm.configCalls.length, 0)
  assert.equal(env.registry.calls.claim.length, 0)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  const gate = recorded.find(event => event.type === 'dispatch.gated')
  assert.equal(gate.reason, 'no-capacity')
  assert.equal(gate.taskId, result.taskId)
  assert.equal(gate.revision, 0)
  assert.equal(typeof gate.at, 'number')
  assert.equal(recorded.filter(event => event.type === 'dispatch.gated').length, 1)
})

test('ledger: unverifiable capacity blocks instead of being guessed and emits a gated diagnostic', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: ledgerConfig(),
    host: { capacity: () => ({ running: 'unknown', limit: 2 }) },
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Capacity unknown task.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-capacity-unknown'))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'CAPACITY_UNAVAILABLE')
  assert.equal(result.reason, 'capacity-unavailable')
  assert.equal(ledger.begins.length, 0)
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.registry.calls.claim.length, 0)
  assert.equal(recorded.find(event => event.type === 'dispatch.gated').reason, 'capacity-unavailable')
})

test('ledger: continuation preflights capacity before acquiring or sending to the child', async (t) => {
  let capacity = { running: 0, limit: 2 }
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    host: { capacity: () => capacity },
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'First task.',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-first'))
  assert.equal(first.status, 'completed')
  const childId = first.childId
  capacity = { running: 2, limit: 2 }

  const busy = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Increment while full.',
  }, undefined, EXEC_INFO.spawn('call-c-full'))
  assert.equal(busy.status, 'failed')
  assert.equal(busy.code, 'NO_CAPACITY')
  assert.equal(busy.reason, 'no-capacity')
  assert.equal(env.host.sends.length, 0)
  assert.equal(env.registry.calls.resume.length, 0)
  assert.equal(ledger.begins.length, 1)
  assert.equal(ledger.observes.length, 4)
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  assert.equal(recorded.at(-1).type, 'dispatch.gated')
  assert.equal(recorded.at(-1).reason, 'no-capacity')
  assert.equal(recorded.at(-1).taskId, first.taskId)
})

test('ledger: cancellation after start records a cancelled attempt with the real child and no fallback', async (t) => {
  const started = deferred()
  const terminal = deferred()
  const ledger = createRecordingLedger(t)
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
            terminal.resolve({ output: [], stopReason: 'aborted' })
          },
        }
      },
    },
    ledger,
  })
  const controller = new AbortController()
  const execution = env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Cancel this task.',
    description: 'd',
  }, controller.signal, EXEC_INFO.spawn('call-cancel'))
  const spec = await withTimeout(started.promise, 'start')
  controller.abort(new Error('parent cancelled'))
  const result = await withTimeout(execution, 'cancelled dispatch')

  assert.equal(result.status, 'aborted')
  assert.equal(result.childId, spec.childId)
  assert.equal(result.attemptId, 'a1')
  assert.equal(ledger.begins.length, 1)
  assert.deepEqual(
    ledger.observes.map(entry => entry.state),
    ['admitted', 'dispatched', 'running', 'cancelled'],
  )
  assert.equal(ledger.observes[3].childId, spec.childId)
  const terminalEvent = ledger.events.find(event => event.type === 'attempt.terminal')
  assert.equal(terminalEvent.state, 'cancelled')
  assert.equal(terminalEvent.childId, spec.childId)
  assert.equal(env.host.starts.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['aborted'])
})

test('ledger: cancellation during route resolution records a pre-dispatch cancellation and releases the lock', async (t) => {
  const controller = new AbortController()
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    llm: {
      resolve(config) {
        controller.abort(new Error('cancelled during preflight'))
        return { ...config }
      },
    },
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Cancel during preflight.',
    description: 'd',
  }, controller.signal, EXEC_INFO.spawn('call-cancel-preflight'))

  assert.equal(result.status, 'aborted')
  assert.equal(ledger.begins.length, 1)
  assert.deepEqual(ledger.observes.map(entry => entry.state), ['admitted', 'cancelled'])
  assert.equal(ledger.observes[1].childId, undefined)
  assert.equal(env.host.starts.length, 0)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['aborted'])
  const gate = ledger.events.find(event => event.type === 'dispatch.gated')
  assert.equal(gate.state, 'cancelled')
  assert.equal(recorded.filter(event => event.type === 'dispatch.gated').length, 1)
})

test('ledger: continuation shares the child logical task, increments attempts, and accepted is not completion', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'First full task.',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-first'))
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const second = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Increment one.',
  }, undefined, EXEC_INFO.spawn('call-continue-1'))
  assert.equal(second.status, 'accepted')
  assert.equal(second.childId, childId)
  assert.equal(second.taskId, first.taskId)
  assert.equal(second.attemptId, 'a2')
  assert.equal(ledger.begins.length, 2)
  const continuationBegin = ledger.begins[1]
  assert.equal(continuationBegin.taskId, first.taskId)
  assert.equal(continuationBegin.requestId === ledger.begins[0].requestId, false)
  assert.equal(continuationBegin.stage, 'continue')
  assert.equal(continuationBegin.continuation, true)
  assert.equal(continuationBegin.retry, undefined)
  assert.equal(continuationBegin.revision, 0)
  assert.deepEqual(continuationBegin.scopeKeys, ['posix:/repo/src'])
  assert.deepEqual(
    ledger.observes.filter(entry => entry.attemptId === 'a2').map(entry => entry.state),
    ['admitted'],
  )
  assert.equal(env.host.sends.length, 1)
  assert.equal(env.events.total(), 2)

  // An unpaired or late terminal event for another run does not complete the increment.
  emitRun(env, 'subagent/end', { runId: 'late-run', childId, stopReason: 'completed' })
  await settle()
  assert.deepEqual(
    ledger.observes.filter(entry => entry.attemptId === 'a2').map(entry => entry.state),
    ['admitted'],
  )
  emitRun(env, 'subagent/start', { runId: 'run-2', childId })
  await settle()
  assert.deepEqual(
    ledger.observes.filter(entry => entry.attemptId === 'a2').map(entry => entry.state),
    ['admitted', 'dispatched', 'running'],
  )
  assert.equal(ledger.observes.filter(entry => entry.attemptId === 'a2')[1].childId, childId)
  emitRun(env, 'subagent/end', { runId: 'unpaired-run', childId, stopReason: 'completed' })
  await settle()
  assert.deepEqual(
    ledger.observes.filter(entry => entry.attemptId === 'a2').map(entry => entry.state),
    ['admitted', 'dispatched', 'running'],
  )
  emitRun(env, 'subagent/end', { runId: 'run-2', childId, stopReason: 'completed' })
  await settle()
  assert.deepEqual(
    ledger.observes.filter(entry => entry.attemptId === 'a2').map(entry => entry.state),
    ['admitted', 'dispatched', 'running', 'succeeded'],
  )
  assert.ok(ledger.events.some(event => event.type === 'attempt.terminal'
    && event.attemptId === 'a2' && event.state === 'succeeded' && event.childId === childId))
  assert.ok(env.registry.calls.finish.some(entry => entry.status === 'completed'))
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  assert.ok(env.registry.inner.lookup(childId))

  // A later correction is a new request on the same logical task and attempt sequence.
  const third = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Correction increment.',
  }, undefined, EXEC_INFO.spawn('call-continue-2'))
  assert.equal(third.status, 'accepted')
  assert.equal(third.taskId, first.taskId)
  assert.equal(third.attemptId, 'a3')
  assert.equal(ledger.begins[2].continuation, true)
  assert.equal(ledger.begins[2].taskId, first.taskId)
  emitRun(env, 'subagent/start', { runId: 'run-3', childId })
  emitRun(env, 'subagent/end', { runId: 'run-3', childId, stopReason: 'completed' })
  await settle()
  assert.equal(
    ledger.observes.filter(entry => entry.attemptId === 'a3').at(-1).state,
    'succeeded',
  )

  // Replaying an already-used continuation call id is refused and rolled back.
  const beforeReplay = env.registry.inner.lookup(childId)
  const sendsBefore = env.host.sends.length
  const replay = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Increment one.',
  }, undefined, EXEC_INFO.spawn('call-continue-1'))
  assert.equal(replay.status, 'failed')
  assert.equal(replay.code, 'TASK_DUPLICATE')
  assert.equal(replay.reason, 'duplicate')
  assert.equal(replay.taskId, first.taskId)
  assert.equal(env.host.sends.length, sendsBefore)
  assert.deepEqual(env.registry.inner.lookup(childId), beforeReplay)
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
})

test('ledger: a failed continuation is terminal and a later correction cannot bypass it', async (t) => {
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    ledger,
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'First full task.',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-first'))
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const failed = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Increment that fails.',
  }, undefined, EXEC_INFO.spawn('call-continue-fail'))
  assert.equal(failed.status, 'accepted')
  emitRun(env, 'subagent/start', { runId: 'run-fail', childId })
  emitRun(env, 'subagent/end', { runId: 'run-fail', childId, stopReason: 'error' })
  await settle()
  assert.equal(
    ledger.observes.filter(entry => entry.attemptId === 'a2').at(-1).state,
    'failed',
  )
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  const before = env.registry.inner.lookup(childId)
  const sendsBefore = env.host.sends.length

  const correction = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Try to correct the failed increment.',
  }, undefined, EXEC_INFO.spawn('call-continue-fix'))
  assert.equal(correction.status, 'failed')
  assert.equal(correction.code, 'TASK_CONTINUATION_DENIED')
  assert.equal(correction.reason, 'continuation-denied')
  assert.equal(correction.taskId, first.taskId)
  assert.equal(env.host.sends.length, sendsBefore)
  assert.equal(env.registry.calls.rollback.length, 1)
  assert.deepEqual(env.registry.inner.lookup(childId), before)
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  assert.equal(ledger.begins.at(-1).continuation, true)
  assert.equal(ledger.begins.at(-1).taskId, first.taskId)
  assert.equal(ledger.events.filter(event => event.type === 'attempt.terminal'
    && event.attemptId === 'a3').length, 0)
})

test('ledger: beginAttempt rejections map to explicit failures, release the lock, and never start a fallback', async () => {
  const cases = [
    ['invalid', 'TASK_REQUEST_INVALID'],
    ['attempt-active', 'TASK_IN_PROGRESS'],
    ['unreconciled', 'TASK_UNRECONCILED'],
    ['duplicate', 'TASK_DUPLICATE'],
    ['retry-denied', 'TASK_RETRY_DENIED'],
    ['continuation-denied', 'TASK_CONTINUATION_DENIED'],
    ['closed', 'TASK_LEDGER_CLOSED'],
    ['storage-unavailable', 'TASK_LEDGER_UNAVAILABLE'],
    ['persistence', 'TASK_LEDGER_PERSISTENCE'],
  ]
  for (const [reason, code] of cases) {
    const ledger = {
      begins: 0,
      async beginAttempt() {
        this.begins += 1
        return { ok: false, reason }
      },
      async observe() {
        throw new Error('observe must not be called after a rejected beginAttempt')
      },
      async judgeOnce() {
        throw new Error('judge must not be called after a rejected beginAttempt')
      },
    }
    const env = environment({
      config: ledgerConfig({ fallback: true }),
      ledger,
    })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: `Gate ${reason}.`,
      description: 'd',
    }, undefined, EXEC_INFO.spawn(`call-gate-${reason}`))
    assert.equal(result.status, 'failed', reason)
    assert.equal(result.code, code, reason)
    assert.equal(result.reason, reason, reason)
    assert.match(result.taskId, /^[0-9a-f]{64}$/, reason)
    if (reason === 'unreconciled') {
      assert.doesNotMatch(result.message, /start a new full task/i)
      assert.match(result.message, /verify/i)
    }
    assert.equal(ledger.begins, 1, reason)
    assert.equal(env.host.starts.length, 0, reason)
    assert.equal(env.registry.calls.claim.length, 0, reason)
    assert.equal(env.registry.calls.reserve.length, 1, reason)
    assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'], reason)
  }
})

test('ledger: observe failures stop a dispatch conservatively instead of falling back or reporting completion', async (t) => {
  // admitted failure: no child may start.
  {
    const ledger = createRecordingLedger(t, {
      observe(input, real) {
        if (input.state === 'admitted') return Promise.resolve(false)
        return real.observe(input)
      },
    })
    const env = environment({ config: ledgerConfig({ fallback: true }), ledger })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'Admitted write fails.',
      description: 'd',
    }, undefined, EXEC_INFO.spawn('call-observe-admitted'))
    assert.equal(result.status, 'failed')
    assert.equal(result.code, 'TASK_LEDGER_PERSISTENCE')
    assert.equal(result.reason, 'persistence')
    assert.equal(ledger.begins.length, 1)
    assert.equal(env.host.starts.length, 0)
    assert.equal(env.registry.calls.claim.length, 0)
    assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  }

  // failed-attempt write failure: the failed route may not authorize retry.
  {
    const ledger = createRecordingLedger(t, {
      observe(input, real) {
        if (input.attemptId === 'a1' && input.state === 'failed') return Promise.resolve(false)
        return real.observe(input)
      },
    })
    const env = environment({
      config: ledgerConfig({ fallback: true }),
      llm: { catalog: (provider, model) => model !== 'bad' },
      ledger,
    })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'Failed write blocks retry.',
      description: 'd',
    }, undefined, EXEC_INFO.spawn('call-observe-failed'))
    assert.equal(result.status, 'failed')
    assert.equal(result.code, 'TASK_LEDGER_PERSISTENCE')
    assert.equal(ledger.begins.length, 1)
    assert.equal(env.host.starts.length, 0)
    assert.equal(env.registry.calls.claim.length, 0)
    assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  }

  // succeeded write failure: a completed child is not reported as completed.
  {
    const ledger = createRecordingLedger(t, {
      observe(input, real) {
        if (input.state === 'succeeded') return Promise.resolve(false)
        return real.observe(input)
      },
    })
    const env = environment({
      config: ledgerConfig(),
      ledger,
    })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'Succeeded write fails.',
      description: 'd',
    }, undefined, EXEC_INFO.spawn('call-observe-succeeded'))
    assert.equal(result.status, 'failed')
    assert.equal(result.code, 'TASK_LEDGER_PERSISTENCE')
    assert.equal(result.reason, 'persistence')
    assert.equal(env.host.starts.length, 1)
    assert.equal(env.registry.calls.claim.length, 1)
    assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  }
})

test('ledger: a start rejection after a real subagent/start keeps the scope lock until the matching run ends', async (t) => {
  const ledger = createRecordingLedger(t)
  let startedRunId
  let startedChildId
  const env = environment({
    config: writeConfig(),
    host: {
      start(spec, tools) {
        tools.manual()
        startedRunId = tools.runId
        startedChildId = spec.childId
        tools.startEvent()
        const error = new Error('start rejected after the child started')
        error.code = 'START_REJECTED'
        throw error
      },
    },
    ledger,
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Start rejects after start.',
    description: 'd',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-uncertain-start'))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'TASK_UNRECONCILED')
  assert.doesNotMatch(result.message, /start a new full task/i)
  assert.match(result.message, /verify/i)
  assert.equal(result.attemptId, 'a1')
  assert.equal(env.host.starts.length, 1)
  assert.equal(result.childId, startedChildId)
  assert.equal(ledger.begins.length, 1)
  assert.deepEqual(
    ledger.observes.map(entry => entry.state),
    ['admitted', 'dispatched', 'unreconciled'],
  )
  assert.equal(ledger.observes[1].childId, startedChildId)
  assert.equal(ledger.observes[2].childId, startedChildId)
  const lockId = env.registry.inner.activeTaskIdOf(startedChildId)
  assert.equal(typeof lockId, 'string')
  assert.ok(env.registry.inner.lookup(startedChildId))
  assert.equal(env.registry.calls.finish.length, 0)
  expectScopeConflict(env.registry, ['src'], 'uncertain start lock')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  const childHeader = { parentSession: 'parent-1' }
  assert.equal(guardWrite(env.registry, startedChildId, 'other/file.js', childHeader), undefined)
  assert.equal(guardShell(env.registry, startedChildId, 'bash', childHeader), undefined)

  // The retained execution lock also blocks a continuation from reopening it.
  const blocked = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId: startedChildId,
    prompt: 'Continue after uncertain start.',
  }, undefined, EXEC_INFO.spawn('call-after-uncertain'))
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.code, 'CHILD_TASK_ACTIVE')
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.host.sends.length, 0)
  assert.equal(ledger.begins.length, 1)

  // Late ends for another run or another parent never release the real lock.
  emitRun(env, 'subagent/end', { runId: 'other-run', childId: startedChildId, stopReason: 'completed' })
  emitRun(env, 'subagent/end', {
    runId: startedRunId,
    childId: startedChildId,
    parentId: 'other-parent',
    stopReason: 'completed',
  })
  await settle()
  assert.equal(env.registry.inner.activeTaskIdOf(startedChildId), lockId)
  assert.equal(env.registry.calls.finish.length, 0)
  expectScopeConflict(env.registry, ['src'], 'late end for uncertain start')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.deepEqual(
    ledger.observes.map(entry => entry.state),
    ['admitted', 'dispatched', 'unreconciled'],
  )

  // Only the real end for the observed child/parent/run releases the scope lock.
  emitRun(env, 'subagent/end', {
    runId: startedRunId,
    childId: startedChildId,
    stopReason: 'completed',
  })
  assert.equal(env.registry.inner.activeTaskIdOf(startedChildId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended uncertain start')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.deepEqual(
    env.registry.calls.finish.find(entry => entry.id === lockId),
    { id: lockId, status: 'completed' },
  )
  await settle()
  assert.deepEqual(
    ledger.observes.map(entry => entry.state),
    ['admitted', 'dispatched', 'unreconciled', 'succeeded'],
  )
  assert.ok(ledger.events.some(event => event.type === 'attempt.terminal'
    && event.attemptId === 'a1' && event.state === 'succeeded'
    && event.childId === startedChildId))
  assert.ok(env.registry.inner.lookup(startedChildId))
})

test('ledger: an active input duplicate keeps TASK_IN_PROGRESS, reports the existing logical task, and consumes no attempt', async (t) => {
  const started = deferred()
  const terminal = deferred()
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: ledgerConfig(),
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
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const args = { role: 'explorer', prompt: 'Active duplicate task.', description: 'd' }
  const firstExecution = env.dispatcher.execute(env.parent, args, undefined, EXEC_INFO.spawn('call-active-1'))
  const spec = await withTimeout(started.promise, 'first start')
  const firstTaskId = ledger.begins[0].taskId

  const duplicate = await env.dispatcher.execute(env.parent, args, undefined, EXEC_INFO.spawn('call-active-2'))
  assert.equal(duplicate.status, 'accepted')
  assert.equal(duplicate.code, 'TASK_IN_PROGRESS')
  assert.equal(duplicate.taskId, firstTaskId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.equal(env.registry.calls.finish.length, 0)
  assert.equal(ledger.begins.length, 1)
  assert.equal(recorded.filter(event => event.type === 'dispatch.gated'
    && event.reason === 'attempt-active').length, 1)
  assert.equal(recorded.find(event => event.type === 'dispatch.gated').taskId, firstTaskId)

  terminal.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
  const first = await withTimeout(firstExecution, 'first completion')
  assert.equal(first.status, 'completed')
  assert.equal(first.childId, spec.childId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
})

test('ledger: revisions are passed to beginAttempt and the judge task id is the logical task, not the main task', async (t) => {
  let revision = 3
  const config = makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) })
  const store = {
    current: () => config,
    revision: () => revision,
    effectiveConfig: () => config,
  }
  const mainTasks = new WeakMap()
  const ledger = createRecordingLedger(t)
  const env = environment({
    store,
    ledger,
    mainTasks,
  })
  mainTasks.set(env.parent, 'MAIN-TASK-ID-DO-NOT-REUSE')
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'Revisioned task.',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-revision-1'))
  assert.equal(first.status, 'completed')
  assert.notEqual(first.taskId, 'MAIN-TASK-ID-DO-NOT-REUSE')
  assert.equal(ledger.begins[0].revision, 3)

  revision = 4
  const second = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId: first.childId,
    prompt: 'Revisioned increment.',
  }, undefined, EXEC_INFO.spawn('call-revision-2'))
  assert.equal(second.status, 'accepted')
  assert.equal(second.taskId, first.taskId)
  assert.equal(ledger.begins[1].taskId, first.taskId)
  assert.equal(ledger.begins[1].revision, 4)
  assert.equal(ledger.begins[1].requestId === ledger.begins[0].requestId, false)
})

test('ledger: a rejected continuation send after a real start keeps the scope lock until the matching run ends', async (t) => {
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    ledger,
    host: {
      send(parent, childId) {
        emitRun(env, 'subagent/start', {
          runId: 'started-before-reject',
          childId,
          parentId: parent.session.id,
        })
        const error = new Error('send rejected after the run started')
        error.code = 'CONTINUATION_UNAVAILABLE'
        throw error
      },
    },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'First full task.',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-first'))
  assert.equal(first.status, 'completed')
  const childId = first.childId
  const before = env.registry.inner.lookup(childId)

  const rejected = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Increment whose send rejects after start.',
  }, undefined, EXEC_INFO.spawn('call-send-reject'))
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.code, 'TASK_UNRECONCILED')
  assert.doesNotMatch(rejected.message, /start a new full task/i)
  assert.match(rejected.message, /verify/i)
  assert.equal(rejected.reason, 'started-before-reject')
  assert.equal(rejected.childId, childId)
  assert.equal(rejected.taskId, first.taskId)
  assert.equal(rejected.attemptId, 'a2')
  assert.equal(env.registry.calls.rollback.length, 0)
  assert.equal(env.registry.calls.forget.length, 0)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
  const lockId = env.registry.inner.activeTaskIdOf(childId)
  assert.equal(typeof lockId, 'string')
  expectScopeConflict(env.registry, ['src'], 'rejected send lock')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.equal(guardShell(env.registry, 'parent-1', 'bash'), undefined)
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.registry.inner.lookup(childId).selection.reasoningEffort, before.selection.reasoningEffort)
  await settle()
  assert.deepEqual(
    ledger.observes.filter(entry => entry.attemptId === 'a2').map(entry => entry.state),
    ['admitted', 'dispatched', 'running', 'unreconciled'],
  )
  assert.equal(ledger.observes.filter(entry => entry.attemptId === 'a2')[3].childId, childId)
  assert.equal(ledger.events.filter(event => event.type === 'attempt.terminal'
    && event.attemptId === 'a2').length, 0)

  // The retained lock blocks another continuation while the real run is open.
  const blocked = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Another increment while the rejected send run is open.',
  }, undefined, EXEC_INFO.spawn('call-send-reject-blocked'))
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.code, 'CHILD_TASK_ACTIVE')
  assert.equal(env.host.sends.length, 1)
  assert.equal(ledger.begins.length, 2)

  // Late ends for a wrong run or a wrong parent never release the real lock.
  emitRun(env, 'subagent/end', { runId: 'wrong-run', childId, stopReason: 'completed' })
  emitRun(env, 'subagent/end', {
    runId: 'started-before-reject',
    childId,
    parentId: 'other-parent',
    stopReason: 'completed',
  })
  await settle()
  assert.equal(env.registry.inner.activeTaskIdOf(childId), lockId)
  assert.equal(env.registry.calls.finish.length, 1)
  expectScopeConflict(env.registry, ['src'], 'late end for rejected send')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)

  // Only the matching real end releases the retained scope lock and reconciles.
  emitRun(env, 'subagent/end', {
    runId: 'started-before-reject',
    childId,
    stopReason: 'completed',
  })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'ended rejected send')
  assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed', 'completed'])
  await settle()
  assert.deepEqual(
    ledger.observes.filter(entry => entry.attemptId === 'a2').map(entry => entry.state),
    ['admitted', 'dispatched', 'running', 'unreconciled', 'succeeded'],
  )
  assert.ok(ledger.events.some(event => event.type === 'attempt.terminal'
    && event.attemptId === 'a2' && event.state === 'succeeded' && event.childId === childId))
  assert.ok(env.registry.inner.lookup(childId))
})

test('ledger: pipeline stages own independent logical tasks and a stage fallback keeps its stage and task', async (t) => {
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'bad' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'good', effort: 'high' }],
      }),
      fixer: assignment({ model: { provider: 'p', model: 'm2' }, effort: 'low' }),
    }),
    llm: { catalog: (provider, model) => model !== 'bad' },
    ledger,
  })
  const args = {
    pipeline: [
      { role: 'explorer', prompt: 'First stage.' },
      { role: 'fixer', prompt: 'Second stage.' },
    ],
    description: 'pipe',
  }
  const info = EXEC_INFO.spawn('call-pipeline')
  const result = await env.dispatcher.execute(env.parent, args, undefined, info)

  assert.equal(result.status, 'completed')
  assert.equal(result.stages.length, 2)
  assert.equal(result.stages[0].status, 'completed')
  assert.equal(result.stages[0].attemptId, 'a2')
  assert.equal(result.stages[1].status, 'completed')
  assert.equal(result.stages[1].attemptId, 'a1')
  assert.equal(result.attemptId, 'a1')
  assert.equal(result.taskId, result.stages[1].taskId)
  assert.notEqual(result.stages[0].taskId, result.stages[1].taskId)
  assert.equal(ledger.begins.length, 3)
  assert.equal(ledger.begins[0].stage, '0')
  assert.equal(ledger.begins[1].stage, '0')
  assert.equal(ledger.begins[2].stage, '1')
  assert.equal(ledger.begins[0].taskId, result.stages[0].taskId)
  assert.equal(ledger.begins[1].taskId, result.stages[0].taskId)
  assert.equal(ledger.begins[2].taskId, result.stages[1].taskId)
  assert.equal(ledger.begins[0].requestId, ledger.begins[1].requestId)
  assert.notEqual(ledger.begins[0].requestId, ledger.begins[2].requestId)
  assert.equal(ledger.begins[1].retry, true)
  assert.equal(ledger.begins[2].retry, undefined)
  assert.deepEqual(
    ledger.observes.map(entry => `${entry.attemptId}:${entry.state}`),
    ['a1:admitted', 'a1:failed', 'a2:admitted', 'a2:dispatched', 'a2:running', 'a2:succeeded',
      'a1:admitted', 'a1:dispatched', 'a1:running', 'a1:succeeded'],
  )
  assert.equal(env.host.starts.length, 2)
  assert.equal(env.registry.calls.claim.length, 2)
  assert.notEqual(env.registry.calls.claim[0].taskId, env.registry.calls.claim[1].taskId)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed', 'completed', 'completed'])

  // Replaying the pipeline call is gated at its first stage and never reaches stage two.
  const startsBefore = env.host.starts.length
  const replay = await env.dispatcher.execute(env.parent, args, undefined, info)
  assert.equal(replay.status, 'failed')
  assert.equal(replay.code, 'TASK_DUPLICATE')
  assert.equal(replay.stages.length, 1)
  assert.equal(replay.taskId, result.stages[0].taskId)
  assert.equal(env.host.starts.length, startsBefore)
  assert.equal(ledger.begins.length, 4)
  assert.equal(ledger.begins[3].taskId, result.stages[0].taskId)
  assert.equal(ledger.begins[3].stage, '0')
})

test('ledger: pipeline preflights capacity before its first stage attempt', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: makeConfig({ explorer: assignment({ effort: 'low' }) }),
    host: { capacity: () => ({ running: 4, limit: 4 }) },
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const result = await env.dispatcher.execute(env.parent, {
    pipeline: [{ role: 'explorer', prompt: 'Stage one.' }],
  }, undefined, EXEC_INFO.spawn('call-pipeline-capacity'))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'NO_CAPACITY')
  assert.equal(result.stages.length, 1)
  assert.equal(result.stages[0].code, 'NO_CAPACITY')
  assert.equal(ledger.begins.length, 0)
  assert.equal(env.host.starts.length, 0)
  assert.equal(env.registry.calls.reserve.length, 1)
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'])
  const gate = recorded.find(event => event.type === 'dispatch.gated')
  assert.equal(gate.reason, 'no-capacity')
  assert.equal(gate.taskId, result.stages[0].taskId)
  assert.equal(recorded.filter(event => event.type === 'dispatch.gated').length, 1)
})

test('ledger: dispatch.requested is emitted only immediately before each real startActivation and sendMessage', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  let startsObserved = 0
  let sendsObserved = 0
  const requestedAtStart = []
  const requestedAtSend = []
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'bad' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'good', effort: 'high' }],
      }),
      fixer: assignment({ model: { provider: 'p', model: 'm2' }, effort: 'low' }),
    }),
    llm: { catalog: (provider, model) => model !== 'bad' },
    ledger,
    recordEvent: event => recorded.push(event),
    host: {
      start(spec) {
        startsObserved += 1
        requestedAtStart.push(recorded.filter(event => event.type === 'dispatch.requested').length)
        return settledActivation(spec.childId, `started ${startsObserved}`)
      },
      send(parent, childId) {
        sendsObserved += 1
        requestedAtSend.push(recorded.filter(event => event.type === 'dispatch.requested').length)
        return `message-${sendsObserved}`
      },
    },
  })

  // The first route fails preflight, so only the fallback's real start is requested.
  const first = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Spawn with a preflight fallback.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-requested-spawn'))
  assert.equal(first.status, 'completed')
  let requested = recorded.filter(event => event.type === 'dispatch.requested')
  assert.equal(requested.length, 1)
  assert.deepEqual(requested[0], {
    type: 'dispatch.requested',
    taskId: first.taskId,
    attemptId: 'a2',
    revision: 0,
    stage: 'spawn',
    at: requested[0].at,
  })
  assert.equal(typeof requested[0].at, 'number')
  assert.equal(Object.hasOwn(requested[0], 'childId'), false)

  // Pipeline stages each issue their own real request with their stage index.
  const pipelineArgs = {
    pipeline: [
      { role: 'explorer', prompt: 'First pipeline stage.' },
      { role: 'fixer', prompt: 'Second pipeline stage.' },
    ],
    description: 'pipe',
  }
  const pipeline = await env.dispatcher.execute(env.parent, pipelineArgs, undefined, EXEC_INFO.spawn('call-requested-pipe'))
  assert.equal(pipeline.status, 'completed')
  assert.deepEqual(requestedAtStart, [1, 2, 3])
  requested = recorded.filter(event => event.type === 'dispatch.requested')
  assert.equal(requested.length, 3)
  assert.equal(requested[1].taskId, pipeline.stages[0].taskId)
  assert.equal(requested[1].attemptId, 'a2')
  assert.equal(requested[1].stage, '0')
  assert.equal(requested[2].taskId, pipeline.stages[1].taskId)
  assert.equal(requested[2].attemptId, 'a1')
  assert.equal(requested[2].stage, '1')
  assert.notEqual(requested[1].taskId, requested[2].taskId)
  assert.equal(requested[1].revision, 0)
  assert.equal(requested[2].revision, 0)
  assert.equal(Object.hasOwn(requested[1], 'childId'), false)
  assert.equal(Object.hasOwn(requested[2], 'childId'), false)

  // A continuation is requested only immediately before sendMessage.
  const childId = pipeline.childId
  const continued = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Increment after the pipeline.',
  }, undefined, EXEC_INFO.spawn('call-requested-continue'))
  assert.equal(continued.status, 'accepted')
  assert.deepEqual(requestedAtSend, [4])
  requested = recorded.filter(event => event.type === 'dispatch.requested')
  assert.equal(requested.length, 4)
  assert.deepEqual(requested[3], {
    type: 'dispatch.requested',
    taskId: pipeline.taskId,
    attemptId: 'a2',
    revision: 0,
    stage: 'continue',
    at: requested[3].at,
  })
  assert.equal(Object.hasOwn(requested[3], 'childId'), false)
  emitRun(env, 'subagent/start', { runId: 'requested-run', childId })
  emitRun(env, 'subagent/end', { runId: 'requested-run', childId, stopReason: 'completed' })
  await settle()
})

test('ledger: dispatch.requested is not emitted when capacity or a gate blocks before the host call', async (t) => {
  const recorded = []
  const ledger = createRecordingLedger(t, { recordEvent: event => recorded.push(event) })
  const env = environment({
    config: ledgerConfig(),
    host: { capacity: () => ({ running: 2, limit: 2 }) },
    ledger,
    recordEvent: event => recorded.push(event),
  })
  const blocked = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Blocked before any host request.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-requested-blocked'))
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.code, 'NO_CAPACITY')
  assert.equal(recorded.filter(event => event.type === 'dispatch.requested').length, 0)
  assert.equal(ledger.begins.length, 0)
  assert.equal(env.host.starts.length, 0)

  // A duplicate active input is also gated without issuing a new request.
  const started = deferred()
  const terminal = deferred()
  const recordedHealthy = []
  const healthyEnv = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
      }),
    }),
    ledger: createRecordingLedger(t, { recordEvent: event => recordedHealthy.push(event) }),
    recordEvent: event => recordedHealthy.push(event),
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
  const args = { role: 'explorer', prompt: 'Active duplicate request.', description: 'd' }
  const firstExecution = healthyEnv.dispatcher.execute(healthyEnv.parent, args, undefined, EXEC_INFO.spawn('call-requested-active'))
  await withTimeout(started.promise, 'active request start')
  const requestedBeforeDuplicate = recordedHealthy.filter(event => event.type === 'dispatch.requested').length
  const duplicate = await healthyEnv.dispatcher.execute(healthyEnv.parent, args, undefined, EXEC_INFO.spawn('call-requested-active-2'))
  assert.equal(duplicate.status, 'accepted')
  assert.equal(duplicate.code, 'TASK_IN_PROGRESS')
  assert.equal(
    recordedHealthy.filter(event => event.type === 'dispatch.requested').length,
    requestedBeforeDuplicate,
  )
  terminal.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
  await withTimeout(firstExecution, 'active request completion')
})

test('dispatcher dispose removes retained start-after-reject watchers and releases their scope locks', async (t) => {
  // A rejected spawn start that had already emitted subagent/start.
  {
    const ledger = createRecordingLedger(t)
    let childId
    const env = environment({
      config: writeConfig(),
      host: {
        start(spec, tools) {
          tools.manual()
          childId = spec.childId
          tools.startEvent()
          const error = new Error('start rejected after start')
          error.code = 'START_REJECTED'
          throw error
        },
      },
      ledger,
    })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'fixer',
      prompt: 'Dispose a retained spawn lock.',
      description: 'd',
      scope: ['src'],
    }, undefined, EXEC_INFO.spawn('call-dispose-spawn'))
    assert.equal(result.code, 'TASK_UNRECONCILED')
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
    assert.ok(env.events.total() > 0)
    await env.dispatcher.dispose()
    assert.equal(env.events.total(), 0)
    assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
    assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
    assert.ok(env.registry.calls.finish.some(entry => entry.status === 'aborted'))
    assert.ok(env.registry.inner.lookup(childId))
  }

  // A rejected continuation send that had already started its increment.
  {
    const ledger = createRecordingLedger(t)
    const env = environment({
      config: makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
      host: {
        send(parent, childId) {
          emitRun(env, 'subagent/start', {
            runId: 'dispose-run',
            childId,
            parentId: parent.session.id,
          })
          const error = new Error('send rejected after start')
          error.code = 'CONTINUATION_UNAVAILABLE'
          throw error
        },
      },
      ledger,
    })
    const first = await env.dispatcher.execute(env.parent, {
      role: 'fixer',
      prompt: 'First task before dispose.',
      scope: ['src'],
    }, undefined, EXEC_INFO.spawn('call-dispose-first'))
    assert.equal(first.status, 'completed')
    const childId = first.childId
    const rejected = await env.dispatcher.execute(env.parent, {
      role: 'fixer',
      childId,
      prompt: 'Rejected increment before dispose.',
    }, undefined, EXEC_INFO.spawn('call-dispose-continue'))
    assert.equal(rejected.code, 'TASK_UNRECONCILED')
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
    const finishesBefore = env.registry.calls.finish.length
    assert.ok(env.events.total() > 0)
    await env.dispatcher.dispose()
    assert.equal(env.events.total(), 0)
    assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
    assert.equal(guardWrite(env.registry, 'parent-1', 'src/file.js'), undefined)
    assert.equal(env.registry.calls.finish.length, finishesBefore + 1)
    assert.equal(env.registry.calls.finish.at(-1).status, 'aborted')
    assert.ok(env.registry.inner.lookup(childId))
  }
})

test('ledger: changing the memory-only main task anchor never makes the same host request runnable again', async (t) => {
  const mainTasks = new WeakMap()
  const ledger = createRecordingLedger(t)
  const env = environment({ config: ledgerConfig(), ledger, mainTasks })
  const args = { role: 'explorer', prompt: 'Stable host request identity.', description: 'd' }
  const info = EXEC_INFO.spawn('call-anchor-stable')
  mainTasks.set(env.parent, 'main-anchor-a')
  const first = await env.dispatcher.execute(env.parent, args, undefined, info)
  assert.equal(first.status, 'completed')
  assert.equal(env.host.starts.length, 1)

  // Re-hanging or losing the in-memory main-task anchor must not create a new
  // request/task identity for the same host call.
  mainTasks.set(env.parent, 'main-anchor-b')
  const rehung = await env.dispatcher.execute(env.parent, args, undefined, info)
  assert.equal(rehung.status, 'failed')
  assert.equal(rehung.code, 'TASK_DUPLICATE')
  assert.equal(rehung.reason, 'duplicate')
  assert.equal(rehung.taskId, first.taskId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(ledger.begins.length, 2)
  assert.equal(ledger.begins[1].taskId, first.taskId)
  assert.equal(ledger.begins[1].requestId, ledger.begins[0].requestId)

  mainTasks.delete(env.parent)
  const unanchored = await env.dispatcher.execute(env.parent, args, undefined, info)
  assert.equal(unanchored.status, 'failed')
  assert.equal(unanchored.code, 'TASK_DUPLICATE')
  assert.equal(unanchored.taskId, first.taskId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(ledger.begins.length, 3)
  assert.equal(ledger.begins[2].taskId, first.taskId)
  assert.equal(ledger.begins[2].requestId, ledger.begins[0].requestId)
})

test('ledger: an async diagnostic failure on dispatch.requested cannot change the dispatch flow', async (t) => {
  const ledger = createRecordingLedger(t)
  let requestedDiagnostics = 0
  const env = environment({
    config: ledgerConfig(),
    ledger,
    recordEvent(event) {
      if (event.type === 'dispatch.requested') {
        requestedDiagnostics += 1
        return Promise.reject(new Error('diagnostics consumer is down'))
      }
      return undefined
    },
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Dispatch despite rejecting diagnostics.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-requested-diagnostic-failure'))
  assert.equal(result.status, 'completed')
  assert.equal(env.host.starts.length, 1)
  assert.equal(requestedDiagnostics, 1)
  assert.equal(ledger.begins.length, 1)
  assert.deepEqual(ledger.observes.map(entry => entry.state), ['admitted', 'dispatched', 'running', 'succeeded'])
})

test('ledger: invalid construction options and missing required ledger methods are rejected', () => {
  const env = environment({ config: ledgerConfig() })
  assert.throws(
    () => createDispatcher(env.ctx, env.store, env.registry, { recordEvent: 'not-a-function' }),
    /recordEvent/,
  )
  assert.throws(
    () => createDispatcher(env.ctx, env.store, env.registry, { ledger: {} }),
    /ledger/,
  )
  assert.throws(
    () => createDispatcher(env.ctx, env.store, env.registry, { mainTasks: {} }),
    /mainTasks/,
  )
  assert.throws(
    () => createDispatcher(env.ctx, env.store, env.registry, { onProgress: 'not-a-function' }),
    /onProgress/,
  )
})

// ── supplementary progress signals (pre-ledger failures only) ───────────────

function progressDiagnostics(events) {
  return events.map((event) => {
    const { at, ...rest } = event
    return rest
  })
}

test('onProgress reports a pre-attempt capacity refusal without duplicating a ledger attempt', async (t) => {
  const progress = []
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: ledgerConfig(),
    host: { capacity: () => ({ running: 2, limit: 2 }) },
    ledger,
    onProgress: event => { progress.push(event) },
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'No capacity task.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-progress-capacity'))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'NO_CAPACITY')
  assert.equal(ledger.begins.length, 0)
  assert.deepEqual(progress, [{
    parentId: 'parent-1',
    taskId: result.taskId,
    role: 'explorer',
    stage: 'failed',
    reasonCode: 'NO_CAPACITY',
  }])
})

test('onProgress reports a pre-attempt role route refusal with its safe specific code', async () => {
  const progress = []
  const env = environment({
    config: makeConfig({}, false),
    onProgress: event => { progress.push(event) },
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Disabled config task.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-progress-route'))

  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'ROLE_CONFIG_DISABLED')
  const requestId = stableTaskId('dispatch-request', 'parent-1', 'root-call-1', 'call-progress-route', 'spawn')
  assert.deepEqual(progress, [{
    parentId: 'parent-1',
    taskId: stableTaskId('dispatch-task', 'parent-1', requestId, 'spawn', 'explorer'),
    role: 'explorer',
    stage: 'failed',
    reasonCode: 'ROLE_CONFIG_DISABLED',
  }])
})

test('onProgress maps every known roleRoutes refusal to its specific safe code', async () => {
  const cases = [
    {
      label: 'disabled role',
      options: { config: makeConfig({ explorer: assignment({ enabled: false }) }) },
      code: 'ROLE_DISABLED',
    },
    {
      label: 'missing scheme',
      options: { config: { enabled: true, activeScheme: 'absent', schemes: [] } },
      code: 'ROLE_SCHEME_MISSING',
    },
    {
      label: 'missing role assignment',
      options: {
        config: { enabled: true, activeScheme: 'default', schemes: [{ id: 'default', specialists: {} }] },
      },
      code: 'ROLE_NOT_CONFIGURED',
    },
    {
      label: 'invalid role assignment',
      options: {
        config: {
          enabled: true,
          activeScheme: 'default',
          schemes: [{ id: 'default', specialists: { explorer: { enabled: true, model: { provider: 'p' }, effort: 'low' } } }],
        },
      },
      code: 'ROLE_ROUTE_INVALID',
    },
    {
      label: 'invalid inherited parent route',
      options: {
        config: makeConfig({ explorer: assignment({ model: 'inherit', effort: 'low' }) }),
        parent: createParent({ route: {} }),
      },
      code: 'ROLE_PARENT_ROUTE_INVALID',
    },
    {
      label: 'invalid configuration object',
      options: { configs: [null] },
      code: 'ROLE_CONFIG_INVALID',
    },
  ]
  for (const [index, entry] of cases.entries()) {
    const progress = []
    const env = environment({
      ...entry.options,
      onProgress: event => { progress.push(event) },
    })
    const callId = `call-progress-route-${index}`
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: `Route failure ${entry.label}.`,
      description: 'd',
    }, undefined, EXEC_INFO.spawn(callId))

    assert.equal(result.status, 'failed', entry.label)
    assert.equal(result.code, entry.code, entry.label)
    const requestId = stableTaskId('dispatch-request', 'parent-1', 'root-call-1', callId, 'spawn')
    assert.deepEqual(progress, [{
      parentId: 'parent-1',
      taskId: stableTaskId('dispatch-task', 'parent-1', requestId, 'spawn', 'explorer'),
      role: 'explorer',
      stage: 'failed',
      reasonCode: entry.code,
    }], entry.label)
  }
})

test('onProgress replaces unknown or unsafe route failure codes with a fixed fallback', async () => {
  const progress = []
  const env = environment({
    config: makeConfig({ explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    onProgress: event => { progress.push(event) },
  })
  env.parent.model.current = () => {
    const error = new Error('raw user text that must not become a progress reason')
    error.code = 'RAW_UNTRUSTED_CODE'
    throw error
  }
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Unsafe route failure.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-progress-route-unsafe'))

  // Existing public failure shape is preserved; only progress is mapped.
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'RAW_UNTRUSTED_CODE')
  assert.equal(progress.length, 1)
  assert.equal(progress[0].stage, 'failed')
  assert.equal(progress[0].role, 'explorer')
  assert.equal(progress[0].reasonCode, 'ROLE_ROUTE_UNAVAILABLE')
  const serialized = JSON.stringify(progress)
  assert.equal(serialized.includes('RAW_UNTRUSTED_CODE'), false)
  assert.equal(serialized.includes('raw user text'), false)
})

test('onProgress reports a cancelled first dispatch before any ledger attempt', async () => {
  const progress = []
  const env = environment({
    config: makeConfig({ explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    onProgress: event => { progress.push(event) },
  })
  const controller = new AbortController()
  controller.abort()
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Cancelled before start.',
    description: 'd',
  }, controller.signal, EXEC_INFO.spawn('call-progress-cancel'))

  assert.equal(result.status, 'aborted')
  const requestId = stableTaskId('dispatch-request', 'parent-1', 'root-call-1', 'call-progress-cancel', 'spawn')
  assert.deepEqual(progress, [{
    parentId: 'parent-1',
    taskId: stableTaskId('dispatch-task', 'parent-1', requestId, 'spawn', 'explorer'),
    role: 'explorer',
    stage: 'cancelled',
    reasonCode: 'aborted',
  }])
})

test('onProgress emits nothing for a normal ledger-owned dispatch', async (t) => {
  const progress = []
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: ledgerConfig(),
    ledger,
    onProgress: event => { progress.push(event) },
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Normal task.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-progress-normal'))

  assert.equal(result.status, 'completed')
  assert.equal(progress.length, 0)
  assert.equal(ledger.begins.length, 1)
  assert.deepEqual(ledger.observes.map(entry => entry.state), ['admitted', 'dispatched', 'running', 'succeeded'])
})

test('onProgress ignores duplicate active and replayed requests so active tasks are not overwritten', async (t) => {
  const progress = []
  const started = deferred()
  const terminal = deferred()
  const ledger = createRecordingLedger(t)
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
    ledger,
    onProgress: event => { progress.push(event) },
  })
  const args = { role: 'explorer', prompt: 'task', description: 'd' }
  const info = EXEC_INFO.spawn('call-progress-active')

  const firstExecution = env.dispatcher.execute(env.parent, args, undefined, info)
  await withTimeout(started.promise, 'start')
  const duplicate = await env.dispatcher.execute(env.parent, args, undefined, info)
  assert.equal(duplicate.code, 'TASK_IN_PROGRESS')
  assert.equal(progress.length, 0)

  terminal.resolve({ output: [{ type: 'text', text: 'original done' }], stopReason: 'completed' })
  const first = await withTimeout(firstExecution, 'original execution')
  assert.equal(first.status, 'completed')
  assert.equal(progress.length, 0)

  const replay = await env.dispatcher.execute(env.parent, args, undefined, info)
  assert.equal(replay.status, 'failed')
  assert.equal(replay.code, 'TASK_DUPLICATE')
  assert.equal(progress.length, 0)
})

test('onProgress does not report a refused continuation over the original task state', async (t) => {
  let capacity = { running: 0, limit: 2 }
  const progress = []
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    host: { capacity: () => capacity },
    ledger,
    onProgress: event => { progress.push(event) },
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'First task.',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-progress-first'))
  assert.equal(first.status, 'completed')
  capacity = { running: 2, limit: 2 }

  const busy = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId: first.childId,
    prompt: 'Increment while full.',
  }, undefined, EXEC_INFO.spawn('call-progress-continue'))
  assert.equal(busy.status, 'failed')
  assert.equal(busy.code, 'NO_CAPACITY')
  assert.equal(progress.length, 0)
})

test('onProgress reports a retry refused for capacity with its 1-based attempt number', async (t) => {
  const progress = []
  const ledger = createRecordingLedger(t)
  let capacityCalls = 0
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'bad' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'good', effort: 'high' }],
      }),
    }),
    host: {
      capacity: () => {
        capacityCalls += 1
        return capacityCalls === 1 ? { running: 0, limit: 2 } : { running: 2, limit: 2 }
      },
    },
    llm: { catalog: (provider, model) => model !== 'bad' },
    ledger,
    onProgress: event => { progress.push(event) },
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'Retry capacity task.',
    description: 'd',
  }, undefined, EXEC_INFO.spawn('call-progress-retry-capacity'))

  assert.equal(result.code, 'NO_CAPACITY')
  assert.equal(ledger.begins.length, 1)
  assert.equal(progress.length, 1)
  assert.deepEqual(progress[0], {
    parentId: 'parent-1',
    taskId: result.taskId,
    role: 'explorer',
    stage: 'failed',
    reasonCode: 'NO_CAPACITY',
    attempt: 2,
  })
})

test('onProgress failures and rejections cannot change dispatcher results or diagnostics', async (t) => {
  const config = ledgerConfig()
  const args = { role: 'explorer', prompt: 'No capacity.', description: 'd' }
  const info = EXEC_INFO.spawn('call-progress-isolation')
  const host = { capacity: () => ({ running: 2, limit: 2 }) }

  const expectedDiagnostics = []
  const control = environment({
    config,
    host,
    ledger: createRecordingLedger(t),
    recordEvent: event => expectedDiagnostics.push(event),
  })
  const expected = await control.dispatcher.execute(control.parent, args, undefined, info)
  assert.equal(expected.code, 'NO_CAPACITY')

  const thrownDiagnostics = []
  let thrownCalls = 0
  const throwing = environment({
    config,
    host,
    ledger: createRecordingLedger(t),
    recordEvent: event => thrownDiagnostics.push(event),
    onProgress() {
      thrownCalls += 1
      throw new Error('progress callback exploded')
    },
  })
  const actualThrown = await throwing.dispatcher.execute(throwing.parent, args, undefined, info)
  assert.equal(thrownCalls > 0, true)
  assert.deepEqual(actualThrown, expected)
  assert.deepEqual(progressDiagnostics(thrownDiagnostics), progressDiagnostics(expectedDiagnostics))

  const rejectedDiagnostics = []
  let rejectedCalls = 0
  const rejecting = environment({
    config,
    host,
    ledger: createRecordingLedger(t),
    recordEvent: event => rejectedDiagnostics.push(event),
    onProgress() {
      rejectedCalls += 1
      return Promise.reject(new Error('progress callback rejected'))
    },
  })
  const actualRejected = await rejecting.dispatcher.execute(rejecting.parent, args, undefined, info)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rejectedCalls > 0, true)
  assert.deepEqual(actualRejected, expected)
  assert.deepEqual(progressDiagnostics(rejectedDiagnostics), progressDiagnostics(expectedDiagnostics))
})

test('dispatcher: a start rejection followed by a next-tick real start retains the lock and starts no fallback', async () => {
  for (const [label, schedule] of [
    ['timeout', fn => setTimeout(fn, 0)],
    ['immediate', fn => setImmediate(fn)],
  ]) {
    let captured
    let childId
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
          childId = spec.childId
          captured = tools
          schedule(() => tools.startEvent())
          const error = new Error('start rejected before the real start event arrived')
          error.code = 'START_REJECTED'
          throw error
        },
      },
    })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'task',
      description: 'd',
      scope: ['src'],
    })
    assert.equal(result.status, 'failed', label)
    assert.equal(result.code, 'TASK_UNRECONCILED', label)
    assert.equal(result.reason, 'started-before-reject', label)
    assert.equal(result.childId, childId, label)
    assert.equal(env.host.starts.length, 1, `${label}: fallback must not start after a late real start`)
    assert.equal(env.registry.calls.claim.length, 1, label)
    assert.deepEqual(env.registry.calls.forget, [], label)
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', label)
    expectScopeConflict(env.registry, ['src'], `late start ${label}`)
    emitRun(env, 'subagent/end', { runId: `${captured.runId}-wrong`, childId, stopReason: 'completed' })
    emitRun(env, 'subagent/end', { runId: captured.runId, childId, parentId: 'other-parent', stopReason: 'completed' })
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', label)
    expectScopeConflict(env.registry, ['src'], `wrong ends for late start ${label}`)
    emitRun(env, 'subagent/end', { runId: captured.runId, childId, stopReason: 'error' })
    assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined, label)
    expectScopeAvailable(env.registry, ['src'], `late start ended ${label}`)
    assert.ok(env.registry.inner.lookup(childId), label)
    assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['failed'], label)
    assert.equal(env.events.total(), 0, label)
  }
})

test('dispatcher: unconfirmed cancellation after a real start keeps the claim and task lock', async () => {
  for (const releaseMode of ['matching-end', 'dispose']) {
    const started = deferred()
    let captured
    let childId
    let disposeCalls = 0
    const env = environment({
      config: makeConfig({
        explorer: assignment({
          model: { provider: 'p', model: 'm1' },
          effort: 'low',
          fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
        }),
      }),
      dispatcherOptions: { cancelGraceMs: 20 },
      host: {
        start(spec, tools) {
          tools.manual()
          childId = spec.childId
          captured = tools
          tools.startEvent()
          started.resolve()
          return {
            childId: spec.childId,
            result: new Promise(() => {}),
            dispose() {
              disposeCalls += 1
              return new Promise(() => {})
            },
          }
        },
      },
    })
    const controller = new AbortController()
    const execution = env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'task that cannot confirm cancellation',
      description: 'd',
      scope: ['src'],
    }, controller.signal, EXEC_INFO.spawn('call-cancel-unconfirmed'))
    await withTimeout(started.promise, `${releaseMode} real start`)
    controller.abort(new Error('parent cancelled'))
    const result = await withTimeout(execution, `${releaseMode} bounded unconfirmed cancellation`)
    assert.equal(result.status, 'failed', releaseMode)
    assert.equal(result.code, 'CANCEL_CONFIRMATION_FAILED', releaseMode)
    assert.equal(result.reason, 'cancel-unconfirmed', releaseMode)
    assert.equal(result.childId, childId, releaseMode)
    assert.equal(disposeCalls, 1, releaseMode)
    assert.equal(env.host.starts.length, 1, releaseMode)
    assert.equal(env.registry.calls.claim.length, 1, releaseMode)
    assert.deepEqual(env.registry.calls.forget, [], releaseMode)
    assert.ok(env.registry.inner.lookup(childId), releaseMode)
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', releaseMode)
    expectScopeConflict(env.registry, ['src'], `unconfirmed cancellation ${releaseMode}`)
    const overlapping = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'overlap while cancellation is unconfirmed',
      description: 'd',
      scope: ['src'],
    }, undefined, EXEC_INFO.spawn(`call-cancel-unconfirmed-overlap-${releaseMode}`))
    assert.equal(overlapping.status, 'failed', releaseMode)
    assert.equal(env.host.starts.length, 1, releaseMode)
    if (releaseMode === 'matching-end') {
      emitRun(env, 'subagent/end', { runId: captured.runId, childId, stopReason: 'aborted' })
      assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined, releaseMode)
      expectScopeAvailable(env.registry, ['src'], `unconfirmed cancellation ${releaseMode}`)
      assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['aborted'], releaseMode)
      assert.ok(env.registry.inner.lookup(childId), releaseMode)
      assert.equal(env.events.total(), 0, releaseMode)
    } else {
      await withTimeout(env.dispatcher.dispose(), 'dispatcher dispose releases retention')
      assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined, releaseMode)
      expectScopeAvailable(env.registry, ['src'], `unconfirmed cancellation ${releaseMode}`)
      assert.ok(env.registry.calls.finish.some(entry => entry.status === 'aborted'), releaseMode)
      assert.equal(env.events.total(), 0, releaseMode)
      assert.ok(env.registry.inner.lookup(childId), releaseMode)
    }
  }
})

test('dispatcher: invalid activation after a real start keeps the claim and task lock until the matching end', async () => {
  let captured
  let childId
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
        childId = spec.childId
        captured = tools
        tools.startEvent()
        return null
      },
    },
  })
  const result = await env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'task with invalid activation after start',
    description: 'd',
    scope: ['src'],
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'INVALID_ACTIVATION')
  assert.equal(result.childId, childId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.deepEqual(env.registry.calls.forget, [])
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  expectScopeConflict(env.registry, ['src'], 'invalid activation real start')
  emitRun(env, 'subagent/end', { runId: `${captured.runId}-wrong`, childId, stopReason: 'completed' })
  emitRun(env, 'subagent/end', { runId: captured.runId, childId, parentId: 'other-parent', stopReason: 'completed' })
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  expectScopeConflict(env.registry, ['src'], 'invalid activation wrong ends')
  emitRun(env, 'subagent/end', { runId: captured.runId, childId, stopReason: 'completed' })
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  expectScopeAvailable(env.registry, ['src'], 'invalid activation matching end')
  assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'])
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.events.total(), 0)
})

function makeAuditWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-auto-slim-dispatch-audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function linkAuditDirectory(target, link) {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') return false
    throw error
  }
}

test('B01: one audited observation reuses its path-resolution cache across tool/call events', async (t) => {
  const root = makeAuditWorkspace(t)
  const src = join(root, 'src')
  const first = join(root, 'outside-first')
  const second = join(root, 'outside-second')
  mkdirSync(src, { recursive: true })
  mkdirSync(first, { recursive: true })
  mkdirSync(second, { recursive: true })
  const link = join(src, 'link')
  if (!linkAuditDirectory(first, link)) {
    t.skip('directory links are unavailable')
    return
  }
  const firstTarget = displayPath(resolvePhysicalPath(join(first, 'escape.js'), root).key)
  const parent = createParent({ cwd: root })
  const env = environment({
    parent,
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec, tools) {
        tools.manual()
        tools.startEvent()
        tools.toolCall('write', 'call-before-retarget', JSON.stringify({ file_path: join('src', 'link', 'escape.js') }))
        // The second observed call uses the same raw target after the link
        // moves elsewhere. Reuse within this observation keeps the first
        // resolved identity; a fresh lookup would report a second path.
        unlinkSync(link)
        if (!linkAuditDirectory(second, link)) throw new Error('directory link could not be recreated')
        tools.toolCall('write', 'call-after-retarget', JSON.stringify({ file_path: join('src', 'link', 'escape.js') }))
        tools.endEvent('completed')
        return settledActivation(spec.childId, 'done')
      },
    },
  })

  const result = await env.dispatcher.execute(parent, {
    role: 'fixer',
    prompt: 'Edit src only.',
    description: 'cached observation audit',
    scope: ['src'],
  })

  assert.equal(result.status, 'completed')
  assert.deepEqual(result.scopeAudit, {
    outOfScopePaths: [firstTarget],
    ambiguousWriteTools: [],
    shellTools: [],
  })
})

test('B01: a retargeted link is resolved fresh by the next audited observation', async (t) => {
  const root = makeAuditWorkspace(t)
  const src = join(root, 'src')
  const outside = join(root, 'outside')
  const inside = join(src, 'inside')
  mkdirSync(outside, { recursive: true })
  mkdirSync(inside, { recursive: true })
  const link = join(src, 'link')
  if (!linkAuditDirectory(outside, link)) {
    t.skip('directory links are unavailable')
    return
  }
  const outsideTarget = displayPath(resolvePhysicalPath(join(outside, 'escape.js'), root).key)
  const parent = createParent({ cwd: root })
  let starts = 0
  const env = environment({
    parent,
    config: makeConfig({
      fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    host: {
      start(spec, tools) {
        starts += 1
        tools.manual()
        tools.startEvent()
        const target = starts === 1
          ? join('src', 'link', 'escape.js')
          : join('src', 'link', 'file.js')
        tools.toolCall('write', `call-run-${starts}`, JSON.stringify({ file_path: target }))
        tools.endEvent('completed')
        return settledActivation(spec.childId, `done-${starts}`)
      },
    },
  })
  const request = {
    role: 'fixer',
    prompt: 'Edit src only.',
    description: 'observation cache isolation',
    scope: ['src'],
  }

  const firstResult = await env.dispatcher.execute(parent, request)
  assert.equal(firstResult.status, 'completed')
  assert.deepEqual(firstResult.scopeAudit, {
    outOfScopePaths: [outsideTarget],
    ambiguousWriteTools: [],
    shellTools: [],
  })

  unlinkSync(link)
  if (!linkAuditDirectory(inside, link)) {
    t.skip('directory link could not be recreated')
    return
  }

  const secondResult = await env.dispatcher.execute(parent, request)
  assert.equal(secondResult.status, 'completed')
  assert.equal(secondResult.text, 'done-2')
  assert.equal(Object.hasOwn(secondResult, 'scopeAudit'), false)
})

test('dispatcher dispose aborts an accepted continuation, finishes it once, and records one cancelled ledger terminal', async (t) => {
  const ledger = createRecordingLedger(t)
  const env = environment({
    config: makeConfig({ fixer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }) }),
    ledger,
  })
  const first = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    prompt: 'First task before an accepted continuation.',
    scope: ['src'],
  }, undefined, EXEC_INFO.spawn('call-accepted-dispose-first'))
  assert.equal(first.status, 'completed')
  const childId = first.childId

  const accepted = await env.dispatcher.execute(env.parent, {
    role: 'fixer',
    childId,
    prompt: 'Accepted increment with no terminal event.',
  }, undefined, EXEC_INFO.spawn('call-accepted-dispose-continue'))
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.attemptId, 'a2')
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  assert.ok(env.events.total() > 0)

  const finishesBefore = env.registry.calls.finish.length
  const shutdown = env.dispatcher.dispose()
  assert.equal(env.dispatcher.dispose(), shutdown)
  await withTimeout(shutdown, 'accepted continuation dispose')

  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  assert.ok(env.registry.inner.lookup(childId))
  assert.equal(env.registry.calls.finish.length, finishesBefore + 1)
  assert.equal(env.registry.calls.finish.at(-1).status, 'aborted')
  const a2 = ledger.observes.filter(entry => entry.attemptId === 'a2')
  assert.deepEqual(a2.map(entry => entry.state), ['admitted', 'cancelled'])
  assert.equal(a2.filter(entry => entry.state === 'cancelled').length, 1)
  assert.equal(a2.at(-1).reason, 'aborted')
  assert.equal(a2.at(-1).childId, childId)
  assert.equal(
    ledger.events.filter(event => event.attemptId === 'a2' && event.state === 'cancelled').length,
    1,
  )
  assert.equal(env.events.total(), 0)

  await env.dispatcher.dispose()
  assert.equal(env.registry.calls.finish.length, finishesBefore + 1)
})

test('dispatcher: invalid activation waits one turn for a late start before deciding to release', async () => {
  for (const [label, schedule] of [
    ['timeout', fn => setTimeout(fn, 0)],
    ['immediate', fn => setImmediate(fn)],
  ]) {
    let captured
    let childId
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
          childId = spec.childId
          captured = tools
          schedule(() => tools.startEvent())
          return null
        },
      },
    })
    const result = await env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'invalid handle with a late real start',
      description: 'd',
      scope: ['src'],
    })
    assert.equal(result.status, 'failed', label)
    assert.equal(result.code, 'INVALID_ACTIVATION', label)
    assert.equal(result.childId, childId, label)
    assert.equal(env.host.starts.length, 1, label)
    assert.equal(env.registry.calls.claim.length, 1, label)
    assert.deepEqual(env.registry.calls.forget, [], label)
    assert.ok(env.registry.inner.lookup(childId), label)
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', label)
    expectScopeConflict(env.registry, ['src'], `invalid late start ${label}`)
    emitRun(env, 'subagent/end', { runId: `${captured.runId}-wrong`, childId, stopReason: 'completed' })
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', label)
    emitRun(env, 'subagent/end', { runId: captured.runId, childId, stopReason: 'completed' })
    assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined, label)
    expectScopeAvailable(env.registry, ['src'], `invalid late start end ${label}`)
    assert.deepEqual(env.registry.calls.finish.map(entry => entry.status), ['completed'], label)
    assert.equal(env.events.total(), 0, label)
  }
})

test('dispatcher: invalid activation whose discard is unconfirmed retains the reserved claim and accepts a late start+end', async () => {
  for (const releaseMode of ['late-end', 'dispose']) {
    let captured
    let childId
    const env = environment({
      config: makeConfig({
        explorer: assignment({
          model: { provider: 'p', model: 'm1' },
          effort: 'low',
          fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
        }),
      }),
      dispatcherOptions: { cancelGraceMs: 20 },
      host: {
        start(spec, tools) {
          tools.manual()
          childId = spec.childId
          captured = tools
          return {
            childId: 42,
            result: Promise.resolve({ output: [], stopReason: 'completed' }),
            dispose() {
              return new Promise(() => {})
            },
          }
        },
      },
    })
    const result = await withTimeout(env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'invalid handle whose disposal cannot be confirmed',
      description: 'd',
      scope: ['src'],
    }), `invalid unconfirmed ${releaseMode}`)
    assert.equal(result.status, 'failed', releaseMode)
    assert.equal(result.code, 'TASK_UNRECONCILED', releaseMode)
    assert.equal(result.reason, 'stop-unconfirmed', releaseMode)
    assert.equal(result.causeCode, 'INVALID_ACTIVATION', releaseMode)
    assert.equal(result.childId, childId, releaseMode)
    assert.equal(env.host.starts.length, 1, releaseMode)
    assert.equal(env.registry.calls.claim.length, 1, releaseMode)
    assert.deepEqual(env.registry.calls.forget, [], releaseMode)
    assert.ok(env.registry.inner.lookup(childId), releaseMode)
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', releaseMode)
    expectScopeConflict(env.registry, ['src'], `invalid unconfirmed ${releaseMode}`)
    assert.ok(env.events.total() > 0, releaseMode)
    if (releaseMode === 'late-end') {
      emitRun(env, 'subagent/start', { runId: captured.runId, childId })
      assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', releaseMode)
      emitRun(env, 'subagent/end', { runId: captured.runId, childId, stopReason: 'completed' })
      assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined, releaseMode)
      assert.ok(env.registry.calls.finish.some(entry => entry.status === 'completed'), releaseMode)
      expectScopeAvailable(env.registry, ['src'], `invalid unconfirmed late end ${releaseMode}`)
      assert.equal(env.events.total(), 0, releaseMode)
    } else {
      await withTimeout(env.dispatcher.dispose(), `invalid unconfirmed dispose ${releaseMode}`)
      assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined, releaseMode)
      assert.ok(env.registry.calls.finish.some(entry => entry.status === 'aborted'), releaseMode)
      assert.equal(env.events.total(), 0, releaseMode)
    }
    assert.ok(env.registry.inner.lookup(childId), releaseMode)
  }
})

test('dispatcher: an unconfirmed stop after a rejected activation result retains the lock and blocks read-only fallback', async (t) => {
  const ledger = createRecordingLedger(t)
  const started = deferred()
  const terminal = deferred()
  let childId
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    ledger,
    dispatcherOptions: { cancelGraceMs: 20 },
    host: {
      start(spec, tools) {
        tools.manual()
        childId = spec.childId
        started.resolve()
        return {
          childId: spec.childId,
          result: terminal.promise,
          dispose() {
            return new Promise(() => {})
          },
        }
      },
    },
  })
  const execution = env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'read-only fallback must wait for a confirmed stop',
    description: 'd',
    scope: ['src'],
  })
  await withTimeout(started.promise, 'rejected result start')
  await settle(5)
  terminal.reject(new Error('activation result lost'))
  const result = await withTimeout(execution, 'rejected result unconfirmed stop')
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'TASK_UNRECONCILED')
  assert.equal(result.reason, 'stop-unconfirmed')
  assert.equal(result.childId, childId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.deepEqual(env.registry.calls.forget, [])
  assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
  expectScopeConflict(env.registry, ['src'], 'rejected result unconfirmed stop')
  assert.deepEqual(ledger.observes.map(entry => entry.state), ['admitted', 'dispatched', 'running', 'unreconciled'])
  assert.equal(ledger.observes.at(-1).reason, 'stop-unconfirmed')
  assert.equal(ledger.begins.length, 1)
  await env.dispatcher.dispose()
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  assert.equal(env.events.total(), 0)
})

test('dispatcher: unconfirmed disposal after a ledger dispatched/running refusal retains the lock and records unreconciled', async (t) => {
  for (const failState of ['dispatched', 'running']) {
    const ledger = createRecordingLedger(t, {
      observe(input, real) {
        if (input.state === failState) return Promise.resolve(false)
        return real.observe(input)
      },
    })
    let childId
    const env = environment({
      config: makeConfig({
        explorer: assignment({
          model: { provider: 'p', model: 'm1' },
          effort: 'low',
          fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
        }),
      }),
      ledger,
      dispatcherOptions: { cancelGraceMs: 20 },
      host: {
        start(spec, tools) {
          tools.manual()
          childId = spec.childId
          tools.startEvent()
          return {
            childId: spec.childId,
            result: new Promise(() => {}),
            dispose() {
              return new Promise(() => {})
            },
          }
        },
      },
    })
    const result = await withTimeout(env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: `ledger ${failState} refusal with unconfirmed disposal`,
      description: 'd',
      scope: ['src'],
    }), `ledger ${failState} unconfirmed`)
    assert.equal(result.status, 'failed', failState)
    assert.equal(result.code, 'TASK_UNRECONCILED', failState)
    assert.equal(result.reason, 'stop-unconfirmed', failState)
    assert.equal(result.causeCode, 'TASK_LEDGER_PERSISTENCE', failState)
    assert.equal(result.childId, childId, failState)
    assert.equal(env.host.starts.length, 1, failState)
    assert.equal(env.registry.calls.claim.length, 1, failState)
    assert.deepEqual(env.registry.calls.forget, [], failState)
    assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string', failState)
    expectScopeConflict(env.registry, ['src'], `ledger ${failState} unconfirmed`)
    assert.equal(ledger.observes.at(-1).state, 'unreconciled', failState)
    assert.equal(ledger.observes.at(-1).reason, 'stop-unconfirmed', failState)
    await env.dispatcher.dispose()
    assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined, failState)
    assert.equal(env.events.total(), 0, failState)
  }
})

test('dispatcher: child id mismatch with an unconfirmed stop retains the reserved claim and lock', async () => {
  let actualChildId
  let reservedChildId
  const env = environment({
    config: makeConfig({
      explorer: assignment({
        model: { provider: 'p', model: 'm1' },
        effort: 'low',
        fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
      }),
    }),
    dispatcherOptions: { cancelGraceMs: 20 },
    host: {
      start(spec, tools) {
        tools.manual()
        reservedChildId = spec.childId
        actualChildId = `${spec.childId}-other`
        return {
          childId: actualChildId,
          result: Promise.resolve({ output: [], stopReason: 'completed' }),
          dispose() {
            return new Promise(() => {})
          },
        }
      },
    },
  })
  const result = await withTimeout(env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'mismatched child whose disposal cannot be confirmed',
    description: 'd',
    scope: ['src'],
  }), 'mismatch unconfirmed')
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'TASK_UNRECONCILED')
  assert.equal(result.reason, 'stop-unconfirmed')
  assert.equal(result.causeCode, 'CHILD_ID_MISMATCH')
  assert.equal(result.childId, actualChildId)
  assert.equal(env.host.starts.length, 1)
  assert.equal(env.registry.calls.claim.length, 1)
  assert.deepEqual(env.registry.calls.forget, [])
  assert.ok(env.registry.inner.lookup(reservedChildId))
  assert.equal(typeof env.registry.inner.activeTaskIdOf(reservedChildId), 'string')
  expectScopeConflict(env.registry, ['src'], 'mismatch unconfirmed')
  await env.dispatcher.dispose()
  assert.equal(env.registry.inner.activeTaskIdOf(reservedChildId), undefined)
  assert.equal(env.events.total(), 0)
})

test('dispatcher dispose waits for an active execution that enters retention after abort and then releases it', async (t) => {
  const unreconciledStarted = deferred()
  const releaseUnreconciled = deferred()
  const ledger = createRecordingLedger(t, {
    observe(input, real) {
      if (input.state === 'unreconciled') {
        unreconciledStarted.resolve()
        return releaseUnreconciled.promise.then(() => real.observe(input))
      }
      return real.observe(input)
    },
  })
  const started = deferred()
  let childId
  const env = environment({
    config: makeConfig({
      explorer: assignment({ model: { provider: 'p', model: 'm1' }, effort: 'low' }),
    }),
    ledger,
    dispatcherOptions: { cancelGraceMs: 0 },
    host: {
      start(spec, tools) {
        tools.manual()
        childId = spec.childId
        tools.startEvent()
        started.resolve()
        return {
          childId: spec.childId,
          result: new Promise(() => {}),
          dispose() {
            return new Promise(() => {})
          },
        }
      },
    },
  })
  const execution = env.dispatcher.execute(env.parent, {
    role: 'explorer',
    prompt: 'dispose race enters retention after abort',
    description: 'd',
    scope: ['src'],
  })
  await withTimeout(started.promise, 'dispose race start')
  const shutdown = env.dispatcher.dispose()
  let shutdownSettled = false
  void shutdown.then(() => { shutdownSettled = true })
  await withTimeout(unreconciledStarted.promise, 'dispose race unreconciled wait')
  await settle(5)
  assert.equal(shutdownSettled, false, 'dispose must wait for the active execution to settle')
  releaseUnreconciled.resolve()
  const result = await withTimeout(execution, 'dispose race execution')
  assert.equal(result.code, 'CANCEL_CONFIRMATION_FAILED')
  await withTimeout(shutdown, 'dispose race shutdown')
  assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
  assert.equal(env.events.total(), 0)
  assert.ok(env.registry.calls.finish.some(entry => entry.status === 'aborted'))
  assert.ok(env.registry.inner.lookup(childId))
})

test('dispatcher: missing stopReason with unconfirmed disposal retains the lock; a confirmed stop keeps CHILD_NOT_COMPLETED', async (t) => {
  for (const confirmed of [false, true]) {
    const ledger = createRecordingLedger(t)
    let childId
    let disposeCalls = 0
    const env = environment({
      config: makeConfig({
        explorer: assignment({
          model: { provider: 'p', model: 'm1' },
          effort: 'low',
          fallbacks: [{ provider: 'p', model: 'm2', effort: 'high' }],
        }),
      }),
      ledger,
      host: {
        start(spec, tools) {
          tools.manual()
          childId = spec.childId
          tools.startEvent()
          return {
            childId: spec.childId,
            result: Promise.resolve({ output: [{ type: 'text', text: 'RAW' }] }),
            dispose() {
              disposeCalls += 1
              if (confirmed) return Promise.resolve()
              throw new Error('teardown failed')
            },
          }
        },
      },
    })
    const result = await withTimeout(env.dispatcher.execute(env.parent, {
      role: 'explorer',
      prompt: 'activation result without a usable stopReason',
      description: 'd',
      scope: ['src'],
    }), `missing stopReason ${confirmed ? 'confirmed' : 'unconfirmed'}`)
    assert.equal(disposeCalls, 1)
    assert.equal(result.status, 'failed')
    if (confirmed) {
      assert.equal(result.code, 'CHILD_NOT_COMPLETED')
      assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
      assert.equal(env.events.total(), 0)
      assert.ok(env.registry.calls.finish.some(entry => entry.status === 'failed'))
    } else {
      assert.equal(result.code, 'TASK_UNRECONCILED')
      assert.equal(result.reason, 'stop-unconfirmed')
      assert.equal(result.causeCode, 'CHILD_NOT_COMPLETED')
      assert.equal(result.childId, childId)
      assert.equal(env.host.starts.length, 1)
      assert.deepEqual(env.registry.calls.forget, [])
      assert.ok(env.registry.inner.lookup(childId))
      assert.equal(typeof env.registry.inner.activeTaskIdOf(childId), 'string')
      assert.ok(env.events.total() > 0)
      assert.deepEqual(
        ledger.observes.filter(entry => entry.attemptId === 'a1').map(entry => entry.state),
        ['admitted', 'dispatched', 'running', 'unreconciled'],
      )
      await env.dispatcher.dispose()
      assert.equal(env.registry.inner.activeTaskIdOf(childId), undefined)
      assert.equal(env.events.total(), 0)
    }
  }
})
