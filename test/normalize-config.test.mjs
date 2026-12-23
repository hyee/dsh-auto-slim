// Tests for lib/normalize-config.js.
//
// Differential checks against upstream/config.js are allowed in tests only
// (lib/normalize-config.js itself must stay independent of upstream/ and the
// host). The remaining tests cover preservation of non-upstream config and the
// no-JSON-copy / fast activeSchemeOf implementation contract.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import {
  AGENT_IDS,
  DELEGATION_STRATEGIES,
  MAX_FALLBACKS,
  activeSchemeOf,
  defaultConfig,
  normalizeConfig,
} from '../lib/normalize-config.js'
import * as upstream from '../upstream/config.js'

const clone = (value) => JSON.parse(JSON.stringify(value))

const UPSTREAM_ROLE_IDS = [...upstream.AGENT_IDS]
const DEFAULT_ASSIGNMENT = {
  enabled: true,
  model: 'inherit',
  effort: 'default',
  fallbacks: [],
  externalTools: 'all',
}

/**
 * Compare legacy semantics against upstream: drop the appended librarian role
 * from our normalized output and explicitly fill old-role defaults where the
 * new normalizer fills an empty/missing specialists map.
 */
function oldRoleParityView(config, { fillMissingOldRoles = false } = {}) {
  const view = clone(config)
  for (const scheme of view.schemes) {
    delete scheme.specialists.librarian
    if (fillMissingOldRoles) {
      for (const role of UPSTREAM_ROLE_IDS) {
        if (!(role in scheme.specialists)) scheme.specialists[role] = clone(DEFAULT_ASSIGNMENT)
      }
    }
  }
  return view
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function fullAssignment(overrides = {}) {
  return {
    enabled: true,
    model: { provider: 'deepseek', model: 'deepseek-v4' },
    effort: 'high',
    fallbacks: [
      { provider: 'p1', model: 'm1', effort: 'low' },
      { provider: 'p2', model: 'm2', effort: 'max' },
    ],
    externalTools: ['get_x', 'list_y'],
    ...overrides,
  }
}

/** Upstream-shaped configs (no non-upstream extras) for old-role parity checks. */
function parityFixtures() {
  return [
    ['empty config', {}],
    ['master switch off', { enabled: false }],
    ['non-boolean flags and invalid strategy', { enabled: 'off', specialistsFirst: 0, delegationStrategy: 'turbo' }],
    ...DELEGATION_STRATEGIES.map((strategy) => [`strategy ${strategy}`, { delegationStrategy: strategy }]),
    ['upstream default config', upstream.defaultConfig()],
    ['scheme and role CRUD extras', {
      enabled: true,
      specialistsFirst: false,
      delegationStrategy: 'aggressive',
      activeScheme: 'scheme-2',
      schemes: [
        { id: 'scheme-1', name: 'First', specialists: { explorer: fullAssignment(), oracle: fullAssignment() } },
        { id: 'scheme-2', name: 'Second', extra: { kept: true }, specialists: { fixer: fullAssignment(), custom: { nested: 1 } } },
      ],
      externalToolPolicies: { connected: 'read-only', withdrawn: 'auto', '': 'read-only', bad: 'write' },
    }],
    ['legacy fallback slot and promptAppend', {
      activeScheme: 'legacy',
      schemes: [{
        id: 'legacy',
        name: 'Legacy',
        specialists: {
          fixer: {
            enabled: false,
            model: 'inherit',
            effort: 'low',
            fallbackModel: { provider: 'p', model: 'm' },
            fallbackEffort: 'high',
            externalTools: 'all',
            promptAppend: 'removed',
          },
        },
      }],
      externalToolPolicies: null,
    }],
    ['fallback list repair and cap', {
      schemes: [{
        id: 'default',
        name: 'Default',
        specialists: {
          explorer: {
            fallbacks: [
              { provider: 'p1', model: 'm1', effort: 'low' },
              { provider: 5, model: null, effort: 7 },
              'not-an-object',
              { provider: 'p4', model: 'm4', effort: 'high' },
            ],
          },
          oracle: { fallbacks: ['replaced'], externalTools: ['a', 'b'] },
          designer: { externalTools: [] },
          fixer: { externalTools: ['a', 2] },
          observer: { model: { provider: 'p', model: 'm' }, effort: '', enabled: false },
        },
      }],
      activeScheme: 'missing-scheme',
    }],
    ['duplicate and malformed schemes', {
      activeScheme: 'scheme-1',
      schemes: [
        null,
        'not-a-scheme',
        { id: '', name: 5, specialists: { explorer: { enabled: 'yes' } } },
        { id: 'scheme-1', name: 'One', specialists: null },
        { id: 'scheme-1', name: 'Duplicate', specialists: {} },
        { id: 'scheme-2', name: 'Two', specialists: [] },
        { id: 'scheme-3', name: 'Three' },
      ],
    }],
    ['factory placed after a custom scheme', {
      activeScheme: 'custom',
      schemes: [
        { id: 'custom', name: 'Custom', specialists: { oracle: fullAssignment() } },
        { id: 'default', name: 'Default', specialists: { fixer: { model: 'inherit' } } },
      ],
    }],
    ['malformed top-level fields', {
      enabled: 1,
      activeScheme: 7,
      schemes: 'not-an-array',
      specialistsFirst: null,
      delegationStrategy: null,
      externalToolPolicies: [],
    }],
  ]
}

test('empty or non-object input yields the upstream schema with documented defaults', () => {
  assert.deepEqual(AGENT_IDS, ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian'])
  const expectedSpecialists = {}
  for (const agent of AGENT_IDS) {
    expectedSpecialists[agent] = {
      enabled: true,
      model: 'inherit',
      effort: 'default',
      fallbacks: [],
      externalTools: 'all',
    }
  }
  const expected = {
    enabled: true,
    specialistsFirst: true,
    delegationStrategy: 'balanced',
    activeScheme: 'default',
    schemes: [{ id: 'default', name: '', specialists: expectedSpecialists }],
    externalToolPolicies: {},
  }
  for (const input of [undefined, null, 'garbage', 42, [], [1, 2]]) {
    const config = normalizeConfig(input)
    assert.deepEqual(config, expected, String(input))
    assert.deepEqual(Object.keys(config).sort(), [
      'activeScheme',
      'delegationStrategy',
      'enabled',
      'externalToolPolicies',
      'schemes',
      'specialistsFirst',
    ])
    assert.equal(activeSchemeOf(config), config.schemes[0])
  }
  assert.deepEqual(defaultConfig(), expected)
  assert.notEqual(defaultConfig(), defaultConfig())
  assert.deepEqual(defaultConfig().schemes[0].specialists.librarian, DEFAULT_ASSIGNMENT)
  assert.equal(MAX_FALLBACKS, 3)
})

test('old five roles and remaining values match upstream after dropping librarian', () => {
  for (const [name, raw] of parityFixtures()) {
    const expected = upstream.normalizeConfig(clone(raw))
    const actual = normalizeConfig(clone(raw))
    assert.deepEqual(
      oldRoleParityView(actual),
      oldRoleParityView(expected, { fillMissingOldRoles: true }),
      name,
    )
    assert.equal(activeSchemeOf(actual)?.id, upstream.activeSchemeOf(expected)?.id, name)
  }
})

test('fills all six specialist defaults when specialists is missing or malformed', () => {
  for (const specialists of [undefined, null, 'bad', [], 7, {}]) {
    const scheme = { id: 'legacy', name: 'Legacy' }
    if (specialists !== undefined) scheme.specialists = specialists
    const config = normalizeConfig({ activeScheme: 'legacy', schemes: [scheme] })
    const roleMap = config.schemes[0].specialists
    assert.deepEqual(Object.keys(roleMap).sort(), [...AGENT_IDS].sort(), String(specialists))
    for (const role of AGENT_IDS) {
      assert.deepEqual(roleMap[role], DEFAULT_ASSIGNMENT, `${role}: ${String(specialists)}`)
    }
  }
  for (const input of [undefined, null, 'bad', 42, [], { schemes: 'bad' }]) {
    const config = normalizeConfig(input)
    assert.deepEqual(Object.keys(config.schemes[0].specialists).sort(), [...AGENT_IDS].sort())
  }
})

test('preserves every existing field of the five legacy roles and appends librarian', () => {
  const roles = {
    explorer: {
      enabled: true,
      model: { provider: 'p', model: 'm' },
      effort: 'high',
      prompt: 'explorer guidance',
      fallbacks: [{ provider: 'p2', model: 'm2', effort: 'low' }],
      externalTools: ['get_docs'],
      extra: 'explorer-extra',
    },
    oracle: {
      enabled: false,
      model: 'inherit',
      effort: 'default',
      prompt: '',
      fallbacks: [],
      externalTools: 'all',
    },
    designer: {
      enabled: true,
      model: { provider: 'd', model: 'dm' },
      effort: 'max',
      fallbacks: [{ provider: 'd2', model: 'dm2', effort: 'high' }],
      externalTools: ['write_file'],
    },
    fixer: {
      enabled: false,
      model: { provider: 'f', model: 'fm' },
      effort: 'low',
      prompt: 'fixer guidance',
      fallbacks: [],
      externalTools: 'all',
    },
    observer: {
      enabled: true,
      effort: 'medium',
      prompt: 'observer guidance',
    },
  }
  const before = clone(roles)
  const raw = {
    activeScheme: 'legacy',
    schemes: [{ id: 'legacy', name: 'Legacy', specialists: roles }],
  }
  const legacyScheme = raw.schemes[0]
  const config = normalizeConfig(raw)
  // Raw schemes had no factory id, so upstream semantics prepend one.
  assert.equal(config.schemes[0].id, 'default')
  const scheme = config.schemes.find(entry => entry.id === 'legacy')
  assert.equal(scheme, legacyScheme)
  assert.equal(scheme.specialists.explorer, roles.explorer)
  assert.equal(scheme.specialists.oracle, roles.oracle)
  assert.equal(scheme.specialists.designer, roles.designer)
  assert.equal(scheme.specialists.fixer, roles.fixer)
  assert.equal(scheme.specialists.observer, roles.observer)
  assert.equal(activeSchemeOf(config), scheme)
  for (const role of UPSTREAM_ROLE_IDS) {
    const expected = {
      ...DEFAULT_ASSIGNMENT,
      ...before[role],
      fallbacks: before[role].fallbacks ?? DEFAULT_ASSIGNMENT.fallbacks,
      externalTools: before[role].externalTools ?? DEFAULT_ASSIGNMENT.externalTools,
    }
    assert.deepEqual(scheme.specialists[role], expected, role)
  }
  assert.deepEqual(scheme.specialists.librarian, DEFAULT_ASSIGNMENT)
})

test('normalizes an explicit librarian assignment and caps its fallbacks', () => {
  const raw = {
    schemes: [{
      id: 'default',
      name: '',
      specialists: {
        librarian: {
          enabled: false,
          model: { provider: 'library', model: 'reference' },
          effort: 'high',
          prompt: 'cite official docs',
          fallbacks: [
            { provider: 'f1', model: 'm1', effort: 'low' },
            { provider: 'f2', model: 'm2', effort: 'medium' },
            { provider: 'f3', model: 'm3', effort: 'high' },
            { provider: 'f4', model: 'm4', effort: 'max' },
          ],
          externalTools: ['search_docs', 'read'],
          extra: 'keep',
        },
      },
    }],
  }
  const config = normalizeConfig(raw)
  const librarian = config.schemes[0].specialists.librarian
  assert.equal(librarian.enabled, false)
  assert.deepEqual(librarian.model, { provider: 'library', model: 'reference' })
  assert.equal(librarian.effort, 'high')
  assert.equal(librarian.prompt, 'cite official docs')
  assert.equal(librarian.fallbacks.length, MAX_FALLBACKS)
  assert.deepEqual(librarian.externalTools, ['search_docs', 'read'])
  assert.equal(librarian.extra, 'keep')
  for (const role of UPSTREAM_ROLE_IDS) {
    assert.deepEqual(config.schemes[0].specialists[role], DEFAULT_ASSIGNMENT, role)
  }
})

test('legacy fields migrate/drop exactly once with upstream semantics', () => {
  const raw = {
    schemes: [{
      id: 'default',
      name: '',
      specialists: {
        fixer: {
          fallbackModel: { provider: 'p', model: 'm', extra: 'ignored' },
          fallbackEffort: 'high',
          promptAppend: 'legacy',
        },
      },
    }],
  }
  const fixer = normalizeConfig(raw).schemes[0].specialists.fixer
  assert.deepEqual(fixer.fallbacks, [{ provider: 'p', model: 'm', effort: 'high' }])
  assert.equal('fallbackModel' in fixer, false)
  assert.equal('fallbackEffort' in fixer, false)
  assert.equal('promptAppend' in fixer, false)
})

test('caps fallbacks at MAX_FALLBACKS=3 and repairs each entry', () => {
  const config = normalizeConfig({
    schemes: [{
      id: 'default',
      specialists: {
        fixer: {
          fallbacks: [
            { provider: 'p1', model: 'm1', effort: 'low' },
            { provider: 2, model: 'm2', effort: 3 },
            'x',
            { provider: 'p4', model: 'm4', effort: 'high' },
          ],
        },
      },
    }],
  })
  assert.deepEqual(config.schemes[0].specialists.fixer.fallbacks, [
    { provider: 'p1', model: 'm1', effort: 'low' },
    { provider: '', model: 'm2', effort: 'default' },
    { provider: '', model: '', effort: 'default' },
  ])
})

test('preserves non-upstream config and unwired upstream fields in place', () => {
  const raw = {
    enabled: false,
    specialistsFirst: true,
    delegationStrategy: 'aggressive',
    activeScheme: 'custom',
    auto: { judgeModel: { provider: 'p', model: 'judge' }, timeoutMs: 1500 },
    token: { filter: ['explorer'], showCacheHit: true },
    schemes: [{
      id: 'custom',
      name: 'Custom',
      ui: { order: 2 },
      specialists: {
        explorer: {
          enabled: true,
          model: 'inherit',
          effort: 'default',
          fallbacks: [{ provider: 'p', model: 'm', effort: 'high', note: 'primary backup' }],
          externalTools: ['get_docs'],
          promptAppend: 'legacy-only',
          futureRoleOption: { mode: 'x' },
        },
        oracle: { enabled: false },
        designer: { enabled: false },
        fixer: { enabled: false },
        observer: { enabled: false },
        understudy: { enabled: true, model: { provider: 'p', model: 'm' } },
        face: 'not-an-object',
      },
    }],
    externalToolPolicies: { docs: 'read-only', stale: 'auto' },
  }
  const autoRef = raw.auto
  const tokenRef = raw.token
  const scheme = raw.schemes[0]
  const uiRef = scheme.ui
  const specialists = scheme.specialists
  const explorer = specialists.explorer
  const explorerExtras = explorer.futureRoleOption
  const fallback = explorer.fallbacks[0]
  const tools = explorer.externalTools
  const understudy = specialists.understudy
  const policies = raw.externalToolPolicies

  const config = normalizeConfig(raw)

  assert.equal(config, raw)
  assert.equal(config.auto, autoRef)
  assert.equal(config.token, tokenRef)
  // No factory scheme was supplied, so upstream semantics prepend one.
  assert.equal(config.schemes.length, 2)
  assert.equal(config.schemes[0].id, 'default')
  assert.equal(config.schemes[1], scheme)
  assert.equal(scheme.ui, uiRef)
  assert.equal(scheme.specialists, specialists)
  assert.equal(specialists.explorer, explorer)
  assert.equal(explorer.futureRoleOption, explorerExtras)
  assert.equal(explorer.fallbacks[0], fallback)
  assert.equal(explorer.externalTools, tools)
  assert.equal(specialists.understudy, understudy)
  assert.equal(specialists.face, 'not-an-object')
  assert.deepEqual(config.auto, { judgeModel: { provider: 'p', model: 'judge' }, timeoutMs: 1500 })
  assert.deepEqual(config.token, { filter: ['explorer'], showCacheHit: true })
  assert.deepEqual(explorer.futureRoleOption, { mode: 'x' })
  assert.deepEqual(explorer.fallbacks[0], { provider: 'p', model: 'm', effort: 'high', note: 'primary backup' })
  assert.deepEqual(explorer.externalTools, ['get_docs'])
  assert.deepEqual(understudy, { enabled: true, model: { provider: 'p', model: 'm' } })
  assert.equal('promptAppend' in explorer, false)
  assert.equal(config.externalToolPolicies, policies)
  assert.deepEqual(config.externalToolPolicies, { docs: 'read-only' })
  assert.equal(config.enabled, false)
  assert.equal(config.specialistsFirst, true)
  assert.equal(config.delegationStrategy, 'aggressive')
  assert.equal(activeSchemeOf(config), scheme)
})

test('normalizes in place without JSON cloning, reuses valid nodes, and is idempotent', () => {
  const raw = clone({
    activeScheme: 'scheme-1',
    auto: { judgeModel: 'fixed' },
    schemes: [
      { id: 'default', name: '' },
      {
        id: 'scheme-1',
        name: 'One',
        extra: { keep: true },
        specialists: {
          explorer: {
            enabled: true,
            model: { provider: 'p', model: 'm' },
            effort: 'high',
            fallbacks: [{ provider: 'f', model: 'fm', effort: 'low' }],
            externalTools: ['get_x'],
            custom: true,
          },
          oracle: {},
        },
      },
      { id: 'scheme-2', name: 'Two' },
    ],
    externalToolPolicies: { docs: 'read-only' },
  })
  const nodes = {
    auto: raw.auto,
    schemes: raw.schemes,
    scheme: raw.schemes[1],
    extra: raw.schemes[1].extra,
    specialists: raw.schemes[1].specialists,
    explorer: raw.schemes[1].specialists.explorer,
    model: raw.schemes[1].specialists.explorer.model,
    fallbacks: raw.schemes[1].specialists.explorer.fallbacks,
    fallback: raw.schemes[1].specialists.explorer.fallbacks[0],
    tools: raw.schemes[1].specialists.explorer.externalTools,
    policies: raw.externalToolPolicies,
  }

  const originalStringify = JSON.stringify
  const originalParse = JSON.parse
  let stringifyCalls = 0
  let parseCalls = 0
  let config
  let again
  try {
    JSON.stringify = (...args) => {
      stringifyCalls += 1
      return originalStringify(...args)
    }
    JSON.parse = (...args) => {
      parseCalls += 1
      return originalParse(...args)
    }
    config = normalizeConfig(raw)
    again = normalizeConfig(config)
  } finally {
    JSON.stringify = originalStringify
    JSON.parse = originalParse
  }

  assert.equal(stringifyCalls, 0)
  assert.equal(parseCalls, 0)
  assert.equal(again, config)
  assert.equal(config, raw)
  assert.equal(config.auto, nodes.auto)
  assert.equal(config.schemes, nodes.schemes)
  assert.equal(config.schemes[1], nodes.scheme)
  assert.equal(config.schemes[1].extra, nodes.extra)
  assert.equal(config.schemes[1].specialists, nodes.specialists)
  assert.equal(config.schemes[1].specialists.explorer, nodes.explorer)
  assert.equal(config.schemes[1].specialists.explorer.model, nodes.model)
  assert.equal(config.schemes[1].specialists.explorer.fallbacks, nodes.fallbacks)
  assert.equal(config.schemes[1].specialists.explorer.fallbacks[0], nodes.fallback)
  assert.equal(config.schemes[1].specialists.explorer.externalTools, nodes.tools)
  assert.equal(config.externalToolPolicies, nodes.policies)
})

test('activeSchemeOf uses the cached index, survives freezing, and falls back safely', () => {
  const config = normalizeConfig({
    activeScheme: 'scheme-2',
    schemes: [
      { id: 'default', name: '' },
      { id: 'scheme-1', name: 'One' },
      { id: 'scheme-2', name: 'Two' },
      { id: 'scheme-3', name: 'Three' },
    ],
  })
  const expected = config.schemes[2]

  const originalFind = Array.prototype.find
  let findCalls = 0
  let found
  try {
    Array.prototype.find = function patchedFind(...args) {
      findCalls += 1
      return originalFind.apply(this, args)
    }
    found = activeSchemeOf(config)
  } finally {
    Array.prototype.find = originalFind
  }
  assert.equal(found, expected)
  assert.equal(findCalls, 0)

  deepFreeze(config)
  assert.equal(activeSchemeOf(config), expected)

  const cloned = JSON.parse(JSON.stringify(config))
  assert.equal(activeSchemeOf(cloned), cloned.schemes[2])
  assert.notEqual(activeSchemeOf(cloned), expected)

  const edited = normalizeConfig({
    activeScheme: 'scheme-1',
    schemes: [{ id: 'scheme-1' }, { id: 'scheme-2' }],
  })
  edited.activeScheme = 'scheme-2'
  assert.equal(activeSchemeOf(edited).id, 'scheme-2')
  edited.activeScheme = 'missing'
  assert.equal(activeSchemeOf(edited), null)
  assert.equal(activeSchemeOf({ schemes: 'bad', activeScheme: 'default' }), null)
  assert.equal(activeSchemeOf(null), null)
})

test('council admission wait defaults to 30000 ms without disturbing legacy council settings', () => {
  const raw = {
    enabled: false,
    specialistsFirst: true,
    delegationStrategy: 'aggressive',
    activeScheme: 'custom',
    schemes: [{ id: 'custom', name: 'Custom' }],
    council: {
      enabled: true,
      useMain: false,
      mainEffort: 'inherit',
      seats: {
        alpha: { enabled: true, model: { provider: 'p', model: 'm' }, effort: 'high', prompt: 'keep' },
      },
      synthesizer: { model: 'inherit', effort: 'inherit', prompt: 'keep synth' },
      futureOption: { keep: true },
    },
    token: { keep: true },
  }
  const council = raw.council
  const seats = council.seats
  const config = normalizeConfig(raw)
  assert.equal(config, raw)
  assert.equal(config.council, council)
  assert.equal(council.seats, seats)
  assert.equal(council.admissionWaitMs, 30000)
  assert.equal(council.enabled, true)
  assert.equal(council.useMain, false)
  assert.equal(council.mainEffort, 'inherit')
  assert.equal(council.seats.alpha.prompt, 'keep')
  assert.deepEqual(council.seats.alpha.model, { provider: 'p', model: 'm' })
  assert.equal(council.seats.alpha.effort, 'high')
  assert.equal(council.synthesizer.prompt, 'keep synth')
  assert.deepEqual(council.futureOption, { keep: true })
  assert.equal(config.enabled, false)
  assert.equal(config.delegationStrategy, 'aggressive')
  assert.deepEqual(config.token, { keep: true })
})

test('council admission wait treats missing or nullish values as the 30000 ms default', () => {
  for (const value of [undefined, null]) {
    const council = { enabled: true }
    if (value !== undefined) council.admissionWaitMs = value
    normalizeConfig({ council })
    assert.equal(council.admissionWaitMs, 30000, String(value))
  }
})

test('council admission wait keeps valid explicit values and leaves an absent council absent', () => {
  for (const wait of [1, 30000, 600000, 2147483647]) {
    const council = { enabled: true, admissionWaitMs: wait }
    const config = normalizeConfig({ council })
    assert.equal(config.council, council)
    assert.equal(config.council.admissionWaitMs, wait)
  }
  const legacy = normalizeConfig({ enabled: true })
  assert.equal('council' in legacy, false)
})

test('invalid explicit council admission wait is rejected before mutating any stored config', () => {
  const invalid = [
    0,
    -1,
    1.5,
    2147483648,
    Number.MAX_SAFE_INTEGER,
    NaN,
    Infinity,
    -Infinity,
    '30000',
    true,
    {},
    [],
  ]
  for (const wait of invalid) {
    const raw = {
      enabled: false,
      delegationStrategy: 'aggressive',
      schemes: [{ id: 'custom', name: 'Custom', specialists: { fixer: { enabled: false } } }],
      council: {
        enabled: true,
        useMain: false,
        mainEffort: 'inherit',
        seats: { alpha: { enabled: true } },
        synthesizer: { model: 'inherit' },
        admissionWaitMs: wait,
      },
      token: { keep: true },
    }
    const before = JSON.stringify(raw)
    assert.throws(() => normalizeConfig(raw), /admissionWaitMs/, String(wait))
    assert.equal(JSON.stringify(raw), before, String(wait))
  }
})

test('lib/normalize-config.js has no imports (host- and upstream-independent)', async () => {
  const source = await readFile(new URL('../lib/normalize-config.js', import.meta.url), 'utf8')
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.equal(/\b(?:import|require)\b/.test(code), false)
})
