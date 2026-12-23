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

/** Upstream-shaped configs (no non-upstream extras) for exact parity checks. */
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
  assert.equal(MAX_FALLBACKS, 3)
})

test('known-field repairs match upstream/config.js output', () => {
  for (const [name, raw] of parityFixtures()) {
    const expected = upstream.normalizeConfig(clone(raw))
    const actual = normalizeConfig(clone(raw))
    assert.deepEqual(actual, expected, name)
    assert.deepEqual(activeSchemeOf(actual), upstream.activeSchemeOf(expected), name)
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

test('lib/normalize-config.js has no imports (host- and upstream-independent)', async () => {
  const source = await readFile(new URL('../lib/normalize-config.js', import.meta.url), 'utf8')
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.equal(/\b(?:import|require)\b/.test(code), false)
})
