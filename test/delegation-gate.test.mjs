import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAIN_SELF_WORK_TOOL_NAMES,
  NATIVE_DELEGATION_TOOL_NAMES,
  createDelegationGate,
  isExplicitCouncilRequest,
  userTextOf,
} from '../lib/delegation-gate.js'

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

test('userTextOf accepts only genuine plain-text user turns', () => {
  const source = { kind: 'user', rpcId: 'r1' }
  assert.equal(userTextOf({ role: 'user', source, content: [{ type: 'text', text: 'hello' }, { type: 'image' }] }), 'hello')
  assert.equal(userTextOf({ role: 'user', source, content: [{ type: 'image' }] }), undefined)
  assert.equal(userTextOf({ role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: '/council' }] }), undefined)
  assert.equal(userTextOf({ role: 'assistant', source, content: [{ type: 'text', text: 'x' }] }), undefined)
  assert.equal(userTextOf(null), undefined)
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
  assert.equal(gate.check(exec('run_code')), undefined, 'a PTC root still reaches its inner bindings')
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

  gate.observeUserMessage(session, '再处理下一个问题')
  assert.match(gate.check(exec('bash')), /orchestrator/, 'a new user turn requires its own delegation')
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
  assert.equal(gate.check(exec('run_code')), undefined, 'the PTC outer transport must stay reachable')
  assert.match(gate.check(exec('bash')), /slim_council/)
  assert.match(gate.check(exec('read')), /slim_council/)
  assert.match(gate.check(exec('read')), /slim_council/)
  assert.equal(gate.check(exec('slim_council')), undefined)
  gate.noteCouncilStarted(session)
  assert.equal(gate.check(exec('bash')), undefined)

  gate.observeUserMessage(session, '为什么没启动议会？')
  assert.equal(gate.check(exec('bash')), undefined)
})
