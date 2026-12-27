
import { isPlainObject } from './runtime-contract.js'
import { SLIM_AUTO_ORCHESTRATOR_TOOL_NAME } from './tool-names.js'

const SELF_ENTRY_ID = 'auto-slim'
const SELF_PACKAGE = 'dsh-auto-slim'
const LOADED_STATES = new Set([0, 1, 2])

const CONFLICT_PACKAGES = [
  { id: 'dsh-opencode-slim', packages: ['dsh-opencode-slim'], entryIds: ['opencode-slim'] },
  {
    id: 'oh-my-dsh-slim',
    packages: ['oh-my-dsh-slim'],
    entryIds: ['oh-my-dsh-slim', 'oh-my-dsh-slim-profiles', 'preset-oh-my-dsh-slim'],
  },
  { id: 'dsh-auto-effort', packages: ['dsh-auto-effort'], entryIds: ['auto-effort'] },
  { id: 'dsh-token-usage', packages: ['dsh-token-usage'], entryIds: ['dsh-token-usage'] },
]

const COUNCIL_TOOL_NAME = /^(?:subagent_)?council(?:lor)?(?:[_-][a-z0-9]+)*$/

function loaderOf(ctx) {
  if (ctx === null || ctx === undefined) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const loader = ctx.get('loader')
      if (loader !== undefined && loader !== null) return loader
    }
  } catch {
  }
  try {
    return ctx.loader
  } catch {
    return undefined
  }
}

function entryLocalId(entry) {
  if (typeof entry?.options?.id === 'string') return entry.options.id
  if (typeof entry?.id !== 'string') return undefined
  const separator = entry.id.lastIndexOf(':')
  return separator === -1 ? entry.id : entry.id.slice(separator + 1)
}

function rootScopedEntries(loader, entries) {
  const include = entries.find(entry =>
    entry?.parent?.tree === loader
    && entry?.options?.id === 'include'
    && (entry?.options?.name === 'cordis:include'
      || entry?.options?.name === '@deepseek-ai/cordis-plugin-include'))
  const profileTree = include?.subtree
  if (profileTree === undefined || profileTree === null) return entries
  return entries.filter(entry =>
    entry?.parent?.tree === loader || entry?.parent?.tree === profileTree)
}

function isLiveEntry(entry) {
  if (entry === null || typeof entry !== 'object') return false
  try {
    if (entry.disabled) return false
  } catch {
    return false
  }
  if (entry.options?.disabled === true || entry.options?.group === true) return false
  const fiber = entry.fiber
  if (fiber === null || fiber === undefined || typeof fiber !== 'object') return false
  return LOADED_STATES.has(fiber.state)
}

function packageNameMatches(name, packageName) {
  return name === packageName || name.startsWith(`${packageName}/`)
}

function conflictPackageOf(entry) {
  const name = entry?.options?.name
  const id = entryLocalId(entry)
  for (const plugin of CONFLICT_PACKAGES) {
    if (typeof name === 'string' && plugin.packages.some(pkg => packageNameMatches(name, pkg))) {
      return plugin.id
    }
    if (id !== undefined && plugin.entryIds.includes(id)) return plugin.id
  }
  return undefined
}

function selfState(ctx, loader) {
  const fiber = ctx?.fiber
  const entry = fiber?.entry
  let id = entry?.id
  if (id === undefined && loader !== null && loader !== undefined
    && typeof loader.locate === 'function' && fiber !== undefined) {
    try {
      id = loader.locate(fiber)
    } catch {
      id = undefined
    }
  }
  return { entry, fiber, id }
}

function isSelfEntry(entry, self) {
  if (self.entry !== undefined && entry === self.entry) return true
  if (self.fiber !== undefined && entry?.fiber === self.fiber) return true
  if (self.id !== undefined && entry?.id === self.id) return true
  if (entryLocalId(entry) === SELF_ENTRY_ID) return true
  const name = entry?.options?.name
  return typeof name === 'string' && packageNameMatches(name, SELF_PACKAGE)
}

function isConflictToolName(name) {
  return name === SLIM_AUTO_ORCHESTRATOR_TOOL_NAME || name === 'slim_auto_delegate' || name === 'pipeline' || COUNCIL_TOOL_NAME.test(name)
}

export function detectConflicts(ctx, toolNames = []) {
  const found = new Set()
  const loader = loaderOf(ctx)
  if (loader !== undefined && loader !== null && typeof loader.entries === 'function') {
    const entries = [...loader.entries()]
    const self = selfState(ctx, loader)
    for (const entry of rootScopedEntries(loader, entries)) {
      if (!isLiveEntry(entry) || isSelfEntry(entry, self)) continue
      const conflict = conflictPackageOf(entry)
      if (conflict !== undefined) found.add(conflict)
    }
  }
  if (Array.isArray(toolNames)) {
    for (const name of toolNames) {
      if (typeof name === 'string' && isConflictToolName(name)) found.add(name)
    }
  }
  return [...found].sort()
}

function previewModelRef(value) {
  if (value === 'inherit') return 'inherit'
  if (isPlainObject(value)
    && typeof value.provider === 'string'
    && typeof value.model === 'string') {
    return { provider: value.provider, model: value.model }
  }
  return undefined
}

function previewFallbacks(value) {
  if (!Array.isArray(value)) return undefined
  const fallbacks = []
  for (const item of value) {
    if (!isPlainObject(item)) continue
    const fallback = {}
    if (typeof item.provider === 'string') fallback.provider = item.provider
    if (typeof item.model === 'string') fallback.model = item.model
    if (typeof item.effort === 'string') fallback.effort = item.effort
    fallbacks.push(fallback)
  }
  return fallbacks
}

function previewExternalTools(value) {
  if (value === 'all') return 'all'
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return [...value]
  return undefined
}

function previewSchemeRoles(raw) {
  const roles = []
  if (!Array.isArray(raw.schemes)) return roles
  for (const scheme of raw.schemes) {
    if (!isPlainObject(scheme) || !isPlainObject(scheme.specialists)) continue
    const schemeId = typeof scheme.id === 'string' && scheme.id !== '' ? scheme.id : undefined
    for (const [id, assignment] of Object.entries(scheme.specialists)) {
      if (id === '' || !isPlainObject(assignment)) continue
      const role = { id }
      if (schemeId !== undefined) role.scheme = schemeId
      if (typeof assignment.enabled === 'boolean') role.enabled = assignment.enabled
      const model = previewModelRef(assignment.model)
      if (model !== undefined) role.model = model
      if (typeof assignment.effort === 'string') role.effort = assignment.effort
      const fallbacks = previewFallbacks(assignment.fallbacks)
      if (fallbacks !== undefined) role.fallbacks = fallbacks
      const externalTools = previewExternalTools(assignment.externalTools)
      if (externalTools !== undefined) role.externalTools = externalTools
      roles.push(role)
    }
  }
  return roles
}

function previewFlatRoles(raw) {
  const roles = []
  if (!isPlainObject(raw.roles)) return roles
  for (const [id, role] of Object.entries(raw.roles)) {
    if (id === '' || !isPlainObject(role)) continue
    const preview = { id }
    if (typeof role.enabled === 'boolean') preview.enabled = role.enabled
    if (typeof role.provider === 'string' && role.provider !== ''
      && typeof role.model === 'string' && role.model !== '') {
      preview.model = { provider: role.provider, model: role.model }
    }
    if (typeof role.effort === 'string') preview.effort = role.effort
    roles.push(preview)
  }
  return roles
}

function previewJudgeRoute(value) {
  if (typeof value === 'string') {
    const wanted = value.trim()
    if (wanted === '' || /^model$/i.test(wanted)) return { mode: 'follow' }
    const separator = wanted.indexOf('/')
    if (separator > 0) {
      return {
        mode: 'explicit',
        provider: wanted.slice(0, separator),
        model: wanted.slice(separator + 1),
      }
    }
    return { mode: 'current-provider', model: wanted }
  }
  if (isPlainObject(value)
    && typeof value.provider === 'string' && value.provider !== ''
    && typeof value.model === 'string' && value.model !== '') {
    return { mode: 'explicit', provider: value.provider, model: value.model }
  }
  return null
}

function previewJudgeModel(raw) {
  const candidates = []
  if (Object.hasOwn(raw, 'judgeModel')) candidates.push(raw.judgeModel)
  if (isPlainObject(raw.auto) && Object.hasOwn(raw.auto, 'judgeModel')) {
    candidates.push(raw.auto.judgeModel)
  }
  for (const candidate of candidates) {
    const route = previewJudgeRoute(candidate)
    if (route !== null) return route
  }
  return null
}

export function previewLegacyConfig(raw) {
  if (!isPlainObject(raw)) return { roles: [], judgeModel: null }
  return {
    roles: [...previewSchemeRoles(raw), ...previewFlatRoles(raw)],
    judgeModel: previewJudgeModel(raw),
  }
}
