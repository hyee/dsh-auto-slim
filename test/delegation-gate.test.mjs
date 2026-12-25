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
import {
  PATH_WRITE_TOOL_NAMES,
  SHELL_TOOL_NAMES,
} from '../lib/tool-names.js'

/** A fake live PTC-only agent surface: run_code is the only visible entry. */
function makePtcExec(session, options = {}) {
  const visible = options.visible ?? [{ name: 'run_code' }]
  const bindings = options.bindings ?? [
    { name: 'read' },
    { name: 'bash' },
    { name: 'slim_council' },
    { name: 'orchestrator' },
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

test('explicit council requests match imperative leading forms only', () => {
  for (const text of [
    '启动议会，从性能，重构和缺陷三方面分析这个工作区的代码',
    '/council 分析这个工作区',
    '请用议会分析一下',
    '请马上启动议会评审这次改动',
    '召开议会，讨论方案',
    '议会评审这个 PR',
    'Please start a council review of this repo',
    'Can you convene a council to review the design?',
  ]) {
    assert.equal(isExplicitCouncilRequest(text), true, text)
  }
  for (const text of [
    '为什么没启动议会？',
    '议会的结果怎么样？',
    '议会没启动',
    '给我讲讲 council 是什么',
    '不要启动议会',
    '议会没启动',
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
    '/councilx 不是命令',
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
  const config = { enabled: true, delegationStrategy: 'aggressive', council: { enabled: true } }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate.',
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
  })
  const exec = name => ({ agent: { session }, name })
  gate.observeUserMessage(session, 'complete the earlier task')
  gate.noteDelegationResult(session, { status: 'completed' })
  assert.equal(gate.check(exec('bash')), undefined, 'the text turn was unlocked')
  gate.observeUserMessage(session, userTurnTextOf({ role: 'user', source: { kind: 'user' }, content: [{ type: 'image' }] }))
  assert.match(gate.check(exec('bash')), /user turn has no completed .*delegation yet/, 'an image-only turn does not inherit an old handoff')

  gate.observeUserMessage(session, '/council review the earlier change')
  assert.match(gate.check(exec('read')), /slim_council/, 'the council lock was pending')
  gate.observeUserMessage(session, '')
  assert.equal(gate.check(exec('read')), undefined, 'an image-only turn does not inherit a pending council request')
  assert.match(gate.check(exec('bash')), /user turn has no completed .*delegation yet/, 'aggressive gating resets for the new image-only turn')
})

test('delegation gate resets per turn and only accepts completed or accepted delegations', () => {
  const session = { id: 'session-main' }
  const config = {
    enabled: true,
    delegationStrategy: 'aggressive',
    council: { enabled: true },
  }
  const surface = { toolRegistered: true, councilRegistered: true, dead: false }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate first.',
    surfaceOf: () => surface,
  })
  const exec = (name) => ({ agent: { session }, name })
  assert.equal(gate.check(exec('bash')), undefined, 'no gate without an observed user turn')

  gate.observeUserMessage(session, '先处理 top 5，并自动更新插件和 commit')
  assert.match(gate.check(exec('run_code')), /orchestrator/, 'an unconfirmed run_code is a self-executing code tool')
  assert.match(gate.check(exec('bash')), /orchestrator/)
  assert.match(gate.check(exec('edit')), /orchestrator/)
  assert.equal(gate.check(exec('read')), undefined)
  assert.match(gate.check(exec('subagent')), /orchestrator/)
  assert.equal(gate.check(exec('orchestrator')), undefined)

  gate.noteDelegationResult(session, { status: 'failed', code: 'CHILD_ERROR' })
  assert.match(gate.check(exec('bash')), /orchestrator/)
  gate.noteDelegationResult(session, { status: 'aborted' })
  assert.match(gate.check(exec('bash')), /orchestrator/)
  gate.noteDelegationResult(session, { status: 'accepted' })
  assert.equal(gate.check(exec('bash')), undefined)
  assert.equal(gate.check(exec('run_code')), undefined, 'an accepted delegation also unlocks run_code')

  gate.observeUserMessage(session, '再处理下一个问题')
  assert.match(gate.check(exec('bash')), /orchestrator/, 'a new user turn requires its own delegation')
  assert.match(gate.check(exec('run_code')), /orchestrator/, 'run_code is gated again in the new turn')
  assert.ok(MAIN_SELF_WORK_TOOL_NAMES.includes('bash'))
  assert.ok(NATIVE_DELEGATION_TOOL_NAMES.includes('subagent'))
})

test('council-first lock is limited to explicit requests and lifted by the council tool', () => {
  const session = { id: 'session-main' }
  const config = { enabled: true, delegationStrategy: 'balanced', council: { enabled: true } }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate.',
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
  })
  const exec = (name) => ({ agent: { session }, name })
  gate.observeUserMessage(session, '启动议会，分析这个工作区')
  assert.match(gate.check(exec('run_code')), /slim_council/, 'an unconfirmed run_code must not bypass the council lock')
  const ptc = makePtcExec(session)
  assert.equal(gate.check(ptc), undefined, 'a confirmed PTC outer transport stays reachable')
  assert.match(gate.check({ ...ptc, name: 'bash' }), /slim_council/, 'inner PTC bindings are checked by their real name')
  assert.equal(gate.check({ ...ptc, name: 'slim_council' }), undefined)
  assert.match(gate.check(exec('bash')), /slim_council/)
  assert.match(gate.check(exec('read')), /slim_council/)
  assert.equal(gate.check(exec('slim_council')), undefined)
  gate.noteCouncilStarted(session)
  assert.equal(gate.check(exec('bash')), undefined)

  gate.observeUserMessage(session, '为什么没启动议会？')
  assert.equal(gate.check(exec('bash')), undefined)
})

test('only a confirmed PTC-only root may send run_code through the gates', () => {
  const session = { id: 'session-main' }
  const config = { enabled: true, delegationStrategy: 'aggressive', council: { enabled: true } }
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate.',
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
    assert.match(gate.check(exec), /orchestrator/, 'unconfirmed run_code must fail closed as self-work')
  }

  const unreadable = makePtcExec(session)
  unreadable.agent.ctx.tools.getAll = () => { throw new Error('surface unavailable') }
  assert.match(gate.check(unreadable), /orchestrator/)

  const brokenBindings = makePtcExec(session)
  brokenBindings.agent.ctx.tools.selectBaseRoot = () => ({
    getAll: () => [{ name: 'run_code' }],
    bindings: () => { throw new Error('bindings unavailable') },
  })
  assert.match(gate.check(brokenBindings), /orchestrator/)

  for (const exec of [
    makePtcExec(session),
    makePtcExec(session, { viaGet: true }),
    makePtcExec(session, { useRegistrations: true }),
  ]) {
    assert.equal(gate.check(exec), undefined, 'confirmed PTC-only transport stays reachable in aggressive mode')
  }
  const ptc = makePtcExec(session)
  assert.equal(gate.check({ ...ptc, name: 'read' }), undefined)
  assert.equal(gate.check({ ...ptc, name: 'orchestrator' }), undefined)
  assert.equal(gate.check({ ...ptc, name: 'slim_council' }), undefined)
  assert.match(gate.check({ ...ptc, name: 'bash' }), /orchestrator/)
  assert.match(gate.check({ ...ptc, name: 'write_file' }), /orchestrator/)
})

test('shared self-work names cover write/shell aliases without blocking read-only tools', () => {
  const session = { id: 'session-main' }
  const gate = createDelegationGate({
    effectiveConfigFor: () => ({ enabled: true, delegationStrategy: 'aggressive', council: { enabled: true } }),
    routingPrompt: () => 'Delegate.',
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
  })
  gate.observeUserMessage(session, '实现这个改动')
  const exec = name => ({ agent: { session }, name })
  for (const name of [...PATH_WRITE_TOOL_NAMES, ...SHELL_TOOL_NAMES, 'terminal_open', 'terminal_exec', 'cua_run_code']) {
    assert.match(gate.check(exec(name)), /orchestrator/, name)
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
  const config = { enabled: true, delegationStrategy: 'aggressive', council: { enabled: true } }
  let proof
  const observed = []
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate.',
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    ownershipOf: (targetSession, exec) => {
      observed.push([targetSession, exec])
      if (proof === 'throw') throw new Error('ownership read failed')
      return proof
    },
  })
  const exec = (name, extra = {}) => ({ agent: { session }, name, ...extra })
  gate.observeUserMessage(session, '实现这个改动')

  // The resolver is wired but could not prove the entry.
  proof = undefined
  assert.equal(gate.check(exec('bash')), undefined)
  assert.match(gate.check(exec('subagent')), /could not be verified/)

  // Verified native ownership keeps the exact original guidance.
  proof = { route: 'native', state: 'own', stale: false }
  const nativeBash = gate.check(exec('bash', { callId: 'c1' }))
  assert.match(nativeBash, /^dsh-auto-slim: aggressive delegation is active and the user turn has no completed orchestrator delegation yet\./)
  assert.match(nativeBash, /First call orchestrator for the clear subtask/)
  assert.match(nativeBash, /Do not run bash yourself/)
  const nativeObserved = observed.at(-1)
  assert.equal(nativeObserved[0], session)
  assert.equal(nativeObserved[1].callId, 'c1')
  assert.match(gate.check(exec('subagent')), /call orchestrator with role and a complete prompt/)

  // Verified PTC ownership directs to the SDK binding inside run_code only.
  proof = { route: 'ptc', state: 'own', stale: false }
  const ptcBash = gate.check(exec('bash'))
  assert.match(ptcBash, /aggressive delegation is active/)
  assert.match(ptcBash, /Do not run bash yourself/)
  assert.match(ptcBash, /Inside run_code, first call tools\.orchestrator/)
  assert.doesNotMatch(ptcBash, /First call orchestrator/)
  assert.doesNotMatch(ptcBash, /Do not call an outer orchestrator/)
  const ptcNative = gate.check(exec('subagent_fork'))
  assert.match(ptcNative, /Do not use subagent_fork/)
  assert.match(ptcNative, /inside run_code, call tools\.orchestrator with role/)
  assert.match(ptcNative, /Do not call an outer orchestrator tool directly/)

  // Do not self-lock the root when Slim cannot verify its own entry.
  proof = { route: 'ptc', state: 'unknown', source: 'opaque-wrapper' }
  assert.equal(gate.check(exec('bash')), undefined)
  assert.equal(gate.check(exec('edit')), undefined)
  assert.match(gate.check(exec('subagent')), /do not substitute built-in subagent or workflow tools/)

  // A stale held entry keeps the native delegation denial.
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
      assert.doesNotMatch(denied, /First call orchestrator|call orchestrator with role|tools\.orchestrator|orchestrator tool is available/)
    }
  }

  // Missing, same-name conflict and unverified surfaces remain denied with
  // distinct reasons, no unavailable-entry instruction and no substitution.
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
      assert.doesNotMatch(denied, /First call orchestrator|call orchestrator with role|tools\.orchestrator|orchestrator tool is available|Inside run_code/)
    }
  }

  // A throwing ownership probe is also unverified, not proof of availability.
  proof = 'throw'
  assert.equal(gate.check(exec('bash')), undefined)
  assert.match(gate.check(exec('subagent')), /could not be verified/)
  proof = { route: 'ptc', state: 'own', stale: false }
  assert.match(gate.check(exec('bash')), /first call tools\.orchestrator/)

  // Ownership is consulted only for denied self-work/native-delegation tools.
  const before = observed.length
  assert.equal(gate.check(exec('read')), undefined)
  assert.equal(gate.check(exec('glob')), undefined)
  assert.equal(gate.check(exec('orchestrator')), undefined)
  assert.equal(gate.check(exec('slim_council')), undefined)
  assert.equal(observed.length, before)
  // An accepted/completed delegation unlocks without consulting ownership.
  gate.noteDelegationResult(session, { status: 'accepted' })
  assert.equal(gate.check(exec('bash')), undefined)
  assert.equal(observed.length, before)
})

test('aggressive shell denials recommend status only with exact verified ownership and never unlock', () => {
  const session = { id: 'session-status-advice' }
  const config = { enabled: true, delegationStrategy: 'aggressive', council: { enabled: true } }
  let statusProof
  let statusCalls = 0
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate.',
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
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
  assert.match(denied, /call `slim_auto_workspace_status` with optional `paths` instead of a shell command/)
  assert.doesNotMatch(denied, /tools\.slim_auto_workspace_status/)
  assert.match(denied, /does not satisfy the aggressive-delegation handoff/)
  const callsAfterDenial = statusCalls

  // The read-only name is naturally allowed by the self-work classifier. Its
  // call is not a delegation result, grants no state transition, and does not
  // consult ownership as a special trusted name.
  assert.equal(gate.check(exec('slim_auto_workspace_status', { callId: 'status-call' })), undefined)
  assert.equal(statusCalls, callsAfterDenial)
  assert.match(gate.check(exec('bash')), /aggressive delegation is active/)
  assert.match(gate.check(exec('terminal_open')), /aggressive delegation is active/)
  assert.match(gate.check(exec('write_file')), /aggressive delegation is active/)

  statusProof = { route: 'ptc', state: 'own', stale: false, registered: true }
  denied = gate.check(exec('bash'))
  assert.match(denied, /inside `run_code` call `tools\.slim_auto_workspace_status` with optional `paths`/)

  // A foreign same-name definition, stale held copy, unregistered proof,
  // unknown/conflicting route, or a throwing proof never earns status advice.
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

  // Native delegation denials and ordinary read-only calls do not consult or
  // advertise the status tool.
  statusProof = { route: 'native', state: 'own', stale: false, registered: true }
  const before = statusCalls
  assert.match(gate.check(exec('subagent')), /native delegation|substitute built-in|call .*slim_auto_delegate/i)
  assert.equal(gate.check(exec('read')), undefined)
  const codeDenied = gate.check(exec('run_code'))
  assert.match(codeDenied, /aggressive delegation is active/)
  assert.doesNotMatch(codeDenied, /slim_auto_workspace_status/)
  assert.equal(statusCalls, before)

  // Council-first still blocks the status name and does not advertise it.
  gate.observeUserMessage(session, '/council review the workspace')
  const councilDenied = gate.check(exec('slim_auto_workspace_status'))
  assert.match(councilDenied, /explicitly requested a council review/)
  assert.match(councilDenied, /Call slim_council now as your first tool call/)
  assert.doesNotMatch(councilDenied, /For read-only workspace and task status/)
  assert.equal(statusCalls, before)
})

test('council-first stops recommending a positively shadowed, stale or missing council definition', () => {
  const session = { id: 'session-council-ownership' }
  const config = { enabled: true, delegationStrategy: 'balanced', council: { enabled: true } }
  let proof = { route: 'native', state: 'own', stale: false, registered: true }
  let calls = 0
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate.',
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    councilOwnershipOf: () => {
      calls += 1
      if (proof === 'throw') throw new Error('council ownership unavailable')
      return proof
    },
  })
  const exec = (name, extra = {}) => ({ agent: { session }, name, ...extra })
  gate.observeUserMessage(session, '/council review this change')
  assert.equal(gate.check(exec('slim_council')), undefined)
  assert.match(gate.check(exec('read')), /Call slim_council now as your first tool call/)

  for (const [sample, reason] of [
    [{ route: 'native', state: 'conflict', stale: false, registered: true }, /same-name conflict or is shadowed by a definition this plugin does not own/],
    [{ route: 'native', state: 'conflict', stale: true, registered: true }, /stale because the effective tool surface changed during this model step/],
    [{ route: 'native', state: 'missing', stale: false, registered: true }, /missing from the current tool surface/],
    [{ route: 'native', state: 'own', stale: false, registered: false }, /not registered for this step/],
  ]) {
    proof = sample
    for (const name of ['slim_council', 'read', 'bash']) {
      const denied = gate.check(exec(name))
      assert.equal(typeof denied, 'string', name)
      assert.match(denied, reason)
      assert.match(denied, /other tools remain blocked by the council-first request/i)
      assert.doesNotMatch(denied, /Call slim_council now as your first tool call/)
      assert.doesNotMatch(denied, /call tools\.slim_council/)
    }
  }

  // Only the positively identified opaque PTC wrapper keeps the legacy
  // runtime-compatible path because it has no SDK bindings to classify.
  proof = { route: 'ptc', state: 'unknown', source: 'opaque-wrapper', stale: false, registered: true }
  assert.equal(gate.check(exec('slim_council')), undefined)
  assert.match(gate.check(exec('read')), /Call slim_council now as your first tool call/)

  // Other unverified proofs fail closed without suggesting the council tool.
  for (const sample of [
    { route: 'native', state: 'unknown', stale: false, registered: true },
    { route: 'unknown', state: 'unknown', stale: false, registered: true },
  ]) {
    proof = sample
    for (const name of ['slim_council', 'read', 'bash']) {
      const denied = gate.check(exec(name))
      assert.match(denied, /could not be verified/)
      assert.match(denied, /other tools remain blocked by the council-first request/i)
      assert.doesNotMatch(denied, /Call slim_council now as your first tool call/)
    }
  }
  proof = 'throw'
  const thrownDenial = gate.check(exec('slim_council'))
  assert.match(thrownDenial, /could not be verified/)
  assert.doesNotMatch(thrownDenial, /Call slim_council now as your first tool call/)
  assert.match(gate.check(exec('bash')), /other tools remain blocked by the council-first request/i)

  proof = { route: 'native', state: 'own', stale: false, registered: true }
  const before = calls
  assert.equal(gate.check(exec('slim_council')), undefined)
  assert.match(gate.check(exec('bash')), /Call slim_council now as your first tool call/)
  assert.equal(calls - before, 2, 'the exact proof is re-read for each guarded call')
})

test('PTC outer transport and council-first policy stay exactly as before with ownership wired', () => {
  const session = { id: 'session-guard' }
  const config = { enabled: true, delegationStrategy: 'aggressive', council: { enabled: true } }
  let ownershipCalls = 0
  const gate = createDelegationGate({
    effectiveConfigFor: () => config,
    routingPrompt: () => 'Delegate.',
    surfaceOf: () => ({ toolRegistered: true, councilRegistered: true }),
    ownershipOf: () => {
      ownershipCalls += 1
      return { route: 'ptc', state: 'unknown' }
    },
  })
  gate.observeUserMessage(session, '修复缺陷')
  const ptc = makePtcExec(session)
  assert.equal(gate.check(ptc), undefined, 'confirmed PTC outer transport is still reachable')
  assert.equal(gate.check({ ...ptc, name: 'orchestrator' }), undefined, 'orchestrator name exemption unchanged')
  assert.equal(ownershipCalls, 0)
  // An unverified PTC binding does not block ordinary inner self-work.
  assert.equal(gate.check({ ...ptc, name: 'bash' }), undefined)
  assert.equal(ownershipCalls, 1)

  // Opaque wrapper: outer transport still confirmed through the existing raw
  // registrations fallback, even though ownership is unverified.
  const wrapper = makePtcExec(session, { useRegistrations: true })
  assert.equal(gate.check(wrapper), undefined)
  // Council-first lock stays identical and short-circuits before ownership.
  gate.observeUserMessage(session, '/council 评审')
  const beforeCouncil = ownershipCalls
  assert.match(gate.check({ ...ptc, name: 'read' }), /^dsh-auto-slim: the user explicitly requested a council review\./)
  assert.equal(ownershipCalls, beforeCouncil)
  assert.equal(gate.check({ ...ptc, name: 'slim_council' }), undefined)
  assert.equal(gate.check(wrapper), undefined)
})
