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
