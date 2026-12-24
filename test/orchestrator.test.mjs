// Unit tests for the rc.4 orchestrator mount: root tool registration, the
// explicit council tool and its result branches, dynamic config
// reversibility, conflict gating, delegated-child permission isolation, and
// the fail-closed visible-surface verification. A fake Cordis-like context,
// fake Agent scopes, a fake config store, a fake registry and fake
// dispatcher/council implementations keep this independent of a real DSH host
// or Agent.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHILD_DENY_TOOLS,
  COUNCIL_TOOL_NAME,
  DEFAULT_BACKGROUND_WAIT_MS,
  LIBRARIAN_READ_TOOLS,
  ORCHESTRATOR_TOOL_NAME,
  SPAWN_MASK_TOOLS,
  TRUSTED_READ_TOOLS,
  mountOrchestrator,
} from '../lib/orchestrator.js'
import { detectConflicts as realDetectConflicts } from '../lib/compatibility.js'

const ROLE_LIST = ['explorer', 'oracle', 'librarian', 'designer', 'fixer', 'observer']
const DEFAULT_HOST_TOOLS = [
  'read', 'glob', 'grep', 'bash', 'write', 'edit', 'subagent', 'subagent_fork',
  'workflow', 'read_image', 'web_fetch',
]

function makeConfig({
  enabled = true,
  specialistsFirst = true,
  delegationStrategy = 'balanced',
  disabled = [],
  assignments = {},
  policies = {},
  council,
} = {}) {
  const specialists = {}
  for (const role of ROLE_LIST) {
    specialists[role] = {
      enabled: !disabled.includes(role),
      model: 'inherit',
      effort: 'default',
      fallbacks: [],
      externalTools: 'all',
      ...(assignments[role] ?? {}),
    }
  }
  return {
    enabled,
    specialistsFirst,
    delegationStrategy,
    activeScheme: 'test',
    schemes: [{ id: 'test', name: 'Test', specialists }],
    externalToolPolicies: policies,
    ...(council === undefined ? {} : { council }),
  }
}

function childRecord(parentId, role, overrides = {}) {
  return {
    parentId,
    role,
    selection: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    taskId: 'task-1',
    ...overrides,
  }
}

function councilSettings(overrides = {}) {
  return { enabled: true, useMain: false, ...overrides }
}

function createHarness(options = {}) {
  const warnings = []
  const listeners = new Map()
  const globalGuards = []
  const defineToolCalls = []
  const conflictCalls = []
  const dispatcherCalls = []
  const lookupCalls = []
  const storeState = { config: options.config ?? makeConfig(), reads: 0 }
  const sessionOverrides = new Map()
  const sessionSubscribers = new Set()
  const effectiveConfigCalls = []
  let offSessionCalls = 0

  let dispatcherResult = options.dispatcherResult ?? {
    status: 'completed',
    role: 'explorer',
    childId: 'slim-new',
    text: 'done',
    stopReason: 'completed',
  }
  const lookupFn = options.lookup ?? (() => undefined)

  const registryGuard = options.registryGuard ?? (() => undefined)
  const registry = {
    lookup(id) {
      lookupCalls.push(id)
      return lookupFn(id)
    },
    guard: registryGuard,
  }

  const store = {
    current() {
      storeState.reads += 1
      return storeState.config
    },
  }
  if (options.sessionApi === true) {
    store.effectiveConfig = (sessionId) => {
      effectiveConfigCalls.push(sessionId)
      const override = sessionOverrides.get(sessionId)
      return override === undefined ? storeState.config : { ...storeState.config, ...override }
    }
    store.subscribeSession = (fn) => {
      sessionSubscribers.add(fn)
      return () => {
        if (sessionSubscribers.delete(fn)) offSessionCalls += 1
      }
    }
  }

  const toolsService = {
    register() {
      throw new Error('the orchestrator must never register on the plugin context')
    },
  }
  if (options.globalGuard !== 'missing') {
    toolsService.guard = (fn) => {
      if (options.globalGuard === 'throw') throw new Error('guard service unavailable')
      const entry = { fn, active: true }
      globalGuards.push(entry)
      return () => {
        entry.active = false
      }
    }
  }

  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)) },
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => {
        set.delete(listener)
      }
    },
    tools: toolsService,
  }
  if (options.loaderEntries !== undefined) {
    ctx.get = name => (name === 'loader' ? { entries: () => [...options.loaderEntries] } : undefined)
  }

  const defineTool = options.defineTool ?? (definition => {
    defineToolCalls.push(definition)
    return definition
  })

  const dispatcher = {
    async execute(parent, args, signal, call) {
      dispatcherCalls.push({ parent, args, signal, call })
      return typeof dispatcherResult === 'function'
        ? dispatcherResult(parent, args, signal)
        : dispatcherResult
    },
  }

  const detectConflictsFn = options.detectConflicts ?? realDetectConflicts
  const detectConflicts = (target, names = []) => {
    conflictCalls.push([...names])
    return detectConflictsFn(target, names)
  }

  let dispose = mountOrchestrator(ctx, store, {
    defineTool,
    dispatcher,
    registry,
    detectConflicts,
    ...(options.council === undefined ? {} : { council: options.council }),
  })

  let counter = 0
  function addAgent(agentOptions = {}) {
    const id = agentOptions.id ?? `agent-${++counter}`
    const state = {
      allTools: agentOptions.hostTools ?? DEFAULT_HOST_TOOLS,
      ownTools: agentOptions.ownTools ?? [],
      getAllCalls: [],
      toolRegistrations: [],
      restrictions: [],
      guards: [],
      sections: [],
      effects: [],
      warnings,
      liveRoot: undefined,
      rootCalls: [],
    }
    const visibleNamesForBindings = () => {
      let inherited = [...state.allTools]
      for (const entry of state.restrictions) {
        if (!entry.active) continue
        if (Array.isArray(entry.filter.allow)) {
          inherited = inherited.filter(name => entry.filter.allow.includes(name))
        }
        if (Array.isArray(entry.filter.deny)) {
          inherited = inherited.filter(name => !entry.filter.deny.includes(name))
        }
      }
      const names = [...state.ownTools, ...inherited]
      for (const entry of state.toolRegistrations) {
        if (entry.active && typeof entry.tool?.name === 'string') names.push(entry.tool.name)
      }
      return [...new Set(names)]
    }
    const agentTools = {
      register(tool) {
        const entry = { tool, active: true }
        state.toolRegistrations.push(entry)
        return () => {
          entry.active = false
        }
      },
      getAll(scope) {
        state.getAllCalls.push(scope)
        if (agentOptions.getAll === 'throw') throw new Error('no selected root')
        // A selected PTC root lists only its reserved entry; its real bindings
        // are visible through bindings() and only after a native root replaces it.
        if (agentOptions.ptc === true && state.liveRoot === undefined) return [{ name: 'run_code' }]
        if (state.liveRoot !== undefined) return state.liveRoot.getAll(scope)
        return visibleNamesForBindings().map(name => ({ name }))
      },
    }
    if (agentOptions.ptc === true) {
      const ptcRoot = agentOptions.ptcWrapper === true
        ? {
            get(name) {
              return name === 'run_code' ? { name: 'run_code' } : undefined
            },
            getAll() {
              return [{ name: 'run_code' }]
            },
          }
        : {
            get(name) {
              return name === 'run_code' ? { name: 'run_code' } : undefined
            },
            getAll() {
              return [{ name: 'run_code' }]
            },
            bindings() {
              if (agentOptions.bindings === 'throw') throw new Error('PTC bindings unavailable')
              return visibleNamesForBindings().map(name => ({ name }))
            },
          }
      // Mirrors ToolsService.registrations: the host's scoped registration
      // view, including own-layer entries that restrict() cannot mask.
      agentTools.registrations = {
        get(name) {
          return visibleNamesForBindings().includes(name) ? { name } : undefined
        },
        getAll() {
          return visibleNamesForBindings().map(name => ({ name }))
        },
      }
      agentTools.selectBaseRoot = () => state.liveRoot ?? ptcRoot
      agentTools.setRoot = (root) => {
        state.rootCalls.push(root)
        if (state.liveRoot !== undefined) throw new Error('scope already has a live root')
        root.include({ get: () => undefined, getAll: () => [] })
        if (!Array.isArray(root.getAll(agent))) throw new Error('root getAll must return a list')
        state.liveRoot = root
        return () => {
          if (state.liveRoot === root) state.liveRoot = undefined
        }
      }
    } else {
      agentTools.setRoot = (root) => {
        state.rootCalls.push(root)
        if (state.liveRoot !== undefined) throw new Error('scope already has a live root')
        root.include({ get: () => undefined, getAll: () => [] })
        if (!Array.isArray(root.getAll(agent))) throw new Error('root getAll must return a list')
        state.liveRoot = root
        return () => {
          if (state.liveRoot === root) state.liveRoot = undefined
        }
      }
    }
    if (agentOptions.restrict !== 'missing') {
      agentTools.restrict = (filter) => {
        if (agentOptions.restrict === 'throw') throw new Error('restriction service unavailable')
        const entry = { filter, active: true }
        state.restrictions.push(entry)
        return () => {
          entry.active = false
        }
      }
    }
    if (agentOptions.guard !== 'missing') {
      agentTools.guard = (fn) => {
        if (agentOptions.guard === 'throw') throw new Error('guard service unavailable')
        const entry = { fn, active: true }
        state.guards.push(entry)
        return () => {
          entry.active = false
        }
      }
    }
    const header = agentOptions.header
      ?? (agentOptions.parentId === undefined
        ? {}
        : { parentSession: agentOptions.parentId, origin: 'subagent' })
    const agentCtx = {
      logger: { warn: (message) => warnings.push(String(message)) },
      systemPrompt: {
        getSectionOrder(name) {
          return name === 'TOOL_SUBAGENT' ? 2800 : 100
        },
        section(definition) {
          const entry = { definition, active: true }
          state.sections.push(entry)
          return () => {
            entry.active = false
          }
        },
      },
      tools: agentTools,
      effect(setup) {
        const cleanup = setup()
        const entry = { cleanup, active: true }
        state.effects.push(entry)
        return () => {
          if (!entry.active) return
          entry.active = false
          if (typeof cleanup === 'function') cleanup()
        }
      },
    }
    const agent = {
      id,
      session: { id, header },
      ctx: agentCtx,
    }
    return { agent, state }
  }

  function emit(name, ...args) {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
  }

  const activeTools = handle => handle.state.toolRegistrations.filter(entry => entry.active)
  const activeRestrictions = handle => handle.state.restrictions
    .filter(entry => entry.active)
    .map(entry => entry.filter)
  const activeSections = handle => handle.state.sections.filter(entry => entry.active)
  const activeGuards = handle => handle.state.guards.filter(entry => entry.active).map(entry => entry.fn)

  return {
    ctx,
    store,
    warnings,
    defineToolCalls,
    conflictCalls,
    dispatcherCalls,
    lookupCalls,
    registry,
    registryGuard,
    globalGuards,
    listeners,
    addAgent,
    emit,
    activeTools,
    activeRestrictions,
    activeSections,
    activeGuards,
    globalActiveGuards: () => globalGuards.filter(entry => entry.active),
    effectiveConfigCalls,
    sessionSubscriberCount: () => sessionSubscribers.size,
    offSessionCalls: () => offSessionCalls,
    reads: () => storeState.reads,
    setConfig: (next) => {
      storeState.config = next
    },
    setSessionConfig: (sessionId, override) => {
      if (override === undefined) sessionOverrides.delete(sessionId)
      else sessionOverrides.set(sessionId, override)
      for (const fn of [...sessionSubscribers]) fn(sessionId, override ?? {})
    },
    notifySession: (sessionId, value = {}) => {
      for (const fn of [...sessionSubscribers]) fn(sessionId, value)
    },
    setDispatcherResult: (next) => {
      dispatcherResult = next
    },
    listenerCount: () => {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
    dispose: () => dispose(),
  }
}

function createRoot(h, id = 'root-1', agentOptions = {}) {
  const root = h.addAgent({ id, ...agentOptions })
  h.emit('agent/created', { agent: root.agent })
  return root
}

function orchestratorTool(h, handle) {
  const registration = h.activeTools(handle).find(entry => entry.tool.name === ORCHESTRATOR_TOOL_NAME)
  return registration?.tool
}

test('mounts lazily: no startup config read or conflict scan, but wires the guard and listeners', () => {
  const h = createHarness()
  assert.equal(h.reads(), 0)
  assert.equal(h.conflictCalls.length, 0)
  assert.equal(h.lookupCalls.length, 0)
  assert.equal(h.defineToolCalls.length, 1)
  assert.equal(h.globalActiveGuards().length, 1)
  assert.equal(typeof h.globalActiveGuards()[0].fn, 'function')
  assert.deepEqual([...h.listeners.keys()].sort(), ['agent/created', 'loader/volatile-update', 'session/event'])

  const definition = h.defineToolCalls[0]
  assert.equal(definition.name, 'orchestrator')
  assert.deepEqual(Object.keys(definition.parameters).sort(), [
    'childId', 'description', 'inheritContext', 'pipeline', 'prompt', 'role', 'scope',
  ])
  assert.match(definition.description, /Only a root \(main\) session may call this/i)
  assert.match(definition.description, /never copied/i)
  assert.match(definition.parameters.childId.description, /Continue an existing child/i)
  assert.match(definition.parameters.childId.description, /not copied/i)
  assert.match(definition.parameters.inheritContext.description, /never forks/i)
  assert.match(definition.parameters.inheritContext.description, /rejected/i)
  assert.match(definition.parameters.role.description, /librarian/)
  assert.match(definition.parameters.role.description, /read-only external-documentation research role/i)
  assert.match(definition.description, /explicit non-empty `scope`/i)
  assert.match(definition.description, /SCOPE_CONFLICT/)
  assert.match(definition.description, /advisory `scopeAudit` notice/i)
  assert.match(definition.description, /Only a completed first dispatch \(or a completed pipeline stage\) of a write-capable role with a non-empty `scope`/i)
  assert.match(definition.description, /not proof that files changed/i)
  assert.match(definition.description, /not emitted for empty scopes, read-only roles, failed\/aborted runs, or `accepted` continuation receipts/i)
  assert.match(definition.description, /not a completion report for an accepted continuation/i)
  assert.match(definition.description, /does NOT block file-writing or Shell\/terminal tools at runtime/i)
  assert.match(definition.description, /Host permissions remain authoritative/i)
  assert.match(definition.description, /A new first dispatch waits for its child to start and be recorded running/i)
  assert.match(definition.description, /startup itself may take longer than the wait budget/i)
  assert.match(definition.description, /Once the child is running, the call waits at most that budget/i)
  assert.match(definition.description, /child still running when the wait budget ends returns accepted with its childId and taskId and keeps running in the background/i)
  assert.match(definition.description, /accepted is not a result and is only returned after a real child is running/i)
  assert.match(definition.description, /plugin posts one `subagent-settled` completion notice to the parent inbox after the job has finished/i)
  assert.match(definition.description, /do not report accepted as finished/i)
  assert.match(definition.description, /next-step steer update for that running child/i)
  assert.match(definition.description, /delivery 'steer' and a messageId/i)
  assert.match(definition.description, /no new child, attempt, execution lock, route\/judge preflight, or model\/effort change/i)
  assert.match(definition.description, /refuses a non-empty `scope` with `SCOPE_ESCALATION`/i)
  assert.match(definition.description, /attempts to withdraw the update on idle \(best effort; inbox removal may fail\)/i)
  assert.match(definition.description, /plugin attempts to withdraw the queued update on idle \(best effort\)/i)
  assert.match(definition.description, /active child without a live running Agent fails closed with `CHILD_TASK_ACTIVE`/i)
  assert.match(definition.description, /no active task keeps the ordinary continuation semantics/i)
  assert.equal(DEFAULT_BACKGROUND_WAIT_MS, 10000)
  const scopeDescription = definition.parameters.scope.description
  assert.match(scopeDescription, /prevents parallel active write tasks with overlapping paths/i)
  assert.match(scopeDescription, /SCOPE_CONFLICT/)
  assert.match(scopeDescription, /advisory `scopeAudit` notice/i)
  assert.match(scopeDescription, /Only a completed first dispatch \(or a completed pipeline stage\) of a write-capable role with a non-empty `scope`/i)
  assert.match(scopeDescription, /not proof that files changed/i)
  assert.match(scopeDescription, /not emitted for empty scopes, read-only roles, failed\/aborted runs, or `accepted` continuation receipts/i)
  assert.match(scopeDescription, /not a completion report for an accepted continuation/i)
  assert.match(scopeDescription, /does NOT block file writes or Shell\/terminal tools at runtime/i)
  assert.match(scopeDescription, /not an operating-system sandbox/i)
  assert.match(scopeDescription, /omitted or empty scope registers no overlap check/i)
  assert.match(scopeDescription, /never expands host permissions/i)
  assert.match(scopeDescription, /childId continuation keeps the original scope and may only narrow it/i)
  assert.match(scopeDescription, /running-child steer.*refuses a non-empty `scope` with `SCOPE_ESCALATION`/i)
  assert.match(definition.parameters.childId.description, /next-step steer update/i)
  assert.match(definition.parameters.childId.description, /CHILD_TASK_ACTIVE/)
  assert.match(definition.parameters.childId.description, /withdrawal attempted on idle/i)
  assert.equal(definition.parameters.pipeline.type, 'array')
  assert.equal(definition.parameters.pipeline.items.properties.role.required, true)
  assert.equal(definition.parameters.pipeline.items.properties.prompt.required, true)
  assert.deepEqual(definition.output.schema, { type: 'json' })
  assert.equal(typeof definition.output.render, 'function')

  const root = createRoot(h)
  assert.deepEqual(h.conflictCalls, [DEFAULT_HOST_TOOLS])
  assert.equal(h.lookupCalls.includes('root-1'), true)
  const tool = orchestratorTool(h, root)
  assert.ok(tool)
  assert.equal(tool, definition)
  assert.deepEqual(h.activeRestrictions(root), [{ deny: [...SPAWN_MASK_TOOLS] }])

  const sections = h.activeSections(root)
  assert.equal(sections.length, 1)
  const section = sections[0].definition
  assert.equal(section.name, 'auto-slim:delegation')
  assert.equal(section.order, 2801)
  assert.equal(section.interpolate, false)
  const text = section.text()
  assert.match(text, /## Delegating work to specialists/)
  assert.match(text, /`orchestrator`/)
  assert.match(text, /`explorer`/)
  assert.match(text, /`librarian`/)
  assert.equal(h.activeGuards(root).length, 0)
  assert.equal(h.warnings.length, 0)
})

test('execute forwards the exact args, parent and signal, and refuses non-root callers', async () => {
  const result = {
    status: 'completed',
    role: 'fixer',
    childId: 'slim-1',
    text: 'Implemented the bound change.',
    stopReason: 'completed',
    selection: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
  }
  const h = createHarness({
    lookup: id => (id === 'claimed-session' ? childRecord('root-1', 'explorer') : undefined),
    dispatcherResult: () => result,
  })
  const root = createRoot(h)
  const tool = orchestratorTool(h, root)
  const args = { role: 'fixer', prompt: 'Change X', description: 'X', scope: ['src'] }
  const signal = new AbortController().signal
  const exec = {
    agent: root.agent,
    signal,
    callId: 'call-1',
    rootCallId: 'root-call-1',
    arguments: { secret: 'not-for-the-dispatcher' },
    text: 'not-for-the-dispatcher',
  }

  const returned = await tool.execute(args, exec)
  assert.equal(h.dispatcherCalls.length, 1)
  assert.equal(h.dispatcherCalls[0].parent, root.agent)
  assert.equal(h.dispatcherCalls[0].args, args)
  assert.equal(h.dispatcherCalls[0].signal, signal)
  assert.deepEqual(h.dispatcherCalls[0].call, {
    callId: 'call-1',
    rootCallId: 'root-call-1',
    background: true,
    backgroundWaitMs: DEFAULT_BACKGROUND_WAIT_MS,
  })
  assert.deepEqual(
    Object.keys(h.dispatcherCalls[0].call).sort(),
    ['background', 'backgroundWaitMs', 'callId', 'rootCallId'],
  )
  assert.deepEqual(returned, result)

  await assert.rejects(
    () => tool.execute({ ...args, inheritContext: true }, { agent: root.agent, signal }),
    /inheritContext is not supported/,
  )
  assert.equal(h.dispatcherCalls.length, 1)

  // A childId continuation carries its narrowed scope through the tool
  // boundary to the dispatcher unchanged, just like a fresh delegation.
  const continuation = {
    role: 'fixer',
    prompt: 'Narrow increment inside the existing child.',
    childId: 'slim-1',
    scope: ['src/narrow'],
  }
  const continued = await tool.execute(continuation, {
    agent: root.agent,
    signal,
    callId: 'call-2',
    rootCallId: 'root-call-1',
  })
  assert.deepEqual(continued, result)
  assert.equal(h.dispatcherCalls.length, 2)
  assert.equal(h.dispatcherCalls[1].parent, root.agent)
  assert.equal(h.dispatcherCalls[1].args, continuation)
  assert.deepEqual(h.dispatcherCalls[1].args.scope, ['src/narrow'])
  assert.equal(h.dispatcherCalls[1].args.childId, 'slim-1')
  assert.equal(h.dispatcherCalls[1].signal, signal)
  assert.deepEqual(h.dispatcherCalls[1].call, { callId: 'call-2', rootCallId: 'root-call-1' })
  assert.deepEqual(Object.keys(h.dispatcherCalls[1].call).sort(), ['callId', 'rootCallId'])

  // A pipeline also keeps the original foreground call shape: no background
  // fields are forwarded even though this is not a childId continuation.
  const pipeline = {
    pipeline: [
      { role: 'explorer', prompt: 'Pipeline stage one.' },
      { role: 'fixer', prompt: 'Pipeline stage two.' },
    ],
    description: 'ordered pipeline',
  }
  const pipelined = await tool.execute(pipeline, {
    agent: root.agent,
    signal,
    callId: 'call-3',
    rootCallId: 'root-call-1',
  })
  assert.deepEqual(pipelined, result)
  assert.equal(h.dispatcherCalls.length, 3)
  assert.equal(h.dispatcherCalls[2].parent, root.agent)
  assert.equal(h.dispatcherCalls[2].args, pipeline)
  assert.equal(h.dispatcherCalls[2].signal, signal)
  assert.deepEqual(h.dispatcherCalls[2].call, { callId: 'call-3', rootCallId: 'root-call-1' })
  assert.deepEqual(Object.keys(h.dispatcherCalls[2].call).sort(), ['callId', 'rootCallId'])

  const ordinaryChild = h.addAgent({ id: 'ordinary-child', parentId: 'root-1' })
  await assert.rejects(
    () => tool.execute(args, { agent: ordinaryChild.agent, signal }),
    /only a root \(main\) session can dispatch/i,
  )
  const subagentOrigin = h.addAgent({ id: 'origin-child', header: { origin: 'subagent' } })
  await assert.rejects(
    () => tool.execute(args, { agent: subagentOrigin.agent, signal }),
    /only a root \(main\) session can dispatch/i,
  )
  const claimed = h.addAgent({ id: 'claimed-session' })
  await assert.rejects(
    () => tool.execute(args, { agent: claimed.agent, signal }),
    /registered delegated child cannot act as the parent/i,
  )

  h.setConfig(makeConfig({ enabled: false }))
  await assert.rejects(
    () => tool.execute(args, { agent: root.agent, signal }),
    /specialist delegation is unavailable/i,
  )
  assert.equal(h.dispatcherCalls.length, 3)
})

test('render keeps completed, failed, aborted and accepted results distinct', () => {
  const h = createHarness()
  const root = createRoot(h)
  const render = value => orchestratorTool(h, root).output.render({}, value)[0].text

  const completed = render({
    status: 'completed',
    role: 'explorer',
    childId: 'slim-1',
    text: 'Found the answer.',
    selection: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    stopReason: 'completed',
  })
  assert.match(completed, /Delegation completed\./)
  assert.match(completed, /Role: explorer/)
  assert.match(completed, /Child: slim-1/)
  assert.match(completed, /Route: p\/m \(effort: high\)/)
  assert.match(completed, /Stop reason: completed/)
  assert.match(completed, /Found the answer\./)

  const failed = render({
    status: 'failed',
    code: 'NO_SUCH_TOOL',
    message: 'Nothing was started.',
    role: 'fixer',
    childId: 'slim-2',
  })
  assert.match(failed, /Delegation failed \(NO_SUCH_TOOL\)\./)
  assert.match(failed, /Nothing was started\./)
  assert.match(failed, /did not complete successfully/)
  assert.doesNotMatch(failed, /Delegation completed\./)

  const aborted = render({ status: 'aborted', code: 'ABORTED', message: 'Cancelled by caller.' })
  assert.match(aborted, /Delegation aborted \(ABORTED\)\./)
  assert.match(aborted, /Cancelled by caller\./)
  assert.match(aborted, /did not complete successfully/)
  assert.doesNotMatch(aborted, /Delegation completed\./)

  const accepted = render({
    status: 'accepted',
    role: 'fixer',
    childId: 'slim-3',
    messageId: 'message-1',
    message: 'Increment queued.',
  })
  assert.match(accepted, /has not finished yet/)
  assert.match(accepted, /Increment queued\./)
  assert.match(accepted, /messageId/)
  assert.doesNotMatch(accepted, /Delegation completed\./)
  assert.doesNotMatch(accepted, /background/i)

  // An accepted background first dispatch is not a continuation receipt: it
  // identifies the still-running child/task and points at the single
  // subagent-settled completion notice the plugin sends later, without ever
  // reading as a completed result.
  const backgroundAccepted = render({
    status: 'accepted',
    background: true,
    role: 'fixer',
    childId: 'slim-bg',
    taskId: 'task-bg',
    attemptId: 'a1',
    selection: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    message: 'the child is still running in the background; its final result arrives later as one subagent-settled notice in the parent inbox, so this accepted receipt is not the child\'s result',
  })
  assert.match(backgroundAccepted, /Delegation accepted; the child is still running in the background\./)
  assert.match(backgroundAccepted, /Role: fixer/)
  assert.match(backgroundAccepted, /Child: slim-bg/)
  assert.match(backgroundAccepted, /Task: task-bg/)
  assert.match(backgroundAccepted, /Route: provider-a\/model-a \(effort: high\)/)
  assert.match(backgroundAccepted, /The child is still running in the background\./)
  assert.match(backgroundAccepted, /use childId and taskId to track it, wait for the subagent-settled completion notice/)
  assert.match(backgroundAccepted, /do not report it as finished/)
  assert.match(backgroundAccepted, /"background": true/)
  assert.doesNotMatch(backgroundAccepted, /continuation/i)
  assert.doesNotMatch(backgroundAccepted, /completed/i)
  assert.doesNotMatch(backgroundAccepted, /has not finished yet/)

  // An accepted running-child steer has its own honest wording: a queued
  // next-step update for the current run, never a new task or a finished child.
  const steerAccepted = render({
    status: 'accepted',
    delivery: 'steer',
    role: 'fixer',
    childId: 'slim-steer',
    taskId: 'task-steer',
    messageId: 'steer-message-1',
    message: 'queued as a next-step steer update for the currently running child; this is not a new task, attempt, execution lock, or model change, and it is not a completion. The update is delivered only if the current run consumes it before ending: if the run ends first, the plugin attempts to withdraw the queued update (best effort; withdrawal can fail if the host inbox rejects removal), so do not rely on it remaining queued. Wait for the subagent-settled completion notice and resend only if still needed.',
  })
  assert.match(steerAccepted, /Steer accepted; queued for the next step of the running child\./)
  assert.match(steerAccepted, /Role: fixer/)
  assert.match(steerAccepted, /Child: slim-steer/)
  assert.match(steerAccepted, /Task: task-steer/)
  assert.match(steerAccepted, /This running-child steer is not a new task, new attempt, execution lock, or model change, and is not a completion\./)
  assert.match(steerAccepted, /only guaranteed if the running step consumes it/)
  assert.match(steerAccepted, /plugin attempts to withdraw the queued update on idle \(best effort; if the host inbox rejects removal the update may remain queued\)/)
  assert.equal(/will not be applied/.test(steerAccepted), false, 'withdrawal is best effort, not an absolute guarantee')
  assert.match(steerAccepted, /Wait for the subagent-settled completion notice and resend only if still needed/)
  assert.match(steerAccepted, /"delivery": "steer"/)
  assert.match(steerAccepted, /"messageId": "steer-message-1"/)
  assert.equal(/completed/i.test(steerAccepted), false, 'steer accepted must not claim any completed state')
  assert.doesNotMatch(steerAccepted, /Delegation completed\./)
  assert.doesNotMatch(steerAccepted, /Delegation accepted/)
  assert.doesNotMatch(steerAccepted, /has not finished yet/)

  const stages = render({
    status: 'completed',
    role: 'fixer',
    childId: 'slim-4',
    text: 'Pipeline done.',
    stages: [{ role: 'explorer', status: 'completed', text: 'recon' }],
  })
  assert.match(stages, /Stages:/)
  assert.match(stages, /"role": "explorer"/)

  const unknown = render({ status: 'mystery', extra: 7 })
  assert.match(unknown, /Unrecognized delegation result/)
  assert.match(unknown, /"extra": 7/)

  assert.equal(orchestratorTool(h, root).output.render({}, 'plain text')[0].text, 'plain text')
})

test('render appends advisory scope audit findings without replacing the result text', () => {
  const h = createHarness()
  const root = createRoot(h)
  const render = value => orchestratorTool(h, root).output.render({}, value)[0].text

  const audited = render({
    status: 'completed',
    role: 'fixer',
    childId: 'slim-audit',
    text: 'Edited two files.',
    scopeAudit: {
      outOfScopePaths: ['/repo/other/outside.js'],
      ambiguousWriteTools: ['apply_patch'],
      shellTools: ['bash'],
    },
  })
  assert.match(audited, /Edited two files\./)
  assert.match(
    audited,
    /Scope audit \(advisory, non-blocking\): out-of-scope write targets: \/repo\/other\/outside\.js; ambiguous write tool targets: apply_patch; shell\/terminal calls observed \(paths not inspected\): bash\. Review touched artifacts if needed\./,
  )
  assert.doesNotMatch(audited, /"scopeAudit"/)

  const clean = render({
    status: 'completed',
    role: 'fixer',
    childId: 'slim-clean',
    text: 'Edited one file.',
  })
  assert.match(clean, /Edited one file\./)
  assert.doesNotMatch(clean, /Scope audit/)
})

test('config changes re-read the same session and stay reversible', () => {
  const h = createHarness()
  const root = createRoot(h)
  const section = h.activeSections(root)[0].definition
  assert.equal(h.activeTools(root).length, 1)
  assert.equal(h.activeRestrictions(root).length, 1)

  h.setConfig(makeConfig({ enabled: false }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 0)
  assert.equal(h.activeRestrictions(root).length, 0)
  assert.equal(section.text(), '')

  h.setConfig(makeConfig({ specialistsFirst: false }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 1)
  assert.equal(h.activeRestrictions(root).length, 0)
  assert.match(section.text(), /## Delegating work to specialists/)

  h.setConfig(makeConfig({ disabled: ROLE_LIST }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 0)
  assert.equal(h.activeRestrictions(root).length, 0)
  assert.equal(section.text(), '')

  h.setConfig(makeConfig({ disabled: ['librarian'] }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 1)
  assert.match(section.text(), /`oracle`/)
  assert.doesNotMatch(section.text(), /`librarian`/)

  h.setConfig(makeConfig({ disabled: ['explorer'], specialistsFirst: true }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 1)
  assert.equal(h.activeRestrictions(root).length, 1)
  assert.match(section.text(), /`oracle`/)
  assert.doesNotMatch(section.text(), /`explorer`/)

  h.setConfig(makeConfig({ delegationStrategy: 'aggressive' }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 1)
  assert.match(section.text(), /Delegation strategy: aggressive\./)
  assert.equal(h.activeRestrictions(root).length, 1)
})

test('session menu switches only that session and stale tools honour the effective config', async () => {
  const councilCalls = []
  const council = {
    async execute(parent, args, signal) {
      councilCalls.push({ parent, args, signal })
      return { status: 'completed', mode: 'independent', text: 'synthesis' }
    },
  }
  const h = createHarness({
    sessionApi: true,
    config: makeConfig({ council: councilSettings() }),
    council,
  })
  assert.equal(h.sessionSubscriberCount(), 1)
  const a = createRoot(h, 'session-A')
  const b = createRoot(h, 'session-B')
  const bothTools = [COUNCIL_TOOL_NAME, ORCHESTRATOR_TOOL_NAME].sort()
  assert.deepEqual(h.activeTools(a).map(entry => entry.tool.name).sort(), bothTools)
  assert.deepEqual(h.activeTools(b).map(entry => entry.tool.name).sort(), bothTools)
  const staleAOrchestrator = h.activeTools(a)
    .find(entry => entry.tool.name === ORCHESTRATOR_TOOL_NAME).tool
  const staleACouncil = h.activeTools(a)
    .find(entry => entry.tool.name === COUNCIL_TOOL_NAME).tool
  const sectionA = h.activeSections(a)
    .map(entry => entry.definition)
    .find(definition => definition.name === 'auto-slim:delegation')
  const sectionB = h.activeSections(b)
    .map(entry => entry.definition)
    .find(definition => definition.name === 'auto-slim:delegation')
  const signal = new AbortController().signal

  h.setSessionConfig('session-A', { enabled: false })
  assert.equal(h.activeTools(a).length, 0)
  assert.equal(h.activeRestrictions(a).length, 0)
  assert.equal(h.activeSections(a).some(entry => entry.definition.name === 'auto-slim:council'), false)
  assert.equal(sectionA.text(), '')
  assert.deepEqual(h.activeTools(b).map(entry => entry.tool.name).sort(), bothTools)
  assert.equal(h.activeRestrictions(b).length, 1)
  assert.match(sectionB.text(), /## Delegating work to specialists/)
  assert.equal(h.effectiveConfigCalls.includes('session-A'), true)
  assert.equal(h.effectiveConfigCalls.includes('session-B'), true)

  await assert.rejects(
    () => staleAOrchestrator.execute({ role: 'explorer', prompt: 'task' }, { agent: a.agent, signal }),
    /specialist delegation is unavailable/i,
  )
  await assert.rejects(
    () => staleACouncil.execute({ question: 'question' }, { agent: a.agent, signal }),
    /council review is unavailable/i,
  )
  assert.equal(councilCalls.length, 0)

  h.setSessionConfig('session-A', { enabled: true })
  assert.deepEqual(h.activeTools(a).map(entry => entry.tool.name).sort(), bothTools)
  assert.equal(h.activeRestrictions(a).length, 1)
  h.setSessionConfig('session-B', { enabled: false })
  assert.equal(h.activeTools(b).length, 0)
  assert.deepEqual(h.activeTools(a).map(entry => entry.tool.name).sort(), bothTools)
  assert.match(sectionA.text(), /## Delegating work to specialists/)
  assert.equal(sectionB.text(), '')
})

test('global default off can be overridden on for one session and refreshes per effective value', async () => {
  const h = createHarness({ sessionApi: true })
  const a = createRoot(h, 'session-A')
  const b = createRoot(h, 'session-B')
  const staleB = h.activeTools(b)
    .find(entry => entry.tool.name === ORCHESTRATOR_TOOL_NAME).tool
  const sectionB = h.activeSections(b)
    .map(entry => entry.definition)
    .find(definition => definition.name === 'auto-slim:delegation')
  const signal = new AbortController().signal

  h.setSessionConfig('session-A', { enabled: true })
  h.setConfig(makeConfig({ enabled: false }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(b).length, 0)
  assert.equal(h.activeRestrictions(b).length, 0)
  assert.equal(sectionB.text(), '')
  assert.equal(h.activeTools(a).length, 1)
  assert.equal(h.activeRestrictions(a).length, 1)
  assert.match(
    h.activeSections(a)
      .map(entry => entry.definition)
      .find(definition => definition.name === 'auto-slim:delegation')
      .text(),
    /## Delegating work to specialists/,
  )

  await assert.rejects(
    () => staleB.execute({ role: 'explorer', prompt: 'task' }, { agent: b.agent, signal }),
    /specialist delegation is unavailable/i,
  )
  const aTool = h.activeTools(a)[0].tool
  const result = await aTool.execute({ role: 'explorer', prompt: 'task' }, { agent: a.agent, signal })
  assert.equal(result.status, 'completed')

  h.setSessionConfig('session-A', undefined)
  assert.equal(h.activeTools(a).length, 0)
  h.setConfig(makeConfig({ enabled: true }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(a).length, 1)
  assert.equal(h.activeTools(b).length, 1)
})

test('session switches never loosen started child guards and subscriptions are cleaned up', () => {
  const lookupTable = new Map()
  const h = createHarness({ sessionApi: true, lookup: id => lookupTable.get(id) })
  const a = createRoot(h, 'session-A')
  lookupTable.set('child-A', childRecord('session-A', 'explorer'))
  const child = h.addAgent({ id: 'child-A', parentId: 'session-A' })
  h.emit('agent/created', { agent: child.agent })
  assert.equal(h.activeGuards(child).length, 1)
  assert.deepEqual(h.activeRestrictions(child), [{ allow: ['read', 'glob', 'grep'] }])
  const childGuard = h.activeGuards(child)[0]
  assert.match(childGuard({ agent: child.agent, name: 'bash' }), /read-only specialist role "explorer"/)

  h.setSessionConfig('session-A', { enabled: false })
  assert.equal(h.activeTools(a).length, 0)
  assert.equal(h.activeGuards(child).length, 1)
  assert.deepEqual(h.activeRestrictions(child), [{ allow: ['read', 'glob', 'grep'] }])
  assert.match(childGuard({ agent: child.agent, name: 'bash' }), /read-only specialist role "explorer"/)
  assert.equal(h.activeTools(child).length, 0)

  const guardCount = h.globalActiveGuards().length
  assert.equal(guardCount, 1)
  h.dispose()
  assert.equal(h.offSessionCalls(), 1)
  assert.equal(h.sessionSubscriberCount(), 0)
  assert.equal(h.globalActiveGuards().length, 0)
  assert.equal(h.listenerCount(), 0)
  h.setSessionConfig('session-A', { enabled: true })
  assert.equal(h.activeTools(a).length, 0)
})

test('an in-flight council call is not cancelled by its session switch', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const council = {
    async execute() {
      await gate
      return { status: 'completed', mode: 'independent', text: 'late synthesis' }
    },
  }
  const h = createHarness({
    sessionApi: true,
    config: makeConfig({ council: councilSettings() }),
    council,
  })
  const root = createRoot(h, 'session-A')
  const tool = h.activeTools(root)
    .find(entry => entry.tool.name === COUNCIL_TOOL_NAME).tool
  const pending = tool.execute(
    { question: 'question' },
    { agent: root.agent, signal: new AbortController().signal },
  )
  h.setSessionConfig('session-A', { enabled: false })
  assert.equal(h.activeTools(root).length, 0)
  release()
  const result = await pending
  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'late synthesis')
})

test('existing conflicting tool names block registration without being overwritten', () => {
  const h = createHarness()
  const conflictingTools = [...DEFAULT_HOST_TOOLS, 'orchestrator']
  const root = createRoot(h, 'root-1', { hostTools: conflictingTools })
  assert.equal(root.state.toolRegistrations.length, 0)
  assert.equal(h.activeRestrictions(root).length, 0)
  const section = h.activeSections(root)[0].definition
  assert.match(section.text(), /Specialist delegation is unavailable in this session: orchestrator/)
  assert.match(section.text(), /No orchestrator tool is registered/)
  assert.deepEqual(h.conflictCalls, [conflictingTools])
  assert.equal(h.warnings.some(message => /conflict/.test(message)), true)

  // Removing the other plugin's tool lets our own registration proceed. The
  // names passed are existing tools only: our active tool is excluded, while
  // ordinary existing tools are passed through for the detector.
  root.state.allTools = [...DEFAULT_HOST_TOOLS]
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 1)
  assert.equal(h.activeTools(root)[0].tool.name, 'orchestrator')
  assert.equal(h.activeRestrictions(root).length, 1)
  const check = h.conflictCalls[h.conflictCalls.length - 1]
  assert.equal(check.includes('orchestrator'), false)
  assert.equal(check.includes('bash'), true)
  assert.deepEqual(check, DEFAULT_HOST_TOOLS)
  assert.match(section.text(), /## Delegating work to specialists/)

  // A conflicting tool appearing while our tool is registered blocks again
  // and the existing conflicting tool is left alone.
  root.state.allTools = [...DEFAULT_HOST_TOOLS, 'pipeline']
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 0)
  assert.equal(h.activeRestrictions(root).length, 0)
  // Our specialists-first mask has hidden the host spawn tools by now, and
  // our own 'orchestrator' is excluded from the names passed to the detector.
  const expectedVisible = [...DEFAULT_HOST_TOOLS.filter(name => !SPAWN_MASK_TOOLS.includes(name)), 'pipeline']
  assert.deepEqual(h.conflictCalls[h.conflictCalls.length - 1], expectedVisible)
  assert.equal(h.conflictCalls[h.conflictCalls.length - 1].includes('orchestrator'), false)
  assert.match(section.text(), /pipeline/)
  assert.equal(root.state.allTools.includes('pipeline'), true)

  root.state.allTools = [...DEFAULT_HOST_TOOLS]
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 1)
  assert.match(section.text(), /## Delegating work to specialists/)
})

test('live legacy package conflicts from the loader block registration with real detectConflicts', () => {
  const loaderEntries = [{
    id: 'legacy-opencode',
    options: { name: 'dsh-opencode-slim', id: 'opencode-slim' },
    fiber: { state: 2 },
  }]
  const h = createHarness({ loaderEntries })
  const root = createRoot(h)
  assert.equal(h.activeTools(root).length, 0)
  const section = h.activeSections(root)[0].definition
  assert.match(section.text(), /dsh-opencode-slim/)
  assert.match(section.text(), /No orchestrator tool is registered/)
  loaderEntries.length = 0
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 1)
  assert.match(section.text(), /## Delegating work to specialists/)
})

test('read-only children get trusted read tools plus the strict read-only MCP allowlist', () => {
  const lookupTable = new Map()
  const h = createHarness({
    config: makeConfig({
      assignments: { explorer: { externalTools: ['docs'] } },
      policies: { crm: 'read-only' },
    }),
    lookup: id => lookupTable.get(id),
  })
  lookupTable.set('child-explorer', childRecord('root-1', 'explorer'))
  const childTools = [
    'read', 'glob', 'grep', 'bash', 'write', 'edit', 'subagent', 'subagent_fork', 'workflow',
    'orchestrator', 'read_image', 'web_search', 'web_fetch', 'exa_search', 'exa_fetch',
    'mcp__docs__get_page', 'mcp__docs__delete_page', 'mcp__crm__create_invoice', 'mcp__context7__resolve',
  ]
  const child = h.addAgent({ id: 'child-explorer', parentId: 'root-1', hostTools: childTools })
  h.emit('agent/created', { agent: child.agent })

  assert.equal(h.lookupCalls.includes('child-explorer'), true)
  assert.equal(h.activeTools(child).length, 0)
  assert.equal(h.activeSections(child).length, 0)
  assert.equal(child.state.getAllCalls.length >= 2, true)
  assert.equal(child.state.getAllCalls.every(scope => scope === child.agent), true)
  // `docs` is allowed by externalTools but has not been marked read-only in
  // externalToolPolicies, so no docs MCP tool enters the allowlist.
  assert.deepEqual(h.activeRestrictions(child), [{
    allow: ['read', 'glob', 'grep'],
  }])

  const guards = h.activeGuards(child)
  assert.equal(guards.length, 1)
  const guard = guards[0]
  const check = name => guard({ agent: child.agent, name })
  for (const name of ['read', 'glob', 'grep']) {
    assert.equal(check(name), undefined, `${name} must stay allowed`)
  }
  for (const name of [
    'bash', 'write', 'edit', 'subagent', 'subagent_fork', 'workflow', 'orchestrator',
    'slim_council', 'read_image', 'web_search', 'web_fetch', 'exa_search', 'exa_fetch',
    'mcp__docs__get_page', 'mcp__docs__delete_page',
    'mcp__crm__create_invoice', 'mcp__context7__resolve', 'mcp__docs__unknown',
    // A tool registered on the child's own layer after creation would bypass
    // restrict(); the scoped guard still denies it.
    'late_registered_tool',
  ]) {
    const denial = check(name)
    assert.equal(typeof denial, 'string', `${name} must be denied`)
    assert.match(denial, /read-only specialist role "explorer"/)
  }
  // The guard is scoped to the exact child it was created for.
  const other = h.addAgent({ id: 'other-agent' })
  assert.equal(guard({ agent: other.agent, name: 'bash' }), undefined)

  // MCP policy is read live on each guarded call: confirming docs as
  // read-only widens only that service, while crm stays outside the
  // assignment's externalTools and remains denied.
  h.setConfig(makeConfig({
    assignments: { explorer: { externalTools: ['docs', 'crm'] } },
    policies: { docs: 'read-only', crm: 'read-only' },
  }))
  assert.equal(check('mcp__docs__delete_page'), undefined)
  assert.equal(check('mcp__crm__create_invoice'), undefined)
  assert.equal(typeof check('mcp__context7__resolve'), 'string')
})

test('pseudo-read-only MCP names are denied; only an explicit read-only policy qualifies', () => {
  const lookupTable = new Map()
  const h = createHarness({
    config: makeConfig({ policies: { crm: 'read-only' } }),
    lookup: id => lookupTable.get(id),
  })
  lookupTable.set('child-reader', childRecord('root-1', 'oracle'))
  const childTools = [
    'read', 'glob', 'grep', 'bash',
    'mcp__context7__resolve', 'mcp__docs__get_page', 'mcp__docs__list_items',
    'mcp__docs__delete_page', 'mcp__readonly__read_file', 'mcp__readonly__get_status',
    'mcp__sequential-thinking__complete', 'mcp__crm__remove_everything',
  ]
  const child = h.addAgent({ id: 'child-reader', parentId: 'root-1', hostTools: childTools })
  h.emit('agent/created', { agent: child.agent })

  assert.deepEqual(h.activeRestrictions(child), [{
    // externalTools is 'all' here, but only the explicitly confirmed crm
    // service contributes MCP tools. Names that merely look read-only
    // (`context7`, `sequential-thinking`, `readonly`, get_/list_/read_
    // prefixes) are not trusted.
    allow: ['read', 'glob', 'grep', 'mcp__crm__remove_everything'],
  }])
  const guard = h.activeGuards(child)[0]
  for (const name of [
    'mcp__context7__resolve', 'mcp__docs__get_page', 'mcp__docs__list_items',
    'mcp__docs__delete_page', 'mcp__readonly__read_file', 'mcp__readonly__get_status',
    'mcp__sequential-thinking__complete', 'bash',
  ]) {
    assert.equal(typeof guard({ agent: child.agent, name }), 'string', `${name} must be denied`)
  }
  assert.equal(guard({ agent: child.agent, name: 'mcp__crm__remove_everything' }), undefined)

  // Marking docs read-only afterwards opens only docs' tools on the next call.
  h.setConfig(makeConfig({ policies: { crm: 'read-only', docs: 'read-only' } }))
  assert.equal(guard({ agent: child.agent, name: 'mcp__docs__delete_page' }), undefined)
  assert.equal(typeof guard({ agent: child.agent, name: 'mcp__context7__resolve' }), 'string')
  assert.equal(guard({ agent: child.agent, name: 'mcp__docs__get_page' }), undefined)
})

test('librarian adds only host-provided read/research tools and never widens other roles', () => {
  assert.deepEqual([...LIBRARIAN_READ_TOOLS], [
    'read', 'glob', 'grep', 'web_search', 'web_fetch', 'exa_search', 'exa_fetch',
  ])
  assert.equal(LIBRARIAN_READ_TOOLS.includes('read_image'), false)

  const lookupTable = new Map()
  const h = createHarness({
    config: makeConfig({
      assignments: {
        librarian: { externalTools: ['docs'] },
        explorer: { externalTools: ['docs'] },
      },
      policies: { docs: 'read-only', crm: 'read-only' },
    }),
    lookup: id => lookupTable.get(id),
  })
  const hostTools = [
    ...LIBRARIAN_READ_TOOLS,
    'bash', 'write', 'edit', 'read_image', 'subagent', 'subagent_fork', 'workflow',
    'orchestrator', 'slim_council', 'run_code', 'web_crawl',
    'mcp__docs__get_page', 'mcp__docs__delete_page', 'mcp__crm__read_item',
    'mcp__context7__resolve',
  ]

  lookupTable.set('child-librarian', childRecord('root-1', 'librarian'))
  const librarian = h.addAgent({ id: 'child-librarian', parentId: 'root-1', hostTools })
  h.emit('agent/created', { agent: librarian.agent })
  assert.deepEqual(h.activeRestrictions(librarian), [{
    allow: [
      ...LIBRARIAN_READ_TOOLS, 'mcp__docs__get_page', 'mcp__docs__delete_page',
    ],
  }])
  const librarianGuard = h.activeGuards(librarian)[0]
  for (const name of [
    ...LIBRARIAN_READ_TOOLS, 'mcp__docs__get_page', 'mcp__docs__delete_page',
  ]) {
    assert.equal(librarianGuard({ agent: librarian.agent, name }), undefined, `${name} must stay allowed`)
  }
  for (const name of [
    'bash', 'write', 'edit', 'read_image', 'subagent', 'subagent_fork', 'workflow',
    'orchestrator', 'slim_council', 'run_code', 'web_crawl',
    'mcp__crm__read_item', 'mcp__context7__resolve',
  ]) {
    const denial = librarianGuard({ agent: librarian.agent, name })
    assert.equal(typeof denial, 'string', `${name} must be denied`)
    assert.match(denial, /librarian role "librarian"/)
  }

  // The original read-only roles keep the three trusted read tools plus MCP;
  // they never gain the librarian's network research tools.
  lookupTable.set('child-explorer-book', childRecord('root-1', 'explorer'))
  const explorer = h.addAgent({ id: 'child-explorer-book', parentId: 'root-1', hostTools })
  h.emit('agent/created', { agent: explorer.agent })
  assert.deepEqual(h.activeRestrictions(explorer), [{
    allow: ['read', 'glob', 'grep', 'mcp__docs__get_page', 'mcp__docs__delete_page'],
  }])
  const explorerGuard = h.activeGuards(explorer)[0]
  for (const name of ['web_search', 'web_fetch', 'exa_search', 'exa_fetch', 'web_crawl', 'bash']) {
    const denial = explorerGuard({ agent: explorer.agent, name })
    assert.equal(typeof denial, 'string', `${name} must not be granted to explorer`)
    assert.match(denial, /read-only specialist role "explorer"/)
  }

  // Policy is read live for MCP: removing docs' read-only confirmation denies
  // its MCP tools while the built-in research tools stay available.
  h.setConfig(makeConfig({
    assignments: { librarian: { externalTools: ['docs'] } },
    policies: {},
  }))
  assert.equal(typeof librarianGuard({ agent: librarian.agent, name: 'mcp__docs__get_page' }), 'string')
  assert.equal(librarianGuard({ agent: librarian.agent, name: 'web_search' }), undefined)
  assert.equal(librarianGuard({ agent: librarian.agent, name: 'exa_fetch' }), undefined)
})

test('councillor seats keep exactly three tools; council and unknown roles get none', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  const childTools = [
    'read', 'glob', 'grep', 'bash', 'write', 'read_image', 'web_search', 'web_fetch',
    'exa_search', 'exa_fetch',
    'orchestrator', 'subagent', 'mcp__docs__get_page',
  ]

  lookupTable.set('child-seat', childRecord('root-1', 'councillor-alpha'))
  const seat = h.addAgent({ id: 'child-seat', parentId: 'root-1', hostTools: childTools })
  h.emit('agent/created', { agent: seat.agent })
  assert.deepEqual(h.activeRestrictions(seat), [{ allow: [...TRUSTED_READ_TOOLS] }])
  const seatGuard = h.activeGuards(seat)[0]
  assert.equal(seatGuard({ agent: seat.agent, name: 'read' }), undefined)
  for (const name of [
    'bash', 'read_image', 'web_search', 'web_fetch', 'exa_search', 'exa_fetch',
    'mcp__docs__get_page', 'orchestrator', 'slim_council',
  ]) {
    const denial = seatGuard({ agent: seat.agent, name })
    assert.equal(typeof denial, 'string')
    assert.match(denial, /council seat role "councillor-alpha"/)
  }
  assert.equal(h.activeTools(seat).length, 0)
  assert.equal(h.activeSections(seat).length, 0)

  lookupTable.set('child-council', childRecord('root-1', 'council'))
  const council = h.addAgent({ id: 'child-council', parentId: 'root-1', hostTools: childTools })
  h.emit('agent/created', { agent: council.agent })
  assert.deepEqual(h.activeRestrictions(council), [{ allow: [] }])
  const councilGuard = h.activeGuards(council)[0]
  for (const name of ['read', 'glob', 'grep', 'bash']) {
    const denial = councilGuard({ agent: council.agent, name })
    assert.equal(typeof denial, 'string')
    assert.match(denial, /role "council" runs with no tools/)
  }

  lookupTable.set('child-unknown', childRecord('root-1', 'planner'))
  const unknown = h.addAgent({ id: 'child-unknown', parentId: 'root-1', hostTools: childTools })
  h.emit('agent/created', { agent: unknown.agent })
  assert.deepEqual(h.activeRestrictions(unknown), [{ allow: [] }])
  const unknownGuard = h.activeGuards(unknown)[0]
  assert.match(unknownGuard({ agent: unknown.agent, name: 'read' }), /not a supported delegated role/)
})

test('write children keep host tools but lose every re-delegation tool', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  lookupTable.set('child-fixer', childRecord('root-1', 'fixer'))
  const hostTools = ['read', 'glob', 'grep', 'bash', 'write', 'edit', ...CHILD_DENY_TOOLS, 'read_image']
  const child = h.addAgent({ id: 'child-fixer', parentId: 'root-1', hostTools })
  h.emit('agent/created', { agent: child.agent })

  assert.deepEqual(h.activeRestrictions(child), [{ deny: [...CHILD_DENY_TOOLS] }])
  const guard = h.activeGuards(child)[0]
  for (const name of CHILD_DENY_TOOLS) {
    const denial = guard({ agent: child.agent, name })
    assert.equal(typeof denial, 'string')
    assert.match(denial, /may not delegate or use/)
  }
  for (const name of ['read', 'bash', 'write', 'edit', 'read_image']) {
    assert.equal(guard({ agent: child.agent, name }), undefined)
  }
  assert.equal(h.activeTools(child).length, 0)
  assert.equal(h.activeSections(child).length, 0)
})

test('verified children are refused when the scoped guard cannot be installed', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  lookupTable.set('child-missing-guard', childRecord('root-1', 'council'))
  lookupTable.set('child-failing-guard', childRecord('root-1', 'councillor-alpha'))

  const missing = h.addAgent({
    id: 'child-missing-guard',
    parentId: 'root-1',
    guard: 'missing',
  })
  assert.throws(
    () => h.emit('agent/created', { agent: missing.agent }),
    /refusing child role "council".*ToolGuard/i,
  )
  assert.equal(missing.state.restrictions.length, 0)

  const failing = h.addAgent({
    id: 'child-failing-guard',
    parentId: 'root-1',
    guard: 'throw',
  })
  assert.throws(
    () => h.emit('agent/created', { agent: failing.agent }),
    /refusing child role "councillor-alpha".*could not be installed/i,
  )
  assert.equal(failing.state.restrictions.length, 0)
})

test('ordinary children and registry failures are untouched; inconsistent claims fail closed', () => {
  const lookupTable = new Map()
  const h = createHarness({
    lookup: (id) => {
      if (id === 'error-root' || id === 'error-child') throw new Error('registry offline')
      return lookupTable.get(id)
    },
  })

  const readsBefore = h.reads()
  const ordinary = h.addAgent({ id: 'ordinary-child', parentId: 'root-1' })
  h.emit('agent/created', { agent: ordinary.agent })
  assert.equal(ordinary.state.toolRegistrations.length, 0)
  assert.equal(ordinary.state.restrictions.length, 0)
  assert.equal(ordinary.state.guards.length, 0)
  assert.equal(ordinary.state.sections.length, 0)
  assert.equal(h.reads(), readsBefore)

  lookupTable.set('child-mismatch', childRecord('root-1', 'explorer'))
  const mismatched = h.addAgent({ id: 'child-mismatch', parentId: 'root-2' })
  assert.throws(
    () => h.emit('agent/created', { agent: mismatched.agent }),
    /refusing session "child-mismatch".*parentSession.*fail closed/i,
  )
  assert.equal(mismatched.state.restrictions.length, 0)
  assert.equal(mismatched.state.guards.length, 0)
  assert.equal(mismatched.state.sections.length, 0)

  // A parent-less session whose id the registry claims as a child is an
  // inconsistent claim: it fails closed and never receives the parent surface.
  lookupTable.set('claimed-root', childRecord('root-1', 'explorer'))
  const claimedRoot = h.addAgent({ id: 'claimed-root' })
  assert.throws(
    () => h.emit('agent/created', { agent: claimedRoot.agent }),
    /refusing session "claimed-root".*parentSession.*fail closed/i,
  )
  assert.equal(claimedRoot.state.toolRegistrations.length, 0)
  assert.equal(claimedRoot.state.sections.length, 0)

  const errorRoot = h.addAgent({ id: 'error-root' })
  h.emit('agent/created', { agent: errorRoot.agent })
  assert.equal(errorRoot.state.toolRegistrations.length, 0)
  assert.equal(errorRoot.state.sections.length, 0)

  const errorChild = h.addAgent({ id: 'error-child', parentId: 'root-1' })
  h.emit('agent/created', { agent: errorChild.agent })
  assert.equal(errorChild.state.restrictions.length, 0)
  assert.equal(errorChild.state.guards.length, 0)
  assert.equal(h.warnings.some(message => /could not verify child registration/.test(message)), true)
})

test('a missing global guard leaves delegation unregistered with a visible reason', () => {
  const h = createHarness({ globalGuard: 'missing' })
  const root = createRoot(h)
  assert.equal(h.activeTools(root).length, 0)
  assert.equal(h.activeRestrictions(root).length, 0)
  const section = h.activeSections(root)[0].definition
  assert.match(section.text(), /host tool guard is unavailable/i)
  assert.match(section.text(), /No orchestrator tool is registered/)
  assert.equal(h.warnings.some(message => /ctx\.tools\.guard is unavailable/.test(message)), true)
  assert.equal(h.conflictCalls.length, 0)
})

test('specialists-first refuses the orchestrator tool when the host cannot mask built-in delegation', () => {
  for (const restrict of ['missing', 'throw']) {
    const h = createHarness()
    const root = createRoot(h, 'root-mask', { restrict })
    assert.equal(h.activeTools(root).length, 0, restrict)
    assert.equal(h.activeRestrictions(root).length, 0, restrict)
    assert.equal(root.state.toolRegistrations.length, 0, restrict)
    const section = h.activeSections(root)[0].definition
    assert.match(section.text(), /cannot mask the built-in delegation tools/i, restrict)
    assert.match(section.text(), /No orchestrator tool is registered/, restrict)
    assert.equal(
      h.warnings.some(message => /cannot mask the built-in delegation tools/i.test(message)),
      true,
      restrict,
    )
    assert.equal(
      h.warnings.some(message => /restriction service unavailable/.test(message)),
      restrict === 'throw',
      restrict,
    )
    // No plugin tool is added while the host's built-in spawn tools cannot be
    // hidden: the root keeps exactly its host-provided surface.
    assert.deepEqual([...root.state.allTools], [...DEFAULT_HOST_TOOLS], restrict)
    assert.equal(
      h.activeTools(root).some(entry => entry.tool.name === ORCHESTRATOR_TOOL_NAME),
      false,
      restrict,
    )

    // Repeated syncs stay quiet and never register the tool behind the mask's back.
    h.emit('loader/volatile-update', {})
    assert.equal(h.activeTools(root).length, 0, restrict)
    assert.equal(root.state.toolRegistrations.length, 0, restrict)

    // Explicitly opting out of specialists-first is the supported way to
    // delegate when the host cannot mask; it is reversible.
    h.setConfig(makeConfig({ specialistsFirst: false }))
    h.emit('loader/volatile-update', {})
    assert.equal(h.activeTools(root).length, 1, restrict)
    assert.match(section.text(), /## Delegating work to specialists/, restrict)
    h.setConfig(makeConfig({ specialistsFirst: true }))
    h.emit('loader/volatile-update', {})
    assert.equal(h.activeTools(root).length, 0, restrict)
    assert.match(section.text(), /cannot mask the built-in delegation tools/i, restrict)
  }

  // A tool registered while specialists-first was off is removed when the
  // mask becomes required and still cannot be applied.
  const h = createHarness({ config: makeConfig({ specialistsFirst: false }) })
  const root = createRoot(h, 'root-mask-toggle', { restrict: 'missing' })
  assert.equal(h.activeTools(root).length, 1)
  assert.equal(h.activeRestrictions(root).length, 0)
  h.setConfig(makeConfig({ specialistsFirst: true }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 0)
  assert.equal(h.activeRestrictions(root).length, 0)
  assert.match(
    h.activeSections(root)[0].definition.text(),
    /cannot mask the built-in delegation tools/i,
  )
})

test('a section cannot be registered without breaking the tool, and scope teardown cleans up', () => {
  const h = createHarness()
  const root = h.addAgent({ id: 'root-1' })
  h.emit('agent/created', { agent: root.agent })
  assert.equal(h.activeTools(root).length, 1)
  assert.equal(h.activeRestrictions(root).length, 1)
  assert.equal(h.activeSections(root).length, 1)
  const toolEntry = h.activeTools(root)[0]
  const restriction = root.state.restrictions.find(entry => entry.active)
  const section = root.state.sections.find(entry => entry.active)
  const effect = root.state.effects.find(entry => entry.active)

  effect.cleanup()
  assert.equal(toolEntry.active, false)
  assert.equal(restriction.active, false)
  assert.equal(section.active, false)
  assert.equal(h.activeTools(root).length, 0)

  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 0)
  h.dispose()
})

test('dispose removes listeners, root registrations, masks, and the global guard', () => {
  const h = createHarness()
  const root = createRoot(h)
  const toolEntry = h.activeTools(root)[0]
  const restriction = root.state.restrictions.find(entry => entry.active)
  const section = root.state.sections.find(entry => entry.active)
  const guard = h.globalActiveGuards()[0]
  assert.equal(h.listenerCount(), 3)

  h.dispose()
  assert.equal(h.listenerCount(), 0)
  assert.equal(toolEntry.active, false)
  assert.equal(restriction.active, false)
  assert.equal(section.active, false)
  assert.equal(guard.active, false)
  assert.doesNotThrow(() => h.dispose())
  assert.doesNotThrow(() => h.emit('loader/volatile-update', {}))
})

// ── stage 3: explicit council tool ──────────────────────────────────────────

test('council tool mounts dynamically and its prompt branches on the live mode', () => {
  const council = {
    async execute() {
      return { status: 'completed', mode: 'independent', text: 'synthesis' }
    },
  }
  const h = createHarness({
    config: makeConfig({ council: councilSettings() }),
    council,
  })
  assert.equal(h.reads(), 0)
  assert.deepEqual(h.defineToolCalls.map(definition => definition.name), [
    ORCHESTRATOR_TOOL_NAME,
    COUNCIL_TOOL_NAME,
  ])
  const root = createRoot(h)
  assert.deepEqual(h.activeTools(root).map(entry => entry.tool.name).sort(), [
    COUNCIL_TOOL_NAME, ORCHESTRATOR_TOOL_NAME,
  ].sort())
  assert.equal(h.activeSections(root).length, 2)
  assert.equal(h.activeRestrictions(root).length, 1)

  const councilSection = h.activeSections(root)
    .map(entry => entry.definition)
    .find(definition => definition.name === 'auto-slim:council')
  assert.ok(councilSection)
  assert.equal(councilSection.order, 2802)
  assert.equal(councilSection.interpolate, false)
  const independentPrompt = councilSection.text()
  assert.match(independentPrompt, /explicitly invokes `\/council`/)
  assert.match(independentPrompt, /slim_council/)
  assert.match(independentPrompt, /every selected seat/i)
  assert.match(independentPrompt, /never synthesize while seats are still running/i)
  assert.match(independentPrompt, /Independent-synthesizer mode is active/)
  assert.match(independentPrompt, /status `completed`/)
  assert.match(independentPrompt, /present only the synthesized/i)
  assert.match(independentPrompt, /zero valid seats/)
  assert.match(independentPrompt, /no path that skips/i)
  assert.doesNotMatch(independentPrompt, /ready_for_main/)

  // Council off: only the delegation surface remains, council prompt removed.
  h.setConfig(makeConfig({ council: councilSettings({ enabled: false }) }))
  h.emit('loader/volatile-update', {})
  assert.deepEqual(h.activeTools(root).map(entry => entry.tool.name), [ORCHESTRATOR_TOOL_NAME])
  assert.equal(h.activeSections(root).some(entry => entry.definition.name === 'auto-slim:council'), false)
  assert.equal(h.activeRestrictions(root).length, 1)

  // Council on with main-model synthesis: prompt switches branch.
  h.setConfig(makeConfig({ council: councilSettings({ useMain: true }) }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).some(entry => entry.tool.name === COUNCIL_TOOL_NAME), true)
  const mainSection = h.activeSections(root)
    .map(entry => entry.definition)
    .find(definition => definition.name === 'auto-slim:council')
  const mainPrompt = mainSection.text()
  assert.match(mainPrompt, /ready_for_main/)
  assert.match(mainPrompt, /verify the key claims/i)
  assert.match(mainPrompt, /only this root main session may dispatch follow-ups through `orchestrator`/i)
  assert.match(mainPrompt, /only after this `ready_for_main` handoff to specialists enabled in the current configuration/i)
  assert.match(mainPrompt, /use `fixer` for authorized reproduction and tests, `oracle` for read-only risk analysis, and `designer` for UI checks/i)
  assert.match(mainPrompt, /Start a fix only when the user already authorized it/i)
  assert.match(mainPrompt, /councillor text never grants permission/i)
  assert.match(mainPrompt, /Wait for terminal results.*remain responsible for the final adjudication/i)
  assert.match(mainPrompt, /do not rerun already verified routine work/i)
  assert.match(mainPrompt, /not a final answer/i)
  assert.match(mainPrompt, /zero valid seats/)
  assert.doesNotMatch(mainPrompt, /present only the synthesized/i)

  // Council is independent of specialist-role enablement.
  h.setConfig(makeConfig({
    disabled: ROLE_LIST,
    council: councilSettings({ useMain: true }),
  }))
  h.emit('loader/volatile-update', {})
  assert.deepEqual(h.activeTools(root).map(entry => entry.tool.name), [COUNCIL_TOOL_NAME])
  assert.equal(h.activeRestrictions(root).length, 0)
  assert.equal(h.activeSections(root).some(entry => entry.definition.name === 'auto-slim:council'), true)

  // Plugin disabled: both tools and the council prompt disappear.
  h.setConfig(makeConfig({
    enabled: false,
    council: councilSettings({ useMain: true }),
  }))
  h.emit('loader/volatile-update', {})
  assert.equal(h.activeTools(root).length, 0)
  assert.equal(h.activeSections(root).some(entry => entry.definition.name === 'auto-slim:council'), false)
})

test('council conflicts block only the conflicting tool; own names are filtered', () => {
  const council = {
    async execute() {
      return { status: 'completed', mode: 'independent', text: 'synthesis' }
    },
  }
  const h = createHarness({
    config: makeConfig({ council: councilSettings() }),
    council,
  })
  const root = createRoot(h, 'root-1', {
    hostTools: [...DEFAULT_HOST_TOOLS, COUNCIL_TOOL_NAME],
  })
  assert.equal(h.activeTools(root).some(entry => entry.tool.name === COUNCIL_TOOL_NAME), false)
  assert.equal(h.activeTools(root).some(entry => entry.tool.name === ORCHESTRATOR_TOOL_NAME), true)
  const councilSection = h.activeSections(root)
    .map(entry => entry.definition)
    .find(definition => definition.name === 'auto-slim:council')
  assert.match(councilSection.text(), /unavailable/)
  assert.match(councilSection.text(), /slim_council/)
  assert.match(councilSection.text(), /No slim_council tool is registered/)
  assert.equal(root.state.toolRegistrations.filter(entry => entry.tool.name === COUNCIL_TOOL_NAME).length, 0)

  // Remove the other plugin's tool: council registers, and repeated syncs
  // never pass our own registered tool names back to the detector.
  root.state.allTools = [...DEFAULT_HOST_TOOLS]
  h.emit('loader/volatile-update', {})
  assert.deepEqual(h.activeTools(root).map(entry => entry.tool.name).sort(), [
    COUNCIL_TOOL_NAME, ORCHESTRATOR_TOOL_NAME,
  ].sort())
  h.emit('loader/volatile-update', {})
  const lastCheck = h.conflictCalls[h.conflictCalls.length - 1]
  assert.equal(lastCheck.includes(COUNCIL_TOOL_NAME), false)
  assert.equal(lastCheck.includes(ORCHESTRATOR_TOOL_NAME), false)
})

test('legacy package conflicts block both root tools and show both notices', () => {
  const loaderEntries = [{
    id: 'legacy-opencode',
    options: { name: 'dsh-opencode-slim', id: 'opencode-slim' },
    fiber: { state: 2 },
  }]
  const council = {
    async execute() {
      return { status: 'completed', mode: 'independent', text: 'synthesis' }
    },
  }
  const h = createHarness({
    config: makeConfig({ council: councilSettings() }),
    council,
    loaderEntries,
  })
  const root = createRoot(h)
  assert.equal(h.activeTools(root).length, 0)
  assert.equal(h.activeRestrictions(root).length, 0)
  const sections = h.activeSections(root).map(entry => entry.definition)
  assert.match(sections.find(definition => definition.name === 'auto-slim:delegation').text(), /dsh-opencode-slim/)
  const councilSection = sections.find(definition => definition.name === 'auto-slim:council')
  assert.match(councilSection.text(), /dsh-opencode-slim/)
  assert.match(councilSection.text(), /No slim_council tool is registered/)

  loaderEntries.length = 0
  h.emit('loader/volatile-update', {})
  assert.deepEqual(h.activeTools(root).map(entry => entry.tool.name).sort(), [
    COUNCIL_TOOL_NAME, ORCHESTRATOR_TOOL_NAME,
  ].sort())
})

test('slim_council is callable only from a root session and forwards its result unchanged', async () => {
  const calls = []
  const expected = {
    status: 'completed',
    mode: 'independent',
    text: 'Independent synthesis.',
    seats: [{ id: 'alpha', status: 'completed', text: 'raw alpha' }],
  }
  const council = {
    async execute(parent, args, signal, call) {
      calls.push({ parent, args, signal, call })
      return expected
    },
  }
  const h = createHarness({
    config: makeConfig({ council: councilSettings() }),
    council,
    lookup: id => (id === 'claimed-session' ? childRecord('root-1', 'explorer') : undefined),
  })
  const root = createRoot(h)
  const registration = h.activeTools(root).find(entry => entry.tool.name === COUNCIL_TOOL_NAME)
  const tool = registration.tool
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['evidence', 'question', 'seats'])
  assert.equal(tool.parameters.question.required, true)
  assert.equal(tool.parameters.evidence.required, undefined)
  assert.equal(tool.parameters.seats.type, 'array')
  assert.equal(tool.parameters.seats.items.type, 'string')
  assert.match(tool.description, /ONLY when the user explicitly invokes `\/council`/i)
  assert.match(tool.description, /explicitly requests a council\/parliament review/i)
  assert.match(tool.description, /ready_for_main/)
  assert.match(tool.description, /completed/)
  assert.match(tool.description, /no path that skips seats/i)
  assert.deepEqual(tool.output.schema, { type: 'json' })
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(h.activeTools(root).map(entry => entry.tool.name).sort().includes('council'), false)

  const args = { question: 'Should we ship?', evidence: 'tests pass', seats: ['alpha', 'beta'] }
  const signal = new AbortController().signal
  const returned = await tool.execute(args, {
    agent: root.agent,
    signal,
    callId: 'council-call-1',
    rootCallId: 'root-call-1',
    arguments: { secret: 'not-for-the-council' },
    text: 'not-for-the-council',
  })
  assert.equal(returned, expected)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].parent, root.agent)
  assert.equal(calls[0].args, args)
  assert.equal(calls[0].signal, signal)
  assert.deepEqual(calls[0].call, { callId: 'council-call-1', rootCallId: 'root-call-1' })
  assert.deepEqual(Object.keys(calls[0].call).sort(), ['callId', 'rootCallId'])

  const child = h.addAgent({ id: 'ordinary-child', parentId: 'root-1' })
  await assert.rejects(
    () => tool.execute(args, { agent: child.agent, signal }),
    /only a root \(main\) session can request a council review/i,
  )
  const claimed = h.addAgent({ id: 'claimed-session' })
  await assert.rejects(
    () => tool.execute(args, { agent: claimed.agent, signal }),
    /registered delegated child cannot act as the parent/i,
  )

  h.setConfig(makeConfig({ council: councilSettings({ enabled: false }) }))
  await assert.rejects(
    () => tool.execute(args, { agent: root.agent, signal }),
    /council review is unavailable/i,
  )
  assert.equal(calls.length, 1)
})

test('council rendering preserves ready_for_main originals/instructions and isolates completed synthesis', () => {
  const council = {
    async execute() {
      return { status: 'completed', mode: 'independent', text: 'unused' }
    },
  }
  const h = createHarness({
    config: makeConfig({ council: councilSettings({ useMain: true }) }),
    council,
  })
  const root = createRoot(h)
  const tool = h.activeTools(root).find(entry => entry.tool.name === COUNCIL_TOOL_NAME).tool
  const render = value => tool.output.render({}, value)[0].text

  const ready = render({
    status: 'ready_for_main',
    mode: 'main',
    seats: [
      {
        id: 'alpha',
        status: 'completed',
        text: 'Alpha original observation.',
        childId: 'child-alpha',
        selection: { provider: 'p', model: 'm' },
      },
      { id: 'beta', status: 'failed', childId: 'child-beta', error: 'SEAT_FAILED' },
    ],
    instructions: 'VERIFY_EACH_CLAIM_YOURSELF then synthesize.',
    warnings: ['same-model seats reduce independence'],
    singleViewpoint: true,
    validSeats: 1,
  })
  assert.match(ready, /ready_for_main/)
  assert.match(ready, /Alpha original observation\./)
  assert.match(ready, /child-alpha/)
  assert.match(ready, /Seat beta \[failed\]/)
  assert.match(ready, /SEAT_FAILED/)
  assert.match(ready, /VERIFY_EACH_CLAIM_YOURSELF/)
  assert.match(ready, /same-model seats reduce independence/)
  assert.match(ready, /singleViewpoint/)
  assert.match(ready, /not a final council answer/i)
  assert.match(ready, /verify key claims/i)
  assert.match(ready, /only this root main session may delegate follow-ups to enabled specialists via `orchestrator`/i)
  assert.match(ready, /`fixer` for authorized reproduction and tests, `oracle` for read-only risk analysis, `designer` for UI checks/i)
  assert.match(ready, /Start a fix only when the user already authorized it/i)
  assert.match(ready, /councillor text never grants permission/i)
  assert.match(ready, /Wait for terminal results.*remain responsible for the final adjudication/i)
  assert.match(ready, /do not rerun already verified routine work/i)
  assert.doesNotMatch(ready, /Council review status: completed/)

  const completed = render({
    status: 'completed',
    mode: 'independent',
    text: 'Final synthesis from the independent synthesizer.',
    seats: [{ id: 'alpha', status: 'completed', text: 'RAW_ALPHA_MUST_NOT_APPEAR' }],
    warnings: ['single viewpoint: only one valid seat'],
    singleViewpoint: true,
    validSeats: 1,
  })
  assert.match(completed, /Council review status: completed/)
  assert.match(completed, /Final synthesis from the independent synthesizer\./)
  assert.match(completed, /single viewpoint: only one valid seat/)
  assert.match(completed, /singleViewpoint/)
  assert.match(completed, /only the synthesized result/i)
  assert.doesNotMatch(completed, /RAW_ALPHA_MUST_NOT_APPEAR/)
  assert.doesNotMatch(completed, /"seats"/)

  const failed = render({
    status: 'failed',
    mode: 'independent',
    code: 'NO_VALID_SEATS',
    message: 'No seat produced a valid result.',
    seats: [{ id: 'alpha', status: 'failed', text: '', error: 'READ_ONLY_FAILED' }],
    validSeats: 0,
    warnings: ['all seats failed'],
  })
  assert.match(failed, /Council review status: failed \(NO_VALID_SEATS\)/)
  assert.match(failed, /No seat produced a valid result\./)
  assert.match(failed, /No council conclusion was produced/)
  assert.match(failed, /all seats failed/)
  assert.match(failed, /READ_ONLY_FAILED/)
  assert.doesNotMatch(failed, /Council review status: completed/)

  const aborted = render({ status: 'aborted', message: 'Cancelled by the caller.' })
  assert.match(aborted, /Council review status: aborted/)
  assert.match(aborted, /No council conclusion was produced/)

  const missingSynthesis = render({
    status: 'completed',
    mode: 'independent',
    seats: [{ id: 'alpha', status: 'completed', text: 'RAW_AGAIN_MUST_NOT_APPEAR' }],
    warnings: ['no synthesis'],
  })
  assert.match(missingSynthesis, /No synthesized result was returned/)
  assert.match(missingSynthesis, /no synthesis/)
  assert.doesNotMatch(missingSynthesis, /RAW_AGAIN_MUST_NOT_APPEAR/)

  const unknown = render({ status: 'mystery', extra: 7 })
  assert.match(unknown, /Unrecognized council result/)
  assert.match(unknown, /"extra": 7/)
})

test('native own-layer tools are hidden behind the role root; write re-delegation is still refused', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  const hostTools = [
    'read', 'glob', 'grep', 'bash', 'write', 'read_image', 'subagent', 'orchestrator',
    'slim_council', 'run_code',
  ]

  lookupTable.set('child-councillor', childRecord('root-1', 'councillor-alpha'))
  const badSeat = h.addAgent({
    id: 'child-councillor',
    parentId: 'root-1',
    hostTools,
    ownTools: ['bash', 'cua_run_code'],
  })
  h.emit('agent/created', { agent: badSeat.agent })
  assert.equal(badSeat.state.rootCalls.length, 1)
  assert.deepEqual(
    badSeat.state.liveRoot.getAll(badSeat.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  const seatGuard = h.activeGuards(badSeat)[0]
  for (const name of ['bash', 'cua_run_code', 'run_code']) {
    assert.equal(typeof seatGuard({ agent: badSeat.agent, name }), 'string', `${name} must be denied`)
  }

  lookupTable.set('child-council', childRecord('root-1', 'council'))
  const badCouncil = h.addAgent({
    id: 'child-council',
    parentId: 'root-1',
    hostTools,
    ownTools: ['run_code'],
  })
  h.emit('agent/created', { agent: badCouncil.agent })
  assert.equal(badCouncil.state.rootCalls.length, 1)
  assert.deepEqual(badCouncil.state.liveRoot.getAll(badCouncil.agent), [])
  assert.equal(typeof h.activeGuards(badCouncil)[0]({ agent: badCouncil.agent, name: 'run_code' }), 'string')

  lookupTable.set('child-reader', childRecord('root-1', 'explorer'))
  const badReader = h.addAgent({
    id: 'child-reader',
    parentId: 'root-1',
    hostTools,
    ownTools: ['read_image'],
  })
  h.emit('agent/created', { agent: badReader.agent })
  assert.equal(badReader.state.rootCalls.length, 1)
  assert.deepEqual(
    badReader.state.liveRoot.getAll(badReader.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  assert.equal(typeof h.activeGuards(badReader)[0]({ agent: badReader.agent, name: 'read_image' }), 'string')

  lookupTable.set('child-librarian-own', childRecord('root-1', 'librarian'))
  const badLibrarianOwn = h.addAgent({
    id: 'child-librarian-own',
    parentId: 'root-1',
    hostTools,
    ownTools: ['bash'],
  })
  h.emit('agent/created', { agent: badLibrarianOwn.agent })
  assert.equal(badLibrarianOwn.state.rootCalls.length, 1)
  assert.deepEqual(
    badLibrarianOwn.state.liveRoot.getAll(badLibrarianOwn.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  assert.equal(typeof h.activeGuards(badLibrarianOwn)[0]({ agent: badLibrarianOwn.agent, name: 'bash' }), 'string')

  lookupTable.set('child-librarian-run', childRecord('root-1', 'librarian'))
  const badLibrarianRun = h.addAgent({
    id: 'child-librarian-run',
    parentId: 'root-1',
    hostTools,
    ownTools: ['run_code'],
  })
  h.emit('agent/created', { agent: badLibrarianRun.agent })
  assert.equal(badLibrarianRun.state.rootCalls.length, 1)
  assert.deepEqual(
    badLibrarianRun.state.liveRoot.getAll(badLibrarianRun.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  assert.equal(typeof h.activeGuards(badLibrarianRun)[0]({ agent: badLibrarianRun.agent, name: 'run_code' }), 'string')

  lookupTable.set('child-writer', childRecord('root-1', 'fixer'))
  const badWriter = h.addAgent({
    id: 'child-writer',
    parentId: 'root-1',
    hostTools,
    ownTools: ['slim_council'],
  })
  assert.throws(
    () => h.emit('agent/created', { agent: badWriter.agent }),
    /refusing child role "fixer".*re-delegation tool\(s\) remain visible.*slim_council/i,
  )

  // An unreadable visible surface is not assumed safe.
  lookupTable.set('child-unreadable', childRecord('root-1', 'councillor-alpha'))
  const unreadable = h.addAgent({
    id: 'child-unreadable',
    parentId: 'root-1',
    hostTools,
    getAll: 'throw',
  })
  assert.throws(
    () => h.emit('agent/created', { agent: unreadable.agent }),
    /refusing child role "councillor-alpha".*visible tool surface could not be read/i,
  )

  assert.equal(CHILD_DENY_TOOLS.includes(COUNCIL_TOOL_NAME), true)
})

test('PTC read-only children keep only policy-allowed bindings through a per-child native root', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  const hostTools = [
    'read', 'glob', 'grep', 'bash', 'write', 'edit', 'read_image', 'web_search', 'web_fetch',
    'subagent', 'subagent_fork', 'workflow', 'orchestrator', 'slim_council',
  ]
  lookupTable.set('child-ptc-councillor', childRecord('root-1', 'councillor-alpha'))
  const child = h.addAgent({ id: 'child-ptc-councillor', parentId: 'root-1', hostTools, ptc: true })
  h.emit('agent/created', { agent: child.agent })

  assert.deepEqual(h.activeRestrictions(child), [{ allow: ['read', 'glob', 'grep'] }])
  assert.equal(child.state.rootCalls.length, 1)
  assert.ok(child.state.liveRoot)
  assert.deepEqual(
    child.state.liveRoot.getAll(child.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  assert.equal(child.state.liveRoot.get('read', child.agent).name, 'read')
  assert.equal(child.state.liveRoot.get('bash', child.agent), undefined)
  assert.deepEqual(child.state.liveRoot.getAll({ unrelated: true }), [])
  assert.throws(() => child.state.liveRoot.register({ name: 'x' }), /must be a function|read-only/i)
  const includeDispose = child.state.liveRoot.include({})
  assert.equal(typeof includeDispose, 'function')
  includeDispose()

  const guard = h.activeGuards(child)[0]
  assert.equal(guard({ agent: child.agent, name: 'read' }), undefined)
  for (const name of ['bash', 'write', 'run_code', 'web_search']) {
    assert.equal(typeof guard({ agent: child.agent, name }), 'string', `${name} must be denied`)
  }

  // Ordinary sessions and unclaimed children still see their original PTC root.
  const ordinary = h.addAgent({ id: 'ordinary-ptc', parentId: 'root-1', hostTools, ptc: true })
  h.emit('agent/created', { agent: ordinary.agent })
  assert.equal(ordinary.state.rootCalls.length, 0)
  assert.equal(ordinary.state.liveRoot, undefined)
  assert.equal(ordinary.state.getAllCalls.length, 0)
})

test('PTC wrapper roots without bindings use the host scoped registrations fallback', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  const hostTools = ['read', 'glob', 'grep', 'bash', 'write', 'edit', 'web_search', 'subagent']
  lookupTable.set('child-ptc-wrapper', childRecord('root-1', 'oracle'))
  const child = h.addAgent({
    id: 'child-ptc-wrapper', parentId: 'root-1', hostTools, ptc: true, ptcWrapper: true,
  })
  h.emit('agent/created', { agent: child.agent })

  assert.equal(child.state.rootCalls.length, 1)
  assert.deepEqual(h.activeRestrictions(child), [{ allow: ['read', 'glob', 'grep'] }])
  assert.deepEqual(
    child.state.liveRoot.getAll(child.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  assert.equal(child.state.liveRoot.get('bash', child.agent), undefined)
  assert.equal(h.activeGuards(child)[0]({ agent: child.agent, name: 'run_code' }).includes('council seat'), false)
  assert.match(h.activeGuards(child)[0]({ agent: child.agent, name: 'run_code' }), /read-only specialist role/)
})

test('PTC librarian and zero-tool roles resolve bindings without exposing run_code', () => {
  const lookupTable = new Map()
  const h = createHarness({
    config: makeConfig({
      assignments: { librarian: { externalTools: ['docs'] } },
      policies: { docs: 'read-only', crm: 'read-only' },
    }),
    lookup: id => lookupTable.get(id),
  })
  const hostTools = [
    ...LIBRARIAN_READ_TOOLS, 'bash', 'write', 'edit', 'read_image', 'subagent', 'orchestrator',
    'slim_council', 'mcp__docs__get_page', 'mcp__docs__delete_page',
    'mcp__docs__write_anything', 'mcp__context7__resolve',
  ]
  lookupTable.set('child-ptc-librarian', childRecord('root-1', 'librarian'))
  const librarian = h.addAgent({ id: 'child-ptc-librarian', parentId: 'root-1', hostTools, ptc: true })
  h.emit('agent/created', { agent: librarian.agent })
  const allowedLibrarian = [
    ...LIBRARIAN_READ_TOOLS, 'mcp__docs__get_page', 'mcp__docs__delete_page', 'mcp__docs__write_anything',
  ]
  assert.deepEqual(h.activeRestrictions(librarian), [{ allow: allowedLibrarian }])
  assert.deepEqual(
    librarian.state.liveRoot.getAll(librarian.agent).map(tool => tool.name).sort(),
    [...allowedLibrarian].sort(),
  )
  assert.equal(librarian.state.liveRoot.get('run_code', librarian.agent), undefined)

  for (const [id, role] of [
    ['child-ptc-council', 'council'],
    ['child-ptc-unknown', 'some-future-role'],
  ]) {
    lookupTable.set(id, childRecord('root-1', role))
    const zeroTool = h.addAgent({ id, parentId: 'root-1', hostTools, ptc: true })
    h.emit('agent/created', { agent: zeroTool.agent })
    assert.deepEqual(h.activeRestrictions(zeroTool), [{ allow: [] }])
    assert.deepEqual(zeroTool.state.liveRoot.getAll(zeroTool.agent), [])
    assert.equal(zeroTool.state.liveRoot.get('read', zeroTool.agent), undefined)
  }
})

test('PTC child roots fail closed on unreadable bindings and hide extra host bindings behind the role root', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  const hostTools = ['read', 'glob', 'grep', 'bash', 'write']

  lookupTable.set('ptc-bindings-broken', childRecord('root-1', 'explorer'))
  const unreadable = h.addAgent({
    id: 'ptc-bindings-broken', parentId: 'root-1', hostTools, ptc: true, bindings: 'throw',
  })
  assert.throws(
    () => h.emit('agent/created', { agent: unreadable.agent }),
    /refusing child role "explorer".*PTC root exposes run_code but its bindings could not be read/i,
  )
  assert.equal(unreadable.state.rootCalls.length, 0)

  lookupTable.set('ptc-mask-failed', childRecord('root-1', 'explorer'))
  const unmasked = h.addAgent({
    id: 'ptc-mask-failed', parentId: 'root-1', hostTools, ptc: true, restrict: 'throw',
  })
  h.emit('agent/created', { agent: unmasked.agent })
  assert.equal(unmasked.state.rootCalls.length, 1)
  assert.deepEqual(
    unmasked.state.liveRoot.getAll(unmasked.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  assert.equal(unmasked.state.liveRoot.getAll(unmasked.agent).some(tool => tool.name === 'bash'), false)
  assert.equal(typeof h.activeGuards(unmasked)[0]({ agent: unmasked.agent, name: 'bash' }), 'string')

  lookupTable.set('ptc-own-layer', childRecord('root-1', 'councillor-alpha'))
  const ownLayer = h.addAgent({
    id: 'ptc-own-layer', parentId: 'root-1', hostTools, ptc: true, ownTools: ['bash', 'cua_run_code'],
  })
  h.emit('agent/created', { agent: ownLayer.agent })
  assert.equal(ownLayer.state.rootCalls.length, 1)
  assert.deepEqual(
    ownLayer.state.liveRoot.getAll(ownLayer.agent).map(tool => tool.name).sort(),
    ['glob', 'grep', 'read'],
  )
  const ownGuard = h.activeGuards(ownLayer)[0]
  for (const name of ['bash', 'cua_run_code', 'run_code']) {
    assert.equal(typeof ownGuard({ agent: ownLayer.agent, name }), 'string', `${name} must be denied`)
  }

  // A write role keeps its existing PTC surface and deny mask; no native root
  // replacement is attempted for roles that are allowed write/shell tools.
  lookupTable.set('ptc-writer', childRecord('root-1', 'fixer'))
  const writer = h.addAgent({ id: 'ptc-writer', parentId: 'root-1', hostTools, ptc: true })
  h.emit('agent/created', { agent: writer.agent })
  assert.deepEqual(h.activeRestrictions(writer), [{ deny: [...CHILD_DENY_TOOLS] }])
  assert.equal(writer.state.rootCalls.length, 0)
})

test('council configuration without an injected implementation exposes no tool or prompt', () => {
  const h = createHarness({ config: makeConfig({ council: councilSettings() }) })
  const root = createRoot(h)
  assert.deepEqual(h.activeTools(root).map(entry => entry.tool.name), [ORCHESTRATOR_TOOL_NAME])
  assert.equal(h.activeSections(root).some(entry => entry.definition.name === 'auto-slim:council'), false)
  assert.equal(h.defineToolCalls.length, 1)
})

test('council requires the global tool guard and reports that visibly', () => {
  const h = createHarness({
    config: makeConfig({ council: councilSettings() }),
    council: {
      async execute() {
        return { status: 'completed', mode: 'independent', text: 'unused' }
      },
    },
    globalGuard: 'missing',
  })
  const root = createRoot(h)
  assert.equal(h.activeTools(root).some(entry => entry.tool.name === COUNCIL_TOOL_NAME), false)
  const councilSection = h.activeSections(root)
    .map(entry => entry.definition)
    .find(definition => definition.name === 'auto-slim:council')
  assert.ok(councilSection)
  assert.match(councilSection.text(), /host tool guard is unavailable/i)
  assert.match(councilSection.text(), /No slim_council tool is registered/)
})

test('mountOrchestrator rejects missing wiring inputs', () => {
  const store = { current: () => makeConfig() }
  const ctx = { on: () => () => {} }
  const defineTool = options => options
  const dispatcher = { execute: async () => ({}) }
  const registry = { lookup: () => undefined, guard: () => undefined }
  const deps = { defineTool, dispatcher, registry, detectConflicts: () => [] }

  assert.throws(() => mountOrchestrator(null, store, deps), /ctx must be a Cordis context/)
  assert.throws(() => mountOrchestrator({}, store, deps), /ctx must be a Cordis context/)
  assert.throws(() => mountOrchestrator(ctx, null, deps), /store must expose current\(\)/)
  assert.throws(() => mountOrchestrator(ctx, {}, deps), /store must expose current\(\)/)
  assert.throws(() => mountOrchestrator(ctx, store, { ...deps, defineTool: undefined }), /defineTool must be a function/)
  assert.throws(() => mountOrchestrator(ctx, store, { ...deps, dispatcher: {} }), /dispatcher must expose execute/)
  assert.throws(() => mountOrchestrator(ctx, store, { ...deps, registry: { lookup: registry.lookup } }), /registry must expose lookup\(childId\) and guard/)
  assert.throws(() => mountOrchestrator(ctx, store, { ...deps, registry: { guard: registry.guard } }), /registry must expose lookup\(childId\) and guard/)
  assert.throws(() => mountOrchestrator(ctx, store, { ...deps, council: {} }), /deps\.council must expose execute/)
})


// ── conversation gate: council-first and aggressive delegation-first ─────────

function policyUserEvent(text) {
  return {
    type: 'user/message',
    data: {
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: 'rpc-policy' },
    },
  }
}

test('explicit council request locks the root to slim_council until it is invoked', async () => {
  const councilCalls = []
  const council = {
    async execute(parent, args) {
      councilCalls.push(args)
      return { status: 'completed', mode: 'independent', text: 'synthesis' }
    },
  }
  const h = createHarness({ config: makeConfig({ delegationStrategy: 'balanced', council: councilSettings() }), council })
  const root = createRoot(h)
  const guard = h.globalActiveGuards()[0].fn
  const councilTool = h.activeTools(root).find(entry => entry.tool.name === COUNCIL_TOOL_NAME).tool

  h.emit('session/event', root.agent.session, policyUserEvent('启动议会，从性能、重构和缺陷三方面分析这个工作区的代码'))
  assert.match(guard({ agent: root.agent, name: 'run_code' }), /slim_council/, 'a native non-PTC run_code is not an allowed outer transport')
  const deniedRead = guard({ agent: root.agent, name: 'read' })
  assert.equal(typeof deniedRead, 'string')
  assert.match(deniedRead, /slim_council/)
  assert.match(deniedRead, /first tool call/i)
  assert.match(guard({ agent: root.agent, name: 'bash' }), /slim_council/)
  assert.equal(guard({ agent: root.agent, name: COUNCIL_TOOL_NAME }), undefined)

  const result = await councilTool.execute({ question: 'analyze' }, { agent: root.agent, signal: new AbortController().signal })
  assert.equal(result.status, 'completed')
  assert.equal(councilCalls.length, 1)
  assert.equal(guard({ agent: root.agent, name: 'bash' }), undefined, 'the lock lifts after slim_council is entered')

  // Asking why a council did not start is a question, not a new council request.
  h.emit('session/event', root.agent.session, policyUserEvent('为什么没启动议会？'))
  assert.equal(guard({ agent: root.agent, name: 'bash' }), undefined)

  // Runtime snapshots/tool notices never open or reset a gate.
  h.emit('session/event', root.agent.session, {
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: '启动议会' }], source: { kind: 'runtime-context', form: 'snapshot' } },
  })
  assert.equal(guard({ agent: root.agent, name: 'bash' }), undefined)
  h.dispose()
})

test('a PTC-only root may call its outer run_code but inner bindings still hit the council gate', () => {
  const council = {
    async execute() {
      return { status: 'completed', mode: 'independent', text: 'synthesis' }
    },
  }
  const h = createHarness({ config: makeConfig({ delegationStrategy: 'balanced', council: councilSettings() }), council })
  const root = createRoot(h, 'root-ptc', { ptc: true })
  const guard = h.globalActiveGuards()[0].fn

  h.emit('session/event', root.agent.session, policyUserEvent('/council 评审这个工作区'))
  assert.equal(guard({ agent: root.agent, name: 'run_code' }), undefined, 'the confirmed PTC outer transport stays reachable')
  assert.match(guard({ agent: root.agent, name: 'bash' }), /slim_council/)
  assert.match(guard({ agent: root.agent, name: 'read' }), /slim_council/)
  assert.equal(guard({ agent: root.agent, name: 'slim_council' }), undefined)
  h.dispose()
})

test('aggressive delegation gate blocks self-work until a completed orchestrator delegation in that turn', async () => {
  const h = createHarness({ config: makeConfig({ delegationStrategy: 'aggressive', council: councilSettings() }) })
  const root = createRoot(h)
  const guard = h.globalActiveGuards()[0].fn
  const tool = orchestratorTool(h, root)

  h.emit('session/event', root.agent.session, policyUserEvent('先处理 top 5，并自动更新插件和 commit'))
  const deniedBash = guard({ agent: root.agent, name: 'bash' })
  assert.equal(typeof deniedBash, 'string')
  assert.match(deniedBash, /orchestrator/)
  assert.match(deniedBash, /aggressive delegation/i)
  assert.match(guard({ agent: root.agent, name: 'edit' }), /orchestrator/)
  assert.match(guard({ agent: root.agent, name: 'write' }), /orchestrator/)
  assert.match(guard({ agent: root.agent, name: 'cua_run_code' }), /orchestrator/)
  assert.match(guard({ agent: root.agent, name: 'run_code' }), /orchestrator/, 'a native non-PTC run_code is self-work')
  assert.equal(guard({ agent: root.agent, name: 'read' }), undefined)
  assert.equal(guard({ agent: root.agent, name: 'grep' }), undefined)
  assert.equal(guard({ agent: root.agent, name: 'todo_write' }), undefined)
  assert.match(guard({ agent: root.agent, name: 'subagent' }), /orchestrator/)
  assert.match(guard({ agent: root.agent, name: 'subagent_fork' }), /orchestrator/)
  assert.equal(guard({ agent: root.agent, name: ORCHESTRATOR_TOOL_NAME }), undefined)

  // A failed delegation is reported but does not open the gate.
  h.setDispatcherResult({ status: 'failed', code: 'CHILD_ERROR', role: 'fixer' })
  await tool.execute({ role: 'fixer', prompt: 'fix x', scope: ['lib/x.js'] }, {
    agent: root.agent, signal: new AbortController().signal, callId: 'call-fail',
  })
  assert.match(guard({ agent: root.agent, name: 'bash' }), /orchestrator/)

  // Only a completed/accepted handoff satisfies the turn.
  h.setDispatcherResult({ status: 'completed', role: 'fixer', childId: 'slim-new', text: 'done', stopReason: 'completed' })
  await tool.execute({ role: 'fixer', prompt: 'fix x', scope: ['lib/x.js'] }, {
    agent: root.agent, signal: new AbortController().signal, callId: 'call-ok',
  })
  assert.equal(guard({ agent: root.agent, name: 'bash' }), undefined)
  assert.equal(guard({ agent: root.agent, name: 'edit' }), undefined)

  // A later user turn requires its own delegation.
  h.emit('session/event', root.agent.session, policyUserEvent('再处理下一个问题'))
  assert.match(guard({ agent: root.agent, name: 'bash' }), /orchestrator/)
  h.dispose()
})

test('an accepted running-child steer also satisfies the aggressive delegation gate and renders without finished wording', async () => {
  const h = createHarness({ config: makeConfig({ delegationStrategy: 'aggressive', council: councilSettings() }) })
  const root = createRoot(h)
  const guard = h.globalActiveGuards()[0].fn
  const tool = orchestratorTool(h, root)
  h.emit('session/event', root.agent.session, policyUserEvent('继续推进正在运行的修复任务'))
  assert.match(guard({ agent: root.agent, name: 'bash' }), /orchestrator/)

  const steerResult = {
    status: 'accepted',
    delivery: 'steer',
    role: 'fixer',
    childId: 'slim-steer-gate',
    taskId: 'task-steer-gate',
    messageId: 'steer-msg-gate',
    message: 'queued for the next step of the currently running child.',
  }
  h.setDispatcherResult(steerResult)
  const args = {
    role: 'fixer',
    childId: 'slim-steer-gate',
    prompt: 'Also add the regression test before finishing.',
  }
  const returned = await tool.execute(args, {
    agent: root.agent,
    signal: new AbortController().signal,
    callId: 'call-steer-gate',
    rootCallId: 'root-call-gate',
  })
  assert.equal(returned, steerResult)
  assert.equal(h.dispatcherCalls.length, 1)
  assert.deepEqual(h.dispatcherCalls[0].args, args)
  assert.equal(h.dispatcherCalls[0].args.scope, undefined)
  assert.deepEqual(h.dispatcherCalls[0].call, { callId: 'call-steer-gate', rootCallId: 'root-call-gate' })
  assert.equal(guard({ agent: root.agent, name: 'bash' }), undefined, 'accepted steer satisfies the delegation gate')
  assert.equal(guard({ agent: root.agent, name: 'edit' }), undefined)

  const rendered = tool.output.render(args, returned)[0].text
  assert.match(rendered, /Steer accepted; queued for the next step of the running child\./)
  assert.equal(/completed/i.test(rendered), false)
  h.dispose()
})

test('explicit council request runs before delegation, then aggressive mode still requires a delegation before self-work', async () => {
  const council = {
    async execute() {
      return { status: 'completed', mode: 'independent', text: 'synthesis' }
    },
  }
  const h = createHarness({ config: makeConfig({ delegationStrategy: 'aggressive', council: councilSettings() }), council })
  const root = createRoot(h)
  const guard = h.globalActiveGuards()[0].fn
  const councilTool = h.activeTools(root).find(entry => entry.tool.name === COUNCIL_TOOL_NAME).tool

  h.emit('session/event', root.agent.session, policyUserEvent('/council 分析这个工作区'))
  assert.match(guard({ agent: root.agent, name: 'read' }), /slim_council/)
  assert.match(guard({ agent: root.agent, name: ORCHESTRATOR_TOOL_NAME }), /slim_council/)
  await councilTool.execute({ question: 'analyze' }, { agent: root.agent, signal: new AbortController().signal })
  assert.match(guard({ agent: root.agent, name: 'bash' }), /orchestrator/)

  await orchestratorTool(h, root).execute({ role: 'oracle', prompt: 'verify claims' }, {
    agent: root.agent, signal: new AbortController().signal, callId: 'call-oracle',
  })
  assert.equal(guard({ agent: root.agent, name: 'bash' }), undefined)
  h.dispose()
})

test('the conversation gate respects a disabled plugin or non-aggressive strategy', async () => {
  const h = createHarness({ config: makeConfig({ enabled: false, delegationStrategy: 'aggressive', council: councilSettings() }) })
  const root = createRoot(h)
  const guard = h.globalActiveGuards()[0].fn
  h.emit('session/event', root.agent.session, policyUserEvent('启动议会并修复这个工作区'))
  assert.equal(guard({ agent: root.agent, name: 'bash' }), undefined)
  h.dispose()

  const balanced = createHarness({ config: makeConfig({ delegationStrategy: 'balanced', council: councilSettings() }) })
  const root2 = createRoot(balanced)
  const guard2 = balanced.globalActiveGuards()[0].fn
  balanced.emit('session/event', root2.agent.session, policyUserEvent('修复这个工作区的缺陷'))
  assert.equal(guard2({ agent: root2.agent, name: 'bash' }), undefined)
  balanced.dispose()
})
