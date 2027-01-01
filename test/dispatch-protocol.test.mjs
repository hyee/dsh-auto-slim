import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AGENT_REPORT_CHARACTER_LIMIT, BACKGROUND_ACCEPTED_MESSAGE, BACKGROUND_FINAL_TEXT_LIMIT,
  boundAgentReport, invalidCancelArguments,
} from '../lib/dispatch-protocol.js'

test('background acceptance is not a completion notice or a retry permit', () => {
  assert.equal(BACKGROUND_FINAL_TEXT_LIMIT, 65536)
  assert.equal(BACKGROUND_ACCEPTED_MESSAGE, 'the child is still running in the background; this accepted receipt is not the child\'s result. The plugin attempts one subagent-settled completion notice in the parent inbox, but notice delivery is best effort and not guaranteed. If no notice arrives and you are ready to stop waiting, call slim_auto_task_status once with the exact taskId from this receipt (read-only, not polling); an unreconciled result does not authorize re-dispatching.')
})

test('agent reports share the background limit and count code points, not graphemes', () => {
  assert.equal(AGENT_REPORT_CHARACTER_LIMIT, BACKGROUND_FINAL_TEXT_LIMIT)
  const text = 'e\u0301中😀'
  assert.deepEqual(boundAgentReport(text), { text, truncated: false, originalLength: 4 })
})

for (const character of ['a', '中', '😀']) {
  test(`agent reports reserve marker space only beyond the limit for ${character}`, () => {
    const limit = BACKGROUND_FINAL_TEXT_LIMIT
    const text = character.repeat(limit)
    const marker = '…😀'
    const exact = { text, truncated: false, originalLength: limit }
    assert.deepEqual(boundAgentReport(text), exact)
    assert.deepEqual(boundAgentReport(text, marker), exact)

    const over = text + '尾'
    assert.deepEqual(boundAgentReport(over), { text, truncated: true, originalLength: limit + 1 })
    assert.deepEqual(boundAgentReport(over, marker), {
      text: character.repeat(limit - 2) + marker, truncated: true, originalLength: limit + 1,
    })
  })
}

test('cancel requires exact own fields and an ordinary role; unknown keys have priority and unsafe names stay private', () => {
  const args = Object.freeze({ intent: 'cancel', childId: 'child-1', role: 'fixer' })
  assert.equal(invalidCancelArguments(args), undefined)
  for (const [input, field] of [
    [Object.create(args), 'intent'],
    [{ ...args, childId: ' child-1' }, 'childId'],
    [{ ...args, role: 'council' }, 'role'],
    [{ ...args, role: 'Fixer' }, 'role'],
    [{ ...args, childId: '', scope: [] }, 'scope'],
    [Object.defineProperty({ ...args }, 'prompt', { value: '' }), 'prompt'],
    [{ ...args, [Symbol('private')]: null }, 'arguments'],
    [{ ...args, 'private\ntext': 0 }, 'arguments'],
  ]) {
    assert.deepEqual(invalidCancelArguments(input), {
      status: 'failed', field, code: 'INVALID_ARGUMENT',
      message: 'cancel requires exactly intent, childId and the matching ordinary role',
      nextAction: 'Send only {intent: "cancel", childId, role} for the verified running child. Omit even empty extra fields.',
    })
  }
})
