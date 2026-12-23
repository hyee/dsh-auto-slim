// Unit tests for lib/auto.js (stage-2 dynamic effort).
//
// These use fake LLM services only. They cover config defaults, local rules,
// judge route resolution, strict judge output parsing, timeout/cancellation,
// usage reporting, failure fallbacks, and the bounded parent-scoped decision
// cache.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUTO_DECISION_CACHE_LIMIT,
  AUTO_DEFAULT_TIMEOUT_MS,
  AUTO_MAX_TIMEOUT_MS,
  AUTO_MIN_TIMEOUT_MS,
  localEffort,
  normalizeAutoSettings,
  resolveDynamicEffort,
  resolveJudgeRoute,
} from '../lib/auto.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function until(predicate, message) {
  for (let turn = 0; turn < 100 && !predicate(); turn++) await Promise.resolve()
  assert.equal(predicate(), true, message)
}

function createJudgeLlm(options = {}) {
  const replies = Array.isArray(options.replies) && options.replies.length > 0
    ? options.replies
    : [options.reply ?? 'high']
  const usage = Object.hasOwn(options, 'usage') ? options.usage : { inputTokens: 4, outputTokens: 1 }
  const finish = Object.hasOwn(options, 'finish') ? options.finish : { kind: 'stop' }
  let replyIndex = 0
  const prepareCalls = []
  const streamCalls = []
  const llm = {
    async prepareCall(config, signal) {
      prepareCalls.push({ config, signal })
      if (typeof options.prepareCall === 'function') return await options.prepareCall(config, signal)
      const reply = replies[Math.min(replyIndex, replies.length - 1)]
      replyIndex += 1
      return {
        config: { ...config },
        stream(streamOptions) {
          streamCalls.push(streamOptions)
          if (typeof options.stream === 'function') return options.stream(streamOptions, reply)
          return (async function* () {
            if (reply !== undefined) yield { type: 'text-delta', index: 0, text: reply }
            if (usage !== null && usage !== undefined) yield { type: 'usage', usage }
            if (finish !== null && finish !== undefined) yield { type: 'finish', reason: finish }
          })()
        },
      }
    },
  }
  return { llm, prepareCalls, streamCalls }
}

function optionsFor(overrides = {}) {
  return {
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'task-id',
    parent: { session: { id: 'parent-id' } },
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
    ...overrides,
  }
}

test('normalizes auto settings with local defaults and a bounded timeout', () => {
  assert.deepEqual(normalizeAutoSettings(undefined), {
    mode: 'local',
    judgeModel: 'model',
    timeoutMs: AUTO_DEFAULT_TIMEOUT_MS,
    failure: 'local',
  })
  assert.deepEqual(normalizeAutoSettings({}), {
    mode: 'local',
    judgeModel: 'model',
    timeoutMs: AUTO_DEFAULT_TIMEOUT_MS,
    failure: 'local',
  })
  assert.deepEqual(normalizeAutoSettings({
    mode: 'model',
    judgeModel: { provider: 'judge-provider', model: 'judge-model' },
    timeoutMs: AUTO_MAX_TIMEOUT_MS,
    failure: 'default',
  }), {
    mode: 'model',
    judgeModel: { provider: 'judge-provider', model: 'judge-model' },
    timeoutMs: AUTO_MAX_TIMEOUT_MS,
    failure: 'default',
  })
  assert.equal(normalizeAutoSettings({ timeoutMs: AUTO_MIN_TIMEOUT_MS }).timeoutMs, AUTO_MIN_TIMEOUT_MS)
  for (const timeoutMs of [AUTO_MIN_TIMEOUT_MS - 1, AUTO_MAX_TIMEOUT_MS + 1, 5000.5, '5000', null]) {
    assert.equal(normalizeAutoSettings({ timeoutMs }).timeoutMs, AUTO_DEFAULT_TIMEOUT_MS, String(timeoutMs))
  }
  assert.equal(normalizeAutoSettings({ mode: 'invalid' }).mode, 'local')
  assert.equal(normalizeAutoSettings({ failure: 'invalid' }).failure, 'local')
})

test('resolves judge routes without silently changing providers', () => {
  const target = { provider: 'task-provider', model: 'task-model' }
  assert.deepEqual(resolveJudgeRoute('model', target), target)
  assert.deepEqual(resolveJudgeRoute('', target), target)
  assert.deepEqual(resolveJudgeRoute('   ', target), target)
  assert.deepEqual(resolveJudgeRoute('MODEL', target), target)
  assert.deepEqual(resolveJudgeRoute(undefined, target), target)
  assert.deepEqual(resolveJudgeRoute('fast', target), { provider: 'task-provider', model: 'fast' })
  assert.deepEqual(resolveJudgeRoute('other/org/model', target), { provider: 'other', model: 'org/model' })
  assert.deepEqual(
    resolveJudgeRoute({ provider: 'fixed-provider', model: 'fixed-model' }, target),
    { provider: 'fixed-provider', model: 'fixed-model' },
  )
  assert.equal(resolveJudgeRoute(42, target), undefined)
  assert.equal(resolveJudgeRoute('provider/', target), undefined)
  assert.equal(resolveJudgeRoute('/model', target), undefined)
  assert.equal(resolveJudgeRoute({}, target), undefined)
  assert.equal(resolveJudgeRoute('model', undefined), undefined)
})

test('local rules distinguish single-point, cross-file and architecture tasks', () => {
  assert.equal(localEffort('Fix a typo in README.md'), 'low')
  assert.equal(localEffort('Update src/a.js and src/b.js'), 'high')
  assert.equal(localEffort('Redesign the architecture and root cause the failure'), 'max')
  assert.equal(localEffort('跨文件修改 src/a.js 和 src/b.js'), 'high')
  assert.equal(localEffort('复杂架构重构'), 'max')
  assert.equal(localEffort('单点修复拼写'), 'low')
  assert.equal(localEffort('x '.repeat(250)), undefined)
  assert.equal(localEffort(''), undefined)
  assert.equal(localEffort(42), undefined)
})

test('local mode returns a supported tier and never prepares a judge call', async () => {
  const fake = createJudgeLlm()
  const judged = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'local-1',
    parent: { session: { id: 'local-parent' } },
    onJudge: info => judged.push(info),
  })

  assert.deepEqual(result, { effort: 'low' })
  assert.equal(fake.prepareCalls.length, 0)
  assert.equal(judged.length, 0)
})

test('local mode falls back to the model default with a reason when unsupported or unclear', async () => {
  const unsupported = await resolveDynamicEffort({
    llm: createJudgeLlm().llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high'],
    task: 'Redesign the architecture and root cause the failure',
    taskId: 'local-unsupported',
    parent: { session: { id: 'local-unsupported-parent' } },
  })
  assert.equal(Object.hasOwn(unsupported, 'effort'), false)
  assert.match(unsupported.reason, /max/)
  assert.match(unsupported.reason, /default/)

  const unclear = await resolveDynamicEffort({
    llm: createJudgeLlm().llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'x '.repeat(250),
    taskId: 'local-unclear',
    parent: { session: { id: 'local-unclear-parent' } },
  })
  assert.equal(Object.hasOwn(unclear, 'effort'), false)
  assert.match(unclear.reason, /local rule could not classify/)
  assert.match(unclear.reason, /default/)
})

test('model mode prepares one judge call and streams the minimal request without sessionId or mark', async () => {
  const fake = createJudgeLlm({ replies: ['high'], usage: { inputTokens: 5, outputTokens: 1 } })
  const judged = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'judge-shape',
      task: 'Fix a typo in README.md',
      onJudge: info => judged.push(info),
    }),
  })

  assert.deepEqual(result, { effort: 'high' })
  assert.equal(fake.prepareCalls.length, 1)
  const prepare = fake.prepareCalls[0]
  assert.deepEqual(Object.keys(prepare.config).sort(), ['maxTokens', 'model', 'provider'])
  assert.equal(prepare.config.provider, 'target-provider')
  assert.equal(prepare.config.model, 'target-model')
  assert.equal(Number.isInteger(prepare.config.maxTokens), true)
  assert.equal(prepare.config.maxTokens > 0, true)
  assert.equal(prepare.signal instanceof AbortSignal, true)

  const streamOptions = fake.streamCalls[0]
  assert.equal(streamOptions.messages.length, 1)
  const [message] = streamOptions.messages
  assert.equal(typeof message.id, 'string')
  assert.equal(message.id.length > 0, true)
  assert.equal(message.role, 'user')
  assert.deepEqual(message.content, [{ type: 'text', text: 'Fix a typo in README.md' }])
  assert.deepEqual(message.source, { kind: 'user' })
  assert.equal(typeof streamOptions.system, 'string')
  assert.match(streamOptions.system, /low, high, max/)
  assert.equal(streamOptions.signal instanceof AbortSignal, true)
  assert.equal(Object.hasOwn(streamOptions, 'sessionId'), false)
  assert.equal(Object.getOwnPropertySymbols(streamOptions).length, 0)
  assert.equal(Object.hasOwn(streamOptions, 'reasoningEffort'), false)

  const promptText = `${streamOptions.system}\n${message.content[0].text}`
  assert.equal(/\b(?:default|auto)\b/i.test(promptText), false)

  assert.equal(judged.length, 1)
  assert.equal(judged[0].provider, 'target-provider')
  assert.equal(judged[0].model, 'target-model')
  assert.equal(judged[0].sessionId, 'parent-id')
  assert.deepEqual(judged[0].usage, { inputTokens: 5, outputTokens: 1 })
  assert.equal(judged[0].taskId, 'judge-shape')
  assert.deepEqual(Object.keys(judged[0]).sort(), [
    'model', 'provider', 'sessionId', 'taskId', 'usage',
  ])
})

test('onJudge omits usage instead of writing zeros when none was reported', async () => {
  const fake = createJudgeLlm({ replies: ['high'], usage: null })
  const judged = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'no-usage',
      onJudge: info => judged.push(info),
    }),
  })

  assert.deepEqual(result, { effort: 'high' })
  assert.equal(judged.length, 1)
  assert.equal(Object.hasOwn(judged[0], 'usage'), false)
  assert.equal(judged[0].sessionId, 'parent-id')
  assert.equal(judged[0].taskId, 'no-usage')
  assert.deepEqual(Object.keys(judged[0]).sort(), [
    'model', 'provider', 'sessionId', 'taskId',
  ])
})

test('onJudge prefers the explicit sessionId while the judge request stays session-free', async () => {
  const fake = createJudgeLlm({ replies: ['high'] })
  const judged = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'explicit-session',
    parent: { session: { id: 'parent-session-id' } },
    sessionId: 'explicit-session-id',
    config: { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } },
    onJudge: info => judged.push(info),
  })

  assert.deepEqual(result, { effort: 'high' })
  assert.equal(judged.length, 1)
  assert.equal(judged[0].sessionId, 'explicit-session-id')
  assert.deepEqual(Object.keys(judged[0]).sort(), [
    'model', 'provider', 'sessionId', 'taskId', 'usage',
  ])
  assert.deepEqual(Object.keys(fake.prepareCalls[0].config).sort(), [
    'maxTokens', 'model', 'provider',
  ])
  const streamOptions = fake.streamCalls[0]
  assert.equal(Object.hasOwn(streamOptions, 'sessionId'), false)
  assert.equal(Object.getOwnPropertySymbols(streamOptions).length, 0)
})

test('onJudge omits sessionId and keeps the original fields when no parent session is available', async () => {
  const withUsage = createJudgeLlm({ replies: ['high'] })
  const usageJudged = []
  await resolveDynamicEffort({
    llm: withUsage.llm,
    ...optionsFor({
      taskId: 'no-session-usage',
      parent: {},
      onJudge: info => usageJudged.push(info),
    }),
  })
  assert.equal(usageJudged.length, 1)
  assert.equal(Object.hasOwn(usageJudged[0], 'sessionId'), false)
  assert.deepEqual(Object.keys(usageJudged[0]).sort(), [
    'model', 'provider', 'taskId', 'usage',
  ])

  const noUsage = createJudgeLlm({ replies: ['high'], usage: null })
  const noUsageJudged = []
  await resolveDynamicEffort({
    llm: noUsage.llm,
    ...optionsFor({
      taskId: 'no-session-no-usage',
      parent: {},
      onJudge: info => noUsageJudged.push(info),
    }),
  })
  assert.equal(noUsageJudged.length, 1)
  assert.equal(Object.hasOwn(noUsageJudged[0], 'sessionId'), false)
  assert.deepEqual(Object.keys(noUsageJudged[0]).sort(), [
    'model', 'provider', 'taskId',
  ])
})

test('strict judge parsing accepts only one declared effort id', async () => {
  const cases = [
    { reply: 'high', expected: 'high' },
    { reply: ' HIGH \n', expected: 'high' },
    { reply: 'I choose high', expected: undefined },
    { reply: 'high.', expected: undefined },
    { reply: 'high\nlow', expected: undefined },
    { reply: '', expected: undefined },
    { reply: 'max', efforts: ['low', 'high'], expected: undefined },
  ]
  for (const [index, scenario] of cases.entries()) {
    const fake = createJudgeLlm({ replies: [scenario.reply] })
    const result = await resolveDynamicEffort({
      llm: fake.llm,
      ...optionsFor({
        supportedEfforts: scenario.efforts ?? ['low', 'high', 'max'],
        taskId: `parse-${index}`,
        parent: { session: { id: `parse-parent-${index}` } },
        config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
      }),
    })
    assert.equal(fake.prepareCalls.length, 1, scenario.reply)
    if (scenario.expected === undefined) {
      assert.equal(Object.hasOwn(result, 'effort'), false, scenario.reply)
      assert.equal(typeof result.reason, 'string', scenario.reply)
      assert.match(result.reason, /judge failed/)
    } else {
      assert.equal(result.effort, scenario.expected, scenario.reply)
    }
  }
})

test('max-tokens with an exact id is accepted, other finish reasons fail', async () => {
  const accepted = createJudgeLlm({ replies: ['high'], finish: { kind: 'max-tokens' } })
  const ok = await resolveDynamicEffort({
    llm: accepted.llm,
    ...optionsFor({ taskId: 'finish-max-tokens' }),
  })
  assert.deepEqual(ok, { effort: 'high' })

  for (const [index, finish] of [
    { kind: 'error', failure: { code: 'SERVER' } },
    { kind: 'aborted', failure: { code: 'ABORTED' } },
    null,
  ].entries()) {
    const fake = createJudgeLlm({ replies: ['high'], finish })
    const result = await resolveDynamicEffort({
      llm: fake.llm,
      ...optionsFor({
        taskId: `finish-fail-${index}`,
        parent: { session: { id: `finish-parent-${index}` } },
      }),
    })
    assert.equal(Object.hasOwn(result, 'effort'), false, String(finish?.kind))
    assert.match(result.reason, /judge failed/)
  }
})

test('judge failures follow the local/default failure policy and report once without usage', async () => {
  const failing = async () => {
    throw new Error('judge prepare failed')
  }

  const localFake = createJudgeLlm({ prepareCall: failing })
  const localJudged = []
  const local = await resolveDynamicEffort({
    llm: localFake.llm,
    ...optionsFor({
      taskId: 'prepare-fail-local',
      onJudge: info => localJudged.push(info),
      config: { auto: { mode: 'model', judgeModel: 'model' } },
    }),
  })
  assert.equal(local.effort, 'low')
  assert.match(local.reason, /judge failed/)
  assert.match(local.reason, /local rule selected "low"/)
  assert.equal(localFake.prepareCalls.length, 1)
  assert.equal(localJudged.length, 1)
  assert.equal(Object.hasOwn(localJudged[0], 'usage'), false)
  assert.equal(localJudged[0].sessionId, 'parent-id')
  assert.deepEqual(Object.keys(localJudged[0]).sort(), [
    'model', 'provider', 'sessionId', 'taskId',
  ])

  const defaultFake = createJudgeLlm({ prepareCall: failing })
  const defaultJudged = []
  const fallback = await resolveDynamicEffort({
    llm: defaultFake.llm,
    ...optionsFor({
      taskId: 'prepare-fail-default',
      onJudge: info => defaultJudged.push(info),
      config: { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } },
    }),
  })
  assert.equal(Object.hasOwn(fallback, 'effort'), false)
  assert.match(fallback.reason, /judge failed/)
  assert.match(fallback.reason, /using model default/)
  assert.equal(defaultFake.prepareCalls.length, 1)
  assert.equal(defaultJudged.length, 1)
  assert.equal(Object.hasOwn(defaultJudged[0], 'usage'), false)
  assert.equal(defaultJudged[0].sessionId, 'parent-id')
})

test('a judge timeout aborts the call, falls back with a reason, and caches the failure', async () => {
  const parent = { session: { id: 'timeout-parent' } }
  const judged = []
  let prepareCount = 0
  let prepareSignal
  const llm = {
    prepareCall(config, signal) {
      prepareCount += 1
      prepareSignal = signal
      return new Promise(() => {})
    },
  }
  const options = {
    llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'timeout-task',
    parent,
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 100, failure: 'default' } },
  }

  const started = Date.now()
  const first = await resolveDynamicEffort({
    ...options,
    onJudge: info => judged.push(info),
  })
  assert.equal(Object.hasOwn(first, 'effort'), false)
  assert.match(first.reason, /judge failed/)
  assert.match(first.reason, /timed out after 100 ms/)
  assert.equal(prepareCount, 1)
  assert.equal(prepareSignal.aborted, true)
  assert.equal(judged.length, 1)
  assert.equal(Object.hasOwn(judged[0], 'usage'), false)
  assert.equal(judged[0].sessionId, 'timeout-parent')
  assert.deepEqual(Object.keys(judged[0]).sort(), [
    'model', 'provider', 'sessionId', 'taskId',
  ])
  assert.equal(Date.now() - started < 5000, true)

  const secondJudged = []
  const second = await resolveDynamicEffort({
    ...options,
    onJudge: info => secondJudged.push(info),
  })
  assert.equal(Object.hasOwn(second, 'effort'), false)
  assert.match(second.reason, /timed out after 100 ms/)
  assert.equal(prepareCount, 1)
  assert.equal(secondJudged.length, 0)
})

test('caller cancellation aborts the judge, propagates, and the consumed task is not re-judged', async () => {
  const parent = { session: { id: 'cancel-auto-parent' } }
  const controller = new AbortController()
  const reason = new Error('cancel judge')
  const judged = []
  let firstSignal
  let calls = 0
  const llm = {
    prepareCall(config, signal) {
      calls += 1
      if (calls === 1) {
        firstSignal = signal
        return new Promise(() => {})
      }
      return Promise.resolve({
        config: { ...config },
        stream() {
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: 'high' }
            yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      })
    },
  }
  const base = {
    llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'cancel-auto-task',
    parent,
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
  }

  const first = resolveDynamicEffort({
    ...base,
    signal: controller.signal,
    onJudge: info => judged.push(info),
  })
  first.catch(() => {})
  await until(() => calls === 1, 'the judge prepareCall should start')
  controller.abort(reason)

  await assert.rejects(first, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(firstSignal.aborted, true)
  assert.equal(judged.length, 1)
  assert.equal(judged[0].sessionId, 'cancel-auto-parent')
  assert.deepEqual(Object.keys(judged[0]).sort(), [
    'model', 'provider', 'sessionId', 'taskId',
  ])

  const second = await resolveDynamicEffort(base)
  assert.equal(second.effort, 'low')
  assert.match(second.reason, /already attempted/i)
  assert.match(second.reason, /local rule selected "low"/)
  assert.equal(calls, 1)

  const third = await resolveDynamicEffort(base)
  assert.equal(third.effort, 'low')
  assert.equal(calls, 1)
})

test('a judge route follows the task route or an explicit provider without cross-provider retries', async () => {
  const followFake = createJudgeLlm({ replies: ['high'] })
  const follow = await resolveDynamicEffort({
    llm: followFake.llm,
    ...optionsFor({
      route: { provider: 'task-provider', model: 'task-model' },
      config: { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } },
      taskId: 'route-follow',
      parent: { session: { id: 'route-follow-parent' } },
    }),
  })
  assert.deepEqual(follow, { effort: 'high' })
  assert.deepEqual(followFake.prepareCalls.map(call => ({
    provider: call.config.provider,
    model: call.config.model,
  })), [{ provider: 'task-provider', model: 'task-model' }])

  const attempts = []
  const explicitLlm = {
    prepareCall(config) {
      attempts.push({ ...config })
      throw Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' })
    },
  }
  const explicit = await resolveDynamicEffort({
    llm: explicitLlm,
    ...optionsFor({
      config: { auto: { mode: 'model', judgeModel: 'other-provider/other-model', failure: 'default' } },
      taskId: 'route-explicit',
      parent: { session: { id: 'route-explicit-parent' } },
    }),
  })
  assert.equal(Object.hasOwn(explicit, 'effort'), false)
  assert.match(explicit.reason, /judge failed/)
  assert.deepEqual(attempts.map(config => ({ provider: config.provider, model: config.model })), [
    { provider: 'other-provider', model: 'other-model' },
  ])
})

test('caches the judge outcome per llm, parent, and taskId, but not across parents or tasks', async () => {
  const parentA = { session: { id: 'cache-parent-a' } }
  const parentB = { session: { id: 'cache-parent-b' } }
  const config = { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } }
  const fake = createJudgeLlm({ replies: ['high'] })
  const judged = []
  const base = {
    llm: fake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    config,
    onJudge: info => judged.push(info),
  }

  assert.deepEqual(await resolveDynamicEffort({ ...base, taskId: 'cache-task', parent: parentA }), { effort: 'high' })
  assert.deepEqual(await resolveDynamicEffort({ ...base, taskId: 'cache-task', parent: parentA }), { effort: 'high' })
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(judged.length, 1)
  assert.equal(judged[0].sessionId, 'cache-parent-a')

  assert.deepEqual(await resolveDynamicEffort({ ...base, taskId: 'cache-task-2', parent: parentA }), { effort: 'high' })
  assert.equal(fake.prepareCalls.length, 2)
  assert.equal(judged.length, 2)
  assert.equal(judged[1].sessionId, 'cache-parent-a')

  assert.deepEqual(await resolveDynamicEffort({ ...base, taskId: 'cache-task', parent: parentB }), { effort: 'high' })
  assert.equal(fake.prepareCalls.length, 3)
  assert.equal(judged.length, 3)
  assert.equal(judged[2].sessionId, 'cache-parent-b')

  const identityA = {}
  const identityB = {}
  const identityFake = createJudgeLlm({ replies: ['high'] })
  const identityBase = {
    llm: identityFake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'identity-task',
    config,
  }
  await resolveDynamicEffort({ ...identityBase, parent: identityA })
  await resolveDynamicEffort({ ...identityBase, parent: identityB })
  assert.equal(identityFake.prepareCalls.length, 2)

  const scopedFake = createJudgeLlm({ replies: ['high'] })
  const scopeBase = {
    llm: scopedFake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'scoped-task',
    sessionId: 'shared-parent-session',
    config,
  }
  await resolveDynamicEffort({ ...scopeBase, parent: { marker: 'a' } })
  await resolveDynamicEffort({ ...scopeBase, parent: { marker: 'b' } })
  assert.equal(scopedFake.prepareCalls.length, 1)

  const splitFake = createJudgeLlm({ replies: ['high'] })
  const sharedParent = { marker: 'shared' }
  const splitBase = {
    llm: splitFake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId: 'split-task',
    parent: sharedParent,
    config,
  }
  await resolveDynamicEffort({ ...splitBase, sessionId: 'session-a' })
  await resolveDynamicEffort({ ...splitBase, sessionId: 'session-b' })
  assert.equal(splitFake.prepareCalls.length, 2)

  const freshFake = createJudgeLlm({ replies: ['low'] })
  const fresh = await resolveDynamicEffort({
    ...base,
    llm: freshFake.llm,
    taskId: 'cache-task',
    parent: parentA,
  })
  assert.deepEqual(fresh, { effort: 'low' })
  assert.equal(freshFake.prepareCalls.length, 1)
})

test('the judge decision cache is bounded and an evicted task is not re-judged', async () => {
  const fake = createJudgeLlm({ replies: ['high'] })
  const parent = { session: { id: 'bounded-parent' } }
  const config = { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } }
  const run = taskId => resolveDynamicEffort({
    llm: fake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    supportedEfforts: ['low', 'high', 'max'],
    task: 'Fix a typo in README.md',
    taskId,
    parent,
    config,
  })

  for (let index = 0; index <= AUTO_DECISION_CACHE_LIMIT; index++) {
    assert.deepEqual(await run(`bounded-${index}`), { effort: 'high' })
  }
  assert.equal(fake.prepareCalls.length, AUTO_DECISION_CACHE_LIMIT + 1)

  const evicted = await run('bounded-0')
  assert.equal(evicted.effort, 'low')
  assert.match(evicted.reason, /already attempted/i)
  assert.match(evicted.reason, /local rule selected "low"/)
  assert.equal(fake.prepareCalls.length, AUTO_DECISION_CACHE_LIMIT + 1)

  assert.deepEqual(await run(`bounded-${AUTO_DECISION_CACHE_LIMIT}`), { effort: 'high' })
  assert.equal(fake.prepareCalls.length, AUTO_DECISION_CACHE_LIMIT + 1)
})

test('a cached judge verdict is revalidated on a candidate target and falls back through local rules', async () => {
  const fake = createJudgeLlm({ replies: ['max'] })
  const parent = { session: { id: 'cached-support-parent' } }
  const base = {
    llm: fake.llm,
    route: { provider: 'target-provider', model: 'target-model' },
    task: 'Fix a typo in README.md',
    taskId: 'cached-support-task',
    parent,
    config: { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } },
  }

  assert.deepEqual(
    await resolveDynamicEffort({ ...base, supportedEfforts: ['low', 'high', 'max'] }),
    { effort: 'max' },
  )
  const second = await resolveDynamicEffort({ ...base, supportedEfforts: ['low', 'high'] })
  assert.equal(second.effort, 'low')
  assert.match(second.reason, /not supported/)
  assert.match(second.reason, /local rule selected "low"/)
  assert.equal(fake.prepareCalls.length, 1)

  const unsupportedLocal = await resolveDynamicEffort({ ...base, supportedEfforts: ['high'] })
  assert.equal(Object.hasOwn(unsupportedLocal, 'effort'), false)
  assert.match(unsupportedLocal.reason, /not supported/)
  assert.match(unsupportedLocal.reason, /default/)
  assert.equal(fake.prepareCalls.length, 1)
})

test('onJudge failures cannot change the decision', async () => {
  const fake = createJudgeLlm({ replies: ['high'] })
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'onjudge-throws',
      parent: { session: { id: 'onjudge-throws-parent' } },
      onJudge() {
        throw new Error('usage sink failed')
      },
    }),
  })
  assert.deepEqual(result, { effort: 'high' })

  const asyncFake = createJudgeLlm({ replies: ['low'] })
  const asyncResult = await resolveDynamicEffort({
    llm: asyncFake.llm,
    ...optionsFor({
      taskId: 'onjudge-rejects',
      parent: { session: { id: 'onjudge-rejects-parent' } },
      onJudge() {
        return Promise.reject(new Error('async usage sink failed'))
      },
    }),
  })
  assert.deepEqual(asyncResult, { effort: 'low' })
  await Promise.resolve()
})

test('ledger judgeOnce receives the revisioned task key and a no-argument judge function', async () => {
  const ledgerCalls = []
  let judgeArity
  const ledger = {
    async judgeOnce(key, fn) {
      ledgerCalls.push(key)
      judgeArity = fn.length
      return await fn()
    },
  }
  const fake = createJudgeLlm({ replies: ['high'] })
  const events = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'ledger-task',
      revision: 17,
      sessionId: 'ledger-session',
      ledger,
      recordEvent: event => events.push(event),
    }),
  })

  assert.deepEqual(result, { effort: 'high' })
  assert.deepEqual(ledgerCalls, [{ taskId: 'ledger-task', revision: 17, sessionId: 'ledger-session' }])
  assert.equal(judgeArity, 0)
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(events.length, 0, 'the ledger owns auto.judge events once it is entered')
})

test('ledger shared verdicts reuse one judge call and keep usage only for the real call', async () => {
  const fake = createJudgeLlm({ replies: ['high'] })
  let judgeCalls = 0
  let stored
  const ledger = {
    async judgeOnce(key, fn) {
      judgeCalls += 1
      if (stored === undefined) stored = await fn()
      return stored
    },
  }
  const judged = []
  const events = []
  const base = {
    llm: fake.llm,
    ...optionsFor({
      taskId: 'ledger-shared',
      revision: 3,
      ledger,
      recordEvent: event => events.push(event),
    }),
    onJudge: info => judged.push(info),
  }

  const first = await resolveDynamicEffort(base)
  const second = await resolveDynamicEffort(base)

  assert.deepEqual(first, { effort: 'high' })
  assert.deepEqual(second, { effort: 'high' })
  assert.equal(judgeCalls, 2)
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(judged.length, 1)
  assert.equal(events.length, 0)
})

test('a ledger refusal skips judging, falls back through local rules, and does not leak its reason', async () => {
  const secret = 'sk-ledger-secret-123456'
  const fake = createJudgeLlm({ replies: ['max'] })
  const events = []
  let used = false
  const ledger = {
    async judgeOnce() {
      return { ok: false, reason: 'judge-pending' }
    },
  }
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'ledger-spent',
      revision: 4,
      ledger,
      recordEvent: event => events.push(event),
      onJudge: () => {
        used = true
      },
    }),
  })

  assert.equal(result.effort, 'low')
  assert.match(result.reason, /already attempted/i)
  assert.match(result.reason, /local rule selected "low"/)
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.equal(fake.prepareCalls.length, 0)
  assert.equal(used, false)
  assert.equal(events.length, 0)

  const malformedEvents = []
  const malformed = await resolveDynamicEffort({
    llm: createJudgeLlm().llm,
    ...optionsFor({
      taskId: 'ledger-spent-malformed',
      revision: 4,
      ledger: {
        async judgeOnce() {
          return { ok: false, reason: `${secret} already consumed by another run` }
        },
      },
      recordEvent: event => malformedEvents.push(event),
    }),
  })
  assert.equal(malformed.effort, 'low')
  assert.match(malformed.reason, /no usable verdict/)
  assert.equal(JSON.stringify(malformed).includes(secret), false)
  assert.equal(malformedEvents.length, 0)
})

test('ledger waiters cancel individually while the shared judge completes once', async () => {
  const gate = deferred()
  let entry
  let judgeCalls = 0
  const started = []
  const ledger = {
    judgeOnce(key, fn) {
      judgeCalls += 1
      started.push(key)
      if (entry === undefined) {
        entry = (async () => {
          await gate.promise
          return await fn()
        })()
      }
      return entry
    },
  }
  const fake = createJudgeLlm({ replies: ['high'] })
  const events = []
  const controller = new AbortController()
  const reason = new Error('first ledger waiter cancelled')
  const base = {
    llm: fake.llm,
    ...optionsFor({
      taskId: 'ledger-cancel',
      revision: 5,
      ledger,
      recordEvent: event => events.push(event),
    }),
  }
  const first = resolveDynamicEffort({ ...base, signal: controller.signal })
  first.catch(() => {})
  const second = resolveDynamicEffort({ ...base })
  await until(() => started.length === 2, 'both waiters should register with the ledger')

  controller.abort(reason)
  await assert.rejects(first, (error) => {
    assert.equal(error, reason)
    return true
  })
  gate.resolve()
  const result = await second

  assert.deepEqual(result, { effort: 'high' })
  assert.equal(judgeCalls, 2)
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(events.length, 0)
})

test('judge requests disable tools and send only a minimal safe task summary', async () => {
  const secret = 'sk-summary-secret-1234567890'
  const task = [
    'Fix the login timeout in src/session.js.',
    '```js',
    `const key = "${secret}"`,
    '```',
    `Authorization: Bearer ${secret}`,
    `2024-01-01T12:00:00Z ERROR request failed password=${secret}`,
    '    at login (/srv/app/src/session.js:42:13)',
    `More background: ${'detail '.repeat(500)}`,
  ].join('\n')
  const fake = createJudgeLlm({ replies: ['high'] })
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'summary-shape',
      task,
      parent: { session: { id: 'summary-parent' } },
    }),
  })

  assert.deepEqual(result, { effort: 'high' })
  assert.equal(fake.prepareCalls.length, 1)
  const streamOptions = fake.streamCalls[0]
  assert.deepEqual(streamOptions.tools, [])
  const [message] = streamOptions.messages
  const summary = message.content[0].text
  assert.equal(summary, 'Fix the login timeout in src/session.js.')
  assert.equal(summary.includes(secret), false)
  assert.equal(summary.includes('Authorization'), false)
  assert.equal(summary.includes('const key'), false)
  assert.equal(summary.includes('at login'), false)
  assert.equal(summary.length <= 240, true)
  assert.notEqual(summary, task.slice(0, 2000))
})

test('the safe summary keeps ordinary instruction prose', async () => {
  const task = 'If the login fails, fix the typo in README.md.'
  const fake = createJudgeLlm({ replies: ['low'] })
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({ taskId: 'summary-prose', task }),
  })

  assert.deepEqual(result, { effort: 'low' })
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(fake.streamCalls[0].messages[0].content[0].text, task)
})

test('a code-only task has no safe summary and skips the judge with a short event reason', async () => {
  const fake = createJudgeLlm({ replies: ['high'] })
  const events = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'code-only',
      task: '```js\nconst x = 1\n```',
      recordEvent: event => events.push(event),
    }),
  })

  assert.equal(Object.hasOwn(result, 'effort'), false)
  assert.match(result.reason, /judge failed/)
  assert.match(result.reason, /summary/)
  assert.match(result.reason, /default/)
  assert.equal(fake.prepareCalls.length, 0)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'auto.judge.skipped')
  assert.equal(events[0].reason, 'no-summary')
})

test('invalid judge output and request errors are not echoed into results or events', async () => {
  const invalidSecret = 'sk-invalid-output-123456'
  const invalidFake = createJudgeLlm({ replies: [invalidSecret] })
  const invalidEvents = []
  const invalid = await resolveDynamicEffort({
    llm: invalidFake.llm,
    ...optionsFor({
      taskId: 'invalid-output-secret',
      recordEvent: event => invalidEvents.push(event),
    }),
  })

  assert.equal(Object.hasOwn(invalid, 'effort'), false)
  assert.match(invalid.reason, /judge failed/)
  assert.equal(JSON.stringify(invalid).includes(invalidSecret), false)
  assert.equal(JSON.stringify(invalidEvents).includes(invalidSecret), false)
  assert.equal(invalidEvents[0].type, 'auto.judge.used')
  assert.equal(invalidEvents[0].reason, 'invalid-output')

  const errorSecret = 'sk-error-secret-123456'
  const errorFake = createJudgeLlm({
    prepareCall() {
      throw new Error(`upstream rejected ${errorSecret}`)
    },
  })
  const errorEvents = []
  const failed = await resolveDynamicEffort({
    llm: errorFake.llm,
    ...optionsFor({
      taskId: 'request-error-secret',
      recordEvent: event => errorEvents.push(event),
    }),
  })

  assert.equal(Object.hasOwn(failed, 'effort'), false)
  assert.match(failed.reason, /judge failed/)
  assert.equal(JSON.stringify(failed).includes(errorSecret), false)
  assert.equal(JSON.stringify(failed).includes('upstream rejected'), false)
  assert.equal(JSON.stringify(errorEvents).includes(errorSecret), false)
  assert.equal(errorEvents[0].type, 'auto.judge.used')
  assert.equal(errorEvents[0].reason, 'error')
})

test('an invalid ledger verdict is revalidated without echoing it', async () => {
  const secret = 'sk-ledger-verdict-123456'
  const fake = createJudgeLlm({ replies: ['max'] })
  const events = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'ledger-invalid-effort',
      ledger: {
        async judgeOnce() {
          return { ok: true, effort: secret }
        },
      },
      recordEvent: event => events.push(event),
    }),
  })

  assert.equal(result.effort, 'low')
  assert.match(result.reason, /not supported/)
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.equal(events.length, 0)
  assert.equal(fake.prepareCalls.length, 0)
})

test('ledger is not entered for a pre-judge skip and one sanitized event is emitted', async () => {
  let ledgerCalls = 0
  const ledger = {
    async judgeOnce() {
      ledgerCalls += 1
      return { ok: true, effort: 'high' }
    },
  }
  const fake = createJudgeLlm()
  const events = []
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'ledger-no-summary',
      revision: 6,
      task: '```js\nconst x = 1\n```',
      ledger,
      recordEvent: event => events.push(event),
    }),
  })

  assert.equal(Object.hasOwn(result, 'effort'), false)
  assert.match(result.reason, /summary/)
  assert.equal(ledgerCalls, 0)
  assert.equal(fake.prepareCalls.length, 0)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'auto.judge.skipped')
  assert.equal(events[0].reason, 'no-summary')
  assert.equal(events[0].revision, 6)
  assert.equal(events[0].taskId, 'ledger-no-summary')
  assert.equal(typeof events[0].at, 'number')
})

test('local mode records a skipped judge event without task text', async () => {
  const secret = 'sk-local-secret-123456'
  const events = []
  const fake = createJudgeLlm()
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      task: `Fix a typo in README.md ${secret}`,
      taskId: 'local-event',
      config: undefined,
      recordEvent: event => events.push(event),
    }),
  })

  assert.equal(result.effort, 'low')
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'auto.judge.skipped')
  assert.equal(events[0].reason, 'local-mode')
  assert.equal(JSON.stringify(events[0]).includes(secret), false)
})

test('recordEvent failures cannot change the decision', async () => {
  const fake = createJudgeLlm({ replies: ['high'] })
  const result = await resolveDynamicEffort({
    llm: fake.llm,
    ...optionsFor({
      taskId: 'event-throws',
      recordEvent() {
        throw new Error('event sink failed')
      },
    }),
  })
  assert.deepEqual(result, { effort: 'high' })

  const asyncFake = createJudgeLlm({ replies: ['low'] })
  const asyncResult = await resolveDynamicEffort({
    llm: asyncFake.llm,
    ...optionsFor({
      taskId: 'event-rejects',
      recordEvent() {
        return Promise.reject(new Error('async event sink failed'))
      },
    }),
  })
  assert.deepEqual(asyncResult, { effort: 'low' })
  await Promise.resolve()
})
