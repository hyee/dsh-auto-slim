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
    'document_render', 'document_convert', 'document_recalculate', 'bash', 'cmd', 'pwsh',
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
  const feedback = ['slim_auto_feedback']
  for (const role of roles) {
    assert.equal(memberToolSelection(role, {}), undefined)
    assert.deepEqual(memberToolSelection(role, { memberPermissions: { readOnly: [] } }), new Set([...READ_TOOLS, ...feedback]))
    assert.deepEqual(memberToolSelection(role, { memberPermissions: { readOnly: selected } }),
      new Set([...READ_TOOLS, ...selected, ...feedback]), role)
  }
  for (const role of ['readOnly', 'other', 'constructor', 'councillor-zeta', ['fixer']]) {
    assert.deepEqual(memberToolSelection(role, { memberPermissions: { readOnly: selected } }), new Set())
  }
})

test('per-group selections replace defaults without removing mandatory tools or changing inherited groups', () => {
  const research = [...READ_TOOLS, 'web_search', 'web_fetch', 'exa_search', 'exa_fetch']
  const write = [...READ_TOOLS, 'write', 'edit', 'apply_patch']
  const feedback = ['slim_auto_feedback']
  const memberPermissions = { librarian: [], fixer: [] }
  const scheme = { memberPermissions }
  assert.equal(memberToolSelection('designer', scheme), undefined)
  assert.equal(memberToolSelection('oracle', scheme), undefined)
  assert.deepEqual(memberToolSelection('librarian', scheme), new Set([...research, ...feedback]))
  assert.deepEqual(memberToolSelection('fixer', scheme), new Set([...write, ...feedback]))
  memberPermissions.librarian = ['platform_search']
  memberPermissions.designer = ['git']
  assert.deepEqual(memberToolSelection('librarian', scheme), new Set([...LIBRARIAN_READ_TOOLS, ...feedback]))
  assert.deepEqual(memberToolSelection('designer', scheme), new Set([...write, 'git', ...feedback]))
  assert.deepEqual(memberToolSelection('fixer', scheme), new Set([...write, ...feedback]))
  for (const invalid of [null, { fixer: false }, { other: [] }, { fixer: ['run_code'] }]) {
    assert.throws(() => memberToolSelection('fixer', { memberPermissions: invalid }), TypeError)
  }
})

test('undefined member permissions inherit the tool_policy default per scheme and group', () => {
  for (const scheme of [{}, { memberPermissions: undefined }, { memberPermissions: { fixer: undefined } }]) {
    assert.equal(memberToolSelection('fixer', scheme), undefined)
  }
  assert.equal(memberToolSelection('fixer', { memberPermissions: { fixer: undefined, designer: [] } }), undefined)
  const configured = memberToolSelection('designer', { memberPermissions: { fixer: undefined, designer: ['git'] } })
  assert.equal(configured.has('git'), true)
  assert.throws(() => memberToolSelection('fixer', { memberPermissions: { fixer: null } }), TypeError)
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

test('permission keys track denied MCP targets and implicit loaders only for selected services', () => {
  const loader = 'mcp__docs__load_tools'
  const lookup = 'mcp__docs__lookup'
  const list = 'mcp__docs__list'
  const other = 'mcp__docs2__lookup'
  for (const [role, group] of [['fixer', 'fixer'], ['librarian', 'librarian'], ['oracle', 'readOnly']]) {
    const key = (allow, deny = []) => {
      const scheme = { id: 'a', memberPermissions: { [group]: { allow, deny } } }
      return memberPermissionKey({ activeScheme: 'a', schemes: [scheme] }, role)
    }
    assert.notEqual(key([loader]), key([loader], [lookup]), role)
    assert.notEqual(key([lookup]), key([lookup], [loader]), role)
    assert.notEqual(key([loader], [lookup]), key([loader, lookup], [lookup]), role)
    assert.equal(key([loader, lookup], [lookup]), key([lookup, loader, lookup], [lookup]), role)
    assert.equal(key([loader], [lookup]), key([loader, other], [lookup, other]), role)
    assert.notEqual(key([loader], [lookup]), key([loader], [lookup, list]), role)
    assert.equal(key([loader], [lookup, list]), key([loader], [list, lookup, list]), role)
    assert.equal(key([loader]), key([loader], ['git', other, `plugin:vendor#${lookup}`]), role)
  }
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

test('council permission keys track the seat and independent synthesizer scopes separately', () => {
  const alpha = { externalTools: 'all' }
  const synthesizer = { externalTools: 'all' }
  const council = { seats: { alpha }, synthesizer }
  const config = { activeScheme: 'a', schemes: [{ id: 'a', council }], council, externalToolPolicies: { docs: 'read-only' } }
  const key = role => memberPermissionKey(config, role)
  const seatKey = key('councillor-alpha')
  const synthKey = key('council')
  alpha.externalTools = []
  assert.notEqual(key('councillor-alpha'), seatKey)
  assert.equal(key('council'), synthKey)
  alpha.externalTools = ['docs']
  synthesizer.externalTools = []
  assert.equal(key('councillor-alpha'), seatKey)
  assert.notEqual(key('council'), synthKey)
})

test('write permission keys track inherited and custom MCP scopes without read-only trust', () => {
  for (const role of ['designer', 'fixer']) {
    const writer = { externalTools: 'all' }
    const scheme = { id: 'a', specialists: { [role]: writer } }
    const config = { activeScheme: 'a', schemes: [scheme], externalToolPolicies: {} }
    const key = () => memberPermissionKey(config, role)
    const inherited = key()
    writer.externalTools = ['docs']
    assert.notEqual(key(), inherited)
    writer.externalTools = 'all'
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
    assert.equal(key(), selected)
    writer.externalTools = []
    assert.notEqual(key(), selected)
  }
})

test('forced-denied tools never enter a member selection while slim_auto_read stays mandatory', () => {
  const denied = [
    'subagent_oar', 'list_subagent_models', 'list_agents', 'wait_agent', 'interrupt_agent',
    'send_message', 'session_send_message', 'orchestrator', 'slim_council',
    'ask_user_question', 'present', 'todo_write', 'create_goal', 'get_goal', 'update_goal',
  ]
  const scheme = { memberPermissions: {
    readOnly: ['lookup', ...denied, 'plugin:vendor#send_message'],
    fixer: ['git', ...denied, 'plugin:vendor#todo_write'],
    librarian: ['platform_search', ...denied, 'plugin:vendor#orchestrator'],
  } }
  const readOnly = memberToolSelection('explorer', scheme)
  assert.deepEqual(readOnly, new Set([...READ_TOOLS, 'lookup', 'slim_auto_feedback']))
  assert.equal(readOnly.has('slim_auto_read'), true)
  assert.equal(readOnly.has('slim_auto_feedback'), true)
  const writer = memberToolSelection('fixer', scheme)
  assert.deepEqual(writer, new Set([...READ_TOOLS, 'write', 'edit', 'apply_patch', 'git', 'slim_auto_feedback']))
  assert.equal(writer.has('slim_auto_read'), true)
  assert.equal(writer.has('slim_auto_feedback'), true)
  const librarian = memberToolSelection('librarian', scheme)
  assert.deepEqual(librarian, new Set([...LIBRARIAN_READ_TOOLS, 'slim_auto_feedback']))
  assert.equal(librarian.has('slim_auto_read'), true)
  assert.equal(librarian.has('slim_auto_feedback'), true)
  for (const selection of [readOnly, writer, librarian]) {
    for (const id of denied) assert.equal(selection.has(id), false, id)
    assert.equal(selection.has('plugin:vendor#send_message'), false)
  }
})

test('slim_auto_feedback is mandatory for every member role with custom permissions', () => {
  const roles = [
    'explorer', 'oracle', 'observer', 'council', ...COUNCIL_SEAT_IDS.map(id => `councillor-${id}`),
    'librarian', 'designer', 'fixer',
  ]
  const groupOf = role => ['librarian', 'designer', 'fixer'].includes(role) ? role : 'readOnly'
  for (const role of roles) {
    assert.equal(memberToolSelection(role, {}), undefined, role)
    assert.equal(memberToolSelection(role, { memberPermissions: {} }), undefined, role)
    for (const selection of [[], ['plugin:acme.docs#lookup']]) {
      const result = memberToolSelection(role, { memberPermissions: { [groupOf(role)]: selection } })
      assert.equal(result.has('slim_auto_feedback'), true, `${role} ${JSON.stringify(selection)}`)
      assert.equal(result.has('slim_auto_read'), true, `${role} ${JSON.stringify(selection)}`)
    }
  }
})

test('allow/deny objects match legacy arrays, let deny win, and never remove mandatory or forbidden tools', () => {
  const legacy = { memberPermissions: { fixer: ['lookup', 'git'] } }
  const modern = { memberPermissions: { fixer: { allow: ['lookup', 'git'], deny: [] } } }
  assert.deepEqual(memberToolSelection('fixer', modern), memberToolSelection('fixer', legacy))
  assert.deepEqual(
    memberToolSelection('explorer', { memberPermissions: { readOnly: { allow: ['lookup'], deny: [] } } }),
    memberToolSelection('explorer', { memberPermissions: { readOnly: ['lookup'] } }))
  assert.equal(memberToolSelection('fixer', modern).has('read'), true)
  assert.equal(memberToolSelection('fixer', modern).has('lookup'), true)

  const denied = memberToolSelection('fixer', {
    memberPermissions: { fixer: { allow: ['lookup', 'git'], deny: ['git'] } },
  })
  assert.equal(denied.has('git'), false)
  assert.equal(denied.has('lookup'), true)

  const writeMinimum = ['write', 'edit', 'apply_patch']
  const protectedIds = [...READ_TOOLS, ...writeMinimum, 'slim_auto_feedback']
  const protectedSelection = memberToolSelection('fixer', { memberPermissions: { fixer: {
    allow: ['lookup', 'send_message', 'slim_auto_delegate'],
    deny: [
      ...protectedIds.filter(id => id !== 'slim_auto_read' && id !== 'slim_auto_feedback'),
      'lookup', 'send_message', 'slim_auto_delegate',
    ],
  } } })
  assert.deepEqual(protectedSelection, new Set(protectedIds))
  for (const id of ['lookup', 'send_message', 'slim_auto_delegate']) assert.equal(protectedSelection.has(id), false, id)

  const readOnly = memberToolSelection('explorer', { memberPermissions: { readOnly: {
    allow: ['lookup', 'send_message'],
    deny: [...READ_TOOLS.filter(id => id !== 'slim_auto_read'), 'lookup', 'send_message'],
  } } })
  assert.deepEqual(readOnly, new Set([...READ_TOOLS, 'slim_auto_feedback']))
  for (const id of ['slim_auto_read', 'slim_auto_feedback']) {
    assert.throws(() => memberToolSelection('fixer', { memberPermissions: { fixer: { deny: [id] } } }), TypeError)
  }

  const librarian = memberToolSelection('librarian', { memberPermissions: { librarian: {
    allow: ['lookup'], deny: ['platform_search', 'lookup', 'web_search', 'bash', 'cmd', 'pwsh'],
  } } })
  assert.deepEqual(librarian, new Set([
    ...LIBRARIAN_READ_TOOLS.filter(id => id !== 'platform_search'), 'slim_auto_feedback',
  ]))
  assert.equal(librarian.has('platform_search'), false)

  assert.equal(memberToolSelection('fixer', { memberPermissions: { designer: { allow: [], deny: [] } } }), undefined)
  assert.equal(memberToolSelection('fixer', { memberPermissions: {} }), undefined)
  assert.deepEqual(memberToolSelection('fixer', { memberPermissions: { fixer: { deny: ['lookup'] } } }),
    new Set([...READ_TOOLS, ...writeMinimum, 'slim_auto_feedback']))
})
