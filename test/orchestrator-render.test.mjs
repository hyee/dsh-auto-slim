import assert from 'node:assert/strict'
import test from 'node:test'
import { BACKGROUND_ACCEPTED_MESSAGE } from '../lib/dispatch-protocol.js'
import {
  renderCouncilResult, renderReportReceipt, renderResult, renderWorkspaceStatus, sanitizeCouncilToolResult,
} from '../lib/orchestrator-render.js'

const block = text => [{ type: 'text', text }]

test('delegation orders route, error, advisory, stage, failure notice and extra fields in one text block', () => {
  const value = Object.freeze({
    status: 'failed', role: 'fixer', selection: { model: 'm' }, code: 'LIMIT', field: 'scope',
    nextAction: 'Stop.', message: 'No changes.', scopeAudit: { outOfScopePaths: ['other'], shellTools: ['pwsh'] },
    stages: ['first'], remaining: 0,
  })
  assert.deepEqual(renderResult(value), block([
    'Delegation failed (LIMIT).', 'Role: fixer', 'Route: ?/m', 'Field: scope', 'Next action: Stop.', '', 'No changes.', '',
    'Scope audit (advisory, non-blocking): out-of-scope write targets: other; shell/terminal calls observed (paths not inspected): pwsh. Observed calls may include denied requests and are not proof that files changed. Review touched artifacts if needed.',
    '', 'Stages:', '[\n  "first"\n]', '', 'This delegation did not complete successfully. Report it as failed/aborted; do not claim it finished.',
    '', '{\n  "remaining": 0\n}',
  ].join('\n')))
  assert.deepEqual(renderResult('raw'), block('raw'))
  assert.deepEqual(renderResult({ status: 'pending', intent: 'cancel' }), block('Cancellation requested; termination is not confirmed.\n\n{\n  "intent": "cancel"\n}'))
})

test('background receipt replaces only the stock message; steer and recovery take precedence', () => {
  const receipt = { status: 'accepted', background: true, message: `Visible. ${BACKGROUND_ACCEPTED_MESSAGE}` }
  const text = renderResult(receipt)[0].text
  assert.match(text, /^Delegation accepted; the child is still running in the background\.\n\nVisible\.\n\nThis receipt is not a result:/)
  assert.ok(!text.includes(BACKGROUND_ACCEPTED_MESSAGE))
  assert.match(renderResult({ ...receipt, recoveryPending: true })[0].text, /^Delegation accepted; automatic continuation pending\./)
  const steer = renderResult({ ...receipt, recoveryPending: true, delivery: 'steer', deliveryState: 'unconfirmed' })[0].text
  assert.match(steer, /^Steer receipt; delivery state: unconfirmed\./)
  assert.match(steer, /do not assume the child received it or that it was withdrawn/)
})

test('report does not echo accepted evidence; a failed send keeps its diagnostic', () => {
  assert.deepEqual(renderReportReceipt({ status: 'accepted', kind: 'evidence', message: 'private', messageId: 'm', delivery: 'quiet' }), block([
    'Parent report accepted (evidence).', 'Inbox method: quiet (next boundary, no wake)',
    'Acceptance means the report was queued for the verified parent; it does not mean the parent read, acknowledged, or acted on it. This is not a completion result and grants no permission.',
    'This evidence report was queued quietly without waking the parent; it may wait until the parent next reaches that step/turn boundary or is otherwise woken.',
    'messageId: m',
  ].join('\n')))
  assert.deepEqual(renderReportReceipt({ status: 'unconfirmed', code: 'X', message: 'Check.', deliveryState: 'unconfirmed' }),
    block('Parent report delivery could not be confirmed.\nCode: X\n\nCheck.\nDelivery state: unconfirmed'))
})

test('independent synthesis excludes raw seats while main synthesis includes failures', () => {
  const completed = Object.freeze({ status: 'completed', mode: 'independent', text: 'Final.', seats: ['private'], originals: ['secret'] })
  assert.deepEqual(sanitizeCouncilToolResult(completed), { status: 'completed', mode: 'independent', text: 'Final.' })
  assert.deepEqual(renderCouncilResult(completed), block('Council review status: completed (mode: independent).\n\nFinal.\n\nPresent only the synthesized result above; do not re-synthesize or supplement it with raw seat material.'))
  const main = { status: 'ready_for_main', seats: [{ id: 'a', status: 'failed', code: 'NO' }] }
  assert.equal(sanitizeCouncilToolResult(main), main)
  assert.match(renderCouncilResult(main)[0].text, /- Seat a \[failed\]\n\{\n  "code": "NO"\n\}/)
})

test('workspace output preserves the exact cap and does not imply a clean tree on rendering failure', () => {
  const json = JSON.stringify({ path: 'x'.repeat(40000) }, null, 2)
  assert.deepEqual(renderWorkspaceStatus(JSON.parse(json)), block(json.slice(0, 40000)
    + '\n\n[Workspace status output was truncated. Incomplete output is not evidence of a clean worktree or empty occupancy.]'))
  assert.deepEqual(renderWorkspaceStatus(1n), block('Workspace status could not be rendered.'))
})

test('workspace status counts JSON quotes within the character budget', () => {
  const prefix = 'x'.repeat(39997) + '😀'
  const notice = '\n\n[Workspace status output was truncated. Incomplete output is not evidence of a clean worktree or empty occupancy.]'
  assert.deepEqual(renderWorkspaceStatus(prefix), block(`"${prefix}"`))
  assert.deepEqual(renderWorkspaceStatus(prefix + '中'), block(`"${prefix}中${notice}`))
})
