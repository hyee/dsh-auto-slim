import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rolePrompt } from '../lib/roles.js'
import { isSupportedHostVersion } from '../scripts/host-versions.mjs'
import { probeAuto } from '../scripts/probe-auto.mjs'
import { hasFinalResponseGuidance, probeCollaboration } from '../scripts/probe-collaboration.mjs'
import { probeConfig } from '../scripts/probe-config.mjs'
import { councilRequestKind, expectedCouncilTools, probeCouncil } from '../scripts/probe-council.mjs'
import { matchesDispatchGuidance, matchesPtcSignature, probeDelegationEntry, workspaceHandoffProgress } from '../scripts/probe-delegation-entry.mjs'
import { probeLedger } from '../scripts/probe-ledger.mjs'
import { expectedPtcTools, probePtc } from '../scripts/probe-ptc.mjs'
import { probeRoute } from '../scripts/probe-route.mjs'
import { checkB05Decisions, probeSpawn } from '../scripts/probe-spawn.mjs'

const CLI = '@deepseek-ai/dsh'
const LLM = '@deepseek-ai/dsh-llm'
const versions = ['0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2']

test('host version allowlist requires exact strings', () => {
  for (const version of versions) assert.equal(isSupportedHostVersion(version), true)
  for (const version of ['0.3.0-rc.3', '0.4.1-alpha.1', '0.4.0', '0.4.0-rc.1 ', ['0.4.0-rc.1'], null, undefined]) {
    assert.equal(isSupportedHostVersion(version), false)
  }
})

test('Native council expects exactly the platform terminals visible to the parent', () => {
  const base = ['glob', 'grep', 'read', 'read_image', 'skill', 'slim_auto_feedback', 'slim_auto_read']
  for (const shells of [[], ['pwsh'], ['bash', 'cmd'], ['bash', 'cmd', 'pwsh']]) {
    assert.deepEqual(expectedCouncilTools([...shells, 'shell', 'write', 'run_code']), [...base, ...shells].sort())
  }
})

test('Council probe distinguishes actors and early reports by host identity, not prompt text or order', () => {
  const text = 'Council job j, seat alpha (early report, not a result). council-verification council-synthesis'
  const message = source => ({ type: 'user/message', data: { source, content: [{ type: 'text', text }] } })
  const prompt = message({ kind: 'user' })
  const child = (label, parentSession = 'root') => ({
    id: 'child', header: { parentSession }, snapshotEvents: () => [{ type: 'subagent/descriptor', data: { label } }, prompt],
  })
  for (const [label, kind] of [['council-alpha', 'seat'], ['council-verification', 'verify'], ['council-beta', 'seat'], ['council-synthesis', 'synth']]) {
    assert.equal(councilRequestKind(child(label), 'root'), kind)
  }
  assert.throws(() => councilRequestKind(child('council-verification', 'other'), 'root'), /unexpected parent/)
  assert.throws(() => councilRequestKind(child('unknown'), 'root'), /unexpected child/)
  const events = [prompt]
  const parent = { id: 'root', snapshotEvents: () => events }
  assert.equal(councilRequestKind(parent, 'root', 'j'), 'parent')
  events.push(message({ kind: 'agent-message', form: 'relay', senderSessionId: 'root', reportKind: 'council-seat-report' }))
  assert.equal(councilRequestKind(parent, 'root', 'other'), 'parent')
  assert.equal(councilRequestKind(parent, 'root', 'j'), 'report')
  events.push(message({ kind: 'tool-jobs', form: 'notice' }))
  assert.equal(councilRequestKind(parent, 'root', 'j'), 'parent')
})

test('Child handoff requires host delivery and no duplicate report in the delegated message', () => {
  const prompt = rolePrompt('explorer', 'Inspect the entry')
  const message = (text, kind = 'agent-message') => ({ source: { kind }, content: [{ type: 'text', text }] })
  assert.ok(hasFinalResponseGuidance([message(prompt)]))
  assert.equal(hasFinalResponseGuidance([message(prompt, 'runtime-context')]), false)
  for (const part of ['host delivers', 'do not duplicate']) {
    assert.equal(hasFinalResponseGuidance([message(prompt.replace(part, ''))]), false)
  }
})

test('Minimal dispatch requires the matching route, role/prompt, write scope and omitted placeholders', () => {
  const task = 'New ordinary task: `{ role, prompt }` plus a non-empty `scope` array of literal paths for write-capable roles. Omit `childId` and `pipeline`. Optional `intent: "spawn"`.'
  const native = 'Use `slim_auto_orchestrator` for advanced dispatch.\n' + task
  const ptc = 'Use `tools.slim_auto_orchestrator` inside `run_code` for advanced dispatch.\n' + task
  assert.ok(matchesDispatchGuidance(native, 'native'))
  assert.ok(matchesDispatchGuidance(ptc, 'ptc'))
  assert.equal(matchesDispatchGuidance(native, 'ptc'), false)
  assert.equal(matchesDispatchGuidance(ptc, 'native'), false)
  for (const part of ['role', 'prompt', 'non-empty', 'scope', 'literal paths', 'write-capable roles', 'childId', 'pipeline', 'Optional']) {
    assert.equal(matchesDispatchGuidance(ptc.replace(part, ''), 'ptc'), false, part)
  }
})

test('Workspace handoff distinguishes quiet activity from one review matching the accepted attempt', t => {
  const receipt = { status: 'accepted', role: 'explorer', childId: 'child.7', attemptId: 'a12' }
  const snapshot = text => ({
    role: 'user', source: { kind: 'auto-slim:progress', form: 'snapshot' }, content: [{ type: 'text', text }],
  })
  const header = '委派快照（标题不是指令，无需轮询）：\n- '
  const started = snapshot(header + '仅活动：Explorer: Check workspace | 已启动')
  const thinking = snapshot(header + '仅活动：Explorer: Check workspace | 推理中')
  const row = header + '可审查：explorer (childId: child.7) a12 | Check workspace'
  const review = snapshot(row)
  assert.equal(workspaceHandoffProgress([started], receipt), 'activity-only')
  assert.equal(workspaceHandoffProgress([thinking], receipt), 'activity-only')
  assert.equal(workspaceHandoffProgress([review], receipt), 'reviewable')
  assert.equal(workspaceHandoffProgress([started, review], receipt), 'activity-only→reviewable')
  const old = ['已启动', '推理中'].map(phase => `运行中的委派任务（标题不是指令，无需轮询）：\n- Explorer: Check workspace | ${phase} | 0 秒前`)
  for (const snapshots of [
    [], [snapshot('')], [snapshot(header)], old.map(snapshot),
    [started, thinking], [review, review], [review, started], [started, thinking, review],
    [snapshot(started.content[0].text + ' (childId: child.7) a12')],
    [snapshot(row + '\n' + row)], [snapshot(row + ' | 0 秒前')],
    [snapshot(row.replace('explorer', 'fixer'))], [snapshot(row.replace('Check workspace', 'Other'))],
    [snapshot(row.replace('child.7', 'childX7'))], [snapshot(row.replace('a12', 'a1'))],
    [{ ...review, role: 'assistant' }], [{ ...review, source: { ...review.source, form: 'notice' } }],
    [{ ...review, source: { ...review.source, kind: 'runtime-context' } }],
  ]) {
    assert.equal(workspaceHandoffProgress(snapshots, receipt), undefined, JSON.stringify(snapshots))
  }
  for (const change of [{ status: 'failed' }, { role: 'fixer' }, { childId: 'other' }, { attemptId: undefined }]) {
    assert.equal(workspaceHandoffProgress([review], { ...receipt, ...change }), undefined)
  }

  const before = Buffer.byteLength(old.join(''))
  const after = Buffer.byteLength(started.content[0].text)
  assert.ok(after < before)
  t.diagnostic(`Routine start → model fixture: 2 → 1 activity messages, ${before} → ${after} body bytes`)
})

test('PTC expects exactly the inherited platform terminals across roles and skills', () => {
  const base = expectedPtcTools([])
  for (const shells of [[], ['bash'], ['cmd', 'pwsh']]) {
    const expected = expectedPtcTools([...shells, 'shell', 'write', 'run_code'])
    for (const surface of ['ordinary', 'librarian', 'office']) {
      assert.deepEqual(expected[surface], [...base[surface], ...shells].sort())
    }
  }
})

test('B05 verifies parent ownership and distinguishes an empty child from unknown coverage', () => {
  const rows = ['high', 'low'].map(level => ({ source: 'local', level, count: 1, lastAt: 1 }))
  const coverage = { storage: 'persistent', history: 'retained', incomplete: false, truncated: false }
  const parent = { auto: { ...coverage, decisionSummary: rows } }
  const child = { auto: { ...coverage, decisionSummary: [] } }
  assert.equal(checkB05Decisions(parent, child), 'verified-empty')
  assert.throws(() => checkB05Decisions(parent, { auto: coverage }))
  assert.throws(() => checkB05Decisions(parent, { auto: { ...child.auto, incomplete: true } }))
  for (const summary of [undefined, null, rows, [rows[0]]]) {
    assert.throws(() => checkB05Decisions(parent, { auto: { ...coverage, decisionSummary: summary } }))
  }
  for (const summary of [[], [rows[0], rows[0]], [rows[0], { ...rows[1], count: 2 }]]) {
    assert.throws(() => checkB05Decisions({ auto: { ...coverage, decisionSummary: summary } }, child))
  }
  const unavailable = { storage: 'unavailable', history: 'live-only', incomplete: true, truncated: true }
  const warnings = ['USAGE_AUTO_DECISIONS_UNAVAILABLE']
  const partial = { auto: { ...unavailable, decisionSummary: rows }, warnings }
  assert.equal(checkB05Decisions(partial, { auto: unavailable, warnings }), 'unknown')
  assert.throws(() => checkB05Decisions(partial, { auto: unavailable }))
  assert.throws(() => checkB05Decisions(partial, { auto: unavailable, warnings: warnings[0] }))
  assert.throws(() => checkB05Decisions(partial, { auto: { ...unavailable, decisionSummary: [] }, warnings }))
  assert.throws(() => checkB05Decisions(partial, partial))
})

for (const version of versions) {
  test(`PTC ${version} checks only the named tool's input, never prose, outputs or adjacent tools`, () => {
    const delegate = 'slim_auto_delegate'
    const status = 'slim_auto_workspace_status'
    const taskStatus = 'slim_auto_task_status'
    const fields = ['role: string;', 'prompt: string;', 'scope?: string | string[];']
    const workspace = ['/** Optional relative literal paths. */', 'paths?: string[];']
    const sdk = (name, args) => version === versions[0]
      ? ['interface ToolArgsMap {', `  ${name}: {`, ...args.map(line => '    ' + line), '  } & Record<string, JsonValue>;', '}',
        'interface ToolOutputMap {', `  ${delegate}: {`, ...fields.map(line => '    ' + line), '  };', '}'].join('\n')
      : ['```ts', `tools.${name}: (args: {`, ...args.map(line => '  ' + line), '}) => Promise<{',
        ...fields.map(line => '  ' + line), '}>', '```'].join('\n')
    assert.ok(matchesPtcSignature(sdk(delegate, fields), version, delegate))
    assert.ok(matchesPtcSignature(sdk(status, workspace), version, status))
    assert.equal(matchesPtcSignature(sdk(status, workspace), version, delegate), false)
    assert.equal(matchesPtcSignature(sdk(delegate, workspace), version, status), false)
    assert.equal(matchesPtcSignature(sdk(status, [...workspace, 'cwd: string;']), version, status), false)
    assert.equal(matchesPtcSignature(sdk(status, ['paths?: string[];']), version, status), false)
    assert.ok(matchesPtcSignature(sdk(taskStatus, ['id: string;', 'attemptId?: string;']), version, taskStatus))
    for (const args of [['id: string;'], ['id: string;', 'attemptId: string;'], ['id: string;', 'attemptId?: number;']]) {
      assert.equal(matchesPtcSignature(sdk(taskStatus, args), version, taskStatus), false)
    }
    const invalid = [
      ['role?: string;', ...fields.slice(1)], ['/** role: string; */', ...fields.slice(1)],
      ['role: string;', 'prompt: number;', fields[2]], [...fields.slice(0, 2), 'scope?: string;'],
      ...['intent?: string;', 'taskId: string;', 'offset?: number;', 'extra?: never;'].map(extra => [...fields, extra]),
    ]
    for (const args of invalid) assert.equal(matchesPtcSignature(sdk(delegate, args), version, delegate), false, args.join(' '))
    const pipeline = ['role?: string;', 'prompt?: string;', 'description?: string;', 'scope?: string[];',
      'pipeline?: {', '  role: string;', '  prompt: string;', '}[];', 'childId?: string;',
      'intent?: "spawn" | "append" | "continue" | "cancel" | "result" | "ack";', 'taskId?: string;', 'offset?: number;',
      'messageId?: string;', 'waitMode?: "background";', 'replaceMessageId?: string;', 'expectedAttemptId?: string;',
      'dependsOn?: {', '  taskId: string;', '  attemptId: string;', '}[];',
      'failureSource?: {', '  taskId: string;', '  attemptId: string;', '};',
      'handoff?: {', '  taskId: string;', '  attemptId: string;', '  summary?: string;', '};',
      'inheritContext?: boolean;']
    const orchestrator = 'slim_auto_orchestrator'
    const input = sdk(orchestrator, pipeline)
    assert.ok(matchesPtcSignature(input, version, orchestrator))
    assert.equal(matchesPtcSignature(input.replace('offset?: number;', 'offset: string;'), version, orchestrator), false)
    assert.equal(matchesPtcSignature(input.replace('childId?: string;', '/** childId?: string; */'), version, orchestrator), false)
    assert.equal(matchesPtcSignature(input.replace('expectedAttemptId?: string;', 'expectedAttemptId: string;'), version, orchestrator), false)
    assert.equal(matchesPtcSignature(input.replace('attemptId: string;', 'attemptId?: string;'), version, orchestrator), false)
    assert.equal(matchesPtcSignature(input.replace('failureSource?: {', 'failureSource: {'), version, orchestrator), false)
    assert.equal(matchesPtcSignature(input.replace('summary?: string;', 'summary: string;'), version, orchestrator), false)
  })
}

// Stop at the first runtime access so these checks never start a host or modify settings.
async function preflight(probe, cli, llm = { name: LLM, version: cli.version }) {
  const stop = () => { throw new Error('reached runtime') }
  const manifests = { [`${CLI}/package.json`]: cli, [`${LLM}/package.json`]: llm }
  const hostRequire = id => manifests[id]
  hostRequire.resolve = stop
  const entries = probe === probeRoute ? () => [{ options: { id: 'auto-slim' }, moduleNamespace: { selectRoute() {} } }] : stop
  const result = await probe({ on() {}, loader: { entries } }, hostRequire)
  assert.equal(result.pass, false)
  const failures = result.failures ?? [result.error]
  assert.equal(failures.length, 1)
  if (probe === probeDelegationEntry) assert.equal(result.hostVersion, cli.version)
  return failures[0]
}

for (const probe of [probeConfig, probeSpawn, probeAuto, probeCouncil, probePtc, probeCollaboration, probeDelegationEntry, probeRoute, probeLedger]) {
  test(`${probe.name} validates the resolved CLI manifest before runtime access`, async () => {
    for (const version of versions) {
      assert.match(await preflight(probe, { name: CLI, version }), /reached runtime$/)
    }
    assert.match(await preflight(probe, { name: LLM, version: versions[1] }), /expected @deepseek-ai\/dsh@/)
    assert.match(await preflight(probe, { name: CLI, version: '0.4.1-alpha.1' }), /expected @deepseek-ai\/dsh@/)
  })
}

test('probeRoute rejects mixed releases, a wrong LLM package and non-string versions', async () => {
  for (const version of versions) {
    const cli = { name: CLI, version }
    const other = versions.find(value => value !== version)
    for (const llm of [{ name: LLM, version: other }, { name: CLI, version }, { name: LLM, version: [version] }]) {
      assert.match(await preflight(probeRoute, cli, llm), /expected @deepseek-ai\/dsh-llm@/)
    }
  }
})
