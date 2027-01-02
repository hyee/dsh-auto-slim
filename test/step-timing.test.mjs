import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveDynamicEffort } from '../lib/auto.js'
import { createTaskLedger } from '../lib/task-ledger.js'
import { probeStepTiming } from '../scripts/probe-step-timing.mjs'

test('missing host is unverified, not a negative probe or permission to run per step', async () => {
  const result = await probeStepTiming('')
  assert.equal(result.status, 'unverified')
  assert.equal(result.effectiveTrigger, 'turn')
})

test('AgentLoop captures effort before pre-step, including parallel continuation and retry', {
  skip: !process.env.DSH_HOST_ROOT?.trim() && 'set DSH_HOST_ROOT to probe the installed AgentLoop',
  timeout: 30_000,
}, async t => {
  const result = await probeStepTiming()
  t.diagnostic(`AgentLoop ${result.version}: ${result.reason}`)
  assert.equal(result.effectiveTrigger, 'next-step')
  assert.deepEqual(result.main, { turn: 'supported', step: 'supported', adaptive: 'supported' })
  assert.equal(result.otherExecutors, 'unverified')
  for (const [mode, entry, effort] of [['local', 'high', 'low'], ['model', 'low', 'high']]) {
    const { turn, step, adaptive, preset, chain } = result.observations[mode]
    assert.deepEqual(turn.requests, [entry])
    assert.deepEqual(turn.suggestions, [effort])
    assert.deepEqual(turn.selections, [effort, entry])
    assert.equal(turn.current, entry, 'a single step never consumed the task choice')
    for (const observation of [step, adaptive, preset]) {
      assert.deepEqual(observation.requestSteps, [1, 2, 2])
      assert.deepEqual(observation.requests, [entry, effort, effort])
      const final = observation === preset ? entry : 'max'
      assert.deepEqual(observation.selections, [effort, final])
      assert.equal(observation.current, final)
      assert.equal(observation.judges, mode === 'local' ? 0 : 1)
    }
    const raised = mode === 'local' ? 'high' : 'max'
    assert.deepEqual(chain.turn.requests, [entry, ...Array(6).fill(effort)])
    assert.deepEqual(chain.turn.suggestions, [effort])
    assert.deepEqual(chain.turn.selections, [effort])
    assert.equal(chain.turn.current, effort)
    for (const trigger of ['step', 'adaptive']) {
      const run = chain[trigger]
      const perStep = trigger === 'step'
      assert.deepEqual(run.requestSteps, [1, 2, 2, 3, 3, 4, 5])
      assert.deepEqual(run.requests, [entry, effort, effort, raised, raised, effort, effort])
      assert.deepEqual(run.selections, [effort, raised, effort, raised, effort])
      assert.equal(run.current, effort, 'terminal proposal must not leak into the next turn')
      assert.deepEqual(run.suggestions, perStep ? [effort, raised, effort, effort, raised] : [effort, raised, effort, raised])
      assert.deepEqual(run.phases, mode === 'local' ? [] : perStep
        ? ['entry', 'tool-failure', 'working', 'working', 'tool-failure']
        : ['entry', 'tool-failure', 'working', 'tool-failure'])
    }
  }
  assert.deepEqual(result.empty.requests, [])
  assert.equal(result.rewrite.locked, true)
  assert.deepEqual(result.rewrite.requests, [])
  assert.deepEqual(result.manual.requests, ['low'])
  assert.deepEqual(result.manual.selections, ['max'])
  assert.equal(result.manual.current, 'max')
  for (const stopped of [result.rejected, result.cancelled]) {
    assert.deepEqual(stopped.proposed, ['low', 'high'])
    assert.deepEqual(stopped.requests, ['low'])
    assert.equal(stopped.current, 'low')
    assert.deepEqual(stopped.selections, ['high', 'low'])
    assert.equal(stopped.judges, 1)
  }
})

test('cancelled waiter, changed preset and restored pending claim consume one logical task budget', async t => {
  const records = new Map()
  function open(table) {
    const ledger = createTaskLedger({ storageDomain: { async open() {
      return { table: () => table, async close() {} }
    } } })
    table.put = async (key, value) => table.set(key, structuredClone(value))
    t.after(() => ledger.close())
    return ledger
  }
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0
  const options = {
    task: 'Fix a typo', taskId: 'one-task', sessionId: 'one-session', revision: 1,
    route: { provider: 'probe', model: 'offline' }, supportedEfforts: ['low', 'high'],
    config: { auto: { mode: 'model', trigger: 'step', failure: 'default' } },
    ledger: open(records),
    llm: { async prepareCall(config) {
      return { config, async *stream() {
        calls++
        started.resolve()
        await release.promise
        yield { type: 'text-delta', index: 0, text: 'high' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    } },
  }
  const controller = new AbortController()
  t.after(() => release.resolve())
  const first = resolveDynamicEffort({ ...options, signal: controller.signal })
  await started.promise
  const interrupted = structuredClone(records)
  assert.equal([...interrupted.values()][0].judgement.status, 'pending')
  const next = { ...options, revision: 2, config: { auto: { mode: 'model', trigger: 'adaptive', failure: 'default' } } }
  const shared = resolveDynamicEffort(next)
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  release.resolve()
  assert.equal((await shared).effort, 'high')
  assert.equal((await resolveDynamicEffort(next)).effort, 'high')
  const recovered = await resolveDynamicEffort({ ...next, ledger: open(interrupted) })
  assert.equal(recovered.effort, undefined)
  assert.match(recovered.reason, /pending|interrupted/)
  assert.equal(calls, 1)
})
