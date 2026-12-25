/**
 * Live PTC-root surface detection shared by the orchestrator's child
 * restriction and the conversation delegation gate.
 *
 * A PTC-only root exposes exactly one outer tool, run_code; its real
 * bindings live behind the selected PTC root (root.bindings) or, for
 * wrapper roots without bindings, the host's scoped registrations.
 * Anything unreadable is not a confirmed PTC transport.
 *
 * This module is dependency-free apart from the shared transport names so
 * both importers can use it without a cycle.
 */

import { PTC_TRANSPORT_TOOL_NAMES } from './tool-names.js'

/**
 * Resolve a Cordis service through ctx.get() (available without an inject
 * declaration), falling back to the context property. The host's inject guard
 * rejects property access from a plugin context that did not declare it.
 */
export function serviceOf(owner, name) {
  try {
    if (typeof owner?.get === 'function') {
      const service = owner.get(name)
      if (service !== undefined && service !== null) return service
    }
  } catch {
    /* fall through to the property view */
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
    // rc4 scope keys are the Agent object itself (ctx.tools.getAll(agent));
    // omission reads the unscoped view.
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

/**
 * Return the selected root for a child whose only visible entry is run_code.
 * The host registry's private selectBaseRoot() remains feature-detected: no
 * root or a failed read simply falls back to the existing visible-surface
 * verification and its fail-closed refusal.
 */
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

/**
 * Resolved PTC bindings, or null when the list or a definition is unusable.
 * Official PtcToolRegistry roots expose bindings(). Preset adapters (for
 * example super-code's host wrapper) hide that method behind a plain root;
 * their bindings come from the same live scoped registrations the host
 * included in the root, so read those definitions as the fallback.
 */
export function readPtcBindings(root, agent, tools) {
  let bindings
  try {
    bindings = typeof root.bindings === 'function'
      ? root.bindings(agent)
      : tools?.registrations?.getAll?.(agent)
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

/** Names of a PTC root's resolved bindings, or null when they are unusable. */
export function readPtcBindingNames(root, agent, tools) {
  const bindings = readPtcBindings(root, agent, tools)
  return bindings === null ? null : bindings.map(entry => entry.name)
}

/**
 * Strict confirmation that this agent is a PTC-only root: its visible tool
 * surface is exactly the run_code transport and its active bindings can be
 * resolved. Any missing, throwing, malformed, or non-PTC surface fails closed.
 */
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

// ── Effective tool ownership (stage 2) ─────────────────────────────────────
//
// A registration flag or a visible name is not ownership. The functions below
// classify what the selected tool surface actually resolves for one root
// Agent, using only host-provided identities:
//
//   * native: the definition `tools.get(name, agent)` resolves, or the
//     exact entry a captured model step declared; a host execution copy is
//     accepted only through its `origin` chain reaching our definition;
//   * PTC: the selected program entry plus the effective binding list from
//     the official registry's `bindings(agent, toolStep)` (pinned by the
//     captured step when one is supplied);
//   * an rc.4 PTC wrapper can be verified by the selected official program
//     entry's exact-identity predicate. Raw registrations and other opaque
//     wrappers stay unverified for SDK guidance.
//
// Nothing here executes or registers a tool, reads configuration, or infers
// permission/approval. Proofs carry only route/state metadata, never
// definitions. Missing, same-name conflict and unverifiable surfaces stay
// distinct.

const MAX_ORIGIN_DEPTH = 32

/** Whether `entry` is `owned` or a host derivation whose origin chain reaches it. */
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

/** Classify a thrown host registry read without exposing its message. */
function readFailure(error) {
  try {
    const code = typeof error?.code === 'string' ? error.code : ''
    const name = typeof error?.name === 'string' ? error.name : ''
    if (code === 'INVALID_TOOL_COMPOSITION' || name === 'ToolCompositionError') return 'conflict'
    if (code === 'TOOL_REGISTRY_UNAVAILABLE' || name === 'ToolRegistryUnavailableError') return 'unavailable'
  } catch {
    /* fall through to unknown */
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

// Exact definition reference an 'own' proof positively resolved to. Kept out
// of the public proof (metadata only): a same-origin copy and the owned
// definition are both 'own', but a host step admits only the exact definition
// it declared, which is a different reference from a later same-origin copy.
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

// rc.4's official run_code definition exposes an identity predicate even when
// a preset wraps PtcToolRegistry with only get/getAll (e.g. Super Code). Raw
// registration names, rendered SDK text and an unrecognized wrapper are not proof.
const wrapperSteps = new WeakMap()
function proveWrappedBinding(root, programEntry, tools, agent, owned, name, step, registered) {
  const source = step === undefined ? 'ptc-wrapper-live' : 'ptc-wrapper-step'
  const opts = { transport: 'run_code', capturedStep: step !== undefined }
  const unknown = () => proofOf('ptc', 'unknown', 'opaque-wrapper', opts, registered)
  try {
    const entry = root.get?.('run_code', agent)
    if (!isNamedEntry(entry) || entry.name !== 'run_code' || !derivesFromOwnedDefinition(programEntry, entry)) return unknown()
    const symbols = Object.getOwnPropertySymbols(entry).filter(key => key.description === 'PTC SDK binding lookup')
    if (symbols.length !== 1) return unknown()
    const offers = Object.getOwnPropertyDescriptor(entry, symbols[0])?.value
    if (typeof offers !== 'function') return unknown()
    // The host predicate checks exact binding identity after the preset projects
    // registrations. For a derived binding, only use a proven origin chain.
    let actual
    if (offers.call(entry, owned, agent) === true) actual = owned
    else {
      const candidate = tools.registrations?.get?.(name, agent)
      if (isNamedEntry(candidate) && candidate.name === name && offers.call(entry, candidate, agent) === true) actual = candidate
    }
    const make = (state, binding) => rememberOwnReference(proofOf('ptc', state, source, { ...opts,
      ...(state === 'own' && { identity: binding === owned ? 'direct' : 'origin' }),
    }, registered), binding)
    const state = actual === undefined ? 'missing' : derivesFromOwnedDefinition(actual, owned) ? 'own' : 'conflict'
    if (step === undefined) return make(state, actual)
    // Bind this proof to the specific host step. A later change of the live
    // candidate cannot turn a previously hidden tool into a callable one.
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
  // The selected program entry itself must resolve.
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
    // A captured model step holds its own outer declarations; program calls
    // from that step are admitted only through the program entry it captured.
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
    // Hosts without get(): the resolved entry list is the only native view.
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

/**
 * Classify effective ownership of one plugin tool on a root Agent's selected
 * tool surface.
 *
 * @param {object} options
 * @param {object} options.tools - host tools service for the Agent's scope.
 * @param {object} options.agent - root Agent whose surface is classified.
 * @param {string} options.name - plugin tool name to verify.
 * @param {object|Function} options.owned - the exact definition this plugin registered.
 * @param {boolean} [options.registered] - whether this plugin still holds its own registration.
 * @param {object} [options.toolStep] - captured model step (host ToolStep or a test double with agent + declarations).
 * @param {object|Function} [options.heldDefinition] - definition captured by an execution (exec.definition).
 * @returns {{route: 'native'|'ptc'|'unknown', state: 'own'|'conflict'|'missing'|'unknown',
 *   registered: boolean, source: string, capturedStep: boolean, stale: boolean,
 *   transport?: string, identity?: 'direct'|'origin'}} metadata-only proof.
 */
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
      // Only a positively selected native root makes captured root entries
      // native evidence. An unreadable or opaque surface is not proof that a
      // bare run_code step held a native missing orchestrator definition.
      const matched = step.declarations.filter(entry => isNamedEntry(entry) && entry.name === targetName)
      const declaresPtcEntry = step.declarations.some(entry =>
        isNamedEntry(entry) && PTC_TRANSPORT_TOOL_NAMES.includes(entry.name))
      const opts = { capturedStep: true }
      if (declaresPtcEntry && matched.length === 0) {
        // run_code is the reserved PTC program entry and cannot be a native
        // root entry. Such a step was a PTC step whose old registry is no
        // longer selected; its pinned bindings are not readable here, so the
        // effective ownership is unknown (never a native "held missing").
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
  // Staleness is only claimed when both the held/effective ownership and the
  // current live surface are positively known. An unreadable registry, an
  // opaque wrapper or any caught read failure stays "unknown", never stale.
  const knownState = state => state === 'own' || state === 'conflict' || state === 'missing'
  const knownRoute = route => route === 'native' || route === 'ptc'
  let stale = false
  if (capturedStep && ['ptc-step-outer-replaced', 'ptc-step-binding-replaced'].includes(effective.source)) {
    // The host admits only the exact program entry captured by this step.
    stale = true
  } else if (capturedStep && effective.source === 'ptc-step-root-changed'
    && knownRoute(live.route) && live.route !== effective.route && knownState(live.state)) {
    // The captured step was positively a PTC outer step (bare run_code) and
    // the current trusted selection is a different route: entry changed.
    stale = true
  } else if (capturedStep && knownState(effective.state) && knownState(live.state)) {
    const effectiveOwn = effective.state === 'own'
    const liveOwn = live.state === 'own'
    if (effectiveOwn !== liveOwn) {
      stale = true
    } else if (knownRoute(effective.route) && knownRoute(live.route) && effective.route !== live.route) {
      stale = true
    } else if (!effectiveOwn && effective.state !== live.state) {
      // Both are known non-owned states (for example a foreign held entry was
      // removed or a missing entry was replaced by a foreign one).
      stale = true
    } else if (effectiveOwn && ownReferencesDiffer(effective, live)) {
      // Both resolve to own-derived definitions, but the host admits the
      // step's exact declared reference: another same-origin reference is
      // stale even though its origin chain reaches our definition.
      stale = true
    }
  }
  const held = options?.heldDefinition
  if (isDefinitionLike(held) && knownState(effective.state) && knownRoute(effective.route)) {
    const heldOwn = derivesFromOwnedDefinition(held, owned)
    const effectiveOwn = effective.state === 'own'
    if (heldOwn !== effectiveOwn) stale = true
    else if (effectiveOwn) {
      // The execution's captured definition must be the exact reference the
      // effective (pinned) entry resolves to; another same-origin copy is a
      // replacement that the host's exact admission rejects.
      const effectiveReference = ownReferences.get(effective)
      if (effectiveReference !== undefined && held !== effectiveReference) stale = true
    }
  }
  effective.stale = stale
  return effective
}
