// Unit tests for effective tool ownership classification (stage 2).
// Only host registry identities count: the resolved native definition (or a
// host origin copy), or the official PTC program entry plus effective bindings.
// Names, registration flags, raw registrations behind opaque wrappers and
// permission/approval state are never treated as ownership proof.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import {
  classifyToolOwnership,
  derivesFromOwnedDefinition,
  isPtcOnlyTransportRoot,
} from '../lib/ptc-surface.js'

const ORCHESTRATOR = 'orchestrator'

function named(name) {
  return { name }
}

function compositionError(message = 'ambiguous tool') {
  const error = new Error(message)
  error.name = 'ToolCompositionError'
  error.code = 'INVALID_TOOL_COMPOSITION'
  return error
}

function unavailableError() {
  const error = new Error('no root')
  error.name = 'ToolRegistryUnavailableError'
  error.code = 'TOOL_REGISTRY_UNAVAILABLE'
  return error
}

function nativeSurface(options = {}) {
  const agent = options.agent ?? { id: 'root-native', session: { id: 'root-native' } }
  const calls = []
  const tools = {
    getAll(scope) {
      calls.push(['getAll', scope])
      if (options.getAllThrows !== undefined) throw options.getAllThrows
      return [...(options.entries ?? [named('read')])]
    },
    get(name, scope) {
      calls.push(['get', name, scope])
      if (options.getThrows !== undefined) throw options.getThrows
      if (options.resolved !== undefined) return options.resolved
      return (options.entries ?? []).find(entry => entry.name === name)
    },
  }
  return { agent, tools, calls }
}

function ptcSurface(options = {}) {
  const agent = options.agent ?? { id: 'root-ptc', session: { id: 'root-ptc' } }
  const runCode = { name: 'run_code' }
  const calls = []
  const state = {
    liveBindings: [...(options.liveBindings ?? [])],
    pinnedBindings: options.pinnedBindings,
    programEntry: Object.hasOwn(options, 'programEntry') ? options.programEntry : runCode,
  }
  const root = {
    getAll() {
      return [runCode]
    },
    get(name) {
      if (name !== 'run_code') return undefined
      if (options.entryThrows !== undefined) throw options.entryThrows
      return state.programEntry
    },
  }
  if (options.bindings !== false) {
    root.bindings = (scope, toolStep) => {
      calls.push(['bindings', scope, toolStep])
      if (options.bindingsThrows !== undefined) throw options.bindingsThrows
      if (toolStep !== undefined) {
        if (state.pinnedBindings === undefined) state.pinnedBindings = [...state.liveBindings]
        return state.pinnedBindings
      }
      return state.liveBindings
    }
  }
  const tools = {
    getAll(scope) {
      calls.push(['getAll', scope])
      if (options.getAllThrows !== undefined) throw options.getAllThrows
      return [runCode]
    },
    get(name, scope) {
      calls.push(['get', name, scope])
      if (options.getThrows !== undefined) throw options.getThrows
      if (name !== 'run_code') return undefined
      return state.programEntry
    },
    selectBaseRoot(scope) {
      calls.push(['selectBaseRoot', scope])
      if (options.rootThrows !== undefined) throw options.rootThrows
      return options.root ?? root
    },
  }
  if (options.registrations !== undefined) tools.registrations = options.registrations
  return { agent, tools, calls, root, state, runCode }
}

function stepFor(agent, declarations) {
  return { agent, declarations }
}

test('native ownership requires the exact resolved definition or a host origin chain', () => {
  const owned = { name: ORCHESTRATOR, execute() {} }
  const { agent, tools, calls } = nativeSurface({
    entries: [named('read')],
    resolved: owned,
  })
  const proof = classifyToolOwnership({
    tools, agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.deepEqual(proof, {
    route: 'native', state: 'own', registered: true,
    source: 'native-resolved', capturedStep: false, stale: false, identity: 'direct',
  })
  assert.deepEqual(calls.map(entry => entry[0]), ['getAll', 'get'])
  assert.equal(typeof tools.register, 'undefined')
  // The same resolution is owned even if our registration flag says otherwise:
  // registration and effective ownership are reported separately.
  const notFlagged = classifyToolOwnership({
    tools, agent, name: ORCHESTRATOR, owned, registered: false,
  })
  assert.equal(notFlagged.state, 'own')
  assert.equal(notFlagged.registered, false)

  const copy = { name: ORCHESTRATOR, origin: { name: ORCHESTRATOR, origin: owned } }
  const viaOrigin = classifyToolOwnership({
    tools: nativeSurface({ resolved: copy }).tools, agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(viaOrigin.state, 'own')
  assert.equal(viaOrigin.identity, 'origin')
  assert.equal(derivesFromOwnedDefinition(copy, owned), true)
  assert.equal(derivesFromOwnedDefinition(owned, owned), true)
  assert.equal(derivesFromOwnedDefinition({ name: ORCHESTRATOR }, owned), false)
  // Cyclic or overly deep origin chains never loop forever and never grant ownership.
  const cyclic = { name: ORCHESTRATOR }
  cyclic.origin = cyclic
  assert.equal(derivesFromOwnedDefinition(cyclic, owned), false)
  let deep = owned
  for (let i = 0; i < 33; i += 1) deep = { name: ORCHESTRATOR, origin: deep }
  assert.equal(derivesFromOwnedDefinition(deep, owned), false)
})

test('native conflict and missing stays distinct from unverifiable reads', () => {
  const owned = { name: ORCHESTRATOR }
  const foreign = { name: ORCHESTRATOR, execute() {} }
  const conflict = classifyToolOwnership({
    tools: nativeSurface({ resolved: foreign }).tools,
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(conflict.route, 'native')
  assert.equal(conflict.state, 'conflict')
  assert.equal(conflict.identity, undefined)

  const conflictRead = classifyToolOwnership({
    tools: nativeSurface({ getAllThrows: compositionError(), getThrows: compositionError() }).tools,
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(conflictRead.route, 'native')
  assert.equal(conflictRead.state, 'conflict')
  assert.equal(conflictRead.source, 'composition-conflict')

  const getConflict = classifyToolOwnership({
    tools: nativeSurface({ getAllThrows: compositionError(), getThrows: compositionError() }).tools,
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(getConflict.state, 'conflict')

  const missing = classifyToolOwnership({
    tools: nativeSurface({ entries: [named('read')], resolved: undefined }).tools,
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(missing.route, 'native')
  assert.equal(missing.state, 'missing')
  assert.equal(missing.source, 'native-resolved')

  const noRoot = classifyToolOwnership({
    tools: nativeSurface({ getAllThrows: unavailableError() }).tools,
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(noRoot.state, 'missing')
  assert.equal(noRoot.route, 'unknown')
  assert.equal(noRoot.source, 'registry-unavailable')

  const unreadable = classifyToolOwnership({
    tools: nativeSurface({ getAllThrows: new Error('adapter exploded') }).tools,
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(unreadable.route, 'unknown')
  assert.equal(unreadable.state, 'unknown')
  assert.equal(unreadable.source, 'unreadable')

  const malformed = classifyToolOwnership({
    tools: { getAll: () => [{ name: '' }], get: () => undefined },
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(malformed.state, 'unknown')

  const noTools = classifyToolOwnership({
    tools: undefined, agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: false,
  })
  assert.equal(noTools.state, 'unknown')
  assert.equal(noTools.registered, false)
})

test('a captured native step uses its declared definitions and detects a stale held entry', () => {
  const owned = { name: ORCHESTRATOR }
  const foreign = { name: ORCHESTRATOR, execute() {} }
  const agent = { id: 'root-step' }
  const step = stepFor(agent, [named('read'), owned])
  // Current live resolution is still ours: verified from the captured step.
  const fresh = classifyToolOwnership({
    tools: nativeSurface({ resolved: owned }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: step,
  })
  assert.equal(fresh.state, 'own')
  assert.equal(fresh.capturedStep, true)
  assert.equal(fresh.source, 'native-step-declarations')
  assert.equal(fresh.stale, false)

  // The surface was replaced after the step captured our definition: the
  // step holds a stale ownership.
  const replaced = classifyToolOwnership({
    tools: nativeSurface({ resolved: foreign }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: step,
    heldDefinition: owned,
  })
  assert.equal(replaced.state, 'own')
  assert.equal(replaced.capturedStep, true)
  assert.equal(replaced.stale, true)

  // A foreign declaration captured by the step is a conflict for that step,
  // even if the live registry now resolves our definition.
  const capturedForeign = classifyToolOwnership({
    tools: nativeSurface({ resolved: owned }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: stepFor(agent, [foreign]),
  })
  assert.equal(capturedForeign.state, 'conflict')
  assert.equal(capturedForeign.capturedStep, true)
  assert.equal(capturedForeign.stale, true)

  // The entry was added after the step snapshot: the step never declared it.
  const late = classifyToolOwnership({
    tools: nativeSurface({ resolved: owned }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: stepFor(agent, [named('read')]),
  })
  assert.equal(late.state, 'missing')
  assert.equal(late.capturedStep, true)
  assert.equal(late.stale, true)

  // A held foreign definition on the orchestrator call is never ours.
  const heldForeign = classifyToolOwnership({
    tools: nativeSurface({ resolved: owned }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, heldDefinition: foreign,
  })
  assert.equal(heldForeign.state, 'own')
  assert.equal(heldForeign.stale, true)

  // A toolStep captured by another Agent is ignored.
  const otherAgentStep = stepFor({ id: 'someone-else' }, [owned])
  const ignored = classifyToolOwnership({
    tools: nativeSurface({ resolved: foreign }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: otherAgentStep,
  })
  assert.equal(ignored.state, 'conflict')
  assert.equal(ignored.capturedStep, false)
})

test('PTC ownership requires the official program entry and the effective binding identity', () => {
  const owned = { name: ORCHESTRATOR }
  const verified = ptcSurface({ liveBindings: [named('read'), owned] })
  const proof = classifyToolOwnership({
    tools: verified.tools, agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.deepEqual(proof, {
    route: 'ptc', state: 'own', registered: true,
    source: 'ptc-live-bindings', capturedStep: false, stale: false,
    transport: 'run_code', identity: 'direct',
  })
  // Host-derived binding copies are accepted only through their origin chain.
  const copy = { name: ORCHESTRATOR, origin: owned }
  const viaOrigin = classifyToolOwnership({
    tools: ptcSurface({ liveBindings: [copy] }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(viaOrigin.state, 'own')
  assert.equal(viaOrigin.identity, 'origin')
  // No registration flag is inferred from ownership.
  assert.equal(classifyToolOwnership({
    tools: verified.tools, agent: verified.agent, name: ORCHESTRATOR, owned, registered: false,
  }).registered, false)

  const missing = classifyToolOwnership({
    tools: ptcSurface({ liveBindings: [named('read')] }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(missing.route, 'ptc')
  assert.equal(missing.state, 'missing')
  assert.equal(missing.source, 'ptc-live-bindings')

  const noEntry = classifyToolOwnership({
    tools: ptcSurface({ liveBindings: [owned], programEntry: undefined }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(noEntry.state, 'missing')
  assert.equal(noEntry.source, 'ptc-entry-missing')

  const foreign = classifyToolOwnership({
    tools: ptcSurface({ liveBindings: [{ name: ORCHESTRATOR, execute() {} }] }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(foreign.state, 'conflict')
  assert.equal(foreign.source, 'ptc-live-bindings')

  const duplicate = classifyToolOwnership({
    tools: ptcSurface({ liveBindings: [owned, owned] }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(duplicate.state, 'conflict')

  const ambiguous = classifyToolOwnership({
    tools: ptcSurface({ bindingsThrows: compositionError() }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(ambiguous.state, 'conflict')

  const unreadableBindings = classifyToolOwnership({
    tools: ptcSurface({ bindingsThrows: new Error('runtime exploded') }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(unreadableBindings.state, 'unknown')
  assert.equal(unreadableBindings.source, 'unreadable')

  const malformedBindings = classifyToolOwnership({
    tools: ptcSurface({ liveBindings: 'not-an-array' }).tools,
    agent: verified.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(malformedBindings.state, 'unknown')
})

test('opaque PTC wrappers stay unknown and never use raw registrations as SDK proof', () => {
  const owned = { name: ORCHESTRATOR }
  let registrationsTouched = 0
  const registrations = {
    get getAll() {
      registrationsTouched += 1
      return () => [owned]
    },
  }
  const opaque = ptcSurface({ bindings: false, registrations })
  const proof = classifyToolOwnership({
    tools: opaque.tools, agent: opaque.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(proof.route, 'ptc')
  assert.equal(proof.state, 'unknown')
  assert.equal(proof.source, 'opaque-wrapper')
  assert.equal(proof.capturedStep, false)
  assert.equal(registrationsTouched, 0, 'raw registrations are not ownership/SDK proof')
  assert.equal(opaque.calls.some(entry => entry[0] === 'bindings'), false)

  // Even with a captured outer step the opaque binding surface stays unknown;
  // outer declarations only ever contained the program entry.
  const step = stepFor(opaque.agent, [opaque.runCode])
  const withStep = classifyToolOwnership({
    tools: opaque.tools, agent: opaque.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: step,
  })
  assert.equal(withStep.state, 'unknown')
  assert.equal(withStep.source, 'opaque-wrapper')
  assert.equal(withStep.stale, false)
  assert.equal(registrationsTouched, 0)

  // The existing gate compatibility check (raw registrations fallback for
  // plain wrapper roots) is unchanged; ownership guidance never sees it.
  assert.equal(isPtcOnlyTransportRoot({
    ctx: {
      get: name => (name === 'tools' ? opaque.tools : undefined),
    },
  }), true)
})

test('official run_code verifies a Super Code-style wrapper without accepting filtered or stale bindings', { skip: !process.env.DSH_HOST_ROOT }, async () => {
  const requireHost = createRequire(resolve(process.env.DSH_HOST_ROOT, 'package.json'))
  const hostImport = name => import(pathToFileURL(requireHost.resolve(name)))
  const [{ PtcToolRegistry }, { defineTool }] = await Promise.all([
    hostImport('@deepseek-ai/dsh-tool-registry-ptc'), hostImport('@deepseek-ai/dsh-tools'),
  ])
  const program = new PtcToolRegistry({ on() {}, effect() {} }, { name: 'run_code' })
  const def = () => defineTool({ name: ORCHESTRATOR, description: 'Test delegation', parameters: {},
    output: { schema: { type: 'json' } }, async execute() { throw new Error('verification must not execute the binding') } })
  const owned = def(), foreign = def()
  let selected = owned, raw = owned
  // As in Super Code, the visible wrapper delegates to the official program
  // and sees filtered definitions, while raw registrations may still list ours.
  program.include({ get: name => name === ORCHESTRATOR ? selected : undefined, getAll: () => selected ? [selected] : [] })
  const root = { get: program.get.bind(program), getAll: program.getAll.bind(program) }
  const agent = { session: { id: 'wrapped' } }
  const tools = { ...root, selectBaseRoot: () => root, registrations: { get: () => raw } }
  const step = stepFor(agent, root.getAll())
  const proof = (toolStep = step) => classifyToolOwnership({ tools, agent, name: ORCHESTRATOR, owned, registered: true, toolStep })
  assert.equal(proof().state, 'own')
  assert.equal(proof().source, 'ptc-wrapper-step')
  assert.equal(program.bindings(agent, step)[0], owned)
  selected = undefined
  assert.equal(proof().stale, true)
  assert.equal(proof(stepFor(agent, root.getAll())).state, 'missing')
  selected = raw = foreign
  assert.equal(proof(stepFor(agent, root.getAll())).state, 'conflict')
})

test('captured PTC steps use pinned bindings and compare them with the live surface', () => {
  const owned = { name: ORCHESTRATOR }
  const foreign = { name: ORCHESTRATOR, execute() {} }
  const surface = ptcSurface({ liveBindings: [owned] })
  const { agent, tools, runCode, state } = surface
  const step = stepFor(agent, [runCode])
  const fresh = classifyToolOwnership({
    tools, agent, name: ORCHESTRATOR, owned, registered: true, toolStep: step,
  })
  assert.equal(fresh.route, 'ptc')
  assert.equal(fresh.state, 'own')
  assert.equal(fresh.source, 'ptc-step-bindings')
  assert.equal(fresh.capturedStep, true)
  assert.equal(fresh.stale, false)

  // The registry was replaced after the step pinned our binding: the pinned
  // effective binding is still what this step holds, and it is now stale.
  state.liveBindings = [foreign]
  const stale = classifyToolOwnership({
    tools, agent, name: ORCHESTRATOR, owned, registered: true, toolStep: step,
  })
  assert.equal(stale.state, 'own')
  assert.equal(stale.source, 'ptc-step-bindings')
  assert.equal(stale.stale, true)

  // The plugin registered after the step pinned its bindings: that step has
  // no effective orchestrator binding even though the live list now has ours.
  const later = ptcSurface({ liveBindings: [named('read')] })
  const laterStep = stepFor(later.agent, [later.runCode])
  assert.equal(classifyToolOwnership({
    tools: later.tools, agent: later.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: laterStep,
  }).state, 'missing')
  later.state.liveBindings = [owned]
  const addedMidStep = classifyToolOwnership({
    tools: later.tools, agent: later.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: laterStep,
  })
  assert.equal(addedMidStep.state, 'missing')
  assert.equal(addedMidStep.capturedStep, true)
  assert.equal(addedMidStep.stale, true)

  // A step that never declared the outer program entry cannot use programs.
  const noProgram = classifyToolOwnership({
    tools, agent, name: ORCHESTRATOR, owned, registered: true, toolStep: stepFor(agent, [named('read')]),
  })
  assert.equal(noProgram.state, 'missing')
  assert.equal(noProgram.source, 'ptc-step-entry')
  assert.equal(noProgram.capturedStep, true)
})

test('a replacement PTC root cannot certify an old step even when both roots bind the owned tool', () => {
  const owned = { name: ORCHESTRATOR }
  const surface = ptcSurface({ liveBindings: [owned] })
  const step = stepFor(surface.agent, [surface.runCode])
  const replacement = ptcSurface({ liveBindings: [owned] })
  assert.notEqual(replacement.runCode, surface.runCode)
  const before = replacement.calls.length
  const proof = classifyToolOwnership({
    tools: replacement.tools, agent: surface.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: step,
  })
  assert.equal(proof.route, 'ptc')
  assert.equal(proof.state, 'missing')
  assert.equal(proof.source, 'ptc-step-outer-replaced')
  assert.equal(proof.stale, true)
  assert.equal(replacement.calls.slice(before).some(call => call[0] === 'bindings' && call[2] === step), false)
})

test('unreadable selected roots and malformed definitions stay unknown, not falsely owned', () => {
  const owned = { name: ORCHESTRATOR }
  const surface = ptcSurface({ liveBindings: [owned] })
  const rootError = classifyToolOwnership({
    tools: ptcSurface({ rootThrows: unavailableError() }).tools,
    agent: surface.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(rootError.route, 'ptc')
  assert.equal(rootError.state, 'missing')
  assert.equal(rootError.source, 'registry-unavailable')

  const entryError = classifyToolOwnership({
    tools: ptcSurface({ liveBindings: [owned], getThrows: new Error('entry exploded') }).tools,
    agent: surface.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(entryError.state, 'unknown')
  assert.equal(entryError.source, 'unreadable')

  const malformedDefinition = classifyToolOwnership({
    tools: nativeSurface({ entries: [{ name: 42 }, owned] }).tools,
    agent: { id: 'a' }, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(malformedDefinition.state, 'unknown')

  // An origin getter that throws must not grant ownership or escape.
  const hostile = { name: ORCHESTRATOR }
  Object.defineProperty(hostile, 'origin', { get() { throw new Error('origin unavailable') } })
  assert.equal(derivesFromOwnedDefinition(hostile, owned), false)
})

test('unknown live surfaces never become stale, and a bare run_code step is not a native held missing tool', () => {
  const owned = { name: ORCHESTRATOR }
  const agent = { id: 'root-unknown' }
  const nativeStep = stepFor(agent, [named('read'), owned])

  // Throwing live registry: unknown, not stale even though the held step and
  // the execution's captured definition were ours.
  for (const thrown of [new Error('adapter exploded'), unavailableError()]) {
    const live = nativeSurface({ getAllThrows: thrown })
    const proof = classifyToolOwnership({
      tools: live.tools, agent, name: ORCHESTRATOR, owned, registered: true,
      toolStep: nativeStep, heldDefinition: owned,
    })
    assert.equal(proof.route, 'unknown')
    assert.equal(proof.state, thrown.code === 'TOOL_REGISTRY_UNAVAILABLE' ? 'missing' : 'unknown')
    assert.equal(proof.capturedStep, false)
    assert.equal(proof.stale, false, 'unknown live ownership is never reported stale')
  }

  // PTC root whose live bindings are readable and ours, but whose pinned
  // step view throws: effective ownership is unknown, never stale.
  const partial = ptcSurface({ liveBindings: [owned] })
  const officialRoot = partial.root
  const original = officialRoot.bindings
  officialRoot.bindings = (scope, toolStep) => {
    if (toolStep !== undefined) throw new Error('pinned bindings exploded')
    return original(scope)
  }
  const partialStep = stepFor(partial.agent, [partial.runCode])
  const pinnedUnknown = classifyToolOwnership({
    tools: partial.tools, agent: partial.agent, name: ORCHESTRATOR, owned, registered: true,
    toolStep: partialStep, heldDefinition: owned,
  })
  assert.equal(pinnedUnknown.route, 'ptc')
  assert.equal(pinnedUnknown.state, 'unknown')
  assert.equal(pinnedUnknown.stale, false)
  officialRoot.bindings = original

  // Opaque wrapper plus a captured bare run_code step and a held definition:
  // still unknown, never stale, never a native missing entry.
  const opaque = ptcSurface({ bindings: false })
  const opaqueStep = stepFor(opaque.agent, [opaque.runCode])
  const opaqueProof = classifyToolOwnership({
    tools: opaque.tools, agent: opaque.agent, name: ORCHESTRATOR, owned, registered: true,
    toolStep: opaqueStep, heldDefinition: owned,
  })
  assert.equal(opaqueProof.route, 'ptc')
  assert.equal(opaqueProof.state, 'unknown')
  assert.equal(opaqueProof.source, 'opaque-wrapper')
  assert.equal(opaqueProof.capturedStep, false)
  assert.equal(opaqueProof.stale, false)

  // Unreadable live surface with an obsolete bare run_code step: unknown, not
  // a native "held missing" definition.
  const broken = nativeSurface({ getAllThrows: new Error('no surface') })
  const obsoleteStep = stepFor(agent, [{ name: 'run_code' }])
  const brokenProof = classifyToolOwnership({
    tools: broken.tools, agent, name: ORCHESTRATOR, owned, registered: true,
    toolStep: obsoleteStep, heldDefinition: owned,
  })
  assert.equal(brokenProof.route, 'unknown')
  assert.equal(brokenProof.state, 'unknown')
  assert.equal(brokenProof.source, 'unreadable')
  assert.equal(brokenProof.capturedStep, false)
  assert.equal(brokenProof.stale, false)

  // Obsolete real PTC step (outer declarations are only run_code) while the
  // current trusted selection is native: route change is positively known,
  // so the held step is stale, but its effective state is unknown rather
  // than a native missing orchestrator definition.
  const liveNative = nativeSurface({ resolved: owned })
  const obsoleteOverNative = classifyToolOwnership({
    tools: liveNative.tools, agent, name: ORCHESTRATOR, owned, registered: true,
    toolStep: obsoleteStep, heldDefinition: owned,
  })
  assert.equal(obsoleteOverNative.route, 'ptc')
  assert.equal(obsoleteOverNative.state, 'unknown')
  assert.equal(obsoleteOverNative.source, 'ptc-step-root-changed')
  assert.equal(obsoleteOverNative.transport, 'run_code')
  assert.equal(obsoleteOverNative.capturedStep, true)
  assert.equal(obsoleteOverNative.stale, true)
  assert.notEqual(obsoleteOverNative.route, 'native')
  assert.notEqual(obsoleteOverNative.state, 'missing')

  // If the native registry becomes unreadable there is no positive current
  // route evidence, so even the obsolete step is not reported stale.
  const unreadableNative = nativeSurface({ getAllThrows: new Error('lost') })
  const notStale = classifyToolOwnership({
    tools: unreadableNative.tools, agent, name: ORCHESTRATOR, owned, registered: true,
    toolStep: obsoleteStep, heldDefinition: owned,
  })
  assert.equal(notStale.state, 'unknown')
  assert.equal(notStale.stale, false)
})

test('a same-origin PTC binding replacement is stale and an unchanged copy is not', () => {
  const owned = { name: ORCHESTRATOR }
  const first = { name: ORCHESTRATOR, origin: owned }
  const second = { name: ORCHESTRATOR, origin: owned }
  assert.notEqual(first, second)
  const surface = ptcSurface({ liveBindings: [first] })
  const step = stepFor(surface.agent, [surface.runCode])

  // Live-only classification is unchanged: a derived copy is own/origin.
  const liveOnly = classifyToolOwnership({
    tools: surface.tools, agent: surface.agent, name: ORCHESTRATOR, owned, registered: true,
  })
  assert.equal(liveOnly.state, 'own')
  assert.equal(liveOnly.identity, 'origin')
  assert.equal(liveOnly.stale, false)

  // The step pinned the same derived copy the live surface resolves. The
  // original resolution is unchanged, so it is own and not stale.
  const unchanged = classifyToolOwnership({
    tools: surface.tools, agent: surface.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: step,
  })
  assert.deepEqual(unchanged, {
    route: 'ptc', state: 'own', registered: true,
    source: 'ptc-step-bindings', capturedStep: true, stale: false,
    transport: 'run_code', identity: 'origin',
  })

  // The live binding becomes a different copy of the same own definition.
  // It is still ours, but the exact reference pinned by the step is no longer
  // the one the host would admit.
  surface.state.liveBindings = [second]
  const replaced = classifyToolOwnership({
    tools: surface.tools, agent: surface.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: step,
  })
  assert.equal(replaced.route, 'ptc')
  assert.equal(replaced.state, 'own')
  assert.equal(replaced.identity, 'origin')
  assert.equal(replaced.source, 'ptc-step-bindings')
  assert.equal(replaced.capturedStep, true)
  assert.equal(replaced.stale, true)

  // The plain live resolution stays own/origin even after that replacement:
  // the exact-reference check only applies to a captured or held reference.
  assert.equal(classifyToolOwnership({
    tools: surface.tools, agent: surface.agent, name: ORCHESTRATOR, owned, registered: true,
  }).stale, false)

  // A direct pinned definition and a derived live copy are distinct references.
  const direct = ptcSurface({ liveBindings: [owned] })
  const directStep = stepFor(direct.agent, [direct.runCode])
  assert.equal(classifyToolOwnership({
    tools: direct.tools, agent: direct.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: directStep,
  }).stale, false)
  direct.state.liveBindings = [first]
  const directReplaced = classifyToolOwnership({
    tools: direct.tools, agent: direct.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: directStep,
  })
  assert.equal(directReplaced.state, 'own')
  assert.equal(directReplaced.stale, true)

  // Public proofs carry metadata only, never the definition reference.
  assert.deepEqual(Object.keys(replaced).sort(), [
    'capturedStep', 'identity', 'registered', 'route', 'source', 'stale', 'state', 'transport',
  ])
})

test('native captured steps require the exact declared reference and do not guess from unknown live reads', () => {
  const owned = { name: ORCHESTRATOR }
  const declared = { name: ORCHESTRATOR, origin: owned }
  const other = { name: ORCHESTRATOR, origin: owned }
  const agent = { id: 'root-native-exact' }
  const step = stepFor(agent, [named('read'), declared])

  const same = classifyToolOwnership({
    tools: nativeSurface({ resolved: declared }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: step,
  })
  assert.equal(same.state, 'own')
  assert.equal(same.identity, 'origin')
  assert.equal(same.source, 'native-step-declarations')
  assert.equal(same.capturedStep, true)
  assert.equal(same.stale, false)

  const changed = classifyToolOwnership({
    tools: nativeSurface({ resolved: other }).tools,
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: step,
  })
  assert.equal(changed.route, 'native')
  assert.equal(changed.state, 'own')
  assert.equal(changed.identity, 'origin')
  assert.equal(changed.stale, true)

  // The live resolver names no usable entry: the captured step is still the
  // effective proof, but nothing positively known says the reference changed.
  const unknownLive = classifyToolOwnership({
    tools: { getAll: () => [named('read')], get: () => ({ name: 'something-else' }) },
    agent, name: ORCHESTRATOR, owned, registered: true, toolStep: step,
  })
  assert.equal(unknownLive.route, 'native')
  assert.equal(unknownLive.state, 'own')
  assert.equal(unknownLive.source, 'native-step-declarations')
  assert.equal(unknownLive.capturedStep, true)
  assert.equal(unknownLive.stale, false)
})

test('a held execution definition must be the exact effective own reference', () => {
  const owned = { name: ORCHESTRATOR }
  const effective = { name: ORCHESTRATOR, origin: owned }
  const other = { name: ORCHESTRATOR, origin: owned }
  const surface = ptcSurface({ liveBindings: [effective] })
  const step = stepFor(surface.agent, [surface.runCode])
  const withHeld = held => classifyToolOwnership({
    tools: surface.tools, agent: surface.agent, name: ORCHESTRATOR, owned,
    registered: true, toolStep: step, heldDefinition: held,
  })

  const same = withHeld(effective)
  assert.equal(same.state, 'own')
  assert.equal(same.capturedStep, true)
  assert.equal(same.stale, false)

  const replaced = withHeld(other)
  assert.equal(replaced.state, 'own')
  assert.equal(replaced.identity, 'origin')
  assert.equal(replaced.stale, true)

  // A held direct reference also differs from the pinned derived copy.
  assert.equal(withHeld(owned).state, 'own')
  assert.equal(withHeld(owned).stale, true)

  // With no captured step the live own reference plays the effective role.
  const liveSurface = ptcSurface({ liveBindings: [owned] })
  const liveHeld = held => classifyToolOwnership({
    tools: liveSurface.tools, agent: liveSurface.agent, name: ORCHESTRATOR, owned,
    registered: true, heldDefinition: held,
  })
  assert.equal(liveHeld(owned).capturedStep, false)
  assert.equal(liveHeld(owned).stale, false)
  assert.equal(liveHeld(other).state, 'own')
  assert.equal(liveHeld(other).stale, true)
})
