import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMMUNICATION_MODES,
  COMMUNICATION_ROUTES,
  registerCommunicationContext,
} from '../lib/communication-guidance.js'

const NATIVE_MESSAGE = 'To message other agents, use send_message({ agent: "<agent-name>", message: "..." }).'
const NATIVE_FINISH = 'When you finish, use send_message to send a self-contained result to the agent that delegated you. Message any agent as soon as a finding changes what it should do next; sending a message does not end your turn.'
const NATIVE_LIST = 'Use list_agents({}) to find your collaborator agents and their names.'

function nativeText(names, teams = false) {
  if (names.parent === undefined) {
    return 'You are the root agent. Your name is ' + JSON.stringify(names.self) + '.\n\n'
      + [NATIVE_MESSAGE, NATIVE_LIST].join('\n')
  }
  const identity = 'You are a subagent delegated by agent ' + JSON.stringify(names.parent) + '.\n'
    + 'Your name is ' + JSON.stringify(names.self) + '.\n'
    + 'The root agent of your collaboration tree is ' + JSON.stringify('lead') + '.'
  const lines = teams
    ? [NATIVE_MESSAGE, NATIVE_LIST]
    : [NATIVE_MESSAGE, NATIVE_FINISH, NATIVE_LIST]
  return identity + '\n\n' + lines.join('\n')
}

function identityHeader(names) {
  if (names.parent === undefined) {
    return 'You are the root agent. Your name is ' + JSON.stringify(names.self) + '.'
  }
  return 'You are a subagent delegated by agent ' + JSON.stringify(names.parent) + '.\n'
    + 'Your name is ' + JSON.stringify(names.self) + '.\n'
    + 'The root agent of your collaboration tree is ' + JSON.stringify('lead') + '.'
}

function guidanceOf(text, names) {
  const prefix = identityHeader(names) + '\n\n'
  assert.ok(text.startsWith(prefix), 'identity prefix must be preserved byte-for-byte')
  return text.slice(prefix.length)
}

function assertParentCommon(guidance) {
  assert.ok(guidance.includes('host-native or unowned agents'))
  assert.ok(guidance.includes('subject to the host tools, permissions, and guards'))
  assert.ok(guidance.includes('plugin-owned'))
  assert.ok(guidance.includes('ownership guard blocks send_message'))
  assert.ok(guidance.includes('do not use it for them or guess another direct route'))
  assert.ok(guidance.includes('Use list_agents({}) to find your collaborator agents and their names.'))
  assert.ok(!guidance.includes('When you finish, use send_message'))
}

function assertCompleteArgs(guidance) {
  assert.ok(guidance.includes('childId plus the matching role and prompt'))
  assert.ok(guidance.includes('role and a complete prompt for a new delegation'))
  assert.match(guidance, /scope for a write task/)
  assert.ok(guidance.includes('field and nextAction'))
  assert.ok(guidance.includes('omit unused keys entirely, especially childId and pipeline'))
  assert.ok(guidance.includes('do not resend the same invalid arguments'))
  assert.ok(guidance.includes('or turn an explicit append or continuation into a new delegation'))
  assert.match(guidance, /only \{intent: "cancel", childId, role\}/)
  assert.match(guidance, /pending cancellation is a request, not termination/)
  assert.match(guidance, /Wait for verified settlement; never roll back or re-dispatch cancelled work/)
  assert.ok(guidance.includes('without a new model call using only {intent: "result", taskId}'))
  assert.match(guidance, /offset: nextOffset only when nextOffset is present/)
  assert.match(guidance, /model output limit means no further text was generated/)
  assert.match(guidance, /Running-task snapshots are automatic; do not poll[.] Silence is not a failure/)
  assert.match(guidance, /Do not retry automatically.*verify settlement and lock release.*side effects.*Never bypass permission denial/)
}

function createHost() {
  const globalDefinitions = new Map()
  const layers = new Map()
  const suppressed = new Set()
  const state = {
    orderCalls: [],
    registrations: [],
    disposals: 0,
    namesOfCalls: [],
    warnings: [],
  }
  const namesByAgent = new WeakMap()
  const subagents = {
    namesOf(agent) {
      state.namesOfCalls.push(agent)
      const value = namesByAgent.get(agent)
      if (value instanceof Error) throw value
      return value
    },
  }

  globalDefinitions.set('host:working-directory', {
    name: 'host:working-directory',
    order: 100,
    interpolate: false,
    text: 'Working directory: /workspace/example',
  })
  globalDefinitions.set('subagent:identity', {
    name: 'subagent:identity',
    order: 120,
    required: true,
    interpolate: false,
    text: (input = {}) => {
      const agent = input.agent
      if (agent === undefined) return ''
      try {
        const names = subagents.namesOf(agent)
        return nativeText(names, agent.teams === true)
      } catch {
        return 'Your agent id is ' + JSON.stringify(agent.id)
          + '. Your subagent tree root is unavailable. Continue independent work; subagent discovery and messaging require an active root.'
      }
    },
  })

  function createAgent(options) {
    const label = options.label
    const scope = Symbol(label)
    const layer = new Map()
    layers.set(scope, layer)
    const systemPrompt = {
      getContextOrder(name) {
        state.orderCalls.push({ scope, name })
        return name === 'SUBAGENT_DELEGATION' ? 120 : undefined
      },
      context(definition) {
        state.registrations.push({ scope, definition })
        layer.set(definition.name, definition)
        let active = true
        return () => {
          if (!active) return false
          active = false
          if (layer.get(definition.name) === definition) layer.delete(definition.name)
          state.disposals += 1
          return true
        }
      },
    }
    const agent = {
      id: 'session:' + label,
      session: { id: 'session:' + label },
      teams: options.teams === true,
      scopeKey: scope,
    }
    namesByAgent.set(agent, options.names)
    agent.ctx = {
      logger: { warn(message) { state.warnings.push(String(message)) } },
      systemPrompt,
      subagents,
      get(name) {
        if (name === 'systemPrompt') return systemPrompt
        if (name === 'subagents') return subagents
        return undefined
      },
    }
    return agent
  }

  function merged(scope) {
    const result = new Map(globalDefinitions)
    const layer = layers.get(scope)
    if (layer !== undefined) {
      for (const [name, definition] of layer) result.set(name, definition)
    }
    return result
  }

  function isSuppressed(scope) {
    return suppressed.has('global') || suppressed.has(scope)
  }

  function resolve(definition, agent) {
    const value = typeof definition.text === 'function'
      ? definition.text({ agent, scope: agent.scopeKey })
      : definition.text
    const entry = { name: definition.name, text: value }
    if (definition.interpolate !== undefined) entry.interpolate = definition.interpolate
    return entry
  }

  function assemble(agent) {
    const scope = agent.scopeKey
    const isSuppressedNow = isSuppressed(scope)
    const definitions = [...merged(scope).values()]
      .filter(definition => !isSuppressedNow || definition.required === true)
      .sort((a, b) => a.order - b.order)
    return {
      sections: [],
      contexts: definitions.map(definition => resolve(definition, agent)),
      variables: {},
    }
  }

  function refreshContext(assembly, agent) {
    const scope = agent.scopeKey
    const providers = merged(scope)
    const isSuppressedNow = isSuppressed(scope)
    const required = new Map([...providers].filter(([, entry]) => entry.required === true))
    const contexts = []
    for (const accepted of assembly.contexts) {
      const provider = providers.get(accepted.name)
      required.delete(accepted.name)
      if (isSuppressedNow && provider?.required !== true) continue
      contexts.push(provider === undefined ? accepted : resolve(provider, agent))
    }
    for (const provider of required.values()) {
      const index = contexts.findIndex((entry) => {
        const next = providers.get(entry.name)
        return next !== undefined && next.order > provider.order
      })
      const resolved = resolve(provider, agent)
      contexts.splice(index < 0 ? contexts.length : index, 0, resolved)
    }
    return { ...assembly, contexts }
  }

  return {
    state,
    createAgent,
    assemble,
    refreshContext,
    definitionsFor(agent) {
      return [...(layers.get(agent.scopeKey)?.values() ?? [])]
    },
    setSuppressed(agent, value) {
      const key = agent === undefined ? 'global' : agent.scopeKey
      if (value) suppressed.add(key)
      else suppressed.delete(key)
    },
    globalDefinition(name) {
      return globalDefinitions.get(name)
    },
  }
}

function stubAgent(input = {}) {
  const calls = { context: 0, namesOf: 0, order: 0 }
  const registered = []
  let systemPrompt
  if (input.systemPrompt !== 'missing') {
    systemPrompt = {}
    if (input.context !== 'missing') {
      systemPrompt.context = (definition) => {
        calls.context += 1
        if (input.context === 'throw') throw new Error('context failed')
        if (input.context === 'no-disposer') return undefined
        registered.push(definition)
        if (input.context === 'throwing-disposer') return () => { throw new Error('dispose failed') }
        return () => {}
      }
    }
    if (input.getContextOrder !== 'missing') {
      systemPrompt.getContextOrder = (name) => {
        calls.order += 1
        calls.orderName = name
        if (input.getContextOrder === 'throw') throw new Error('order failed')
        if (input.getContextOrder === 'undefined') return undefined
        if (input.getContextOrder === 'nan') return Number.NaN
        if (input.getContextOrder === 'string') return '120'
        return 120
      }
    }
  }
  const subagents = input.subagents === 'missing' ? undefined : {
    namesOf(agent) {
      calls.namesOf += 1
      if (input.namesOf === 'throw') throw new Error('names failed')
      if (input.namesOf !== undefined) return input.namesOf
      return { self: 'lead' }
    },
  }
  return {
    agent: { id: 'stub-agent', ctx: { systemPrompt, subagents } },
    calls,
    registered,
  }
}

test('complete personas keep scoped communication in the required runtime context', () => {
  const host = createHost()
  for (const [mode, names, advice] of [
    ['parent', { self: 'lead' }, 'the native slim_auto_orchestrator tool'],
    ['ordinary', { parent: 'lead', self: 'fixer' }, 'use slim_auto_feedback only when appropriate'],
    ...['explorer', 'librarian', 'oracle', 'observer'].map(self => [
      'ordinary', { parent: 'lead', self }, 'use slim_auto_feedback only when appropriate',
    ]),
    ['council', { parent: 'lead', self: 'council' }, 'Feedback goes only to your verified root parent session'],
    ['council', { parent: 'lead', self: 'seat' }, 'Your final response is the seat or synthesis result'],
  ]) {
    const agent = host.createAgent({ label: mode, names })
    const registeredSections = []
    agent.ctx.systemPrompt.getSectionOrder = () => 0
    agent.ctx.systemPrompt.section = definition => {
      registeredSections.push(definition)
      return () => {}
    }
    agent.ctx.systemPrompt.section({ name: 'deployment:persona-prefix', text: 'Complete persona', complete: true })
    host.setSuppressed(agent, true)
    const handle = registerCommunicationContext(agent, { mode, route: 'native' })
    assert.equal(handle.mounted, true)

    // The host selects only the complete section; required contexts still render.
    const assembly = { ...host.assemble(agent), sections: registeredSections.filter(section => section.complete) }
    assert.deepEqual(assembly.sections.map(section => section.name), ['deployment:persona-prefix'])
    for (const step of [assembly, host.refreshContext(assembly, agent)]) {
      assert.deepEqual(step.contexts.map(context => context.name), ['subagent:identity'])
      const guidance = guidanceOf(step.contexts[0].text, names)
      assert.ok(guidance.includes(advice), mode)
      assert.ok(!guidance.includes(NATIVE_FINISH), mode)
    }
    handle.dispose()
  }
})

test('mounts the scoped rc.4 context with host order, required state and a lifecycle disposer', () => {
  const host = createHost()
  const parent = host.createAgent({ label: 'parent', names: { self: 'lead' } })
  const originalNative = host.globalDefinition('subagent:identity')
  const originalOptional = host.globalDefinition('host:working-directory')
  const result = registerCommunicationContext(parent, {
    mode: COMMUNICATION_MODES.PARENT,
    route: COMMUNICATION_ROUTES.NATIVE,
  })
  assert.equal(result.mounted, true)
  assert.equal(typeof result.dispose, 'function')
  assert.equal(Object.isFrozen(result), true)
  assert.deepEqual(host.state.orderCalls, [{ scope: parent.scopeKey, name: 'SUBAGENT_DELEGATION' }])

  const definitions = host.definitionsFor(parent)
  assert.equal(definitions.length, 1)
  const definition = definitions[0]
  assert.equal(definition.name, 'subagent:identity')
  assert.equal(definition.order, 120)
  assert.equal(definition.required, true)
  assert.equal(definition.interpolate, false)
  assert.equal(typeof definition.text, 'function')
  assert.deepEqual(Object.keys(definition).sort(), ['interpolate', 'name', 'order', 'required', 'text'])
  assert.equal(host.globalDefinition('subagent:identity'), originalNative)
  assert.equal(host.globalDefinition('host:working-directory'), originalOptional)

  const assembled = host.assemble(parent)
  assert.deepEqual(assembled.contexts.map(entry => entry.name), ['host:working-directory', 'subagent:identity'])
  assert.equal(assembled.contexts[0].text, originalOptional.text)
  const rewritten = assembled.contexts[1].text
  const guidance = guidanceOf(rewritten, { self: 'lead' })
  assertParentCommon(guidance)
  assertCompleteArgs(guidance)
  assert.ok(guidance.includes('the native slim_auto_orchestrator tool'))
  assert.ok(!guidance.includes('inside run_code, call tools.slim_auto_orchestrator'))
  assert.equal(host.refreshContext(assembled, parent).contexts[1].text, rewritten)

  result.dispose()
  assert.equal(host.definitionsFor(parent).length, 0)
  assert.equal(host.state.disposals, 1)
  const native = nativeText({ self: 'lead' })
  assert.equal(host.assemble(parent).contexts[1].text, native)
  assert.equal(host.refreshContext(assembled, parent).contexts[1].text, native)
  result.dispose()
  assert.equal(host.state.disposals, 1)
})

test('parent route is truthful and re-evaluates on refresh without toolStep', () => {
  const host = createHost()
  const names = { self: 'lead' }
  const parent = host.createAgent({ label: 'parent-routes', names })
  let route = COMMUNICATION_ROUTES.NATIVE
  let routeThrows = false
  const routeCalls = []
  const reviewRoutes = []
  const result = registerCommunicationContext(parent, {
    mode: 'parent',
    runningTaskReview() {
      reviewRoutes.push(route)
      return `Review: ${route}`
    },
    route: (...args) => {
      routeCalls.push(args)
      if (routeThrows) throw new Error('route unavailable')
      return route
    },
  })
  assert.equal(result.mounted, true)
  const identityPart = (text) => text.slice(0, identityHeader(names).length)

  const assembled = host.assemble(parent)
  let text = assembled.contexts.find(entry => entry.name === 'subagent:identity').text
  let guidance = guidanceOf(text, names)
  assert.ok(routeCalls.length >= 1)
  assert.equal(routeCalls[0].length, 0)
  assert.doesNotMatch(guidance, /Review:/)
  assertParentCommon(guidance)
  assertCompleteArgs(guidance)
  assert.ok(guidance.includes('the native slim_auto_orchestrator tool'))
  assert.ok(!guidance.includes('inside run_code, call tools.slim_auto_orchestrator'))
  assert.ok(!guidance.includes('No delegation entry is verified for this step'))

  route = COMMUNICATION_ROUTES.PTC
  const refreshedPtc = host.refreshContext(assembled, parent)
  const ptcText = refreshedPtc.contexts.find(entry => entry.name === 'subagent:identity').text
  const ptcGuidance = guidanceOf(ptcText, names)
  assert.equal(identityPart(ptcText), identityHeader(names))
  assert.doesNotMatch(ptcGuidance, /Review:/)
  assertParentCommon(ptcGuidance)
  assertCompleteArgs(ptcGuidance)
  const inspectResult = 'inspect(await tools.slim_auto_orchestrator({intent: "result", taskId}))'
  assert.ok(ptcGuidance.includes(inspectResult))
  assert.ok(!guidance.includes(inspectResult))
  assert.match(ptcGuidance, /Do not destructure text/)
  assert.ok(ptcGuidance.includes('inside run_code, call tools.slim_auto_orchestrator'))
  assert.ok(ptcGuidance.includes('do not invoke an outer slim_auto_orchestrator tool directly'))
  assert.ok(!ptcGuidance.includes('the native slim_auto_orchestrator tool'))
  assert.ok(!ptcGuidance.includes('No delegation entry is verified for this step'))
  assert.equal(refreshedPtc.contexts.find(entry => entry.name === 'host:working-directory').text, 'Working directory: /workspace/example')

  for (const [simpleRoute, expected, unavailable] of [
    [COMMUNICATION_ROUTES.NATIVE_SIMPLE, 'verified native slim_auto_delegate tool', 'tools.slim_auto_delegate'],
    [COMMUNICATION_ROUTES.PTC_SIMPLE, 'tools.slim_auto_delegate binding inside run_code', 'native slim_auto_delegate'],
  ]) {
    route = simpleRoute
    const simpleText = host.refreshContext(assembled, parent).contexts.find(entry => entry.name === 'subagent:identity').text
    const simpleGuidance = guidanceOf(simpleText, names)
    assertParentCommon(simpleGuidance)
    assert.ok(simpleGuidance.includes(expected))
    assert.ok(!simpleGuidance.includes(unavailable))
    assert.doesNotMatch(simpleGuidance, /slim_auto_orchestrator|slim_auto_resume|No follow-up (entry|binding) is verified/)
    assert.match(simpleGuidance, /only for new ordinary delegations.*role, a complete prompt, and scope for write-capable roles/)
    assert.match(simpleGuidance, /For follow-ups, use only an entry separately verified for this step; do not guess/)
    if (simpleRoute === COMMUNICATION_ROUTES.PTC_SIMPLE) assert.match(simpleGuidance, /never as an outer tool/)
    assert.ok(!simpleGuidance.includes('Review:'))
    assert.ok(!simpleGuidance.includes('intent: "result"'))
  }

  route = 'made-up-route'
  const fallbackText = host.refreshContext(assembled, parent).contexts.find(entry => entry.name === 'subagent:identity').text
  let fallbackGuidance = guidanceOf(fallbackText, names)
  assert.ok(fallbackGuidance.includes('No delegation entry is verified for this step'))
  assert.ok(fallbackGuidance.includes('do not call or guess a slim_auto_orchestrator route'))
  assert.ok(!fallbackGuidance.includes('the native slim_auto_orchestrator tool'))
  assert.ok(!fallbackGuidance.includes('tools.slim_auto_orchestrator'))
  assert.ok(!fallbackGuidance.includes('intent: "result"'))

  routeThrows = true
  const thrownText = host.refreshContext(assembled, parent).contexts.find(entry => entry.name === 'subagent:identity').text
  fallbackGuidance = guidanceOf(thrownText, names)
  assert.ok(fallbackGuidance.includes('No delegation entry is verified for this step'))
  assert.equal(thrownText, fallbackText)

  routeThrows = false
  route = COMMUNICATION_ROUTES.UNAVAILABLE
  const unavailableText = host.refreshContext(assembled, parent).contexts.find(entry => entry.name === 'subagent:identity').text
  assert.equal(unavailableText, fallbackText)
  assert.ok(!unavailableText.includes('Review:'))
  assert.deepEqual(reviewRoutes, [], 'no route reads the running list during context assembly')

  route = COMMUNICATION_ROUTES.NATIVE
  const definition = host.definitionsFor(parent)[0]
  const directWithoutContext = definition.text()
  const directWithToolStep = definition.text({ toolStep: { route: 'ptc' } })
  assert.equal(directWithToolStep, directWithoutContext)
  assert.ok(guidanceOf(directWithToolStep, names).includes('the native slim_auto_orchestrator tool'))
  assert.equal(routeCalls.at(-1).length, 0)
  result.dispose()
})

test('90 roster changes leave the whole runtime context stable; real route changes still refresh it', t => {
  const host = createHost()
  const names = { self: 'lead' }
  const agent = host.createAgent({ label: 'changing-roster', names })
  let route = 'ptc', index = 0, reads = 0
  const handle = registerCommunicationContext(agent, {
    mode: 'parent', route: () => route,
    runningTaskReview() {
      reads++
      return [{ state: 'running', role: 'explorer', childId: `child-${index}`, attemptId: 'a1' }]
    },
  })
  t.after(handle.dispose)
  assert.ok(handle.mounted)
  const assembly = host.assemble(agent)
  const baseline = assembly.contexts[1].text
  assert.match(baseline, /inside run_code, call tools.slim_auto_orchestrator/)
  let previous, updates = 0, fixedBytes = 0
  for (; index < 90; index++) {
    const { contexts } = host.refreshContext(assembly, agent)
    assert.deepEqual(contexts, assembly.contexts, 'no replacement dynamic context either')
    if (contexts[1].text !== previous) {
      previous = contexts[1].text
      updates++
      fixedBytes += Buffer.byteLength(guidanceOf(previous, names))
    }
  }
  assert.equal(reads, 0)
  assert.equal(updates, 1)
  assert.equal(fixedBytes, Buffer.byteLength(guidanceOf(baseline, names)))
  t.diagnostic(`90 steps: fixed PTC guidance bytes ${fixedBytes * 90} -> ${fixedBytes}; identity changes including first render: 90 -> ${updates}`)
  route = 'native'
  const refreshed = host.refreshContext(assembly, agent)
  assert.notEqual(refreshed.contexts[1].text, baseline)
  assert.match(refreshed.contexts[1].text, /the native slim_auto_orchestrator tool/)
  assert.equal(reads, 0)
})

test('static parent routes and omitted route stay conditional and never guess', () => {
  const cases = [
    {
      value: COMMUNICATION_ROUTES.NATIVE,
      includes: ['the native slim_auto_orchestrator tool'],
      excludes: ['inside run_code, call tools.slim_auto_orchestrator', 'No delegation entry is verified for this step'],
    },
    {
      value: COMMUNICATION_ROUTES.PTC,
      includes: ['inside run_code, call tools.slim_auto_orchestrator', 'do not invoke an outer slim_auto_orchestrator tool directly'],
      excludes: ['the native slim_auto_orchestrator tool', 'No delegation entry is verified for this step'],
    },
    {
      value: COMMUNICATION_ROUTES.UNAVAILABLE,
      includes: ['No delegation entry is verified for this step', 'do not call or guess a slim_auto_orchestrator route'],
      excludes: ['the native slim_auto_orchestrator tool', 'tools.slim_auto_orchestrator'],
    },
  ]
  for (const entry of cases) {
    const host = createHost()
    const names = { self: 'lead' }
    const parent = host.createAgent({ label: 'parent-static', names })
    const result = registerCommunicationContext(parent, { mode: 'parent', route: entry.value })
    assert.equal(result.mounted, true)
    const text = host.assemble(parent).contexts.find(context => context.name === 'subagent:identity').text
    const guidance = guidanceOf(text, names)
    assertParentCommon(guidance)
    if (entry.value !== COMMUNICATION_ROUTES.UNAVAILABLE) assertCompleteArgs(guidance)
    for (const needle of entry.includes) assert.ok(guidance.includes(needle), entry.value + ' should include ' + needle)
    for (const needle of entry.excludes) assert.ok(!guidance.includes(needle), entry.value + ' should exclude ' + needle)
    result.dispose()
  }

  const host = createHost()
  const names = { self: 'lead' }
  const parent = host.createAgent({ label: 'parent-neutral', names })
  const result = registerCommunicationContext(parent, { mode: 'parent' })
  assert.equal(result.mounted, true)
  const text = host.assemble(parent).contexts.find(context => context.name === 'subagent:identity').text
  const guidance = guidanceOf(text, names)
  assertParentCommon(guidance)
  assertCompleteArgs(guidance)
  assert.ok(guidance.includes('the native slim_auto_orchestrator tool or, inside run_code, its verified tools.slim_auto_orchestrator binding'))
  assert.ok(guidance.includes('do not guess a route'))
  assert.ok(!guidance.includes('No delegation entry is verified for this step'))
  result.dispose()
})

test('ordinary and council modes use fixed static text and preserve native identity labels', () => {
  const host = createHost()
  const namesOne = { parent: 'parent-label-xyz', self: 'self-label-xyz' }
  const namesTwo = { parent: 'lead', self: 'other-specialist' }
  const ordinaryOne = host.createAgent({ label: 'ordinary-one', names: namesOne })
  const ordinaryTwo = host.createAgent({ label: 'ordinary-two', names: namesTwo })
  const councilNames = { parent: 'lead', self: 'councillor-alpha' }
  const council = host.createAgent({ label: 'council-seat', names: councilNames })
  let ignoredRouteCalls = 0
  const one = registerCommunicationContext(ordinaryOne, {
    mode: COMMUNICATION_MODES.ORDINARY,
    route: () => {
      ignoredRouteCalls += 1
      throw new Error('ordinary mode must not read a parent route')
    },
  })
  const two = registerCommunicationContext(ordinaryTwo, { mode: 'ordinary' })
  const three = registerCommunicationContext(council, { mode: COMMUNICATION_MODES.COUNCIL })
  assert.equal(one.mounted, true)
  assert.equal(two.mounted, true)
  assert.equal(three.mounted, true)
  assert.equal(ignoredRouteCalls, 0)
  for (const agent of [ordinaryOne, ordinaryTwo, council]) {
    const definition = host.definitionsFor(agent)[0]
    assert.equal(definition.name, 'subagent:identity')
    assert.equal(definition.order, 120)
    assert.equal(definition.required, true)
    assert.equal(definition.interpolate, false)
  }

  const ordinaryText = host.assemble(ordinaryOne).contexts.find(entry => entry.name === 'subagent:identity').text
  const ordinaryGuidance = guidanceOf(ordinaryText, namesOne)
  assert.ok(ordinaryGuidance.includes('Your final response is normally returned to the delegating agent by the host; do not also send it with send_message.'))
  assert.ok(ordinaryGuidance.includes('slim_auto_feedback'))
  assert.ok(ordinaryGuidance.includes('blocker'))
  assert.ok(ordinaryGuidance.includes('decision_needed'))
  assert.ok(ordinaryGuidance.includes('evidence'))
  assert.ok(ordinaryGuidance.includes('concise message'))
  assert.ok(ordinaryGuidance.includes('there is no target argument'))
  assert.ok(ordinaryGuidance.includes('Acceptance only means queued, not read or complete'))
  assert.ok(ordinaryGuidance.includes('does not replace your final response'))
  assert.ok(ordinaryGuidance.includes('grants no permission'))
  assert.ok(ordinaryGuidance.includes('{kind: "ack", message: "<exact messageId>"}'))
  assert.match(ordinaryGuidance, /verified slim_auto_feedback tool offers ack.*delivered next-step steer.*messageId/)
  assert.match(ordinaryGuidance, /does not send a report or wake the parent/)
  assert.match(ordinaryGuidance, /never use a queued receipt or the message body/)
  assert.match(ordinaryGuidance, /Do not use send_message for parent feedback.*or to contact another Auto Slim child, including a sibling/)
  assert.ok(ordinaryGuidance.includes('coordinate scope and dependencies using slim_auto_feedback with kind decision_needed'))
  assert.doesNotMatch(ordinaryGuidance, /If send_message is available|list_agents|todo_write|checklist/i)
  assert.ok(!ordinaryGuidance.includes('When you finish, use send_message'))
  assert.ok(!ordinaryGuidance.includes('To message other agents, use send_message'))
  assert.ok(!ordinaryGuidance.includes(namesOne.parent))
  assert.ok(!ordinaryGuidance.includes(namesOne.self))
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(ordinaryGuidance))

  const secondText = host.assemble(ordinaryTwo).contexts.find(entry => entry.name === 'subagent:identity').text
  const secondGuidance = guidanceOf(secondText, namesTwo)
  assert.equal(secondGuidance, ordinaryGuidance)
  assert.ok(!secondGuidance.includes(namesTwo.parent))
  assert.ok(!secondGuidance.includes(namesTwo.self))
  const ordinaryDefinition = host.definitionsFor(ordinaryOne)[0]
  assert.equal(ordinaryDefinition.text(), ordinaryDefinition.text())
  assert.equal(host.refreshContext(host.assemble(ordinaryOne), ordinaryOne).contexts.find(entry => entry.name === 'subagent:identity').text, ordinaryText)

  const councilText = host.assemble(council).contexts.find(entry => entry.name === 'subagent:identity').text
  const councilGuidance = guidanceOf(councilText, councilNames)
  assert.ok(councilGuidance.includes('Your final response is the seat or synthesis result collected by the host'))
  assert.ok(councilGuidance.includes('use slim_auto_feedback only when appropriate for a real blocker, decision_needed, or important new evidence'))
  assert.ok(councilGuidance.includes('there is no target argument'))
  assert.ok(councilGuidance.includes('Acceptance only means queued, not read or complete'))
  assert.ok(councilGuidance.includes('does not replace your final response'))
  assert.doesNotMatch(councilGuidance, /kind: "ack"/)
  assert.ok(councilGuidance.includes('Feedback goes only to your verified root parent session'))
  assert.ok(councilGuidance.includes('Do not use send_message or contact other seats'))
  assert.doesNotMatch(councilGuidance, /list_agents|todo_write|checklist/i)
  assert.ok(councilGuidance.includes('Do not send results through feedback'))
  assert.match(councilGuidance, /follow your council prompt/i)
  assert.match(councilGuidance, /Never disclose other seats’ identities or work in feedback, or ask the parent to act as a seat/)
  assert.ok(!councilGuidance.includes('When you finish, use send_message'))
  assert.ok(!councilGuidance.includes('To message other agents, use send_message'))
  assert.ok(!councilGuidance.includes(councilNames.parent))
  assert.ok(!councilGuidance.includes(councilNames.self))
  const councilDefinition = host.definitionsFor(council)[0]
  assert.equal(councilDefinition.text(), councilDefinition.text())

  one.dispose()
  two.dispose()
  three.dispose()
  assert.equal(host.assemble(ordinaryOne).contexts.find(entry => entry.name === 'subagent:identity').text, nativeText(namesOne))
  assert.equal(host.assemble(council).contexts.find(entry => entry.name === 'subagent:identity').text, nativeText(councilNames))
})

test('scoped shadow survives refresh and suppression while native agents and other scopes stay untouched', () => {
  const host = createHost()
  const parent = host.createAgent({ label: 'parent', names: { self: 'lead' } })
  const ordinary = host.createAgent({ label: 'ordinary', names: { parent: 'lead', self: 'fixer' } })
  const nativeChild = host.createAgent({ label: 'native-child', names: { parent: 'lead', self: 'native-helper' } })
  const nativeTeams = host.createAgent({ label: 'native-teams', names: { parent: 'lead', self: 'teammate' }, teams: true })
  const nativeRoot = host.createAgent({ label: 'native-root', names: { self: 'lead' } })
  const originalNativeDefinition = host.globalDefinition('subagent:identity')
  const nativeChildOriginal = nativeText({ parent: 'lead', self: 'native-helper' })
  const nativeTeamsOriginal = nativeText({ parent: 'lead', self: 'teammate' }, true)
  const nativeRootOriginal = nativeText({ self: 'lead' })

  const identityText = (agent) => host.assemble(agent).contexts.find(entry => entry.name === 'subagent:identity').text
  assert.equal(identityText(nativeChild), nativeChildOriginal)
  assert.equal(identityText(nativeTeams), nativeTeamsOriginal)
  assert.equal(identityText(nativeRoot), nativeRootOriginal)

  const parentMount = registerCommunicationContext(parent, { mode: 'parent', route: 'native' })
  const ordinaryMount = registerCommunicationContext(ordinary, { mode: 'ordinary' })
  assert.equal(parentMount.mounted, true)
  assert.equal(ordinaryMount.mounted, true)
  for (const untouched of [nativeChild, nativeTeams, nativeRoot]) {
    assert.equal(host.definitionsFor(untouched).length, 0)
  }
  assert.equal(identityText(nativeChild), nativeChildOriginal)
  assert.equal(identityText(nativeTeams), nativeTeamsOriginal)
  assert.equal(identityText(nativeRoot), nativeRootOriginal)
  assert.equal(host.refreshContext(host.assemble(nativeChild), nativeChild).contexts.find(entry => entry.name === 'subagent:identity').text, nativeChildOriginal)
  assert.equal(host.refreshContext(host.assemble(nativeTeams), nativeTeams).contexts.find(entry => entry.name === 'subagent:identity').text, nativeTeamsOriginal)
  assert.equal(host.refreshContext(host.assemble(nativeRoot), nativeRoot).contexts.find(entry => entry.name === 'subagent:identity').text, nativeRootOriginal)

  const parentText = identityText(parent)
  const ordinaryText = identityText(ordinary)
  assert.ok(guidanceOf(parentText, { self: 'lead' }).includes('the native slim_auto_orchestrator tool'))
  assert.ok(guidanceOf(ordinaryText, { parent: 'lead', self: 'fixer' }).includes('slim_auto_feedback'))
  assert.notEqual(ordinaryText, nativeText({ parent: 'lead', self: 'fixer' }))
  assert.equal(host.globalDefinition('subagent:identity'), originalNativeDefinition)

  const acceptedOrdinary = host.assemble(ordinary)
  assert.equal(host.refreshContext(acceptedOrdinary, ordinary).contexts.find(entry => entry.name === 'subagent:identity').text, ordinaryText)

  host.setSuppressed(ordinary, true)
  const suppressedOrdinary = host.assemble(ordinary)
  assert.deepEqual(suppressedOrdinary.contexts.map(entry => entry.name), ['subagent:identity'])
  assert.equal(suppressedOrdinary.contexts[0].text, ordinaryText)
  const refreshedSuppressed = host.refreshContext(acceptedOrdinary, ordinary)
  assert.deepEqual(refreshedSuppressed.contexts.map(entry => entry.name), ['subagent:identity'])
  assert.equal(refreshedSuppressed.contexts[0].text, ordinaryText)

  host.setSuppressed(nativeChild, true)
  const suppressedNative = host.assemble(nativeChild)
  assert.deepEqual(suppressedNative.contexts.map(entry => entry.name), ['subagent:identity'])
  assert.equal(suppressedNative.contexts[0].text, nativeChildOriginal)
  host.setSuppressed(nativeChild, false)
  host.setSuppressed(ordinary, false)

  ordinaryMount.dispose()
  ordinaryMount.dispose()
  assert.equal(host.definitionsFor(ordinary).length, 0)
  assert.equal(identityText(ordinary), nativeText({ parent: 'lead', self: 'fixer' }))
  assert.equal(host.refreshContext(acceptedOrdinary, ordinary).contexts.find(entry => entry.name === 'subagent:identity').text, nativeText({ parent: 'lead', self: 'fixer' }))
  assert.equal(identityText(parent), parentText)
  assert.equal(identityText(nativeChild), nativeChildOriginal)
  assert.equal(identityText(nativeTeams), nativeTeamsOriginal)
  assert.equal(identityText(nativeRoot), nativeRootOriginal)
  parentMount.dispose()
  assert.equal(identityText(parent), nativeText({ self: 'lead' }))
})

test('unsupported APIs, modes and identities fail closed with a reason and no shadow', () => {
  for (const agent of [null, {}, { ctx: null }, { ctx: 42 }]) {
    const result = registerCommunicationContext(agent, { mode: 'parent' })
    assert.equal(result.mounted, false)
    assert.equal(result.reason, 'invalid-agent')
    result.dispose()
  }
  {
    const stub = stubAgent()
    const result = registerCommunicationContext(stub.agent, null)
    assert.equal(result.mounted, false)
    assert.equal(result.reason, 'invalid-options')
    result.dispose()
  }
  for (const mode of [undefined, 'root', 'ordinary-child', 'council-member', 'ROOT', '', null]) {
    const stub = stubAgent()
    const result = registerCommunicationContext(stub.agent, { mode })
    assert.equal(result.mounted, false)
    assert.equal(result.reason, 'invalid-mode')
    assert.equal(stub.calls.context, 0)
    result.dispose()
  }
  for (const route of ['auto', 'ROOT', 'native ', 7, null, {}]) {
    const stub = stubAgent()
    const result = registerCommunicationContext(stub.agent, { mode: 'parent', route })
    assert.equal(result.mounted, false)
    assert.equal(result.reason, 'invalid-route')
    assert.equal(stub.calls.context, 0)
    result.dispose()
  }

  const unsupported = [
    { systemPrompt: 'missing' },
    { context: 'missing' },
    { getContextOrder: 'missing' },
    { getContextOrder: 'throw' },
    { getContextOrder: 'undefined' },
    { getContextOrder: 'nan' },
    { getContextOrder: 'string' },
  ]
  for (const input of unsupported) {
    const stub = stubAgent(input)
    const result = registerCommunicationContext(stub.agent, { mode: 'parent', route: 'native' })
    assert.equal(result.mounted, false)
    assert.equal(result.reason, 'unsupported-system-prompt')
    assert.equal(stub.calls.context, 0)
    result.dispose()
  }

  const identityFailures = [
    { input: { subagents: 'missing' }, reason: 'identity-unavailable' },
    { input: { namesOf: 'throw' }, reason: 'identity-unavailable' },
    { input: { namesOf: null }, reason: 'identity-unavailable' },
    { input: { namesOf: { self: '' } }, reason: 'identity-unavailable' },
    { input: { namesOf: { self: 42 } }, reason: 'identity-unavailable' },
    { input: { namesOf: { self: 'lead', parent: 'lead' } }, reason: 'identity-mismatch' },
    { input: { namesOf: { self: 'lead' } }, mode: 'ordinary', reason: 'identity-mismatch' },
    { input: { namesOf: { self: 'fixer', parent: '' } }, mode: 'ordinary', reason: 'identity-mismatch' },
    { input: { namesOf: { self: 'councillor-alpha' } }, mode: 'council', reason: 'identity-mismatch' },
  ]
  for (const entry of identityFailures) {
    const stub = stubAgent(entry.input)
    const result = registerCommunicationContext(stub.agent, { mode: entry.mode ?? 'parent', route: 'native' })
    assert.equal(result.mounted, false)
    assert.equal(result.reason, entry.reason)
    assert.equal(stub.calls.context, 0)
    result.dispose()
  }

  {
    const stub = stubAgent({ context: 'throw' })
    const result = registerCommunicationContext(stub.agent, { mode: 'parent', route: 'native' })
    assert.equal(result.mounted, false)
    assert.equal(result.reason, 'registration-failed')
    assert.equal(stub.calls.context, 1)
    result.dispose()
  }
  {
    const stub = stubAgent({ context: 'no-disposer' })
    const result = registerCommunicationContext(stub.agent, { mode: 'parent', route: 'native' })
    assert.equal(result.mounted, false)
    assert.equal(result.reason, 'registration-failed')
    assert.equal(stub.calls.context, 1)
    result.dispose()
  }
  {
    const stub = stubAgent({ context: 'throwing-disposer' })
    const result = registerCommunicationContext(stub.agent, { mode: 'parent', route: 'native' })
    assert.equal(result.mounted, true)
    assert.doesNotThrow(() => result.dispose())
    assert.doesNotThrow(() => result.dispose())
  }

  {
    const definitions = []
    const namesCalls = []
    const systemPrompt = {
      getContextOrder(name) {
        assert.equal(name, 'SUBAGENT_DELEGATION')
        return 120
      },
      context(definition) {
        definitions.push(definition)
        return () => {}
      },
    }
    const subagents = {
      namesOf(agent) {
        namesCalls.push(agent)
        return { self: 'lead' }
      },
    }
    const agent = {
      id: 'get-only',
      ctx: {
        get(name) {
          if (name === 'systemPrompt') return systemPrompt
          if (name === 'subagents') return subagents
          return undefined
        },
      },
    }
    const result = registerCommunicationContext(agent, { mode: 'parent', route: 'native' })
    assert.equal(result.mounted, true)
    assert.equal(definitions.length, 1)
    assert.equal(definitions[0].order, 120)
    assert.equal(namesCalls[0], agent)
    result.dispose()
  }
  {
    let registered
    const systemPrompt = {
      getContextOrder: () => 120,
      context: (definition) => {
        registered = definition
        return () => {}
      },
    }
    const agent = {
      id: 'property-fallback',
      ctx: {
        get() { throw new Error('inject guard') },
        systemPrompt,
        subagents: { namesOf: () => ({ self: 'lead' }) },
      },
    }
    const result = registerCommunicationContext(agent, { mode: 'parent', route: 'native' })
    assert.equal(result.mounted, true)
    assert.equal(registered.required, true)
    result.dispose()
  }
})
