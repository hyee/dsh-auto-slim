import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveEffort } from '../lib/effort.js'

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

function createLlm(options = {}) {
  const catalogCalls = []
  const resolveCalls = []
  const llm = {
    async isModelInCatalog(provider, model) {
      catalogCalls.push({ provider, model })
      return typeof options.catalog === 'function' ? options.catalog(provider, model) : options.catalog ?? true
    },
    async resolveCallConfig(config, signal) {
      resolveCalls.push({ config, signal })
      return typeof options.resolve === 'function' ? options.resolve(config, signal) : { ...config }
    },
  }
  return { llm, catalogCalls, resolveCalls }
}

function createDynamicLlm(options = {}) {
  const efforts = Array.isArray(options.efforts) ? options.efforts : ['low', 'high', 'max']
  const replies = Array.isArray(options.replies) && options.replies.length > 0
    ? options.replies
    : [options.reply ?? 'high']
  let replyIndex = 0
  const catalogCalls = []
  const resolveCalls = []
  const modelInfoCalls = []
  const prepareCalls = []
  const streamCalls = []
  const llm = {
    async isModelInCatalog(provider, model) {
      catalogCalls.push({ provider, model })
      return options.catalog === undefined ? true : options.catalog
    },
    async resolveCallConfig(config, signal) {
      resolveCalls.push({ config, signal })
      return typeof options.resolve === 'function' ? options.resolve(config, signal) : { ...config }
    },
    async resolveModelInfo(provider, model, signal) {
      modelInfoCalls.push({ provider, model, signal })
      if (typeof options.modelInfo === 'function') return options.modelInfo(provider, model, signal)
      return {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: efforts.map(id => ({ id, name: id })) },
      }
    },
    async prepareCall(config, signal) {
      prepareCalls.push({ config, signal })
      if (typeof options.prepareCall === 'function') return await options.prepareCall(config, signal)
      const reply = replies[Math.min(replyIndex, replies.length - 1)]
      replyIndex += 1
      return {
        config: { ...config },
        stream(streamOptions) {
          streamCalls.push(streamOptions)
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: reply }
            yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  return { llm, catalogCalls, resolveCalls, modelInfoCalls, prepareCalls, streamCalls }
}

function createParent({ header, current } = {}) {
  const reads = { header: 0, current: 0, select: 0 }
  const parent = {
    session: {
      requestHeader() {
        reads.header += 1
        return header === undefined ? undefined : { config: header }
      },
    },
    model: {
      current() {
        reads.current += 1
        return current === undefined ? undefined : { ...current }
      },
      select() {
        reads.select += 1
        throw new Error('resolveEffort must not select on the parent agent')
      },
    },
  }
  return { parent, reads }
}

const untouchedParent = new Proxy({}, {
  get(_target, property) {
    throw new Error(`resolveEffort must not read parent.${String(property)}`)
  },
})

const P = 'probe-provider'
const M = 'probe-model'
const N = 'probe-other-model'

function routeOf(model, effort) {
  return { provider: P, model, ...(effort === undefined ? {} : { effort }) }
}

function parentRoute(overrides = {}) {
  return { provider: P, model: M, reasoningEffort: 'high', ...overrides }
}

test('default mode validates the route but never pins a resolved adapter default', async () => {
  const { llm, catalogCalls, resolveCalls } = createLlm({
    resolve: config => ({ ...config, reasoningEffort: 'medium', maxTokens: 99 }),
  })

  const result = await resolveEffort({
    llm,
    route: routeOf(M, 'default'),
    parent: untouchedParent,
  })

  assert.deepEqual(result, { selection: { provider: P, model: M } })
  assert.equal(Object.hasOwn(result.selection, 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(result.selection, 'maxTokens'), false)
  assert.equal(Object.hasOwn(result, 'reason'), false)
  assert.deepEqual(catalogCalls, [{ provider: P, model: M }])
  assert.deepEqual(resolveCalls.map(call => call.config), [{ provider: P, model: M }])
  assert.equal(resolveCalls[0].signal, undefined)
})

test('omitted and empty effort mean model default', async () => {
  const { llm, resolveCalls } = createLlm()

  const omitted = await resolveEffort({ llm, route: { provider: P, model: M } })
  const empty = await resolveEffort({ llm, route: { provider: P, model: M, effort: '' } })

  assert.deepEqual(omitted.selection, { provider: P, model: M })
  assert.deepEqual(empty.selection, { provider: P, model: M })
  assert.equal(resolveCalls.length, 2)
  for (const call of resolveCalls) {
    assert.equal(Object.hasOwn(call.config, 'reasoningEffort'), false)
  }
})

test('manual effort includes native auto and is forwarded exactly', async () => {
  const { llm, resolveCalls } = createLlm()

  const high = await resolveEffort({ llm, route: routeOf(M, 'high'), parent: untouchedParent })
  const auto = await resolveEffort({ llm, route: routeOf(M, 'auto'), parent: untouchedParent })

  assert.deepEqual(high.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual(auto.selection, { provider: P, model: M, reasoningEffort: 'auto' })
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: M, reasoningEffort: 'high' },
    { provider: P, model: M, reasoningEffort: 'auto' },
  ])
  assert.equal(Object.hasOwn(high.selection, 'maxTokens'), false)
})

test('manual unknown or unsupported effort rejects without fallback', async () => {
  const unsupported = Object.assign(
    new Error('provider "p" model "m" does not support reasoning effort "ultra"'),
    { code: 'UNSUPPORTED_REASONING_EFFORT' },
  )
  const { llm, resolveCalls } = createLlm({
    resolve() {
      throw unsupported
    },
  })

  await assert.rejects(
    resolveEffort({ llm, route: routeOf(M, 'ultra'), parent: untouchedParent }),
    (error) => {
      assert.equal(error, unsupported)
      return true
    },
  )
  assert.equal(resolveCalls.length, 1)
  assert.deepEqual(resolveCalls[0].config, { provider: P, model: M, reasoningEffort: 'ultra' })
})

test('separates missing model from unknown capability', async () => {
  const missing = createLlm({ catalog: false })
  await assert.rejects(
    resolveEffort({ llm: missing.llm, route: routeOf('missing', 'high') }),
    (error) => {
      assert.equal(error.code, 'UNKNOWN_MODEL')
      return true
    },
  )
  assert.equal(missing.resolveCalls.length, 0)

  const catalogFailure = Object.assign(new Error('catalog listing failed'), { code: 'INVALID_CATALOG' })
  const brokenCatalog = createLlm({
    catalog() {
      throw catalogFailure
    },
  })
  await assert.rejects(
    resolveEffort({ llm: brokenCatalog.llm, route: routeOf(M, 'high') }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      assert.equal(error.cause, catalogFailure)
      return true
    },
  )
  assert.equal(brokenCatalog.resolveCalls.length, 0)

  const metadataFailure = Object.assign(new Error('invalid reasoning metadata'), {
    code: 'INVALID_MODEL_REASONING',
  })
  const brokenMetadata = createLlm({
    resolve() {
      throw metadataFailure
    },
  })
  await assert.rejects(
    resolveEffort({ llm: brokenMetadata.llm, route: routeOf(M, 'high') }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      assert.equal(error.cause, metadataFailure)
      return true
    },
  )
  assert.equal(brokenMetadata.catalogCalls.length, 1)
})

test('an explicit effort changed by resolveCallConfig is rejected', async () => {
  const { llm } = createLlm({
    resolve: config => ({ ...config, reasoningEffort: 'low' }),
  })

  await assert.rejects(
    resolveEffort({ llm, route: routeOf(M, 'max') }),
    (error) => {
      assert.equal(error.code, 'EFFORT_NOT_APPLIED')
      return true
    },
  )
})

test('inherit copies the parent resolved header effort, not its intent label or maxTokens', async () => {
  const header = Object.freeze({
    ...parentRoute(),
    maxTokens: 4096,
    adapterDefaults: { maxTokens: true },
  })
  const current = Object.freeze({ provider: P, model: M, reasoningEffort: 'auto' })
  const { parent, reads } = createParent({ header, current })
  const { llm, resolveCalls } = createLlm()

  const result = await resolveEffort({ llm, route: routeOf(M, 'inherit'), parent })

  assert.deepEqual(result, {
    selection: { provider: P, model: M, reasoningEffort: 'high' },
  })
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: M, reasoningEffort: 'high' },
  ])
  assert.equal(Object.hasOwn(result.selection, 'maxTokens'), false)
  assert.equal(Object.hasOwn(resolveCalls[0].config, 'maxTokens'), false)
  assert.equal(reads.select, 0)

  const next = createParent({
    header: { provider: P, model: M, reasoningEffort: 'max' },
    current: { provider: P, model: M },
  })
  const second = await resolveEffort({ llm, route: routeOf(M, 'inherit'), parent: next.parent })
  assert.deepEqual(second.selection, { provider: P, model: M, reasoningEffort: 'max' })
})

test('a fixed child model can inherit the parent resolved effort when it supports it', async () => {
  const { parent, reads } = createParent({ header: parentRoute(), current: { provider: P, model: M } })
  const { llm, resolveCalls } = createLlm()

  const result = await resolveEffort({ llm, route: routeOf(N, 'inherit'), parent })

  assert.deepEqual(result, {
    selection: { provider: P, model: N, reasoningEffort: 'high' },
  })
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: N, reasoningEffort: 'high' },
  ])
  assert.equal(reads.select, 0)
})

test('inherit falls back to the child model default when the child model lacks the effort', async () => {
  const { parent, reads } = createParent({
    header: { ...parentRoute(), maxTokens: 2048 },
    current: { provider: P, model: M },
  })
  const unsupported = Object.assign(
    new Error('provider "probe-provider" model "probe-other-model" does not support reasoning effort "high"'),
    { code: 'UNSUPPORTED_REASONING_EFFORT' },
  )
  const { llm, resolveCalls } = createLlm({
    resolve(config) {
      if (config.reasoningEffort === 'high') throw unsupported
      return { ...config }
    },
  })

  const result = await resolveEffort({ llm, route: routeOf(N, 'inherit'), parent })

  assert.deepEqual(result.selection, { provider: P, model: N })
  assert.equal(Object.hasOwn(result.selection, 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(result.selection, 'maxTokens'), false)
  assert.match(result.reason, /high/)
  assert.match(result.reason, /default/)
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: N, reasoningEffort: 'high' },
    { provider: P, model: N },
  ])
  assert.equal(reads.select, 0)
})

test('inherit falls back with a reason when parent resolved information is missing', async () => {
  const scenarios = [
    { name: 'no parent', parent: undefined },
    { name: 'no request header', parent: createParent({ current: { provider: P, model: M } }).parent },
    {
      name: 'header without effort',
      parent: createParent({
        header: { provider: P, model: M },
        current: { provider: P, model: M },
      }).parent,
    },
    {
      name: 'missing current selection',
      parent: createParent({
        header: parentRoute(),
      }).parent,
    },
    {
      name: 'parent current route changed',
      parent: createParent({
        header: parentRoute(),
        current: { provider: P, model: N, reasoningEffort: 'high' },
      }).parent,
    },
  ]

  for (const scenario of scenarios) {
    const { llm, resolveCalls } = createLlm()
    const result = await resolveEffort({
      llm,
      route: routeOf(N, 'inherit'),
      parent: scenario.parent,
    })

    assert.deepEqual(result.selection, { provider: P, model: N }, scenario.name)
    assert.equal(Object.hasOwn(result.selection, 'reasoningEffort'), false, scenario.name)
    assert.equal(typeof result.reason, 'string', scenario.name)
    assert.match(result.reason, /parent/, scenario.name)
    assert.match(result.reason, /default/, scenario.name)
    assert.deepEqual(resolveCalls.map(call => call.config), [{ provider: P, model: N }], scenario.name)
  }
})

test('inherit does not silently fall back on missing-model or capability-unknown errors', async () => {
  const { parent } = createParent({ header: parentRoute(), current: { provider: P, model: M } })

  const missing = createLlm({ catalog: false })
  await assert.rejects(
    resolveEffort({ llm: missing.llm, route: routeOf('missing', 'inherit'), parent }),
    (error) => {
      assert.equal(error.code, 'UNKNOWN_MODEL')
      return true
    },
  )
  assert.equal(missing.resolveCalls.length, 0)

  const metadataFailure = Object.assign(new Error('invalid reasoning metadata'), {
    code: 'INVALID_MODEL_REASONING',
  })
  const broken = createLlm({
    resolve() {
      throw metadataFailure
    },
  })
  await assert.rejects(
    resolveEffort({ llm: broken.llm, route: routeOf(N, 'inherit'), parent }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      return true
    },
  )
  assert.equal(broken.resolveCalls.length, 1)
  assert.equal(broken.resolveCalls[0].config.reasoningEffort, 'high')
})

test('inherit uses the child default when the adapter silently drops the inherited effort', async () => {
  const { parent } = createParent({ header: parentRoute(), current: { provider: P, model: M } })
  const { llm, resolveCalls } = createLlm({ resolve(config) { return { provider: config.provider, model: config.model } } })
  const result = await resolveEffort({ llm, route: routeOf(N, 'inherit'), parent })
  assert.deepEqual(result.selection, { provider: P, model: N })
  assert.deepEqual(resolveCalls.map(call => call.config.reasoningEffort), ['high', undefined])
})

test('inherit propagates a failure of the fallback child default', async () => {
  const { parent } = createParent({ header: parentRoute(), current: { provider: P, model: M } })
  const unsupported = Object.assign(new Error('inherited effort unsupported'), {
    code: 'UNSUPPORTED_REASONING_EFFORT',
  })
  const fallbackFailure = Object.assign(new Error('default route metadata failed'), {
    code: 'INVALID_MODEL_REASONING',
  })
  const { llm, resolveCalls } = createLlm({
    resolve(config) {
      if (config.reasoningEffort === 'high') throw unsupported
      throw fallbackFailure
    },
  })

  await assert.rejects(
    resolveEffort({ llm, route: routeOf(N, 'inherit'), parent }),
    (error) => {
      assert.equal(error.code, 'MODEL_CAPABILITY_UNKNOWN')
      assert.equal(error.cause, fallbackFailure)
      return true
    },
  )
  assert.deepEqual(resolveCalls.map(call => call.config), [
    { provider: P, model: N, reasoningEffort: 'high' },
    { provider: P, model: N },
  ])
})

test('dynamic defaults to local mode and selects a target-supported tier without a judge call', async () => {
  const fake = createDynamicLlm()
  const judged = []

  const result = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: 'Fix a typo in README.md',
    taskId: 'dynamic-local-1',
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })

  assert.deepEqual(result, { selection: { provider: P, model: M, reasoningEffort: 'low' } })
  assert.equal(fake.prepareCalls.length, 0)
  assert.equal(judged.length, 0)
  assert.equal(fake.modelInfoCalls.length, 1)
  assert.deepEqual(fake.resolveCalls.map(call => call.config), [
    { provider: P, model: M, reasoningEffort: 'low' },
  ])
})

test('dynamic reuses autoContext for short follow-ups while other modes ignore it', async () => {
  const fake = createDynamicLlm()
  const follow = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: '继续',
    autoContext: { previousEffort: 'high' },
  })
  assert.deepEqual(follow.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.match(follow.reason, /follow-up/)
  assert.match(follow.reason, /high/)

  const noContext = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: '继续',
  })
  assert.deepEqual(noContext.selection, { provider: P, model: M })
  assert.match(noContext.reason, /follow-up/)
  assert.match(noContext.reason, /default/)

  const small = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: '顺便问一下几点了',
    autoContext: { previousEffort: 'max' },
  })
  assert.deepEqual(small.selection, { provider: P, model: M, reasoningEffort: 'low' })

  const unsupported = await resolveEffort({
    llm: createDynamicLlm({ efforts: ['low', 'high'] }).llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: 'go on',
    autoContext: { previousEffort: 'max' },
  })
  assert.deepEqual(unsupported.selection, { provider: P, model: M })
  assert.match(unsupported.reason, /not supported/)
  assert.match(unsupported.reason, /default/)

  const manual = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'high'),
    parent: untouchedParent,
    task: '继续',
    autoContext: { previousEffort: 'max' },
  })
  assert.deepEqual(manual.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.equal(fake.prepareCalls.length, 0)
})

test('dynamic model mode forwards autoContext to the judge without changing the target route', async () => {
  const fake = createDynamicLlm({ replies: ['high'] })
  const result = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'context-parent' } },
    task: '继续',
    taskId: 'context-task',
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
    autoContext: {
      previousEffort: 'max',
      previousSummary: 'Investigate the login timeout.',
      taskCard: 'Fix the login timeout in src/session.js',
    },
  })

  assert.deepEqual(result, { selection: { provider: P, model: M, reasoningEffort: 'high' } })
  assert.equal(fake.prepareCalls.length, 1)
  const stream = fake.streamCalls[0]
  assert.match(stream.system, /Task card:/)
  assert.match(stream.system, /Previous summary:/)
  assert.match(stream.system, /Previous effort: max/)
  assert.equal(stream.messages[0].content[0].text, '继续')
  assert.deepEqual(fake.prepareCalls[0].config.provider, P)
  assert.deepEqual(fake.prepareCalls[0].config.model, M)
  assert.equal(Object.hasOwn(stream, 'sessionId'), false)
})

test('dynamic local mode falls back to the model default with a reason when the chosen tier is unsupported', async () => {
  const fake = createDynamicLlm({ efforts: ['low', 'high'] })

  const result = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: 'Redesign the system architecture and root cause the failure across modules',
  })

  assert.deepEqual(result.selection, { provider: P, model: M })
  assert.equal(Object.hasOwn(result.selection, 'reasoningEffort'), false)
  assert.match(result.reason, /max/)
  assert.match(result.reason, /default/)
  assert.equal(fake.prepareCalls.length, 0)
  assert.deepEqual(fake.resolveCalls.map(call => call.config), [
    { provider: P, model: M },
  ])
})

test('dynamic model mode judge route follows each task route without replacing the task model', async () => {
  const fake = createDynamicLlm({ replies: ['high', 'low'] })
  const judged = []
  const parent = { session: { id: 'judge-follow-parent' } }
  const config = { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } }

  const first = await resolveEffort({
    llm: fake.llm,
    route: { provider: 'route-a', model: 'task-a', effort: 'dynamic' },
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'judge-follow-a',
    config,
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })
  const second = await resolveEffort({
    llm: fake.llm,
    route: { provider: 'route-b', model: 'task-b', effort: 'dynamic' },
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'judge-follow-b',
    config,
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })

  assert.deepEqual(first.selection, { provider: 'route-a', model: 'task-a', reasoningEffort: 'high' })
  assert.deepEqual(second.selection, { provider: 'route-b', model: 'task-b', reasoningEffort: 'low' })
  assert.deepEqual(fake.prepareCalls.map(call => ({
    provider: call.config.provider,
    model: call.config.model,
  })), [
    { provider: 'route-a', model: 'task-a' },
    { provider: 'route-b', model: 'task-b' },
  ])
  assert.deepEqual(judged.map(info => ({ provider: info.provider, model: info.model })), [
    { provider: 'route-a', model: 'task-a' },
    { provider: 'route-b', model: 'task-b' },
  ])
})

test('changing only the judge model leaves the target task route unchanged', async () => {
  const fake = createDynamicLlm({ replies: ['high', 'low'] })
  const judged = []
  const parent = { session: { id: 'judge-switch-parent' } }
  const taskRoute = { provider: 'task-provider', model: 'task-model', effort: 'dynamic' }

  const first = await resolveEffort({
    llm: fake.llm,
    route: taskRoute,
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'judge-switch-a',
    config: { auto: { mode: 'model', judgeModel: { provider: 'judge-a', model: 'model-a' } } },
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })
  const second = await resolveEffort({
    llm: fake.llm,
    route: taskRoute,
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'judge-switch-b',
    config: { auto: { mode: 'model', judgeModel: 'judge-b/model-b' } },
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })

  assert.deepEqual(first.selection, { provider: 'task-provider', model: 'task-model', reasoningEffort: 'high' })
  assert.deepEqual(second.selection, { provider: 'task-provider', model: 'task-model', reasoningEffort: 'low' })
  assert.deepEqual(fake.prepareCalls.map(call => ({
    provider: call.config.provider,
    model: call.config.model,
  })), [
    { provider: 'judge-a', model: 'model-a' },
    { provider: 'judge-b', model: 'model-b' },
  ])
  assert.deepEqual(judged.map(info => ({ provider: info.provider, model: info.model })), [
    { provider: 'judge-a', model: 'model-a' },
    { provider: 'judge-b', model: 'model-b' },
  ])
})

test('inherit, default, and manual modes add no judge calls even when auto is in model mode', async () => {
  const fake = createDynamicLlm()
  const judged = []
  const { parent } = createParent({
    header: { provider: P, model: M, reasoningEffort: 'high' },
    current: { provider: P, model: M },
  })
  const config = { auto: { mode: 'model', judgeModel: 'judge-provider/judge-model' } }

  const inherited = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'inherit'),
    parent,
    config,
    task: 'anything',
    taskId: 'no-judge-inherit',
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })
  const manual = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'high'),
    parent,
    config,
    task: 'anything',
    taskId: 'no-judge-manual',
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })
  const modelDefault = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'default'),
    parent,
    config,
    task: 'anything',
    taskId: 'no-judge-default',
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })
  const nativeAuto = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'auto'),
    parent,
    config,
    task: 'anything',
    taskId: 'no-judge-native-auto',
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })

  assert.deepEqual(inherited.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual(manual.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual(modelDefault.selection, { provider: P, model: M })
  assert.deepEqual(nativeAuto.selection, { provider: P, model: M, reasoningEffort: 'auto' })
  assert.equal(fake.prepareCalls.length, 0)
  assert.equal(fake.modelInfoCalls.length, 0)
  assert.equal(judged.length, 0)
})

test('multiple candidates for one task share one judge call through the task cache', async () => {
  const fake = createDynamicLlm({ replies: ['high'] })
  const judged = []
  const parent = { session: { id: 'shared-parent' } }
  const config = { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } }

  const first = await resolveEffort({
    llm: fake.llm,
    route: { provider: 'route-1', model: 'model-1', effort: 'dynamic' },
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'shared-task',
    config,
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })
  const second = await resolveEffort({
    llm: fake.llm,
    route: { provider: 'route-2', model: 'model-2', effort: 'dynamic' },
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'shared-task',
    config,
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })

  assert.deepEqual(first.selection, { provider: 'route-1', model: 'model-1', reasoningEffort: 'high' })
  assert.deepEqual(second.selection, { provider: 'route-2', model: 'model-2', reasoningEffort: 'high' })
  assert.equal(fake.prepareCalls.length, 1)
  assert.deepEqual(fake.prepareCalls.map(call => ({
    provider: call.config.provider,
    model: call.config.model,
  })), [{ provider: 'route-1', model: 'model-1' }])
  assert.equal(judged.length, 1)
})

test('dynamic cache shares across parent objects with the same explicit sessionId', async () => {
  const fake = createDynamicLlm({ replies: ['high'] })
  let judged = 0
  const config = { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } }
  const call = parent => resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent,
    sessionId: 'shared-parent-session',
    task: 'Fix a typo in README.md',
    taskId: 'shared-session-task',
    config,
    onJudge: info => { if (info.phase === 'settled') judged += 1 },
  })

  const first = await call({ marker: 'parent-a' })
  const second = await call({ marker: 'parent-b' })

  assert.deepEqual(first.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual(second.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(judged, 1)
})

test('dynamic judge failure falls back through local rules and validates the selected tier', async () => {
  const fake = createDynamicLlm({ replies: ['I think the answer is high'] })
  const judged = []
  const parent = { session: { id: 'fallback-parent' } }

  const result = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'fallback-task',
    config: { auto: { mode: 'model', judgeModel: 'model', failure: 'local' } },
    onJudge: info => { if (info.phase === 'settled') judged.push(info) },
  })

  assert.deepEqual(result.selection, { provider: P, model: M, reasoningEffort: 'low' })
  assert.equal(typeof result.reason, 'string')
  assert.match(result.reason, /judge failed/)
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(judged.length, 1)
  assert.deepEqual(fake.resolveCalls.at(-1).config, {
    provider: P,
    model: M,
    reasoningEffort: 'low',
  })
})

test('dynamic judge cancellation propagates through resolveEffort', async () => {
  const started = deferred()
  let judgeSignal
  const llm = {
    async isModelInCatalog() {
      return true
    },
    async resolveCallConfig(config) {
      return { ...config }
    },
    async resolveModelInfo(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        reasoning: {
          efforts: [
            { id: 'low', name: 'low' },
            { id: 'high', name: 'high' },
            { id: 'max', name: 'max' },
          ],
        },
      }
    },
    prepareCall(config, signal) {
      judgeSignal = signal
      started.resolve()
      return new Promise(() => {})
    },
  }
  const parent = { session: { id: 'cancel-parent' } }
  const controller = new AbortController()
  const reason = new Error('caller cancelled dynamic judge')
  const pending = resolveEffort({
    llm,
    route: routeOf(M, 'dynamic'),
    parent,
    task: 'Fix a typo in README.md',
    taskId: 'cancel-task',
    config: { auto: { mode: 'model', judgeModel: 'model' } },
    signal: controller.signal,
  })
  pending.catch(() => {})

  await started.promise
  controller.abort(reason)

  await assert.rejects(pending, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(judgeSignal.aborted, true)
})

test('a caller signal cancels catalog validation and already-aborted calls', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel catalog')
  const started = deferred()
  const gate = deferred()
  const resolveCalls = []
  const llm = {
    isModelInCatalog() {
      started.resolve()
      return gate.promise
    },
    async resolveCallConfig(config) {
      resolveCalls.push(config)
      return { ...config }
    },
  }

  const pending = resolveEffort({
    llm,
    route: routeOf(M, 'high'),
    signal: controller.signal,
  })
  pending.catch(() => {})
  await started.promise
  controller.abort(reason)

  await assert.rejects(pending, (error) => {
    assert.equal(error, reason)
    return true
  })
  assert.equal(resolveCalls.length, 0)
  gate.resolve(true)
  await Promise.resolve()

  const preAborted = new AbortController()
  const preReason = new Error('already aborted')
  preAborted.abort(preReason)
  let calls = 0
  const idle = {
    isModelInCatalog() {
      calls += 1
      return true
    },
    resolveCallConfig() {
      calls += 1
      return {}
    },
  }
  await assert.rejects(
    resolveEffort({ llm: idle, route: routeOf(M), signal: preAborted.signal }),
    (error) => {
      assert.equal(error, preReason)
      return true
    },
  )
  assert.equal(calls, 0)
})

test('a caller signal cancels resolveCallConfig and is forwarded to the host', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel config')
  const started = deferred()
  const gate = deferred()
  let passedSignal
  const llm = {
    async isModelInCatalog() {
      return true
    },
    resolveCallConfig(config, signal) {
      passedSignal = signal
      started.resolve()
      return gate.promise
    },
  }

  const pending = resolveEffort({
    llm,
    route: routeOf(M, 'high'),
    signal: controller.signal,
  })
  pending.catch(() => {})
  await started.promise
  assert.equal(passedSignal.aborted, false)
  controller.abort(reason)
  assert.equal(passedSignal.aborted, true)
  await assert.rejects(pending, (error) => {
    assert.equal(error, reason)
    return true
  })
  gate.reject(reason)
  await Promise.resolve()
})

test('concurrent effort resolutions share only the in-flight catalog query and never reuse it', async () => {
  const gates = []
  const catalogCalls = []
  const resolveCalls = []
  const llm = {
    isModelInCatalog(provider, model) {
      catalogCalls.push({ provider, model })
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    },
    async resolveCallConfig(config) {
      resolveCalls.push({ ...config })
      return { ...config }
    },
  }

  const first = resolveEffort({ llm, route: routeOf(M, 'high') })
  const second = resolveEffort({ llm, route: routeOf(M, 'max') })
  await until(() => gates.length === 1, 'concurrent calls should share one in-flight catalog check')
  gates[0].resolve(true)
  assert.deepEqual((await first).selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual((await second).selection, { provider: P, model: M, reasoningEffort: 'max' })
  assert.equal(catalogCalls.length, 1)
  assert.equal(resolveCalls.length, 2)

  const third = resolveEffort({ llm, route: routeOf(M) })
  await until(() => gates.length === 2, 'a later call must issue a fresh catalog check')
  gates[1].resolve(true)
  assert.deepEqual((await third).selection, { provider: P, model: M })
  assert.equal(catalogCalls.length, 2)
  assert.equal(resolveCalls.length, 3)
})

test('invalid routes are rejected before any LLM call', async () => {
  let calls = 0
  const llm = {
    isModelInCatalog() {
      calls += 1
      return true
    },
    resolveCallConfig() {
      calls += 1
      return {}
    },
  }

  await assert.rejects(
    resolveEffort({ llm, route: { provider: '', model: M, effort: 'high' } }),
    TypeError,
  )
  await assert.rejects(
    resolveEffort({ llm, route: { provider: P, model: M, effort: 42 } }),
    TypeError,
  )
  assert.equal(calls, 0)
})

test('dynamic resolveEffort forwards ledger, revision, and recordEvent to the judge', async () => {
  const fake = createDynamicLlm({ replies: ['high'] })
  const ledgerCalls = []
  let judgeArity
  const ledger = {
    async judgeOnce(key, fn) {
      ledgerCalls.push(key)
      judgeArity = fn.length
      return await fn()
    },
  }
  const events = []
  const result = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'effort-ledger-parent' } },
    task: 'Fix a typo in README.md',
    taskId: 'effort-ledger-task',
    revision: 9,
    config: { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } },
    ledger,
    recordEvent: event => events.push(event),
  })

  assert.deepEqual(result, { selection: { provider: P, model: M, reasoningEffort: 'high' } })
  assert.deepEqual(ledgerCalls, [{
    taskId: 'effort-ledger-task',
    revision: 9,
    sessionId: 'effort-ledger-parent',
  }])
  assert.equal(judgeArity, 0)
  assert.equal(fake.prepareCalls.length, 1)
  assert.equal(events.length, 0, 'the ledger owns auto.judge events once it is entered')
})

test('dynamic revalidation falls back through local rules when the host rejects the judged tier', async () => {
  const unsupported = Object.assign(
    new Error('provider rejected the effort'),
    { code: 'UNSUPPORTED_REASONING_EFFORT' },
  )
  const typoFake = createDynamicLlm({
    replies: ['high'],
    resolve(config) {
      if (config.reasoningEffort === 'high' || config.reasoningEffort === 'max') throw unsupported
      return { ...config }
    },
  })
  const typo = await resolveEffort({
    llm: typoFake.llm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'revalidate-parent' } },
    task: 'Fix a typo in README.md',
    taskId: 'revalidate-unsupported',
    config: { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } },
  })

  assert.deepEqual(typo.selection, { provider: P, model: M, reasoningEffort: 'low' })
  assert.match(typo.reason, /not supported/)
  assert.match(typo.reason, /local rule selected "low"/)
  assert.deepEqual(typoFake.resolveCalls.map(call => call.config), [
    { provider: P, model: M, reasoningEffort: 'high' },
    { provider: P, model: M, reasoningEffort: 'low' },
  ])

  const archFake = createDynamicLlm({
    replies: ['high'],
    resolve(config) {
      if (config.reasoningEffort === 'high' || config.reasoningEffort === 'max') throw unsupported
      return { ...config }
    },
  })
  const arch = await resolveEffort({
    llm: archFake.llm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'revalidate-default-parent' } },
    task: 'Redesign the architecture and root cause the failure',
    taskId: 'revalidate-default',
    config: { auto: { mode: 'model', judgeModel: 'model', failure: 'default' } },
  })

  assert.equal(Object.hasOwn(arch.selection, 'reasoningEffort'), false)
  assert.match(arch.reason, /not supported/)
  assert.match(arch.reason, /default/)
  assert.deepEqual(archFake.resolveCalls.map(call => call.config), [
    { provider: P, model: M, reasoningEffort: 'high' },
    { provider: P, model: M, reasoningEffort: 'max' },
    { provider: P, model: M },
  ])
})

test('non-dynamic modes never call the judge ledger or emit auto judge events', async () => {
  const fake = createDynamicLlm()
  let ledgerCalls = 0
  const ledger = {
    async judgeOnce() {
      ledgerCalls += 1
      return { ok: true, effort: 'high' }
    },
  }
  const events = []
  const result = await resolveEffort({
    llm: fake.llm,
    route: routeOf(M, 'default'),
    parent: untouchedParent,
    task: 'anything',
    taskId: 'no-dynamic-ledger',
    revision: 12,
    ledger,
    recordEvent: event => events.push(event),
    config: { auto: { mode: 'model', judgeModel: 'model' } },
  })

  assert.deepEqual(result.selection, { provider: P, model: M })
  assert.equal(ledgerCalls, 0)
  assert.equal(events.length, 0)
  assert.equal(fake.prepareCalls.length, 0)
})

function createClock(start = 1000, wall = 1790000000123) {
  return {
    now: start,
    wall,
    reads: 0,
    wallReads: 0,
    advance(ms) { this.now += ms },
  }
}

async function withClock(clock, run) {
  const originalNow = performance.now
  const originalDateNow = Date.now
  performance.now = () => {
    clock.reads += 1
    return clock.now
  }
  Date.now = () => {
    clock.wallReads += 1
    return clock.wall
  }
  try {
    return await run()
  } finally {
    performance.now = originalNow
    Date.now = originalDateNow
  }
}

function timedLlm(fake, clock, {
  catalog = 0, modelInfo = 0, judge = 0, validate = 0, reject,
} = {}) {
  return {
    ...fake.llm,
    async isModelInCatalog(provider, model) {
      clock.advance(catalog)
      return await fake.llm.isModelInCatalog(provider, model)
    },
    async resolveModelInfo(provider, model, signal) {
      clock.advance(modelInfo)
      return await fake.llm.resolveModelInfo(provider, model, signal)
    },
    async resolveCallConfig(config, signal) {
      clock.advance(validate)
      if (typeof reject === 'function' && reject(config)) {
        const error = new Error(`unsupported ${String(config.reasoningEffort)}`)
        error.code = 'UNSUPPORTED_REASONING_EFFORT'
        throw error
      }
      return await fake.llm.resolveCallConfig(config, signal)
    },
    async prepareCall(config, signal) {
      clock.advance(judge)
      return await fake.llm.prepareCall(config, signal)
    },
  }
}

test('dynamic decisionStats contains the final source, effort and wall clock only', async () => {
  const clock = createClock(1000)
  const fake = createDynamicLlm({ replies: ['high'] })
  const llm = timedLlm(fake, clock, { catalog: 100, modelInfo: 200, judge: 300, validate: 400 })
  const result = await withClock(clock, () => resolveEffort({
    llm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'stats-scope-parent' } },
    task: 'Fix a typo in README.md',
    taskId: 'stats-scope-task',
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
    includeDecisionCode: true,
  }))

  assert.equal(result.reasonCode, 'judge')
  assert.deepEqual(result.selection, { provider: P, model: M, reasoningEffort: 'high' })
  assert.deepEqual(result.decisionStats, {
    source: 'model',
    level: 'high',
    at: 1790000000123,
  })
  assert.deepEqual(Object.keys(result.decisionStats).sort(), ['at', 'level', 'source'])
  assert.equal(clock.reads, 2)
  assert.equal(fake.prepareCalls.length, 1)
})

test('dynamic decisionStats classifies local, default, and reused-judge decisions', async () => {
  const local = await resolveEffort({
    llm: createDynamicLlm().llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: 'Fix a typo in README.md',
    config: { auto: { mode: 'local' } },
    includeDecisionCode: true,
  })
  assert.equal(local.reasonCode, 'local')
  assert.equal(local.decisionStats.source, 'local')
  assert.equal(local.decisionStats.level, 'low')
  assert.equal(local.decisionStats.level, local.selection.reasoningEffort)
  assert.equal('durationMs' in local.decisionStats, false)
  assert.equal(Number.isSafeInteger(local.decisionStats.at) && local.decisionStats.at > 0, true)

  const untimedClock = createClock(1000)
  const untimed = await withClock(untimedClock, () => resolveEffort({
    llm: createDynamicLlm().llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: 'Fix a typo in README.md',
  }))
  assert.equal(untimedClock.reads, 0)
  assert.equal(Object.hasOwn(untimed, 'decisionStats'), false)
  assert.equal(Object.hasOwn(untimed, 'reasonCode'), false)

  const manual = await resolveEffort({
    llm: createDynamicLlm().llm,
    route: routeOf(M, 'high'),
    parent: untouchedParent,
    includeDecisionCode: true,
  })
  assert.equal(Object.hasOwn(manual, 'decisionStats'), false)

  const defaulted = await resolveEffort({
    llm: createDynamicLlm({ efforts: ['low', 'high'] }).llm,
    route: routeOf(M, 'dynamic'),
    parent: untouchedParent,
    task: 'Redesign the system architecture and root cause the failure across modules',
    config: { auto: { mode: 'local' } },
    includeDecisionCode: true,
  })
  assert.equal(defaulted.reasonCode, 'local-unsupported')
  assert.deepEqual(defaulted.selection, { provider: P, model: M })
  assert.equal(defaulted.decisionStats.source, 'local')
  assert.equal(defaulted.decisionStats.level, null)

  const reused = await resolveEffort({
    llm: createDynamicLlm({ efforts: ['low', 'high', 'max', 'off'], replies: ['off'] }).llm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'reused-stats-parent' } },
    task: '继续',
    taskId: 'reused-stats-task',
    autoContext: { previousEffort: 'max' },
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
    includeDecisionCode: true,
  })
  assert.equal(reused.reasonCode, 'judge-follow-up-reused')
  assert.deepEqual(reused.selection, { provider: P, model: M, reasoningEffort: 'max' })
  assert.equal('decisionStats' in reused, false)
})

test('target rejection records only the validated local fallback or explicit default', async () => {
  const clock = createClock(0, 1790000000456)
  const fake = createDynamicLlm({ replies: ['high'] })
  const llm = timedLlm(fake, clock, {
    catalog: 100,
    modelInfo: 200,
    judge: 300,
    validate: 50,
    reject: config => config.reasoningEffort === 'high',
  })
  const localFallback = await withClock(clock, () => resolveEffort({
    llm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'fallback-stats-parent' } },
    task: 'Fix a typo in README.md',
    taskId: 'fallback-stats-task',
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
    includeDecisionCode: true,
  }))

  assert.equal(localFallback.reasonCode, 'target-rejected')
  assert.deepEqual(localFallback.selection, { provider: P, model: M, reasoningEffort: 'low' })
  assert.match(localFallback.reason, /local rule selected "low"/)
  assert.deepEqual(localFallback.decisionStats, {
    source: 'local',
    level: 'low',
    at: 1790000000456,
  })
  assert.equal(clock.reads, 2)

  const defaultClock = createClock(0, 1790000000789)
  const defaultFake = createDynamicLlm({ replies: ['high'] })
  const defaultLlm = timedLlm(defaultFake, defaultClock, {
    catalog: 10,
    modelInfo: 20,
    judge: 30,
    validate: 5,
    reject: config => config.reasoningEffort === 'high' || config.reasoningEffort === 'max',
  })
  const defaultFallback = await withClock(defaultClock, () => resolveEffort({
    llm: defaultLlm,
    route: routeOf(M, 'dynamic'),
    parent: { session: { id: 'fallback-default-parent' } },
    task: 'Redesign the architecture and root cause the failure',
    taskId: 'fallback-default-task',
    config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'default' } },
    includeDecisionCode: true,
  }))

  assert.equal(defaultFallback.reasonCode, 'target-rejected')
  assert.deepEqual(defaultFallback.selection, { provider: P, model: M })
  assert.match(defaultFallback.reason, /using model default/)
  assert.deepEqual(defaultFallback.decisionStats, {
    source: 'local',
    level: null,
    at: 1790000000789,
  })
  assert.equal(defaultClock.reads, 2)
})

test('failed validation still times a real stream, not an aborted preflight', async () => {
  const catalogClock = createClock()
  const catalogLlm = timedLlm(createDynamicLlm(), catalogClock, { catalog: 100, modelInfo: 200 })
  catalogLlm.isModelInCatalog = async () => false
  await withClock(catalogClock, async () => {
    await assert.rejects(resolveEffort({
      llm: catalogLlm,
      route: routeOf(M, 'dynamic'),
      parent: untouchedParent,
      task: 'Fix a typo in README.md',
      config: { auto: { mode: 'local' } },
      includeDecisionCode: true,
    }), error => error?.code === 'UNKNOWN_MODEL')
  })
  assert.equal(catalogClock.reads, 0)
  assert.equal(catalogClock.wallReads, 0)

  const failedClock = createClock(0, 1790000000999)
  const failedLlm = timedLlm(createDynamicLlm({ replies: ['I think high'] }), failedClock, {
    catalog: 10,
    modelInfo: 20,
    judge: 30,
    validate: 5,
    reject: () => true,
  })
  await withClock(failedClock, async () => {
    await assert.rejects(resolveEffort({
      llm: failedLlm,
      route: routeOf(M, 'dynamic'),
      parent: { session: { id: 'failed-stats-parent' } },
      task: 'Fix a typo in README.md',
      taskId: 'failed-stats-task',
      config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'local' } },
      includeDecisionCode: true,
    }), error => error?.code === 'UNSUPPORTED_REASONING_EFFORT')
  })
  assert.equal(failedClock.reads, 2)
  assert.equal(failedClock.wallReads, 0)

  const abortedClock = createClock(0, 1790000001000)
  const abortedFake = createDynamicLlm({ replies: ['high'] })
  const abortedLlm = timedLlm(abortedFake, abortedClock, { catalog: 10, modelInfo: 20, judge: 30 })
  const controller = new AbortController()
  abortedLlm.prepareCall = async (config, signal) => {
    controller.abort(new Error('cancelled during judge'))
    return await abortedFake.llm.prepareCall(config, signal)
  }
  await withClock(abortedClock, async () => {
    await assert.rejects(resolveEffort({
      llm: abortedLlm,
      route: routeOf(M, 'dynamic'),
      parent: { session: { id: 'aborted-stats-parent' } },
      task: 'Fix a typo in README.md',
      taskId: 'aborted-stats-task',
      config: { auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'local' } },
      signal: controller.signal,
      includeDecisionCode: true,
    }), error => error?.message === 'cancelled during judge')
  })
  assert.equal(abortedClock.reads, 0)
  assert.equal(abortedClock.wallReads, 0)
})

test('only fresh decisions count: identical local requests, one shared stream, cache and restored ledger', async () => {
  const fake = createDynamicLlm({ replies: ['high'] })
  const options = { llm: fake.llm, route: routeOf(M, 'dynamic'), sessionId: 'parent', taskId: 'same',
    task: 'Fix a typo in README.md', config: { auto: { mode: 'model' } }, includeDecisionCode: true }
  const pair = await Promise.all([resolveEffort(options), resolveEffort(options)])
  assert.equal(pair.filter(r => r.decisionStats).length, 1)
  assert.equal((await resolveEffort(options)).decisionStats, undefined)
  assert.equal(fake.prepareCalls.length, 1)
  for (const cached of [{ ok: true, effort: 'low' }, { ok: false, reason: 'judge-pending' }]) {
    assert.equal((await resolveEffort({ ...options, ledger: { judgeOnce: () => cached } })).decisionStats, undefined)
  }
  const local = { ...options, config: { auto: { mode: 'local' } } }
  assert.equal((await resolveEffort({ ...local, task: '继续', autoContext: { previousEffort: 'high' } })).decisionStats, undefined)
  assert.equal((await resolveEffort({ ...local, task: '' })).decisionStats, undefined)
  for (let i = 0; i < 100; i++) assert.equal((await resolveEffort(local)).decisionStats.source, 'local')
})
