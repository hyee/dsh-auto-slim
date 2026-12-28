import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHILD_DENY_TOOLS,
  COUNCIL_READ_TOOLS,
  COUNCILLOR_READ_TOOLS,
  EXPLORER_READ_TOOLS,
  LIBRARIAN_READ_TOOLS,
  OBSERVER_READ_TOOLS,
  ORACLE_READ_TOOLS,
  READ_TOOLS,
  TRUSTED_READ_TOOLS,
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
