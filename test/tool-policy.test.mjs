import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHILD_DENY_TOOLS,
  COUNCIL_READ_TOOLS,
  COUNCIL_SEAT_IDS,
  COUNCILLOR_READ_TOOLS,
  EXPLORER_READ_TOOLS,
  LIBRARIAN_READ_TOOLS,
  OBSERVER_READ_TOOLS,
  ORACLE_READ_TOOLS,
  READ_TOOLS,
  TRUSTED_READ_TOOLS,
  memberPermissionKey,
  memberToolSelection,
  roleToolPolicy,
} from '../lib/tool-policy.js'

test('read roles share a frozen baseline and only librarian adds five research tools', () => {
  assert.deepEqual(READ_TOOLS, [
    'read', 'glob', 'grep', 'slim_auto_read', 'read_image', 'read_audio', 'read_video', 'skill',
    'document_render', 'document_convert', 'document_recalculate',
  ])
  assert.equal(Object.isFrozen(READ_TOOLS), true)
  assert.equal(TRUSTED_READ_TOOLS, READ_TOOLS)
  for (const tools of [EXPLORER_READ_TOOLS, ORACLE_READ_TOOLS, OBSERVER_READ_TOOLS, COUNCILLOR_READ_TOOLS, COUNCIL_READ_TOOLS]) {
    assert.equal(tools, READ_TOOLS)
  }
  assert.equal(Object.isFrozen(LIBRARIAN_READ_TOOLS), true)
  assert.deepEqual(LIBRARIAN_READ_TOOLS, [
    ...READ_TOOLS, 'web_search', 'web_fetch', 'exa_search', 'exa_fetch', 'platform_search',
  ])
  assert.equal(LIBRARIAN_READ_TOOLS.includes('git'), false)
})

test('only exact delegated roles select a policy', () => {
  for (const role of ['explorer', 'oracle', 'observer', 'council']) {
    assert.equal(roleToolPolicy(role).readTools, READ_TOOLS, role)
  }
  for (const id of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
    assert.equal(roleToolPolicy(`councillor-${id}`).readTools, COUNCILLOR_READ_TOOLS, id)
  }
  assert.equal(roleToolPolicy('librarian').readTools, LIBRARIAN_READ_TOOLS)
  assert.equal(Object.isFrozen(CHILD_DENY_TOOLS), true)
  assert.equal(CHILD_DENY_TOOLS.includes('slim_auto_read'), false)
  for (const role of ['designer', 'fixer']) assert.equal(roleToolPolicy(role).kind, 'write')
  for (const role of [undefined, null, ['explorer'], {}, 'constructor', '__proto__', 'councillor-', 'councillor-alpha-extra', 'other']) {
    assert.equal(roleToolPolicy(role).kind, 'unknown')
    assert.equal(roleToolPolicy(role).readTools, undefined)
  }
})

test('all read-only members, including every seat, share only their configured ceiling', () => {
  const roles = ['explorer', 'observer', 'oracle', 'council', ...COUNCIL_SEAT_IDS.map(id => `councillor-${id}`)]
  const selected = ['plugin:acme.docs#lookup', 'mcp__docs__lookup']
  for (const role of roles) {
    assert.equal(memberToolSelection(role, {}), undefined)
    assert.deepEqual(memberToolSelection(role, { memberPermissions: { readOnly: [] } }), new Set(READ_TOOLS))
    assert.deepEqual(memberToolSelection(role, { memberPermissions: { readOnly: selected } }),
      new Set([...READ_TOOLS, ...selected]), role)
  }
  for (const role of ['readOnly', 'other', 'constructor', 'councillor-zeta', ['fixer']]) {
    assert.deepEqual(memberToolSelection(role, { memberPermissions: { readOnly: selected } }), new Set())
  }
})

test('per-group selections replace defaults without removing mandatory tools or changing inherited groups', () => {
  const research = [...READ_TOOLS, 'web_search', 'web_fetch', 'exa_search', 'exa_fetch']
  const write = [...READ_TOOLS, 'bash', 'pwsh', 'write', 'edit', 'apply_patch']
  const memberPermissions = { librarian: [], fixer: [] }
  const scheme = { memberPermissions }
  assert.equal(memberToolSelection('designer', scheme), undefined)
  assert.equal(memberToolSelection('oracle', scheme), undefined)
  assert.deepEqual(memberToolSelection('librarian', scheme), new Set(research))
  assert.deepEqual(memberToolSelection('fixer', scheme), new Set(write))
  memberPermissions.librarian = ['platform_search']
  memberPermissions.designer = ['git']
  assert.deepEqual(memberToolSelection('librarian', scheme), new Set(LIBRARIAN_READ_TOOLS))
  assert.deepEqual(memberToolSelection('designer', scheme), new Set([...write, 'git']))
  assert.deepEqual(memberToolSelection('fixer', scheme), new Set(write))
  for (const invalid of [null, undefined, { fixer: false }, { other: [] }, { fixer: ['run_code'] }]) {
    assert.throws(() => memberToolSelection('fixer', { memberPermissions: invalid }), TypeError)
  }
})

test('permission keys distinguish inheritance, ignore unrelated changes and require a valid active scheme', () => {
  const scheme = { id: 'a', memberPermissions: {} }
  const config = { activeScheme: 'a', schemes: [scheme] }
  const key = () => memberPermissionKey(config, 'fixer')
  const inherited = key()
  scheme.memberPermissions.fixer = []
  assert.notEqual(key(), inherited)
  scheme.memberPermissions.fixer = ['git', 'read', 'lookup', 'git']
  const selected = key()
  scheme.memberPermissions.fixer = ['lookup', 'git']
  scheme.name = 'renamed'
  config.externalToolPolicies = { docs: 'read-only' }
  assert.equal(key(), selected)
  config.slimAutoRead = true
  assert.equal(key(), selected)
  config.slimAutoRead = false
  assert.notEqual(key(), selected)
  config.activeScheme = 'missing'
  assert.throws(key, TypeError)
  assert.throws(() => memberPermissionKey(null, 'fixer'), TypeError)
})

test('permission keys include only selected read-only services allowed for the actual role', () => {
  const oracle = { externalTools: ['docs'] }
  const scheme = { id: 'a', specialists: { oracle } }
  const policies = { docs: 'read-only' }
  const config = { activeScheme: 'a', schemes: [scheme], externalToolPolicies: policies }
  const key = role => memberPermissionKey(config, role)
  const roles = ['oracle', 'council', 'councillor-alpha']
  const inherited = roles.map(key)
  policies.other = 'read-only'
  assert.equal(key('oracle'), inherited[0])
  assert.notEqual(key('council'), inherited[1])
  assert.notEqual(key('councillor-alpha'), inherited[2])
  scheme.memberPermissions = { readOnly: ['mcp__docs__lookup'] }
  const selected = roles.map(key)
  oracle.externalTools = 'all'
  delete policies.other
  assert.deepEqual(roles.map(key), selected)
  delete policies.docs
  roles.forEach((role, index) => assert.notEqual(key(role), selected[index]))
})

test('only custom write selections track authorized bare MCP services', () => {
  for (const role of ['designer', 'fixer']) {
    const writer = { externalTools: 'all' }
    const scheme = { id: 'a', specialists: { [role]: writer } }
    const config = { activeScheme: 'a', schemes: [scheme], externalToolPolicies: {} }
    const key = () => memberPermissionKey(config, role)
    const inherited = key()
    config.externalToolPolicies.docs = 'read-only'
    assert.equal(key(), inherited)
    scheme.memberPermissions = { [role]: ['mcp__docs__lookup', 'plugin:acme#mcp__other__lookup'] }
    const selected = key()
    config.externalToolPolicies.other = 'read-only'
    assert.equal(key(), selected)
    writer.externalTools = []
    assert.notEqual(key(), selected)
    writer.externalTools = ['docs']
    assert.equal(key(), selected)
    delete config.externalToolPolicies.docs
    assert.notEqual(key(), selected)
  }
})
