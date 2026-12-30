import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  isForcedDeniedMemberTool, memberPermissionAllowList, memberPermissionDenyList,
  validateMemberPermissions,
} from '../lib/member-permissions.js'

test('valid permissions are returned unchanged, including absent groups and empty selections', () => {
  const value = Object.freeze({
    readOnly: Object.freeze(['plugin:acme.docs#lookup', 'mcp__docs_read__get_page']),
    librarian: ['platform_search'], designer: [], fixer: ['git', 'git'],
  })
  for (const valid of [{}, Object.create(null), value]) assert.equal(validateMemberPermissions(valid), valid)
})

test('cross-realm permissions accept plain objects but not arrays or custom prototypes', () => {
  const [plain, array, custom] = runInNewContext('[{ fixer: [] }, [], Object.create({ fixer: [] })]')
  assert.equal(validateMemberPermissions(plain), plain)
  for (const invalid of [array, custom]) assert.throws(() => validateMemberPermissions(invalid), TypeError)
})

test('undefined selections are treated as unconfigured groups while invalid values still fail', () => {
  const sparse = { fixer: undefined, designer: [] }
  assert.equal(validateMemberPermissions(sparse), sparse)
  assert.deepEqual(validateMemberPermissions({ fixer: undefined }), { fixer: undefined })
  for (const invalid of [{ fixer: undefined, designer: null }, { other: undefined }]) {
    assert.throws(() => validateMemberPermissions(invalid), TypeError)
  }
})

test('invalid permission objects, group keys and selections fail closed', () => {
  for (const invalid of [
    undefined, null, [], false, 'readOnly', new Date(), { explorer: [] },
    { readOnly: null }, { designer: 'git' }, { librarian: [1] }, { fixer: new Array(1) },
    { constructor: [] }, { prototype: [] }, { ['__proto__']: [] }, { [Symbol()]: [] },
  ]) assert.throws(() => validateMemberPermissions(invalid), TypeError)
})

test('ambiguous, unsafe and reserved identifiers cannot be configured', () => {
  for (const id of [
    '', ' read', 'read\n', 'bad id', 'tool#lookup', 'plugin:docs', 'plugin:#lookup', 'plugin:docs#',
    'plugin:a:b#tool', 'plugin:a#b#tool', 'plugin:a b#tool', 'plugin:docs#bad tool',
    'constructor', 'prototype', '__proto__', 'plugin:constructor#lookup', 'plugin:docs#__proto__',
    'mcp__docs', 'mcp____get', 'mcp__docs__', 'mcp__docs___get', 'mcp__docs__get__page',
    'mcp__prototype__get', 'run_code', 'slim_auto', 'slim_auto_read', 'slim_autox',
    'plugin:acme#run_code', 'plugin:acme#slim_auto_feedback',
  ]) assert.throws(() => validateMemberPermissions({ fixer: [id] }), TypeError, id)
})

test('forced-denied tools match by bare or plugin-suffixed name and the slim_auto_ prefix', () => {
  for (const id of [
    'subagent_oar', 'list_subagent_models', 'list_agents', 'wait_agent', 'interrupt_agent',
    'send_message', 'session_send_message', 'orchestrator', 'slim_council',
    'ask_user_question', 'present', 'todo_write', 'create_goal', 'get_goal', 'update_goal',
    'slim_auto_delegate', 'slim_auto_orchestrator', 'slim_auto_resume', 'slim_auto_task_status',
    'slim_auto_workspace_status', 'slim_auto_council',
    'SLIM_AUTO_DELEGATE', 'Send_Message', 'plugin:vendor#send_message',
    'plugin:vendor#slim_auto_delegate', 'plugin:vendor#waIt_agent',
  ]) assert.equal(isForcedDeniedMemberTool(id), true, id)
  for (const id of [
    'slim_auto_read', 'SLIM_AUTO_READ', 'plugin:vendor#slim_auto_read',
    'slim_auto_feedback', 'SLIM_AUTO_FEEDBACK', 'plugin:acme#slim_auto_feedback',
    'plugin:vendor#slim_auto_feedback', 'read',
    'mcp__x__y', 'plugin:vendor#ok', 'slim_auto', 'slim_autox', 'subagent',
    '', null, undefined, 1, {}, ['send_message'],
  ]) assert.equal(isForcedDeniedMemberTool(id), false, String(id))
})

test('forced-denied helper is self-contained for client embedding', () => {
  const fn = runInNewContext(`(${isForcedDeniedMemberTool.toString()})`)
  assert.equal(fn('send_message'), true)
  assert.equal(fn('plugin:vendor#slim_auto_delegate'), true)
  assert.equal(fn('slim_auto_read'), false)
  assert.equal(fn('slim_auto_feedback'), false)
  assert.equal(fn('plugin:vendor#slim_auto_feedback'), false)
})

test('forced-denied identifiers validate structurally so they can be stripped implicitly', () => {
  const value = { fixer: ['read', 'slim_auto_delegate', 'slim_auto_orchestrator', 'plugin:vendor#send_message', 'send_message'] }
  assert.equal(validateMemberPermissions(value), value)
  for (const id of ['bad slim_auto_delegate', 'plugin:bad vendor#slim_auto_delegate']) {
    assert.throws(() => validateMemberPermissions({ fixer: [id] }), TypeError, id)
  }
})

test('allow/deny permission objects validate, allow omitted lists and preserve forced-denied ids for cleanup', () => {
  const value = Object.freeze({
    readOnly: Object.freeze({ allow: Object.freeze(['lookup', 'send_message']), deny: Object.freeze(['orchestrator', 'lookup']) }),
    librarian: Object.freeze({ allow: Object.freeze([]) }),
    designer: Object.freeze({ deny: Object.freeze(['plugin:vendor#todo_write']) }),
    fixer: Object.freeze({ allow: Object.freeze([]), deny: Object.freeze([]) }),
  })
  for (const valid of [value, { fixer: {} }]) assert.equal(validateMemberPermissions(valid), valid)
  for (const invalid of [
    { fixer: { allow: 'git' } }, { fixer: { allow: null } }, { fixer: { deny: undefined } },
    { fixer: { allow: ['run_code'] } }, { fixer: { deny: ['slim_auto_read'] } },
    { fixer: { allow: ['bad id'] } }, { fixer: { allow: [1] } },
    { fixer: { allow: [], deny: ['plugin:bad vendor#ok'] } },
    { fixer: { allow: [], plugin: [] } }, { fixer: { allow: [], builtin: [] } },
    { fixer: { allow: [], source: [] } }, { fixer: { allow: [], kind: [] } },
    { fixer: { allow: [], [Symbol()]: [] } }, { fixer: new Date() },
  ]) assert.throws(() => validateMemberPermissions(invalid), TypeError)
})

test('permission list helpers read legacy arrays and object allow/deny lists', () => {
  const legacy = ['git', 'lookup']
  const deny = ['lookup']
  const object = { allow: ['git'], deny }
  assert.equal(memberPermissionAllowList(legacy), legacy)
  assert.equal(memberPermissionDenyList(legacy).length, 0)
  assert.equal(memberPermissionAllowList(object), object.allow)
  assert.equal(memberPermissionDenyList(object), deny)
  for (const value of [{}, { allow: ['git'] }, { deny: ['lookup'] }, null, undefined, 'git', 1]) {
    if (value?.allow === undefined) assert.deepEqual(memberPermissionAllowList(value), [])
    if (value?.deny === undefined) assert.deepEqual(memberPermissionDenyList(value), [])
  }
})

test('permission list helpers are self-contained for client embedding', () => {
  const allow = runInNewContext(`(${memberPermissionAllowList.toString()})`)
  const deny = runInNewContext(`(${memberPermissionDenyList.toString()})`)
  assert.deepEqual([...allow({ allow: ['git'], deny: ['lookup'] })], ['git'])
  assert.deepEqual([...allow(['legacy'])], ['legacy'])
  assert.deepEqual([...deny({ allow: ['git'], deny: ['lookup'] })], ['lookup'])
  assert.deepEqual([...deny(['legacy'])], [])
  assert.deepEqual([...allow(null)], [])
  assert.deepEqual([...deny({})], [])
})
