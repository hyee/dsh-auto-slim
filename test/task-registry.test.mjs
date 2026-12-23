// Unit tests for task reservations, ownership lookup, and the ToolGuard.
// No DSH host, Agent, Session, filesystem I/O, or network is involved.
import assert from 'node:assert/strict'
import test from 'node:test'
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

test('guard conservatively blocks shell tools for a parent with scoped delegations only', () => {
  const { registry, handle } = setupGuard()
  assert.match(registry.guard(execFor('bash', { command: 'rm -rf src' }, 'parent-1')), /blocked shell tool/i)
  assert.match(registry.guard(execFor('pwsh', { command: 'Remove-Item src' }, 'parent-1')), /blocked shell tool/i)
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'unrelated-agent')), undefined)

  handle.finish('completed')
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)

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
})

test('guard allows the authorized child in scope, unrelated agents, and read-only tools', () => {
  const { registry } = setupGuard()
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('edit', { file_path: 'src/a.js' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'unrelated-agent')), undefined)
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'child-1')), undefined)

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

  // Shell is restricted by the orchestrator policy; this guard's file-tool scope check stays path-based.
  assert.equal(registry.guard(childExec('bash', { command: 'ls' })), undefined)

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
