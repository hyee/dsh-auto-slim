import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { validateMemberPermissions } from '../lib/member-permissions.js'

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

test('invalid permission objects, group keys and selections fail closed', () => {
  for (const invalid of [
    undefined, null, [], false, 'readOnly', new Date(), { explorer: [] }, { fixer: undefined },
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
