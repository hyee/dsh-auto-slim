// Unit tests for the rc.4 orchestrator mount: root tool registration, dynamic
// config reversibility, conflict gating, and delegated-child permission
// isolation. A fake Cordis-like context, fake Agent scopes, a fake config
// store, a fake registry and a fake dispatcher keep this independent of a real
// DSH host or Agent.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHILD_DENY_TOOLS,
  ORCHESTRATOR_TOOL_NAME,
  SPAWN_MASK_TOOLS,
  TRUSTED_READ_TOOLS,
  mountOrchestrator,
} from '../lib/orchestrator.js'
import { detectConflicts as realDetectConflicts } from '../lib/compatibility.js'

const ROLE_LIST = ['explorer', 'oracle', 'designer', 'fixer', 'observer']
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

function createHarness(options = {}) {
  const warnings = []
  const listeners = new Map()
  const globalGuards = []
  const defineToolCalls = []
  const conflictCalls = []
  const dispatcherCalls = []
  const lookupCalls = []
  const storeState = { config: options.config ?? makeConfig(), reads: 0 }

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
    async execute(parent, args, signal) {
      dispatcherCalls.push({ parent, args, signal })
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

  let dispose = mountOrchestrator(ctx, store, { defineTool, dispatcher, registry, detectConflicts })

  let counter = 0
  function addAgent(agentOptions = {}) {
    const id = agentOptions.id ?? `agent-${++counter}`
    const state = {
      allTools: agentOptions.hostTools ?? DEFAULT_HOST_TOOLS,
      getAllCalls: [],
      toolRegistrations: [],
      restrictions: [],
      guards: [],
      sections: [],
      effects: [],
      warnings,
    }
    const agentTools = {
      register(tool) {
        const entry = { tool, active: true }
        state.toolRegistrations.push(entry)
        return () => {
          entry.active = false
        }
      },
      restrict(filter) {
        const entry = { filter, active: true }
        state.restrictions.push(entry)
        return () => {
          entry.active = false
        }
      },
      getAll(scope) {
        state.getAllCalls.push(scope)
        if (agentOptions.getAll === 'throw') throw new Error('no selected root')
        const names = [...state.allTools]
        for (const entry of state.toolRegistrations) {
          if (entry.active && typeof entry.tool?.name === 'string') names.push(entry.tool.name)
        }
        return names.map(name => ({ name }))
      },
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

  function emit(name, payload) {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(payload)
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
    reads: () => storeState.reads,
    setConfig: (next) => {
      storeState.config = next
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
  assert.equal(h.globalActiveGuards()[0].fn, h.registryGuard)
  assert.deepEqual([...h.listeners.keys()].sort(), ['agent/created', 'loader/volatile-update'])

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

  const returned = await tool.execute(args, { agent: root.agent, signal })
  assert.equal(h.dispatcherCalls.length, 1)
  assert.equal(h.dispatcherCalls[0].parent, root.agent)
  assert.equal(h.dispatcherCalls[0].args, args)
  assert.equal(h.dispatcherCalls[0].signal, signal)
  assert.deepEqual(returned, result)

  await assert.rejects(
    () => tool.execute({ ...args, inheritContext: true }, { agent: root.agent, signal }),
    /inheritContext is not supported/,
  )
  assert.equal(h.dispatcherCalls.length, 1)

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
  assert.equal(h.dispatcherCalls.length, 1)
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
  assert.deepEqual(h.conflictCalls[h.conflictCalls.length - 1], [...DEFAULT_HOST_TOOLS, 'pipeline'])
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
    'orchestrator', 'read_image', 'web_fetch',
    'mcp__docs__get_page', 'mcp__docs__delete_page', 'mcp__crm__create_invoice', 'mcp__context7__resolve',
  ]
  const child = h.addAgent({ id: 'child-explorer', parentId: 'root-1', hostTools: childTools })
  h.emit('agent/created', { agent: child.agent })

  assert.equal(h.lookupCalls.includes('child-explorer'), true)
  assert.equal(h.activeTools(child).length, 0)
  assert.equal(h.activeSections(child).length, 0)
  assert.deepEqual(child.state.getAllCalls, [child.agent])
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
    'read_image', 'web_fetch', 'mcp__docs__get_page', 'mcp__docs__delete_page',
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

test('councillor seats keep exactly three tools; council and unknown roles get none', () => {
  const lookupTable = new Map()
  const h = createHarness({ lookup: id => lookupTable.get(id) })
  const childTools = [
    'read', 'glob', 'grep', 'bash', 'write', 'read_image', 'web_fetch',
    'orchestrator', 'subagent', 'mcp__docs__get_page',
  ]

  lookupTable.set('child-seat', childRecord('root-1', 'councillor-alpha'))
  const seat = h.addAgent({ id: 'child-seat', parentId: 'root-1', hostTools: childTools })
  h.emit('agent/created', { agent: seat.agent })
  assert.deepEqual(h.activeRestrictions(seat), [{ allow: [...TRUSTED_READ_TOOLS] }])
  const seatGuard = h.activeGuards(seat)[0]
  assert.equal(seatGuard({ agent: seat.agent, name: 'read' }), undefined)
  for (const name of ['bash', 'read_image', 'mcp__docs__get_page', 'orchestrator']) {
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

test('ordinary children, mismatched records, and registry failures do not touch the session', () => {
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
  h.emit('agent/created', { agent: mismatched.agent })
  assert.equal(mismatched.state.restrictions.length, 0)
  assert.equal(mismatched.state.guards.length, 0)
  assert.equal(mismatched.state.sections.length, 0)

  // A parent-less session whose id the registry claims as a child must not
  // receive the parent surface: a child identity cannot replace the parent.
  lookupTable.set('claimed-root', childRecord('root-1', 'explorer'))
  const claimedRoot = h.addAgent({ id: 'claimed-root' })
  h.emit('agent/created', { agent: claimedRoot.agent })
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
  assert.equal(h.listenerCount(), 2)

  h.dispose()
  assert.equal(h.listenerCount(), 0)
  assert.equal(toolEntry.active, false)
  assert.equal(restriction.active, false)
  assert.equal(section.active, false)
  assert.equal(guard.active, false)
  assert.doesNotThrow(() => h.dispose())
  assert.doesNotThrow(() => h.emit('loader/volatile-update', {}))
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
})
