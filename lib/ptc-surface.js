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
