import { isDeepStrictEqual } from 'node:util'
import { validateMemberPermissions } from './member-permissions.js'
import { derivesFromOwnedDefinition, readPtcBindingRoot, readPtcBindings, serviceOf } from './ptc-surface.js'
import { isNonBlankString, isPlainObject } from './runtime-contract.js'
import { isChildDeniedToolName, isMediaReadToolName, MCP_TOOL_PREFIX, memberToolSelection, READ_TOOLS, roleToolPolicy } from './tool-policy.js'

const { scopeParentOf } = await import('@deepseek-ai/dsh-scope').catch(() => ({}))
const PATH = '/api/dsh-auto-slim/member-tools'
const GROUPS = ['readOnly', 'librarian', 'designer', 'fixer'].map(key => {
  const role = key === 'readOnly' ? 'oracle' : key
  const minimum = memberToolSelection(role, { memberPermissions: { [key]: [] } })
  return { key, minimum, ...roleToolPolicy(role) }
})

function describe(id, inheritedReader) {
  let service
  if (id.toLowerCase().startsWith(MCP_TOOL_PREFIX)) {
    try {
      validateMemberPermissions({ readOnly: [id] })
      service = id.split('__')[1]
    } catch {
      // Ambiguous service names stay visible but cannot be selected.
    }
  }
  const required = []
  const defaults = []
  for (const group of GROUPS) {
    if (group.minimum.has(id)) required.push(group.key)
    // The client intersects MCP candidates with the draft service and role policies.
    if (service || inheritedReader || group.kind === 'write' || group.readTools.includes(id)) defaults.push(group.key)
  }
  const kind = service ? 'mcp' : required.length || id === 'platform_search' ? 'builtin' : 'unverified'
  return { id, kind, required, defaults, selectable: kind === 'unverified' ? [] : defaults, ...(service && { service }) }
}

function isRoot(agent) {
  const session = agent?.session
  const header = session?.header
  return isNonBlankString(session?.id) && isPlainObject(header)
    && (agent.id === undefined || agent.id === session.id)
    && (header.id === undefined || header.id === session.id)
    && [header, session].every(source => source.origin === undefined && source.parentSession === undefined
      && (source.delegationDepth === undefined || source.delegationDepth === 0))
}

// Mirror the inherited media exception, never a grant for a custom selection.
function inheritsReader(tools, agent, id, entry) {
  if (!isMediaReadToolName(id) || READ_TOOLS.includes(id) || entry?.name !== id) return false
  try {
    const { registrations } = tools
    if (typeof registrations?.get !== 'function') return false
    let anchor = registrations.get(id)
    if (anchor == null) {
      const parent = scopeParentOf?.(agent)
      if (parent != null) anchor = registrations.get(id, parent)
    }
    if (anchor == null && tools.layers) {
      const own = tools.layers.peek(agent)
      for (const layer of tools.layers.chainLayers(agent).toReversed()) {
        if (layer === own) continue
        anchor = layer.candidate(id, undefined)
        if (anchor !== undefined) break
      }
    }
    if (anchor?.name !== id || !derivesFromOwnedDefinition(entry, anchor)) return false
    const scoped = registrations.get(id, agent)
    return scoped?.name === id && derivesFromOwnedDefinition(scoped, anchor)
  } catch {
    return false
  }
}

function visibleTools(agent) {
  const tools = serviceOf(agent.ctx, 'tools')
  let entries = tools?.getAll?.(agent)
  if (!Array.isArray(entries)) return
  if (entries.length === 1 && (entries[0] === 'run_code' || entries[0]?.name === 'run_code')) {
    const root = readPtcBindingRoot(tools, agent)
    // Omit tools so a missing binding list cannot fall back to registrations.
    entries = readPtcBindings(root, agent)
    if (!entries) return
  }
  const definitions = new Map()
  for (const entry of entries) {
    const id = typeof entry === 'string' ? entry : entry?.name
    if (typeof id !== 'string' || !id || /[\s\x00-\x1f\x7f]/.test(id) || definitions.has(id)) return
    definitions.set(id, entry)
  }
  return [...definitions.keys()].filter(id => !/^(slim_auto|run_code$)/i.test(id) && !isChildDeniedToolName(id)).sort()
    .map(id => describe(id, inheritsReader(tools, agent, id, definitions.get(id))))
}

function catalog(ctx) {
  const agents = serviceOf(ctx, 'agents')?.list?.()
  if (!Array.isArray(agents)) return
  let rows
  for (const agent of agents) {
    if (!isRoot(agent)) continue
    const next = visibleTools(agent)
    if (!next || (rows && !isDeepStrictEqual(rows, next))) return
    rows = next
  }
  return rows
}

export function mountMemberToolsApi(connection, ctx) {
  const headers = { 'cache-control': 'no-store' }
  return connection.fetch.register({
    path: PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch(request) {
      if (request.method !== 'GET') return Response.json({ error: 'methodNotAllowed' }, { status: 405, headers })
      try {
        if (new URL(request.url).pathname !== PATH) return Response.json({ error: 'notFound' }, { status: 404, headers })
        const tools = catalog(ctx)
        if (tools) return Response.json({ tools }, { headers })
      } catch {
      }
      return Response.json({ error: 'unavailable' }, { status: 503, headers })
    },
  })
}
