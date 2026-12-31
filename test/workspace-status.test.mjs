import assert from 'node:assert/strict'
import test from 'node:test'
import {
  WORKSPACE_STATUS_DEADLINE_MS,
  WORKSPACE_STATUS_MAX_PATHS,
  WORKSPACE_STATUS_TOOL_NAME,
  WorkspaceStatusInputError,
  inspectWorkspaceStatus,
  scopeRereadHint,
  snapshotScopeFiles,
  validateWorkspaceStatusArgs,
} from '../lib/workspace-status.js'

const CWD = '/work/repo'
const GIT_EXE = '/usr/bin/git'
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'
const GLOBAL_PREFIX = [
  GIT_EXE,
  '--no-pager',
  '--literal-pathspecs',
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.pager=cat',
  '-c', 'color.ui=false',
  '-c', 'color.diff=false',
  '-c', 'protocol.allow=never',
]

function defaultConfine(argv) {
  return {
    argv: ['fake-sandbox', '--', ...argv],
    enforcement: 'full',
    denialSignatures: ['operation not permitted', 'permission denied', 'access is denied'],
    runnerFailureRules: [{ allowedExitCodes: [127], fatalSignatures: ['windows-acl-run:'] }],
  }
}

function commandOf(argv) {
  const start = argv.indexOf(GIT_EXE)
  for (let index = start + 1; index < argv.length; index += 1) {
    if (argv[index] === 'rev-parse' || argv[index] === 'diff' || argv[index] === 'ls-files') return argv[index]
  }
  return 'unknown'
}

function makeHarness(overrides = {}) {
  const cwd = overrides.cwd ?? CWD
  const headerCwd = Object.hasOwn(overrides, 'headerCwd') ? overrides.headerCwd : cwd
  const liveCwd = Object.hasOwn(overrides, 'liveCwd') ? overrides.liveCwd : cwd
  const calls = {
    policy: [],
    confine: [],
    resolve: [],
    spawn: [],
    wdGet: [],
    wdHost: [],
    fs: [],
    terminations: [],
  }
  const files = overrides.files ?? {
    'src/a.js': { type: 'file', size: 12, version: 'v1', mtimeMs: 1700000000000 },
    'dir with space/': { type: 'directory', size: 0, version: 'v2', mtimeMs: 1700000000001 },
    'package.json': { type: 'file', size: 1, version: 'v3', mtimeMs: 1700000000002 },
  }
  const escapes = new Set(overrides.escapes ?? [])
  const fsErrors = overrides.fsErrors ?? {}

  const fsService = {
    async resolve(path, opts = {}) {
      calls.fs.push({ op: 'resolve', path, cwd: opts.cwd, signal: opts.signal })
      const base = opts.cwd ?? cwd
      if (path === '.' || path === base) {
        return { targetKey: 'contained:' + base, displayPath: base }
      }
      if (escapes.has(path)) return { targetKey: 'outside:' + path, displayPath: '/outside/' + path }
      return { targetKey: 'contained:' + base + '/' + path, displayPath: base + '/' + path }
    },
    async contains(parent, child) {
      if (typeof parent?.targetKey !== 'string' || typeof child?.targetKey !== 'string') return false
      return child.targetKey === parent.targetKey || child.targetKey.startsWith(parent.targetKey + '/')
    },
    async lstat(path, opts = {}, signal) {
      calls.fs.push({ op: 'lstat', path, cwd: opts.cwd, signal })
      if (fsErrors[path] !== undefined) {
        const error = new Error('raw fs error secret-token ' + path)
        error.code = fsErrors[path]
        throw error
      }
      const info = files[path]
      return info === undefined ? undefined : { ...info }
    },
  }
  if (overrides.withProcessPath === true) {
    fsService.processPath = target => target?.targetKey ?? ''
  }

  const workingDirectory = overrides.workingDirectory === false ? undefined : {
    get(session) {
      calls.wdGet.push(session)
      if (overrides.liveGetThrows === true) throw new Error('raw wd error secret-token')
      return typeof liveCwd === 'function' ? liveCwd(session) : liveCwd
    },
    host(session) {
      calls.wdHost.push(session)
      return typeof overrides.hostProjection === 'function' ? overrides.hostProjection(session) : overrides.hostProjection
    },
  }

  const session = overrides.session ?? {
    id: 's1',
    header: headerCwd === null ? {} : { cwd: headerCwd },
  }
  const agent = overrides.agent ?? { id: 'agent-1', session, ctx: overrides.agentCtx ?? {} }
  const exec = overrides.exec ?? {
    name: WORKSPACE_STATUS_TOOL_NAME,
    callId: 'call-1',
    agent,
    signal: overrides.signal,
  }

  const responses = {
    'rev-parse': { exitCode: 0, stdout: 'true\n', stderr: '' },
    diff: { exitCode: 0, stdout: 'M\0src/a.js\0A\0new.js\0', stderr: '' },
    'ls-files': { exitCode: 0, stdout: 'tmp/\0other.txt\0', stderr: '' },
    ...(overrides.responses ?? {}),
  }

  function spawnHandle(spec) {
    const command = commandOf(spec.argv)
    const index = calls.spawn.length - 1
    const response = typeof overrides.responseFor === 'function'
      ? overrides.responseFor(command, spec, index)
      : responses[command]
    if (response === undefined) throw new Error('unexpected mocked command ' + command)
    if (response.spawnErrorCode !== undefined) {
      const error = new Error('raw spawn throw secret-token')
      error.code = response.spawnErrorCode
      throw error
    }
    const handle = {
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      control: undefined,
      terminate() { calls.terminations.push(command) },
      waitForExit() { return Promise.resolve(true) },
    }
    if (response.doneReject !== undefined) {
      handle.done = Promise.reject(response.doneReject)
    } else if (response.pending === true) {
      let resolveDone
      const deferred = new Promise(resolve => { resolveDone = resolve })
      if (response.abortResolvesDone === true && spec.signal !== undefined) {
        spec.signal.addEventListener('abort', () => resolveDone({ exitCode: null, signal: 'SIGTERM' }), { once: true })
      }
      handle.done = deferred
    } else {
      handle.done = Promise.resolve({ exitCode: response.exitCode ?? 0, signal: response.signal ?? null })
    }
    if (response.missingCollected !== true) {
      const makeReader = text => ({
        readFrom() {
          return {
            text,
            nextOffset: Buffer.byteLength(text),
            lossy: response.lossy === true,
          }
        },
      })
      handle.collected = {
        stdout: makeReader(response.stdout ?? ''),
        stderr: makeReader(response.stderr ?? ''),
      }
    }
    return handle
  }

  const ctx = {
    fs: fsService,
    sandboxPolicy: {
      resolve(request) {
        calls.policy.push(request)
        if (overrides.policyThrows === true) throw new Error('raw policy error secret-token')
        if (typeof overrides.policyResolve === 'function') return overrides.policyResolve(request)
        return { mode: 'read-only', workspaceRoot: cwd, sessionId: 's1', ...(overrides.policy ?? {}) }
      },
    },
    sandbox: {
      confine(argv, policy, signal) {
        calls.confine.push({ argv: [...argv], policy, signal })
        if (typeof overrides.confine === 'function') return overrides.confine(argv, policy, signal)
        return defaultConfine(argv)
      },
    },
    subprocess: {
      async resolveExecutable(command, env, signal) {
        calls.resolve.push({ command, env, signal })
        if (overrides.resolveError !== undefined) throw overrides.resolveError
        if (typeof overrides.resolveExecutable === 'function') return overrides.resolveExecutable(command, env, signal)
        return GIT_EXE
      },
      spawn(spec) {
        calls.spawn.push(spec)
        return spawnHandle(spec)
      },
    },
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
  }
  for (const name of overrides.omit ?? []) delete ctx[name]

  return { ctx, agent, session, exec, fsService, calls }
}

function localOperations(calls) {
  return calls.confine.map(entry => entry.argv)
}

function assertSanitized(error, secret = 'secret-token') {
  assert.ok(error instanceof WorkspaceStatusInputError)
  assert.equal(error.name, 'WorkspaceStatusInputError')
  assert.equal(error.code, 'INVALID_ARGUMENT')
  assert.equal(error.field, 'paths')
  assert.match(error.message, /^workspace_status:/)
  assert.equal(error.message.includes(secret), false)
  return true
}

test('exports the fixed tool name and accepts only optional literal relative paths', () => {
  assert.equal(WORKSPACE_STATUS_TOOL_NAME, 'slim_auto_workspace_status')
  assert.equal(WORKSPACE_STATUS_MAX_PATHS, 16)
  assert.equal(WORKSPACE_STATUS_DEADLINE_MS, 5000)
  assert.deepEqual(validateWorkspaceStatusArgs(undefined), [])
  assert.deepEqual(validateWorkspaceStatusArgs({}), [])
  assert.deepEqual(validateWorkspaceStatusArgs({ paths: undefined }), [])
  assert.deepEqual(validateWorkspaceStatusArgs({ paths: [] }), [])
  const input = { paths: ['src/a.js', 'dir with space/', 'a.b/c-d_e', 'nested/deep/file.txt'] }
  const result = validateWorkspaceStatusArgs(input)
  assert.deepEqual(result, input.paths)
  assert.notEqual(result, input.paths)
  assert.deepEqual(input.paths, ['src/a.js', 'dir with space/', 'a.b/c-d_e', 'nested/deep/file.txt'])
})

test('rejects malformed arguments, extra options, traversal, unsafe paths and oversize input with sanitized errors', () => {
  const invalidArgs = [
    null,
    [],
    'src/a.js',
    42,
    { command: 'git status' },
    { paths: ['src/a.js'], cwd: '/tmp' },
    { paths: ['src/a.js'], host: 'remote' },
    { paths: ['src/a.js'], shell: 'sh' },
    { paths: ['src/a.js'], extra: true },
    { paths: 'src/a.js' },
    { paths: [42] },
    { paths: [null] },
    { paths: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js', 'src/g.js', 'src/h.js', 'src/i.js', 'src/j.js', 'src/k.js', 'src/l.js', 'src/m.js', 'src/n.js', 'src/o.js', 'src/p.js', 'src/q.js'] },
  ]
  for (const args of invalidArgs) {
    assert.throws(() => validateWorkspaceStatusArgs(args), error => assertSanitized(error))
  }

  const invalidPaths = [
    '',
    ' src/secret-token',
    'src/secret-token ',
    '../secret-token',
    'a/../secret-token',
    'a/./secret-token',
    '.',
    '..',
    'a//secret-token',
    '/etc/secret-token',
    '\\\\server\\share\\secret-token',
    'C:\\secret-token',
    'C:secret-token',
    'src\\secret-token',
    'src/*secret-token',
    'src/secret-token?.js',
    'src/[secret-token].js',
    'src/\u0001secret-token',
    'src/\u0000secret-token',
    ':(exclude)secret-token',
    ':!secret-token',
    ':/secret-token',
    ':^secret-token',
    '--cached',
    '-p',
    'src/file:secret-token',
    'HEAD@{1}',
    'x'.repeat(4097),
  ]
  for (const path of invalidPaths) {
    assert.throws(() => validateWorkspaceStatusArgs({ paths: [path] }), error => {
      assert.equal(error.message.includes('secret-token'), false)
      return assertSanitized(error)
    })
  }
})

test('full read-only enforcement returns staged/untracked observations, occupancy metadata and exact safe argv', async () => {
  const h = makeHarness()
  const requested = ['src/a.js', 'missing.txt', 'dir with space/']
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, requested)

  assert.equal(result.tool, WORKSPACE_STATUS_TOOL_NAME)
  assert.equal(result.scope, 'worktree')
  assert.equal(result.cwd, CWD)
  assert.equal(Object.hasOwn(result, 'cwdReason'), false)
  assert.deepEqual(result.paths, { requested, forwarded: requested, excluded: [] })
  assert.deepEqual(result.occupancy, {
    status: 'ok',
    entries: [
      { path: 'src/a.js', status: 'present', exists: true, type: 'file', size: 12, mtimeMs: 1700000000000 },
      { path: 'missing.txt', status: 'absent', exists: false },
      { path: 'dir with space/', status: 'present', exists: true, type: 'directory', size: 0, mtimeMs: 1700000000001 },
    ],
  })
  assert.deepEqual(result.git, {
    status: 'ok',
    enforcement: 'full',
    pathScope: 'requested',
    staged: {
      status: 'ok',
      entries: [
        { status: 'M', path: 'src/a.js' },
        { status: 'A', path: 'new.js' },
      ],
      truncated: false,
    },
    untracked: {
      status: 'ok',
      paths: ['tmp/', 'other.txt'],
      truncated: false,
    },
    unstaged: { status: 'not_checked', reason: 'racy-index-clean-filter-risk' },
    clean: false,
    truncated: false,
  })

  assert.equal(h.calls.policy.length, 1)
  assert.equal(h.calls.policy[0].session, h.session)
  assert.equal(h.calls.policy[0].mode, 'read-only')
  assert.equal(h.calls.resolve.length, 1)
  assert.equal(h.calls.resolve[0].command, 'git')
  assert.equal(h.calls.resolve[0].env, undefined)
  assert.ok(h.calls.resolve[0].signal instanceof AbortSignal)

  const [revArgv, diffArgv, filesArgv] = localOperations(h.calls)
  assert.equal(h.calls.confine.length, 3)
  assert.deepEqual(revArgv, [...GLOBAL_PREFIX, 'rev-parse', '--is-inside-work-tree'])
  assert.deepEqual(diffArgv, [
    ...GLOBAL_PREFIX,
    'diff', '--cached', '--name-status', '-z',
    '--no-ext-diff', '--no-textconv', '--no-renames',
    '--ignore-submodules=all', '--relative',
    '--', ...requested,
  ])
  assert.deepEqual(filesArgv, [
    ...GLOBAL_PREFIX,
    'ls-files', '--others', '--exclude-standard', '--directory', '-z',
    '--', ...requested,
  ])

  const allTokens = [...revArgv, ...diffArgv, ...filesArgv]
  for (const forbidden of ['status', 'diff-files', '--modified', 'hash-object', 'sh', 'bash', 'cmd']) {
    assert.equal(allTokens.includes(forbidden), false, 'forbidden token ' + forbidden)
  }
  for (const call of h.calls.confine) {
    assert.deepEqual(call.policy, { mode: 'read-only', workspaceRoot: CWD, sessionId: 's1' })
  }
  assert.equal(h.calls.spawn.length, 3)
  for (let index = 0; index < 3; index += 1) {
    const spec = h.calls.spawn[index]
    assert.deepEqual(spec.argv, ['fake-sandbox', '--', ...h.calls.confine[index].argv])
    assert.equal(spec.cwd, CWD)
    assert.equal(spec.stdio.stdin, 'ignore')
    assert.equal(spec.stdio.stdout.maxBytes, 64 * 1024)
    assert.equal(Object.hasOwn(spec.stdio.stdout, 'spill'), false)
    assert.equal(spec.stdio.stderr.maxBytes, 8 * 1024)
    assert.equal(Object.hasOwn(spec.stdio.stderr, 'spill'), false)
    assert.ok(spec.graceMs > 0 && spec.graceMs <= 5000)
    assert.ok(spec.signal instanceof AbortSignal)
    assert.equal(typeof spec.env, 'object')
  }
})

test('requested paths are appended only after -- and omitted paths keep whole-worktree scope', async () => {
  const h = makeHarness()
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.deepEqual(result.paths, { requested: [], forwarded: [], excluded: [] })
  assert.equal(result.git.pathScope, 'worktree')
  const [revArgv, diffArgv, filesArgv] = localOperations(h.calls)
  assert.deepEqual(revArgv, [...GLOBAL_PREFIX, 'rev-parse', '--is-inside-work-tree'])
  assert.deepEqual(diffArgv.slice(-1), ['--'])
  assert.deepEqual(filesArgv.slice(-1), ['--'])
  assert.equal(diffArgv.includes('src/a.js'), false)
  assert.equal(filesArgv.includes('src/a.js'), false)
})

test('ambient Git variables are tombstoned and config, fsmonitor, pager, locks and lazy fetch are suppressed', async () => {
  const secret = 'secret-token-ambient'
  const envKeys = [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_CONFIG_PARAMETERS', 'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS', 'GIT_SSH_COMMAND',
    'GIT_ASKPASS', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_TRACE',
    'GIT_CONFIG_GLOBAL', 'GIT_OPTIONAL_LOCKS', 'GIT_PAGER', 'GIT_CONFIG_COUNT',
  ]
  const previous = new Map()
  for (const key of envKeys) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined)
    process.env[key] = secret + ':' + key
  }
  try {
    const h = makeHarness()
    const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
    const spec = h.calls.spawn[0]
    for (const key of [
      'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_CONFIG_PARAMETERS', 'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS', 'GIT_SSH_COMMAND',
      'GIT_ASKPASS', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_TRACE',
    ]) {
      assert.equal(Object.hasOwn(spec.env, key), true, key + ' tombstone present')
      assert.equal(spec.env[key], undefined, key + ' tombstone removes ambient value')
    }
    assert.equal(spec.env.GIT_CONFIG_GLOBAL, NULL_DEVICE)
    assert.equal(spec.env.GIT_CONFIG_SYSTEM, NULL_DEVICE)
    assert.equal(spec.env.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(spec.env.GIT_CONFIG_COUNT, '0')
    assert.equal(spec.env.GIT_ATTR_NOSYSTEM, '1')
    assert.equal(spec.env.GIT_OPTIONAL_LOCKS, '0')
    assert.equal(spec.env.GIT_NO_LAZY_FETCH, '1')
    assert.equal(spec.env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(spec.env.GIT_LITERAL_PATHSPECS, '1')
    assert.equal(spec.env.GIT_PAGER, 'cat')
    assert.equal(spec.env.GIT_CONFIG_PARAMETERS, undefined)
    assert.equal(JSON.stringify(result).includes(secret), false)
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('partial confinement such as the Windows ACL provider refuses Git, spawns nothing, and still returns cwd plus metadata', async () => {
  const h = makeHarness({
    confine(argv) {
      return {
        argv: ['windows-acl-runner', '--', ...argv],
        enforcement: 'partial',
        denialSignatures: ['access is denied'],
        runnerFailureRules: [],
      }
    },
  })
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, CWD)
  assert.deepEqual(result.paths.forwarded, ['src/a.js'])
  assert.deepEqual(result.occupancy.entries, [
    { path: 'src/a.js', status: 'present', exists: true, type: 'file', size: 12, mtimeMs: 1700000000000 },
  ])
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'sandbox-partial')
  assert.equal(result.git.enforcement, 'partial')
  assert.equal(result.git.pathScope, 'requested')
  assert.equal(result.git.clean, null)
  assert.equal(result.git.truncated, false)
  assert.deepEqual(result.git.staged, { status: 'unavailable', entries: [], truncated: false, reason: 'sandbox-partial' })
  assert.deepEqual(result.git.untracked, { status: 'unavailable', paths: [], truncated: false, reason: 'sandbox-partial' })
  assert.deepEqual(result.git.unstaged, { status: 'not_checked', reason: 'racy-index-clean-filter-risk' })
  assert.equal(h.calls.resolve.length, 1)
  assert.equal(h.calls.confine.length, 1)
  assert.equal(h.calls.spawn.length, 0)
})

test('sandbox unsupported, preparation failure or malformed confined argv fail closed with no retry and no fallback', async () => {
  let h = makeHarness({
    confine() {
      const error = new Error('raw sandbox error secret-token')
      error.code = 'SANDBOX_UNAVAILABLE'
      throw error
    },
  })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'ok')
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'sandbox-unavailable')
  assert.equal(h.calls.confine.length, 1)
  assert.equal(h.calls.spawn.length, 0)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)

  h = makeHarness({
    confine(argv) {
      return { argv: ['bad-runner', ...argv], enforcement: 'partial', denialSignatures: [], runnerFailureRules: [] }
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.reason, 'sandbox-partial')
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({
    confine() {
      return { argv: [], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.reason, 'sandbox-unavailable')
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({
    confine(argv) {
      return { argv: ['short-runner'], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.reason, 'sandbox-unavailable')
  assert.equal(h.calls.spawn.length, 0)
})

test('sandbox denial and runner failure stop without retry and never expose raw stderr', async () => {
  const raw = 'fatal: /private/secret-token permission denied'
  let h = makeHarness({
    responses: { diff: { exitCode: 1, stdout: '', stderr: raw } },
  })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'sandbox-denied')
  assert.equal(h.calls.spawn.length, 2)
  assert.equal(commandOf(h.calls.spawn[0].argv), 'rev-parse')
  assert.equal(commandOf(h.calls.spawn[1].argv), 'diff')
  assert.equal(JSON.stringify(result).includes('secret-token'), false)
  assert.equal(JSON.stringify(result).includes('permission denied'), false)

  h = makeHarness({
    responses: { 'rev-parse': { exitCode: 127, stdout: '', stderr: 'windows-acl-run: secret-token failed' } },
    confine(argv) {
      return {
        argv: ['runner', '--', ...argv],
        enforcement: 'full',
        denialSignatures: [],
        runnerFailureRules: [{ allowedExitCodes: [127], fatalSignatures: ['windows-acl-run:'] }],
      }
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'sandbox-runner-failed')
  assert.equal(h.calls.spawn.length, 1)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)
})

test('managed subprocess failures fail closed, are not retried and hide error text', async () => {
  let h = makeHarness({
    responseFor(command) {
      if (command === 'rev-parse') return { doneReject: new Error('raw spawn rejection secret-token') }
      return undefined
    },
  })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'spawn-failed')
  assert.equal(h.calls.spawn.length, 1)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)

  h = makeHarness({
    responseFor(command) {
      if (command === 'rev-parse') return { spawnErrorCode: 'SUBPROCESS_SPAWN_NOT_FOUND' }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.reason, 'executable-unavailable')
  assert.equal(h.calls.spawn.length, 1)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)

  h = makeHarness({
    resolveError: Object.assign(new Error('raw resolve secret-token'), { code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' }),
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'ok')
  assert.equal(result.git.reason, 'executable-unavailable')
  assert.equal(h.calls.resolve.length, 1)
  assert.equal(h.calls.confine.length, 0)
  assert.equal(h.calls.spawn.length, 0)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)
})

test('missing or mismatched sandbox policy, sandbox service or subprocess service fails closed while returning cwd metadata', async () => {
  let h = makeHarness({ policyResolve: () => ({ mode: 'read-only', workspaceRoot: '/other/repo', sessionId: 's1' }) })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'ok')
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'policy-root-mismatch')
  assert.equal(h.calls.confine.length, 0)
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({ policyThrows: true })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.reason, 'policy-unavailable')
  assert.equal(JSON.stringify(result).includes('secret-token'), false)
  assert.equal(h.calls.spawn.length, 0)

  for (const [name, reason] of [
    ['sandboxPolicy', 'policy-unavailable'],
    ['sandbox', 'sandbox-unavailable'],
    ['subprocess', 'subprocess-unavailable'],
  ]) {
    h = makeHarness({ omit: [name] })
    result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
    assert.equal(result.cwd, CWD, name)
    assert.equal(result.occupancy.status, 'ok', name)
    assert.equal(result.git.status, 'git-unavailable', name)
    assert.equal(result.git.reason, reason, name)
    assert.equal(h.calls.spawn.length, 0, name)
  }
})

test('a more permissive live mode is narrowed to the session-scoped read-only policy, never widened', async () => {
  const h = makeHarness({
    policyResolve: () => ({ mode: 'workspace-write', workspaceRoot: CWD + '/', sessionId: 'session-from-policy' }),
  })
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'ok')
  assert.equal(h.calls.policy[0].mode, 'read-only')
  for (const call of h.calls.confine) {
    assert.deepEqual(call.policy, {
      mode: 'read-only',
      workspaceRoot: CWD + '/',
      sessionId: 'session-from-policy',
    })
  }
})

test('uses the live workingDirectory cwd when present, else the session header, and never process.cwd fallback', async () => {
  let h = makeHarness({ cwd: '/work/live', headerCwd: '/work/old', liveCwd: '/work/live' })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.cwd, '/work/live')
  assert.equal(h.calls.wdGet.length, 1)
  assert.equal(h.calls.wdHost.length, 1)
  assert.equal(h.calls.policy[0].session, h.session)

  h = makeHarness({ workingDirectory: false })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'ok')
  assert.equal(result.git.status, 'ok')
  assert.equal(h.calls.wdGet.length, 0)

  h = makeHarness({ workingDirectory: false, headerCwd: null })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, null)
  assert.equal(result.cwdReason, 'cwd-unavailable')
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'cwd-unavailable')
  assert.equal(result.occupancy.status, 'unavailable')
  assert.deepEqual(result.paths.forwarded, [])
  assert.equal(result.paths.excluded[0].path, 'src/a.js')
  assert.equal(h.calls.policy.length, 0)
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({ workingDirectory: false, headerCwd: 'relative/repo' })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.cwd, null)
  assert.equal(result.cwdReason, 'cwd-invalid')
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness()
  h.agent.ctx = { workingDirectory: h.ctx.workingDirectory }
  delete h.ctx.workingDirectory
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.cwd, CWD)
  assert.equal(result.git.status, 'ok')
})

test('a present but broken live workingDirectory is authoritative and never falls back to a valid header cwd', async () => {
  let h = makeHarness({ headerCwd: CWD, liveCwd: 'relative/live' })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, null)
  assert.equal(result.cwdReason, 'working-directory-invalid')
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'working-directory-invalid')
  assert.deepEqual(result.occupancy.entries, [
    { path: 'src/a.js', status: 'unavailable', exists: null, reason: 'cwd-unverified' },
  ])
  assert.equal(h.calls.policy.length, 0)
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({ headerCwd: CWD, liveGetThrows: true })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.cwd, null)
  assert.equal(result.cwdReason, 'working-directory-unavailable')
  assert.equal(JSON.stringify(result).includes('secret-token'), false)
  assert.equal(h.calls.spawn.length, 0)
})

test('refuses remote exec hosts and committed remote projections rather than falling back to local', async () => {
  let h = makeHarness()
  h.exec.host = { id: 'remote-1' }
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, null)
  assert.equal(result.cwdReason, 'remote-host')
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'remote-host')
  assert.deepEqual(result.paths, {
    requested: ['src/a.js'],
    forwarded: [],
    excluded: [{ path: 'src/a.js', reason: 'cwd-unverified' }],
  })
  assert.deepEqual(result.occupancy.entries, [
    { path: 'src/a.js', status: 'unavailable', exists: null, reason: 'cwd-unverified' },
  ])
  assert.equal(h.calls.fs.length, 0)
  assert.equal(h.calls.policy.length, 0)
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness()
  h.exec.parent = { host: { id: 'remote-parent' } }
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.cwd, null)
  assert.equal(result.cwdReason, 'remote-host')
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({ hostProjection: { id: 'remote-1', cwd: '/remote/work' } })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, null)
  assert.equal(result.cwdReason, 'remote-projection')
  assert.equal(result.git.reason, 'remote-projection')
  assert.equal(result.occupancy.status, 'unavailable')
  assert.equal(h.calls.fs.length, 0)
  assert.equal(h.calls.policy.length, 0)
  assert.equal(h.calls.spawn.length, 0)
})

test('requested paths that physically escape cwd are excluded from Git argv but still reported as unverified', async () => {
  const h = makeHarness({ escapes: ['link/secret'] })
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js', 'link/secret'])
  assert.deepEqual(result.paths, {
    requested: ['src/a.js', 'link/secret'],
    forwarded: ['src/a.js'],
    excluded: [{ path: 'link/secret', reason: 'outside_workspace' }],
  })
  assert.deepEqual(result.occupancy, {
    status: 'partial',
    reason: 'some-paths-unverified',
    entries: [
      { path: 'src/a.js', status: 'present', exists: true, type: 'file', size: 12, mtimeMs: 1700000000000 },
      { path: 'link/secret', status: 'outside_workspace', exists: null },
    ],
  })
  assert.equal(result.git.status, 'ok')
  assert.equal(h.calls.confine.length, 3)
  const [diffArgv, filesArgv] = [localOperations(h.calls)[1], localOperations(h.calls)[2]]
  assert.equal(diffArgv.slice(-2).join('|'), '--|src/a.js')
  assert.equal(filesArgv.slice(-2).join('|'), '--|src/a.js')
  for (const argv of localOperations(h.calls)) assert.equal(argv.includes('link/secret'), false)
})

test('all-requested-paths excluded, missing fs and fs metadata errors are honest and never run Git', async () => {
  let h = makeHarness({ escapes: ['link/secret'] })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['link/secret'])
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'unavailable')
  assert.equal(result.occupancy.reason, 'paths-unverified')
  assert.deepEqual(result.occupancy.entries, [{ path: 'link/secret', status: 'outside_workspace', exists: null }])
  assert.deepEqual(result.paths, {
    requested: ['link/secret'],
    forwarded: [],
    excluded: [{ path: 'link/secret', reason: 'outside_workspace' }],
  })
  assert.equal(result.git.status, 'incomplete')
  assert.equal(result.git.reason, 'no-verified-workspace-paths')
  assert.equal(result.git.pathScope, 'none')
  assert.equal(result.git.clean, null)
  assert.equal(h.calls.policy.length, 0)
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({ omit: ['fs'] })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'unavailable')
  assert.equal(result.occupancy.reason, 'fs-unavailable')
  assert.deepEqual(result.occupancy.entries, [
    { path: 'src/a.js', status: 'unavailable', exists: null, reason: 'fs-unavailable' },
  ])
  assert.equal(result.git.status, 'incomplete')
  assert.equal(result.git.reason, 'fs-unavailable')
  assert.equal(h.calls.spawn.length, 0)

  h = makeHarness({ fsErrors: { 'locked.txt': 'FS_PERMISSION_DENIED' } })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['locked.txt', 'src/a.js'])
  assert.equal(result.occupancy.status, 'partial')
  assert.deepEqual(result.occupancy.entries[0], {
    path: 'locked.txt', status: 'error', exists: null, reason: 'permission-denied',
  })
  assert.deepEqual(result.paths.forwarded, ['src/a.js'])
  assert.deepEqual(result.paths.excluded, [{ path: 'locked.txt', reason: 'permission-denied' }])
  assert.equal(result.git.status, 'ok')
  assert.equal(JSON.stringify(result).includes('raw fs error'), false)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)
})

test('occupancy uses only trusted host fs metadata and leaves host-absent mtime absent', async () => {
  const h = makeHarness({
    files: { 'package.json': { type: 'file', size: 5, version: 'opaque-version' } },
    withProcessPath: true,
  })
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['package.json'])
  assert.deepEqual(result.occupancy.entries, [
    { path: 'package.json', status: 'present', exists: true, type: 'file', size: 5 },
  ])
  assert.equal(Object.hasOwn(result.occupancy.entries[0], 'mtimeMs'), false)
  assert.equal(JSON.stringify(result).includes('opaque-version'), false)
})

test('lossy stdout marks only its section truncated and never yields a clean claim', async () => {
  let h = makeHarness({
    responses: {
      diff: { exitCode: 0, stdout: 'M\0src/a.js\0', stderr: '', lossy: true },
      'ls-files': { exitCode: 0, stdout: '', stderr: '' },
    },
  })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'incomplete')
  assert.equal(result.git.reason, 'partial-observation')
  assert.equal(result.git.clean, null)
  assert.equal(result.git.truncated, true)
  assert.deepEqual(result.git.staged, {
    status: 'truncated', entries: [], truncated: true, reason: 'output-truncated',
  })
  assert.equal(result.git.untracked.status, 'ok')

  h = makeHarness({
    responses: {
      diff: { exitCode: 0, stdout: '', stderr: '' },
      'ls-files': { exitCode: 0, stdout: 'tmp/\0', stderr: '', lossy: true },
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'incomplete')
  assert.equal(result.git.clean, null)
  assert.equal(result.git.truncated, true)
  assert.deepEqual(result.git.untracked, {
    status: 'truncated', paths: [], truncated: true, reason: 'output-truncated',
  })
  assert.equal(result.git.staged.status, 'ok')
})

test('entry-limit truncation keeps bounded entries and flags the section', async () => {
  const many = 'M\0a\0'.repeat(2050)
  const h = makeHarness({
    responses: {
      diff: { exitCode: 0, stdout: many, stderr: '' },
      'ls-files': { exitCode: 0, stdout: '', stderr: '' },
    },
  })
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'incomplete')
  assert.equal(result.git.staged.status, 'truncated')
  assert.equal(result.git.staged.truncated, true)
  assert.equal(result.git.staged.reason, 'entry-limit')
  assert.equal(result.git.staged.entries.length, 2048)
  assert.equal(result.git.clean, false)
})

test('malformed or unsafe Git output is rejected honestly and never copied into the result', async () => {
  const cases = [
    {
      response: { diff: { exitCode: 0, stdout: 'M\0src/a.js' } },
      section: 'staged',
      reason: 'unexpected-output',
    },
    {
      response: { diff: { exitCode: 0, stdout: 'R100\0old\0new\0' } },
      section: 'staged',
      reason: 'unexpected-output',
    },
    {
      response: { diff: { exitCode: 0, stdout: 'M\0../escape-token\0' } },
      section: 'staged',
      reason: 'unsafe-output',
    },
    {
      response: { diff: { exitCode: 0, stdout: '' }, 'ls-files': { exitCode: 0, stdout: '\0bad\0' } },
      section: 'untracked',
      reason: 'unsafe-output',
    },
  ]
  for (const entry of cases) {
    const h = makeHarness({ responses: entry.response })
    const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
    assert.equal(result.git.status, 'incomplete')
    assert.equal(result.git[entry.section].status, 'unavailable')
    assert.equal(result.git[entry.section].reason, entry.reason)
    assert.equal(JSON.stringify(result).includes('escape-token'), false)
    assert.equal(JSON.stringify(result).includes('old'), false)
  }
})

test('non-repository and unexpected rev-parse failures are separable and sanitized', async () => {
  let h = makeHarness({ responses: { 'rev-parse': { exitCode: 0, stdout: 'false\n', stderr: '' } } })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'])
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'ok')
  assert.equal(result.git.status, 'not_repository')
  assert.equal(result.git.reason, 'outside-worktree')
  assert.equal(result.git.clean, null)
  assert.equal(result.git.staged.status, 'unavailable')
  assert.equal(result.git.staged.reason, 'not-a-repository')
  assert.equal(result.git.untracked.reason, 'not-a-repository')
  assert.equal(h.calls.spawn.length, 1)

  h = makeHarness({
    responses: {
      'rev-parse': { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any parent): /secret-token' },
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'not_repository')
  assert.equal(result.git.reason, 'not-a-repository')
  assert.equal(h.calls.spawn.length, 1)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)

  h = makeHarness({
    responses: {
      'rev-parse': { exitCode: 128, stdout: '', stderr: 'fatal: bad object /secret-token' },
    },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'rev-parse-failed')
  assert.equal(h.calls.spawn.length, 1)
  assert.equal(JSON.stringify(result).includes('secret-token'), false)

  h = makeHarness({
    responses: { 'rev-parse': { exitCode: 0, stdout: 'maybe\n', stderr: '' } },
  })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'unexpected-output')
  assert.equal(h.calls.spawn.length, 1)
})

test('missing output readers fails closed without exposing provider messages', async () => {
  const h = makeHarness({
    responseFor(command) {
      if (command === 'rev-parse') return { exitCode: 0, stdout: 'true\n', missingCollected: true }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'output-unavailable')
  assert.equal(h.calls.spawn.length, 1)
})

test('deadline cancellation terminates the managed child, returns timeout promptly and keeps verified cwd/metadata', async () => {
  const h = makeHarness({
    responseFor() {
      return { pending: true, abortResolvesDone: true, stdout: '', stderr: '' }
    },
  })
  const started = Date.now()
  const result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['src/a.js'], { deadlineMs: 30 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2000, 'elapsed ' + elapsed)
  assert.equal(result.cwd, CWD)
  assert.equal(result.occupancy.status, 'ok')
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'timeout')
  assert.equal(h.calls.spawn.length, 1)
  assert.equal(h.calls.spawn[0].signal.aborted, true)
  assert.ok(h.calls.terminations.includes('rev-parse'))
})

test('caller cancellation is distinct from timeout and a pre-aborted call starts no subprocess', async () => {
  const controller = new AbortController()
  let h = makeHarness({
    signal: controller.signal,
    responseFor() {
      controller.abort()
      return { pending: true, abortResolvesDone: true, stdout: '', stderr: '' }
    },
  })
  let result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.cwd, CWD)
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'cancelled')
  assert.equal(h.calls.spawn.length, 1)
  assert.equal(h.calls.spawn[0].signal.aborted, true)

  const pre = new AbortController()
  pre.abort()
  h = makeHarness({ signal: pre.signal })
  result = await inspectWorkspaceStatus(h.ctx, h.agent, h.exec, [])
  assert.equal(result.cwd, CWD)
  assert.equal(result.git.status, 'git-unavailable')
  assert.equal(result.git.reason, 'cancelled')
  assert.equal(h.calls.spawn.length, 0)
  assert.equal(h.calls.confine.length, 0)
})

test('inspectWorkspaceStatus revalidates paths before any work and rejects unsafely supplied paths', async () => {
  const h = makeHarness()
  await assert.rejects(
    () => inspectWorkspaceStatus(h.ctx, h.agent, h.exec, ['--cached']),
    error => assertSanitized(error),
  )
  await assert.rejects(
    () => inspectWorkspaceStatus(h.ctx, h.agent, h.exec, new Array(17).fill('src/a.js')),
    error => assertSanitized(error),
  )
  await assert.rejects(
    () => inspectWorkspaceStatus(h.ctx, h.agent, h.exec, '../secret-token'),
    error => assertSanitized(error),
  )
  assert.equal(h.calls.fs.length, 0)
  assert.equal(h.calls.policy.length, 0)
  assert.equal(h.calls.spawn.length, 0)
})

test('scope hints compare contents only within the new scope, not versions or Git status', async () => {
  const file = { type: 'file', size: 3, version: 'v1' }
  const files = { src: { type: 'directory' }, 'src/a': file, same: file, gone: file, prior: file }
  const { ctx, agent, calls } = makeHarness({ files })
  let content = 'abc'
  ctx.fs.readBytes = async target => Buffer.from(target.displayPath === CWD + '/src/a' ? content : 'abc')
  const snap = paths => snapshotScopeFiles(ctx, agent, paths)
  const paths = ['src/a', 'same', 'gone', 'new"file', 'missing']
  const before = await snap([...paths, 'prior'])
  files.same = { ...file, version: 'v2' }
  assert.equal(scopeRereadHint(before, await snap(paths)), '')
  delete files.gone
  files['new"file'] = file
  content = 'xyz'
  const after = await snap([...paths, 'extra', 'extra'])
  const hint = scopeRereadHint(before, after)
  assert.match(hint, /^\n.*reread/)
  assert.ok(hint.endsWith('modified "src/a", deleted "gone", added "new\\"file", unknown "extra"'))
  assert.doesNotMatch(hint, /prior|abc|xyz|[a-f0-9]{64}/)
  assert.equal(scopeRereadHint(before, await snap([])), '')
  assert.equal(scopeRereadHint(before, undefined), '')
  assert.match(scopeRereadHint(undefined, after), /unknown "src\/a", unknown "same", unknown "gone"/)
  assert.equal(calls.resolve.length + calls.spawn.length + calls.policy.length, 0)
})

test('scope snapshots compare Windows separators and verified absolute paths under the same relative name', async () => {
  const files = { src: { type: 'directory' }, 'src/a.js': { type: 'file', size: 1, version: 'v1' } }
  for (const cwd of ['C:\\work\\repo', CWD]) {
    const { ctx, agent, calls } = makeHarness({ cwd, files })
    let value = 1
    ctx.fs.readBytes = async () => Uint8Array.of(value)
    const snap = path => snapshotScopeFiles(ctx, agent, [path])
    const before = await snap(cwd === CWD ? 'src/a.js' : 'src\\a.js')
    assert.equal(scopeRereadHint(before, await snap('src/a.js')), '')
    value++
    const after = await snap(cwd === CWD ? '/work/repo/src/a.js' : 'c:\\work\\repo\\src/a.js')
    assert.match(scopeRereadHint(before, after), /\nmodified "src\/a\.js"$/)
    assert.ok(calls.fs.every(call => ['.', 'src', 'src/a.js'].includes(call.path) && call.cwd === cwd))
  }
})

test('ambiguous paths share one anonymous unknown without file access or guessing a missing cwd', async () => {
  const cwd = 'C:\\work\\repo'
  for (const [options, paths] of [
    [{ cwd }, ['D:\\work\\repo\\bad', 'C:bad', '\\\\host\\share\\bad', 'C:\\work\\repo2\\bad', '\\bad',
      'C:/work/repo/../repo/bad', 'src\\..\\bad', 'src\\bad:stream', 'src\\bad\nline', 'src\\<bad>']],
    [{}, ['src\\bad', '/work/repo/../repo/bad', '/work/repo2/bad', '//host/share/bad']],
    [{ cwd, omit: ['fs'] }, ['src\\bad', 'C:/work/repo/bad']],
  ]) {
    const { ctx, agent, fsService, calls } = makeHarness(options)
    fsService.readBytes = async () => Buffer.alloc(0)
    const result = await snapshotScopeFiles(ctx, agent, paths)
    assert.match(scopeRereadHint(result, result), /^\n.*reread.*\nunknown \(paths omitted\)$/)
    assert.deepEqual(calls.fs, [])
    if (options.omit) assert.deepEqual(calls.wdGet, [])
  }
})

test('scope snapshots reject unsafe text, links, escapes and unverified entries without reading through them', async () => {
  const file = { type: 'file', size: 1, version: 'v1' }
  const files = {
    link: { type: 'symlink' }, 'link/sub': file, dir: { type: 'directory' }, pipe: { type: 'other' },
    outside: file, unversioned: { ...file, version: '' }, race: { ...file }, denied: file, short: file,
  }
  const { ctx, agent, calls } = makeHarness({ files, escapes: ['outside'], fsErrors: { locked: 'FS_PERMISSION_DENIED' } })
  const reads = []
  ctx.fs.readBytes = async target => {
    const path = target.displayPath.slice(CWD.length + 1)
    reads.push(path)
    if (path === 'denied') throw new Error('secret-token')
    if (path === 'race') files.race.version = 'v2'
    return Buffer.alloc(path === 'short' ? 0 : 1)
  }
  const unsafe = ['../bad', '/root', 'C:\\root', 'a//b', '*.js', 'x\ny', 'x\u2028y', 'x\u202ey', '~/private', '<tag>', 'dir/', 'a'.repeat(4097)]
  assert.match(scopeRereadHint(null, await snapshotScopeFiles(ctx, agent, unsafe)), /^\n.*reread.*\nunknown \(paths omitted\)$/)
  assert.deepEqual(calls.fs, [])
  const paths = [...Object.keys(files), 'locked']
  const snapshot = await snapshotScopeFiles(ctx, agent, paths)
  const hint = scopeRereadHint(snapshot, snapshot)
  assert.match(hint, /\nunknown "unversioned", unknown "race", unknown "denied", unknown "short", unknown "locked", unknown \(paths omitted\)$/)
  assert.doesNotMatch(hint, /secret-token|link|outside/)
  assert.deepEqual(reads, ['race', 'denied', 'short'])
  assert.ok(!calls.fs.some(call => call.path === 'link/sub' || (call.op === 'lstat' && call.path === 'outside')))
})

test('scope snapshots fail closed for missing services, remote cwd, cancellation and a different workspace', async () => {
  const snap = (h, signal) => snapshotScopeFiles(h.ctx, h.agent, ['a'], signal)
  for (const options of [{ workingDirectory: false }, { hostProjection: 'remote' }, { hostProjection() { throw new Error() } },
    { cwd: '\\\\server\\share' }, { liveGetThrows: true }, { omit: ['fs'] }, { remote: true },
    ...['readBytes', 'resolve', 'lstat', 'contains', 'host'].map(missing => ({ missing }))]) {
    const h = makeHarness(options)
    h.fsService.readBytes = async () => Buffer.alloc(0)
    if (options.remote) h.agent.host = 'remote'
    if (options.missing === 'host') delete h.ctx.workingDirectory.host
    else if (options.missing) delete h.fsService[options.missing]
    const result = await snap(h)
    assert.match(scopeRereadHint(result, result), /unknown "a"/)
    assert.deepEqual(h.calls.fs, [])
    if (!options.cwd && !options.liveGetThrows) assert.deepEqual(h.calls.wdGet, [])
  }
  const h = makeHarness()
  h.fsService.readBytes = async () => Buffer.alloc(0)
  const cancelled = await snap(h, AbortSignal.abort())
  assert.deepEqual(h.calls.fs, [])
  const before = await snap(h)
  h.ctx.workingDirectory.get = () => '/other'
  assert.match(scopeRereadHint(before, await snap(h)), /unknown "a"/)
  assert.match(scopeRereadHint(cancelled, before), /unknown "a"/)
  h.fsService.resolve = async path => ({ targetKey: path === '.' ? 'root' : 1 })
  h.fsService.contains = () => true
  const invalid = await snap(h)
  assert.match(scopeRereadHint(invalid, invalid), /\nunknown \(paths omitted\)$/)
})

test('scope snapshots bound path count, individual reads and aggregate byte costs', async () => {
  const size = 256 * 1024
  const file = { type: 'file', size, version: 'v1' }
  const paths = Array.from({ length: 17 }, (_, i) => `item-${i}`)
  const files = Object.fromEntries(paths.map(path => [path, file]))
  let tailReads = 0
  Object.defineProperty(paths, 16, { get() { tailReads++; return 'item-16' } })
  files['item-0'] = { ...file, size: size + 1 }
  const { ctx, agent, calls } = makeHarness({ files })
  const limits = []
  ctx.fs.readBytes = async (target, signal, maxBytes) => {
    limits.push(maxBytes)
    return Buffer.alloc(size)
  }
  const result = await snapshotScopeFiles(ctx, agent, paths)
  assert.deepEqual(limits, [size, size, size, size])
  const hint = scopeRereadHint(result, result)
  assert.match(hint, /unknown "item-0", unknown "item-5"/)
  assert.match(hint, /unknown "item-15", unknown \(paths omitted\)$/)
  assert.equal(tailReads, 0)
  assert.doesNotMatch(hint, /item-16/)
  assert.ok(!calls.fs.some(call => call.path === 'item-16'))
  const long = await snapshotScopeFiles(ctx, agent, ['a'.repeat(3000), 'b'.repeat(3000), 'c'])
  assert.match(scopeRereadHint(null, long), /unknown "a{3000}", unknown \(path omitted\), unknown "c"$/)
})

test('one scope deadline and caller abort both release a non-cooperative host read', { timeout: 3000 }, async () => {
  for (const cancel of [true, false]) {
    const { ctx, agent, calls } = makeHarness()
    const caller = new AbortController()
    let received
    ctx.fs.readBytes = (target, signal) => {
      received = signal
      if (cancel) caller.abort()
      return new Promise(() => {})
    }
    const result = await snapshotScopeFiles(ctx, agent, ['package.json', 'remaining'], caller.signal)
    assert.equal(received.aborted, true)
    assert.match(scopeRereadHint(result, result), /unknown "package.json", unknown "remaining"/)
    assert.ok(!calls.fs.some(call => call.path === 'remaining'))
  }
})
