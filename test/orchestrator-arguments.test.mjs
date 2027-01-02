import assert from 'node:assert/strict'
import test from 'node:test'
import {
  elideDelegationPlaceholders, invalidDelegationPlaceholders, invalidOrchestratorWriteScope, invalidResultArguments,
  normalizeSlimDelegateArguments, normalizeSlimResumeArguments, workspaceStatusArgumentFailure,
} from '../lib/orchestrator-arguments.js'

test('delegate normalizes only role and literal scope, never derives permission from a prompt', () => {
  const prompt = '  Edit a.js.\n'
  const scope = Object.freeze(['a.js'])
  const result = normalizeSlimDelegateArguments(Object.freeze({ role: ' FiXeR ', prompt, scope }))
  assert.deepEqual(result, { args: { role: 'fixer', prompt, scope: ['a.js'], intent: 'spawn' } })
  assert.notEqual(result.args.scope, scope)
  assert.deepEqual(normalizeSlimDelegateArguments({ role: 'oracle', prompt }), { args: { role: 'oracle', prompt, intent: 'spawn' } })
  assert.deepEqual(normalizeSlimDelegateArguments({ role: 'oracle', prompt, scope }).args.scope, scope)
  for (const invalid of [undefined, [], 'path/*', ['x', ' y'], ['x\ny']]) {
    const { failure } = normalizeSlimDelegateArguments({ role: 'fixer', prompt, scope: invalid })
    assert.equal(failure.field, 'scope')
    assert.equal(failure.code, 'INVALID_ARGUMENT')
    assert.match(failure.nextAction, /not a sandbox or permission grant/)
    assert.match(failure.nextAction, /Only writers lock paths; files may change during review/)
    assert.match(failure.nextAction, /native edit\/write.*other writers, not compliance with the caller’s own scope/)
  }
})

test('write scope does not mask malformed direct tasks or pipeline stages', () => {
  const writer = { role: 'designer', prompt: 'Test the layout.' }
  const pipeline = [{ role: 'oracle', prompt: 'Review the layout.' }, writer]
  assert.equal(invalidOrchestratorWriteScope({ pipeline }, false).field, 'scope')
  assert.equal(invalidOrchestratorWriteScope({ pipeline, scope: ['app'] }, false), undefined)
  assert.equal(invalidOrchestratorWriteScope({ ...writer, prompt: '' }, true), undefined)
  assert.equal(invalidOrchestratorWriteScope({ ...writer, description: 1 }, true), undefined)
  for (const stage of [null, { role: 'oracle' }, { ...writer, role: 'unknown' }, { ...writer, handoff: {} }]) {
    assert.equal(invalidOrchestratorWriteScope({ pipeline: [writer, stage] }, false), undefined)
  }
})

test('resume requires exact child id and rejects extra fields without converting to spawn', () => {
  const args = Object.freeze({ childId: 'c'.repeat(512), prompt: ' next\n' })
  assert.deepEqual(normalizeSlimResumeArguments(args), { args })
  for (const childId of [' c', 'c ', 'c'.repeat(513)]) {
    assert.equal(normalizeSlimResumeArguments({ ...args, childId }).failure.field, 'childId')
  }
  const { failure } = normalizeSlimResumeArguments({ ...args, 'secret\nkey': '', pipeline: [] })
  assert.equal(failure.field, 'pipeline')
  assert.equal(failure.message, 'slim_auto_resume accepts only childId and prompt; unsupported arguments: unrecognized argument, pipeline')
  assert.match(failure.nextAction, /never appends to a running child/)
})

test('delegate and resume cap unknown argument diagnostics without losing the first safe field; workspace omits missing field', () => {
  const extra = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`secret ${index}`, 'private']))
  for (const normalize of [normalizeSlimDelegateArguments, normalizeSlimResumeArguments]) {
    const { failure } = normalize({ ...extra, safeField: 0 })
    assert.equal(failure.field, 'safeField')
    assert.equal(failure.message.split('unrecognized argument').length, 9)
    assert.doesNotMatch(failure.message, /private|secret|safeField/)
  }
  const workspace = workspaceStatusArgumentFailure(new Error('private'))
  assert.equal(workspace.code, 'INVALID_ARGUMENT')
  assert.equal(Object.hasOwn(workspace, 'field'), false)
  assert.doesNotMatch(workspace.message, /private/)
})

test('result has its own raw key contract and leaves cancel validation to the cancel branch', () => {
  const result = { intent: 'result', taskId: 't', offset: Number.MAX_SAFE_INTEGER }
  assert.equal(invalidResultArguments(result), undefined)
  assert.equal(invalidResultArguments({ ...result, intent: 'cancel' }), undefined)
  for (const [input, field] of [
    [Object.create(result), 'intent'], [{ ...result, taskId: ' t' }, 'taskId'],
    [{ ...result, intent: 'continue' }, 'taskId'], [{ ...result, offset: -1, pipeline: [] }, 'offset'],
    [{ ...result, [Symbol()]: 0 }, 'arguments'], [Object.defineProperty({ ...result }, 'prompt', { value: '' }), 'prompt'],
  ]) {
    assert.deepEqual(invalidResultArguments(input), {
      status: 'failed', code: 'INVALID_ARGUMENT', field,
      message: 'Result reads require exactly intent, taskId and optional offset.',
      nextAction: 'For a read, send only {intent: "result", taskId} with the exact receipt taskId and optional nonnegative integer offset from the same attempt. Otherwise omit taskId and offset.',
    })
  }
})

test('placeholder compatibility is intent-specific; invalid continuation cannot become a first delegation', () => {
  const blank = Object.freeze({ childId: '', pipeline: [], replaceMessageId: '', waitMode: 'background' })
  assert.equal(elideDelegationPlaceholders(blank), blank)
  assert.deepEqual(elideDelegationPlaceholders({ ...blank, intent: 'spawn' }), { intent: 'spawn', waitMode: 'background' })
  for (const intent of ['append', 'continue']) {
    const invalid = Object.freeze({ ...blank, intent })
    assert.equal(elideDelegationPlaceholders(invalid), invalid)
    const failure = invalidDelegationPlaceholders(invalid)
    assert.equal(failure.field, 'childId')
    assert.ok(failure.nextAction.startsWith(`Keep intent "${intent}"`))
    assert.deepEqual(elideDelegationPlaceholders({ ...invalid, childId: 'c' }), { intent, childId: 'c' })
  }
})
