// Unit tests for task reservations, ownership lookup, and the ToolGuard.
// No DSH host, Agent, Session, filesystem I/O, or network is involved.
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPathResolver, isSameOrDescendant, makeCwd } from '../lib/path-identity.js'
import { createTaskRegistry, MAX_ENDED_TASKS } from '../lib/task-registry.js'

const SELECTION = { provider: 'mock-provider', model: 'mock-model', reasoningEffort: 'high' }

function reserveFor(registry, overrides = {}) {
  return registry.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Implement the requested bounded change.',
    scope: ['/repo/src'],
    cwd: '/repo',
    ...overrides,
  })
}

function claimFor(registry, handle, childId, overrides = {}) {
  return registry.claim(childId, {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: handle.id,
    ...overrides,
  })
}

function execFor(name, args, agentId, cwd = '/repo', header = {}) {
  return {
    name,
    arguments: args,
    agent: agentId === undefined
      ? undefined
      : { id: agentId, session: { header: { cwd, ...header } } },
  }
}

function setupGuard() {
  const registry = createTaskRegistry()
  const handle = reserveFor(registry)
  registry.claim('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: handle.id,
  })
  return { registry, handle }
}

test('reserve dedupes same parent/role/task/scope and rejects overlapping active scopes', () => {
  const registry = createTaskRegistry()
  const first = reserveFor(registry)
  assert.equal(typeof first.id, 'string')
  assert.equal(typeof first.finish, 'function')
  const duplicate = reserveFor(registry)
  assert.equal(duplicate.id, first.id)

  assert.throws(
    () => reserveFor(registry, { role: 'oracle', prompt: 'Another task', scope: ['/repo/src/nested'] }),
    /overlap|write scope/i,
  )
  assert.throws(
    () => registry.reserve({
      parentId: 'parent-2',
      role: 'oracle',
      prompt: 'Cross-parent conflict',
      scope: ['/repo/src'],
      cwd: '/repo',
    }),
    /overlap/i,
  )
  const disjoint = reserveFor(registry, { role: 'oracle', prompt: 'Docs task', scope: ['/repo/docs'] })
  assert.notEqual(disjoint.id, first.id)

  // Duplicate paths within one reservation are deduped/pruned without conflicts.
  const fresh = createTaskRegistry()
  const deduped = fresh.reserve({
    parentId: 'parent-1',
    role: 'explorer',
    prompt: 'Inspect source',
    scope: ['/repo/src', '/repo/src', '/repo/src/deep/file.js', './src'],
    cwd: '/repo',
  })
  assert.notEqual(deduped, undefined)
  assert.throws(
    () => fresh.reserve({
      parentId: 'parent-1',
      role: 'oracle',
      prompt: 'Overlapping after dedupe',
      scope: ['/repo/src/other.js'],
      cwd: '/repo',
    }),
    /overlap/i,
  )
})

test('reserve normalizes Windows and POSIX scope paths before conflict checks', () => {
  const windows = createTaskRegistry()
  windows.reserve({
    parentId: 'win-parent',
    role: 'fixer',
    prompt: 'Edit Windows source',
    scope: ['src'],
    cwd: 'F:/work/repo',
  })
  assert.throws(
    () => windows.reserve({
      parentId: 'win-parent-2',
      role: 'oracle',
      prompt: 'Case-folded nested path',
      scope: ['f:\\WORK\\repo\\src\\deep\\file.ts'],
      cwd: 'F:/work/repo',
    }),
    /overlap/i,
  )
  assert.throws(
    () => windows.reserve({
      parentId: 'win-parent',
      role: 'oracle',
      prompt: 'Traversal resolves back into scope',
      scope: ['F:/work/repo/src/../src'],
      cwd: 'F:/work/repo',
    }),
    /overlap/i,
  )
  const disjoint = windows.reserve({
    parentId: 'win-parent',
    role: 'oracle',
    prompt: 'Docs task',
    scope: ['F:/work/repo/docs'],
    cwd: 'F:/work/repo',
  })
  assert.notEqual(disjoint, undefined)

  const posix = createTaskRegistry()
  posix.reserve({
    parentId: 'posix-parent',
    role: 'fixer',
    prompt: 'Edit POSIX file',
    scope: ['/repo/src/file.js'],
    cwd: '/repo',
  })
  assert.throws(
    () => posix.reserve({
      parentId: 'posix-parent',
      role: 'oracle',
      prompt: 'Ancestor overlaps file scope',
      scope: ['/repo/src'],
      cwd: '/repo',
    }),
    /overlap/i,
  )
  const sibling = posix.reserve({
    parentId: 'posix-parent',
    role: 'oracle',
    prompt: 'Sibling prefix does not overlap',
    scope: ['/repo/src2'],
    cwd: '/repo',
  })
  assert.notEqual(sibling, undefined)
})

test('reserve validates inputs and never retains or echoes the raw prompt', () => {
  const registry = createTaskRegistry()
  const secret = 'SECRET_PROMPT_TOKEN_9f3c'
  const handle = reserveFor(registry, { prompt: `Do the task with ${secret}` })
  assert.equal(JSON.stringify(handle).includes(secret), false)

  assert.throws(
    () => reserveFor(registry, {
      role: 'oracle',
      prompt: 'Conflicting task',
      scope: ['/repo/src/conflict.js'],
    }),
    (error) => {
      assert.match(error.message, /overlap/i)
      assert.equal(error.message.includes(secret), false)
      return true
    },
  )

  assert.throws(() => registry.reserve(null), /options must be an object/)
  assert.throws(() => reserveFor(registry, { parentId: '' }), /parentId/)
  assert.throws(() => reserveFor(registry, { role: '   ' }), /role/)
  assert.throws(() => reserveFor(registry, { prompt: '' }), /prompt/)
  assert.throws(() => reserveFor(registry, { prompt: 42 }), /prompt/)
  assert.throws(() => reserveFor(registry, { scope: 'src' }), /scope/)
  assert.throws(() => reserveFor(registry, { scope: [''] }), /scope entries/)
  assert.throws(() => reserveFor(registry, { cwd: 'relative/repo' }), /cwd/)
  assert.throws(() => reserveFor(registry, { cwd: undefined }), /cwd/)
  assert.throws(
    () => registry.reserve({ parentId: 'p', role: 'r', prompt: 'task', scope: ['C:relative'], cwd: 'F:/work' }),
    /scope path is ambiguous/i,
  )

  const claimed = registry.claim('child-secret', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: handle.id,
  })
  assert.equal(JSON.stringify(claimed).includes(secret), false)
})

test('finish releases scopes for all terminal statuses and cannot revive a task', () => {
  const registry = createTaskRegistry()
  const first = reserveFor(registry)
  assert.equal(first.finish('completed'), true)
  assert.equal(first.finish('failed'), false)

  const second = reserveFor(registry)
  assert.notEqual(second.id, first.id)
  assert.equal(second.finish('aborted'), true)

  const third = reserveFor(registry)
  assert.notEqual(third.id, second.id)
  assert.equal(third.finish('failed'), true)

  const fourth = reserveFor(registry)
  assert.throws(() => fourth.finish('cancelled'), /completed, aborted, or failed/)
  assert.throws(
    () => reserveFor(registry, { role: 'oracle', prompt: 'Still active', scope: ['/repo/src/x'] }),
    /overlap/i,
  )
  assert.equal(fourth.finish('completed'), true)
})

test('claim registers reserved ownership and lookup stays stable without implying start', () => {
  const registry = createTaskRegistry()
  const handle = reserveFor(registry)
  const selection = { ...SELECTION }
  const ownership = registry.claim('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    selection,
    taskId: handle.id,
  })
  assert.deepEqual(ownership, {
    childId: 'child-1',
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: handle.id,
  })
  assert.deepEqual(registry.lookup('child-1'), ownership)
  assert.equal(registry.lookup('missing'), undefined)
  assert.equal(registry.lookup(undefined), undefined)

  selection.provider = 'MUTATED_AFTER_CLAIM'
  assert.equal(registry.lookup('child-1').selection.provider, 'mock-provider')

  // claim does not finish the task: scopes stay reserved.
  assert.throws(
    () => reserveFor(registry, { role: 'oracle', prompt: 'Another', scope: ['/repo/src/other.js'] }),
    /overlap/i,
  )
  assert.throws(
    () => registry.claim('child-1', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    }),
    /already owns|already/i,
  )
  assert.throws(
    () => registry.claim('child-2', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    }),
    /already has a claimed child/i,
  )
  assert.throws(
    () => registry.claim('child-2', {
      parentId: 'parent-2',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    }),
    /do not match/i,
  )
  assert.throws(
    () => registry.claim('child-2', {
      parentId: 'parent-1',
      role: 'oracle',
      selection: SELECTION,
      taskId: handle.id,
    }),
    /do not match/i,
  )
  assert.throws(
    () => registry.claim('child-2', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: 'task-missing',
    }),
    /not an active reservation/i,
  )
  assert.throws(
    () => registry.claim('', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    }),
    /childId/,
  )
  assert.throws(
    () => registry.claim('child-3', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: null,
      taskId: handle.id,
    }),
    /selection/,
  )

  handle.finish('completed')
  assert.deepEqual(registry.lookup('child-1'), ownership)
  assert.throws(
    () => registry.claim('child-3', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    }),
    /not an active reservation/i,
  )
})

test('forget cancels an active unstarted reservation; ended children stay for continuation', () => {
  const registry = createTaskRegistry()
  const handle = reserveFor(registry)
  claimFor(registry, handle, 'child-1')
  assert.equal(registry.forget('child-1'), true)
  assert.equal(registry.lookup('child-1'), undefined)
  assert.equal(registry.forget('child-1'), false)
  assert.equal(registry.forget('missing'), false)
  assert.equal(handle.finish('aborted'), false)

  const retry = reserveFor(registry)
  assert.notEqual(retry.id, handle.id)
  claimFor(registry, retry, 'child-2')
  assert.equal(retry.finish('completed'), true)
  assert.notEqual(registry.lookup('child-2'), undefined)
  assert.equal(registry.forget('child-2'), false)
  assert.notEqual(registry.lookup('child-2'), undefined)
})

test('ended history is bounded while active claims are never evicted', () => {
  const registry = createTaskRegistry()
  const active = reserveFor(registry, { prompt: 'Active task', scope: ['/repo/active'] })
  claimFor(registry, active, 'active-child')

  for (let index = 1; index <= MAX_ENDED_TASKS + 1; index += 1) {
    const handle = registry.reserve({
      parentId: 'parent-1',
      role: 'oracle',
      prompt: `Ended task ${index}`,
      scope: ['/repo/ended'],
      cwd: '/repo',
    })
    registry.claim(`ended-${index}`, {
      parentId: 'parent-1',
      role: 'oracle',
      selection: SELECTION,
      taskId: handle.id,
    })
    assert.equal(handle.finish('completed'), true)
  }

  assert.notEqual(registry.lookup('active-child'), undefined)
  assert.equal(registry.lookup('ended-1'), undefined)
  assert.notEqual(registry.lookup('ended-2'), undefined)
  assert.notEqual(registry.lookup(`ended-${MAX_ENDED_TASKS + 1}`), undefined)
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/active/file.js' }, 'parent-1')),
    /delegated/i,
  )

  active.finish('completed')
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/active/file.js' }, 'parent-1')), undefined)
})

test('dispose clears state, disables the guard, and rejects new work', () => {
  const { registry, handle } = setupGuard()
  registry.dispose()
  registry.dispose()
  assert.equal(registry.lookup('child-1'), undefined)
  assert.equal(registry.forget('child-1'), false)
  assert.equal(handle.finish('completed'), false)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)
  assert.throws(() => reserveFor(registry), /disposed/)
  assert.throws(
    () => registry.claim('child-x', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    }),
    /disposed/,
  )
})

test('guard blocks active parent writes inside delegated scope only', () => {
  const { registry, handle } = setupGuard()
  const parentExec = (name, args, cwd = '/repo') => execFor(name, args, 'parent-1', cwd)

  for (const [name, args] of [
    ['write', { file_path: '/repo/src/a.js', content: 'x' }],
    ['edit', { file_path: '/repo/src/a.js', old_string: 'a', new_string: 'b' }],
    ['write', { file_path: '/repo/src', content: 'x' }],
    ['write', { file_path: '/repo/src/nested/deep.js', content: 'x' }],
    ['write', { path: '/repo/src/alias.js' }],
    ['write', { file_path: 'src/relative.js' }],
    ['write', { file_path: '/repo/src/../src/traversal.js' }],
  ]) {
    assert.match(registry.guard(parentExec(name, args)), /blocked .*delegated|write scope/i)
  }

  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src2/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('write', { file_path: '/other/root/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('read', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('glob', { pattern: 'src/**' })), undefined)
  assert.equal(registry.guard(parentExec('skill', { name: 'anything' })), undefined)
  assert.equal(registry.guard(parentExec('list_agents', {})), undefined)
  assert.match(
    registry.guard({
      name: 'write',
      arguments: { file_path: '/repo/src/session-id.js' },
      agent: { session: { id: 'parent-1', header: { cwd: '/repo' } } },
    }),
    /delegated/i,
  )

  // A relative target resolves from the agent cwd or the reservation cwd fallback.
  assert.match(
    registry.guard(execFor('write', { file_path: 'src/a.js' }, 'parent-1', undefined)),
    /delegated/i,
  )
  assert.match(
    registry.guard(execFor('write', null, 'parent-1')),
    /ambiguous/i,
  )
  assert.match(
    registry.guard(execFor('write', { file_path: 'bad\u0000path' }, 'parent-1')),
    /ambiguous/i,
  )

  handle.finish('completed')
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), undefined)
})

test('guard parses apply_patch targets, including moves, deletions, and malformed patches', () => {
  const { registry } = setupGuard()
  const patch = (body) => execFor('apply_patch', { input: body }, 'parent-1')

  assert.match(
    registry.guard(patch('*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n*** End Patch')),
    /blocked apply_patch.*delegated/i,
  )
  assert.match(
    registry.guard(patch('*** Begin Patch\n*** Add File: /repo/src/new.js\n+x\n*** End Patch')),
    /delegated/i,
  )
  assert.match(
    registry.guard(patch('*** Begin Patch\n*** Delete File: /repo/src/old.js\n*** End Patch')),
    /delegated/i,
  )
  assert.match(
    registry.guard(patch('*** Begin Patch\n*** Update File: docs/a.md\n*** Move to: /repo/src/moved.js\n*** End Patch')),
    /delegated/i,
  )
  assert.match(
    registry.guard(patch('*** Begin Patch\n*** Update File: src/a.js\n*** Update File: docs/b.md\n*** End Patch')),
    /delegated/i,
  )
  assert.equal(
    registry.guard(patch('*** Begin Patch\n*** Update File: docs/a.md\n@@\n-a\n+b\n*** End Patch')),
    undefined,
  )
  assert.match(registry.guard(patch('*** Begin Patch\n*** Update File:\n*** End Patch')), /ambiguous/i)
  assert.match(registry.guard(patch('not a valid patch')), /ambiguous/i)
})

test('guard normalizes Windows paths, case, traversal, and root-relative forms', () => {
  const registry = createTaskRegistry()
  const handle = registry.reserve({
    parentId: 'win-parent',
    role: 'fixer',
    prompt: 'Edit Windows source',
    scope: ['src'],
    cwd: 'F:/work/repo',
  })
  registry.claim('win-child', {
    parentId: 'win-parent',
    role: 'fixer',
    selection: SELECTION,
    taskId: handle.id,
  })
  const parent = (file, cwd = 'F:/work/repo') => execFor('write', { file_path: file }, 'win-parent', cwd)

  assert.match(registry.guard(parent('F:\\WORK\\repo\\src\\a.ts')), /delegated/i)
  assert.match(registry.guard(parent('F:/work/repo/src/a.ts')), /delegated/i)
  assert.match(registry.guard(parent('src\\a.ts')), /delegated/i)
  assert.match(registry.guard(parent('/work/repo/src/a.ts')), /delegated/i)
  assert.equal(registry.guard(parent('F:/work/repo/src/../other.ts')), undefined)
  assert.equal(registry.guard(parent('F:/work/repo/docs/a.ts')), undefined)
  assert.equal(registry.guard(parent('F:/work/repo/src2/a.ts')), undefined)
  assert.equal(registry.guard(parent('D:/work/repo/src/a.ts')), undefined)

  assert.equal(
    registry.guard(execFor('write', { file_path: 'F:/work/repo/src/a.ts' }, 'win-child', 'F:/work/repo')),
    undefined,
  )
  assert.equal(
    registry.guard(execFor('write', { file_path: 'src/a.ts' }, 'win-child', 'F:\\work\\repo')),
    undefined,
  )

  const posix = createTaskRegistry()
  const posixHandle = posix.reserve({
    parentId: 'posix-parent',
    role: 'fixer',
    prompt: 'Edit POSIX source',
    scope: ['/srv/app/src'],
    cwd: '/srv/app',
  })
  posix.claim('posix-child', {
    parentId: 'posix-parent',
    role: 'fixer',
    selection: SELECTION,
    taskId: posixHandle.id,
  })
  const posixParent = file => execFor('write', { file_path: file }, 'posix-parent', '/srv/app')
  assert.match(posix.guard(posixParent('/srv/app/src/a.js')), /delegated/i)
  assert.equal(posix.guard(posixParent('/srv/app/src2/a.js')), undefined)
  assert.equal(posix.guard(posixParent('/srv/app/other/a.js')), undefined)
  assert.equal(posix.guard(execFor('write', { file_path: '/srv/app/src/a.js' }, 'posix-child', '/srv/app')), undefined)
})

test('guard blocks shell tools for an active scoped delegation and its scoped child only', () => {
  const { registry, handle } = setupGuard()
  assert.match(registry.guard(execFor('bash', { command: 'rm -rf src' }, 'parent-1')), /blocked shell tool/i)
  assert.match(registry.guard(execFor('pwsh', { command: 'Remove-Item src' }, 'parent-1')), /blocked shell tool/i)
  assert.match(registry.guard(execFor('bash', { command: 'ls' }, 'child-1')), /blocked shell tool/i)
  assert.match(registry.guard(execFor('pwsh', { command: 'Get-ChildItem' }, 'child-1')), /blocked shell tool/i)
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'unrelated-agent')), undefined)

  handle.finish('completed')
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'child-1')), undefined)

  const emptyScope = createTaskRegistry()
  const handle2 = emptyScope.reserve({
    parentId: 'parent-1',
    role: 'explorer',
    prompt: 'Read only task',
    scope: [],
    cwd: '/repo',
  })
  emptyScope.claim('child-2', {
    parentId: 'parent-1',
    role: 'explorer',
    selection: SELECTION,
    taskId: handle2.id,
  })
  assert.equal(emptyScope.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)
  assert.equal(emptyScope.guard(execFor('bash', { command: 'ls' }, 'child-2')), undefined)
})

test('guard allows the authorized child in scope, unrelated agents, and read-only tools', () => {
  const { registry } = setupGuard()
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('edit', { file_path: 'src/a.js' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'unrelated-agent')), undefined)
  assert.match(registry.guard(execFor('bash', { command: 'ls' }, 'child-1')), /blocked shell tool/i)
  assert.equal(registry.guard(execFor('read', { file_path: '/repo/src/a.js' }, 'child-1')), undefined)

  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'child-1', '/repo', { parentSession: 'parent-1' })),
    undefined,
  )
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'child-1', '/repo', { parentSession: 'wrong-parent' })),
    /parentSession|identity claim/i,
  )
})

test('guard is synchronous, destructures safely, and never throws on malformed input', () => {
  const { registry } = setupGuard()
  const guard = registry.guard
  assert.equal(typeof guard, 'function')
  assert.equal(guard.length, 1)
  for (const input of [
    undefined,
    null,
    42,
    'text',
    {},
    { name: 'write', arguments: null },
    { name: 'write', arguments: { file_path: 42 }, agent: { id: 'parent-1' } },
    { name: 'apply_patch', arguments: { input: 42 }, agent: { id: 'parent-1' } },
    { name: 'bash', arguments: null, agent: { id: 'parent-1' } },
    { name: 'send_message', arguments: { agent: 42 }, agent: { id: 'parent-1' } },
  ]) {
    assert.doesNotThrow(() => guard(input))
  }
  assert.equal(guard({ name: 'write', arguments: { file_path: '/x' }, agent: { id: 'unrelated' } }), undefined)
})

test('guard blocks native send_message to registered plugin children and redirects to orchestrator', () => {
  const registry = createTaskRegistry()
  const active = reserveFor(registry)
  claimFor(registry, active, 'child-1')

  const direct = registry.guard(execFor('send_message', { agent: 'child-1', message: 'continue' }, 'parent-1'))
  assert.match(direct, /blocked native send_message/i)
  assert.match(direct, /bypass orchestrator/i)
  assert.match(direct, /orchestrator/)
  assert.match(direct, /childId "child-1"/)
  assert.match(direct, /incremental continuation/i)

  for (const sender of ['parent-2', 'child-1', 'unrelated-agent']) {
    const denial = registry.guard(execFor('send_message', { agent: 'child-1', message: 'continue' }, sender))
    assert.match(denial, /verified direct parent|cross-parent|not verified/i)
    assert.match(denial, /childId "child-1"/)
    assert.match(denial, /orchestrator/)
  }
  for (const args of [
    { subagent_id: 'child-1', message: 'legacy argument' },
    { agent_id: 'child-1', message: 'legacy argument' },
    { agent: 'lead/child-1', message: 'full path' },
  ]) {
    assert.match(
      registry.guard(execFor('send_message', args, 'parent-2')),
      /blocked native send_message/i,
    )
  }
  assert.match(
    registry.guard({ name: 'send_message', arguments: { agent: 'child-1', message: 'no sender' } }),
    /blocked native send_message/i,
  )
  assert.equal(
    registry.guard(execFor('send_message', { agent: 'not-registered', message: 'hello' }, 'parent-2')),
    undefined,
  )
  assert.equal(
    registry.guard(execFor('send_message', { agent: 'lead', message: 'report' }, 'child-1')),
    undefined,
  )

  active.finish('completed')
  assert.notEqual(registry.lookup('child-1'), undefined)
  assert.match(
    registry.guard(execFor('send_message', { agent: 'child-1', message: 'more' }, 'parent-1')),
    /orchestrator.*childId "child-1"/i,
  )

  const nested = registry.reserve({
    parentId: 'child-1',
    role: 'explorer',
    prompt: 'Nested task',
    scope: ['/repo/nested'],
    cwd: '/repo',
  })
  registry.claim('grandchild-1', {
    parentId: 'child-1',
    role: 'explorer',
    selection: SELECTION,
    taskId: nested.id,
  })
  assert.equal(
    registry.guard(execFor(
      'send_message',
      { agent: 'child-1', message: 'report' },
      'grandchild-1',
      '/repo',
      { parentSession: 'child-1' },
    )),
    undefined,
  )
  assert.match(
    registry.guard(execFor(
      'send_message',
      { agent: 'child-1', message: 'report' },
      'grandchild-1',
      '/repo',
      { parentSession: 'wrong-parent' },
    )),
    /parentSession|identity claim/i,
  )
})

test('D1: locks dedupe by task, role, and scope from actual arguments only', () => {
  const registry = createTaskRegistry()
  const base = {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Prose says edit docs, but the actual scope is src.',
    scope: ['/repo/src'],
    cwd: '/repo',
  }
  const first = registry.reserve(base)
  assert.equal(registry.reserve({ ...base, scope: ['src'] }).id, first.id)

  // The LOCK follows actual arguments, not the prompt prose.
  const parentExec = file => execFor('write', { file_path: file }, 'parent-1', '/repo')
  assert.match(registry.guard(parentExec('/repo/src/a.js')), /delegated/i)
  assert.equal(registry.guard(parentExec('/repo/docs/a.js')), undefined)

  const differentRole = registry.reserve({
    ...base,
    role: 'explorer',
    scope: ['/repo/docs'],
  })
  assert.notEqual(differentRole.id, first.id)
  const differentScope = registry.reserve({
    ...base,
    scope: ['/repo/test'],
  })
  assert.notEqual(differentScope.id, first.id)
})

test('D2/D4: skill loading order and conflicting guidance never alter registered tasks', () => {
  const { registry, handle } = setupGuard()
  const before = registry.lookup('child-1')

  // Skills loaded before or after the reservation, plus conflicting guidance
  // telling the main model to do the work itself, cannot change the record.
  const fresh = createTaskRegistry()
  assert.equal(
    fresh.guard(execFor('skill', { name: 'dsh-super-code' }, 'parent-1')),
    undefined,
  )
  const late = reserveFor(fresh)
  assert.notEqual(late.id, undefined)

  for (const [name, args] of [
    ['skill', { name: 'dsh-super-code', command: 'do-it-yourself' }],
    ['skill', { name: 'another-skill' }],
    ['read', { file_path: '/repo/src/a.js' }],
    ['glob', { pattern: 'src/**' }],
    ['grep', { pattern: 'x' }],
    ['list_agents', {}],
  ]) {
    assert.equal(registry.guard(execFor(name, args, 'parent-1')), undefined)
  }
  assert.deepEqual(registry.lookup('child-1'), before)

  // Conflicting skill advice does not unlock the delegated scope or shell.
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    /delegated/i,
  )
  assert.match(
    registry.guard(execFor('bash', { command: 'echo do-it-yourself > src/a.js' }, 'parent-1')),
    /blocked shell tool/i,
  )
  assert.throws(
    () => reserveFor(registry, {
      role: 'oracle',
      prompt: 'Skill says take over',
      scope: ['/repo/src/takeover.js'],
    }),
    /overlap/i,
  )

  // Only the explicit terminal call releases the lock.
  assert.equal(handle.finish('completed'), true)
  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )
})

test('D3/D4: unstarted, active, failed, and forgotten tasks are never treated as complete', () => {
  const registry = createTaskRegistry()
  const task = reserveFor(registry)

  // Reserved without a claim: parent is already locked, no child ownership exists.
  assert.equal(registry.lookup(task.id), undefined)
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    /delegated/i,
  )

  // Claiming does not mean started or completed: scope stays locked.
  claimFor(registry, task, 'child-1')
  assert.notEqual(registry.lookup('child-1'), undefined)
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    /delegated/i,
  )

  // Explicit failure releases scope and keeps ended ownership for continuation only.
  assert.equal(task.finish('failed'), true)
  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )
  assert.notEqual(registry.lookup('child-1'), undefined)
  assert.equal(task.finish('completed'), false)

  // An unstarted reservation forgotten is discarded, not completed.
  const second = reserveFor(registry)
  claimFor(registry, second, 'child-2')
  assert.equal(registry.forget('child-2'), true)
  assert.equal(registry.lookup('child-2'), undefined)
  assert.equal(second.finish('aborted'), false)
  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )

  // An explicit user abort releases scope and retains the ended child.
  const third = reserveFor(registry)
  claimFor(registry, third, 'child-3')
  assert.equal(third.finish('aborted'), true)
  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )
  assert.notEqual(registry.lookup('child-3'), undefined)
})

test('D5: no reservation and missing scope never create a global lock or affect unrelated sessions', () => {
  const fresh = createTaskRegistry()
  assert.equal(fresh.guard(execFor('write', { file_path: '/any/file.js' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('edit', { file_path: '/any/file.js' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('bash', { command: 'rm -rf /tmp/x' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('skill', { name: 'dsh-super-code' }, 'parent-1')), undefined)

  // Explicit task with missing/empty scope: no file or shell lock anywhere.
  const emptyScopeTask = reserveFor(fresh, { role: 'explorer', prompt: 'Read and report', scope: [] })
  claimFor(fresh, emptyScopeTask, 'empty-child', { role: 'explorer' })
  assert.equal(fresh.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)
  assert.equal(
    fresh.guard(execFor('write', { file_path: '/anywhere/out.js' }, 'empty-child')),
    undefined,
  )
  const missingScopeTask = fresh.reserve({
    parentId: 'parent-1',
    role: 'explorer',
    prompt: 'Read without an explicit scope',
    cwd: '/repo',
  })
  claimFor(fresh, missingScopeTask, 'no-scope-child', { role: 'explorer' })
  assert.equal(
    fresh.guard(execFor('write', { file_path: '/anywhere/missing-scope.js' }, 'parent-1')),
    undefined,
  )
  assert.equal(fresh.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)

  // A scoped task locks only its own delegating parent and its own scope.
  const scoped = createTaskRegistry()
  const handle = reserveFor(scoped)
  claimFor(scoped, handle, 'child-1')
  assert.equal(
    scoped.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-2')),
    undefined,
  )
  assert.equal(scoped.guard(execFor('bash', { command: 'ls' }, 'parent-2')), undefined)
  assert.equal(
    scoped.guard(execFor('write', { file_path: '/other/root/a.js' }, 'parent-1')),
    undefined,
  )
  assert.equal(
    scoped.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'unrelated-agent')),
    undefined,
  )
})

test('a verified child cannot write outside its delegated scope', () => {
  const { registry, handle } = setupGuard()
  const childExec = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(childExec('edit', { file_path: 'src/a.js' })), undefined)

  assert.match(
    registry.guard(childExec('write', { file_path: '/repo/docs/a.js' })),
    /outside the write scope/i,
  )
  assert.match(
    registry.guard(childExec('edit', { file_path: '/repo/src2/a.js' })),
    /outside the write scope/i,
  )
  assert.match(
    registry.guard(childExec('write', { file_path: '/repo/src/../docs/a.js' })),
    /outside the write scope/i,
  )
  assert.match(
    registry.guard(childExec('apply_patch', {
      input: '*** Begin Patch\n*** Update File: docs/a.md\n-x\n+y\n*** End Patch',
    })),
    /outside the write scope/i,
  )
  assert.match(
    registry.guard(childExec('apply_patch', {
      input: '*** Begin Patch\n*** Update File: /repo/src/a.js\n*** Move to: /repo/docs/a.md\n*** End Patch',
    })),
    /outside the write scope/i,
  )
  assert.match(
    registry.guard(childExec('write', { file_path: 'bad\u0000path' })),
    /ambiguous/i,
  )

  // A scoped child's shell is denied by the guard while its scope is active.
  assert.match(registry.guard(childExec('bash', { command: 'ls' })), /blocked shell tool/i)

  handle.finish('completed')
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/docs/a.js' })), undefined)
})

test('guard blocks same-tree name and session message bypasses without affecting unrelated trees', () => {
  const registry = createTaskRegistry()
  const first = reserveFor(registry)
  registry.claim('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: first.id,
    name: 'agent-1',
  })
  const sibling = reserveFor(registry, {
    role: 'oracle',
    prompt: 'Review the docs',
    scope: ['/repo/docs'],
  })
  registry.claim('child-2', {
    parentId: 'parent-1',
    role: 'oracle',
    selection: SELECTION,
    taskId: sibling.id,
    name: 'agent-2',
  })
  const send = (sender, target, header = {}) => registry.guard(
    execFor('send_message', { agent: target, message: 'hi' }, sender, '/repo', header),
  )

  for (const target of ['agent-1', 'lead/agent-1', 'child-1', 'lead/child-1', 'fixer']) {
    assert.match(send('parent-1', target), /blocked native send_message/i)
  }
  for (const target of ['agent-1', 'lead/agent-1', 'child-1']) {
    assert.match(
      send('child-2', target, { parentSession: 'parent-1' }),
      /verified direct parent|same-tree non-parent|cross-parent/i,
    )
  }
  assert.match(
    registry.guard(execFor(
      'send_message',
      { agent: 'agent-1', message: 'hi' },
      'native-sibling',
      '/repo',
      { parentSession: 'parent-1' },
    )),
    /blocked native send_message/i,
  )

  // A colliding name in another tree is unaffected; a globally unique childId is not.
  assert.equal(send('parent-2', 'agent-1'), undefined)
  assert.match(send('parent-2', 'child-1'), /blocked native send_message/i)

  // The independent-session messaging tool cannot bypass the same ownership check.
  assert.match(
    registry.guard(execFor('session_send_message', { session_id: 'child-1', message: 'hi' }, 'parent-1')),
    /blocked session_send_message.*orchestrator.*childId "child-1"/i,
  )
  assert.equal(
    registry.guard(execFor('session_send_message', { session_id: 'other-session', message: 'hi' }, 'parent-1')),
    undefined,
  )
  assert.equal(send('parent-1', 'unregistered-target'), undefined)
})

const SELECTION_LOW = { provider: 'mock-provider', model: 'mock-model', reasoningEffort: 'low' }

function endedChildForResume(registry, overrides = {}) {
  const task = reserveFor(registry, overrides)
  claimFor(registry, task, 'child-1')
  assert.equal(task.finish('completed'), true)
  return { task, ownership: registry.lookup('child-1') }
}

test('logical task identity, normalized scope keys, and reserve status stay separate from execution locks', () => {
  const registry = createTaskRegistry()
  const first = registry.reserveWithStatus({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Implement the bounded change.',
    scope: ['/repo/docs', '/repo/src'],
    cwd: '/repo',
    logicalTaskId: 'logical-task-1',
    stage: '0',
  })
  assert.equal(first.created, true)
  assert.equal(first.handle.logicalTaskId, 'logical-task-1')
  assert.equal(first.handle.stage, '0')
  assert.deepEqual(first.handle.scopeKeys, ['posix:/repo/docs', 'posix:/repo/src'])

  const duplicate = registry.reserveWithStatus({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Implement the bounded change.',
    scope: ['/repo/src', '/repo/docs'],
    cwd: '/repo',
    logicalTaskId: 'logical-task-1',
    stage: '0',
  })
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.handle.id, first.handle.id)
  assert.equal(registry.activeTaskIdOf('child-logical'), undefined)

  registry.claim('child-logical', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: first.handle.id,
  })
  assert.deepEqual(registry.identityOf('child-logical'), { taskId: 'logical-task-1', stage: '0' })
  assert.equal(registry.activeTaskIdOf('child-logical'), first.handle.id)
  // Existing lookup ownership stays in the execution-lock namespace.
  assert.equal(registry.lookup('child-logical').taskId, first.handle.id)

  assert.equal(first.handle.finish('completed'), true)
  assert.equal(registry.activeTaskIdOf('child-logical'), undefined)
  assert.deepEqual(registry.identityOf('child-logical'), { taskId: 'logical-task-1', stage: '0' })

  const resumed = registry.resume('child-logical', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue the bounded change.',
    selection: SELECTION,
  })
  assert.notEqual(resumed.id, first.handle.id)
  assert.equal(resumed.logicalTaskId, 'logical-task-1')
  assert.equal(resumed.stage, '0')
  assert.deepEqual(resumed.scopeKeys, ['posix:/repo/docs', 'posix:/repo/src'])
  assert.equal(registry.activeTaskIdOf('child-logical'), resumed.id)
  assert.deepEqual(registry.identityOf('child-logical'), { taskId: 'logical-task-1', stage: '0' })

  assert.equal(resumed.rollback(), true)
  assert.deepEqual(registry.identityOf('child-logical'), { taskId: 'logical-task-1', stage: '0' })
  assert.equal(registry.activeTaskIdOf('child-logical'), undefined)
  assert.equal(registry.lookup('child-logical').taskId, first.handle.id)

  const again = registry.resume('child-logical', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue again.',
    selection: SELECTION,
  })
  assert.equal(again.logicalTaskId, 'logical-task-1')
  assert.equal(registry.forget('child-logical'), true)
  assert.equal(registry.identityOf('child-logical'), undefined)
  assert.equal(registry.activeTaskIdOf('child-logical'), undefined)
})

test('logical task identity defaults to the first execution lock and is inherited across resumes', () => {
  const registry = createTaskRegistry()
  const original = reserveFor(registry)
  assert.equal(original.logicalTaskId, original.id)
  assert.equal(original.stage, undefined)
  claimFor(registry, original, 'child-legacy')
  assert.deepEqual(registry.identityOf('child-legacy'), { taskId: original.id })
  assert.equal(original.finish('completed'), true)

  const resumed = registry.resume('child-legacy', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Legacy continuation.',
    selection: SELECTION,
  })
  assert.notEqual(resumed.id, original.id)
  assert.equal(resumed.logicalTaskId, original.id)
  assert.deepEqual(registry.identityOf('child-legacy'), { taskId: original.id })
  assert.equal(resumed.finish('completed'), true)

  const second = registry.resume('child-legacy', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Another legacy continuation.',
    selection: SELECTION,
  })
  assert.equal(second.logicalTaskId, original.id)
  assert.equal(second.finish('completed'), true)
})

test('reserve rejects invalid logical identity metadata without retaining a lock', () => {
  const registry = createTaskRegistry()
  const base = {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Invalid metadata.',
    scope: ['/repo/src'],
    cwd: '/repo',
  }
  assert.throws(() => registry.reserve({ ...base, logicalTaskId: '' }), /logicalTaskId/)
  assert.throws(() => registry.reserve({ ...base, logicalTaskId: 7 }), /logicalTaskId/)
  assert.throws(() => registry.reserve({ ...base, stage: '' }), /stage/)
  assert.throws(() => registry.reserve({ ...base, stage: 7 }), /stage/)
  const handle = registry.reserve(base)
  assert.equal(handle.finish('completed'), true)
  const probe = registry.reserve(base)
  assert.equal(probe.finish('completed'), true)
})

test('B01: resume re-registers a continuation with inherited scope and keeps the child identity', () => {
  const registry = createTaskRegistry()
  const { task: original, ownership: originalOwnership } = endedChildForResume(registry)
  const parentExec = (name, args) => execFor(name, args, 'parent-1')
  const childExec = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

  // The continuation returns a task handle and inherits the original scope.
  const resumed = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue the assigned task.',
    scope: [],
    selection: SELECTION_LOW,
  })
  assert.notEqual(resumed.id, original.id)
  assert.equal(typeof resumed.finish, 'function')
  assert.equal(typeof resumed.rollback, 'function')
  assert.deepEqual(registry.lookup('child-1'), {
    childId: 'child-1',
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION_LOW,
    taskId: resumed.id,
  })

  // Both the parent and the child are locked again during the continuation.
  assert.match(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), /delegated/i)
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.match(registry.guard(childExec('write', { file_path: '/repo/docs/a.js' })), /outside the write scope/i)

  // Finishing releases the execution locks but keeps the long-term identity.
  assert.equal(resumed.finish('completed'), true)
  assert.equal(resumed.finish('failed'), false)
  assert.deepEqual(registry.lookup('child-1'), {
    childId: 'child-1',
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION_LOW,
    taskId: resumed.id,
  })
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('bash', { command: 'ls' })), undefined)

  // Omitting the scope inherits the original authorization as well.
  const again = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Second continuation.',
    selection: SELECTION_LOW,
  })
  assert.notEqual(again.id, resumed.id)
  assert.match(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), /delegated/i)
  assert.match(registry.guard(childExec('write', { file_path: '/repo/docs/a.js' })), /outside the write scope/i)
  assert.equal(again.finish('completed'), true)
  assert.deepEqual(registry.lookup('child-1').selection, SELECTION_LOW)
  assert.notEqual(originalOwnership.taskId, registry.lookup('child-1').taskId)
})

test('B01: resume accepts an explicit narrowed scope relative to the original cwd only', () => {
  const registry = createTaskRegistry()
  endedChildForResume(registry)
  const parentExec = (name, args) => execFor(name, args, 'parent-1')
  const childExec = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

  const resumed = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue inside a narrower directory.',
    scope: ['src/deep'],
    selection: SELECTION_LOW,
  })
  assert.match(registry.guard(parentExec('write', { file_path: '/repo/src/deep/a.js' })), /delegated/i)
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/other.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/deep/a.js' })), undefined)
  assert.match(registry.guard(childExec('write', { file_path: '/repo/src/other.js' })), /outside the write scope/i)
  assert.equal(resumed.finish('completed'), true)

  const before = registry.lookup('child-1')
  for (const scope of [
    ['/repo/src2'],
    ['/repo/docs'],
    ['/repo'],
    ['..'],
    ['src/../docs'],
    ['src/deep'],
  ]) {
    if (scope[0] === 'src/deep') {
      // A narrowed path inside the original scope is still accepted after a finish.
      const allowed = registry.resume('child-1', {
        parentId: 'parent-1',
        role: 'fixer',
        prompt: 'Narrow again.',
        scope,
        selection: SELECTION_LOW,
      })
      assert.equal(allowed.finish('completed'), true)
      continue
    }
    assert.throws(
      () => registry.resume('child-1', {
        parentId: 'parent-1',
        role: 'fixer',
        prompt: 'Try to widen the scope.',
        scope,
        selection: SELECTION_LOW,
      }),
      (error) => {
        assert.match(error.message, /expand|cannot widen|outside the original/i)
        assert.equal(error.code, 'SCOPE_ESCALATION')
        return true
      },
    )
    // A refused widening leaves the registered identity and no active lock.
    assert.deepEqual(registry.lookup('child-1'), before)
    assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/deep/a.js' })), undefined)
  }

  // An originally unscoped child may be narrowed for one continuation.
  const unscoped = createTaskRegistry()
  const broad = unscoped.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Unscoped task.',
    scope: [],
    cwd: '/repo',
  })
  unscoped.claim('child-broad', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: broad.id,
  })
  assert.equal(broad.finish('completed'), true)
  const narrowed = unscoped.resume('child-broad', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Narrow the unscoped task.',
    scope: ['/repo/docs'],
    selection: SELECTION_LOW,
  })
  assert.match(
    unscoped.guard(execFor('write', { file_path: '/repo/docs/a.js' }, 'parent-1')),
    /delegated/i,
  )
  assert.equal(
    unscoped.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )
  assert.equal(narrowed.finish('completed'), true)
})

test('B01: resume refuses active duplicates, wrong identity, and invalid arguments', () => {
  const registry = createTaskRegistry()
  const original = reserveFor(registry)
  claimFor(registry, original, 'child-1')
  const resumeInput = {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue.',
    scope: [],
    selection: SELECTION_LOW,
  }
  const expectCode = (code, action) => assert.throws(action, error => {
    assert.equal(error.code, code)
    return true
  })

  // The first task is still active: a continuation cannot run concurrently.
  expectCode('CHILD_TASK_ACTIVE', () => registry.resume('child-1', resumeInput))
  assert.deepEqual(registry.lookup('child-1'), {
    childId: 'child-1',
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: original.id,
  })

  assert.equal(original.finish('completed'), true)
  const resumed = registry.resume('child-1', resumeInput)
  expectCode('CHILD_TASK_ACTIVE', () => registry.resume('child-1', { ...resumeInput, prompt: 'Again.' }))
  assert.deepEqual(registry.lookup('child-1').taskId, resumed.id)
  assert.match(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), /delegated/i)
  assert.equal(resumed.finish('completed'), true)

  const before = registry.lookup('child-1')
  expectCode('CHILD_NOT_FOUND', () => registry.resume('missing', resumeInput))
  expectCode('CHILD_PARENT_MISMATCH', () => registry.resume('child-1', { ...resumeInput, parentId: 'parent-2' }))
  expectCode('CHILD_ROLE_MISMATCH', () => registry.resume('child-1', { ...resumeInput, role: 'oracle' }))
  assert.throws(() => registry.resume('', resumeInput), /childId/)
  assert.throws(() => registry.resume(undefined, resumeInput), /childId/)
  assert.throws(() => registry.resume('child-1', null), /options must be an object/)
  assert.throws(() => registry.resume('child-1', { ...resumeInput, prompt: '' }), /prompt/)
  assert.throws(() => registry.resume('child-1', { ...resumeInput, scope: 'src' }), /scope/)
  assert.throws(() => registry.resume('child-1', { ...resumeInput, scope: [''] }), /scope entries/)
  assert.throws(() => registry.resume('child-1', { ...resumeInput, selection: null }), /selection/)
  assert.deepEqual(registry.lookup('child-1'), before)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)

  // An unstarted claim that was forgotten cannot be resumed as a continuation.
  const pending = reserveFor(registry, { role: 'oracle', prompt: 'Pending task.', scope: ['/repo/docs'] })
  registry.claim('child-pending', {
    parentId: 'parent-1',
    role: 'oracle',
    selection: SELECTION,
    taskId: pending.id,
  })
  assert.equal(registry.forget('child-pending'), true)
  expectCode('CHILD_NOT_FOUND', () => registry.resume('child-pending', {
    ...resumeInput,
    role: 'oracle',
    scope: ['/repo/docs'],
  }))
  assert.equal(pending.finish('aborted'), false)

  // A continuation that never started can still be released before sending.
  const cancellable = registry.resume('child-1', {
    ...resumeInput,
    prompt: 'Cancel before sending.',
  })
  assert.equal(registry.forget('child-1'), true)
  assert.equal(registry.lookup('child-1'), undefined)
  assert.equal(cancellable.finish('aborted'), false)
  expectCode('CHILD_NOT_FOUND', () => registry.resume('child-1', resumeInput))
})

test('B01: rollback restores the previous child identity and releases the continuation task', () => {
  const registry = createTaskRegistry()
  const { ownership: before } = endedChildForResume(registry)
  const parentExec = file => execFor('write', { file_path: file }, 'parent-1')
  const childExec = file => execFor('write', { file_path: file }, 'child-1', '/repo', { parentSession: 'parent-1' })

  const resumed = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue inside a subdirectory.',
    scope: ['src/deep'],
    selection: SELECTION_LOW,
  })
  assert.notDeepEqual(registry.lookup('child-1'), before)
  assert.match(registry.guard(parentExec('/repo/src/deep/a.js')), /delegated/i)

  assert.equal(resumed.rollback(), true)
  assert.equal(resumed.rollback(), false)
  assert.equal(resumed.finish('completed'), false)
  assert.deepEqual(registry.lookup('child-1'), before)
  assert.equal(registry.guard(parentExec('/repo/src/deep/a.js')), undefined)
  assert.equal(registry.guard(parentExec('/repo/src/a.js')), undefined)
  assert.equal(registry.guard(childExec('/repo/docs/a.js')), undefined)
  const retry = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Retry the continuation.',
    selection: SELECTION_LOW,
  })
  assert.notEqual(registry.lookup('child-1').taskId, before.taskId)
  assert.equal(typeof retry.rollback, 'function')
  assert.equal(retry.finish('completed'), true)
  assert.equal(retry.rollback(), false)
  assert.equal(registry.lookup('child-1').taskId, retry.id)
})

test('B01: repeated resumes keep one bounded history entry and never evict active claims', () => {
  const registry = createTaskRegistry()
  const active = reserveFor(registry, { prompt: 'Still active.', scope: ['/repo/active'] })
  claimFor(registry, active, 'active-child')
  const ended = reserveFor(registry, { prompt: 'Resumable task.', scope: ['/repo/resume'] })
  claimFor(registry, ended, 'resumed-child')
  assert.equal(ended.finish('completed'), true)

  for (let index = 1; index <= MAX_ENDED_TASKS + 5; index += 1) {
    const resumed = registry.resume('resumed-child', {
      parentId: 'parent-1',
      role: 'fixer',
      prompt: `Continuation ${index}.`,
      selection: SELECTION_LOW,
    })
    assert.notEqual(registry.lookup('resumed-child'), undefined)
    assert.equal(resumed.finish('completed'), true)
  }
  assert.notEqual(registry.lookup('resumed-child'), undefined)
  assert.notEqual(registry.lookup('active-child'), undefined)

  const continuing = registry.resume('resumed-child', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Long continuation.',
    selection: SELECTION_LOW,
  })
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/resume/a.js' }, 'parent-1')),
    /delegated/i,
  )
  for (let index = 1; index <= MAX_ENDED_TASKS + 2; index += 1) {
    const other = registry.reserve({
      parentId: 'parent-2',
      role: 'oracle',
      prompt: `Churn ${index}.`,
      scope: ['/repo/churn'],
      cwd: '/repo',
    })
    registry.claim(`churn-${index}`, {
      parentId: 'parent-2',
      role: 'oracle',
      selection: SELECTION,
      taskId: other.id,
    })
    assert.equal(other.finish('completed'), true)
  }
  assert.notEqual(registry.lookup('active-child'), undefined)
  assert.notEqual(registry.lookup('resumed-child'), undefined)
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/resume/a.js' }, 'parent-1')),
    /delegated/i,
  )
  assert.equal(continuing.finish('completed'), true)
})

function makeWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-auto-slim-registry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function linkDirectory(target, link) {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') return false
    throw error
  }
}

function patchFileLine(action, file, moveTo) {
  return `*** Begin Patch\n*** ${action} File: ${file}\n${moveTo === undefined ? '' : `*** Move to: ${moveTo}\n`}*** End Patch`
}

test('B02: scope comparisons use physical identity across an alias (Junction or symlink)', (t) => {
  const root = makeWorkspace(t)
  const real = join(root, 'real')
  const realSrc = join(real, 'src')
  mkdirSync(realSrc, { recursive: true })
  const alias = join(root, 'alias')
  if (!linkDirectory(real, alias)) {
    t.skip('directory links are unavailable')
    return
  }

  for (const [scopeEntry, label] of [
    [join(alias, 'src'), 'alias scope'],
    [join(real, 'src'), 'real scope'],
  ]) {
    const registry = createTaskRegistry()
    const handle = registry.reserve({
      parentId: 'parent-1',
      role: 'fixer',
      prompt: `Edit source with ${label}.`,
      scope: [scopeEntry],
      cwd: root,
    })
    registry.claim('child-1', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    })
    const parent = (file, cwd = root) => execFor('write', { file_path: file }, 'parent-1', cwd)
    const child = (name, args, cwd = real) => execFor(name, args, 'child-1', cwd, { parentSession: 'parent-1' })

    // The same physical directory is blocked for the parent through either entry.
    assert.match(registry.guard(parent(join(real, 'src', 'a.js'))), /blocked write.*delegated/i, label)
    assert.match(registry.guard(parent(join(alias, 'src', 'a.js'))), /blocked write.*delegated/i, label)
    assert.equal(registry.guard(child('write', { file_path: join(real, 'src', 'a.js') })), undefined, label)
    assert.equal(registry.guard(child('write', { file_path: join(alias, 'src', 'a.js') })), undefined, label)

    // A real cwd with a relative target is not falsely rejected by its alias.
    assert.equal(registry.guard(child('write', { file_path: join('src', 'relative.js') }, real)), undefined, label)
    assert.equal(registry.guard(child('write', { file_path: join('src', 'via-alias.js') }, alias)), undefined, label)

    // Adjacent prefixes and other directories stay outside the scope.
    assert.match(registry.guard(child('write', { file_path: join(real, 'src2', 'a.js') })), /outside the write scope/i, label)
    assert.match(registry.guard(child('write', { file_path: join(real, 'docs', 'a.js') })), /outside the write scope/i, label)
    assert.equal(handle.finish('completed'), true)
  }
})

test('B02: links cannot smuggle a child write outside the scope or bypass the parent lock', (t) => {
  const root = makeWorkspace(t)
  const real = join(root, 'real')
  const src = join(real, 'src')
  const docs = join(real, 'docs')
  const outside = join(root, 'outside')
  mkdirSync(src, { recursive: true })
  mkdirSync(docs, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const linkOut = join(src, 'out')
  const linkIn = join(docs, 'in')
  if (!linkDirectory(outside, linkOut) || !linkDirectory(src, linkIn)) {
    t.skip('directory links are unavailable')
    return
  }

  const registry = createTaskRegistry()
  const handle = registry.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Edit source through links.',
    scope: [src],
    cwd: root,
  })
  registry.claim('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: handle.id,
  })
  const parent = file => execFor('write', { file_path: file }, 'parent-1', root)
  const child = file => execFor('write', { file_path: file }, 'child-1', root, { parentSession: 'parent-1' })

  // A link inside the scope that points outside cannot carry a child write out.
  assert.match(registry.guard(child(join(linkOut, 'escape.js'))), /outside the write scope/i)
  assert.match(registry.guard(child(join(outside, 'escape.js'))), /outside the write scope/i)
  assert.equal(registry.guard(parent(join(linkOut, 'escape.js'))), undefined)

  // A link outside the scope that points inside is still inside the parent lock.
  assert.equal(registry.guard(child(join(linkIn, 'inside.js'))), undefined)
  assert.match(registry.guard(parent(join(linkIn, 'inside.js'))), /blocked write.*delegated/i)
  assert.match(registry.guard(child(join(docs, 'inside.js'))), /outside the write scope/i)
  assert.equal(handle.finish('completed'), true)
})

test('B02: new files resolve through the nearest existing parent while unconfirmable paths are denied', (t) => {
  const root = makeWorkspace(t)
  const src = join(root, 'src')
  const docs = join(root, 'docs')
  mkdirSync(src, { recursive: true })
  mkdirSync(docs, { recursive: true })
  const registry = createTaskRegistry()
  const handle = registry.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Edit new and moved files.',
    scope: [src],
    cwd: root,
  })
  registry.claim('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: handle.id,
  })
  const parent = (name, args) => execFor(name, args, 'parent-1', root)
  const child = (name, args) => execFor(name, args, 'child-1', root, { parentSession: 'parent-1' })

  // Neither the nested directories nor the file exist yet.
  const newFile = join(src, 'newdir', 'deep', 'new.js')
  assert.equal(registry.guard(child('write', { file_path: newFile })), undefined)
  assert.match(registry.guard(parent('write', { file_path: newFile })), /blocked write.*delegated/i)

  // Adjacent same-prefix directories do not overlap.
  assert.match(registry.guard(child('write', { file_path: join(root, 'src2', 'a.js') })), /outside the write scope/i)
  assert.equal(registry.guard(parent('write', { file_path: join(root, 'src2', 'a.js') })), undefined)

  // Applying a move checks both the source and destination identities.
  assert.equal(
    registry.guard(child('apply_patch', {
      input: patchFileLine('Update', join(src, 'a.js'), join(src, 'newdir', 'moved.js')),
    })),
    undefined,
  )
  assert.match(
    registry.guard(child('apply_patch', {
      input: patchFileLine('Update', join(src, 'a.js'), join(docs, 'moved.js')),
    })),
    /outside the write scope/i,
  )
  assert.match(
    registry.guard(child('apply_patch', {
      input: patchFileLine('Update', join(docs, 'a.js'), join(src, 'moved.js')),
    })),
    /outside the write scope/i,
  )
  assert.match(
    registry.guard(parent('apply_patch', {
      input: patchFileLine('Update', join(docs, 'a.js'), join(src, 'moved.js')),
    })),
    /blocked apply_patch.*delegated/i,
  )

  // An existing regular file cannot be an ancestor directory. The host would
  // reject the path; the guard cannot confirm its identity and denies it.
  const notDirectory = join(src, 'file.txt')
  writeFileSync(notDirectory, 'not a directory')
  assert.match(registry.guard(child('write', { file_path: join(notDirectory, 'child.js') })), /ambiguous/i)
  assert.match(registry.guard(parent('write', { file_path: join(notDirectory, 'child.js') })), /ambiguous/i)
  assert.throws(
    () => createTaskRegistry().reserve({
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Unconfirmable scope.',
      scope: [join(notDirectory, 'child.js')],
      cwd: root,
    }),
    /scope path is ambiguous/i,
  )

  // A dangling link cannot be treated as a new child of its lexical parent.
  const missingTarget = join(root, 'missing-target')
  mkdirSync(missingTarget, { recursive: true })
  const dangling = join(src, 'dangling')
  if (linkDirectory(missingTarget, dangling)) {
    rmSync(missingTarget, { recursive: true, force: true })
    assert.match(registry.guard(child('write', { file_path: join(dangling, 'escape.js') })), /ambiguous/i)
  }

  // On Windows a missing drive root has no existing ancestor to confirm.
  if (process.platform === 'win32') {
    let missingDrive
    for (const letter of 'ZYXWVUTSRQPONMLKJIHG') {
      if (!existsSync(`${letter}:\\`)) {
        missingDrive = letter
        break
      }
    }
    if (missingDrive !== undefined) {
      assert.throws(
        () => createTaskRegistry().reserve({
          parentId: 'parent-1',
          role: 'fixer',
          prompt: 'Unconfirmable drive.',
          scope: [`${missingDrive}:/scope`],
          cwd: `${missingDrive}:/work`,
        }),
        /scope path is ambiguous/i,
      )
      assert.match(registry.guard(child('write', { file_path: `${missingDrive}:/escape.js` })), /ambiguous/i)
    }
  }
  assert.equal(handle.finish('completed'), true)
})

test('B02: a continuation keeps the original physical scope after a link is retargeted', (t) => {
  const root = makeWorkspace(t)
  const real = join(root, 'real')
  const realSrc = join(real, 'src')
  const other = join(root, 'other')
  const otherSrc = join(other, 'src')
  mkdirSync(realSrc, { recursive: true })
  mkdirSync(otherSrc, { recursive: true })
  const alias = join(root, 'alias')
  if (!linkDirectory(real, alias)) {
    t.skip('directory links are unavailable')
    return
  }

  const registry = createTaskRegistry()
  const original = registry.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Edit through the original link.',
    scope: [join(alias, 'src')],
    cwd: root,
  })
  registry.claim('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: original.id,
  })
  assert.equal(original.finish('completed'), true)

  unlinkSync(alias)
  if (!linkDirectory(other, alias)) {
    t.skip('directory link could not be recreated')
    return
  }

  // The original authorization is the physical directory, not the mutable link.
  assert.throws(
    () => registry.resume('child-1', {
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Widen through the retargeted link.',
      scope: [join(alias, 'src')],
      selection: SELECTION,
    }),
    error => {
      assert.equal(error.code, 'SCOPE_ESCALATION')
      return true
    },
  )
  assert.equal(registry.guard(execFor('write', { file_path: join(realSrc, 'a.js') }, 'parent-1')), undefined)

  const resumed = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue in the original physical scope.',
    selection: SELECTION,
  })
  const parent = file => execFor('write', { file_path: file }, 'parent-1', root)
  const child = file => execFor('write', { file_path: file }, 'child-1', root, { parentSession: 'parent-1' })
  assert.match(registry.guard(parent(join(realSrc, 'a.js'))), /blocked write.*delegated/i)
  assert.equal(registry.guard(parent(join(otherSrc, 'a.js'))), undefined)
  assert.equal(registry.guard(child(join(realSrc, 'a.js'))), undefined)
  assert.match(registry.guard(child(join(alias, 'src', 'a.js'))), /outside the write scope/i)
  assert.match(registry.guard(child(join(otherSrc, 'a.js'))), /outside the write scope/i)
  assert.equal(resumed.finish('completed'), true)
})

test('B07: shell tools are refused for an active scoped child without command filtering', () => {
  const { registry } = setupGuard()
  const child = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

  for (const [name, args] of [
    ['bash', { command: 'ls /repo/src' }],
    ['bash', { command: 'rm -rf /repo' }],
    ['pwsh', { command: 'Get-ChildItem C:\\repo\\src' }],
    ['pwsh', { command: 'Remove-Item -Recurse C:\\repo' }],
    ['shell', { command: 'pwd' }],
    ['powershell', { command: 'Get-Location' }],
    ['cmd', { command: 'dir' }],
    ['sh', { command: 'ls' }],
    ['terminal_open', { cwd: '/repo' }],
    ['terminal_send', { input: 'ls\n' }],
    ['terminal_exec', { command: 'ls' }],
    ['run_command', { command: 'ls' }],
    ['execute_command', { command: 'ls' }],
  ]) {
    const reason = registry.guard(child(name, args))
    assert.match(reason, /blocked shell tool/i, name)
    assert.match(reason, /scope/i, name)
  }

  // Denial does not depend on the command text: benign and destructive
  // commands get the same answer because commands are never inspected.
  assert.equal(
    registry.guard(child('bash', { command: 'ls /repo/src' })),
    registry.guard(child('bash', { command: 'rm -rf /' })),
  )
  assert.equal(
    registry.guard(child('pwsh', { command: 'Get-ChildItem /repo/src' })),
    registry.guard(child('pwsh', { command: 'Remove-Item -Recurse /' })),
  )

  // Normal read-only tools and in-scope file writes remain available.
  for (const [name, args] of [
    ['read', { file_path: '/repo/src/a.js' }],
    ['glob', { pattern: 'src/**' }],
    ['grep', { pattern: 'needle' }],
    ['read_image', { file_path: '/repo/src/a.png' }],
    ['list_agents', {}],
    ['skill', { name: 'anything' }],
  ]) {
    assert.equal(registry.guard(child(name, args)), undefined, name)
  }
  assert.equal(registry.guard(child('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.match(registry.guard(child('write', { file_path: '/repo/docs/a.js' })), /outside the write scope/i)

  // Unrelated sessions and an unrelated parent are not restricted.
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'unrelated-agent')), undefined)
  assert.equal(registry.guard(execFor('pwsh', { command: 'Get-ChildItem' }, 'parent-2')), undefined)

  // A child without an explicit scope is unaffected by this guard.
  const unscoped = createTaskRegistry()
  const task = unscoped.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Unscoped task.',
    scope: [],
    cwd: '/repo',
  })
  unscoped.claim('free-child', {
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION,
    taskId: task.id,
  })
  assert.equal(unscoped.guard(execFor('bash', { command: 'ls' }, 'free-child')), undefined)
  assert.equal(unscoped.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)
})

test('B02: foreign-style paths keep a deterministic lexical identity without probing the host', () => {
  let probes = 0
  const fail = () => {
    probes += 1
    throw new Error('foreign-style paths must not be probed on this host')
  }
  const resolver = createPathResolver({
    platform: 'linux',
    realpath: fail,
    lstat: fail,
    stat: fail,
  })
  const cwd = makeCwd('F:/work/repo')
  const scope = resolver.resolve('src', cwd)
  const nested = resolver.resolve('f:\\WORK\\repo\\src\\deep\\file.ts', cwd)
  assert.equal(scope.key, 'win32:f:\\work\\repo\\src')
  assert.equal(nested.key, 'win32:f:\\work\\repo\\src\\deep\\file.ts')
  assert.equal(isSameOrDescendant(nested.key, scope.key), true)
  assert.equal(isSameOrDescendant(resolver.resolve('F:/work/repo/src2', cwd).key, scope.key), false)
  assert.equal(probes, 0)
})
