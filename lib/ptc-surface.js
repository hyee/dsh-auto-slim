
import { PTC_TRANSPORT_TOOL_NAMES } from './tool-names.js'

export function serviceOf(owner, name) {
  try {
    if (typeof owner?.get === 'function') {
      const service = owner.get(name)
      if (service !== undefined && service !== null) return service
    }
  } catch {
  }
  try {
    return owner?.[name]
  } catch {
    return undefined
  }
}

export function listVisibleToolNames(tools, scope) {
  if (typeof tools?.getAll !== 'function') return null
  try {
    const listed = scope === undefined ? tools.getAll() : tools.getAll(scope)
    if (!Array.isArray(listed)) return null
    const names = []
    for (const entry of listed) {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name === 'string' && name !== '') names.push(name)
    }
    return names
  } catch {
    return null
  }
}

export function readPtcBindingRoot(tools, agent) {
  if (typeof tools?.selectBaseRoot !== 'function') return undefined
  let root
  try {
    root = tools.selectBaseRoot(agent)
  } catch {
    return undefined
  }
  if (root === null || typeof root !== 'object' || typeof root.getAll !== 'function') return undefined
  return root
}

export function readPtcBindings(root, agent, tools, toolStep) {
  let bindings
  try {
    bindings = typeof root.bindings === 'function'
      ? root.bindings(agent, toolStep)
      : toolStep === undefined ? tools?.registrations?.getAll?.(agent) : undefined
  } catch {
    return null
  }
  if (!Array.isArray(bindings)) return null
  const seen = new Set()
  for (const entry of bindings) {
    if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string' || entry.name === '') return null
    if (entry.name === 'run_code' || seen.has(entry.name)) return null
    seen.add(entry.name)
  }
  return bindings
}

export function readPtcBindingNames(root, agent, tools) {
  const bindings = readPtcBindings(root, agent, tools)
  return bindings === null ? null : bindings.map(entry => entry.name)
}

export function isPtcOnlyTransportRoot(agent) {
  try {
    const tools = serviceOf(agent?.ctx, 'tools')
    if (typeof tools?.getAll !== 'function') return false
    let listed
    try {
      listed = tools.getAll(agent)
    } catch {
      return false
    }
    if (!Array.isArray(listed) || listed.length !== 1) return false
    const entry = listed[0]
    const name = typeof entry === 'string' ? entry : entry?.name
    if (typeof name !== 'string' || !PTC_TRANSPORT_TOOL_NAMES.includes(name)) return false
    const root = readPtcBindingRoot(tools, agent)
    if (root === undefined) return false
    return readPtcBindings(root, agent, tools) !== null
  } catch {
    return false
  }
}


const MAX_ORIGIN_DEPTH = 32

export function derivesFromOwnedDefinition(entry, owned) {
  if (entry === null || entry === undefined || owned === null || owned === undefined) return false
  if (typeof owned !== 'object' && typeof owned !== 'function') return false
  let current = entry
  const seen = new Set()
  for (let depth = 0; depth < MAX_ORIGIN_DEPTH; depth += 1) {
    if (current === owned) return true
    if (current === null || (typeof current !== 'object' && typeof current !== 'function')) return false
    if (seen.has(current)) return false
    seen.add(current)
    let next
    try {
      next = current.origin
    } catch {
      return false
    }
    if (next === undefined || next === null) return false
    current = next
  }
  return false
}

function isDefinitionLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

function isNamedEntry(value) {
  return isDefinitionLike(value) && typeof value.name === 'string' && value.name !== ''
}

function readFailure(error) {
  try {
    const code = typeof error?.code === 'string' ? error.code : ''
    const name = typeof error?.name === 'string' ? error.name : ''
    if (code === 'INVALID_TOOL_COMPOSITION' || name === 'ToolCompositionError') return 'conflict'
    if (code === 'TOOL_REGISTRY_UNAVAILABLE' || name === 'ToolRegistryUnavailableError') return 'unavailable'
  } catch {
  }
  return 'error'
}

function proofOf(route, state, source, options = {}, registered = false) {
  const proof = {
    route,
    state,
    registered: registered === true,
    source,
    capturedStep: options.capturedStep === true,
    stale: false,
  }
  if (typeof options.transport === 'string') proof.transport = options.transport
  if (typeof options.identity === 'string') proof.identity = options.identity
  return proof
}

const ownReferences = new WeakMap()

function rememberOwnReference(proof, reference) {
  if (proof.state === 'own' && reference !== undefined) ownReferences.set(proof, reference)
  return proof
}

function ownReferencesDiffer(left, right) {
  if (left?.state !== 'own' || right?.state !== 'own') return false
  if (left.route !== right.route) return false
  if (left.route !== 'native' && left.route !== 'ptc') return false
  const leftReference = ownReferences.get(left)
  const rightReference = ownReferences.get(right)
  if (leftReference === undefined || rightReference === undefined) return false
  return leftReference !== rightReference
}

function readVisibleEntries(tools, agent) {
  let listed
  try {
    listed = tools.getAll(agent)
  } catch (error) {
    return { failure: readFailure(error) }
  }
  if (!Array.isArray(listed)) return { failure: 'malformed' }
  for (const entry of listed) {
    if (!isNamedEntry(entry)) return { failure: 'malformed' }
  }
  return { entries: listed }
}

function capturedStepOf(toolStep, agent) {
  if (!isDefinitionLike(toolStep)) return undefined
  let owner
  let declarations
  try {
    owner = toolStep.agent
    declarations = toolStep.declarations
  } catch {
    return undefined
  }
  if (owner !== agent || !Array.isArray(declarations)) return undefined
  return { toolStep, declarations }
}

function bindingLookup(entry) {
  const symbols = Object.getOwnPropertySymbols(entry).filter(key => key.description === 'PTC SDK binding lookup')
  if (symbols.length !== 1) return undefined
  const offers = Object.getOwnPropertyDescriptor(entry, symbols[0])?.value
  return typeof offers === 'function' ? offers.bind(entry) : undefined
}

// An SDK lookup proves live visibility, not what an opaque wrapper declared for a past step.
export function ptcReadBindings(tools, outer, exec) {
  const { agent, toolStep, definition } = exec
  const root = readPtcBindingRoot(tools, agent)
  if (!root || typeof root.bindings !== 'function' || !toolStep.declares(outer.definition)) return undefined
  const entry = root.get('run_code', agent)
  if (!derivesFromOwnedDefinition(outer.definition, entry)) return undefined
  const offers = bindingLookup(entry)
  const declared = readPtcBindings(root, agent, undefined, toolStep)
  if (!offers || !declared?.includes(definition)) return undefined
  const allowed = new Map(declared.filter(d => d.name === 'read' || d.name === 'grep').map(d => [d.name, d]))
  return (name, scope, step) => {
    const target = allowed.get(name)
    if (!target || scope !== agent || step !== toolStep || readPtcBindingRoot(tools, agent) !== root
      || tools.get('run_code', agent) !== outer.definition || root.get('run_code', agent) !== entry
      || offers(definition, agent) !== true || offers(target, agent) !== true) return undefined
    return target
  }
}

const wrapperSteps = new WeakMap()
function proveWrappedBinding(root, programEntry, tools, agent, owned, name, step, registered) {
  const source = step === undefined ? 'ptc-wrapper-live' : 'ptc-wrapper-step'
  const opts = { transport: 'run_code', capturedStep: step !== undefined }
  const unknown = () => proofOf('ptc', 'unknown', 'opaque-wrapper', opts, registered)
  try {
    const entry = root.get?.('run_code', agent)
    if (!isNamedEntry(entry) || entry.name !== 'run_code' || !derivesFromOwnedDefinition(programEntry, entry)) return unknown()
    const offers = bindingLookup(entry)
    if (!offers) return unknown()
    let actual
    if (offers(owned, agent) === true) actual = owned
    else {
      const candidate = tools.registrations?.get?.(name, agent)
      if (isNamedEntry(candidate) && candidate.name === name && offers(candidate, agent) === true) actual = candidate
    }
    const make = (state, binding) => rememberOwnReference(proofOf('ptc', state, source, { ...opts,
      ...(state === 'own' && { identity: binding === owned ? 'direct' : 'origin' }),
    }, registered), binding)
    const state = actual === undefined ? 'missing' : derivesFromOwnedDefinition(actual, owned) ? 'own' : 'conflict'
    if (step === undefined) return make(state, actual)
    let entries = wrapperSteps.get(step.toolStep)
    if (!entries) { entries = new Map(); wrapperSteps.set(step.toolStep, entries) }
    const held = entries.get(owned)
    if (!held) { entries.set(owned, { entry, actual, state }); return make(state, actual) }
    if (held.entry !== entry || held.actual !== actual || held.state !== state) {
      return proofOf('ptc', 'missing', 'ptc-step-binding-replaced', opts, registered)
    }
    return make(held.state, held.actual)
  } catch (error) {
    if (readFailure(error) === 'conflict') return proofOf('ptc', 'conflict', source, opts, registered)
    return unknown()
  }
}

function classifyPtc(tools, agent, targetName, owned, registered, step) {
  const PTCliveSource = step === undefined ? 'ptc-live-bindings' : 'ptc-step-bindings'
  const opts = { transport: 'run_code', capturedStep: step !== undefined }
  let root
  try {
    root = typeof tools.selectBaseRoot === 'function' ? tools.selectBaseRoot(agent) : undefined
  } catch (error) {
    const failure = readFailure(error)
    if (failure === 'conflict') return proofOf('ptc', 'conflict', 'composition-conflict', opts, registered)
    if (failure === 'unavailable') return proofOf('ptc', 'missing', 'registry-unavailable', opts, registered)
    return proofOf('ptc', 'unknown', 'unreadable', opts, registered)
  }
  if (!isDefinitionLike(root) || typeof root.getAll !== 'function') {
    return proofOf('ptc', 'unknown', 'unreadable', opts, registered)
  }
  let programEntry
  try {
    if (typeof tools.get === 'function') programEntry = tools.get('run_code', agent)
    else if (typeof root.get === 'function') programEntry = root.get('run_code', agent)
  } catch (error) {
    const failure = readFailure(error)
    if (failure === 'conflict') return proofOf('ptc', 'conflict', 'composition-conflict', opts, registered)
    if (failure === 'unavailable') return proofOf('ptc', 'missing', 'registry-unavailable', opts, registered)
    return proofOf('ptc', 'unknown', 'unreadable', opts, registered)
  }
  if (programEntry === undefined || programEntry === null) {
    return proofOf('ptc', 'missing', 'ptc-entry-missing', opts, registered)
  }
  if (!isNamedEntry(programEntry) || programEntry.name !== 'run_code') {
    return proofOf('ptc', 'unknown', 'unreadable', opts, registered)
  }
  if (step !== undefined) {
    const declared = step.declarations.find(entry =>
      isNamedEntry(entry) && entry.name === 'run_code')
    if (declared === undefined) return proofOf('ptc', 'missing', 'ptc-step-entry', opts, registered)
    if (declared !== programEntry) {
      return proofOf('ptc', 'missing', 'ptc-step-outer-replaced', opts, registered)
    }
  }
  if (typeof root.bindings !== 'function') {
    return proveWrappedBinding(root, programEntry, tools, agent, owned, targetName, step, registered)
  }
  let bindings
  try {
    bindings = step === undefined ? root.bindings(agent) : root.bindings(agent, step.toolStep)
  } catch (error) {
    const failure = readFailure(error)
    if (failure === 'conflict') return proofOf('ptc', 'conflict', PTCliveSource, opts, registered)
    if (failure === 'unavailable') return proofOf('ptc', 'missing', 'registry-unavailable', opts, registered)
    return proofOf('ptc', 'unknown', 'unreadable', opts, registered)
  }
  if (!Array.isArray(bindings)) return proofOf('ptc', 'unknown', 'unreadable', opts, registered)
  let matched = []
  for (const entry of bindings) {
    if (!isNamedEntry(entry)) return proofOf('ptc', 'unknown', 'unreadable', opts, registered)
    if (entry.name === targetName) matched.push(entry)
  }
  if (matched.length > 1) return proofOf('ptc', 'conflict', PTCliveSource, opts, registered)
  if (matched.length === 0) return proofOf('ptc', 'missing', PTCliveSource, opts, registered)
  if (derivesFromOwnedDefinition(matched[0], owned)) {
    return rememberOwnReference(proofOf('ptc', 'own', PTCliveSource, {
      ...opts,
      identity: matched[0] === owned ? 'direct' : 'origin',
    }, registered), matched[0])
  }
  return proofOf('ptc', 'conflict', PTCliveSource, opts, registered)
}

function classifyNative(tools, agent, targetName, owned, registered, entries) {
  const liveOpts = {}
  let resolved
  let hasResolved = false
  if (typeof tools.get === 'function') {
    try {
      resolved = tools.get(targetName, agent)
      hasResolved = true
    } catch (error) {
      const failure = readFailure(error)
      if (failure === 'conflict') return proofOf('native', 'conflict', 'composition-conflict', liveOpts, registered)
      if (failure === 'unavailable') return proofOf('unknown', 'missing', 'registry-unavailable', liveOpts, registered)
      return proofOf('unknown', 'unknown', 'unreadable', liveOpts, registered)
    }
  }
  if (!hasResolved) {
    const matched = entries.filter(entry => entry.name === targetName)
    if (matched.length > 1) return proofOf('native', 'conflict', 'composition-conflict', liveOpts, registered)
    resolved = matched[0]
  }
  if (resolved === undefined || resolved === null) {
    return proofOf('native', 'missing', 'native-resolved', liveOpts, registered)
  }
  if (!isNamedEntry(resolved) || resolved.name !== targetName) {
    return proofOf('native', 'unknown', 'unreadable', liveOpts, registered)
  }
  if (derivesFromOwnedDefinition(resolved, owned)) {
    return rememberOwnReference(proofOf('native', 'own', 'native-resolved', {
      ...liveOpts,
      identity: resolved === owned ? 'direct' : 'origin',
    }, registered), resolved)
  }
  return proofOf('native', 'conflict', 'native-resolved', liveOpts, registered)
}

function classifyLive(tools, agent, targetName, owned, registered) {
  if (!isDefinitionLike(tools) || !isDefinitionLike(agent)) {
    return proofOf('unknown', 'unknown', 'unreadable', {}, registered)
  }
  const visible = readVisibleEntries(tools, agent)
  if (visible.failure !== undefined) {
    if (visible.failure === 'conflict') return proofOf('native', 'conflict', 'composition-conflict', {}, registered)
    if (visible.failure === 'unavailable') return proofOf('unknown', 'missing', 'registry-unavailable', {}, registered)
    return proofOf('unknown', 'unknown', 'unreadable', {}, registered)
  }
  const entries = visible.entries
  const transport = entries.length === 1 && PTC_TRANSPORT_TOOL_NAMES.includes(entries[0].name)
  if (transport) return classifyPtc(tools, agent, targetName, owned, registered, undefined)
  return classifyNative(tools, agent, targetName, owned, registered, entries)
}

export function classifyToolOwnership(options = {}) {
  const tools = options?.tools
  const agent = options?.agent
  const targetName = options?.name
  const owned = options?.owned
  const registered = options?.registered === true
  if (typeof targetName !== 'string' || targetName === '' || !isDefinitionLike(owned)) {
    return proofOf('unknown', 'unknown', 'unreadable', {}, registered)
  }
  const live = classifyLive(tools, agent, targetName, owned, registered)
  const step = capturedStepOf(options?.toolStep, agent)
  let effective = live
  let capturedStep = false
  if (step !== undefined) {
    if (live.route === 'ptc' && live.source !== 'opaque-wrapper' && live.source !== 'unreadable'
      && live.source !== 'composition-conflict' && live.source !== 'registry-unavailable') {
      const pinned = classifyPtc(tools, agent, targetName, owned, registered, step)
      effective = pinned
      capturedStep = pinned.capturedStep === true
    } else if (live.route === 'native') {
      const matched = step.declarations.filter(entry => isNamedEntry(entry) && entry.name === targetName)
      const declaresPtcEntry = step.declarations.some(entry =>
        isNamedEntry(entry) && PTC_TRANSPORT_TOOL_NAMES.includes(entry.name))
      const opts = { capturedStep: true }
      if (declaresPtcEntry && matched.length === 0) {
        effective = proofOf('ptc', 'unknown', 'ptc-step-root-changed', {
          capturedStep: true,
          transport: 'run_code',
        }, registered)
      } else if (matched.length > 1) {
        effective = proofOf('native', 'conflict', 'native-step-declarations', opts, registered)
      } else if (matched.length === 0) {
        effective = proofOf('native', 'missing', 'native-step-declarations', opts, registered)
      } else if (derivesFromOwnedDefinition(matched[0], owned)) {
        effective = rememberOwnReference(proofOf('native', 'own', 'native-step-declarations', {
          ...opts,
          identity: matched[0] === owned ? 'direct' : 'origin',
        }, registered), matched[0])
      } else {
        effective = proofOf('native', 'conflict', 'native-step-declarations', opts, registered)
      }
      capturedStep = true
    }
  }
  const knownState = state => state === 'own' || state === 'conflict' || state === 'missing'
  const knownRoute = route => route === 'native' || route === 'ptc'
  let stale = false
  if (capturedStep && ['ptc-step-outer-replaced', 'ptc-step-binding-replaced'].includes(effective.source)) {
    stale = true
  } else if (capturedStep && effective.source === 'ptc-step-root-changed'
    && knownRoute(live.route) && live.route !== effective.route && knownState(live.state)) {
    stale = true
  } else if (capturedStep && knownState(effective.state) && knownState(live.state)) {
    const effectiveOwn = effective.state === 'own'
    const liveOwn = live.state === 'own'
    if (effectiveOwn !== liveOwn) {
      stale = true
    } else if (knownRoute(effective.route) && knownRoute(live.route) && effective.route !== live.route) {
      stale = true
    } else if (!effectiveOwn && effective.state !== live.state) {
      stale = true
    } else if (effectiveOwn && ownReferencesDiffer(effective, live)) {
      stale = true
    }
  }
  const held = options?.heldDefinition
  if (isDefinitionLike(held) && knownState(effective.state) && knownRoute(effective.route)) {
    const heldOwn = derivesFromOwnedDefinition(held, owned)
    const effectiveOwn = effective.state === 'own'
    if (heldOwn !== effectiveOwn) stale = true
    else if (effectiveOwn) {
      const effectiveReference = ownReferences.get(effective)
      if (effectiveReference !== undefined && held !== effectiveReference) stale = true
    }
  }
  effective.stale = stale
  return effective
}
