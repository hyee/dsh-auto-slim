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
import {
  createPathResolver,
  displayPath,
  isSameOrDescendant,
  makeCwd,
  resolvePhysicalPath,
} from '../lib/path-identity.js'
import {
  createTaskRegistry,
  inspectScopeCalls,
  MAX_CONFLICT_NOTICES,
  MAX_OCCUPANCY_MATCHES_PER_PATH,
  MAX_OCCUPANCY_PATHS,
  MAX_OCCUPANCY_RESERVATIONS,
  MAX_OCCUPANCY_TEXT_LENGTH,
  MAX_RESOLVED_CACHE_ENTRIES,
  OCCUPANCY_VISIBILITY,
} from '../lib/task-registry.js'
import { PATH_WRITE_TOOL_NAMES, SHELL_TOOL_NAMES } from '../lib/tool-names.js'

const SELECTION = { provider: 'mock-provider', model: 'mock-model', reasoningEffort: 'high' }

const ENDED_CHURN = 1024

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

test('reserve dedupes same parent/role/task/scope and rejects overlapping active writers', () => {
  const registry = createTaskRegistry()
  const first = reserveFor(registry)
  assert.equal(typeof first.id, 'string')
  assert.equal(typeof first.finish, 'function')
  const duplicate = reserveFor(registry)
  assert.equal(duplicate.id, first.id)

  assert.throws(
    () => reserveFor(registry, { role: 'designer', prompt: 'Another task', scope: ['/repo/src/nested'] }),
    error => {
      assert.equal(error.code, 'SCOPE_CONFLICT')
      assert.match(error.message, /overlap/i)
      return true
    },
  )
  assert.throws(
    () => registry.reserve({
      parentId: 'parent-2',
      role: 'designer',
      prompt: 'Cross-parent conflict',
      scope: ['/repo/src'],
      cwd: '/repo',
    }),
    error => {
      assert.equal(error.code, 'SCOPE_CONFLICT')
      assert.match(error.message, /overlap/i)
      return true
    },
  )
  const disjoint = reserveFor(registry, { role: 'designer', prompt: 'Docs task', scope: ['/repo/docs'] })
  assert.notEqual(disjoint.id, first.id)

  const fresh = createTaskRegistry()
  const deduped = fresh.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Edit source',
    scope: ['/repo/src', '/repo/src', '/repo/src/deep/file.js', './src'],
    cwd: '/repo',
  })
  assert.deepEqual(deduped.scopeKeys, ['posix:/repo/src'])
  assert.throws(
    () => fresh.reserve({
      parentId: 'parent-1',
      role: 'designer',
      prompt: 'Overlapping after dedupe',
      scope: ['/repo/src/other.js'],
      cwd: '/repo',
    }),
    error => {
      assert.equal(error.code, 'SCOPE_CONFLICT')
      assert.match(error.message, /overlap/i)
      return true
    },
  )
})

test('readers share scopes with readers and writers, retaining scope metadata and continuation limits', () => {
  const registry = createTaskRegistry()
  const review = { parentId: 'parent-1', role: 'explorer', prompt: 'Inspect source' }
  const reader = reserveFor(registry, review)
  claimFor(registry, reader, 'reader', { role: review.role })
  const other = reserveFor(registry, { parentId: 'parent-2', role: 'oracle', scope: ['src/a.js'] })
  const writer = reserveFor(registry)
  claimFor(registry, writer, 'writer')
  assert.deepEqual(registry.inheritedScope('reader', makeCwd('/repo')), ['/repo/src'])
  reader.finish('completed')
  assert.throws(() => registry.resume('reader', { ...review, scope: ['docs'] }), { code: 'SCOPE_ESCALATION' })
  const narrowed = registry.resume('reader', { ...review, scope: ['src/a.js'] })
  assert.deepEqual(narrowed.scopeKeys, other.scopeKeys)
  const { paths } = registry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: '/repo', paths: ['src/a.js', 'src/b.js'] })
  assert.deepEqual(paths[0].matches.map(match => match.role), ['fixer', 'explorer'])
  assert.deepEqual(paths[0].otherRootOverlap, { scope: true, lease: false })
  assert.deepEqual(paths[1].matches.map(match => match.role), ['fixer'])
  narrowed.finish('completed')
  assert.deepEqual(registry.resume('reader', review).scopeKeys, reader.scopeKeys)
  writer.finish('completed')
  const resumed = registry.resume('writer', { parentId: 'parent-1', role: 'fixer', prompt: 'Continue' })
  assert.deepEqual(resumed.scopeKeys, writer.scopeKeys)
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
      role: 'designer',
      prompt: 'Case-folded nested path',
      scope: ['f:\\WORK\\repo\\src\\deep\\file.ts'],
      cwd: 'F:/work/repo',
    }),
    error => {
      assert.equal(error.code, 'SCOPE_CONFLICT')
      assert.match(error.message, /overlap/i)
      return true
    },
  )
  assert.throws(
    () => windows.reserve({
      parentId: 'win-parent',
      role: 'designer',
      prompt: 'Traversal resolves back into scope',
      scope: ['F:/work/repo/src/../src'],
      cwd: 'F:/work/repo',
    }),
    error => {
      assert.equal(error.code, 'SCOPE_CONFLICT')
      assert.match(error.message, /overlap/i)
      return true
    },
  )
  const disjoint = windows.reserve({
    parentId: 'win-parent',
    role: 'designer',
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
      role: 'designer',
      prompt: 'Ancestor overlaps file scope',
      scope: ['/repo/src'],
      cwd: '/repo',
    }),
    error => {
      assert.equal(error.code, 'SCOPE_CONFLICT')
      assert.match(error.message, /overlap/i)
      return true
    },
  )
  const sibling = posix.reserve({
    parentId: 'posix-parent',
    role: 'designer',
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
      role: 'designer',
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
    () => reserveFor(registry, { role: 'designer', prompt: 'Still active', scope: ['/repo/src/x'] }),
    error => {
      assert.equal(error.code, 'SCOPE_CONFLICT')
      assert.match(error.message, /overlap/i)
      return true
    },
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

  assert.throws(
    () => reserveFor(registry, { role: 'designer', prompt: 'Another', scope: ['/repo/src/other.js'] }),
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

test('ended ownership survives churn past 1024 endings while active claims are never evicted', () => {
  const registry = createTaskRegistry()
  const active = reserveFor(registry, { prompt: 'Active task', scope: ['/repo/active'] })
  claimFor(registry, active, 'active-child')

  for (let index = 1; index <= ENDED_CHURN + 1; index += 1) {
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

  const oldest = registry.lookup('ended-1')
  assert.notEqual(oldest, undefined)
  assert.equal(oldest.childId, 'ended-1')
  assert.equal(oldest.parentId, 'parent-1')
  assert.equal(oldest.role, 'oracle')
  assert.notEqual(registry.lookup('active-child'), undefined)
  assert.notEqual(registry.lookup(`ended-${ENDED_CHURN + 1}`), undefined)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/active/file.js' }, 'parent-1')), undefined)
  const direct = registry.guard(execFor('send_message', { agent: 'ended-1', message: 'continue' }, 'parent-1'))
  assert.match(direct, /blocked native send_message/i)
  assert.match(direct, /childId "ended-1"/)
  assert.match(direct, /slim_auto_orchestrator/)
  assert.throws(
    () => registry.resume('active-child', {
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Cannot continue before finish.',
      selection: SELECTION,
    }),
    error => error.code === 'CHILD_TASK_ACTIVE',
  )

  active.finish('completed')
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/active/file.js' }, 'parent-1')), undefined)
  const continued = registry.resume('active-child', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue after finish.',
    selection: SELECTION,
  })
  assert.equal(continued.finish('completed'), true)

  const oldestContinued = registry.resume('ended-1', {
    parentId: 'parent-1',
    role: 'oracle',
    prompt: 'Continue the oldest ended child with its original role and scope.',
  })
  assert.deepEqual(oldestContinued.scopeKeys, ['posix:/repo/ended'])
  assert.equal(registry.lookup('ended-1').role, 'oracle')
  assert.equal(registry.lookup('ended-1').parentId, 'parent-1')
  assert.equal(registry.activeTaskIdOf('ended-1'), oldestContinued.id)
  assert.deepEqual(registry.lookup('ended-1').selection, SELECTION)
  assert.equal(oldestContinued.finish('completed'), true)
  assert.equal(registry.lookup('ended-1').taskId, oldestContinued.id)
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

test('same-root reload refuses managed writes even outside the old scope and observed lease', async (t) => {
  const root = Symbol.for('cordis.root')
  const hostRoot = {}
  const cwd = mkdtempSync(join(tmpdir(), 'slim-detached-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const scopePath = join(cwd, 'declared')
  const lease = join(cwd, 'out-of-scope.js')
  const gap = join(cwd, 'unobserved.js')
  const disjoint = join(cwd, 'unrelated.js')
  const parent = { session: { id: 'parent-1' } }
  const foreign = { session: { id: 'parent-2' } }
  const agents = new Map([[parent.session.id, parent], [foreign.session.id, foreign]])
  const old = createTaskRegistry({ [root]: hostRoot, agents })
  const handle = reserveFor(old, { cwd, scope: [scopePath], logicalTaskId: 'old-logical-task' })
  claimFor(old, handle, 'old-child')
  const attemptWrite = (registry, path) => {
    const denied = registry?.guard(execFor('edit', { file_path: path }, 'old-child', cwd))
    if (denied === undefined) writeFileSync(path, 'fixture write')
    return denied
  }
  assert.equal(attemptWrite(old, lease), undefined)
  assert.ok(existsSync(lease))
  assert.throws(() => reserveFor(old, { cwd, scope: [lease] }), { code: 'SCOPE_CONFLICT' })

  old.freeze()
  old.freeze()
  assert.throws(() => reserveFor(old, { role: 'explorer' }), /frozen/)
  assert.throws(() => claimFor(old, handle, 'late-child'), /frozen/)
  assert.throws(() => old.resume('old-child', {}), /frozen/)
  assert.match(attemptWrite(old, gap), /unconfirmed writes/)
  assert.equal(handle.finish('failed'), true)
  old.dispose()

  // No registry observes this simulated host tool call between unmount and remount.
  assert.equal(attemptWrite(undefined, gap), undefined)
  assert.ok(existsSync(gap))
  const nextModule = await import('../lib/task-registry.js?detached-next')
  const next = nextModule.createTaskRegistry({ [root]: hostRoot, agents })
  const sameError = { code: 'WRITES_UNRECONCILED' }
  for (const scope of [[], [scopePath], [lease], [gap], [disjoint]]) {
    assert.throws(() => reserveFor(next, { role: 'designer', cwd, scope }), error => {
      assert.equal(error.code, sameError.code)
      assert.match(error.message, /unconfirmed writes/)
      assert.doesNotMatch(error.message, /old-child|old-logical-task|parent-1|out-of-scope\.js|unobserved\.js/)
      return true
    })
  }
  assert.throws(() => next.resume('old-child', { parentId: 'parent-1', role: 'fixer' }), sameError)
  assert.match(attemptWrite(next, disjoint), /unconfirmed writes/)
  assert.equal(existsSync(disjoint), false)
  for (const name of ['write', 'edit', 'apply_patch', 'pwsh', 'run_code']) {
    assert.match(next.guard(execFor(name, { file_path: '/unrelated/file.js' }, 'old-child')), /unconfirmed writes/)
  }
  assert.equal(next.guard(execFor('read', { file_path: gap }, 'old-child')), undefined)
  const reader = reserveFor(next, { role: 'explorer', scope: [gap] })
  assert.ok(claimFor(next, reader, 'new-reader', { role: 'explorer' }))
  assert.equal(next.guard(execFor('read', { file_path: gap }, 'new-reader')), undefined)
  const detached = { status: 'unreconciled', lock: 'held', role: 'fixer' }
  assert.deepEqual(next.detachedWriteOf(parent, 'old-child'), detached)
  assert.deepEqual(next.detachedWriteOf(parent, 'old-logical-task'), detached)
  assert.equal(next.detachedWriteOf(foreign, 'old-child'), undefined)
  assert.equal(next.detachedWriteOf({ session: parent.session }, 'old-logical-task'), undefined)
  assert.equal(next.detachedWriteOf(undefined, 'old-child'), undefined)
  assert.equal(next.detachedWriteOf(parent, 'unknown-task'), undefined)
  assert.equal(next.lookup('old-child'), undefined)
  assert.equal(next.identityOf('old-child'), undefined)
  assert.equal(next.activeTaskIdOf('old-child'), undefined)
  assert.equal(next.forget('old-child'), false)
  next.dispose()

  const thirdModule = await import('../lib/task-registry.js?detached-third')
  const third = thirdModule.createTaskRegistry({ [root]: hostRoot, agents })
  assert.throws(() => reserveFor(third), sameError)
  assert.deepEqual(third.detachedWriteOf(parent, 'old-child'), detached)
  assert.equal(third.detachedWriteOf(parent, 'new-reader'), undefined)
  const unrelated = thirdModule.createTaskRegistry({ [root]: {}, agents })
  assert.ok(reserveFor(unrelated, { scope: [lease, gap] }))
  assert.equal(unrelated.detachedWriteOf(parent, 'old-child'), undefined)
  assert.equal(unrelated.guard(execFor('write', { file_path: gap }, 'old-child')), undefined)
})

test('a stop confirmed before freeze releases the writer only after cleanup drains', () => {
  const ctx = { [Symbol.for('cordis.root')]: {} }
  const old = createTaskRegistry(ctx)
  const handle = reserveFor(old)
  claimFor(old, handle, 'writer')
  old.confirmWriterStopped(handle.id, 'writer')
  // The terminal ledger write is still pending when teardown freezes admission.
  assert.equal(old.activeTaskIdOf('writer'), handle.id)
  old.freeze()
  const next = createTaskRegistry(ctx)
  assert.throws(() => reserveFor(next), { code: 'WRITES_UNRECONCILED' })
  assert.equal(handle.finish('completed'), true)
  assert.equal(old.releaseDetachedWriters(), false)
  old.dispose()
  assert.throws(() => reserveFor(next), { code: 'WRITES_UNRECONCILED' })
  old.releaseDetachedWriters()
  assert.ok(reserveFor(next))
})

test('a pre-freeze stop cannot transfer to another lock, child or generation', () => {
  const ctx = { [Symbol.for('cordis.root')]: {} }
  const old = createTaskRegistry(ctx)
  const first = reserveFor(old)
  claimFor(old, first, 'writer')
  old.confirmWriterStopped(first.id, 'writer')
  first.finish('completed')
  const current = old.resume('writer', { parentId: 'parent-1', role: 'fixer', prompt: 'Continue' })
  const next = createTaskRegistry(ctx)
  old.confirmWriterStopped(first.id, 'writer')
  old.confirmWriterStopped(current.id, 'other-child')
  next.confirmWriterStopped(current.id, 'writer')
  old.freeze()
  current.finish('completed')
  old.dispose()
  assert.equal(old.releaseDetachedWriters(), false)
  assert.throws(() => reserveFor(next), { code: 'WRITES_UNRECONCILED' })
  old.confirmWriterStopped(current.id, 'writer')
  assert.ok(reserveFor(next))
})

test('a fully drained generation releases only its own detached writer fence', () => {
  const root = Symbol.for('cordis.root')
  const hostRoot = {}
  const ctx = { [root]: hostRoot }
  const first = createTaskRegistry(ctx)
  const firstHandle = reserveFor(first, { logicalTaskId: 'first-task' })
  claimFor(first, firstHandle, 'first-child')
  const second = createTaskRegistry(ctx)
  const secondHandle = reserveFor(second, { logicalTaskId: 'second-task' })
  claimFor(second, secondHandle, 'second-child')
  first.freeze()
  second.freeze()
  first.dispose()
  second.dispose()

  const next = createTaskRegistry(ctx)
  assert.throws(() => reserveFor(next), { code: 'WRITES_UNRECONCILED' })
  first.confirmWriterStopped(firstHandle.id, 'second-child')
  assert.equal(first.releaseDetachedWriters(), false, 'neither teardown nor a foreign end proves stop')
  first.confirmWriterStopped(firstHandle.id, 'first-child')
  assert.equal(first.releaseDetachedWriters(), false, 'a late proof releases its own closed generation once')
  assert.throws(() => reserveFor(next), { code: 'WRITES_UNRECONCILED' })
  assert.equal(first.releaseDetachedWriters(), false)
  second.confirmWriterStopped(secondHandle.id, 'second-child')
  assert.equal(second.releaseDetachedWriters(), true)
  assert.ok(reserveFor(next, { scope: ['/repo/anywhere'] }))
})

test('detached detail overflow fences the 65th preclaimed writer, not verified unrelated sessions', () => {
  const parent = { session: { id: 'parent-1' } }
  const reader = { session: { id: 'new-reader', header: { parentSession: parent.session.id } } }
  const agents = new Map([parent, reader].map(agent => [agent.session.id, agent]))
  const ctx = { [Symbol.for('cordis.root')]: {}, agents }
  const old = createTaskRegistry(ctx)
  for (let i = 1; i <= 65; i++) {
    const parentId = i === 65 ? parent.session.id : `other-tree-${i}`
    const handle = reserveFor(old, { parentId, scope: [] })
    claimFor(old, handle, `old-writer-${i}`, { parentId })
  }
  old.dispose()

  const last = { session: { id: 'old-writer-65', header: { parentSession: parent.session.id } } }
  agents.set(last.session.id, last)
  const next = createTaskRegistry(ctx)
  const write = agent => next.guard({ name: 'write', arguments: { file_path: '/repo/a.js' }, agent })
  assert.throws(() => reserveFor(next), { code: 'WRITES_UNRECONCILED' })
  assert.equal(next.detachedWriteOf(parent, last.session.id), undefined)
  assert.match(write(last), /unconfirmed writes/)
  assert.match(write(undefined), /unconfirmed writes/)
  assert.match(write({ ...parent }), /unconfirmed writes/)

  claimFor(next, reserveFor(next, { role: 'explorer' }), reader.session.id, { role: 'explorer' })
  assert.equal(write(parent), undefined)
  assert.equal(write(reader), undefined)
})

test('an unclaimed reservation and a scopeless writer without observable targets are held', () => {
  const ctx = { [Symbol.for('cordis.root')]: {} }
  const parent = { session: { id: 'parent-1' } }
  ctx.agents = new Map([[parent.session.id, parent]])
  const old = createTaskRegistry(ctx)
  const shell = reserveFor(old, { scope: [] })
  claimFor(old, shell, 'old-shell-child')
  assert.equal(old.guard(execFor('pwsh', {}, 'old-shell-child')), undefined)
  reserveFor(old, { role: 'designer', logicalTaskId: 'old-reserved-task' })
  old.dispose()
  const next = createTaskRegistry(ctx)
  assert.throws(() => reserveFor(next, { scope: ['/beyond-cwd'] }), { code: 'WRITES_UNRECONCILED' })
  assert.deepEqual(next.detachedWriteOf(parent, 'old-reserved-task'), { status: 'unreconciled', lock: 'held', role: 'designer' })
  assert.deepEqual(next.detachedWriteOf(parent, 'old-shell-child'), { status: 'unreconciled', lock: 'held', role: 'fixer' })
  assert.equal(next.detachedWriteOf(parent, shell.logicalTaskId), undefined)
  assert.match(next.guard(execFor('pwsh', {}, 'old-shell-child')), /unconfirmed writes/)
  assert.equal(next.guard(execFor('glob', {}, 'old-shell-child')), undefined)
})

test('clean tracked reload excludes writers settled before freeze and does not quarantine readers', () => {
  const ctx = { [Symbol.for('cordis.root')]: {} }
  const old = createTaskRegistry(ctx)
  const done = reserveFor(old)
  claimFor(old, done, 'settled-child')
  assert.equal(old.guard(execFor('edit', { file_path: '/repo/elsewhere.js' }, 'settled-child')), undefined)
  assert.equal(done.finish('completed'), true)
  reserveFor(old, { role: 'explorer', scope: [] })
  old.freeze()
  old.dispose()
  const next = createTaskRegistry(ctx)
  assert.ok(reserveFor(next, { scope: ['/repo/src', '/repo/elsewhere.js'] }))
})

test('unknown Host identity is not proof of a safe upgrade; unbounded metadata does not clear the barrier', () => {
  for (const ctx of [undefined, {}, { subagents: { capacityOf: () => ({ active: 0 }) } }]) {
    const next = createTaskRegistry(ctx)
    assert.throws(() => reserveFor(next), { code: 'WRITE_COORDINATION_UNAVAILABLE' })
    assert.ok(reserveFor(next, { role: 'explorer' }))
  }

  const ctx = { [Symbol.for('cordis.root')]: {} }
  const parent = { session: { id: 'parent-1' } }
  ctx.agents = new Map([[parent.session.id, parent]])
  const old = createTaskRegistry(ctx)
  const oldChildId = 'oversized-child-'.repeat(100)
  const handle = reserveFor(old, { logicalTaskId: 'overflow-task' })
  claimFor(old, handle, oldChildId)
  old.dispose()
  const next = createTaskRegistry(ctx)
  assert.throws(() => reserveFor(next), { code: 'WRITES_UNRECONCILED' })
  assert.equal(next.detachedWriteOf(parent, 'overflow-task'), undefined)
  claimFor(next, reserveFor(next, { role: 'explorer' }), oldChildId, { role: 'explorer' })
  const child = { session: { id: oldChildId, header: { parentSession: parent.session.id } } }
  ctx.agents.set(oldChildId, child)
  assert.match(next.guard({ name: 'edit', arguments: { file_path: '/other/file.js' }, agent: child }), /unconfirmed writes/)
  assert.equal(next.guard(execFor('read', {}, oldChildId)), undefined)
})

test('legacy detached overflow without complete identities remains conservative', () => {
  const hostRoot = {}
  const parent = { session: { id: 'parent-1' } }
  const ctx = { [Symbol.for('cordis.root')]: hostRoot, agents: new Map([[parent.session.id, parent]]) }
  globalThis[Symbol.for('dsh-auto-slim.detached-writes')].set(hostRoot, { writers: [], overflow: true })
  createTaskRegistry(ctx).dispose()
  const next = createTaskRegistry(ctx)
  assert.match(next.guard({ name: 'write', arguments: { file_path: '/repo/a.js' }, agent: parent }), /unconfirmed writes/)
})

test('guard permits active parent writes while inspectScopeCalls audits them without blocking', () => {
  const { registry, handle } = setupGuard()
  const parentExec = (name, args, cwd = '/repo') => execFor(name, args, 'parent-1', cwd)
  const inScopeCalls = []

  for (const [name, args] of [
    ['write', { file_path: '/repo/src/a.js', content: 'x' }],
    ['edit', { file_path: '/repo/src/a.js', old_string: 'a', new_string: 'b' }],
    ['write', { file_path: '/repo/src', content: 'x' }],
    ['write', { file_path: '/repo/src/nested/deep.js', content: 'x' }],
    ['write', { path: '/repo/src/alias.js' }],
    ['write', { file_path: 'src/relative.js' }],
    ['write', { file_path: '/repo/src/../src/traversal.js' }],
  ]) {
    assert.equal(registry.guard(parentExec(name, args)), undefined, `${name} ${JSON.stringify(args)}`)
    inScopeCalls.push({ name, arguments: args })
  }
  assert.equal(inspectScopeCalls(handle.scopeKeys, '/repo', inScopeCalls), undefined)

  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src2/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('write', { file_path: '/other/root/a.js' })), undefined)
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [
      { name: 'write', arguments: { file_path: '/repo/docs/a.js' } },
      { name: 'edit', arguments: { file_path: '/repo/src2/a.js' } },
      { name: 'write', arguments: { file_path: '/other/root/a.js' } },
    ]),
    {
      outOfScopePaths: ['/other/root/a.js', '/repo/docs/a.js', '/repo/src2/a.js'],
      ambiguousWriteTools: [],
      shellTools: [],
    },
  )
  assert.equal(registry.guard(parentExec('read', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('glob', { pattern: 'src/**' })), undefined)
  assert.equal(registry.guard(parentExec('skill', { name: 'anything' })), undefined)
  assert.equal(registry.guard(parentExec('list_agents', {})), undefined)
  assert.equal(
    registry.guard({
      name: 'write',
      arguments: { file_path: '/repo/src/session-id.js' },
      agent: { session: { id: 'parent-1', header: { cwd: '/repo' } } },
    }),
    undefined,
  )

  assert.equal(
    registry.guard(execFor('write', { file_path: 'src/a.js' }, 'parent-1', undefined)),
    undefined,
  )
  assert.equal(
    registry.guard(execFor('write', null, 'parent-1')),
    undefined,
  )
  assert.equal(
    registry.guard(execFor('write', { file_path: 'bad\u0000path' }, 'parent-1')),
    undefined,
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [
      { name: 'write', arguments: null },
      { name: 'write', arguments: { file_path: 'bad\u0000path' } },
    ]),
    { outOfScopePaths: [], ambiguousWriteTools: ['write'], shellTools: [] },
  )

  handle.finish('completed')
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), undefined)
})

test('inspectScopeCalls parses apply_patch targets, including moves, deletions, and malformed patches', () => {
  const { registry, handle } = setupGuard()
  const scopeKeys = handle.scopeKeys
  const patch = body => ({ name: 'apply_patch', arguments: { input: body } })

  assert.equal(
    registry.guard(execFor(
      'apply_patch',
      { input: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n*** End Patch' },
      'parent-1',
    )),
    undefined,
  )
  assert.equal(inspectScopeCalls(scopeKeys, '/repo', [
    patch('*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n*** End Patch'),
    patch('*** Begin Patch\n*** Add File: /repo/src/new.js\n+x\n*** End Patch'),
    patch('*** Begin Patch\n*** Delete File: /repo/src/old.js\n*** End Patch'),
    patch('*** Begin Patch\n*** Update File: src/a.js\n*** Move to: /repo/src/deep/moved.js\n*** End Patch'),
  ]), undefined)

  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', [
      patch('*** Begin Patch\n*** Update File: docs/a.md\n@@\n-a\n+b\n*** End Patch'),
    ]),
    { outOfScopePaths: ['/repo/docs/a.md'], ambiguousWriteTools: [], shellTools: [] },
  )
  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', [
      patch('*** Begin Patch\n*** Delete File: /repo/docs/old.md\n*** End Patch'),
    ]),
    { outOfScopePaths: ['/repo/docs/old.md'], ambiguousWriteTools: [], shellTools: [] },
  )

  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', [
      patch('*** Begin Patch\n*** Update File: docs/a.md\n*** Move to: /repo/src/moved.js\n*** End Patch'),
    ]),
    { outOfScopePaths: ['/repo/docs/a.md'], ambiguousWriteTools: [], shellTools: [] },
  )
  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', [
      patch('*** Begin Patch\n*** Update File: src/a.js\n*** Move to: /repo/docs/moved.js\n*** End Patch'),
    ]),
    { outOfScopePaths: ['/repo/docs/moved.js'], ambiguousWriteTools: [], shellTools: [] },
  )
  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', [
      patch('*** Begin Patch\n*** Update File: src/a.js\n*** Update File: docs/b.md\n*** End Patch'),
    ]),
    { outOfScopePaths: ['/repo/docs/b.md'], ambiguousWriteTools: [], shellTools: [] },
  )

  for (const input of [
    '*** Begin Patch\n*** Update File:\n*** End Patch',
    '*** Begin Patch\n*** Move to:\n*** End Patch',
    'not a valid patch',
    '',
    '*** Begin Patch\n*** Update File: bad\u0000path\n*** End Patch',
    '*** Begin Patch\n*** Update File: /repo/docs/a.md\n*** Update File:\n*** End Patch',
  ]) {
    assert.deepEqual(
      inspectScopeCalls(scopeKeys, '/repo', [patch(input)]),
      { outOfScopePaths: [], ambiguousWriteTools: ['apply_patch'], shellTools: [] },
      JSON.stringify(input),
    )
  }
  for (const args of [undefined, null, {}, { input: 42 }, { input: '   ' }]) {
    assert.deepEqual(
      inspectScopeCalls(scopeKeys, '/repo', [{ name: 'apply_patch', arguments: args }]),
      { outOfScopePaths: [], ambiguousWriteTools: ['apply_patch'], shellTools: [] },
      JSON.stringify(args),
    )
  }
})

test('inspectScopeCalls normalizes Windows paths, case, traversal, and root-relative forms', (t) => {
  let scopeKeys
  let cwd
  let inScope
  let outOfScope
  if (process.platform === 'win32') {
    const root = makeWorkspace(t)
    const src = join(root, 'src')
    const docs = join(root, 'docs')
    mkdirSync(src, { recursive: true })
    mkdirSync(docs, { recursive: true })
    cwd = root.replaceAll('\\', '/')
    const resolved = resolvePhysicalPath(src, root)
    assert.notEqual(resolved, undefined)
    scopeKeys = [resolved.key]
    const rootRelative = `/${root.slice(3).replaceAll('\\', '/')}`
    inScope = [
      join(root, 'SRC', 'a.ts'),
      `${cwd}/src/a.ts`,
      'src\\a.ts',
      `${rootRelative}/src/a.ts`,
      `${root}\\src\\..\\src\\traversal.ts`,
    ]
    outOfScope = [
      join(root, 'docs', 'a.ts'),
      join(root, 'src2', 'a.ts'),
      `${root}\\src\\..\\docs\\a.ts`,
      `${rootRelative}/docs/a.ts`,
    ]
    const ownDrive = root.slice(0, 2).toLowerCase()
    const otherDrive = ['C:', 'D:', 'E:', 'F:', 'G:'].find(letter => letter.toLowerCase() !== ownDrive && existsSync(`${letter}\\`))
    if (otherDrive !== undefined) outOfScope.push(`${otherDrive}/work/repo/src/a.ts`)
  } else {
    cwd = 'F:/work/repo'
    const resolved = resolvePhysicalPath('F:/work/repo/src', makeCwd(cwd))
    assert.notEqual(resolved, undefined)
    scopeKeys = [resolved.key]
    inScope = [
      'F:\\WORK\\repo\\src\\a.ts',
      'F:/work/repo/src/a.ts',
      'src\\a.ts',
      '/work/repo/src/a.ts',
      'F:/work/repo/src/../src/traversal.ts',
    ]
    outOfScope = [
      'F:/work/repo/docs/a.ts',
      'F:/work/repo/src2/a.ts',
      'F:/work/repo/src/../docs/a.ts',
      'D:/work/repo/src/a.ts',
    ]
  }
  const writeCall = file => ({ name: 'write', arguments: { file_path: file } })
  const guard = createTaskRegistry().guard
  for (const file of inScope) {
    assert.equal(inspectScopeCalls(scopeKeys, cwd, [writeCall(file)]), undefined, `in-scope: ${file}`)
    assert.equal(guard(execFor('write', { file_path: file }, 'parent-1', cwd)), undefined, `guard: ${file}`)
  }
  for (const file of outOfScope) {
    const audit = inspectScopeCalls(scopeKeys, cwd, [writeCall(file)])
    assert.notEqual(audit, undefined, `out-of-scope: ${file}`)
    assert.deepEqual(audit.ambiguousWriteTools, [], `not ambiguous: ${file}`)
    assert.equal(audit.outOfScopePaths.length, 1, `single out-of-scope path: ${file}`)
    const expected = resolvePhysicalPath(file, makeCwd(cwd))
    assert.notEqual(expected, undefined, `resolvable: ${file}`)
    assert.equal(audit.outOfScopePaths[0], displayPath(expected.key), file)
    assert.equal(guard(execFor('write', { file_path: file }, 'parent-1', cwd)), undefined, `guard: ${file}`)
  }
})

test('guard permits Shell/terminal tools at runtime while inspectScopeCalls reports them as shellTools', () => {
  const { registry, handle } = setupGuard()
  const parent = (name, args) => execFor(name, args, 'parent-1', '/repo')
  const child = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

  for (const [name, args] of [
    ['bash', { command: 'rm -rf src' }],
    ['pwsh', { command: 'Remove-Item src' }],
    ['shell', { command: 'pwd' }],
    ['terminal', { command: 'ls' }],
    ['terminal_open', { cwd: '/repo' }],
    ['terminal_send', { input: 'ls\n' }],
    ['terminal_exec', { command: 'ls' }],
  ]) {
    assert.equal(registry.guard(parent(name, args)), undefined, `parent ${name}`)
    assert.equal(registry.guard(child(name, args)), undefined, `child ${name}`)
  }
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'unrelated-agent')), undefined)

  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [
      { name: 'bash', arguments: { command: 'ls /repo/src' } },
      { name: 'pwsh', arguments: { command: 'Get-ChildItem' } },
      { name: 'shell', arguments: { command: 'pwd' } },
      { name: 'terminal', arguments: { command: 'ls' } },
      { name: 'terminal_open', arguments: { cwd: '/repo' } },
      { name: 'terminal_send', arguments: { input: 'ls\n' } },
      { name: 'terminal_exec', arguments: { command: 'ls' } },
      { name: 'bash', arguments: { command: 'rm -rf /repo' } },
    ]),
    {
      outOfScopePaths: [],
      ambiguousWriteTools: [],
      shellTools: ['bash', 'pwsh', 'shell', 'terminal', 'terminal_exec', 'terminal_open', 'terminal_send'],
    },
  )

  handle.finish('completed')
  assert.equal(registry.guard(parent('bash', { command: 'ls' })), undefined)
  assert.equal(registry.guard(child('bash', { command: 'ls' })), undefined)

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
  assert.equal(
    inspectScopeCalls(handle2.scopeKeys, '/repo', [{ name: 'bash', arguments: { command: 'ls' } }]),
    undefined,
  )
})

test('guard allows the authorized child, unrelated agents, and read-only tools while enforcing parentSession identity', () => {
  const { registry } = setupGuard()
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('edit', { file_path: 'src/a.js' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'unrelated-agent')), undefined)
  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('terminal_exec', { command: 'ls' }, 'child-1')), undefined)
  assert.equal(registry.guard(execFor('read', { file_path: '/repo/src/a.js' }, 'child-1')), undefined)

  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'child-1', '/repo', { parentSession: 'parent-1' })),
    undefined,
  )
  assert.match(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'child-1', '/repo', { parentSession: 'wrong-parent' })),
    /parentSession|identity claim/i,
  )
  assert.match(
    registry.guard(execFor('bash', { command: 'ls' }, 'child-1', '/repo', { parentSession: 'wrong-parent' })),
    /parentSession|identity claim/i,
  )
  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'unrelated-agent', '/repo', { parentSession: 'wrong-parent' })),
    undefined,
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

test('guard blocks native send_message to registered plugin children and redirects to slim_auto_orchestrator', () => {
  const registry = createTaskRegistry()
  const active = reserveFor(registry)
  claimFor(registry, active, 'child-1')

  const direct = registry.guard(execFor('send_message', { agent: 'child-1', message: 'continue' }, 'parent-1'))
  assert.match(direct, /blocked native send_message/i)
  assert.match(direct, /bypass slim_auto_orchestrator/i)
  assert.match(direct, /slim_auto_orchestrator/)
  assert.match(direct, /childId "child-1"/)
  assert.match(direct, /incremental continuation/i)

  for (const sender of ['parent-2', 'child-1', 'unrelated-agent']) {
    const denial = registry.guard(execFor('send_message', { agent: 'child-1', message: 'continue' }, sender))
    assert.match(denial, /verified direct parent|cross-parent|not verified/i)
    assert.match(denial, /childId "child-1"/)
    assert.match(denial, /slim_auto_orchestrator/)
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
    /slim_auto_orchestrator.*childId "child-1"/i,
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

test('D1: reservations dedupe by task, role, and scope from actual arguments only', () => {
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

  const parentExec = file => execFor('write', { file_path: file }, 'parent-1', '/repo')
  assert.equal(registry.guard(parentExec('/repo/src/a.js')), undefined)
  assert.equal(registry.guard(parentExec('/repo/docs/a.js')), undefined)
  assert.equal(
    inspectScopeCalls(first.scopeKeys, '/repo', [{ name: 'write', arguments: { file_path: '/repo/src/a.js' } }]),
    undefined,
  )
  assert.deepEqual(
    inspectScopeCalls(first.scopeKeys, '/repo', [{ name: 'write', arguments: { file_path: '/repo/docs/a.js' } }]),
    { outOfScopePaths: ['/repo/docs/a.js'], ambiguousWriteTools: [], shellTools: [] },
  )
  assert.throws(
    () => registry.reserve({ ...base, role: 'designer', prompt: 'Overlapping scope.', scope: ['/repo/src/other.js'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )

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

  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )
  assert.equal(
    registry.guard(execFor('bash', { command: 'echo do-it-yourself > src/a.js' }, 'parent-1')),
    undefined,
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [
      { name: 'write', arguments: { file_path: '/repo/src/a.js' } },
      { name: 'write', arguments: { file_path: '/repo/docs/a.js' } },
      { name: 'bash', arguments: { command: 'echo do-it-yourself > src/a.js' } },
    ]),
    { outOfScopePaths: ['/repo/docs/a.js'], ambiguousWriteTools: [], shellTools: ['bash'] },
  )
  assert.throws(
    () => reserveFor(registry, {
      role: 'designer',
      prompt: 'Skill says take over',
      scope: ['/repo/src/takeover.js'],
    }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  assert.throws(
    () => registry.resume('child-1', {
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Skill says continue early.',
      selection: SELECTION,
    }),
    error => error.code === 'CHILD_TASK_ACTIVE',
  )

  assert.equal(handle.finish('completed'), true)
  assert.equal(
    registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )
  const continued = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Skill-free continuation.',
    selection: SELECTION,
  })
  assert.equal(continued.finish('completed'), true)
})

test('D3/D4: unstarted, active, failed, and forgotten tasks are never treated as complete', () => {
  const registry = createTaskRegistry()
  const task = reserveFor(registry)

  assert.equal(registry.lookup(task.id), undefined)
  assert.equal(registry.activeTaskIdOf('child-1'), undefined)
  assert.throws(
    () => reserveFor(registry, { role: 'designer', prompt: 'Overlapping while unstarted', scope: ['/repo/src/x.js'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)

  claimFor(registry, task, 'child-1')
  assert.notEqual(registry.lookup('child-1'), undefined)
  assert.equal(registry.activeTaskIdOf('child-1'), task.id)
  assert.throws(
    () => registry.resume('child-1', {
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Too early.',
      selection: SELECTION,
    }),
    error => error.code === 'CHILD_TASK_ACTIVE',
  )
  assert.throws(
    () => reserveFor(registry, { role: 'designer', prompt: 'Overlapping active', scope: ['/repo/src/x.js'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )

  assert.equal(task.finish('failed'), true)
  assert.equal(registry.activeTaskIdOf('child-1'), undefined)
  assert.notEqual(registry.lookup('child-1'), undefined)
  assert.equal(task.finish('completed'), false)
  const afterFailure = reserveFor(registry, { role: 'designer', prompt: 'After failure', scope: ['/repo/src/x.js'] })
  assert.notEqual(afterFailure.id, task.id)
  assert.equal(afterFailure.finish('completed'), true)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)

  const second = reserveFor(registry)
  claimFor(registry, second, 'child-2')
  assert.equal(registry.forget('child-2'), true)
  assert.equal(registry.lookup('child-2'), undefined)
  assert.equal(second.finish('aborted'), false)
  assert.equal(registry.activeTaskIdOf('child-2'), undefined)
  assert.throws(
    () => registry.resume('child-2', {
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Forgotten child cannot continue.',
      selection: SELECTION,
    }),
    error => error.code === 'CHILD_NOT_FOUND',
  )
  const afterForget = reserveFor(registry, { role: 'designer', prompt: 'After forget', scope: ['/repo/src/x.js'] })
  assert.equal(afterForget.finish('completed'), true)

  const third = reserveFor(registry)
  claimFor(registry, third, 'child-3')
  assert.equal(third.finish('aborted'), true)
  assert.equal(registry.activeTaskIdOf('child-3'), undefined)
  assert.notEqual(registry.lookup('child-3'), undefined)
  const afterAbort = reserveFor(registry, { role: 'designer', prompt: 'After abort', scope: ['/repo/src/x.js'] })
  assert.equal(afterAbort.finish('completed'), true)
})

test('D5: no reservation and missing scope never create global conflicts or audit findings', () => {
  const fresh = createTaskRegistry()
  assert.equal(fresh.guard(execFor('write', { file_path: '/any/file.js' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('edit', { file_path: '/any/file.js' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('bash', { command: 'rm -rf /tmp/x' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('skill', { name: 'dsh-super-code' }, 'parent-1')), undefined)

  const emptyScopeTask = reserveFor(fresh, { role: 'explorer', prompt: 'Read and report', scope: [] })
  claimFor(fresh, emptyScopeTask, 'empty-child', { role: 'explorer' })
  assert.deepEqual(emptyScopeTask.scopeKeys, [])
  assert.equal(fresh.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)
  assert.equal(fresh.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)
  assert.equal(
    fresh.guard(execFor('write', { file_path: '/anywhere/out.js' }, 'empty-child')),
    undefined,
  )
  assert.equal(inspectScopeCalls(emptyScopeTask.scopeKeys, '/repo', [
    { name: 'write', arguments: { file_path: '/anywhere/out.js' } },
    { name: 'bash', arguments: { command: 'ls' } },
  ]), undefined)
  const disjointAfterEmpty = fresh.reserve({
    parentId: 'parent-2',
    role: 'fixer',
    prompt: 'Scoped work alongside an empty scope.',
    scope: ['/anywhere/out.js'],
    cwd: '/repo',
  })
  assert.notEqual(disjointAfterEmpty.id, emptyScopeTask.id)
  assert.equal(disjointAfterEmpty.finish('completed'), true)
  assert.equal(emptyScopeTask.finish('completed'), true)

  const missingScopeTask = fresh.reserve({
    parentId: 'parent-1',
    role: 'explorer',
    prompt: 'Read without an explicit scope',
    cwd: '/repo',
  })
  claimFor(fresh, missingScopeTask, 'no-scope-child', { role: 'explorer' })
  assert.deepEqual(missingScopeTask.scopeKeys, [])
  assert.equal(
    fresh.guard(execFor('write', { file_path: '/anywhere/missing-scope.js' }, 'parent-1')),
    undefined,
  )
  assert.equal(fresh.guard(execFor('bash', { command: 'ls' }, 'parent-1')), undefined)
  const scopedAlongside = fresh.reserve({
    parentId: 'parent-2',
    role: 'fixer',
    prompt: 'Scoped work alongside a missing scope.',
    scope: ['/repo/src'],
    cwd: '/repo',
  })
  assert.equal(scopedAlongside.finish('completed'), true)
  assert.equal(missingScopeTask.finish('completed'), true)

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
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [
      { name: 'write', arguments: { file_path: '/other/root/a.js' } },
      { name: 'bash', arguments: { command: 'ls' } },
    ]),
    { outOfScopePaths: ['/other/root/a.js'], ambiguousWriteTools: [], shellTools: ['bash'] },
  )
  const disjoint = scoped.reserve({
    parentId: 'parent-2',
    role: 'designer',
    prompt: 'Disjoint scope alongside.',
    scope: ['/other/root'],
    cwd: '/repo',
  })
  assert.equal(disjoint.finish('completed'), true)
  assert.throws(
    () => scoped.reserve({
      parentId: 'parent-2',
      role: 'designer',
      prompt: 'Overlapping scope.',
      scope: ['/repo/src/a.js'],
      cwd: '/repo',
    }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  assert.equal(handle.finish('completed'), true)
})

test('guard permits a verified child writes and shell while inspectScopeCalls audits out-of-scope targets', () => {
  const { registry, handle } = setupGuard()
  const childExec = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(childExec('edit', { file_path: 'src/a.js' })), undefined)

  assert.equal(registry.guard(childExec('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.equal(registry.guard(childExec('edit', { file_path: '/repo/src2/a.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/../docs/a.js' })), undefined)
  assert.equal(
    registry.guard(childExec('apply_patch', {
      input: '*** Begin Patch\n*** Update File: docs/a.md\n-x\n+y\n*** End Patch',
    })),
    undefined,
  )
  assert.equal(
    registry.guard(childExec('apply_patch', {
      input: '*** Begin Patch\n*** Update File: /repo/src/a.js\n*** Move to: /repo/docs/a.md\n*** End Patch',
    })),
    undefined,
  )
  assert.equal(registry.guard(childExec('write', { file_path: 'bad\u0000path' })), undefined)
  assert.equal(registry.guard(childExec('bash', { command: 'ls' })), undefined)

  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [
      { name: 'write', arguments: { file_path: '/repo/docs/a.js' } },
      { name: 'edit', arguments: { file_path: '/repo/src2/a.js' } },
      { name: 'write', arguments: { file_path: '/repo/src/../docs/a.js' } },
      { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: docs/a.md\n-x\n+y\n*** End Patch' } },
      {
        name: 'apply_patch',
        arguments: { input: '*** Begin Patch\n*** Update File: /repo/src/a.js\n*** Move to: /repo/docs/a.md\n*** End Patch' },
      },
      { name: 'write', arguments: { file_path: 'bad\u0000path' } },
      { name: 'bash', arguments: { command: 'ls' } },
    ]),
    {
      outOfScopePaths: ['/repo/docs/a.js', '/repo/docs/a.md', '/repo/src2/a.js'],
      ambiguousWriteTools: ['write'],
      shellTools: ['bash'],
    },
  )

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

  assert.equal(send('parent-2', 'agent-1'), undefined)
  assert.match(send('parent-2', 'child-1'), /blocked native send_message/i)

  assert.match(
    registry.guard(execFor('session_send_message', { session_id: 'child-1', message: 'hi' }, 'parent-1')),
    /blocked session_send_message.*slim_auto_orchestrator.*childId "child-1"/i,
  )
  assert.equal(
    registry.guard(execFor('session_send_message', { session_id: 'other-session', message: 'hi' }, 'parent-1')),
    undefined,
  )

  assert.match(
    registry.guard(execFor(
      'send_message',
      { agent: 'agent-1', message: 'hi' },
      'child-2',
      '/repo',
      { parentSession: 'wrong-parent' },
    )),
    /parentSession|identity claim/i,
  )
  assert.match(
    registry.guard(execFor(
      'session_send_message',
      { session_id: 'child-1', message: 'hi' },
      'child-2',
      '/repo',
      { parentSession: 'wrong-parent' },
    )),
    /parentSession|identity claim/i,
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

test('recovery watches observe the original scope once, without locking it or counting denied writes', () => {
  const { registry, handle } = setupGuard()
  let conflicts = 0
  const stop = registry.watchRecoveryScope('child-1', () => conflicts++)
  const other = reserveFor(registry, { scope: ['src2'] })
  claimFor(registry, other, 'other')
  assert.throws(() => reserveFor(registry, { scope: ['src/a'] }), { code: 'SCOPE_CONFLICT' })
  assert.match(runtimeWrite(registry, 'other', 'src/a'), /blocked/)
  handle.finish('failed')
  registry.resume('child-1', { parentId: 'parent-1', role: 'fixer', prompt: 'Retry', scope: ['src/a'] }).finish('failed')
  assert.equal(conflicts, 0)
  const takeover = reserveFor(registry, { scope: ['docs/../src/b'] })
  assert.equal(conflicts, 1)
  takeover.finish('completed')
  reserveFor(registry).finish('completed')
  assert.equal(conflicts, 1)
  stop()
})

test('reader reservations and continuations never invalidate a writer recovery watch', () => {
  const registry = createTaskRegistry()
  endedChildForResume(registry)
  let conflicts = 0
  const notify = () => conflicts++
  registry.watchRecoveryScope('child-1', notify)
  const reader = reserveFor(registry, { role: 'oracle' })
  claimFor(registry, reader, 'reader', { role: 'oracle' })
  registry.watchRecoveryScope('child-1', notify)
  reader.finish('completed')
  registry.resume('reader', { parentId: 'parent-1', role: 'oracle', prompt: 'Continue reviewing' })
  assert.equal(conflicts, 0)
  reserveFor(registry, { role: 'designer', scope: ['src/a.js'] })
  assert.equal(conflicts, 2)
})

test('another writer resuming invalidates recovery, including watches registered during occupancy', () => {
  const registry = createTaskRegistry()
  endedChildForResume(registry)
  const prior = reserveFor(registry, { scope: ['/repo'] })
  claimFor(registry, prior, 'other')
  prior.finish('failed')
  let conflicts = 0
  const watch = () => registry.watchRecoveryScope('child-1', () => conflicts++)
  watch()
  assert.equal(conflicts, 0)
  const resumed = registry.resume('other', { parentId: 'parent-1', role: 'fixer', prompt: 'Continue' })
  assert.equal(conflicts, 1)
  watch()
  assert.equal(conflicts, 2)
  resumed.finish('completed')
  const stop = watch()
  stop()
  reserveFor(registry).finish('completed')
  assert.equal(conflicts, 2)
})

test('new and existing write leases invalidate recovery, but empty or unknown scopes do not watch', () => {
  const registry = createTaskRegistry()
  endedChildForResume(registry)
  const writer = reserveFor(registry, { scope: [] })
  claimFor(registry, writer, 'writer')
  let conflicts = 0
  const notify = () => { conflicts++; throw new Error('observer failed') }
  assert.equal(registry.watchRecoveryScope('unknown', notify), undefined)
  registry.watchRecoveryScope('child-1', notify)
  assert.equal(runtimeWrite(registry, 'writer', 'docs/a'), undefined)
  assert.equal(conflicts, 0)
  assert.equal(runtimeWrite(registry, 'writer', 'src/a', { tool: 'edit' }), undefined)
  assert.equal(conflicts, 1)
  registry.watchRecoveryScope('child-1', notify)
  assert.equal(conflicts, 2)
  writer.finish('completed')
  const stop = registry.watchRecoveryScope('writer', notify)
  reserveFor(registry).finish('completed')
  stop()
  assert.equal(conflicts, 2)
  registry.dispose()
  assert.equal(registry.watchRecoveryScope('child-1', notify), undefined)
})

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

test('resume does not read historical tool settings and keeps identity, scope and rollback independent of them', () => {
  const old = { get schemes() { assert.fail('historical permissions are not a continuation prerequisite') } }
  for (const role of ['fixer', 'designer', 'explorer', 'librarian']) {
    const registry = createTaskRegistry()
    const task = reserveFor(registry, { role, stage: 'spawn', logicalTaskId: 'work', scope: ['src'] })
    const claim = claimFor(registry, task, 'child-1', { role, inheritedModel: true, permissionConfig: old })
    assert.equal(claim.permissionConfig, old)
    assert.doesNotMatch(JSON.stringify(claim), /permissionConfig/)
    const identity = registry.identityOf('child-1')
    const input = { parentId: 'parent-1', role, prompt: 'Continue.', scope: ['src/a'] }
    const resume = () => registry.resume('child-1', input)
    assert.throws(resume, { code: 'CHILD_TASK_ACTIVE' })
    assert.equal(registry.activeTaskIdOf('child-1'), task.id)
    task.finish('completed')
    assert.throws(() => registry.resume('child-1', { ...input, scope: ['other'] }), { code: 'SCOPE_ESCALATION' })
    const next = resume()
    const current = registry.lookup('child-1')
    assert.equal(Object.hasOwn(current, 'permissionConfig'), false)
    assert.equal(current.inheritedModel, true)
    assert.equal(Object.isFrozen(current), true)
    assert.equal(registry.identityOf('child-1'), identity)
    assert.equal(next.logicalTaskId, 'work')
    assert.deepEqual(next.scopeKeys, ['posix:/repo/src/a'])
    assert.equal(next.rollback(), true)
    assert.equal(registry.lookup('child-1'), claim)
    assert.equal(registry.activeTaskIdOf('child-1'), undefined)
    assert.equal(resume().finish('completed'), true)
  }
})

test('B01: resume re-registers a continuation with inherited scope and keeps the child identity', () => {
  const registry = createTaskRegistry()
  const { task: original, ownership: originalOwnership } = endedChildForResume(registry)
  const parentExec = (name, args) => execFor(name, args, 'parent-1')
  const childExec = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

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
  assert.deepEqual(resumed.scopeKeys, ['posix:/repo/src'])
  assert.deepEqual(registry.lookup('child-1'), {
    childId: 'child-1',
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION_LOW,
    taskId: resumed.id,
  })

  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.deepEqual(inspectScopeCalls(resumed.scopeKeys, '/repo', [
    { name: 'write', arguments: { file_path: '/repo/src/a.js' } },
    { name: 'write', arguments: { file_path: '/repo/docs/a.js' } },
  ]), { outOfScopePaths: ['/repo/docs/a.js'], ambiguousWriteTools: [], shellTools: [] })
  assert.throws(
    () => reserveFor(registry, { role: 'designer', prompt: 'Overlap continuation.', scope: ['/repo/src/nested'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )

  assert.equal(resumed.finish('completed'), true)
  assert.equal(resumed.finish('failed'), false)
  assert.deepEqual(registry.lookup('child-1'), {
    childId: 'child-1',
    parentId: 'parent-1',
    role: 'fixer',
    selection: SELECTION_LOW,
    taskId: resumed.id,
  })
  assert.equal(registry.activeTaskIdOf('child-1'), undefined)
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('bash', { command: 'ls' })), undefined)

  const again = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Second continuation.',
    selection: SELECTION_LOW,
  })
  assert.notEqual(again.id, resumed.id)
  assert.deepEqual(again.scopeKeys, ['posix:/repo/src'])
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.deepEqual(inspectScopeCalls(again.scopeKeys, '/repo', [
    { name: 'write', arguments: { file_path: '/repo/docs/a.js' } },
  ]), { outOfScopePaths: ['/repo/docs/a.js'], ambiguousWriteTools: [], shellTools: [] })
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
  assert.deepEqual(resumed.scopeKeys, ['posix:/repo/src/deep'])
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/deep/a.js' })), undefined)
  assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/other.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/deep/a.js' })), undefined)
  assert.equal(registry.guard(childExec('write', { file_path: '/repo/src/other.js' })), undefined)
  assert.deepEqual(inspectScopeCalls(resumed.scopeKeys, '/repo', [
    { name: 'write', arguments: { file_path: '/repo/src/deep/a.js' } },
    { name: 'write', arguments: { file_path: '/repo/src/other.js' } },
  ]), { outOfScopePaths: ['/repo/src/other.js'], ambiguousWriteTools: [], shellTools: [] })
  assert.throws(
    () => reserveFor(registry, { role: 'designer', prompt: 'Overlap narrowed scope.', scope: ['/repo/src/deep/new.js'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )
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
    assert.deepEqual(registry.lookup('child-1'), before)
    assert.equal(registry.activeTaskIdOf('child-1'), undefined)
    assert.equal(registry.guard(parentExec('write', { file_path: '/repo/src/deep/a.js' })), undefined)
  }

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
  assert.deepEqual(narrowed.scopeKeys, ['posix:/repo/docs'])
  assert.equal(unscoped.guard(execFor('write', { file_path: '/repo/docs/a.js' }, 'parent-1')), undefined)
  assert.equal(
    unscoped.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')),
    undefined,
  )
  assert.deepEqual(inspectScopeCalls(narrowed.scopeKeys, '/repo', [
    { name: 'write', arguments: { file_path: '/repo/docs/a.js' } },
    { name: 'write', arguments: { file_path: '/repo/src/a.js' } },
  ]), { outOfScopePaths: ['/repo/src/a.js'], ambiguousWriteTools: [], shellTools: [] })
  assert.equal(narrowed.finish('completed'), true)
})

test('B01: identical unscoped continuations lock only their own child', () => {
  const registry = createTaskRegistry()
  for (const childId of ['child-1', 'child-2']) {
    const task = reserveFor(registry, { scope: [] })
    claimFor(registry, task, childId)
    task.finish('completed')
  }
  const input = { parentId: 'parent-1', role: 'fixer', prompt: 'Continue.' }
  const first = registry.resume('child-1', input)
  const second = registry.resume('child-2', input)
  assert.notEqual(first.id, second.id)
  assert.throws(() => registry.resume('child-1', input), { code: 'CHILD_TASK_ACTIVE' })
  assert.equal(registry.activeTaskIdOf('child-2'), second.id)
})

test('B01: a continuation never shares a reservation with an identical fresh dispatch', () => {
  const registry = createTaskRegistry()
  endedChildForResume(registry, { scope: [] })
  const input = { parentId: 'parent-1', role: 'fixer', prompt: 'Continue.', scope: [], cwd: '/repo' }
  const resumed = registry.resume('child-1', input)
  const fresh = registry.reserve(input)
  assert.notEqual(fresh.id, resumed.id)
  resumed.rollback()
  registry.resume('child-1', input)
  assert.equal(registry.reserve(input), fresh)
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
  assert.equal(registry.activeTaskIdOf('child-1'), resumed.id)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)
  expectCode('SCOPE_CONFLICT', () => reserveFor(registry, {
    role: 'designer',
    prompt: 'Overlap continuation.',
    scope: ['/repo/src/other.js'],
  }))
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
  assert.equal(registry.activeTaskIdOf('child-1'), undefined)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/src/a.js' }, 'parent-1')), undefined)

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

  const cancellable = registry.resume('child-1', {
    ...resumeInput,
    prompt: 'Cancel before sending.',
  })
  assert.equal(registry.activeTaskIdOf('child-1'), cancellable.id)
  assert.equal(registry.forget('child-1'), true)
  assert.equal(registry.lookup('child-1'), undefined)
  assert.equal(registry.activeTaskIdOf('child-1'), undefined)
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
  assert.equal(registry.activeTaskIdOf('child-1'), resumed.id)
  assert.equal(registry.guard(parentExec('/repo/src/deep/a.js')), undefined)
  assert.deepEqual(inspectScopeCalls(resumed.scopeKeys, '/repo', [
    { name: 'write', arguments: { file_path: '/repo/src/deep/a.js' } },
    { name: 'write', arguments: { file_path: '/repo/src/a.js' } },
  ]), { outOfScopePaths: ['/repo/src/a.js'], ambiguousWriteTools: [], shellTools: [] })
  assert.throws(
    () => reserveFor(registry, { role: 'designer', prompt: 'Overlap rollback scope.', scope: ['/repo/src/deep/x.js'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )

  assert.equal(resumed.rollback(), true)
  assert.equal(resumed.rollback(), false)
  assert.equal(resumed.finish('completed'), false)
  assert.deepEqual(registry.lookup('child-1'), before)
  assert.equal(registry.activeTaskIdOf('child-1'), undefined)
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
  assert.deepEqual(retry.scopeKeys, ['posix:/repo/src'])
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

  for (let index = 1; index <= ENDED_CHURN + 5; index += 1) {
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
  assert.equal(registry.activeTaskIdOf('resumed-child'), continuing.id)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/resume/a.js' }, 'parent-1')), undefined)
  assert.equal(
    inspectScopeCalls(continuing.scopeKeys, '/repo', [
      { name: 'write', arguments: { file_path: '/repo/resume/a.js' } },
    ]),
    undefined,
  )
  assert.deepEqual(
    inspectScopeCalls(continuing.scopeKeys, '/repo', [
      { name: 'write', arguments: { file_path: '/repo/active/a.js' } },
    ]),
    { outOfScopePaths: ['/repo/active/a.js'], ambiguousWriteTools: [], shellTools: [] },
  )
  for (let index = 1; index <= ENDED_CHURN + 2; index += 1) {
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
  assert.equal(registry.activeTaskIdOf('resumed-child'), continuing.id)
  assert.equal(registry.guard(execFor('write', { file_path: '/repo/resume/a.js' }, 'parent-1')), undefined)
  assert.throws(
    () => registry.resume('resumed-child', {
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Cannot resume while continuing.',
      selection: SELECTION_LOW,
    }),
    error => error.code === 'CHILD_TASK_ACTIVE',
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

test('B02: parallel scope conflicts and scope audits use physical identity across an alias (Junction or symlink)', (t) => {
  const root = makeWorkspace(t)
  const real = join(root, 'real')
  const realSrc = join(real, 'src')
  mkdirSync(realSrc, { recursive: true })
  const alias = join(root, 'alias')
  if (!linkDirectory(real, alias)) {
    t.skip('directory links are unavailable')
    return
  }

  for (const [scopeEntry, otherEntry, label] of [
    [join(alias, 'src'), join(real, 'src'), 'alias scope'],
    [join(real, 'src'), join(alias, 'src'), 'real scope'],
  ]) {
    const registry = createTaskRegistry()
    const handle = registry.reserve({
      parentId: 'parent-1',
      role: 'fixer',
      prompt: `Edit source with ${label}.`,
      scope: [scopeEntry],
      cwd: root,
    })
    const normalized = resolvePhysicalPath(join(real, 'src'), root).key
    assert.deepEqual(handle.scopeKeys, [normalized], label)

    assert.throws(
      () => registry.reserve({
        parentId: 'parent-2',
        role: 'designer',
        prompt: `Conflicting task via ${label}.`,
        scope: [otherEntry],
        cwd: root,
      }),
      error => {
        assert.equal(error.code, 'SCOPE_CONFLICT')
        return true
      },
      label,
    )
    assert.throws(
      () => registry.reserve({
        parentId: 'parent-2',
        role: 'designer',
        prompt: `Conflicting new file via ${label}.`,
        scope: [join(otherEntry, 'newdir', 'new.js')],
        cwd: root,
      }),
      error => error.code === 'SCOPE_CONFLICT',
      label,
    )

    registry.claim('child-1', {
      parentId: 'parent-1',
      role: 'fixer',
      selection: SELECTION,
      taskId: handle.id,
    })
    const parent = (file, cwd = root) => execFor('write', { file_path: file }, 'parent-1', cwd)
    const child = (name, args, cwd = real) => execFor(name, args, 'child-1', cwd, { parentSession: 'parent-1' })

    assert.equal(registry.guard(parent(join(real, 'src', 'a.js'))), undefined, label)
    assert.equal(registry.guard(parent(join(alias, 'src', 'a.js'))), undefined, label)
    assert.equal(registry.guard(child('write', { file_path: join(real, 'src', 'a.js') })), undefined, label)
    assert.equal(registry.guard(child('write', { file_path: join(alias, 'src', 'a.js') })), undefined, label)

    assert.equal(inspectScopeCalls(handle.scopeKeys, root, [
      { name: 'write', arguments: { file_path: join(real, 'src', 'a.js') } },
      { name: 'write', arguments: { file_path: join(alias, 'src', 'a.js') } },
    ]), undefined, label)
    assert.equal(inspectScopeCalls(handle.scopeKeys, real, [
      { name: 'write', arguments: { file_path: join('src', 'relative.js') } },
      { name: 'write', arguments: { file_path: join('src', 'via-alias.js') } },
    ]), undefined, label)
    assert.equal(inspectScopeCalls(handle.scopeKeys, alias, [
      { name: 'write', arguments: { file_path: join('src', 'relative.js') } },
      { name: 'write', arguments: { file_path: join('src', 'via-alias.js') } },
    ]), undefined, label)

    assert.deepEqual(inspectScopeCalls(handle.scopeKeys, root, [
      { name: 'write', arguments: { file_path: join(real, 'src2', 'a.js') } },
      { name: 'write', arguments: { file_path: join(real, 'docs', 'a.js') } },
    ]), {
      outOfScopePaths: [
        displayPath(resolvePhysicalPath(join(real, 'docs', 'a.js'), root).key),
        displayPath(resolvePhysicalPath(join(real, 'src2', 'a.js'), root).key),
      ],
      ambiguousWriteTools: [],
      shellTools: [],
    }, label)
    assert.equal(handle.finish('completed'), true)
  }
})

test('B02: links cannot smuggle a child write outside the scope or bypass conflict checks', (t) => {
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

  assert.equal(registry.guard(child(join(linkOut, 'escape.js'))), undefined)
  assert.equal(registry.guard(parent(join(linkOut, 'escape.js'))), undefined)
  assert.deepEqual(inspectScopeCalls(handle.scopeKeys, root, [
    { name: 'write', arguments: { file_path: join(linkOut, 'escape.js') } },
    { name: 'write', arguments: { file_path: join(outside, 'escape.js') } },
  ]), {
    outOfScopePaths: [displayPath(resolvePhysicalPath(join(outside, 'escape.js'), root).key)],
    ambiguousWriteTools: [],
    shellTools: [],
  })

  assert.equal(registry.guard(child(join(linkIn, 'inside.js'))), undefined)
  assert.equal(registry.guard(parent(join(linkIn, 'inside.js'))), undefined)
  assert.equal(
    inspectScopeCalls(handle.scopeKeys, root, [{ name: 'write', arguments: { file_path: join(linkIn, 'inside.js') } }]),
    undefined,
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, root, [{ name: 'write', arguments: { file_path: join(docs, 'inside.js') } }]),
    {
      outOfScopePaths: [displayPath(resolvePhysicalPath(join(docs, 'inside.js'), root).key)],
      ambiguousWriteTools: [],
      shellTools: [],
    },
  )

  assert.throws(
    () => registry.reserve({
      parentId: 'parent-2',
      role: 'designer',
      prompt: 'Overlap through an inside link.',
      scope: [linkIn],
      cwd: root,
    }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  const disjoint = registry.reserve({
    parentId: 'parent-2',
    role: 'oracle',
    prompt: 'Disjoint scope through an escaping link.',
    scope: [linkOut],
    cwd: root,
  })
  assert.notEqual(disjoint.id, handle.id)
  assert.equal(disjoint.finish('completed'), true)
  assert.equal(handle.finish('completed'), true)
})

test('B02: new files resolve through the nearest existing parent while unconfirmable paths are ambiguous', (t) => {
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

  const newFile = join(src, 'newdir', 'deep', 'new.js')
  assert.equal(registry.guard(child('write', { file_path: newFile })), undefined)
  assert.equal(registry.guard(parent('write', { file_path: newFile })), undefined)
  assert.equal(
    inspectScopeCalls(handle.scopeKeys, root, [{ name: 'write', arguments: { file_path: newFile } }]),
    undefined,
  )
  assert.throws(
    () => registry.reserve({
      parentId: 'parent-2',
      role: 'designer',
      prompt: 'Overlap through a new nested file.',
      scope: [newFile],
      cwd: root,
    }),
    error => error.code === 'SCOPE_CONFLICT',
  )

  const sibling = join(root, 'src2', 'a.js')
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, root, [{ name: 'write', arguments: { file_path: sibling } }]),
    {
      outOfScopePaths: [displayPath(resolvePhysicalPath(sibling, root).key)],
      ambiguousWriteTools: [],
      shellTools: [],
    },
  )
  assert.equal(registry.guard(parent('write', { file_path: join(root, 'src2', 'a.js') })), undefined)
  const disjoint = registry.reserve({
    parentId: 'parent-2',
    role: 'designer',
    prompt: 'Adjacent prefix scope.',
    scope: [join(root, 'src2')],
    cwd: root,
  })
  assert.equal(disjoint.finish('completed'), true)

  assert.equal(
    registry.guard(child('apply_patch', {
      input: patchFileLine('Update', join(src, 'a.js'), join(src, 'newdir', 'moved.js')),
    })),
    undefined,
  )
  assert.equal(
    inspectScopeCalls(handle.scopeKeys, root, [{
      name: 'apply_patch',
      arguments: { input: patchFileLine('Update', join(src, 'a.js'), join(src, 'newdir', 'moved.js')) },
    }]),
    undefined,
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, root, [{
      name: 'apply_patch',
      arguments: { input: patchFileLine('Update', join(src, 'a.js'), join(docs, 'moved.js')) },
    }]),
    {
      outOfScopePaths: [displayPath(resolvePhysicalPath(join(docs, 'moved.js'), root).key)],
      ambiguousWriteTools: [],
      shellTools: [],
    },
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, root, [{
      name: 'apply_patch',
      arguments: { input: patchFileLine('Update', join(docs, 'a.js'), join(src, 'moved.js')) },
    }]),
    {
      outOfScopePaths: [displayPath(resolvePhysicalPath(join(docs, 'a.js'), root).key)],
      ambiguousWriteTools: [],
      shellTools: [],
    },
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, root, [{
      name: 'apply_patch',
      arguments: { input: patchFileLine('Delete', join(docs, 'deleted.md')) },
    }]),
    {
      outOfScopePaths: [displayPath(resolvePhysicalPath(join(docs, 'deleted.md'), root).key)],
      ambiguousWriteTools: [],
      shellTools: [],
    },
  )
  assert.equal(
    registry.guard(parent('apply_patch', {
      input: patchFileLine('Update', join(docs, 'a.js'), join(src, 'moved.js')),
    })),
    undefined,
  )

  const notDirectory = join(src, 'file.txt')
  writeFileSync(notDirectory, 'not a directory')
  const throughFile = join(notDirectory, 'child.js')
  assert.equal(registry.guard(child('write', { file_path: throughFile })), undefined)
  assert.equal(registry.guard(parent('write', { file_path: throughFile })), undefined)
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, root, [{ name: 'write', arguments: { file_path: throughFile } }]),
    { outOfScopePaths: [], ambiguousWriteTools: ['write'], shellTools: [] },
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, root, [{
      name: 'apply_patch',
      arguments: { input: patchFileLine('Update', throughFile) },
    }]),
    { outOfScopePaths: [], ambiguousWriteTools: ['apply_patch'], shellTools: [] },
  )
  assert.throws(
    () => createTaskRegistry().reserve({
      parentId: 'parent-1',
      role: 'fixer',
      prompt: 'Unconfirmable scope.',
      scope: [throughFile],
      cwd: root,
    }),
    /scope path is ambiguous/i,
  )

  const missingTarget = join(root, 'missing-target')
  mkdirSync(missingTarget, { recursive: true })
  const dangling = join(src, 'dangling')
  if (linkDirectory(missingTarget, dangling)) {
    rmSync(missingTarget, { recursive: true, force: true })
    const throughDangling = join(dangling, 'escape.js')
    assert.equal(registry.guard(child('write', { file_path: throughDangling })), undefined)
    assert.deepEqual(
      inspectScopeCalls(handle.scopeKeys, root, [{ name: 'write', arguments: { file_path: throughDangling } }]),
      { outOfScopePaths: [], ambiguousWriteTools: ['write'], shellTools: [] },
    )
    assert.deepEqual(
      inspectScopeCalls(handle.scopeKeys, root, [{
        name: 'apply_patch',
        arguments: { input: patchFileLine('Update', throughDangling) },
      }]),
      { outOfScopePaths: [], ambiguousWriteTools: ['apply_patch'], shellTools: [] },
    )
  }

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
      const throughMissingDrive = `${missingDrive}:/escape.js`
      assert.equal(registry.guard(child('write', { file_path: throughMissingDrive })), undefined)
      assert.deepEqual(
        inspectScopeCalls(handle.scopeKeys, root, [
          { name: 'write', arguments: { file_path: throughMissingDrive } },
          { name: 'apply_patch', arguments: { input: patchFileLine('Update', throughMissingDrive) } },
        ]),
        { outOfScopePaths: [], ambiguousWriteTools: ['apply_patch', 'write'], shellTools: [] },
      )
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
  const originalScopeKeys = [...original.scopeKeys]
  assert.equal(original.finish('completed'), true)

  assert.deepEqual(registry.inheritedScope('child-1', makeCwd(root)), [join(alias, 'src')])
  unlinkSync(alias)
  if (!linkDirectory(other, alias)) {
    t.skip('directory link could not be recreated')
    return
  }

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
  assert.equal(registry.activeTaskIdOf('child-1'), undefined)
  assert.equal(registry.guard(execFor('write', { file_path: join(realSrc, 'a.js') }, 'parent-1')), undefined)

  const resumed = registry.resume('child-1', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Continue in the original physical scope.',
    selection: SELECTION,
  })
  assert.deepEqual(resumed.scopeKeys, originalScopeKeys)
  assert.deepEqual(registry.inheritedScope('child-1', makeCwd(root)), [])
  const parent = file => execFor('write', { file_path: file }, 'parent-1', root)
  const child = file => execFor('write', { file_path: file }, 'child-1', root, { parentSession: 'parent-1' })
  assert.equal(registry.guard(parent(join(realSrc, 'a.js'))), undefined)
  assert.equal(registry.guard(parent(join(otherSrc, 'a.js'))), undefined)
  assert.equal(registry.guard(child(join(realSrc, 'a.js'))), undefined)
  assert.equal(registry.guard(child(join(alias, 'src', 'a.js'))), undefined)
  assert.equal(registry.guard(child(join(otherSrc, 'a.js'))), undefined)
  const otherPath = displayPath(resolvePhysicalPath(join(otherSrc, 'a.js'), root).key)
  assert.deepEqual(
    inspectScopeCalls(resumed.scopeKeys, root, [
      { name: 'write', arguments: { file_path: join(realSrc, 'a.js') } },
      { name: 'write', arguments: { file_path: join(alias, 'src', 'a.js') } },
      { name: 'write', arguments: { file_path: join(otherSrc, 'a.js') } },
    ]),
    { outOfScopePaths: [otherPath], ambiguousWriteTools: [], shellTools: [] },
  )
  assert.throws(
    () => registry.reserve({
      parentId: 'parent-2',
      role: 'designer',
      prompt: 'Overlap original physical scope.',
      scope: [realSrc],
      cwd: root,
    }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  const otherTask = registry.reserve({
    parentId: 'parent-2',
    role: 'oracle',
    prompt: 'Disjoint retargeted scope.',
    scope: [otherSrc],
    cwd: root,
  })
  assert.equal(otherTask.finish('completed'), true)
  assert.equal(resumed.finish('completed'), true)
})

test('B07: shell/terminal tools are permitted at runtime and reported as advisory shellTools without filtering', () => {
  const { registry, handle } = setupGuard()
  const child = (name, args) => execFor(name, args, 'child-1', '/repo', { parentSession: 'parent-1' })

  const shellCalls = [
    ['bash', { command: 'ls /repo/src' }],
    ['bash', { command: 'rm -rf /repo' }],
    ['pwsh', { command: 'Get-ChildItem C:\\repo\\src' }],
    ['pwsh', { command: 'Remove-Item -Recurse C:\\repo' }],
    ['shell', { command: 'pwd' }],
    ['powershell', { command: 'Get-Location' }],
    ['cmd', { command: 'dir' }],
    ['sh', { command: 'ls' }],
    ['terminal', { command: 'ls' }],
    ['terminal_open', { cwd: '/repo' }],
    ['terminal_send', { input: 'ls\n' }],
    ['terminal_exec', { command: 'ls' }],
    ['run_command', { command: 'ls' }],
    ['execute_command', { command: 'ls' }],
  ]
  for (const [name, args] of shellCalls) {
    assert.equal(registry.guard(child(name, args)), undefined, name)
  }

  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [
      { name: 'bash', arguments: { command: 'ls /repo/src' } },
      { name: 'bash', arguments: { command: 'rm -rf /' } },
      { name: 'pwsh', arguments: { command: 'Get-ChildItem /repo/src' } },
      { name: 'pwsh', arguments: { command: 'Remove-Item -Recurse /' } },
    ]),
    { outOfScopePaths: [], ambiguousWriteTools: [], shellTools: ['bash', 'pwsh'] },
  )
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', shellCalls.map(([name, args]) => ({ name, arguments: args }))),
    {
      outOfScopePaths: [],
      ambiguousWriteTools: [],
      shellTools: [
        'bash',
        'cmd',
        'execute_command',
        'powershell',
        'pwsh',
        'run_command',
        'sh',
        'shell',
        'terminal',
        'terminal_exec',
        'terminal_open',
        'terminal_send',
      ],
    },
  )

  for (const [name, args] of [
    ['read', { file_path: '/repo/src/a.js' }],
    ['glob', { pattern: 'src/**' }],
    ['grep', { pattern: 'needle' }],
    ['read_image', { file_path: '/repo/src/a.png' }],
    ['list_agents', {}],
    ['skill', { name: 'anything' }],
  ]) {
    assert.equal(registry.guard(child(name, args)), undefined, name)
    assert.equal(inspectScopeCalls(handle.scopeKeys, '/repo', [{ name, arguments: args }]), undefined, name)
  }
  assert.equal(registry.guard(child('write', { file_path: '/repo/src/a.js' })), undefined)
  assert.equal(
    inspectScopeCalls(handle.scopeKeys, '/repo', [{ name: 'write', arguments: { file_path: '/repo/src/a.js' } }]),
    undefined,
  )
  assert.equal(registry.guard(child('write', { file_path: '/repo/docs/a.js' })), undefined)
  assert.deepEqual(
    inspectScopeCalls(handle.scopeKeys, '/repo', [{ name: 'write', arguments: { file_path: '/repo/docs/a.js' } }]),
    { outOfScopePaths: ['/repo/docs/a.js'], ambiguousWriteTools: [], shellTools: [] },
  )

  assert.equal(registry.guard(execFor('bash', { command: 'ls' }, 'unrelated-agent')), undefined)
  assert.equal(registry.guard(execFor('pwsh', { command: 'Get-ChildItem' }, 'parent-2')), undefined)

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
  assert.equal(inspectScopeCalls(task.scopeKeys, '/repo', [{ name: 'bash', arguments: { command: 'ls' } }]), undefined)
})

test('inspectScopeCalls covers write aliases, ignored tools, and empty scopes without blocking', () => {
  const scopeKeys = ['posix:/repo/src']
  const write = (file, name = 'write') => ({ name, arguments: { file_path: file } })
  const patch = body => ({ name: 'apply_patch', arguments: { input: body } })

  assert.equal(inspectScopeCalls(scopeKeys, '/repo', [
    write('/repo/src/a.js', 'write'),
    write('src/b.js', 'edit'),
    write('/repo/src/c.js', 'write_file'),
    write('/repo/src/d.js', 'edit_file'),
    write('/repo/src/e.js', 'create_file'),
    write('/repo/src/f.js', 'replace_in_file'),
    write('/repo/src/g.js', 'multi_edit'),
    write('/repo/src/h.js', 'notebook_edit'),
    patch('*** Begin Patch\n*** Add File: /repo/src/new.js\n+x\n*** End Patch'),
  ]), undefined)

  assert.equal(inspectScopeCalls(scopeKeys, '/repo', [
    { name: 'read', arguments: { file_path: '/repo/docs/a.md' } },
    { name: 'glob', arguments: { pattern: '**/*' } },
    { name: 'grep', arguments: { pattern: 'docs' } },
    { name: 'skill', arguments: { name: 'anything' } },
    null,
    {},
    { name: '' },
  ]), undefined)

  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [
    write('/repo/docs/a.md'),
    write('docs/b.md', 'edit'),
    write('/repo/src/../docs/c.md'),
    write('/repo/src/../../outside.md'),
    patch('*** Begin Patch\n*** Update File: /repo/docs/d.md\n*** End Patch'),
    write('/repo/src/a.js'),
    write('/repo/docs/a.md'),
  ]), {
    outOfScopePaths: ['/outside.md', '/repo/docs/a.md', '/repo/docs/b.md', '/repo/docs/c.md', '/repo/docs/d.md'],
    ambiguousWriteTools: [],
    shellTools: [],
  })

  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [
    { name: 'write', arguments: null },
    { name: 'edit', arguments: {} },
    { name: 'write_file', arguments: { file_path: 42 } },
    { name: 'edit_file', arguments: { file_path: 'bad\u0000path' } },
    patch('not a valid patch'),
  ]), {
    outOfScopePaths: [],
    ambiguousWriteTools: ['apply_patch', 'edit', 'edit_file', 'write', 'write_file'],
    shellTools: [],
  })

  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [
    { name: 'bash', arguments: { command: 'ls' } },
    { name: 'pwsh', arguments: { command: 'Get-ChildItem' } },
    { name: 'shell', arguments: { command: 'pwd' } },
    { name: 'terminal_exec', arguments: { command: 'ls' } },
    { name: 'terminal', arguments: { command: 'ls' } },
    { name: 'bash', arguments: { command: 'rm -rf /' } },
    write('/repo/docs/a.md'),
  ]), {
    outOfScopePaths: ['/repo/docs/a.md'],
    ambiguousWriteTools: [],
    shellTools: ['bash', 'pwsh', 'shell', 'terminal', 'terminal_exec'],
  })

  assert.equal(inspectScopeCalls([], '/repo', [write('/repo/docs/a.md'), { name: 'bash' }]), undefined)
  assert.equal(inspectScopeCalls(undefined, '/repo', [write('/repo/docs/a.md')]), undefined)
  assert.equal(inspectScopeCalls(scopeKeys, '/repo', []), undefined)
  assert.equal(inspectScopeCalls(scopeKeys, '/repo', null), undefined)
  assert.deepEqual(inspectScopeCalls(scopeKeys, undefined, [write('src/a.js')]), {
    outOfScopePaths: [],
    ambiguousWriteTools: ['write'],
    shellTools: [],
  })
})

test('inspectScopeCalls parses JSON string arguments and reports malformed JSON as ambiguous', () => {
  const { handle } = setupGuard()
  const scopeKeys = handle.scopeKeys

  assert.equal(inspectScopeCalls(scopeKeys, '/repo', [
    { name: 'write', arguments: JSON.stringify({ file_path: '/repo/src/a.js' }) },
  ]), undefined)
  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [
    { name: 'write', arguments: JSON.stringify({ file_path: '/repo/docs/a.js' }) },
    { name: 'edit', arguments: JSON.stringify({ file_path: 'src/../docs/b.js' }) },
    {
      name: 'apply_patch',
      arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: /repo/docs/c.md\n*** End Patch' }),
    },
  ]), {
    outOfScopePaths: ['/repo/docs/a.js', '/repo/docs/b.js', '/repo/docs/c.md'],
    ambiguousWriteTools: [],
    shellTools: [],
  })
  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', [{ name: 'bash', arguments: JSON.stringify({ command: 'ls' }) }]),
    { outOfScopePaths: [], ambiguousWriteTools: [], shellTools: ['bash'] },
  )
  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', [{ name: 'bash', arguments: '{bad json' }]),
    { outOfScopePaths: [], ambiguousWriteTools: [], shellTools: ['bash'] },
  )

  for (const args of ['{bad json', 'null', '[]', '42', '"text"', '', '   ']) {
    assert.deepEqual(
      inspectScopeCalls(scopeKeys, '/repo', [{ name: 'write', arguments: args }]),
      { outOfScopePaths: [], ambiguousWriteTools: ['write'], shellTools: [] },
      JSON.stringify(args),
    )
    assert.deepEqual(
      inspectScopeCalls(scopeKeys, '/repo', [{ name: 'apply_patch', arguments: args }]),
      { outOfScopePaths: [], ambiguousWriteTools: ['apply_patch'], shellTools: [] },
      JSON.stringify(args),
    )
  }
})

test('inspectScopeCalls reuses a caller-supplied resolution cache across calls and isolates cwds', () => {
  const scopeKeys = ['posix:/repo/src']
  const write = file => ({ name: 'write', arguments: { file_path: file } })
  const cache = new Map()

  assert.equal(inspectScopeCalls(scopeKeys, '/repo', [write('src/live.js')], cache), undefined)
  assert.equal(cache.size, 1)
  const [[cacheKey, resolved]] = cache
  assert.equal(resolved.key, 'posix:/repo/src/live.js')

  cache.set(cacheKey, { style: 'posix', path: '/cached/sentinel.js', key: 'posix:/cached/sentinel.js' })
  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [write('src/live.js')], cache), {
    outOfScopePaths: ['/cached/sentinel.js'],
    ambiguousWriteTools: [],
    shellTools: [],
  })
  assert.equal(cache.size, 1)

  assert.deepEqual(inspectScopeCalls(scopeKeys, '/other', [write('src/live.js')], cache), {
    outOfScopePaths: ['/other/src/live.js'],
    ambiguousWriteTools: [],
    shellTools: [],
  })
  assert.equal(cache.size, 2)
  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [write('src/live.js')], cache), {
    outOfScopePaths: ['/cached/sentinel.js'],
    ambiguousWriteTools: [],
    shellTools: [],
  })
})

test('inspectScopeCalls bounds a caller-supplied cache and still resolves targets when full', () => {
  const scopeKeys = ['posix:/repo/src']
  const write = file => ({ name: 'write', arguments: { file_path: file } })
  const cache = new Map()
  for (let index = 0; index < MAX_RESOLVED_CACHE_ENTRIES - 1; index += 1) {
    cache.set(`prefilled:${index}`, undefined)
  }

  assert.equal(inspectScopeCalls(scopeKeys, '/repo', [write('src/fits.js')], cache), undefined)
  assert.equal(cache.size, MAX_RESOLVED_CACHE_ENTRIES)
  const filledKey = [...cache.keys()][cache.size - 1]
  assert.equal(cache.get(filledKey).key, 'posix:/repo/src/fits.js')

  cache.set(filledKey, { style: 'posix', path: '/cached/full-hit.js', key: 'posix:/cached/full-hit.js' })
  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [write('src/fits.js')], cache), {
    outOfScopePaths: ['/cached/full-hit.js'],
    ambiguousWriteTools: [],
    shellTools: [],
  })

  assert.deepEqual(inspectScopeCalls(scopeKeys, '/repo', [
    write('docs/overflow.js'),
    write('docs/overflow.js'),
  ], cache), {
    outOfScopePaths: ['/repo/docs/overflow.js'],
    ambiguousWriteTools: [],
    shellTools: [],
  })
  assert.equal(cache.size, MAX_RESOLVED_CACHE_ENTRIES)
  assert.equal(cache.get(filledKey).key, 'posix:/cached/full-hit.js')

  const unresolved = new Map()
  assert.deepEqual(inspectScopeCalls(scopeKeys, undefined, [write('src/no-cwd.js')], unresolved), {
    outOfScopePaths: [],
    ambiguousWriteTools: ['write'],
    shellTools: [],
  })
  assert.equal(unresolved.size, 1)
  assert.equal([...unresolved.values()][0], undefined)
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

test('scope audit classifies every shared write and shell tool name', () => {
  const scopeKeys = ['posix:/repo/src']
  for (const name of PATH_WRITE_TOOL_NAMES) {
    const args = name === 'apply_patch'
      ? { input: '*** Begin Patch\n*** Update File: /repo/docs/a.js\n*** End Patch' }
      : { file_path: '/repo/docs/a.js' }
    assert.deepEqual(
      inspectScopeCalls(scopeKeys, '/repo', [{ name, arguments: args }]),
      { outOfScopePaths: ['/repo/docs/a.js'], ambiguousWriteTools: [], shellTools: [] },
      name,
    )
  }
  const shellNames = [...SHELL_TOOL_NAMES, 'terminal_open', 'terminal_send']
  assert.deepEqual(
    inspectScopeCalls(scopeKeys, '/repo', shellNames.map(name => ({ name, arguments: { command: 'ls' } }))),
    { outOfScopePaths: [], ambiguousWriteTools: [], shellTools: [...shellNames].sort() },
  )
  for (const name of ['read', 'glob', 'grep', 'read_image']) {
    assert.equal(
      inspectScopeCalls(scopeKeys, '/repo', [{ name, arguments: { file_path: '/repo/docs/a.js' } }]),
      undefined,
      name,
    )
  }
})

function runtimeWrite(registry, childId, file, { tool = 'write', cwd = '/repo', parentSession = 'parent-1', header = {}, onConflict } = {}) {
  const args = tool === 'edit'
    ? { file_path: file, old_string: 'old', new_string: 'new' }
    : { file_path: file }
  return registry.guard(execFor(tool, args, childId, cwd, { parentSession, ...header }), onConflict)
}

function captureConflictNotices() {
  const notices = []
  const notify = (notice, reserve) => {
    if (reserve()) notices.push(notice)
  }
  return { notices, notify }
}

test('scoped readers do not block running edit/write calls or mask the actual writer lease', () => {
  const { registry } = setupGuard()
  const reader = reserveFor(registry, { role: 'oracle', scope: ['shared'] })
  claimFor(registry, reader, 'reader', { role: 'oracle' })
  const { notices, notify } = captureConflictNotices()
  for (const tool of ['edit', 'write']) {
    assert.equal(runtimeWrite(registry, 'child-1', 'shared/a.js', { tool, onConflict: notify }), undefined)
  }
  assert.deepEqual(notices, [])
  assert.throws(() => reserveFor(registry, { role: 'designer', scope: ['shared'] }), { code: 'SCOPE_CONFLICT', message: /lease/ })
  const other = reserveFor(registry, { role: 'designer', scope: ['docs'] })
  claimFor(registry, other, 'other', { role: 'designer' })
  assert.match(runtimeWrite(registry, 'other', 'shared/a.js', { onConflict: notify }), /blocked/)
  assert.deepEqual(notices.map(notice => notice.ownerChildId), ['child-1'])
})

test('runtime write coordination denies declared conflicts while preserving same-owner and unrelated writes', () => {
  const registry = createTaskRegistry()
  const owner = reserveFor(registry, { prompt: 'Owner source edits.', scope: ['/repo/src'] })
  claimFor(registry, owner, 'owner-child')
  const other = reserveFor(registry, { prompt: 'Other docs edits.', scope: ['/repo/docs'] })
  claimFor(registry, other, 'other-child')
  const { notices, notify } = captureConflictNotices()
  const write = (childId, file, tool = 'write', onConflict = notify) => runtimeWrite(registry, childId, file, { tool, onConflict })

  assert.equal(write('owner-child', '/repo/src/a.js'), undefined)
  assert.equal(write('owner-child', '/repo/src/a.js'), undefined)
  assert.equal(write('owner-child', '/repo/src/sub/b.js'), undefined)
  assert.equal(notices.length, 0)

  assert.equal(write('other-child', '/repo/docs/a.js'), undefined)
  assert.equal(write('other-child', '/repo/elsewhere/discovered.js'), undefined)
  assert.equal(notices.length, 0)

  const denyWrite = write('other-child', '/repo/src/a.js')
  assert.equal(typeof denyWrite, 'string')
  assert.match(denyWrite, /do not retry/i)
  assert.match(denyWrite, /main orchestrator coordinates/i)
  assert.match(denyWrite, /re-read the latest/i)
  assert.match(denyWrite, /manual write/i)
  assert.match(denyWrite, /no replay or owner transfer/i)
  assert.equal(denyWrite.includes('owner-child'), true)
  assert.equal(denyWrite.includes(owner.id), true)
  assert.deepEqual(notices, [{
    parentId: 'parent-1',
    childId: 'other-child',
    role: 'fixer',
    taskId: other.id,
    ownerTaskId: owner.id,
    ownerChildId: 'owner-child',
    path: '/repo/src/a.js',
    tool: 'write',
  }])

  const denyEdit = write('other-child', '/repo/src/b.js', 'edit')
  assert.match(denyEdit, /blocked edit write to \/repo\/src\/b\.js/)
  assert.equal(notices.length, 2)
  assert.deepEqual(notices[1], {
    parentId: 'parent-1',
    childId: 'other-child',
    role: 'fixer',
    taskId: other.id,
    ownerTaskId: owner.id,
    ownerChildId: 'owner-child',
    path: '/repo/src/b.js',
    tool: 'edit',
  })

  assert.equal(write('parent-1', '/repo/src/a.js'), undefined)
  assert.equal(write('stranger', '/repo/src/a.js'), undefined)
  assert.equal(notices.length, 2)

  assert.equal(owner.finish('completed'), true)
  assert.equal(write('other-child', '/repo/src/a.js'), undefined)
  assert.equal(notices.length, 2)
  assert.equal(other.finish('completed'), true)
})

test('unscoped runtime leases block reserve/resume and release on finish and rollback', () => {
  const registry = createTaskRegistry()
  const a = reserveFor(registry, { prompt: 'Unscoped writer A.', scope: [] })
  claimFor(registry, a, 'child-a')
  const b = reserveFor(registry, { prompt: 'Unscoped writer B.', scope: [] })
  claimFor(registry, b, 'child-b')
  const { notices, notify } = captureConflictNotices()
  const write = (childId, file, onConflict = notify) => runtimeWrite(registry, childId, file, { onConflict })

  const shared = '/repo/shared/discovered.js'
  assert.equal(write('child-a', shared), undefined)
  const denied = write('child-b', shared)
  assert.match(denied, /blocked write write to \/repo\/shared\/discovered\.js/)
  assert.deepEqual(notices, [{
    parentId: 'parent-1',
    childId: 'child-b',
    role: 'fixer',
    taskId: b.id,
    ownerTaskId: a.id,
    ownerChildId: 'child-a',
    path: shared,
    tool: 'write',
  }])

  assert.equal(typeof write('child-b', shared), 'string')
  assert.equal(typeof write('child-b', '/repo/shared/../shared/discovered.js'), 'string')
  assert.equal(typeof runtimeWrite(registry, 'child-b', shared), 'string')
  assert.equal(notices.length, 1)
  assert.equal(write('child-a', shared), undefined)
  assert.equal(notices.length, 1)

  for (const scope of [['/repo/shared'], [shared]]) {
    assert.throws(
      () => reserveFor(registry, { prompt: `Conflicting scoped fixer ${scope[0]}.`, scope }),
      error => error.code === 'SCOPE_CONFLICT' && /overlap/i.test(error.message) && /lease/i.test(error.message),
    )
  }
  const oracle = registry.reserve({
    parentId: 'parent-1',
    role: 'oracle',
    prompt: 'Read-only reservation near a lease.',
    scope: ['/repo/shared'],
    cwd: '/repo',
  })
  assert.equal(oracle.finish('completed'), true)

  const seed = reserveFor(registry, { prompt: 'Resumable unscoped.', scope: [] })
  claimFor(registry, seed, 'child-r')
  assert.equal(seed.finish('completed'), true)
  const before = registry.lookup('child-r')
  for (const scope of [['/repo/shared'], [shared]]) {
    assert.throws(
      () => registry.resume('child-r', {
        parentId: 'parent-1',
        role: 'fixer',
        prompt: 'Resume into a leased target.',
        scope,
        selection: SELECTION_LOW,
      }),
      error => error.code === 'SCOPE_CONFLICT' && /lease/i.test(error.message),
    )
  }
  assert.deepEqual(registry.lookup('child-r'), before)
  assert.equal(registry.activeTaskIdOf('child-r'), undefined)
  const resumed = registry.resume('child-r', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Resume with inherited empty scope.',
    scope: [],
    selection: SELECTION_LOW,
  })
  assert.equal(registry.activeTaskIdOf('child-r'), resumed.id)
  assert.equal(typeof write('child-r', shared), 'string')
  assert.equal(notices.length, 2)
  assert.deepEqual(notices[1], {
    parentId: 'parent-1',
    childId: 'child-r',
    role: 'fixer',
    taskId: resumed.id,
    ownerTaskId: a.id,
    ownerChildId: 'child-a',
    path: shared,
    tool: 'write',
  })

  assert.equal(write('child-r', '/repo/rollback/one.js'), undefined)
  assert.throws(
    () => reserveFor(registry, { prompt: 'Rollback lease witness.', scope: ['/repo/rollback'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  assert.equal(resumed.rollback(), true)
  assert.deepEqual(registry.lookup('child-r'), before)
  assert.equal(registry.activeTaskIdOf('child-r'), undefined)
  const afterRollback = reserveFor(registry, { prompt: 'After rollback lease release.', scope: ['/repo/rollback'] })
  assert.equal(afterRollback.finish('completed'), true)

  assert.equal(a.finish('completed'), true)
  assert.equal(write('child-b', shared), undefined)
  assert.equal(notices.length, 2)
  assert.throws(
    () => reserveFor(registry, { prompt: 'B lease witness.', scope: [shared] }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  assert.equal(b.finish('completed'), true)
  const afterFinish = reserveFor(registry, { prompt: 'After finish lease release.', scope: [shared] })
  assert.equal(afterFinish.finish('completed'), true)
})

test('forget and dispose release runtime target leases and stop notices', () => {
  const registry = createTaskRegistry()
  const seed = reserveFor(registry, { prompt: 'Ended for forget.', scope: [] })
  claimFor(registry, seed, 'child-f')
  assert.equal(seed.finish('completed'), true)
  const resumed = registry.resume('child-f', {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Forget continuation.',
    selection: SELECTION_LOW,
  })
  assert.equal(runtimeWrite(registry, 'child-f', '/repo/forget/x.js'), undefined)
  assert.throws(
    () => reserveFor(registry, { prompt: 'Forget witness.', scope: ['/repo/forget'] }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  assert.equal(registry.forget('child-f'), true)
  assert.equal(registry.lookup('child-f'), undefined)
  assert.equal(resumed.finish('aborted'), false)
  const next = reserveFor(registry, { prompt: 'After forget release.', scope: ['/repo/forget'] })
  assert.equal(next.finish('completed'), true)

  const disposable = createTaskRegistry()
  const holder = reserveFor(disposable, { prompt: 'Disposable holder.', scope: ['/repo/src'] })
  claimFor(disposable, holder, 'child-holder')
  const { notices, notify } = captureConflictNotices()
  assert.equal(runtimeWrite(disposable, 'child-holder', '/repo/disposable/one.js', { onConflict: notify }), undefined)
  const other = reserveFor(disposable, { prompt: 'Disposable other.', scope: ['/repo/docs'] })
  claimFor(disposable, other, 'child-disposable')
  assert.equal(typeof runtimeWrite(disposable, 'child-disposable', '/repo/disposable/one.js', { onConflict: notify }), 'string')
  assert.equal(notices.length, 1)
  disposable.dispose()
  assert.equal(runtimeWrite(disposable, 'child-disposable', '/repo/disposable/one.js', { onConflict: notify }), undefined)
  assert.equal(notices.length, 1)
  assert.throws(() => reserveFor(disposable, { prompt: 'After dispose.', scope: ['/repo/disposable'] }), /disposed/)
})

test('runtime target leases follow physical aliases, Windows case, and fresh junction retargeting', (t) => {
  const root = makeWorkspace(t)
  const real = join(root, 'real')
  const realShared = join(real, 'shared')
  const docs = join(real, 'docs')
  mkdirSync(realShared, { recursive: true })
  mkdirSync(docs, { recursive: true })
  const alias = join(root, 'alias')
  if (!linkDirectory(real, alias)) {
    t.skip('directory links are unavailable')
    return
  }
  const registry = createTaskRegistry()
  const a = registry.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Physical shared write.',
    scope: [docs],
    cwd: root,
  })
  registry.claim('child-a', { parentId: 'parent-1', role: 'fixer', selection: SELECTION, taskId: a.id })
  const b = registry.reserve({
    parentId: 'parent-2',
    role: 'designer',
    prompt: 'Alias shared write.',
    scope: [join(root, 'b-scope')],
    cwd: root,
  })
  registry.claim('child-b', { parentId: 'parent-2', role: 'designer', selection: SELECTION, taskId: b.id })
  const { notices, notify } = captureConflictNotices()
  const realFile = join(realShared, 'discovered.txt')
  const aliasFile = join(alias, 'shared', 'discovered.txt')
  const expected = displayPath(resolvePhysicalPath(realFile, makeCwd(root)).key)
  assert.equal(runtimeWrite(registry, 'child-a', realFile, { cwd: root, onConflict: notify }), undefined)
  assert.equal(existsSync(realFile), false)
  assert.equal(notices.length, 0)

  const crossParent = runtimeWrite(registry, 'child-b', aliasFile, {
    tool: 'edit',
    cwd: root,
    parentSession: 'parent-2',
    onConflict: notify,
  })
  assert.equal(typeof crossParent, 'string')
  assert.match(crossParent, /do not retry/i)
  assert.match(crossParent, /main orchestrator coordinates/i)
  assert.match(crossParent, /no replay or owner transfer/i)
  assert.equal(crossParent.includes('child-a'), false)
  assert.equal(crossParent.includes(a.id), false)
  assert.equal(crossParent.includes('parent-1'), false)
  assert.deepEqual(notices, [{
    parentId: 'parent-2',
    childId: 'child-b',
    role: 'designer',
    taskId: b.id,
    path: expected,
    tool: 'edit',
  }])
  assert.deepEqual(Object.keys(notices[0]).sort(), ['childId', 'parentId', 'path', 'role', 'taskId', 'tool'])

  if (process.platform === 'win32') {
    const cased = join(root, 'REAL', 'SHARED', 'DISCOVERED.TXT')
    const casedDenial = runtimeWrite(registry, 'child-b', cased, {
      tool: 'write',
      cwd: root,
      parentSession: 'parent-2',
      onConflict: notify,
    })
    assert.equal(typeof casedDenial, 'string')
    assert.equal(notices.length, 1)
  }

  const second = join(root, 'second')
  const secondShared = join(second, 'shared')
  mkdirSync(secondShared, { recursive: true })
  unlinkSync(alias)
  if (!linkDirectory(second, alias)) {
    t.skip('directory link could not be recreated')
    return
  }
  const secondFile = join(secondShared, 'discovered.txt')
  const secondDisplay = displayPath(resolvePhysicalPath(secondFile, makeCwd(root)).key)
  assert.equal(runtimeWrite(registry, 'child-b', aliasFile, { cwd: root, parentSession: 'parent-2', onConflict: notify }), undefined)
  assert.equal(notices.length, 1)
  const reverse = runtimeWrite(registry, 'child-a', aliasFile, { cwd: root, parentSession: 'parent-1', onConflict: notify })
  assert.equal(typeof reverse, 'string')
  assert.equal(reverse.includes('child-b'), false)
  assert.equal(reverse.includes('parent-2'), false)
  assert.equal(notices.length, 2)
  assert.deepEqual(notices[1], {
    parentId: 'parent-1',
    childId: 'child-a',
    role: 'fixer',
    taskId: a.id,
    path: secondDisplay,
    tool: 'write',
  })
  assert.throws(
    () => registry.reserve({
      parentId: 'parent-3',
      role: 'fixer',
      prompt: 'Retargeted lease witness.',
      scope: [secondShared],
      cwd: root,
    }),
    error => error.code === 'SCOPE_CONFLICT',
  )
  assert.equal(a.finish('completed'), true)
  assert.equal(b.finish('completed'), true)
  const released = registry.reserve({
    parentId: 'parent-3',
    role: 'fixer',
    prompt: 'Released retargeted scope.',
    scope: [secondShared],
    cwd: root,
  })
  assert.equal(released.finish('completed'), true)
  assert.equal(existsSync(realFile), false)
  assert.equal(existsSync(secondFile), false)
})

test('runtime conflict notices without a delivery channel leave the next reservation available', () => {
  const { registry, handle } = setupGuard()
  reserveFor(registry, { parentId: 'parent-2', scope: ['/repo/docs'] })
  const pending = []
  const deny = () => runtimeWrite(registry, 'child-1', '/repo/docs/a.js', {
    onConflict: (notice, reserve) => pending.push({ notice, reserve }),
  })

  const denial = deny()
  assert.match(denial, /different parent/)
  assert.equal(deny(), denial)
  assert.equal(pending.length, 2)
  assert.deepEqual(pending[1].notice, {
    parentId: 'parent-1',
    childId: 'child-1',
    role: 'fixer',
    taskId: handle.id,
    path: '/repo/docs/a.js',
    tool: 'write',
  })
  assert.equal(pending[1].reserve(), true)
  assert.equal(pending[1].reserve(), false)
  assert.equal(pending[0].reserve(), false)
})

test('runtime conflict notices are deduplicated per attempt/file/owner and bounded', () => {
  const registry = createTaskRegistry()
  const owner = reserveFor(registry, { prompt: 'Notice owner.', scope: ['/repo/src'] })
  claimFor(registry, owner, 'owner-child')
  const caller = reserveFor(registry, { prompt: 'Notice caller.', scope: ['/repo/docs'] })
  claimFor(registry, caller, 'caller-child')
  const { notices, notify } = captureConflictNotices()
  const deny = (file, tool = 'write') => runtimeWrite(registry, 'caller-child', file, { tool, onConflict: notify })

  assert.match(deny('/repo/src/a.js'), /blocked/)
  assert.match(deny('/repo/src/a.js'), /blocked/)
  assert.match(deny('/repo/src/../src/a.js', 'edit'), /blocked/)
  assert.equal(notices.length, 1)
  const expectedKeys = ['childId', 'ownerChildId', 'ownerTaskId', 'parentId', 'path', 'role', 'taskId', 'tool']
  assert.deepEqual(Object.keys(notices[0]).sort(), expectedKeys)
  assert.deepEqual(notices[0], {
    parentId: 'parent-1',
    childId: 'caller-child',
    role: 'fixer',
    taskId: caller.id,
    ownerTaskId: owner.id,
    ownerChildId: 'owner-child',
    path: '/repo/src/a.js',
    tool: 'write',
  })
  assert.match(deny('/repo/src/b.js'), /blocked/)
  assert.equal(notices.length, 2)
  for (let index = 0; index < MAX_CONFLICT_NOTICES + 5; index += 1) {
    assert.match(deny(`/repo/src/generated-${index}.js`), /blocked/)
  }
  assert.equal(notices.length, 2 + MAX_CONFLICT_NOTICES + 5)
  for (const notice of notices) {
    assert.deepEqual(Object.keys(notice).sort(), expectedKeys)
    assert.equal(notice.parentId, 'parent-1')
    assert.equal(notice.childId, 'caller-child')
    assert.equal(notice.role, 'fixer')
    assert.equal(notice.taskId, caller.id)
    assert.equal(notice.ownerTaskId, owner.id)
    assert.equal(notice.ownerChildId, 'owner-child')
    assert.equal(notice.tool, 'write')
    assert.match(notice.path, /^\/repo\/src\//)
  }
  assert.match(deny('/repo/src/a.js'), /blocked/)
  assert.equal(notices.length, 2 + MAX_CONFLICT_NOTICES + 6)
  assert.match(deny('/repo/src/a.js'), /blocked/)
  assert.match(deny('/repo/src/a.js', 'edit'), /blocked/)
  assert.equal(notices.length, 2 + MAX_CONFLICT_NOTICES + 6)
  const thrown = runtimeWrite(registry, 'caller-child', '/repo/src/observer-throws.js', {
    onConflict: () => { throw new Error('observer failed') },
  })
  assert.match(thrown, /blocked write write to \/repo\/src\/observer-throws\.js/)
  assert.match(thrown, /main orchestrator coordinates/i)
  assert.match(runtimeWrite(registry, 'caller-child', '/repo/src/nonfunction.js', { onConflict: null }), /blocked/)
  assert.equal(owner.finish('completed'), true)
  assert.equal(caller.finish('completed'), true)
})

test('runtime coordination leaves shell, apply_patch, non-native aliases, read-only, ended, and malformed targets unchanged', () => {
  const registry = createTaskRegistry()
  const owner = reserveFor(registry, { prompt: 'Lease owner for exclusions.', scope: ['/repo/src'] })
  claimFor(registry, owner, 'owner-child')
  const worker = reserveFor(registry, { prompt: 'Competing worker.', scope: ['/repo/docs'] })
  claimFor(registry, worker, 'child-b')
  const oracleTask = registry.reserve({
    parentId: 'parent-1',
    role: 'oracle',
    prompt: 'Read-only near lease.',
    scope: ['/repo/other'],
    cwd: '/repo',
  })
  claimFor(registry, oracleTask, 'child-o', { role: 'oracle' })
  const { notices, notify } = captureConflictNotices()
  const locked = '/repo/shared/locked.js'
  assert.equal(runtimeWrite(registry, 'owner-child', locked, { onConflict: notify }), undefined)
  assert.equal(notices.length, 0)

  assert.equal(runtimeWrite(registry, 'child-o', locked, { onConflict: notify }), undefined)
  assert.equal(runtimeWrite(registry, 'parent-1', locked, { onConflict: notify }), undefined)
  assert.equal(runtimeWrite(registry, 'ghost-agent', locked, { onConflict: notify }), undefined)

  assert.equal(registry.guard(execFor('bash', { command: 'echo x > /repo/shared/locked.js' }, 'child-b', '/repo', { parentSession: 'parent-1' }), notify), undefined)
  assert.equal(registry.guard(execFor('apply_patch', { input: '*** Begin Patch\n*** Update File: /repo/shared/locked.js\n-x\n+y\n*** End Patch' }, 'child-b', '/repo', { parentSession: 'parent-1' }), notify), undefined)
  for (const name of ['write_file', 'edit_file', 'create_file', 'replace_in_file', 'multi_edit', 'notebook_edit']) {
    assert.equal(runtimeWrite(registry, 'child-b', locked, { tool: name, onConflict: notify }), undefined, name)
  }
  assert.equal(registry.guard(execFor('write', { filePath: locked }, 'child-b', '/repo', { parentSession: 'parent-1' }), notify), undefined)
  assert.equal(registry.guard(execFor('write', { path: locked }, 'child-b', '/repo', { parentSession: 'parent-1' }), notify), undefined)
  assert.equal(registry.guard(execFor('edit', { path: locked, old_string: 'a', new_string: 'b' }, 'child-b', '/repo', { parentSession: 'parent-1' }), notify), undefined)
  assert.equal(runtimeWrite(registry, 'child-b', ` ${locked}`, { onConflict: notify }), undefined)
  assert.equal(runtimeWrite(registry, 'child-b', `${locked} `, { onConflict: notify }), undefined)
  assert.equal(runtimeWrite(registry, 'child-b', '/repo/shared/bad\u0000.js', { onConflict: notify }), undefined)
  assert.equal(registry.guard({
    name: 'write',
    arguments: { file_path: 'shared/locked.js' },
    agent: { id: 'child-b', session: { header: { cwd: 'relative/cwd', parentSession: 'parent-1' } } },
  }, notify), undefined)
  assert.equal(notices.length, 0)

  const mismatch = registry.guard(execFor('write', { file_path: locked }, 'child-b', '/repo', { parentSession: 'wrong-parent' }), notify)
  assert.match(mismatch, /parentSession|identity claim/i)
  assert.equal(notices.length, 0)

  const fallback = registry.guard({
    name: 'write',
    arguments: { file_path: 'shared/locked.js' },
    agent: { id: 'child-b', session: { header: { parentSession: 'parent-1' } } },
  }, notify)
  assert.equal(typeof fallback, 'string')
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0], {
    parentId: 'parent-1',
    childId: 'child-b',
    role: 'fixer',
    taskId: worker.id,
    ownerTaskId: owner.id,
    ownerChildId: 'owner-child',
    path: locked,
    tool: 'write',
  })

  assert.equal(owner.finish('completed'), true)
  const witness = registry.reserve({
    parentId: 'parent-3',
    role: 'fixer',
    prompt: 'Witness excluded calls left no lease.',
    scope: [locked],
    cwd: '/repo',
  })
  registry.claim('child-c', { parentId: 'parent-3', role: 'fixer', selection: SELECTION, taskId: witness.id })
  assert.equal(runtimeWrite(registry, 'owner-child', locked, { onConflict: notify }), undefined)
  assert.equal(notices.length, 1)
  assert.equal(runtimeWrite(registry, 'child-b', '/repo/shared/elsewhere.js', { onConflict: notify }), undefined)
  assert.equal(notices.length, 1)
  assert.equal(witness.finish('completed'), true)
  assert.equal(worker.finish('completed'), true)
  assert.equal(oracleTask.finish('completed'), true)
})

test('runtime write coordination excludes remote execution hosts without leasing or notifying', () => {
  const registry = createTaskRegistry()
  const a = reserveFor(registry, { prompt: 'Local lease owner.', scope: ['/repo/src'] })
  claimFor(registry, a, 'child-a')
  const b = reserveFor(registry, { prompt: 'Remote writer.', scope: ['/repo/docs'] })
  claimFor(registry, b, 'child-b')
  const { notices, notify } = captureConflictNotices()
  const local = '/repo/shared/remote.js'
  assert.equal(runtimeWrite(registry, 'child-a', local, { onConflict: notify }), undefined)
  const remoteExec = (file, header = { parentSession: 'parent-1' }) => ({
    ...execFor('write', { file_path: file }, 'child-b', '/repo', header),
    host: { id: 'remote-host-1' },
  })
  assert.equal(registry.guard(remoteExec(local), notify), undefined)
  assert.equal(notices.length, 0)
  assert.equal(registry.guard(remoteExec('/repo/remote-only/artifact.js'), notify), undefined)
  const scoped = registry.reserve({
    parentId: 'parent-3',
    role: 'fixer',
    prompt: 'Local reservation of remote-only path.',
    scope: ['/repo/remote-only'],
    cwd: '/repo',
  })
  assert.equal(scoped.finish('completed'), true)
  const mismatch = registry.guard(remoteExec(local, { parentSession: 'wrong-parent' }), notify)
  assert.match(mismatch, /parentSession|identity claim/i)
  assert.equal(notices.length, 0)
  assert.equal(registry.guard(remoteExec('Q:/unconfirmable/remote.js'), notify), undefined)
  assert.equal(notices.length, 0)
  assert.equal(a.finish('completed'), true)
  assert.equal(b.finish('completed'), true)
})

test('runtime coordination prefers the live projected working directory and never guesses on read errors', () => {
  const registry = createTaskRegistry()
  const owner = reserveFor(registry, { prompt: 'Live cwd owner.', scope: ['/repo/src'] })
  claimFor(registry, owner, 'owner-child')
  const worker = reserveFor(registry, { prompt: 'Live cwd worker.', scope: ['/repo/docs'] })
  claimFor(registry, worker, 'child-b')
  const { notices, notify } = captureConflictNotices()
  let observedSession
  const agentWithService = service => ({
    id: 'child-b',
    session: { header: { cwd: '/repo', parentSession: 'parent-1' } },
    ctx: service === undefined ? undefined : { workingDirectory: service },
  })
  const exec = (agent, file) => ({ name: 'write', arguments: { file_path: file }, agent })

  const liveAgent = agentWithService({
    get(session) {
      observedSession = session
      return '/repo/src'
    },
  })
  const denial = registry.guard(exec(liveAgent, 'a.js'), notify)
  assert.equal(typeof denial, 'string')
  assert.equal(observedSession, liveAgent.session)
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0], {
    parentId: 'parent-1',
    childId: 'child-b',
    role: 'fixer',
    taskId: worker.id,
    ownerTaskId: owner.id,
    ownerChildId: 'owner-child',
    path: '/repo/src/a.js',
    tool: 'write',
  })

  const throwingAgent = agentWithService({
    get() { throw new Error('working directory unavailable') },
  })
  assert.equal(registry.guard(exec(throwingAgent, 'a.js'), notify), undefined)
  assert.equal(notices.length, 1)

  const invalidAgent = agentWithService({ get() { return 'relative/live-cwd' } })
  assert.equal(registry.guard(exec(invalidAgent, 'a.js'), notify), undefined)
  const malformedAgent = agentWithService({})
  assert.equal(registry.guard(exec(malformedAgent, 'a.js'), notify), undefined)
  assert.equal(notices.length, 1)
  const noGuessLease = reserveFor(registry, { prompt: 'No guessed lease.', scope: ['/repo/a.js'] })
  assert.equal(noGuessLease.finish('completed'), true)

  const headerOnlyAgent = {
    id: 'child-b',
    session: { header: { cwd: '/repo/src', parentSession: 'parent-1' } },
  }
  const headerDenial = registry.guard(exec(headerOnlyAgent, 'header-relative.js'), notify)
  assert.equal(typeof headerDenial, 'string')
  assert.equal(notices.length, 2)
  assert.equal(notices[1].path, '/repo/src/header-relative.js')

  const fixedOnlyAgent = {
    id: 'child-b',
    session: { header: { parentSession: 'parent-1' } },
  }
  const fixedDenial = registry.guard(exec(fixedOnlyAgent, 'src/fixed-relative.js'), notify)
  assert.equal(typeof fixedDenial, 'string')
  assert.equal(notices.length, 3)
  assert.equal(notices[2].path, '/repo/src/fixed-relative.js')

  assert.equal(owner.finish('completed'), true)
  assert.equal(worker.finish('completed'), true)
})

test('runtime notices omit an unclaimed owner child and re-notify when the blocking owner changes', () => {
  const registry = createTaskRegistry()
  const unclaimed = reserveFor(registry, { prompt: 'Unclaimed blocker.', scope: ['/repo/src'] })
  const caller = reserveFor(registry, { prompt: 'Caller against unclaimed.', scope: ['/repo/docs'] })
  claimFor(registry, caller, 'caller-child')
  const { notices, notify } = captureConflictNotices()
  const target = '/repo/src/a.js'

  assert.match(runtimeWrite(registry, 'caller-child', target, { onConflict: notify }), /blocked/)
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0], {
    parentId: 'parent-1',
    childId: 'caller-child',
    role: 'fixer',
    taskId: caller.id,
    ownerTaskId: unclaimed.id,
    path: target,
    tool: 'write',
  })
  assert.equal('ownerChildId' in notices[0], false)

  assert.equal(unclaimed.finish('completed'), true)
  const claimed = reserveFor(registry, { prompt: 'Claimed replacement blocker.', scope: ['/repo/src'] })
  claimFor(registry, claimed, 'owner-child-2')
  assert.match(runtimeWrite(registry, 'caller-child', target, { onConflict: notify }), /blocked/)
  assert.equal(notices.length, 2)
  assert.deepEqual(notices[1], {
    parentId: 'parent-1',
    childId: 'caller-child',
    role: 'fixer',
    taskId: caller.id,
    ownerTaskId: claimed.id,
    ownerChildId: 'owner-child-2',
    path: target,
    tool: 'write',
  })
  assert.match(runtimeWrite(registry, 'caller-child', target, { onConflict: notify }), /blocked/)
  assert.equal(notices.length, 2)
  assert.equal(claimed.finish('completed'), true)
  assert.equal(runtimeWrite(registry, 'caller-child', target, { onConflict: notify }), undefined)
  assert.equal(notices.length, 2)
  assert.equal(caller.finish('completed'), true)
})

test('root-to-child message denial names role, childId, prompt and explicit intent guidance without changing allow/deny', () => {
  const registry = createTaskRegistry()
  const fixer = reserveFor(registry)
  claimFor(registry, fixer, 'child-1')
  const oracle = reserveFor(registry, { role: 'oracle', prompt: 'Review docs', scope: ['/repo/docs'] })
  registry.claim('child-oracle', { parentId: 'parent-1', role: 'oracle', selection: SELECTION, taskId: oracle.id })

  const direct = registry.guard(execFor('send_message', { agent: 'child-1', message: 'more' }, 'parent-1'))
  assert.match(direct, /blocked native send_message to childId "child-1" \(registered role "fixer"\)/)
  assert.match(direct, /with role "fixer", childId "child-1", a non-empty prompt/)
  assert.match(direct, /explicit intent "append" if the child is running, or "continue" if it is an eligible idle child/)
  assert.match(direct, /Do not guess its state/)
  assert.match(direct, /native slim_auto_orchestrator tool, or tools\.slim_auto_orchestrator inside run_code when that is the verified PTC entry/)
  assert.match(direct, /visible and verified for this turn/)
  assert.match(direct, /This denial sent nothing and does not resend automatically/)
  assert.match(direct, /bypass slim_auto_orchestrator/)

  const oracleDenial = registry.guard(execFor('send_message', { agent: 'child-oracle', message: 'more' }, 'parent-1'))
  assert.match(oracleDenial, /childId "child-oracle" \(registered role "oracle"\)/)
  assert.match(oracleDenial, /with role "oracle", childId "child-oracle"/)

  const sessionDenial = registry.guard(execFor('session_send_message', { session_id: 'child-1', message: 'more' }, 'parent-1'))
  assert.match(sessionDenial, /blocked session_send_message to childId "child-1" \(registered role "fixer"\)/)
  assert.match(sessionDenial, /intent "append" if the child is running/)
  assert.match(sessionDenial, /tools\.slim_auto_orchestrator inside run_code/)

  assert.equal(registry.guard(execFor('send_message', { agent: 'parent-1', message: 'report' }, 'child-1', '/repo', { parentSession: 'parent-1' })), undefined)
  const sibling = registry.guard(execFor('send_message', { agent: 'child-1', message: 'hi' }, 'child-oracle', '/repo', { parentSession: 'parent-1' }))
  assert.match(sibling, /blocked native send_message/)
  assert.match(sibling, /not a verified direct parent/)
  assert.match(sibling, /Nothing was sent.*slim_auto_feedback.*decision_needed/)
  assert.equal(/registered role/.test(sibling), false)
  assert.equal(/intent "append"/.test(sibling), false)
  assert.match(registry.guard(execFor('send_message', { agent: 'child-1', message: 'hi' }, 'parent-2')), /blocked native send_message/)
  assert.equal(registry.guard(execFor('send_message', { agent: 'other', message: 'hi' }, 'parent-1')), undefined)
  assert.equal(registry.guard(execFor('send_message', { agent: 'unclaimed', message: 'hi' }, 'unrelated-agent')), undefined)
})

test('trusted requestId keys active registry reservations by request identity while legacy prompt dedup stays intact', () => {
  const registry = createTaskRegistry()
  const base = {
    parentId: 'parent-1',
    role: 'explorer',
    prompt: 'Identical trusted payload.',
    scope: [],
    cwd: '/repo',
  }
  const first = registry.reserveWithStatus({ ...base, requestId: 'host-call-1' })
  assert.equal(first.created, true)
  const same = registry.reserveWithStatus({ ...base, requestId: 'host-call-1' })
  assert.equal(same.created, false)
  assert.equal(same.handle.id, first.handle.id)
  const distinct = registry.reserveWithStatus({ ...base, requestId: 'host-call-2' })
  assert.equal(distinct.created, true, 'distinct trusted calls with identical payload never coalesce')
  assert.notEqual(distinct.handle.id, first.handle.id)

  const legacy = registry.reserveWithStatus(base)
  assert.equal(legacy.created, true)
  const legacyDup = registry.reserveWithStatus({ ...base, scope: [] })
  assert.equal(legacyDup.created, false)
  assert.equal(legacyDup.handle.id, legacy.handle.id)
  assert.notEqual(legacy.handle.id, first.handle.id, 'a trusted and an untrusted identity are not merged by similar payload')

  assert.equal(first.handle.finish('completed'), true)
  const reusedAfterFinish = registry.reserveWithStatus({ ...base, requestId: 'host-call-1' })
  assert.equal(reusedAfterFinish.created, true, 'the registry retains active locks only; durable/finite replay fencing belongs to callers')
  assert.notEqual(reusedAfterFinish.handle.id, first.handle.id)
  assert.equal(reusedAfterFinish.handle.finish('completed'), true)
  assert.equal(distinct.handle.finish('completed'), true)
  assert.equal(legacy.handle.finish('completed'), true)
})

test('trusted request identities enforce scope conflicts only between writers', () => {
  const registry = createTaskRegistry()
  const writer = {
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Write src.',
    scope: ['/repo/src'],
    cwd: '/repo',
    requestId: 'write-call-1',
  }
  const first = registry.reserveWithStatus(writer)
  assert.equal(first.created, true)
  assert.equal(registry.reserveWithStatus(writer).created, false, 'same trusted request is idempotent')
  assert.throws(
    () => registry.reserveWithStatus({ ...writer, requestId: 'write-call-2' }),
    error => error?.code === 'SCOPE_CONFLICT',
    'a distinct trusted call cannot bypass a writer scope conflict',
  )
  const reader = registry.reserveWithStatus({ ...writer, role: 'explorer', requestId: 'read-call-3' })
  assert.equal(reader.created, true)
  assert.deepEqual(reader.handle.scopeKeys, first.handle.scopeKeys)
  const disjoint = registry.reserveWithStatus({ ...writer, prompt: 'Same payload, other scope.', scope: ['/repo/docs'], requestId: 'write-call-4' })
  assert.equal(disjoint.created, true)
  assert.equal(first.handle.finish('completed'), true)
  assert.equal(reader.handle.finish('completed'), true)
  assert.equal(disjoint.handle.finish('completed'), true)
})

test('reserve validates optional trusted requestId metadata without retaining a lock', () => {
  const registry = createTaskRegistry()
  const base = { parentId: 'parent-1', role: 'explorer', prompt: 'Invalid request metadata.', scope: [], cwd: '/repo' }
  for (const requestId of ['', '   ', ' padded ', 7, null]) {
    assert.throws(() => registry.reserve({ ...base, requestId }), /requestId/)
  }
  const handle = registry.reserve({ ...base, requestId: 'valid-call' })
  assert.equal(typeof handle.id, 'string')
  assert.equal(handle.finish('completed'), true)
})

test('occupancy query reports same-root reserved and claimed reservations and excludes finished tasks', () => {
  const registry = createTaskRegistry()
  const query = (paths, parentId = 'parent-1') => registry.inspectWorkspaceOccupancy({ parentId, cwd: '/repo', paths })
  const caps = {
    maxPaths: MAX_OCCUPANCY_PATHS,
    maxReservations: MAX_OCCUPANCY_RESERVATIONS,
    maxMatchesPerPath: MAX_OCCUPANCY_MATCHES_PER_PATH,
    maxTextLength: MAX_OCCUPANCY_TEXT_LENGTH,
  }
  assert.deepEqual(query([]), {
    visibility: 'same-process-registry-only',
    complete: true,
    truncated: false,
    caps,
    reservations: [],
    paths: [],
  })
  assert.equal(OCCUPANCY_VISIBILITY, 'same-process-registry-only')
  assert.equal(MAX_OCCUPANCY_PATHS, 16)

  const reserved = reserveFor(registry, { prompt: 'Reserved occupancy metadata.', scope: ['/repo/src'] })
  const claimed = reserveFor(registry, { prompt: 'Claimed occupancy metadata.', scope: ['/repo/docs'], logicalTaskId: 'public-task-id' })
  claimFor(registry, claimed, 'child-claimed')
  let result = query(['src/a.js', 'docs/b.js', 'unrelated/c.js'])
  assert.equal(result.visibility, 'same-process-registry-only')
  assert.equal(result.complete, true)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.caps, caps)
  assert.deepEqual(result.reservations, [
    { taskId: reserved.id, role: 'fixer', phase: 'reserved' },
    { taskId: 'public-task-id', reservationId: claimed.id, role: 'fixer', phase: 'claimed', childId: 'child-claimed' },
  ])
  assert.equal('childId' in result.reservations[0], false)
  assert.deepEqual(result.paths, [
    {
      path: 'src/a.js',
      status: 'checked',
      matches: [{ owner: 'own', kind: 'scope', taskId: reserved.id, role: 'fixer', phase: 'reserved' }],
      otherRootOverlap: { scope: false, lease: false },
      truncated: false,
    },
    {
      path: 'docs/b.js',
      status: 'checked',
      matches: [{ owner: 'own', kind: 'scope', taskId: 'public-task-id', reservationId: claimed.id, role: 'fixer', phase: 'claimed', childId: 'child-claimed' }],
      otherRootOverlap: { scope: false, lease: false },
      truncated: false,
    },
    {
      path: 'unrelated/c.js',
      status: 'checked',
      matches: [],
      otherRootOverlap: { scope: false, lease: false },
      truncated: false,
    },
  ])
  const serialized = JSON.stringify(result)
  for (const forbidden of ['mock-provider', 'mock-model', 'reasoningEffort', 'selection', 'Reserved occupancy metadata.']) {
    assert.equal(serialized.includes(forbidden), false, 'leaked ' + forbidden)
  }

  assert.equal(reserved.finish('failed'), true)
  result = query(['src/a.js', 'docs/b.js'])
  assert.deepEqual(result.reservations, [
    { taskId: 'public-task-id', reservationId: claimed.id, role: 'fixer', phase: 'claimed', childId: 'child-claimed' },
  ])
  assert.equal(result.paths[0].status, 'checked')
  assert.deepEqual(result.paths[0].matches, [])
  assert.deepEqual(result.paths[0].otherRootOverlap, { scope: false, lease: false })
  assert.equal(result.complete, true)
  assert.equal(claimed.finish('aborted'), true)
  result = query(['docs/b.js'])
  assert.deepEqual(result.reservations, [])
  assert.deepEqual(result.paths[0].matches, [])
})

test('occupancy query discloses same-root reservations only when they occupy the queried workspace', () => {
  const registry = createTaskRegistry()
  const outside = registry.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Elsewhere reservation.',
    scope: ['/elsewhere/src'],
    cwd: '/elsewhere',
  })
  const touching = registry.reserve({
    parentId: 'parent-1',
    role: 'oracle',
    prompt: 'Elsewhere cwd with workspace scope.',
    scope: ['/repo/touching'],
    cwd: '/elsewhere',
  })
  const inside = reserveFor(registry, { prompt: 'Inside reservation.', scope: ['/repo/src'] })
  let result = registry.inspectWorkspaceOccupancy({
    parentId: 'parent-1',
    cwd: '/repo',
    paths: ['src/a.js', 'touching/a.js'],
  })
  assert.equal(result.complete, true)
  assert.deepEqual(result.reservations.map(entry => entry.taskId), [touching.id, inside.id])
  assert.deepEqual(result.reservations.map(entry => entry.phase), ['reserved', 'reserved'])
  assert.deepEqual(result.paths[0].matches.map(match => match.taskId), [inside.id])
  assert.deepEqual(result.paths[1].matches.map(match => match.taskId), [touching.id])
  assert.equal(JSON.stringify(result).includes(outside.id), false)
  assert.equal(JSON.stringify(result).includes('/elsewhere'), false)

  result = registry.inspectWorkspaceOccupancy({ parentId: 'parent-2', cwd: '/repo', paths: ['src/a.js'] })
  assert.deepEqual(result.reservations, [])
  assert.deepEqual(result.paths[0].matches, [])
  assert.deepEqual(result.paths[0].otherRootOverlap, { scope: true, lease: false })
})

test('occupancy query redacts other-root reservations to boolean overlap by kind', () => {
  const registry = createTaskRegistry()
  const own = reserveFor(registry, { prompt: 'Own occupancy.', scope: ['/repo/src'] })
  claimFor(registry, own, 'own-child')
  const foreignParent = 'foreign-parent-7f31'
  const foreignChild = 'foreign-child-7f31'
  const foreign = registry.reserve({
    parentId: foreignParent,
    role: 'designer',
    prompt: 'Foreign occupancy.',
    scope: ['/repo/foreign'],
    cwd: '/repo',
  })
  registry.claim(foreignChild, { parentId: foreignParent, role: 'designer', selection: SELECTION, taskId: foreign.id })
  assert.equal(
    runtimeWrite(registry, foreignChild, '/repo/generated/out.js', { parentSession: foreignParent }),
    undefined,
  )

  const result = registry.inspectWorkspaceOccupancy({
    parentId: 'parent-1',
    cwd: '/repo',
    paths: ['foreign/a.js', 'generated/out.js', 'src/own.js', 'free/x.js'],
  })
  assert.deepEqual(result.reservations, [
    { taskId: own.id, role: 'fixer', phase: 'claimed', childId: 'own-child' },
  ])
  assert.deepEqual(result.paths.map(entry => entry.status), ['checked', 'checked', 'checked', 'checked'])
  assert.deepEqual(result.paths.map(entry => entry.matches), [
    [],
    [],
    [{ owner: 'own', kind: 'scope', taskId: own.id, role: 'fixer', phase: 'claimed', childId: 'own-child' }],
    [],
  ])
  assert.deepEqual(result.paths.map(entry => entry.otherRootOverlap), [
    { scope: true, lease: false },
    { scope: false, lease: true },
    { scope: false, lease: false },
    { scope: false, lease: false },
  ])
  const serialized = JSON.stringify(result)
  for (const secret of [foreign.id, foreignParent, foreignChild, '"designer"', '/repo/foreign', '/repo/generated/out.js', '/repo/src']) {
    assert.equal(serialized.includes(secret), false, 'leaked ' + secret)
  }

  const foreignView = registry.inspectWorkspaceOccupancy({
    parentId: foreignParent,
    cwd: '/repo',
    paths: ['foreign/a.js', 'generated/out.js', 'src/own.js'],
  })
  assert.deepEqual(foreignView.reservations, [
    { taskId: foreign.id, role: 'designer', phase: 'claimed', childId: foreignChild },
  ])
  assert.deepEqual(foreignView.paths[0].matches, [
    { owner: 'own', kind: 'scope', taskId: foreign.id, role: 'designer', phase: 'claimed', childId: foreignChild },
  ])
  assert.deepEqual(foreignView.paths[1].matches, [
    { owner: 'own', kind: 'lease', taskId: foreign.id, role: 'designer', phase: 'claimed', childId: foreignChild },
  ])
  assert.deepEqual(foreignView.paths[2].matches, [])
  assert.deepEqual(foreignView.paths[2].otherRootOverlap, { scope: true, lease: false })
  const foreignSerialized = JSON.stringify(foreignView)
  for (const secret of [own.id, 'own-child', '"fixer"']) {
    assert.equal(foreignSerialized.includes(secret), false, 'leaked ' + secret)
  }

  const stranger = registry.inspectWorkspaceOccupancy({
    parentId: 'unrelated-parent',
    cwd: '/repo',
    paths: ['src/own.js', 'foreign/a.js', 'generated/out.js'],
  })
  assert.deepEqual(stranger.reservations, [])
  assert.deepEqual(stranger.paths.map(entry => entry.matches), [[], [], []])
  assert.deepEqual(stranger.paths.map(entry => entry.otherRootOverlap), [
    { scope: true, lease: false },
    { scope: true, lease: false },
    { scope: false, lease: true },
  ])
  assert.equal(JSON.stringify(stranger).includes('task-'), false)

  const viaChild = registry.inspectWorkspaceOccupancy({
    parentId: 'own-child',
    cwd: '/repo',
    paths: ['src/own.js'],
  })
  assert.deepEqual(viaChild.reservations, result.reservations)
})

test('occupancy query reports scope and lease matches separately without mutating leases', () => {
  const registry = createTaskRegistry()
  const handle = reserveFor(registry, { prompt: 'Occupancy scope and lease.', scope: ['/repo/src'] })
  claimFor(registry, handle, 'child-occ')
  const query = paths => registry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: '/repo', paths })

  let result = query(['src/new.js', 'generated/out.js'])
  assert.deepEqual(result.paths[0].matches, [
    { owner: 'own', kind: 'scope', taskId: handle.id, role: 'fixer', phase: 'claimed', childId: 'child-occ' },
  ])
  assert.deepEqual(result.paths[1].matches, [])
  assert.deepEqual(result.paths[1].otherRootOverlap, { scope: false, lease: false })

  result = query(['probe/a.js'])
  assert.equal(result.paths[0].status, 'checked')
  assert.deepEqual(result.paths[0].matches, [])
  const probe = reserveFor(registry, { prompt: 'Probe after read-only query.', scope: ['/repo/probe'] })
  assert.equal(probe.finish('completed'), true)

  const before = registry.lookup('child-occ')
  const identityBefore = registry.identityOf('child-occ')
  assert.equal(runtimeWrite(registry, 'child-occ', '/repo/generated/out.js'), undefined)
  assert.equal(runtimeWrite(registry, 'child-occ', '/repo/src/new.js'), undefined)
  assert.deepEqual(registry.lookup('child-occ'), before)
  assert.deepEqual(registry.identityOf('child-occ'), identityBefore)

  result = query(['src/new.js', 'generated/out.js'])
  assert.deepEqual(result.paths[0].matches, [
    { owner: 'own', kind: 'scope', taskId: handle.id, role: 'fixer', phase: 'claimed', childId: 'child-occ' },
    { owner: 'own', kind: 'lease', taskId: handle.id, role: 'fixer', phase: 'claimed', childId: 'child-occ' },
  ])
  assert.deepEqual(result.paths[1].matches, [
    { owner: 'own', kind: 'lease', taskId: handle.id, role: 'fixer', phase: 'claimed', childId: 'child-occ' },
  ])
  assert.deepEqual(result.paths[1].otherRootOverlap, { scope: false, lease: false })
  assert.deepEqual(registry.lookup('child-occ'), before)
  assert.deepEqual(registry.identityOf('child-occ'), identityBefore)

  const leafRegistry = createTaskRegistry()
  const leaf = leafRegistry.reserve({
    parentId: 'parent-1',
    role: 'oracle',
    prompt: 'Leaf file scope.',
    scope: ['/repo/src/leaf.js'],
    cwd: '/repo',
  })
  const leafResult = leafRegistry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: '/repo', paths: ['src'] })
  assert.deepEqual(leafResult.paths[0].matches, [
    { owner: 'own', kind: 'scope', taskId: leaf.id, role: 'oracle', phase: 'reserved' },
  ])

  assert.equal(handle.finish('completed'), true)
  result = query(['src/new.js', 'generated/out.js'])
  assert.deepEqual(result.reservations, [])
  assert.deepEqual(result.paths.map(entry => entry.matches), [[], []])
  assert.equal(result.complete, true)
})

test('occupancy query rejects invalid and escaping relative literal paths without guessing', () => {
  const registry = createTaskRegistry()
  reserveFor(registry, { prompt: 'Occupancy path validation.', scope: ['/repo/src'] })
  const query = paths => registry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: '/repo', paths })
  const backslash = String.fromCharCode(92)
  const invalid = [
    '',
    '   ',
    '/etc/passwd',
    backslash + backslash + 'server' + backslash + 'share',
    'C:' + backslash + 'repo' + backslash + 'src' + backslash + 'a.js',
    ' src/a.js',
    'src/a.js ',
    'src/' + String.fromCharCode(0) + 'a.js',
  ]
  let result = query(invalid)
  assert.equal(result.complete, false)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.paths.map(entry => entry.path), invalid)
  for (const entry of result.paths) {
    assert.equal(entry.status, 'invalid-path')
    assert.deepEqual(entry.matches, [])
    assert.equal(entry.otherRootOverlap, null)
    assert.equal(entry.truncated, false)
  }

  const escapes = ['../outside.js', 'src/../../outside.js', 'nested/../../src', '..']
  result = query(escapes)
  assert.equal(result.complete, false)
  for (const entry of result.paths) {
    assert.equal(entry.status, 'outside-workspace')
    assert.deepEqual(entry.matches, [])
    assert.equal(entry.otherRootOverlap, null)
  }

  result = query(['./src/a.js', 'src/../src/a.js', '.', 'src'])
  assert.equal(result.complete, true)
  assert.deepEqual(result.paths.map(entry => entry.status), ['checked', 'checked', 'checked', 'checked'])
  for (const entry of result.paths) {
    assert.deepEqual(entry.matches.map(match => match.kind), ['scope'])
    assert.deepEqual(entry.otherRootOverlap, { scope: false, lease: false })
  }
})

test('occupancy query resolves paths physically, rejects link escapes, and never guesses unconfirmable targets', (t) => {
  const root = makeWorkspace(t)
  const outside = mkdtempSync(join(tmpdir(), 'dsh-auto-slim-occupancy-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  const src = join(root, 'src')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'outside')
  const registry = createTaskRegistry()
  const handle = registry.reserve({
    parentId: 'parent-1',
    role: 'fixer',
    prompt: 'Physical occupancy.',
    scope: ['src'],
    cwd: root,
  })
  registry.claim('child-fit', { parentId: 'parent-1', role: 'fixer', selection: SELECTION, taskId: handle.id })
  const query = paths => registry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: root, paths })
  const expected = { owner: 'own', kind: 'scope', taskId: handle.id, role: 'fixer', phase: 'claimed', childId: 'child-fit' }

  let result = query(['src/file.js'])
  assert.deepEqual(result.paths[0].matches, [expected])

  writeFileSync(join(src, 'file.txt'), 'file')
  result = query(['src/file.txt/child.js'])
  assert.equal(result.paths[0].status, 'unresolvable')
  assert.deepEqual(result.paths[0].matches, [])
  assert.equal(result.complete, false)

  const alias = join(root, 'alias')
  if (linkDirectory(src, alias)) {
    result = query(['alias/file.js'])
    assert.equal(result.paths[0].status, 'checked')
    assert.deepEqual(result.paths[0].matches, [expected])

    const escape = join(root, 'escape')
    if (linkDirectory(outside, escape)) {
      result = query(['escape', 'escape/secret.txt'])
      assert.deepEqual(result.paths.map(entry => entry.status), ['outside-workspace', 'outside-workspace'])
      assert.deepEqual(result.paths.map(entry => entry.matches), [[], []])
      assert.deepEqual(result.paths.map(entry => entry.otherRootOverlap), [null, null])
    }

    const target = join(root, 'missing-target')
    mkdirSync(target, { recursive: true })
    const dangling = join(src, 'dangling')
    if (linkDirectory(target, dangling)) {
      rmSync(target, { recursive: true, force: true })
      result = query(['src/dangling', 'src/dangling/escape.js'])
      assert.deepEqual(result.paths.map(entry => entry.status), ['unresolvable', 'unresolvable'])
      assert.deepEqual(result.paths.map(entry => entry.matches), [[], []])
      assert.throws(
        () => registry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: dangling, paths: [] }),
        error => error?.code === 'WORKSPACE_UNRESOLVED',
      )
    }
  }
})

test('occupancy clips only displayed child IDs and reserves room for the ellipsis without splitting pairs', () => {
  const prefix = 'c'.repeat(MAX_OCCUPANCY_TEXT_LENGTH - 2)
  for (const [childId, display, truncated] of [
    [prefix + '😀', prefix + '😀', false],
    [prefix + 'abc', prefix + 'a…', true],
    [prefix + '😀x', prefix + '😀x', false],
    [prefix + '😀xy', prefix + '😀…', true],
  ]) {
    const registry = createTaskRegistry()
    const ownership = claimFor(registry, reserveFor(registry), childId)
    const result = registry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: '/repo', paths: ['src/a.js'] })
    assert.equal(result.truncated, truncated)
    assert.equal(result.complete, !truncated)
    assert.equal(result.reservations[0].childId, display)
    assert.equal(result.paths[0].matches[0].childId, display)
    assert.equal(registry.lookup(childId), ownership)
    registry.dispose()
  }
})

test('occupancy query enforces path bounds and reports truncated reservations and text', () => {
  const registry = createTaskRegistry()
  const base = { parentId: 'parent-1', cwd: '/repo' }
  assert.throws(
    () => registry.inspectWorkspaceOccupancy({ ...base, paths: new Array(MAX_OCCUPANCY_PATHS + 1).fill('src/a.js') }),
    error => error instanceof TypeError && /at most 16/.test(error.message),
  )
  assert.throws(() => registry.inspectWorkspaceOccupancy({ ...base, paths: 'src/a.js' }), /paths must be an array/)
  assert.throws(() => registry.inspectWorkspaceOccupancy({ ...base, paths: ['src/a.js', 7] }), /entries must be strings/)
  assert.throws(() => registry.inspectWorkspaceOccupancy({ ...base, paths: null }), /paths must be an array/)
  assert.throws(() => registry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: 'relative/repo', paths: [] }), /cwd/)
  assert.throws(() => registry.inspectWorkspaceOccupancy({ parentId: '', cwd: '/repo', paths: [] }), /parentId/)
  assert.throws(() => registry.inspectWorkspaceOccupancy(null), /options must be an object/)

  const maxPaths = registry.inspectWorkspaceOccupancy({ ...base, paths: new Array(MAX_OCCUPANCY_PATHS).fill('src/a.js') })
  assert.equal(maxPaths.paths.length, MAX_OCCUPANCY_PATHS)
  assert.equal(maxPaths.complete, true)
  assert.equal(maxPaths.paths.every(entry => entry.status === 'checked'), true)

  const handles = []
  for (let index = 0; index <= MAX_OCCUPANCY_RESERVATIONS; index += 1) {
    handles.push(reserveFor(registry, {
      prompt: 'Occupancy bound ' + index,
      scope: ['/repo/occupancy-bounds/' + index],
    }))
  }
  let result = registry.inspectWorkspaceOccupancy({ ...base, paths: [] })
  assert.equal(result.truncated, true)
  assert.equal(result.complete, false)
  assert.equal(result.caps.maxReservations, MAX_OCCUPANCY_RESERVATIONS)
  assert.equal(result.reservations.length, MAX_OCCUPANCY_RESERVATIONS)
  assert.deepEqual(
    result.reservations.map(entry => entry.taskId),
    handles.slice(0, MAX_OCCUPANCY_RESERVATIONS).map(handle => handle.id),
  )
  result = registry.inspectWorkspaceOccupancy({ ...base, paths: ['occupancy-bounds/' + MAX_OCCUPANCY_RESERVATIONS] })
  assert.equal(result.truncated, true)
  assert.deepEqual(result.paths[0].matches.map(match => match.taskId), [handles[MAX_OCCUPANCY_RESERVATIONS].id])

  const longRole = 'r'.repeat(MAX_OCCUPANCY_TEXT_LENGTH + 9)
  const longChild = 'c'.repeat(MAX_OCCUPANCY_TEXT_LENGTH + 9)
  const textRegistry = createTaskRegistry()
  const textHandle = textRegistry.reserve({
    parentId: 'parent-1',
    role: longRole,
    prompt: 'Long identifier occupancy.',
    scope: ['/repo/src'],
    cwd: '/repo',
  })
  textRegistry.claim(longChild, { parentId: 'parent-1', role: longRole, selection: SELECTION, taskId: textHandle.id })
  const textResult = textRegistry.inspectWorkspaceOccupancy({ parentId: 'parent-1', cwd: '/repo', paths: ['src/a.js'] })
  assert.equal(textResult.truncated, true)
  assert.equal(textResult.complete, false)
  assert.equal(textResult.caps.maxTextLength, MAX_OCCUPANCY_TEXT_LENGTH)
  const entry = textResult.reservations[0]
  assert.equal(entry.taskId, textHandle.id)
  assert.equal(entry.phase, 'claimed')
  assert.equal(entry.role.length, MAX_OCCUPANCY_TEXT_LENGTH)
  assert.equal(entry.role.endsWith('…'), true)
  assert.equal(entry.role.slice(0, -1), longRole.slice(0, MAX_OCCUPANCY_TEXT_LENGTH - 1))
  assert.equal(entry.childId.length, MAX_OCCUPANCY_TEXT_LENGTH)
  assert.equal(entry.childId.endsWith('…'), true)
  assert.equal(textResult.paths[0].matches[0].role.length, MAX_OCCUPANCY_TEXT_LENGTH)
  assert.equal(textResult.paths[0].matches[0].childId.length, MAX_OCCUPANCY_TEXT_LENGTH)

  registry.dispose()
  assert.throws(
    () => registry.inspectWorkspaceOccupancy({ ...base, paths: [] }),
    error => error?.code === 'DISPOSED',
  )
})
