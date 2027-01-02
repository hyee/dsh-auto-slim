import assert from 'node:assert/strict'
import test from 'node:test'
import { BACKGROUND_ACCEPTED_MESSAGE } from '../lib/dispatch-protocol.js'
import {
  COUNCIL_EARLY_GUIDANCE, COUNCIL_HANDOFF_GUIDANCE, renderCouncilEarlyReport, renderCouncilResult, renderReportReceipt, renderResult,
  renderWorkspaceStatus, sanitizeCouncilToolResult,
} from '../lib/orchestrator-render.js'
import { COUNCIL_CHECK_ROUTING } from '../lib/roles.js'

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

test('a completed dispatch displays a delivery note once without empty quotes or a second stage body', () => {
  const message = 'Delivery note'
  const stage = { status: 'completed', role: 'explorer', taskId: 't', childId: 'c', stopReason: 'completed', text: '' }
  for (const result of [{ ...stage, message }, { ...stage, message, stages: [stage] }]) {
    const before = structuredClone(result)
    const text = renderResult(result)[0].text
    assert.equal(text.split(message).length - 1, 1)
    assert.doesNotMatch(text, /""|deliveryKind|failureStage/)
    assert.deepEqual(result, before)
  }
  assert.match(renderResult(stage)[0].text, /""/)
})

test('only the matching last pipeline stage shares the top-level original', () => {
  const stage = { status: 'completed', role: 'oracle', taskId: 't2', childId: 'c2', attemptId: 'a2',
    stopReason: 'completed', text: 'same original', selection: { provider: 'p', model: 'm' }, extra: 'stage detail' }
  const earlier = { ...stage, taskId: 't1', childId: 'c1' }
  const project = last => {
    const result = { ...stage, extra: 'top detail', stages: [earlier, last] }
    const before = structuredClone(result)
    const text = renderResult(result)[0].text
    assert.deepEqual(result, before)
    assert.ok(text.includes('\n\nsame original\n\nStages:'))
    assert.match(text, /top detail/)
    const stages = JSON.parse(text.split('Stages:\n')[1].split('\n\n')[0])
    assert.deepEqual(stages[0], earlier)
    return stages[1]
  }
  const { text, ...metadata } = stage
  assert.deepEqual(project(stage), metadata)
  for (const delta of [
    { status: 'failed' }, { childId: 'other' }, { taskId: 'other' }, { attemptId: 'a1' }, { role: 'explorer' },
    { selection: { provider: 'p', model: 'other' } }, { text: text + ' ' }, { stopReason: 'error' },
    { childId: undefined }, { taskId: undefined }, { attemptId: undefined }, { text: undefined },
  ]) {
    const changed = { ...stage, ...delta }
    assert.deepEqual(project(changed), JSON.parse(JSON.stringify(changed)))
  }
})

test('failure projection preserves earlier attempts, distinct diagnostics and unknown data', () => {
  const owner = { role: 'oracle', taskId: 't', attemptId: 'a2', childId: 'c', stopReason: 'error' }
  const failure = { code: 'CHILD_ERROR', message: 'full error: ' + '细节'.repeat(5000) + ' END' }
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const attempt = { ...selection, ...failure, childId: 'c', stopReason: 'error', diagnostic: { trace: 'unmodified' } }
  const earlier = { ...attempt, childId: 'first', model: 'previous' }
  const result = { ...owner, status: 'failed', ...failure, selection, attempts: [earlier, attempt], nextAction: 'Do not retry.' }
  const render = value => {
    const before = structuredClone(value)
    const text = renderResult(value)[0].text
    assert.deepEqual(value, before)
    assert.ok(text.includes(failure.message))
    assert.match(text, /Next action: Do not retry\./)
    return text
  }
  const text = render({ ...result, stages: [result] })
  assert.equal(text.split(failure.message).length - 1, 2, 'the first attempt is independent even with the same error')
  assert.equal(text.split(failure.code).length - 1, 2)
  const extras = JSON.parse(text.split('\n\n').at(-1))
  const { message, code, ...metadata } = attempt
  assert.deepEqual(extras, { attemptId: 'a2', attempts: [earlier, metadata] })
  for (const delta of [
    { taskId: 'another' }, { childId: 'another' }, { role: 'explorer' }, { attemptId: 'a1' }, { status: 'completed' },
    { code: 'OTHER' }, { causeCode: 'AMBIGUOUS_DELIVERY' }, { message: message + ' ' }, { model: 'other' }, { provider: 'other' },
    { reasoningEffort: 'low' }, { stopReason: 'refusal' }, { childId: undefined }, { message: undefined },
  ]) {
    const changed = { ...attempt, ...delta }
    const view = render({ ...result, attempts: [earlier, changed] })
    assert.deepEqual(JSON.parse(view.split('\n\n').at(-1)).attempts, JSON.parse(JSON.stringify([earlier, changed])))
  }
  const distinct = { ...result, attempts: [earlier, { ...attempt, diagnostic: 'stage only' }] }
  const rendered = render({ ...result, stages: [distinct] })
  assert.deepEqual(JSON.parse(rendered.split('Stages:\n')[1].split('\n\n')[0])[0].attempts, distinct.attempts)
  assert.match(rendered, /stage only/)
  for (const delta of [{ childId: 'other' }, { attemptId: 'a3' }, { code: 'OTHER' }, { causeCode: 'OTHER' }, { message: 'stage error' }]) {
    const different = { ...result, ...delta }
    const view = render({ ...result, stages: [different] })
    assert.deepEqual(JSON.parse(view.split('Stages:\n')[1].split('\n\n')[0]), [different])
  }
})

test('rewritten acceptance and steer messages cannot stand in for a stage or attempt', () => {
  for (const fields of [
    { background: true, message: BACKGROUND_ACCEPTED_MESSAGE },
    { delivery: 'steer', deliveryState: 'queued', message: 'queued as a next-step steer update for the currently running child.' },
  ]) {
    const receipt = { status: 'accepted', role: 'oracle', childId: 'c', taskId: 't', code: 'QUEUED', ...fields }
    const attempt = { provider: 'p', model: 'm', childId: 'c', code: receipt.code, message: receipt.message }
    const text = renderResult({ ...receipt, attempts: [attempt], stages: [receipt] })[0].text
    assert.deepEqual(JSON.parse(text.split('Stages:\n')[1].split('\n\n')[0]), [receipt])
    assert.deepEqual(JSON.parse(text.split('\n\n').at(-1)).attempts, [attempt])
  }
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

test('ordinary background receipt stays compact and actionable without route guidance', t => {
  const receipt = Object.freeze({
    status: 'accepted', background: true, role: 'fixer', childId: 'slim-bg', taskId: 'task-bg', attemptId: 'a1',
    selection: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }, message: BACKGROUND_ACCEPTED_MESSAGE,
  })
  const text = renderResult(receipt)[0].text
  const [header, hint, extra] = text.split('\n\n')
  assert.match(header, /Role: fixer\nChild: slim-bg\nTask: task-bg\nRoute: provider-a\/model-a \(effort: high\)/)
  assert.deepEqual(JSON.parse(extra), { background: true, attemptId: 'a1' })
  assert.match(hint, /not a result.*notice is best effort.*If missing when ready to stop waiting/)
  assert.match(hint, /verified read-only status entry once \(id=exact taskId\).*Do not poll.*Unknown\/unreconciled: no re-dispatch or resume/)
  assert.doesNotMatch(text, /slim_auto_task_status|subagent-settled/)
  const bytes = Buffer.byteLength(hint)
  t.diagnostic(`UTF-8 bytes: background hint ${bytes}, full receipt ${Buffer.byteLength(text)}`)
  assert.ok(bytes <= 220, 'previous fixed explanation was 460 bytes')
  assert.equal(renderResult({ ...receipt, message: undefined })[0].text, text)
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

function retriedSeat(id) {
  const completed = {
    status: 'completed', started: true, verifiedTerminal: true, childId: `${id}-retry`,
    stopReason: 'completed', text: 'Same final original.\nFull evidence.',
  }
  return {
    id, role: `councillor-${id}`, taskId: `task-${id}`, ...completed, attempts: 2,
    attemptHistory: [
      {
        attemptId: 'a1', status: 'failed', started: true, verifiedTerminal: true, childId: `${id}-first`,
        stopReason: 'error', code: 'CHILD_ERROR', message: 'child ended with stopReason "error"', text: `${id} partial original`,
      },
      { attemptId: 'a2', ...completed },
    ],
  }
}

test('early previews count Unicode code points, preserve raw citations and only flag omitted text', () => {
  const prefix = '证据 "dir\\file.js:42"\n'
  const exact = prefix + 'a'.repeat(4095 - prefix.length) + '😀'
  for (const tail of ['', '🌍']) {
    const [{ text }] = renderCouncilEarlyReport('job-1', 'beta', exact + tail)
    assert.equal(text.includes('remainder omitted'), tail !== '')
    assert.ok(text.endsWith('\n' + exact))
    assert.equal(text.includes('🌍'), false)
  }
})

test('main handoff shows each seat original once, retaining retry history and a single routing instruction', () => {
  const value = {
    status: 'ready_for_main', mode: 'main', instructions: `Verify claims.\n- ${COUNCIL_CHECK_ROUTING}\n- Decide by evidence.`,
    seats: [retriedSeat('alpha'), retriedSeat('beta')],
  }
  const original = structuredClone(value)
  const text = renderCouncilResult(value)[0].text
  assert.ok(text.includes(value.instructions))
  assert.equal(text.split(COUNCIL_CHECK_ROUTING).length - 1, 1)
  assert.ok(text.includes(COUNCIL_HANDOFF_GUIDANCE))
  assert.doesNotMatch(text, /From the first confirmed report|Verify cited evidence immediately|No edits, synthesis or verdicts before/)
  assert.ok(!COUNCIL_EARLY_GUIDANCE.includes(COUNCIL_CHECK_ROUTING))
  assert.ok(Buffer.byteLength(COUNCIL_EARLY_GUIDANCE) < 800)
  assert.match(COUNCIL_EARLY_GUIDANCE, /Only root.*verified entries.*read-only specialists only.*writers only for authorized tests or reproduction/)
  assert.equal(text.match(/Same final original/g).length, 2)
  for (const seat of value.seats) {
    assert.ok(text.includes(`Seat ${seat.id} [completed] (childId ${seat.childId})\n${seat.text}`))
    assert.ok(text.includes(seat.attemptHistory[0].text))
  }
  assert.equal(text.match(/"attemptId": "a1",\s+"status": "failed"/g).length, 2)
  assert.equal(text.match(/"attemptId": "a2",\s+"status": "completed"/g).length, 2)
  assert.deepEqual(value, original)
})

test('main handoff keeps different attempt text and failed text even when identical to the seat original', () => {
  const seat = retriedSeat('alpha')
  seat.attemptHistory[0].text = seat.text
  seat.attemptHistory[1].text = 'Different attempt output.'
  const text = renderCouncilResult({ status: 'ready_for_main', seats: [seat] })[0].text
  assert.equal(text.match(/Same final original/g).length, 2)
  assert.match(text, /Different attempt output\./)
  assert.ok(text.includes(COUNCIL_CHECK_ROUTING))
})

test('failed synthesis retains warnings, identifiers and prior attempt errors without replaying originals', () => {
  const value = {
    status: 'failed', mode: 'independent', code: 'COUNCIL_SYNTHESIS_FAILED', message: 'Synthesis failed.',
    validSeats: 1, singleOpinion: true, warnings: ['single opinion: not a council consensus'],
    seats: [retriedSeat('alpha')], originals: ['private original'],
    synthesizer: { taskId: 'task-synth', attemptId: 'a1', childId: 'synth-child', status: 'failed', code: 'SYNTH_ERROR' },
  }
  const original = structuredClone(value)
  const text = renderCouncilResult(value)[0].text
  assert.match(text, /Council review status: failed \(COUNCIL_SYNTHESIS_FAILED\)/)
  assert.match(text, /Synthesis failed\./)
  assert.match(text, /single opinion: not a council consensus/)
  assert.match(text, /Seat alpha \[completed\].*task-alpha.*alpha-retry/)
  assert.match(text, /a1.*alpha-first.*CHILD_ERROR.*child ended with stopReason/)
  assert.match(text, /task-synth.*synth-child.*SYNTH_ERROR/)
  assert.doesNotMatch(text, /Complete council result|Same final original|partial original|private original/)
  assert.match(text, /No council conclusion was produced/)
  assert.deepEqual(value, original)
})

test('cancellation reports an unverified stop and attempt evidence, not partial or completed bodies', () => {
  const attempt = {
    status: 'unverified', started: true, verifiedTerminal: false, childId: 'beta-child', stopReason: 'aborted',
    code: 'ABORT_UNVERIFIED', reason: 'stop-unconfirmed', message: 'Child disposal not confirmed.',
  }
  const value = {
    status: 'aborted', mode: 'main', code: 'COUNCIL_WAIT_TIMEOUT', message: 'Council timed out.',
    seats: [retriedSeat('alpha'), {
      id: 'beta', taskId: 'task-beta', ...attempt, code: 'COUNCIL_WAIT_TIMEOUT', message: 'council was cancelled',
      attempts: 1, attemptHistory: [{ attemptId: 'a1', ...attempt, text: 'unverified output' }],
    }],
  }
  const original = structuredClone(value)
  const text = renderCouncilResult(value)[0].text
  assert.match(text, /Council review status: aborted \(COUNCIL_WAIT_TIMEOUT\)/)
  assert.match(text, /Council timed out\./)
  assert.match(text, /Seat beta \[unverified\].*task-beta.*council was cancelled/)
  assert.match(text, /a1.*beta-child.*ABORT_UNVERIFIED.*stop-unconfirmed.*Child disposal not confirmed/)
  assert.doesNotMatch(text, /Complete council result|Same final original|partial original|unverified output/)
  assert.match(text, /No council conclusion was produced/)
  assert.deepEqual(value, original)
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
