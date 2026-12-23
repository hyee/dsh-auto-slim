// Unit tests for the pure role contract: role prompts, routing prompt, and
// role route chains. No host, Agent, Session, or I/O beyond reading the
// module source for its MIT attribution.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { defaultConfig } from '../lib/normalize-config.js'
import {
  READ_ONLY_ROLES,
  ROLE_IDS,
  rolePrompt,
  roleRoutes,
  routingPrompt,
} from '../lib/roles.js'

const PARENT = {
  provider: 'parent-provider',
  model: 'parent-model',
  reasoningEffort: 'max',
  maxTokens: 999,
}

function assignment(overrides = {}) {
  return {
    enabled: true,
    model: 'inherit',
    effort: 'default',
    fallbacks: [],
    externalTools: 'all',
    ...overrides,
  }
}

function configFor(role, overrides = {}, configOverrides = {}) {
  return {
    enabled: true,
    specialistsFirst: true,
    delegationStrategy: 'balanced',
    activeScheme: 'test',
    schemes: [{
      id: 'test',
      name: 'Test',
      specialists: { [role]: assignment(overrides) },
    }],
    externalToolPolicies: {},
    ...configOverrides,
  }
}

test('exposes the five roles and the read-only role set', () => {
  assert.deepEqual([...ROLE_IDS], ['explorer', 'oracle', 'designer', 'fixer', 'observer'])
  assert.equal(READ_ONLY_ROLES instanceof Set, true)
  assert.deepEqual([...READ_ONLY_ROLES].sort(), ['explorer', 'observer', 'oracle'])
  for (const role of ['designer', 'fixer']) assert.equal(READ_ONLY_ROLES.has(role), false)
})

test('roles module records its MIT source', () => {
  const source = readFileSync(new URL('../lib/roles.js', import.meta.url), 'utf8')
  assert.match(source, /MIT/)
  assert.match(source, /dsh-opencode-slim/)
  assert.match(source, /oh-my-opencode-slim/)
})

test('rolePrompt builds a self-contained prompt with role duties and handoff rules', () => {
  for (const role of ROLE_IDS) {
    const prompt = rolePrompt(role, 'Fix the failing parser case.')
    assert.equal(typeof prompt, 'string')
    assert.match(prompt, new RegExp(`role: \`${role}\``))
    assert.match(prompt, /Fix the failing parser case\./)
    assert.match(prompt, /## Task/)
    assert.match(prompt, /## Role rules/)
    assert.match(prompt, /## Handoff/)
    assert.match(prompt, /do not assume you can see the caller's conversation history/i)
    assert.match(prompt, /Do not repeat the task text/i)
    assert.equal(/inheritContext|\bfork\b|subagent_fork/i.test(prompt), false)
  }

  for (const role of ['explorer', 'oracle', 'observer']) {
    const prompt = rolePrompt(role, 'Check this.')
    assert.match(prompt, /read-only/i)
    assert.match(prompt, /never modify files/i)
  }
  for (const role of ['designer', 'fixer']) {
    const prompt = rolePrompt(role, 'Change this.')
    assert.match(prompt, /may change files/i)
    assert.equal(/read-only/i.test(prompt), false)
  }

  // No parent content or description can enter: only the task is accepted.
  const extra = rolePrompt('explorer', 'Task only.', { description: 'SECRET_DESCRIPTION', parent: 'SECRET_PARENT' })
  assert.equal(extra.includes('SECRET_DESCRIPTION'), false)
  assert.equal(extra.includes('SECRET_PARENT'), false)
})

test('rolePrompt validates role and task', () => {
  assert.throws(() => rolePrompt('unknown', 'Task'), /unknown role/i)
  assert.throws(() => rolePrompt('constructor', 'Task'), /unknown role/i)
  for (const role of ROLE_IDS) {
    assert.throws(() => rolePrompt(role, ''), TypeError)
    assert.throws(() => rolePrompt(role, '   '), TypeError)
    assert.throws(() => rolePrompt(role, null), TypeError)
    assert.throws(() => rolePrompt(role, 42), TypeError)
  }
})

test('routingPrompt lists only enabled roles and states the orchestrator contract', () => {
  const config = configFor('explorer', { enabled: true })
  config.schemes[0].specialists.oracle = assignment({ enabled: false })
  config.schemes[0].specialists.designer = assignment({ enabled: true })
  const prompt = routingPrompt(config)

  assert.match(prompt, /`orchestrator`/)
  assert.match(prompt, /`role`/)
  assert.match(prompt, /`prompt`/)
  assert.match(prompt, /`description`/)
  assert.match(prompt, /pipeline/)
  assert.match(prompt, /\{ role, prompt \}/)
  assert.match(prompt, /goal and success criteria/i)
  assert.match(prompt, /paths, lines, and evidence/i)
  assert.match(prompt, /allowed scope and forbidden areas/i)
  assert.match(prompt, /tracking and failures/i)
  assert.match(prompt, /Skills/)
  assert.match(prompt, /cannot replace the role/)
  assert.match(prompt, /failed or cancelled work/i)
  assert.match(prompt, /child session actually starts/i)
  assert.match(prompt, /`explorer`/)
  assert.match(prompt, /`designer`/)
  assert.equal(prompt.includes('`oracle`'), false)
  assert.equal(prompt.includes('`fixer`'), false)
  assert.equal(prompt.includes('`observer`'), false)
  assert.equal(/inheritContext|subagent_fork/i.test(prompt), false)

  const defaults = routingPrompt(defaultConfig())
  for (const role of ROLE_IDS) assert.match(defaults, new RegExp(`\`${role}\``))
})

test('routingPrompt follows conservative, balanced, and aggressive strategies', () => {
  const make = strategy => ({
    ...configFor('explorer'),
    delegationStrategy: strategy,
  })
  const conservative = routingPrompt(make('conservative'))
  const balanced = routingPrompt(make('balanced'))
  const aggressive = routingPrompt(make('aggressive'))

  assert.notEqual(conservative, balanced)
  assert.notEqual(balanced, aggressive)
  assert.match(conservative, /conservative/i)
  assert.match(conservative, /Do small, clear things yourself/i)
  assert.match(balanced, /Delegation is the default/i)
  assert.match(aggressive, /Delegate first/i)
  assert.equal(routingPrompt(make('unknown')), balanced)
})

test('routingPrompt contributes nothing when disabled or no role is enabled', () => {
  assert.equal(routingPrompt(null), '')
  assert.equal(routingPrompt(configFor('explorer', {}, { enabled: false })), '')
  assert.equal(routingPrompt(configFor('explorer', { enabled: false })), '')
  assert.equal(routingPrompt({ ...configFor('explorer'), activeScheme: 'missing' }), '')

  const config = {
    enabled: true,
    delegationStrategy: 'balanced',
    activeScheme: 'secondary',
    schemes: [
      { id: 'default', specialists: { explorer: assignment({ enabled: true }) } },
      { id: 'secondary', specialists: { designer: assignment({ enabled: true }) } },
    ],
  }
  const prompt = routingPrompt(config)
  assert.match(prompt, /`designer`/)
  assert.equal(prompt.includes('`explorer`'), false)
})

test('roleRoutes resolves inherited and fixed primary routes with raw effort policy', () => {
  assert.deepEqual(
    roleRoutes(configFor('explorer', { model: 'inherit', effort: 'default' }), 'explorer', PARENT),
    [{ provider: 'parent-provider', model: 'parent-model', effort: 'default' }],
  )
  assert.deepEqual(
    roleRoutes(configFor('explorer', { model: 'inherit', effort: 'inherit' }), 'explorer', PARENT),
    [{ provider: 'parent-provider', model: 'parent-model', effort: 'inherit' }],
  )
  assert.deepEqual(
    roleRoutes(configFor('oracle', { model: 'inherit', effort: 'high' }), 'oracle', PARENT),
    [{ provider: 'parent-provider', model: 'parent-model', effort: 'high' }],
  )

  const fixed = configFor('designer', {
    model: { provider: 'designer-provider', model: 'designer-model', maxTokens: 123, extra: true },
    effort: 'high',
  })
  const routes = roleRoutes(fixed, 'designer', PARENT)
  assert.deepEqual(routes, [{ provider: 'designer-provider', model: 'designer-model', effort: 'high' }])
  assert.deepEqual(Object.keys(routes[0]).sort(), ['effort', 'model', 'provider'])
  assert.equal(Object.hasOwn(routes[0], 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(routes[0], 'maxTokens'), false)

  assert.deepEqual(
    roleRoutes(configFor('fixer', { model: { provider: 'p2', model: 'm2' }, effort: 'inherit' }), 'fixer', PARENT),
    [{ provider: 'p2', model: 'm2', effort: 'inherit' }],
  )
})

test('roleRoutes appends up to three valid unique fallbacks and skips invalid entries', () => {
  const config = configFor('oracle', {
    model: { provider: 'p0', model: 'm0' },
    effort: 'high',
    fallbacks: [
      { provider: '', model: 'skip-empty-provider', effort: 'low' },
      null,
      { provider: 'p0', model: 'm0', effort: 'high' },
      { provider: 'p1', model: 'm1', effort: 'low' },
      { provider: 'p1', model: 'm1', effort: 'low' },
      { provider: 'p2', model: 'm2' },
      { provider: 'p3', model: 'm3', effort: 'inherit' },
      { provider: 'p4', model: 'm4', effort: 'max' },
    ],
  })
  assert.deepEqual(roleRoutes(config, 'oracle', PARENT), [
    { provider: 'p0', model: 'm0', effort: 'high' },
    { provider: 'p1', model: 'm1', effort: 'low' },
    { provider: 'p2', model: 'm2', effort: 'default' },
    { provider: 'p3', model: 'm3', effort: 'inherit' },
  ])

  const inherited = configFor('explorer', {
    model: 'inherit',
    effort: 'default',
    fallbacks: [{ provider: 'fp', model: 'fm', effort: 'high' }],
  })
  assert.deepEqual(roleRoutes(inherited, 'explorer', PARENT), [
    { provider: 'parent-provider', model: 'parent-model', effort: 'default' },
    { provider: 'fp', model: 'fm', effort: 'high' },
  ])
})

test('roleRoutes uses only the active scheme and returns fresh route objects', () => {
  const config = {
    enabled: true,
    activeScheme: 'secondary',
    schemes: [
      { id: 'default', specialists: { explorer: assignment({ model: { provider: 'p1', model: 'm1' } }) } },
      { id: 'secondary', specialists: { explorer: assignment({ model: { provider: 'p2', model: 'm2' }, effort: 'max' }) } },
    ],
  }
  const before = JSON.stringify(config)
  assert.deepEqual(roleRoutes(config, 'explorer', PARENT), [
    { provider: 'p2', model: 'm2', effort: 'max' },
  ])
  assert.equal(JSON.stringify(config), before)

  config.schemes[1].specialists.explorer.enabled = false
  assert.throws(() => roleRoutes(config, 'explorer', PARENT), /disabled/i)
})

test('roleRoutes rejects disabled, missing, and invalid route configurations', () => {
  const base = configFor('explorer')
  assert.throws(() => roleRoutes(null, 'explorer', PARENT), /configuration object/)
  assert.throws(() => roleRoutes({ ...base, enabled: false }, 'explorer', PARENT), /disabled/i)
  assert.throws(() => roleRoutes(base, 'unknown', PARENT), /unknown role/i)

  const unconfigured = configFor('explorer')
  delete unconfigured.schemes[0].specialists.explorer
  assert.throws(() => roleRoutes(unconfigured, 'explorer', PARENT), /not configured/i)
  assert.throws(() => roleRoutes(configFor('explorer', { enabled: false }), 'explorer', PARENT), /disabled/i)
  assert.throws(() => roleRoutes(configFor('explorer', { model: 'inherit' }), 'explorer'), /parentRoute/)
  assert.throws(
    () => roleRoutes(configFor('explorer', { model: 'inherit' }), 'explorer', { provider: 'only-provider' }),
    /parentRoute/,
  )
  assert.throws(() => roleRoutes(configFor('explorer', { model: 'not-a-model' }), 'explorer', PARENT), /invalid model assignment/i)
  assert.throws(
    () => roleRoutes(configFor('explorer', { model: { provider: '', model: 'm' } }), 'explorer', PARENT),
    /invalid model assignment/i,
  )
  assert.throws(
    () => roleRoutes(
      { enabled: true, activeScheme: 'missing', schemes: [{ id: 'test', specialists: {} }] },
      'explorer',
      PARENT,
    ),
    /active scheme/i,
  )
})
