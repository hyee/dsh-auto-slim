import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAIN_SELF_WORK_TOOL_NAMES,
  NATIVE_DELEGATION_TOOL_NAMES,
  PTC_TRANSPORT_TOOL_NAMES,
  createDelegationGate,
  isExplicitCouncilRequest,
  userTextOf,
  userTurnTextOf,
} from '../lib/delegation-gate.js'
import { defaultConfig } from '../lib/normalize-config.js'
import {
  PATH_WRITE_TOOL_NAMES,
  SHELL_TOOL_NAMES,
} from '../lib/tool-names.js'

function makePtcExec(session, options = {}) {
  const visible = options.visible ?? [{ name: 'run_code' }]
  const bindings = options.bindings ?? [
    { name: 'read' },
    { name: 'bash' },
    { name: 'slim_auto_council' },
    { name: 'slim_auto_orchestrator' },
  ]
  const agent = { session }
  const root = {
    get: name => (name === 'run_code' ? { name: 'run_code' } : undefined),
    getAll: () => visible,
  }
  if (options.useRegistrations !== true) root.bindings = () => bindings
  const tools = {
    getAll: scope => (scope === agent ? visible : undefined),
  }
  if (options.selectBaseRoot !== false) {
    tools.selectBaseRoot = scope => (scope === agent ? root : undefined)
  }
  if (options.useRegistrations === true) {
    tools.registrations = { getAll: scope => (scope === agent ? bindings : undefined) }
  }
  agent.ctx = options.viaGet === true
    ? { get: name => (name === 'tools' ? tools : undefined) }
    : { tools }
  return { agent, name: 'run_code' }
}

test('natural language requests, style instructions and discussion never impose a council-first lock', () => {
  for (const text of [
    '启动议会，从性能，重构和缺陷三方面分析这个工作区的代码',
    '请用议会分析一下',
    '请马上启动议会评审这次改动',
    '召开议会，讨论方案',
    '请召开一次议会评审',
    '请使用这个议会讨论设计',
    '启动议会后不要运行测试',
    'Please start a council review without running tests',
    '议会评审这个 PR',
    'Please start a council review of this repo',
    'Can you convene a council to review the design?',
    'Use council style for this paragraph.',
    '用议会的方式改写这段话',
    '为什么没启动议会？',
    '议会的结果怎么样？',
    '议会没启动',
    '给我讲讲 council 是什么',
    '不要启动议会',
    '运行测试，不要启动议会',
    '启动任务，但不用议会',
    'Run tests without council',
    'Run tests without the council',
    "Run tests, don't start a council review",
    'Run tests; never convene a council',
    'I read the council notes yesterday.',
    "Don't start a council review",
    "Please don't start a council review",
    '可以解释一下启动议会是什么意思吗',
    '修复这个工作区的缺陷',
    '',
  ]) {
    assert.equal(isExplicitCouncilRequest(text), false, text)
  }
  assert.equal(isExplicitCouncilRequest(undefined), false)
})

test('slash council is only a leading slash command with a valid boundary', () => {
  for (const text of [
    '/council 评审这个工作区的门控改动',
    '  /council 评审这个 PR',
    '\n\t/COUNCIL: review the PR',
    '/council',
    '/council?',
    '/council！',
    '/council。',
    '／council 评审',
    '/council\n评审这个工作区',
    '/council（评审）',
  ]) {
    assert.equal(isExplicitCouncilRequest(text), true, text)
  }
  for (const text of [
    '请不要调用 /council 评审代码',
    '为什么没执行 /council 呢？',
    '请说明 /council 命令怎么用',
    '“/council 评审这个 PR”',
    '`/council` is a command',
    '> /council review the PR',
    'Discuss this:\n/council review the PR',
    '/councilx 不是命令',
    '/council-review',
    '/council_2',
    '/council/README.md 不存在',
  ]) {
    assert.equal(isExplicitCouncilRequest(text), false, text)
  }
})

test('userTextOf accepts only genuine plain-text user turns', () => {
  const source = { kind: 'user', rpcId: 'r1' }
  assert.equal(userTextOf({ role: 'user', source, content: [{ type: 'text', text: 'hello' }, { type: 'image' }] }), 'hello')
  assert.equal(userTextOf({ role: 'user', source, content: [{ type: 'text', text: '' }] }), '')
  assert.equal(userTextOf({ role: 'user', source, content: [{ type: 'image' }] }), undefined)
  assert.equal(userTextOf({ role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: '/council' }] }), undefined)
  assert.equal(userTextOf({ role: 'assistant', source, content: [{ type: 'text', text: 'x' }] }), undefined)
  assert.equal(userTextOf(null), undefined)
})

test('userTurnTextOf distinguishes a genuine image-only turn from synthetic input', () => {
  const source = { kind: 'user', rpcId: 'r1' }
  assert.equal(userTurnTextOf({ role: 'user', source, content: [{ type: 'image' }] }), '')
  assert.equal(userTurnTextOf({ role: 'user', source, content: [] }), '')
  assert.equal(userTurnTextOf({ role: 'user', source, content: [{ type: 'text', text: 'hello' }] }), 'hello')
  for (const message of [
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'image' }] },
    { role: 'user', source: { kind: 'tool-result' }, content: [{ type: 'image' }] },
    { role: 'assistant', source, content: [{ type: 'image' }] },
    { role: 'user', source, content: 'not-an-array' },
    null,
  ]) {
    assert.equal(userTurnTextOf(message), undefined)
  }
})

test('an empty real user turn resets both prior delegation unlock and council intent', () => {
  const session = { id: 'session-image-only' }
  const config = { ...defaultConfig(), delegationStrategy: 'aggressive' }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    councilOwnershipOf: () => ({ route: 'native', state: 'own', registered: true }),
  })
  const exec = name => ({ agent: { session }, name })
  gate.observeUserMessage(session, 'complete the earlier task')
  gate.noteDelegationResult(session, { status: 'completed' })
  assert.equal(gate.check(exec('bash')), undefined, 'the text turn was unlocked')
  gate.observeUserMessage(session, userTurnTextOf({ role: 'user', source: { kind: 'user' }, content: [{ type: 'image' }] }))
  assert.match(gate.check(exec('bash')), /user turn has no completed .*delegation yet/, 'an image-only turn does not inherit an old handoff')

  gate.observeUserMessage(session, '/council review the earlier change')
  assert.match(gate.check(exec('read')), /slim_auto_council/, 'the council lock was pending')
  gate.observeUserMessage(session, '')
  assert.equal(gate.check(exec('read')), undefined, 'an image-only turn does not inherit a pending council request')
  assert.match(gate.check(exec('bash')), /user turn has no completed .*delegation yet/, 'aggressive gating resets for the new image-only turn')
})

test('delegation gate resets per turn and only accepts completed or accepted delegations', () => {
  const session = { id: 'session-main' }
  const config = { ...defaultConfig(), delegationStrategy: 'aggressive' }
  const surface = { toolRegistered: true, councilRegistered: true, dead: false }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => surface,
  })
  const exec = (name) => ({ agent: { session }, name })
  assert.equal(gate.check(exec('bash')), undefined, 'no gate without an observed user turn')

  gate.observeUserMessage(session, '先处理 top 5，并自动更新插件和 commit')
  assert.match(gate.check(exec('run_code')), /slim_auto_orchestrator/, 'an unconfirmed run_code is a self-executing code tool')
  assert.match(gate.check(exec('bash')), /slim_auto_orchestrator/)
  assert.match(gate.check(exec('edit')), /slim_auto_orchestrator/)
  assert.equal(gate.check(exec('read')), undefined)
  assert.match(gate.check(exec('subagent')), /slim_auto_orchestrator/)
  assert.equal(gate.check(exec('slim_auto_orchestrator')), undefined)

  gate.noteDelegationResult(session, { status: 'failed', code: 'CHILD_ERROR' })
  assert.match(gate.check(exec('bash')), /slim_auto_orchestrator/)
  gate.noteDelegationResult(session, { status: 'aborted' })
  assert.match(gate.check(exec('bash')), /slim_auto_orchestrator/)
  gate.noteDelegationResult(session, { status: 'accepted' })
  assert.equal(gate.check(exec('bash')), undefined)
  assert.equal(gate.check(exec('run_code')), undefined, 'an accepted delegation also unlocks run_code')

  gate.observeUserMessage(session, '再处理下一个问题')
  assert.match(gate.check(exec('bash')), /slim_auto_orchestrator/, 'a new user turn requires its own delegation')
  assert.match(gate.check(exec('run_code')), /slim_auto_orchestrator/, 'run_code is gated again in the new turn')
  assert.ok(MAIN_SELF_WORK_TOOL_NAMES.includes('bash'))
  assert.ok(NATIVE_DELEGATION_TOOL_NAMES.includes('subagent'))
})

test('same-turn strategy changes use current policy and preserve only successful handoffs', () => {
  const session = { id: 'session-live-policy' }
  let config = defaultConfig()
  let configReads = 0
  const gate = createDelegationGate({
    effectiveConfigFor: () => { configReads += 1; return config },
    surfaceOf: () => ({ toolRegistered: true }),
  })
  const exec = name => ({ agent: { session }, name })
  gate.observeUserMessage(session, 'fix the issue')
  assert.equal(gate.check(exec('slim_auto_task_status')), undefined)
  assert.equal(configReads, 0, 'ordinary queries need no policy lookup')
  assert.equal(gate.check(exec('bash')), undefined)
  gate.noteDelegationResult(session, { status: 'failed' })
  config = { ...config, delegationStrategy: 'aggressive' }
  assert.match(gate.check(exec('bash')), /aggressive delegation is active/)
  assert.match(gate.check(exec('subagent')), /aggressive delegation is active/)
  config.delegationStrategy = 'balanced'
  assert.equal(gate.check(exec('bash')), undefined)
  config = { ...config, enabled: false, delegationStrategy: 'aggressive' }
  assert.equal(gate.check(exec('bash')), undefined)
  config.enabled = true
  assert.match(gate.check(exec('bash')), /aggressive delegation is active/)
  for (const role of Object.values(config.schemes[0].specialists)) role.enabled = false
  assert.equal(gate.check(exec('bash')), undefined)
  config.schemes[0].specialists.fixer.enabled = true
  assert.match(gate.check(exec('bash')), /aggressive delegation is active/)

  for (const status of ['accepted', 'completed']) {
    config.delegationStrategy = 'conservative'
    gate.observeUserMessage(session, 'delegate this change')
    gate.noteDelegationResult(session, { status })
    config.delegationStrategy = 'aggressive'
    assert.equal(gate.check(exec('bash')), undefined, status)
    gate.observeUserMessage(session, 'next change')
    assert.match(gate.check(exec('bash')), /aggressive delegation is active/)
  }
})

test('only a leading /council locks other tools until the verified council tool starts', () => {
  const session = { id: 'session-main' }
  const config = { enabled: true, delegationStrategy: 'balanced', council: { enabled: true } }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    councilOwnershipOf: () => ({ route: 'native', state: 'own', registered: true }),
  })
  const exec = (name) => ({ agent: { session }, name })
  gate.observeUserMessage(session, '  /council 分析这个工作区')
  assert.match(gate.check(exec('run_code')), /slim_auto_council/, 'an unconfirmed run_code must not bypass the council lock')
  const ptc = makePtcExec(session)
  assert.equal(gate.check(ptc), undefined, 'a confirmed PTC outer transport stays reachable')
  assert.match(gate.check({ ...ptc, name: 'bash' }), /slim_auto_council/, 'inner PTC bindings are checked by their real name')
  assert.equal(gate.check({ ...ptc, name: 'slim_auto_council' }), undefined)
  assert.match(gate.check(exec('bash')), /slim_auto_council/)
  assert.match(gate.check(exec('read')), /slim_auto_council/)
  config.enabled = false
  assert.equal(gate.check(exec('read')), undefined)
  config.enabled = true
  gate.noteDelegationResult(session, { status: 'accepted' })
  assert.match(gate.check(exec('read')), /slim_auto_council/, 'a handoff cannot satisfy the council request')
  assert.equal(gate.check(exec('slim_auto_council')), undefined)
  gate.noteCouncilStarted(session)
  assert.equal(gate.check(exec('bash')), undefined)

  for (const text of ['启动议会，分析这个工作区', 'Please start a council review.',
    'Use council style for this paragraph.', '用议会的方式改写这段话', '“/council”',
    '为什么没启动议会？', '运行测试，不要启动议会', '用这个分支修复议会统计',
    'Run tests without council', 'Use this branch to fix council stats']) {
    gate.observeUserMessage(session, text)
    assert.equal(gate.check(exec('bash')), undefined, text)
  }
})

test('only a confirmed PTC-only root may send run_code through the gates', () => {
  const session = { id: 'session-main' }
  const config = { ...defaultConfig(), delegationStrategy: 'aggressive' }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
  })
  gate.observeUserMessage(session, '修复工作区的门控缺陷')

  const unconfirmed = [
    { agent: { session }, name: 'run_code' },
    { agent: { session, ctx: {} }, name: 'run_code' },
    makePtcExec(session, { visible: [{ name: 'run_code' }, { name: 'read' }] }),
    makePtcExec(session, { visible: [] }),
    makePtcExec(session, { selectBaseRoot: false }),
    makePtcExec(session, { useRegistrations: true, bindings: 'not-an-array' }),
    makePtcExec(session, { bindings: [{ name: 'run_code' }] }),
    makePtcExec(session, { bindings: [{ name: 'read' }, { name: 'read' }] }),
    makePtcExec(session, { bindings: [{ name: 'read' }, { name: '' }] }),
    makePtcExec(session, { bindings: 'not-an-array' }),
  ]
  for (const exec of unconfirmed) {
    assert.match(gate.check(exec), /slim_auto_orchestrator/, 'unconfirmed run_code must fail closed as self-work')
  }

  const unreadable = makePtcExec(session)
  unreadable.agent.ctx.tools.getAll = () => { throw new Error('surface unavailable') }
  assert.match(gate.check(unreadable), /slim_auto_orchestrator/)

  const brokenBindings = makePtcExec(session)
  brokenBindings.agent.ctx.tools.selectBaseRoot = () => ({
    getAll: () => [{ name: 'run_code' }],
    bindings: () => { throw new Error('bindings unavailable') },
  })
  assert.match(gate.check(brokenBindings), /slim_auto_orchestrator/)

  for (const exec of [
    makePtcExec(session),
    makePtcExec(session, { viaGet: true }),
    makePtcExec(session, { useRegistrations: true }),
  ]) {
    assert.equal(gate.check(exec), undefined, 'confirmed PTC-only transport stays reachable in aggressive mode')
  }
  const ptc = makePtcExec(session)
  assert.equal(gate.check({ ...ptc, name: 'read' }), undefined)
  assert.equal(gate.check({ ...ptc, name: 'slim_auto_orchestrator' }), undefined)
  assert.equal(gate.check({ ...ptc, name: 'slim_auto_council' }), undefined)
  assert.match(gate.check({ ...ptc, name: 'bash' }), /slim_auto_orchestrator/)
  assert.match(gate.check({ ...ptc, name: 'write_file' }), /slim_auto_orchestrator/)
})

test('shared self-work names cover write/shell aliases without blocking read-only tools', () => {
  const session = { id: 'session-main' }
  const config = { ...defaultConfig(), delegationStrategy: 'aggressive' }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
  })
  gate.observeUserMessage(session, '实现这个改动')
  const exec = name => ({ agent: { session }, name })
  for (const name of [...PATH_WRITE_TOOL_NAMES, ...SHELL_TOOL_NAMES, 'terminal_open', 'terminal_exec', 'cua_run_code']) {
    assert.match(gate.check(exec(name)), /slim_auto_orchestrator/, name)
  }
  for (const name of ['read', 'glob', 'grep', 'read_image', 'list_agents', 'skill', 'todo_write']) {
    assert.equal(gate.check(exec(name)), undefined, name)
  }
  for (const name of PATH_WRITE_TOOL_NAMES) assert.ok(MAIN_SELF_WORK_TOOL_NAMES.includes(name), name)
  for (const name of SHELL_TOOL_NAMES) assert.ok(MAIN_SELF_WORK_TOOL_NAMES.includes(name), name)
  assert.equal(MAIN_SELF_WORK_TOOL_NAMES.includes('run_code'), true)
  assert.equal(PTC_TRANSPORT_TOOL_NAMES.includes('run_code'), true)
})

test('aggressive self-work requires verified delegation while native substitution remains denied', () => {
  const session = { id: 'session-owned' }
  const config = { ...defaultConfig(), delegationStrategy: 'aggressive' }
  let proof
  const observed = []
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    ownershipOf: (targetSession, exec) => {
      observed.push([targetSession, exec])
      if (proof === 'throw') throw new Error('ownership read failed')
      return proof
    },
  })
  const exec = (name, extra = {}) => ({ agent: { session }, name, ...extra })
  gate.observeUserMessage(session, '实现这个改动')

  proof = undefined
  assert.equal(gate.check(exec('bash')), undefined)
  assert.match(gate.check(exec('subagent')), /could not be verified/)

  proof = { route: 'native', state: 'own', stale: false }
  const nativeBash = gate.check(exec('bash', { callId: 'c1' }))
  assert.match(nativeBash, /^dsh-auto-slim: aggressive delegation is active.*no completed or accepted delegation yet/)
  assert.match(nativeBash, /Handle single-point read-only lookups.*do not delegate just to unlock a tool/)
  assert.match(nativeBash, /For a real subtask, call `slim_auto_orchestrator` with role and a self-contained prompt.*scope for writes/)
  assert.match(nativeBash, /acceptance is not completion/)
  assert.match(nativeBash, /Do not run bash yourself/)
  const nativeObserved = observed.at(-1)
  assert.equal(nativeObserved[0], session)
  assert.equal(nativeObserved[1].callId, 'c1')
  assert.match(gate.check(exec('subagent')), /call `slim_auto_orchestrator` with role and a self-contained prompt/)

  proof = { route: 'ptc', state: 'own', stale: false }
  const ptcBash = gate.check(exec('bash'))
  assert.match(ptcBash, /aggressive delegation is active/)
  assert.match(ptcBash, /Do not run bash yourself/)
  assert.match(ptcBash, /call `tools\.slim_auto_orchestrator` inside `run_code`/)
  assert.doesNotMatch(ptcBash, /call `slim_auto_orchestrator`|slim_auto_delegate/)
  const ptcNative = gate.check(exec('subagent_fork'))
  assert.match(ptcNative, /Do not use subagent_fork/)
  assert.match(ptcNative, /call `tools\.slim_auto_orchestrator` inside `run_code` with role/)
  assert.doesNotMatch(ptcNative, /call `slim_auto_orchestrator`|slim_auto_delegate/)

  proof = { route: 'ptc', state: 'unknown', source: 'opaque-wrapper' }
  assert.equal(gate.check(exec('bash')), undefined)
  assert.equal(gate.check(exec('edit')), undefined)
  assert.match(gate.check(exec('subagent')), /do not substitute built-in subagent or workflow tools/)

  for (const stale of [
    { route: 'native', state: 'own', stale: true },
    { route: 'ptc', state: 'own', stale: true },
    { route: 'native', state: 'conflict', stale: true },
  ]) {
    proof = stale
    assert.equal(gate.check(exec('bash')), undefined)
    for (const name of ['subagent']) {
      const denied = gate.check(exec(name))
      assert.equal(typeof denied, 'string', name)
      assert.match(denied, /stale because the effective tool surface changed during this model step/)
      assert.match(denied, new RegExp(`Do not use ${name};`))
      assert.match(denied, /do not replay this call/)
      assert.doesNotMatch(denied, /slim_auto_orchestrator|slim_auto_delegate/)
    }
  }

  for (const [sample, reason] of [
    [{ route: 'native', state: 'conflict' }, /same-name conflict or is shadowed by a definition this plugin does not own/],
    [{ route: 'ptc', state: 'conflict' }, /same-name conflict or is shadowed by a definition this plugin does not own/],
    [{ route: 'native', state: 'missing' }, /missing from the current tool surface/],
    [{ route: 'ptc', state: 'missing' }, /missing from the current tool surface/],
    [{ route: 'ptc', state: 'unknown' }, /could not be verified/],
    [{ route: 'unknown', state: 'unknown' }, /could not be verified/],
  ]) {
    proof = sample
    for (const name of ['bash', 'edit', 'write', 'run_code']) assert.equal(gate.check(exec(name)), undefined, name)
    for (const name of ['subagent', 'workflow']) {
      const denied = gate.check(exec(name))
      assert.equal(typeof denied, 'string', `${sample.route}/${sample.state} ${name}`)
      assert.match(denied, reason)
      assert.match(denied, /no delegation entry is currently confirmed available/)
      assert.match(denied, /do not substitute built-in subagent or workflow tools/)
      assert.match(denied, /Wait for the next model step to re-resolve the current tool surface/)
      assert.doesNotMatch(denied, /slim_auto_orchestrator|slim_auto_delegate|Inside run_code/)
    }
  }

  proof = 'throw'
  assert.equal(gate.check(exec('bash')), undefined)
  assert.match(gate.check(exec('subagent')), /could not be verified/)
  proof = { route: 'ptc', state: 'own', stale: false }
  assert.match(gate.check(exec('bash')), /call `tools\.slim_auto_orchestrator` inside `run_code`/)

  const before = observed.length
  assert.equal(gate.check(exec('read')), undefined)
  assert.equal(gate.check(exec('glob')), undefined)
  assert.equal(gate.check(exec('slim_auto_orchestrator')), undefined)
  assert.equal(gate.check(exec('slim_auto_council')), undefined)
  assert.equal(observed.length, before)
  gate.noteDelegationResult(session, { status: 'accepted' })
  assert.equal(gate.check(exec('bash')), undefined)
  assert.equal(observed.length, before)
})

test('aggressive shell denials recommend status only with exact verified ownership and never unlock', () => {
  const session = { id: 'session-status-advice' }
  const config = { ...defaultConfig(), delegationStrategy: 'aggressive' }
  let statusProof
  let statusCalls = 0
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    councilOwnershipOf: () => ({ route: 'native', state: 'own', registered: true }),
    ownershipOf: (_session, _exec, name) => name === 'slim_auto_delegate'
      ? { route: 'native', state: 'own', stale: false, registered: true }
      : undefined,
    workspaceStatusOf: () => {
      statusCalls += 1
      if (statusProof === 'throw') throw new Error('status proof unavailable')
      return statusProof
    },
  })
  const exec = (name, extra = {}) => ({ agent: { session }, name, ...extra })
  gate.observeUserMessage(session, 'inspect and then change the workspace')

  statusProof = { route: 'native', state: 'own', stale: false, registered: true }
  let denied = gate.check(exec('bash'))
  assert.match(denied, /single-point read-only lookups.*call `slim_auto_delegate`/)
  assert.doesNotMatch(denied, /slim_auto_orchestrator/)
  assert.match(denied, /call `slim_auto_workspace_status` with optional `paths` instead of a shell command/)
  assert.doesNotMatch(denied, /tools\.slim_auto_workspace_status/)
  assert.match(denied, /does not satisfy the aggressive-delegation handoff/)
  const callsAfterDenial = statusCalls

  assert.equal(gate.check(exec('slim_auto_workspace_status', { callId: 'status-call' })), undefined)
  assert.equal(statusCalls, callsAfterDenial)
  assert.match(gate.check(exec('bash')), /aggressive delegation is active/)
  assert.match(gate.check(exec('terminal_open')), /aggressive delegation is active/)
  assert.match(gate.check(exec('write_file')), /aggressive delegation is active/)

  statusProof = { route: 'ptc', state: 'own', stale: false, registered: true }
  denied = gate.check(exec('bash'))
  assert.match(denied, /inside `run_code` call `tools\.slim_auto_workspace_status` with optional `paths`/)

  for (const sample of [
    { route: 'native', state: 'conflict', stale: false, registered: true },
    { route: 'native', state: 'own', stale: true, registered: true },
    { route: 'native', state: 'own', stale: false, registered: false },
    { route: 'ptc', state: 'missing', stale: false, registered: true },
    { route: 'unknown', state: 'unknown', stale: false, registered: true },
    'throw',
  ]) {
    statusProof = sample
    denied = gate.check(exec('bash'))
    assert.equal(typeof denied, 'string')
    assert.match(denied, /use `read`, `glob`, or `grep` instead of a shell command/)
    assert.doesNotMatch(denied, /slim_auto_workspace_status/)
  }

  statusProof = { route: 'native', state: 'own', stale: false, registered: true }
  const before = statusCalls
  assert.match(gate.check(exec('subagent')), /native delegation|substitute built-in|call .*slim_auto_delegate/i)
  assert.equal(gate.check(exec('read')), undefined)
  const codeDenied = gate.check(exec('run_code'))
  assert.match(codeDenied, /aggressive delegation is active/)
  assert.doesNotMatch(codeDenied, /slim_auto_workspace_status/)
  assert.equal(statusCalls, before)

  gate.observeUserMessage(session, '/council review the workspace')
  const councilDenied = gate.check(exec('slim_auto_workspace_status'))
  assert.match(councilDenied, /explicitly requested a council review/)
  assert.match(councilDenied, /Call slim_auto_council now as your first tool call/)
  assert.match(councilDenied, /seats may use host-provided `bash`, `cmd`, or `pwsh` for read-only Git operations such as `git diff`/)
  assert.doesNotMatch(councilDenied, /For read-only workspace and task status/)
  assert.equal(statusCalls, before)
})

test('only a current conflict blocks the council call; uncertain ownership leaves all calls to the host', () => {
  const session = { id: 'session-council-ownership' }
  const config = { enabled: true, delegationStrategy: 'balanced', council: { enabled: true } }
  let proof = { route: 'native', state: 'own', stale: false, registered: true }
  let calls = 0
  const surface = { toolRegistered: true, councilRegistered: true }
  const options = {
    effectiveConfigFor: () => config,
    surfaceOf: () => surface,
  }
  const gate = createDelegationGate({
    ...options,
    councilOwnershipOf: () => {
      calls += 1
      if (proof === 'throw') throw new Error('council ownership unavailable')
      return proof
    },
  })
  const exec = name => ({ agent: { session }, name })
  const noProof = createDelegationGate(options)
  noProof.observeUserMessage(session, '/council review this change')
  assert.equal(noProof.check(exec('read')), undefined)
  assert.equal(noProof.check(exec('slim_auto_council')), undefined)

  gate.observeUserMessage(session, '/council review this change')
  assert.equal(gate.check(exec('slim_auto_council')), undefined)
  assert.match(gate.check(exec('read')), /Call slim_auto_council now as your first tool call/)

  for (const sample of [
    undefined,
    'throw',
    { route: 'native', state: 'conflict', stale: true, registered: true },
    { route: 'native', state: 'own', stale: true, registered: true },
    { route: 'native', state: 'missing', stale: false, registered: true },
    { route: 'native', state: 'own', stale: false, registered: false },
    { route: 'native', state: 'unknown', stale: false, registered: true },
    { route: 'ptc', state: 'unknown', source: 'opaque-wrapper', stale: false, registered: true },
    { route: 'unknown', state: 'unknown', stale: false, registered: true },
  ]) {
    proof = sample
    for (const name of ['slim_auto_council', 'read', 'bash', 'slim_auto_delegate']) {
      assert.equal(gate.check(exec(name)), undefined, `${name}: ${JSON.stringify(sample)}`)
    }
  }

  proof = { route: 'native', state: 'own', stale: false, registered: true }
  surface.councilRegistered = false
  assert.equal(gate.check(exec('read')), undefined)
  assert.equal(gate.check(exec('slim_auto_council')), undefined)
  surface.councilRegistered = true
  const before = calls
  assert.equal(gate.check(exec('slim_auto_council')), undefined)
  assert.match(gate.check(exec('bash')), /Call slim_auto_council now as your first tool call/)
  assert.equal(calls - before, 2, 'the exact proof is re-read for each guarded call')

  proof = { route: 'native', state: 'conflict', stale: false, registered: true }
  for (const text of ['/council review this change', '请用议会分析一下', 'Please start a council review']) {
    gate.observeUserMessage(session, text)
    const count = calls
    for (const name of ['read', 'bash', 'slim_auto_delegate']) assert.equal(gate.check(exec(name)), undefined)
    if (!text.startsWith('/')) assert.equal(calls, count, 'no council lookup for ordinary calls without a command')
    const denied = gate.check(exec('slim_auto_council'))
    assert.match(denied, /council review is unavailable.*slim_auto_council.*same-name conflict.*No council was started/)
    assert.doesNotMatch(denied, /first tool call|other tools remain blocked/)
  }
})

test('PTC keeps the outer transport open and applies aggressive rules independently of council availability', () => {
  const session = { id: 'session-guard' }
  const config = { ...defaultConfig(), delegationStrategy: 'aggressive' }
  let ownershipCalls = 0
  let councilProof = { route: 'ptc', state: 'own', registered: true }
  let delegationProof = { route: 'ptc', state: 'unknown' }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    councilOwnershipOf: () => councilProof,
    ownershipOf: () => {
      ownershipCalls += 1
      return delegationProof
    },
  })
  gate.observeUserMessage(session, '修复缺陷')
  const ptc = makePtcExec(session)
  assert.equal(gate.check(ptc), undefined, 'confirmed PTC outer transport is still reachable')
  assert.equal(gate.check({ ...ptc, name: 'slim_auto_orchestrator' }), undefined, 'slim_auto_orchestrator name exemption unchanged')
  assert.equal(ownershipCalls, 0)
  assert.equal(gate.check({ ...ptc, name: 'bash' }), undefined)
  assert.equal(ownershipCalls, 1)

  const wrapper = makePtcExec(session, { useRegistrations: true })
  assert.equal(gate.check(wrapper), undefined)
  gate.observeUserMessage(session, '/council 评审')
  const beforeCouncil = ownershipCalls
  assert.match(gate.check({ ...ptc, name: 'read' }), /^dsh-auto-slim: the user explicitly requested a council review\./)
  assert.equal(ownershipCalls, beforeCouncil)
  assert.equal(gate.check({ ...ptc, name: 'slim_auto_council' }), undefined)
  assert.equal(gate.check(wrapper), undefined)

  delegationProof = { route: 'ptc', state: 'own', registered: true }
  for (const sample of [undefined, { route: 'ptc', state: 'unknown', source: 'opaque-wrapper' },
    { route: 'ptc', state: 'conflict', stale: true }, { route: 'ptc', state: 'conflict', stale: false }]) {
    councilProof = sample
    assert.equal(gate.check(wrapper), undefined)
    assert.equal(gate.check({ ...ptc, name: 'read' }), undefined)
    assert.equal(gate.check({ ...ptc, name: 'slim_auto_orchestrator' }), undefined)
    assert.match(gate.check({ ...ptc, name: 'bash' }), /aggressive delegation is active.*tools\.slim_auto_orchestrator/)
    const denial = gate.check({ ...ptc, name: 'slim_auto_council' })
    if (sample?.stale === false) assert.match(denial, /same-name conflict/)
    else assert.equal(denial, undefined)
  }
})
