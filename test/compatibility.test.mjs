import assert from 'node:assert/strict'
import test from 'node:test'
import { detectConflicts, previewLegacyConfig } from '../lib/compatibility.js'

function activeEntry(id, name, { state = 2, disabled = false, noFiber = false, group = false } = {}) {
  const entry = {
    id: `include:${id}`,
    options: { id, name, ...(group ? { group: true } : {}) },
    disabled,
  }
  if (!noFiber) entry.fiber = { state, uid: state === 4 ? null : 1 }
  return entry
}

function createCtx(entries, { loader: explicitLoader, self } = {}) {
  const loader = explicitLoader ?? { entries: () => entries }
  return {
    loader,
    get(name) {
      return name === 'loader' ? loader : undefined
    },
    ...(self === undefined ? {} : { fiber: { entry: self } }),
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) deepFreeze(child, seen)
  return Object.freeze(value)
}

test('ignores self, dsh-opencode-go, disabled, unloaded, failed, disposed and nested-include rows', () => {
  const loader = {}
  const profileTree = {}
  const nestedTree = {}
  const include = {
    id: 'include',
    options: { id: 'include', name: 'cordis:include' },
    disabled: false,
    parent: { tree: loader },
    subtree: profileTree,
    fiber: { state: 2, uid: 1 },
  }
  const profile = entry => ({ ...entry, parent: { tree: profileTree } })
  const nested = entry => ({ ...entry, parent: { tree: nestedTree } })
  const nestedInclude = {
    id: 'include:nested',
    options: { id: 'nested', name: 'cordis:include' },
    disabled: false,
    parent: { tree: profileTree },
    subtree: nestedTree,
    fiber: { state: 2, uid: 1 },
  }
  const throwingDisabled = activeEntry('throwing-disabled', 'dsh-token-usage')
  Object.defineProperty(throwingDisabled, 'disabled', {
    enumerable: true,
    get() {
      throw new Error('disabled expression failed')
    },
  })
  throwingDisabled.parent = { tree: profileTree }
  const self = profile(activeEntry('auto-slim', 'dsh-auto-slim'))
  const entries = [
    include,
    self,
    profile(activeEntry('opencode-go', 'dsh-opencode-go')),
    profile(activeEntry('opencode-slim', 'dsh-opencode-slim', { disabled: true })),
    profile(activeEntry('oh-my-dsh-slim', 'oh-my-dsh-slim', { noFiber: true })),
    profile(activeEntry('auto-effort', 'dsh-auto-effort', { state: 3 })),
    profile(activeEntry('dsh-token-usage', 'dsh-token-usage', { state: 4 })),
    throwingDisabled,
    profile(activeEntry('group-row', 'dsh-token-usage', { group: true })),
    nestedInclude,
    nested(activeEntry('nested-opencode', 'dsh-opencode-slim')),
    profile(activeEntry('unloading', 'dsh-token-usage', { state: 5 })),
  ]
  const ctx = createCtx(entries, { loader, self })
  assert.deepEqual(detectConflicts(ctx), [])
  assert.deepEqual(detectConflicts(ctx, ['read', 'subagent_explorer', 'dsh-opencode-go']), [])
})

test('reports active legacy plugins once and ignores dsh-opencode-go', () => {
  const entries = [
    activeEntry('opencode-slim', 'dsh-opencode-slim'),
    activeEntry('preset-oh-my-dsh-slim', 'oh-my-dsh-slim/preset'),
    activeEntry('oh-my-dsh-slim-profiles', 'oh-my-dsh-slim/profile-registry'),
    activeEntry('oh-my-dsh-slim', 'oh-my-dsh-slim'),
    activeEntry('auto-effort', 'dsh-auto-effort'),
    activeEntry('dsh-token-usage', 'dsh-token-usage'),
    activeEntry('opencode-go', 'dsh-opencode-go'),
  ]
  const ctx = createCtx(entries)
  assert.deepEqual(detectConflicts(ctx), [
    'dsh-auto-effort',
    'dsh-opencode-slim',
    'dsh-token-usage',
    'oh-my-dsh-slim',
  ])
})

test('includes pending, loading and active entries but skips failed, disposed and unloading ones', () => {
  const pending = createCtx([activeEntry('opencode-slim', 'dsh-opencode-slim', { state: 0 })])
  const loading = createCtx([activeEntry('oh-my-dsh-slim', 'oh-my-dsh-slim', { state: 1 })])
  assert.deepEqual(detectConflicts(pending), ['dsh-opencode-slim'])
  assert.deepEqual(detectConflicts(loading), ['oh-my-dsh-slim'])
  for (const state of [3, 4, 5]) {
    assert.deepEqual(
      detectConflicts(createCtx([activeEntry('dsh-token-usage', 'dsh-token-usage', { state })])),
      [],
    )
  }
  assert.deepEqual(detectConflicts(createCtx([activeEntry('dsh-token-usage', 'dsh-token-usage', { noFiber: true })])), [])
})

test('recognizes conflicts by entry id and excludes the self entry by identity', () => {
  const byId = createCtx([activeEntry('auto-effort', 'alias-without-package-name')])
  assert.deepEqual(detectConflicts(byId), ['dsh-auto-effort'])

  const self = activeEntry('opencode-slim', 'dsh-opencode-slim')
  const bySelf = createCtx([self], { self })
  assert.deepEqual(detectConflicts(bySelf), [])
})

test('reports prefixed delegation entries, pipeline and council-family conflicts once while ignoring superseded bare names', () => {
  const tools = [
    'orchestrator', 'slim_council', 'report_to_parent',
    'slim_auto_orchestrator', 'slim_auto_council', 'slim_auto_feedback',
    'slim_auto_delegate', 'pipeline', 'council', 'subagent_council',
    'councillor_alpha', 'subagent_councillor_epsilon', 'slim_auto_orchestrator',
    'council_synthesizer', 'read', 'unrelated_council', 'subagent_oracle',
  ]
  assert.deepEqual(detectConflicts(createCtx([]), tools), [
    'council',
    'council_synthesizer',
    'councillor_alpha',
    'pipeline',
    'slim_auto_delegate',
    'slim_auto_orchestrator',
    'subagent_council',
    'subagent_councillor_epsilon',
  ])
})

test('previews scheme roles through a whitelist without mutating the input or leaking secrets', () => {
  const raw = {
    schemes: [{
      id: 'default',
      name: 'Default',
      schemeSecret: 'SCHEME_SECRET',
      specialists: {
        explorer: {
          enabled: true,
          model: { provider: 'provider-a', model: 'org/model-x' },
          effort: 'high',
          fallbacks: [
            { provider: 'provider-b', model: 'fallback/model-y', effort: 'low', apiKey: 'FALLBACK_SECRET' },
            'placeholder',
          ],
          externalTools: ['search', 'read'],
          promptAppend: 'PROMPT_SECRET',
          apiKey: 'ROLE_SECRET',
        },
        oracle: { enabled: false, model: 'inherit', effort: 'default', fallbacks: [], externalTools: 'all' },
        ignored: null,
      },
    }],
    judgeModel: 'openrouter/deepseek/deepseek-v3',
    auto: { judgeModel: 'nested-ignored', timeoutMs: 3000, apiKey: 'AUTO_SECRET' },
    apiKey: 'TOP_SECRET',
    mcpServers: { local: { command: 'x', args: ['TOKEN_SECRET'] } },
  }
  const before = JSON.stringify(raw)
  deepFreeze(raw)
  const preview = previewLegacyConfig(raw)

  assert.deepEqual(preview, {
    roles: [
      {
        id: 'explorer',
        scheme: 'default',
        enabled: true,
        model: { provider: 'provider-a', model: 'org/model-x' },
        effort: 'high',
        fallbacks: [{ provider: 'provider-b', model: 'fallback/model-y', effort: 'low' }],
        externalTools: ['search', 'read'],
      },
      {
        id: 'oracle',
        scheme: 'default',
        enabled: false,
        model: 'inherit',
        effort: 'default',
        fallbacks: [],
        externalTools: 'all',
      },
    ],
    judgeModel: { mode: 'explicit', provider: 'openrouter', model: 'deepseek/deepseek-v3' },
  })
  assert.equal(JSON.stringify(raw), before)
  for (const secret of ['SCHEME_SECRET', 'FALLBACK_SECRET', 'PROMPT_SECRET', 'ROLE_SECRET', 'AUTO_SECRET', 'TOP_SECRET', 'TOKEN_SECRET', 'nested-ignored']) {
    assert.equal(JSON.stringify(preview).includes(secret), false, secret)
  }
  assert.notEqual(preview.roles[0].model, raw.schemes[0].specialists.explorer.model)
  assert.notEqual(preview.roles[0].fallbacks, raw.schemes[0].specialists.explorer.fallbacks)
})

test('previews flat roles with provider/model semantics and no unrelated fields', () => {
  const raw = deepFreeze({
    roles: {
      explorer: {
        enabled: true,
        provider: 'p1',
        model: 'model-one',
        effort: 'high',
        tools: ['read'],
        deny: ['bash'],
        mcps: ['docs'],
        temperature: 0.2,
        apiKey: 'ROLE_SECRET',
      },
      fixer: { provider: 'p2', effort: 'low' },
      oracle: { model: 'model-two' },
      designer: 'not-an-object',
    },
    mcpServers: { docs: { headers: { Authorization: 'MCP_SECRET' } } },
  })
  const preview = previewLegacyConfig(raw)
  assert.deepEqual(preview, {
    roles: [
      {
        id: 'explorer',
        enabled: true,
        model: { provider: 'p1', model: 'model-one' },
        effort: 'high',
      },
      { id: 'fixer', effort: 'low' },
      { id: 'oracle' },
    ],
    judgeModel: null,
  })
  assert.equal(JSON.stringify(preview).includes('ROLE_SECRET'), false)
  assert.equal(JSON.stringify(preview).includes('MCP_SECRET'), false)
})

test('previews librarian roles from legacy schemes and flat role maps without leaking secrets', () => {
  const raw = deepFreeze({
    schemes: [{
      id: 'default',
      name: 'Default',
      specialists: {
        explorer: { enabled: true, model: 'inherit' },
        librarian: {
          enabled: true,
          model: { provider: 'docs', model: 'official' },
          effort: 'high',
          fallbacks: [
            { provider: 'p2', model: 'm2', effort: 'low', apiKey: 'LIB_FALLBACK_SECRET' },
            { provider: 'p3', model: 'm3' },
          ],
          externalTools: ['search', 'read'],
          promptAppend: 'LEGACY_PROMPT_SECRET',
          apiKey: 'LIB_ROLE_SECRET',
        },
      },
    }],
    roles: {
      librarian: {
        enabled: false,
        provider: 'flat-p',
        model: 'flat-m',
        effort: 'low',
        apiKey: 'FLAT_ROLE_SECRET',
      },
    },
    apiKey: 'TOP_SECRET',
  })
  const preview = previewLegacyConfig(raw)
  assert.deepEqual(preview, {
    roles: [
      { id: 'explorer', scheme: 'default', enabled: true, model: 'inherit' },
      {
        id: 'librarian',
        scheme: 'default',
        enabled: true,
        model: { provider: 'docs', model: 'official' },
        effort: 'high',
        fallbacks: [
          { provider: 'p2', model: 'm2', effort: 'low' },
          { provider: 'p3', model: 'm3' },
        ],
        externalTools: ['search', 'read'],
      },
      {
        id: 'librarian',
        enabled: false,
        model: { provider: 'flat-p', model: 'flat-m' },
        effort: 'low',
      },
    ],
    judgeModel: null,
  })
  for (const secret of ['LIB_FALLBACK_SECRET', 'LEGACY_PROMPT_SECRET', 'LIB_ROLE_SECRET', 'FLAT_ROLE_SECRET', 'TOP_SECRET']) {
    assert.equal(JSON.stringify(preview).includes(secret), false, secret)
  }
})

test('preserves legacy judgeModel route semantics and model-name slashes', () => {
  const cases = [
    [{}, null],
    [{ judgeModel: '' }, { mode: 'follow' }],
    [{ judgeModel: '   ' }, { mode: 'follow' }],
    [{ judgeModel: 'model' }, { mode: 'follow' }],
    [{ judgeModel: 'MODEL' }, { mode: 'follow' }],
    [{ judgeModel: 'deepseek-flash' }, { mode: 'current-provider', model: 'deepseek-flash' }],
    [{ judgeModel: 'openrouter/deepseek/deepseek-v3' }, { mode: 'explicit', provider: 'openrouter', model: 'deepseek/deepseek-v3' }],
    [{ judgeModel: '  provider/a/b  ' }, { mode: 'explicit', provider: 'provider', model: 'a/b' }],
    [{ judgeModel: 42 }, null],
    [{ auto: { judgeModel: 'deepseek-chat' } }, { mode: 'current-provider', model: 'deepseek-chat' }],
    [{ auto: { judgeModel: { provider: 'p', model: 'org/m' } } }, { mode: 'explicit', provider: 'p', model: 'org/m' }],
    [{ judgeModel: 'model', auto: { judgeModel: 'nested' } }, { mode: 'follow' }],
    [{ judgeModel: '', auto: { judgeModel: 'nested' } }, { mode: 'follow' }],
  ]
  for (const [raw, expected] of cases) {
    assert.deepEqual(previewLegacyConfig(raw), { roles: [], judgeModel: expected })
  }
})

test('returns an empty preview for a non-object and does not retain references', () => {
  assert.deepEqual(previewLegacyConfig(null), { roles: [], judgeModel: null })
  assert.deepEqual(previewLegacyConfig([]), { roles: [], judgeModel: null })

  const raw = {
    schemes: [{
      id: 'default',
      specialists: {
        explorer: { model: { provider: 'p', model: 'm' }, fallbacks: [{ provider: 'p2', model: 'm2' }] },
      },
    }],
  }
  const preview = previewLegacyConfig(raw)
  preview.roles[0].model.provider = 'changed'
  preview.roles[0].fallbacks[0].model = 'changed'
  assert.equal(raw.schemes[0].specialists.explorer.model.provider, 'p')
  assert.equal(raw.schemes[0].specialists.explorer.fallbacks[0].model, 'm2')
})
