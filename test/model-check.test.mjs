import assert from 'node:assert/strict'
import test from 'node:test'
import { createModelCheckHandler, MODEL_CHECK_PATH, runModelChecks } from '../lib/model-check.js'

const route = model => ({ provider: 'test-provider', model })
const main = { id: 'main', route: 'inherit', effort: 'dynamic' }
const plan = (extra = [], judgeModel = route('judge')) => ({ targets: [main, ...extra], auto: { judgeModel, timeoutMs: 1000 } })
const request = (body, init = {}) => new Request(`http://localhost${MODEL_CHECK_PATH}`, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' }, ...init,
})
function fixture({ judgement = 'high', finish = { kind: 'stop' }, noLevels = false } = {}) {
  const calls = [], attempts = []
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ ...route('main'), reasoningEffort: 'low' }) },
    llm: {
      async isModelInCatalog(_provider, model) { return model !== 'missing' },
      async resolveModelInfo() { return { reasoning: { efforts: noLevels ? [] : [{ id: 'low' }, { id: 'high' }] } } },
      async resolveCallConfig(config) { return config },
      async prepareCall(config) {
        attempts.push(config)
        if (config.reasoningEffort === 'off' || config.reasoningEffort === 'unsupported') {
          throw Object.assign(new Error('private adapter error'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
        }
        return { config, async *stream(options) {
          calls.push(options)
          const judging = typeof options.system === 'string'
          yield { type: 'text-delta', text: judging ? judgement : 'OK' }
          yield { type: 'finish', reason: judging ? { kind: 'stop' } : finish }
        } }
      },
    },
  }
  return { ctx, calls, attempts, ...createModelCheckHandler(ctx) }
}

test('streams only synthetic inputs and deduplicates identical model and judge checks', async () => {
  const { handle, calls, attempts } = fixture()
  const response = await handle(request(plan([{ ...main, id: 'oracle' }])))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const report = await response.json()
  assert.deepEqual(report.rows.map(row => [row.id, row.modelCheck.status, row.judge.status, row.judge.effort]),
    [['main', 'passed', 'passed', 'high'], ['oracle', 'passed', 'passed', 'high']])
  assert.equal(calls.length, 3)
  assert.equal(report.rows[0].modelCheck.latencySamples, 2)
  assert.ok(Number.isSafeInteger(report.rows[0].modelCheck.averageLatencyMs))
  assert.deepEqual(report.rows[0].modelCheck, report.rows[1].modelCheck)
  assert.equal(report.rows[0].judge.averageLatencyMs, undefined)
  assert.deepEqual(attempts.filter(item => item.model === 'judge').map(item => item.reasoningEffort), ['off', undefined])
  for (const call of calls) {
    assert.deepEqual(call.tools, [])
    assert.equal(call.sessionId, undefined)
    assert.equal(call.messages.length, 1)
    assert.equal(call.messages[0].content[0].text, call.system ? 'Fix a typo in a status message.' : 'Reply with the word OK.')
  }
})

test('mean latency excludes failed probes and does not erase a successful check', async () => {
  const input = { targets: [{ ...main, effort: 'default' }], auto: null }
  for (const sample2Fails of [false, true]) {
    const { ctx } = fixture()
    let sample = 0, clock = 0
    ctx.llm.prepareCall = async config => ({ config, async *stream() {
      const first = ++sample === 1
      clock += first ? 35 : 105
      if (!first && sample2Fails) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH' } } }
        return
      }
      yield { type: 'text-delta', text: 'OK' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } })
    const result = await runModelChecks({ llm: ctx.llm, defaultSelection: route('main'), plan: input,
      signal: new AbortController().signal, now: () => clock })
    assert.deepEqual(result.rows[0].modelCheck, { status: 'passed',
      averageLatencyMs: sample2Fails ? 35 : 70, latencySamples: sample2Fails ? 1 : 2 })
  }
})

test('configured fallback rows exercise the actual fallback route and effort', async () => {
  const { handle, calls } = fixture()
  const response = await handle(request({ targets: [{ ...main, effort: 'default' },
    { id: 'fixer-1', route: { ...route('alternate'), temperature: 0 }, effort: 'high' }], auto: null }))
  assert.equal(response.status, 200)
  const { rows } = await response.json()
  assert.equal(rows[1].id, 'fixer-1')
  assert.equal(rows[1].modelCheck.status, 'passed')
  assert.deepEqual(calls.filter(call => call.model === 'alternate').map(call => [call.reasoningEffort, call.temperature]),
    [['high', 0], ['high', 0]])
})

test('invalid judge output is a failure even when local rules could choose a tier', async () => {
  const { handle, calls } = fixture({ judgement: 'high plus a secret trace' })
  const response = await handle(request(plan([], 'model')))
  const text = await response.text()
  const [row] = JSON.parse(text).rows
  assert.equal(row.modelCheck.status, 'passed')
  assert.deepEqual(row.judge, { status: 'failed', code: 'invalidJudgement', ...route('main') })
  assert.doesNotMatch(text, /secret trace/)
  assert.deepEqual(calls.map(call => call.model), ['main', 'main', 'main'])
})

test('local rules and models without declared efforts do not send judge calls', async () => {
  for (const [options, input, code] of [[{}, { ...plan(), auto: null }, 'localRules'], [{ noLevels: true }, plan(), 'noEffortLevels']]) {
    const { handle, calls } = fixture(options)
    const { rows: [row] } = await (await handle(request(input))).json()
    assert.equal(row.judge.status, 'skipped')
    assert.equal(row.judge.code, code)
    assert.equal(calls.length, 2)
  }
})

test('a reasoning-only stream at the token cap is inconclusive, not unavailable', async () => {
  const { ctx, handle } = fixture()
  ctx.llm.prepareCall = async config => ({ config, async *stream() {
    assert.ok(config.maxTokens >= 1024)
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  } })
  const result = await (await handle(request({ ...plan(), auto: null }))).json()
  assert.deepEqual(result.rows[0].modelCheck, { status: 'skipped', code: 'outputBudget' })
})

test('reports invalid route, unsupported effort and provider stream failure separately', async () => {
  const { handle } = fixture({ finish: { kind: 'error', failure: { code: 'AUTH', message: 'private adapter error' } } })
  const input = { targets: [main, { id: 'fixer', route: route('missing'), effort: 'high' },
    { id: 'fixer-1', route: route('other'), effort: 'unsupported' }, { id: 'oracle', route: null, effort: 'default' }], auto: null }
  const response = await handle(request(input))
  const text = await response.text()
  assert.deepEqual(JSON.parse(text).rows.map(row => row.modelCheck.code),
    ['requestFailed', 'modelUnavailable', 'effortUnsupported', 'incompleteConfiguration'])
  assert.doesNotMatch(text, /private adapter error/)
})

test('rejects cross-site and invalid payload before calling the provider', async () => {
  const { handle, calls } = fixture()
  assert.equal((await handle(request(plan(), { headers: { 'content-type': 'application/json', origin: 'https://elsewhere.test' } }))).status, 403)
  assert.equal((await handle(request({ ...plan(), prompt: 'not allowed' }))).status, 400)
  assert.equal((await handle(request('{'))).status, 400)
  assert.equal((await handle(request('x'.repeat(50 * 1024)))).status, 413)
  assert.equal(calls.length, 0)
})

test('rejects overlapping batches and cancels without starting a late stream', async () => {
  const f = fixture()
  const input = { ...plan(), auto: null }
  const external = new AbortController()
  let entered, release, streamed = false
  const prepared = new Promise(resolve => { release = resolve })
  const start = new Promise(resolve => { entered = resolve })
  f.ctx.llm.prepareCall = () => { entered(); return prepared }
  const first = f.handle(request(input, { signal: external.signal }))
  await start
  assert.equal((await f.handle(request(input))).status, 409)
  external.abort()
  const report = await (await first).json()
  assert.equal(report.interrupted, true)
  assert.equal(report.rows[0].modelCheck.code, 'cancelled')
  release({ config: route('main'), async *stream() { streamed = true } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(streamed, false)
  f.dispose()
  assert.equal((await f.handle(request(input))).status, 503)
})
