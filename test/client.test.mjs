import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { AGENT_IDS, defaultConfig as runtimeDefaults } from '../lib/normalize-config.js'

// Legacy settings forms carried the work fields only at the top level.
function defaultConfig() {
  const raw = runtimeDefaults()
  raw.schemes = raw.schemes.map(({ id, name, specialists }) => ({ id, name, specialists }))
  // Exercise the settings draft's unconfigured default, not the runtime default.
  delete raw.mainEffort
  return raw
}
const active = config => config.schemes.find(s => s.id === (config.activeScheme ?? 'default'))
function checkSchemeSave(host, revision, expected) {
  const write = host.writes.at(-1)
  assert.equal(write.revision, revision)
  assert.deepEqual(write.ops.map(op => [op.op, ...op.path]), [['set', 'schemes']])
  for (const [field, value] of Object.entries(expected)) assert.deepEqual(write.ops[0].value[0][field], value)
}

const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const specialists = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian']
const roleOrder = ['explorer', 'observer', 'librarian', 'oracle', 'designer', 'fixer']
const catalog = { ok: true, value: {
  groups: [{ id: 'p', name: 'Provider', models: [
    { id: 'a', name: 'A', reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'auto', name: 'Auto' }] } },
    { id: 'b', name: 'B', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
    { id: 'plain', name: 'Non-reasoning model' },
  ] }, { id: 'q', name: 'Other', models: [
    { id: 'c', name: 'C' },
  ] }], failures: [], routableProviders: ['p', 'q'],
} }
const slimAutoReadDefaults = {
  slimAutoReadMaxRequests: 4,
  slimAutoReadMaxReadLines: 80,
  slimAutoReadMaxOutputBytes: 8192,
  slimAutoReadAlignReadLimit: true,
  slimAutoReadSpill: false,
}
const configWithSlimRead = (overrides = {}) => ({ ...defaultConfig(), ...slimAutoReadDefaults, ...overrides })

function fixture(t, value = defaultConfig(), { window = {}, modelsKey = 'remote.models', ...globals } = {}) {
  let slot, section, menu, usage, dock, dictionaries, calls = 0, snapshot = { status: 'ready', writable: true, revision: 0, value }
  const subscriptions = new Set(), events = new Map(), effects = [], modules = [], writes = []
  const requests = []
  const slotInjections = [], slotRegistrations = []
  const fetch = (url, init) => new Promise(resolve => requests.push({ url, init,
    reply: value => resolve({ ok: true, status: 200, json: async () => value }),
    fail: (value, status = 500) => resolve({ ok: false, status, json: async () => value }),
  }))
  const hooks = []
  let cursor, nodes
  const React = {
    Fragment: Symbol('fragment'),
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type(props)
      const element = { tag: type, ...props, children: children.flat(Infinity).filter(x => x != null && x !== false) }
      nodes.push(element)
      return element
    },
    useState(initial) {
      const slot = cursor++
      if (!(slot in hooks)) hooks[slot] = initial
      return [hooks[slot], next => { hooks[slot] = next }]
    },
    useRef(initial) { return this.useState({ current: initial })[0] },
    useEffect(callback, deps) {
      const index = cursor++
      if (hooks[index]?.deps?.every((d, i) => d === deps[i])) return
      hooks[index]?.cleanup?.()
      hooks[index] = { deps, cleanup: callback() }
    },
  }
  window.confirm ??= () => true
  window.__ModuleLoader__ = { load: entry => modules.push(entry) }
  runInNewContext(script, { window, fetch, AbortController, setTimeout, clearTimeout, ...globals })
  assert.equal(modules.length, 1)
  assert.equal(modules[0].id, 'dsh-auto-slim')
  const plugin = modules[0].factory(name => { assert.equal(name, 'react'); return React })
  assert.equal(plugin.inject.includes('remote.models'), false)
  assert.equal(plugin.inject.includes('remote:models'), false)
  assert.ok(plugin.inject.includes('remote'))
  const push = patch => {
    snapshot = { ...snapshot, ...patch }
    for (const fn of subscriptions) fn()
  }
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) { subscriptions.add(fn); return () => subscriptions.delete(fn) },
    async mutate(ops, revision) {
      writes.push(structuredClone({ ops, revision }))
      if (host.reject) return host.reject()
      assert.equal(revision, snapshot.revision)
      const next = structuredClone(snapshot.value)
      for (const op of ops) next[op.path[0]] = structuredClone(op.value)
      push({ value: next, revision: revision + 1 })
      return true
    },
  }
  const on = (name, fn) => { events.set(name, fn); return () => events.delete(name) }
  const host = {
    push, events, writes, get snapshot() { return snapshot }, get calls() { return calls },
    catalog: async () => catalog,
    render(language = 'en') {
      nodes = []
      cursor = 0
      return section({ ...face, t: k => dictionaries[language][k], usePage: selector => selector(face.hooks.page.getSnapshot()) })
    },
    failures: [], requests, slotInjections, slotRegistrations,
    unmountUsage() {
      for (const hook of hooks) {
        if (typeof hook?.cleanup !== 'function') continue
        const cleanup = hook.cleanup
        hook.cleanup = undefined
        cleanup()
      }
    },
    usage(sessionId, language = 'en') {
      nodes = []
      cursor = 0
      const injected = usage.options.inject(sessionId)
      return usage.component({ ...injected, sessionId, t: key => dictionaries[language][key],
        usePage: selector => selector(injected.hooks.page.getSnapshot()) })
    },
    reminder(inbox, language = 'en', projection = true) {
      nodes = []
      cursor = 200
      const props = { t: key => dictionaries[language][key] }
      if (projection) props.useProjection = key => { assert.equal(key, 'inbox'); return inbox }
      return dock.component(props)
    },
    directories: new Map(),
    menu(sessionId, locked = false, language = 'en') {
      nodes = []
      cursor = 100
      const injected = menu.options.inject(sessionId)
      host.menuView = menu.component({ ...injected, sessionId, locked, t: k => dictionaries[language][k], reportFailure: message => host.failures.push(message),
        usePage: selector => selector(injected.hooks.page.getSnapshot()),
        useSlimOptions: selector => selector(injected.hooks.slimOptions.getSnapshot()),
        useSlimDirectory: selector => selector(injected.hooks.slimDirectory.getSnapshot()) })
      return nodes.find(n => n.tag === 'select' || n.role === 'switch')
    },
    effort(sessionId, locked = false, language = 'en') {
      host.menu(sessionId, locked, language)
      const label = host.find('label', language === 'zh' ? '思考等级' : 'Thinking level')
      assert.equal(label.children[1].tag, 'select')
      return label.children[1]
    },
    reopenMenu(sessionId, locked = false, language = 'en') {
      for (let index = 100; index < hooks.length && index < 200; index++) {
        hooks[index]?.cleanup?.()
        hooks[index] = undefined
      }
      return host.menu(sessionId, locked, language)
    },
    prompt(id, value) {
      host.find('textarea', `${id} · Additional instructions`).onChange({ target: { value } })
      host.render()
    },
    page: () => face.hooks.page.getSnapshot(),
    scheme: () => active(host.page().config),
    tab(key, language = 'en') {
      host.render(language)
      nodes.find(n => n.id === `das-tab-${key}`).onClick()
      return host.render(language)
    },
    expand(index) { nodes.filter(n => hasClass(n, 'role-toggle') && n['aria-expanded'] === false)[index].onClick() },
    find(type, label, index = 0) {
      const matches = nodes.filter(n => n.tag === type && (label == null || (n['aria-label'] || n.children[0]) === label))
      assert.ok(matches[index], `missing ${type} ${label} ${index}`)
      return matches[index]
    },
    group(className, index = 0) {
      const groups = nodes.filter(n => n.className?.split(' ').includes(className))
      assert.ok(groups[index], `missing group ${className} ${index}`)
      return groups[index].children.flatMap(child => child.tag === React.Fragment ? child.children : [child])
    },
    click(label, index) {
      const button = host.find('button', label, index)
      assert.ok(!button.disabled, label)
      return button.onClick()
    },
    change(label, value, index) {
      host.find('label', label, index).children[1].onChange({ target: { value } })
      host.render()
    },
    choose(name, value) {
      host.find('select', name).onChange({ target: { value } })
      host.render()
    },
    useMain(checked) {
      host.find('input', checked ? 'Synthesize with the main model' : 'Independent synthesizer')
        .onChange({ target: { checked: true } })
      host.render()
    },
  }
  const modelsService = { catalog() { calls++; return host.catalog() } }
  let labelLanguage = 'zh'
  plugin.apply({
    effect(fn) { effects.push(fn()) }, on,
    get(name) { return name === modelsKey ? modelsService : undefined },
    locale: {
      register(ns, dicts) { assert.equal(ns, 'auto-slim'); dictionaries = dicts; return () => {} },
      bind: () => key => dictionaries[labelLanguage][key],
    },
    slots: {
      inject(name, register) { slotInjections.push(name); register() },
      register(options, component) {
        slotRegistrations.push([options.name, options.id ?? options.key])
        if (options.name === 'settings.section') { slot = options; section = component }
        else if (options.name === 'conversation.view') usage = { options, component }
        else if (options.name === 'conversation.input.model.options') menu = { options, component }
        else if (options.name === 'conversation.composer.dock') dock = { options, component }
        return () => {}
      },
    },
    configForms: { get(ns) { assert.equal(ns, 'auto-slim'); return form } },
    modelDirectories: { directoryFor(id) {
      assert.ok(id)
      if (!host.directories.has(id)) {
        const state = { groups: catalog.value.groups, current: { provider: 'p', model: 'a' }, routable: true, status: 'ready' }
        host.directories.set(id, { store: { getSnapshot: () => state } })
      }
      return host.directories.get(id)
    } },
    remote: { $on: on, models: modelsService },
  })
  assert.equal(slot.id, 'auto-slim')
  assert.equal(slot.name, 'settings.section')
  assert.equal(slot.label(), 'Slim委派')
  assert.equal(menu.options.name, 'conversation.input.model.options')
  assert.equal(menu.options.label, 'Auto Slim')
  assert.equal(usage.options.name, 'conversation.view')
  assert.equal(usage.options.label(), 'Token 用量')
  labelLanguage = 'en'
  assert.equal(usage.options.label(), 'Token Usages')
  labelLanguage = 'zh'
  assert.equal(dock.options.name, 'conversation.composer.dock')
  assert.equal(dock.options.id, 'auto-slim')
  assert.equal(dock.options.locale, 'auto-slim')
  const face = slot.inject()
  t.after(() => {
    for (const hook of hooks) hook?.cleanup?.()
    for (const stop of effects) stop()
    assert.equal(subscriptions.size, 0)
    assert.equal(events.size, 0)
  })
  return host
}

function backupFixture(t, value, options = {}) {
  const blobs = [], downloads = [], revoked = []
  const document = {
    querySelector: () => ({}),
    createElement(tag) {
      return { tag, click() { downloads.push(this) } }
    },
  }
  const URL = {
    createObjectURL(blob) { blobs.push(blob); return 'blob:settings' },
    revokeObjectURL(url) { revoked.push(url) },
  }
  const host = fixture(t, value, { document, URL, Blob, ...options })
  return { host, blobs, downloads, revoked }
}

test('classic module loads without DOM, only saves changed fields with revision zero', async t => {
  const host = fixture(t)
  host.render()
  assert.equal(host.calls, 0)
  const [prefer, strategy] = host.group('delegation-controls')
  assert.equal(prefer, host.find('button', 'Prefer specialists'))
  assert.equal(strategy, host.find('label', 'Strategy'))
  assert.equal(strategy.className, 'delegation-strategy')
  assert.equal(strategy.children[1].tag, 'select')
  host.click('Prefer specialists')
  host.render()
  assert.equal(host.snapshot.value.specialistsFirst, true)
  host.change('Strategy', 'aggressive')
  await host.click('Save changes')
  assert.equal(host.writes.length, 1)
  checkSchemeSave(host, 0, { specialistsFirst: false, delegationStrategy: 'aggressive' })
  assert.equal(host.snapshot.value.specialistsFirst, true)
  assert.equal(host.snapshot.value.delegationStrategy, 'balanced')
  assert.equal(host.page().notice, 'saved')
  assert.equal(host.page().dirty, false)
  assert.equal(host.calls, 0)
  assert.equal(host.requests.length, 0, 'saving settings never starts a model check')
})

test('model catalog resolves both the 0.3 dot key and the 0.4 colon namespace key', async t => {
  for (const modelsKey of ['remote.models', 'remote:models']) {
    const host = fixture(t, defaultConfig(), { modelsKey })
    host.render()
    await host.click('Refresh models')
    assert.equal(host.calls, 1, modelsKey)
    assert.equal(host.page().catalog.status, 'ready', modelsKey)
  }
})

test('sparse presets migrate once from raw user data and switch independently of global switches', async t => {
  const shared = { docs: 'read-only' }
  const schemes = [{ id: 'A', future: { untouched: true }, specialists: { oracle: { enabled: false, model: { provider: 'gone', model: 'old' } } } },
    { id: 'B', auto: { mode: 'local' }, slimAutoRead: false, council: { useMain: true, synthesizer: 'opaque' } }]
  const config = { activeScheme: 'A', slimAutoReadMaxRequests: 7, auto: { mode: 'model', judgeModel: ' MODEL ' },
    externalToolPolicies: shared, schemes: [{ id: 'A', auto: { mode: 'local' } }, { id: 'B' }] }
  const host = fixture(t, config)
  host.push({ user: { schemes }, base: { schemes: [{ id: 'default' }] } })
  host.render()
  assert.equal(host.scheme().auto.mode, 'model')
  assert.equal(host.scheme().slimAutoReadMaxRequests, 7)
  assert.equal(host.page().issues.length, 0, 'unavailable disabled routes do not block migration')
  host.change('Active preset', 'B')
  assert.equal(host.writes.length, 0)
  assert.equal(host.scheme().auto.mode, 'local')
  assert.equal(host.scheme().slimAutoReadMaxRequests, 7)
  assert.equal(host.scheme().slimAutoRead, false)
  assert.match(readingView(host.render()), /In use: A.*Editing: B/)
  await host.click('Save changes')
  assert.equal(host.writes.length, 1)
  assert.equal(host.writes[0].revision, 0)
  assert.deepEqual(host.writes[0].ops.map(op => op.path), [['activeScheme'], ['schemes']])
  const migrated = host.writes[0].ops[1].value
  assert.deepEqual(migrated[1].future, schemes[0].future)
  assert.equal(migrated[1].auto.judgeModel, ' MODEL ')
  assert.equal(migrated[2].council.synthesizer, 'opaque')
  const next = fixture(t, { activeScheme: 'B', schemes: migrated, externalToolPolicies: shared })
  next.render()
  next.change('Active preset', 'A')
  await next.click('Save changes')
  assert.deepEqual(next.writes[0].ops, [{ op: 'set', path: ['activeScheme'], value: 'A' }])
  assert.equal(next.scheme().auto.mode, 'model')
  assert.equal(next.scheme().slimAutoReadMaxRequests, 7)
  next.render()
  next.click('New')
  assert.equal(next.scheme().auto.mode, 'local')
  assert.equal(next.scheme().auto.trigger, 'adaptive')
  assert.equal(next.scheme().slimAutoRead, true)
  assert.equal(next.scheme().slimAutoReadMaxRequests, 4)
  assert.deepEqual(next.snapshot.value.externalToolPolicies, shared)
})

test('unrecoverable projections and duplicate IDs show an actionable error without any replacement', async t => {
  for (const [raw, reason] of [[{ __jsExpr: 'presets' }, 'unsafeSchemes'], [[{ id: 'A' }, { id: 'A' }], 'duplicateScheme'],
    [[{ id: 'B' }], 'unsafeSchemes'], [[{ id: 'A', auto: { trigger: 'unknown' } }], 'invalidPreference']]) {
    const host = fixture(t, { activeScheme: 'A', schemes: [{ id: 'A' }] })
    host.push({ user: { schemes: raw } })
    const view = host.render()
    assert.equal(host.page().issues[0].reason, reason)
    assert.match(readingView(view), /configuration|preset IDs/)
    assert.equal(host.page().writable, false)
    host.find('button', 'New').onClick()
    await host.find('button', 'Save changes').onClick()
    assert.equal(host.page().dirty, false)
    assert.equal(host.writes.length, 0)
  }
})

test('hidden errors select and focus the correct preset, independent fields survive switching and discard', t => {
  const messages = []
  const host = fixture(t, { activeScheme: 'A', schemes: [{ id: 'A', slimAutoReadMaxRequests: 7 }, { id: 'B', slimAutoRead: false }] },
    { window: { confirm(message) { messages.push(message); return messages.length > 1 } } })
  host.tab('other')
  host.change('Max requests per call', '11')
  host.change('Max lines per read request', '222')
  host.find('input', 'Per turn').onChange()
  host.tab('general')
  host.change('Active preset', 'B')
  host.tab('specialists')
  host.change('Strategy', 'aggressive')
  const issue = host.page().issues[0]
  assert.deepEqual([issue.schemeId, issue.tab, issue.path], ['A', 'other', 'slimAutoReadMaxRequests'])
  const view = host.render()
  assert.match(textOf(findNode(view, node => node.id === 'das-tab-other')), /!1/)
  const bar = findNode(view, node => node.role === 'tablist')
  const calls = []
  const field = { matches: () => false, focus() { calls.push('focus') }, scrollIntoView() { calls.push('scroll') } }
  bar.ref.current = { closest: () => ({ querySelector: id => {
    calls.push(id)
    return { querySelector(selector) { calls.push(selector); return field } }
  } }) }
  host.click('Show issue in “A” (changes the preset to be saved)')
  host.render()
  assert.deepEqual(calls, ['#das-panel-other', '[data-setting="slimAutoReadMaxRequests"]', 'focus', 'scroll'])
  assert.equal(host.scheme().slimAutoReadMaxRequests, 11)
  assert.equal(host.scheme().auto.trigger, 'turn')
  host.click('Enable slim_auto_read')
  assert.equal(host.scheme().slimAutoReadMaxRequests, 7)
  assert.equal(host.scheme().slimAutoReadMaxReadLines, 222)
  host.tab('general')
  host.change('Active preset', 'B')
  assert.equal(host.scheme().delegationStrategy, 'aggressive')
  host.click('Discard')
  assert.equal(host.page().dirty, true)
  assert.match(messages[0], /all unsaved changes/)
  host.click('Discard')
  assert.equal(host.scheme().id, 'A')
  assert.equal(host.scheme().slimAutoReadMaxReadLines, 80)
  assert.equal(host.scheme().auto.trigger, 'adaptive')
  assert.equal(host.page().dirty, false)
})

test('all decision timings are selectable, keep drafts across presets and persist the chosen timing', async t => {
  const config = { ...defaultConfig(), activeScheme: 'B', schemes: [
    { id: 'A', name: 'Alpha', auto: { trigger: 'turn' } },
    { id: 'B', name: 'Beta', auto: { trigger: 'step' } },
  ] }
  const host = fixture(t, config)
  let view = host.tab('other')
  assert.equal(host.find('input', 'Per step').checked, true)
  assert.match(readingView(view), /Preference: Per step/)
  assert.match(textOf(view), /Evaluate the level for the next step on each step\. A judge model adds latency and cost\./)
  assert.match(textOf(view), /first step keeps the entry level.*same step are not re-decided.*next step/i)
  assert.doesNotMatch(textOf(view), /This host|cannot be selected|not been verified|one judgement per task|per task at most/i)
  for (const [label, checked] of [['Per turn', false], ['Per step', true], ['Adaptive', false]]) {
    const input = host.find('input', label)
    assert.ok(!input.disabled, label)
    assert.equal(typeof input.onChange, 'function', label)
    assert.equal(input.checked, checked, label)
  }
  for (const [label, trigger] of [['Per turn', 'turn'], ['Adaptive', 'adaptive'], ['Per step', 'step'], ['Adaptive', 'adaptive']]) {
    host.find('input', label).onChange()
    host.render()
    assert.equal(host.scheme().auto.trigger, trigger, label)
  }
  view = host.tab('other', 'zh')
  assert.match(textOf(view), /每步看本地信号，有变化才重判，下一步生效。/)
  assert.match(textOf(view), /首步沿用入口档位，同一步重试不重判；后续判断下一步生效。/)
  assert.doesNotMatch(textOf(view), /本机实际|暂不可选|每个任务最多判断一次|每个逻辑任务最多|每步重新判断/)
  host.tab('general')
  host.change('Active preset', 'A')
  view = host.tab('other')
  assert.equal(host.scheme().auto.trigger, 'turn')
  assert.equal(host.find('input', 'Per turn').checked, true)
  host.find('input', 'Per step').onChange()
  host.render()
  assert.equal(host.scheme().auto.trigger, 'step')
  host.tab('general')
  host.change('Active preset', 'B')
  view = host.tab('other')
  assert.equal(host.scheme().auto.trigger, 'adaptive')
  assert.equal(host.find('input', 'Adaptive').checked, true)
  await host.click('Save changes')
  assert.equal(host.writes.length, 1)
  assert.deepEqual(host.writes[0].ops.map(op => [op.op, ...op.path]), [['set', 'schemes']])
  const saved = host.writes[0].ops[0].value
  const savedA = saved.find(scheme => scheme.id === 'A')
  const savedB = saved.find(scheme => scheme.id === 'B')
  assert.equal(savedA.auto.trigger, 'step')
  assert.equal(savedB.auto.trigger, 'adaptive')
  assert.deepEqual(savedA.auto, { ...savedB.auto, trigger: 'step' })
  assert.equal(savedA.auto.mode, 'local')
  const reloaded = fixture(t, host.snapshot.value)
  reloaded.tab('other')
  assert.equal(reloaded.find('input', 'Adaptive').checked, true)
  reloaded.tab('general')
  reloaded.change('Active preset', 'A')
  reloaded.tab('other')
  assert.equal(reloaded.find('input', 'Per step').checked, true)
  assert.equal(reloaded.writes.length, 0)
})

test('duplicate captures unsaved settings including hidden routes; delete and new never recycle IDs', async t => {
  const host = fixture(t, { enabled: false, activeScheme: 'preset-1', schemes: [{ id: 'preset-1', name: 'Review', auto: { trigger: 'step' },
    council: { useMain: true, synthesizer: { model: { provider: 'private', model: 'hidden', temperature: 0 } } } }] })
  const view = host.tab('other')
  assert.match(readingView(view), /Preference: Per step/)
  for (const [label, checked] of [['Per turn', false], ['Per step', true], ['Adaptive', false]]) {
    const input = host.find('input', label)
    assert.ok(!input.disabled, label)
    assert.equal(typeof input.onChange, 'function', label)
    assert.equal(input.checked, checked, label)
  }
  assert.doesNotMatch(textOf(view), /This host|cannot be selected|not been verified|one judgement per task|per task at most/i)
  assert.doesNotMatch(textOf(host.tab('other', 'zh')), /本机实际|暂不可选|每个任务最多判断一次|每个逻辑任务最多/)
  host.tab('other')
  host.find('input', 'Per turn').onChange()
  assert.equal(host.scheme().auto.trigger, 'turn')
  host.tab('specialists')
  host.change('Strategy', 'aggressive')
  host.tab('general')
  const before = host.scheme()
  host.click('Duplicate')
  const clone = host.scheme()
  assert.notEqual(clone.id, before.id)
  assert.notEqual(clone.council.synthesizer.model, before.council.synthesizer.model)
  assert.equal(clone.council.synthesizer.model.temperature, 0)
  assert.equal(clone.delegationStrategy, 'aggressive')
  assert.equal(clone.auto.trigger, 'turn')
  host.render()
  host.click('Delete')
  assert.match(readingView(host.render()), /Deleting.*Review.*unsaved changes/)
  host.click('Confirm deletion')
  assert.equal(host.scheme().id, 'default')
  host.render()
  host.click('New')
  assert.notEqual(host.scheme().id, clone.id)
  assert.equal(host.scheme().delegationStrategy, 'balanced')
  assert.equal(host.page().config.enabled, false)
  host.render()
  await host.click('Save changes')
  assert.equal(host.writes.length, 1)
  assert.deepEqual(host.writes[0].ops.map(op => op.path), [['activeScheme'], ['schemes']])
})

test('model checks ignore responses after discard, revision conflict or connection reset', async t => {
  for (const reason of ['discard', 'revision', 'reset']) {
    const host = fixture(t)
    host.render()
    host.click('New')
    host.render()
    const pending = host.click('Test models')
    host.render()
    if (reason === 'discard') host.click('Discard')
    else if (reason === 'revision') host.push({ revision: 1 })
    else host.events.get('connection/reset')()
    assert.equal(host.requests[0].init.signal.aborted, true)
    host.requests[0].fail({ error: 'busy' })
    await pending
    assert.equal(host.page().modelCheck, undefined)
    assert.equal(host.writes.length, 0)
  }
})

test('model check lives in General and tests unsaved settings', async t => {
  const config = defaultConfig()
  config.mainEffort = 'dynamic'
  config.schemes[0].specialists.explorer.fallbacks = [{ provider: 'p', model: 'b', effort: 'low', temperature: 0 }]
  config.schemes[0].specialists.oracle.enabled = false
  config.schemes[0].specialists.oracle.fallbacks = [{ provider: 'q', model: 'c', effort: 'default' }]
  const host = fixture(t, config)
  const view = host.render()
  const advanced = findNode(view, node => hasClass(node, 'advanced-tools') || hasClass(node, 'advanced-settings'))
  assert.equal(findAllNodes(advanced, node => hasClass(node, 'model-check')).length, 0)
  const general = findNode(view, node => node.id === 'das-panel-general')
  assert.equal(findAllNodes(view, node => hasClass(node, 'model-check')).length, 1)
  assert.equal(findAllNodes(general, node => node.tag === 'button' && textOf(node) === 'Test models').length, 1)
  assert.match(readingView(view), /Test models/)
  assert.equal(host.requests.length, 0)
  host.change('Decision method', 'model')
  const pending = host.click('Test models')
  const [{ url, init, reply }] = host.requests
  assert.equal(url, 'api/dsh-auto-slim/model-check')
  assert.equal(init.method, 'POST')
  const input = JSON.parse(init.body)
  assert.equal(input.auto, null, 'model checks never probe Auto Level judging')
  assert.deepEqual(input.targets[0], { id: 'main', route: 'inherit', effort: 'dynamic' })
  assert.deepEqual(input.targets.filter(target => target.id.endsWith('-1')), [
    { id: 'explorer-1', route: { provider: 'p', model: 'b', temperature: 0 }, effort: 'low' },
    { id: 'oracle-1', route: { provider: 'q', model: 'c' }, effort: 'default' },
  ])
  assert.equal(input.targets.some(target => target.id === 'oracle'), false)
  assert.deepEqual(input.targets.at(-1), { id: 'synthesis', route: 'inherit', effort: 'inherit' })
  const judge = { status: 'skipped', code: 'localRules', provider: 'p', model: 'judge' }
  const rows = input.targets.map(target => ({ id: target.id, provider: 'p', model: 'a',
    modelCheck: { status: 'passed', ...(target.id === 'main' ? { effort: 'high', averageLatencyMs: 1250, latencySamples: 2 } : {}) },
    ...(target.effort === 'dynamic' ? { judge } : {}),
  }))
  reply({ interrupted: false, rows })
  await pending
  const reportTree = host.render()
  const table = findNode(reportTree, node => node.tag === 'table' && hasClass(node, 'model-check-table'))
  assert.deepEqual(findAllNodes(table, node => node.scope === 'col').map(textOf),
    ['Check', 'Model', 'Response', 'Avg. latency'])
  assert.deepEqual(findAllNodes(table, node => node.tag === 'col').map(node => node.style.width),
    ['20%', '48%', '14%', '18%'])
  const bodyRows = findNode(table, node => node.tag === 'tbody').children
  const [firstRow, secondRow] = bodyRows
  for (const row of bodyRows) {
    assert.equal(row.children.length, 4)
    assert.equal(row.children[0].tag, 'th')
    assert.equal(row.children[0].scope, 'row')
    assert.deepEqual(row.children.slice(1).map(cell => cell.tag), ['td', 'td', 'td'])
  }
  assert.deepEqual(firstRow.children.slice(0, 3).map(textOf), ['Main model (DSH default)', 'Provider:pModel:a', 'Passedhigh'])
  assert.equal(textOf(firstRow.children[3]), '1,250 ms2 sample(s)')
  assert.equal(textOf(secondRow.children[3]), '—')
  assert.ok(findAllNodes(table, node => node.scope === 'row').map(textOf).includes('Explorer · Fallback 1'))
  assert.doesNotMatch(textOf(table), /judge|Auto Level|valid effort/i, 'judge route and verdict never render in the table')
  const modelCheck = findNode(reportTree, node => hasClass(node, 'model-check'))
  assert.deepEqual(findAllNodes(modelCheck, node => node.role === 'status').map(textOf),
    ['Passed 12 · Failed 0 · Not tested 0'], 'the summary counts modelCheck results only')
  assert.deepEqual(host.page().modelCheck.report.rows[0].judge, judge, 'compat judge output is retained but ignored')
  assert.equal(host.page().dirty, true)
  assert.deepEqual(host.writes, [])
})

test('model checks validate the actual targets, including a disabled specialist’s fallback but not the judge', async t => {
  const config = defaultConfig()
  config.schemes[0].specialists.explorer.fallbacks = [{ provider: 'p', model: 'b', effort: 'low' }]
  const host = fixture(t, config)
  host.render()
  host.expand(0)
  host.render()
  await setImmediate()
  host.render()
  host.change('Temperature', '3')
  host.click('Explorer · explorer')
  host.render()
  const start = host.find('button', 'Test models')
  assert.equal(start.disabled, true)
  await start.onClick()
  assert.equal(host.requests.length, 0)
  host.change('Temperature', '0')
  host.change('Decision method', 'model')
  host.change('Timeout (ms)', '99')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  const pending = host.click('Test models')
  const [{ init, reply }] = host.requests
  const { targets, auto } = JSON.parse(init.body)
  assert.equal(auto, null)
  assert.equal(targets.find(target => target.id === 'explorer-1').route.temperature, 0)
  reply({ interrupted: false, rows: targets.map(({ id }) => ({ id, modelCheck: { status: 'passed' } })) })
  await pending
  assert.equal(host.page().modelCheck.state, 'done')
})

test('cancelling model checks aborts the request and ignores late results', async t => {
  const host = fixture(t)
  host.render()
  const pending = host.click('Test models')
  host.render()
  host.click('Cancel test')
  assert.equal(host.requests[0].init.signal.aborted, true)
  host.requests[0].fail({ error: 'busy' })
  await pending
  assert.equal(host.page().modelCheck.state, 'cancelled')
})

test('five linked tabs support roving focus and keep a single request and draft across views', async t => {
  const host = fixture(t)
  const view = host.render()
  const items = findAllNodes(view, node => node.role === 'tab')
  const panels = findAllNodes(view, node => node.role === 'tabpanel')
  assert.deepEqual(items.map(textOf), ['General', 'Specialists 6/6', 'Council 3/5', 'Member permissions', 'Other'])
  assert.deepEqual(items.map(item => item.tabIndex), [0, -1, -1, -1, -1])
  assert.deepEqual(panels.map(panel => panel.hidden), [false, true, true, true, true])
  for (const [index, item] of items.entries()) {
    assert.equal(item['aria-controls'], panels[index].id)
    assert.equal(panels[index]['aria-labelledby'], item.id)
  }
  assert.equal(findAllNodes(view, node => node.tag === 'footer').length, 1)
  assert.equal(findAllNodes(view, node => hasClass(node, 'preset-select')).length, 1)
  assert.equal(findAllNodes(view, node => hasClass(node, 'overview-shortcuts')).length, 0)
  assert.match(readingView(view), /Tests the current draft and may incur provider usage/)
  assert.equal(host.requests.length, 0)
  host.click('New')
  host.render()
  const initial = host.page().config
  const pending = host.click('Test models')
  let at = 0
  const parentElement = { children: items.map((_, i) => ({ focus() { at = i } })) }
  for (const [key, expected] of [['ArrowLeft', 4], ['ArrowRight', 0], ['End', 4], ['Home', 0], ['ArrowRight', 1]]) {
    items[at].onKeyDown({ key, preventDefault() {}, currentTarget: { parentElement } })
    const tree = host.render()
    assert.equal(at, expected)
    assert.equal(findAllNodes(tree, node => node.role === 'tab')[at]['aria-selected'], true)
    assert.match(readingView(tree), /Testing models/)
    assert.equal(host.page().config, initial)
    assert.equal(host.requests.length, 1)
    assert.equal(host.requests[0].init.signal.aborted, false)
  }
  host.tab('general')
  host.change('Active preset', 'default')
  assert.equal(host.requests[0].init.signal.aborted, true)
  host.requests[0].fail({ error: 'busy' })
  await pending
  assert.equal(host.page().modelCheck, undefined)
  assert.equal(host.writes.length, 0)
})

const memberGroups = ['readOnly', 'librarian', 'designer', 'fixer']
const researchGroups = memberGroups.slice(1)
const memberTools = [
  { id: 'read', kind: 'builtin', required: memberGroups, defaults: memberGroups, selectable: memberGroups },
  { id: 'web_search', kind: 'builtin', required: ['librarian'], defaults: researchGroups, selectable: researchGroups },
  { id: 'platform_search', kind: 'builtin', required: [], defaults: researchGroups, selectable: researchGroups },
]
const lookup = { id: 'lookup', kind: 'unverified', required: [], defaults: ['designer', 'fixer'],
  grantId: 'plugin:user-trusted#lookup', selectable: ['readOnly', 'librarian'] }
const terminalTools = ['bash', 'cmd', 'pwsh'].map(id =>
  ({ id, kind: 'builtin', required: memberGroups, defaults: memberGroups, selectable: memberGroups }))

async function replyMemberTools(host, tools) {
  host.requests.at(-1).reply({ tools })
  await setImmediate()
  return host.render()
}

async function refreshMemberTools(host, tools) {
  host.click('Refresh tools')
  return replyMemberTools(host, tools)
}

function setMemberTool(host, id, checked) {
  const input = host.find('input', id)
  assert.equal(input.type, 'checkbox')
  assert.ok(!input.disabled, id)
  input.onChange({ target: { checked } })
  host.render()
}

function memberGroupNode(host, label) {
  const table = findNode(host.render(), n => n.tag === 'table' && hasClass(n, 'member-tool-table'))
  const groups = findAllNodes(table, n => n.tag === 'tbody')
  const labels = groups.map(node => textOf(findNode(node, n => n.tag === 'th')))
  const group = groups[labels.indexOf(label)]
  assert.ok(group, `missing member group ${label}; have ${labels.join(', ')}`)
  return group
}
function memberGroupInput(host, label) {
  return findNode(memberGroupNode(host, label), n => n.tag === 'input')
}
function memberGroupIndeterminate(input) {
  const node = {}
  input.ref(node)
  return node.indeterminate
}
function setMemberGroup(host, label, checked) {
  const input = memberGroupInput(host, label)
  assert.equal(input.type, 'checkbox')
  assert.ok(!input.disabled, label)
  input.onChange({ target: { checked } })
  host.render()
}

test('member permissions stay idle until refresh and save independent group and preset drafts', async t => {
  const host = fixture(t, { schemes: [{ id: 'default', memberPermissions: { fixer: [] } }, { id: 'B' }] })
  const initial = host.render()
  const hiddenPanel = findNode(initial, n => n.id === 'das-panel-memberPermissions')
  assert.equal(hiddenPanel.hidden, true)
  assert.equal(hiddenPanel.children.length, 0, 'inactive member panel does not mount the tool table')
  host.tab('specialists')
  assert.equal(host.requests.length, 0)
  const idle = host.tab('memberPermissions')
  assert.equal(host.requests.length, 0, 'entering member permissions does not load tools')
  assert.equal(host.page().memberTools.status, 'idle')
  assert.match(readingView(findNode(idle, n => n.id === 'das-panel-memberPermissions')),
    /Click “Refresh tools” to load tools available in the most recently opened main session\./)
  host.click('Refresh tools')
  assert.equal(host.requests.length, 1)
  assert.deepEqual(host.requests.map(r => [r.url, r.init?.method ?? 'GET']), [['api/dsh-auto-slim/member-tools', 'GET']])
  assert.match(readingView(findNode(host.render(), n => n.id === 'das-panel-memberPermissions')), /Loading tools…/)
  await replyMemberTools(host, memberTools)
  const zh = host.render('zh')
  assert.equal(textOf(findNode(zh, n => n.id === 'das-tab-memberPermissions')), '成员权限')
  assert.ok(findNode(zh, n => n.tag === 'table' && hasClass(n, 'member-tool-table')))
  const member = host.find('label', '成员').children[1]
  assert.equal(member.value, 'readOnly')
  assert.deepEqual(member.children.map(o => o.value), memberGroups)
  host.find('button', '恢复本组默认')
  host.find('button', '刷新工具列表')
  host.render()
  const read = host.find('input', 'read')
  assert.ok(read.checked && read.disabled)
  host.change('Member', 'librarian')
  assert.ok(host.find('input', 'web_search').disabled)
  assert.ok(host.find('input', 'platform_search').checked)
  assert.equal(host.page().dirty, false)
  setMemberTool(host, 'platform_search', false)
  host.change('Member', 'designer')
  assert.ok(host.find('input', 'platform_search').checked)
  host.tab('general')
  assert.equal(findNode(host.render(), n => n.id === 'das-panel-memberPermissions').children.length, 0)
  host.change('Active preset', 'B')
  host.tab('memberPermissions')
  host.change('Member', 'librarian')
  assert.ok(host.find('input', 'platform_search').checked)
  host.change('Member', 'designer')
  setMemberTool(host, 'platform_search', false)
  host.tab('general')
  host.change('Active preset', 'default')
  host.tab('memberPermissions')
  host.change('Member', 'librarian')
  assert.equal(host.find('input', 'platform_search').checked, false)
  assert.equal(host.requests.length, 1)
  assert.equal(host.writes.length, 0)
  await host.click('Save changes')
  assert.deepEqual(host.snapshot.value.schemes.map(s => s.memberPermissions), [
    { fixer: { allow: [], deny: [] }, librarian: { allow: [], deny: [] } },
    { designer: { allow: ['web_search'], deny: [] } },
  ])
  host.render()
  host.click('Restore group defaults')
  host.render()
  assert.ok(host.find('input', 'platform_search').checked)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), { fixer: { allow: [], deny: [] } })
  host.change('Member', 'fixer')
  host.click('Restore group defaults')
  host.render()
  await host.click('Save changes')
  assert.equal(Object.hasOwn(host.snapshot.value, 'activeScheme'), false)
  assert.equal(Object.hasOwn(active(host.snapshot.value), 'memberPermissions'), false)
})

test('member permissions check unverified tools directly by name without confirmation', async t => {
  const prompts = []
  const host = fixture(t, defaultConfig(), { window: { confirm(text) { prompts.push(text); return true } } })
  host.tab('memberPermissions')
  const arbitrary = { id: 'vendor_tool', kind: 'unverified', required: [], defaults: [], selectable: [] }
  await refreshMemberTools(host, [...memberTools, lookup, arbitrary])
  assert.ok(!host.find('input', 'lookup').disabled)
  assert.ok(!host.find('input', 'vendor_tool').disabled)
  setMemberTool(host, 'lookup', true)
  setMemberTool(host, 'vendor_tool', true)
  assert.equal(prompts.length, 0)
  assert.equal(host.find('input', 'lookup').checked, true)
  assert.equal(host.find('input', 'vendor_tool').checked, true)
  assert.equal(host.writes.length, 0)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).memberPermissions, {
    readOnly: { allow: ['lookup', 'vendor_tool'], deny: [] },
  })
})

test('member permissions skip unpublishable tools while keeping valid unverified tools selectable', async t => {
  const invalid = { id: 'mcp__docs__get__page', kind: 'unverified', required: [], defaults: memberGroups, selectable: [] }
  const sibling = { id: 'mcp_lookup', kind: 'unverified', required: [], defaults: [], selectable: [] }
  const vendor = { id: 'vendor_tool', kind: 'unverified', required: [], defaults: [], selectable: [] }
  const host = fixture(t)
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, invalid, sibling, vendor])
  const blocked = host.find('input', invalid.id)
  assert.equal(blocked.checked, false)
  assert.equal(blocked.disabled, true)
  assert.equal(blocked.onChange, undefined)
  assert.equal(blocked['aria-checked'], undefined)
  assert.ok(!host.find('input', sibling.id).disabled)
  assert.ok(!host.find('input', vendor.id).disabled)
  setMemberTool(host, vendor.id, true)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: ['vendor_tool'], deny: [] },
  })
  assert.equal(host.find('input', invalid.id).checked, false)
  setMemberGroup(host, 'mcp', true)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: ['vendor_tool', 'mcp_lookup'], deny: [] },
  })
  assert.equal(host.find('input', invalid.id).checked, false)
  assert.equal(host.find('input', invalid.id).disabled, true)
  assert.equal(host.requests.length, 1)
})

test('member permissions read stored ids and legacy grant IDs, hide unknown entries, and clear both keys on removal', async t => {
  for (const stored of [['lookup'], ['plugin:user-trusted#lookup']]) {
    const host = fixture(t, { schemes: [{ id: 'default', memberPermissions: { readOnly: stored } }] })
    host.tab('memberPermissions')
    await refreshMemberTools(host, [...memberTools, lookup])
    assert.ok(host.find('input', 'lookup').checked, stored[0])
    setMemberTool(host, 'lookup', false)
    await host.click('Save changes')
    assert.deepEqual(active(host.snapshot.value).memberPermissions, {
      readOnly: { allow: [], deny: [] },
    }, stored[0])
  }
  const host = fixture(t, { schemes: [{ id: 'default', memberPermissions: {
    readOnly: ['lookup', 'plugin:user-trusted#lookup', 'plugin:vendor#lookup'],
  } }] })
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, lookup])
  assert.ok(host.find('input', 'lookup').checked)
  const panel = findNode(host.render(), n => n.id === 'das-panel-memberPermissions')
  assert.match(readingView(panel), /1 selected tool\(s\) are hidden; selections are kept\./)
})

test('member permissions read object allow lists and enforce deny precedence in the UI and saves', async t => {
  const host = fixture(t, { schemes: [{ id: 'default', memberPermissions: {
    readOnly: { allow: ['lookup'], deny: [] },
    fixer: { allow: ['lookup', 'git'], deny: ['lookup'] },
  } }] })
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, lookup, {
    id: 'git', kind: 'unverified', required: [], defaults: [], selectable: [],
  }])
  assert.ok(host.find('input', 'lookup').checked)
  host.change('Member', 'fixer')
  assert.equal(host.find('input', 'lookup').checked, false)
  assert.ok(host.find('input', 'git').checked)
  setMemberTool(host, 'lookup', true)
  assert.ok(host.find('input', 'lookup').checked)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).memberPermissions, {
    readOnly: { allow: ['lookup'], deny: [] },
    fixer: { allow: ['git', 'lookup'], deny: [] },
  })
})

test('member permissions start custom selections from fully granted defaults without confirmation', async t => {
  const prompts = []
  const host = fixture(t, defaultConfig(), { window: { confirm(text) { prompts.push(text); return true } } })
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, { id: 'legacy_tool', kind: 'unverified',
    required: [], defaults: ['designer', 'fixer'], selectable: [] }])
  assert.ok(!host.find('input', 'legacy_tool').disabled)
  host.change('Member', 'fixer')
  assert.ok(host.find('input', 'legacy_tool').checked)
  setMemberTool(host, 'platform_search', false)
  assert.equal(prompts.length, 0)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    fixer: { allow: ['web_search', 'legacy_tool'], deny: [] },
  })
  assert.ok(host.find('input', 'legacy_tool').checked)
  assert.ok(!host.find('input', 'legacy_tool').disabled)
})

test('undefined member permission groups render as inherited defaults and save without custom entries', async t => {
  const config = defaultConfig()
  const specialists = config.schemes[0].specialists
  const host = fixture(t, {
    ...config,
    schemes: [
      { id: 'default', specialists, memberPermissions: { fixer: undefined, designer: [] } },
      { id: 'sparse', specialists, memberPermissions: undefined },
    ],
  })
  host.render()
  assert.equal(host.page().issues.length, 0)
  host.tab('memberPermissions')
  await refreshMemberTools(host, memberTools)
  host.scheme().memberPermissions = { fixer: undefined, designer: [] }
  host.render()
  host.change('Member', 'fixer')
  assert.equal(host.find('input', 'platform_search').checked, true)
  host.change('Member', 'designer')
  assert.equal(host.find('input', 'platform_search').checked, false)
  host.tab('general')
  host.click('Enable delegation')
  host.render()
  await host.click('Save changes')
  const schemes = host.writes[0].ops.find(op => op.path[0] === 'schemes').value
  const saved = schemes.find(scheme => scheme.id === 'default')
  assert.equal(Object.hasOwn(saved.memberPermissions, 'fixer'), false)
  assert.deepEqual(saved.memberPermissions.designer, { allow: [], deny: [] })
  assert.equal(Object.hasOwn(schemes.find(scheme => scheme.id === 'sparse'), 'memberPermissions'), false)
})

test('member permissions keep the last list and draft on refresh failure and retain hidden selections', async t => {
  const host = fixture(t)
  host.tab('memberPermissions')
  await refreshMemberTools(host, memberTools)
  host.change('Member', 'designer')
  setMemberTool(host, 'platform_search', false)
  host.click('Refresh tools')
  host.requests[1].fail({}, 503)
  await setImmediate()
  const panel = findNode(host.render(), n => n.id === 'das-panel-memberPermissions')
  assert.match(readingView(panel), /failed|unavailable|could not|unable|retry/i)
  assert.equal(host.find('input', 'platform_search').checked, false)
  assert.ok(host.find('input', 'web_search').checked)
  host.click('Refresh tools')
  const hidden = await replyMemberTools(host, memberTools.filter(tool => tool.id !== 'web_search'))
  assert.equal(findAllNodes(hidden, n => n['aria-label'] === 'web_search').length, 0)
  assert.match(readingView(findNode(hidden, n => n.id === 'das-panel-memberPermissions')),
    /1 selected tool\(s\) are hidden; selections are kept\./)
  setMemberTool(host, 'platform_search', true)
  host.click('Refresh tools')
  await replyMemberTools(host, memberTools)
  assert.ok(host.find('input', 'web_search').checked)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).memberPermissions.designer.allow.slice().sort(), ['platform_search', 'web_search'])
})

test('member permissions recompute MCP trust from the draft and edit partial grants without confirmation', async t => {
  const confirmations = []
  const host = fixture(t, { schemes: [{ id: 'default', specialists: { explorer: { externalTools: ['books'] } } }] },
    { window: { confirm(message) { confirmations.push(message); return true } } })
  host.tab('memberPermissions')
  await refreshMemberTools(host, ['docs', 'books'].map(service => ({
    id: `mcp__${service}__lookup`, kind: 'mcp', service, required: [], defaults: memberGroups, selectable: memberGroups,
  })))
  const partial = 'mcp__docs__lookup', common = 'mcp__books__lookup'
  assert.equal(host.find('input', partial).checked, false)
  host.tab('general')
  host.change('Service IDs, one per line', 'docs\nbooks')
  host.tab('memberPermissions')
  assert.equal(host.requests.length, 1)
  assert.equal(host.find('input', partial)['aria-checked'], 'mixed')
  assert.ok(host.find('input', common).checked)
  setMemberTool(host, partial, true)
  assert.equal(confirmations.length, 0)
  assert.ok(host.find('input', partial).checked)
  assert.ok(host.find('input', common).checked)
  assert.equal(host.find('input', partial)['aria-checked'], undefined)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: [common, partial], deny: [] },
  })
  setMemberTool(host, common, false)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).memberPermissions, {
    readOnly: { allow: [partial], deny: [] },
  })
})

test('member permissions force denied tools unchecked and disabled and strip them from stored state and saves', async t => {
  const denied = { id: 'send_message', kind: 'builtin', required: memberGroups, defaults: memberGroups, selectable: memberGroups }
  const auto = { id: 'slim_auto_delegate', kind: 'unverified', required: [], defaults: ['designer', 'fixer'], selectable: [] }
  const question = { id: 'ask_user_question', kind: 'builtin', required: [], defaults: ['fixer'], selectable: ['fixer'] }
  const host = fixture(t, { schemes: [{ id: 'default', memberPermissions: {
    readOnly: ['lookup', 'send_message', 'orchestrator', 'plugin:vendor#send_message', 'legacy_tool'],
    fixer: ['lookup', 'send_message', 'ask_user_question'],
  } }] })
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, lookup, denied, auto, question])
  assert.ok(host.find('input', 'lookup').checked)
  const send = host.find('input', 'send_message')
  assert.equal(send.checked, false)
  assert.equal(send.disabled, true)
  assert.equal(send['aria-checked'], undefined)
  assert.equal(send.onChange, undefined)
  const panel = findNode(host.render(), n => n.id === 'das-panel-memberPermissions')
  assert.match(readingView(panel), /1 selected tool\(s\) are hidden; selections are kept\./)
  host.change('Member', 'designer')
  const inherited = host.find('input', 'slim_auto_delegate')
  assert.equal(inherited.checked, false)
  assert.equal(inherited.disabled, true)
  assert.equal(inherited['aria-checked'], undefined)
  host.change('Member', 'fixer')
  assert.equal(host.find('input', 'slim_auto_delegate').checked, false)
  assert.equal(host.find('input', 'slim_auto_delegate').disabled, true)
  assert.equal(host.find('input', 'send_message').checked, false)
  assert.equal(host.find('input', 'send_message').disabled, true)
  assert.equal(host.find('input', 'send_message').onChange, undefined)
  assert.equal(host.find('input', 'ask_user_question').checked, false)
  assert.equal(host.find('input', 'ask_user_question').disabled, true)
  assert.ok(host.find('input', 'lookup').checked)
  host.tab('general')
  host.click('Enable delegation')
  host.render()
  await host.click('Save changes')
  assert.equal(host.writes.length, 1)
  assert.deepEqual(host.writes[0].ops.map(op => op.path), [['enabled'], ['schemes']])
  const savedSchemes = host.writes[0].ops.find(op => op.path[0] === 'schemes').value
  assert.deepEqual(savedSchemes.find(scheme => scheme.id === 'default').memberPermissions, {
    readOnly: { allow: ['lookup', 'legacy_tool'], deny: [] },
    fixer: { allow: ['lookup'], deny: [] },
  })
})
test('member permissions render a compact table grouped by builtin tool and plugin', async t => {
  const tableTools = [
    { id: 'lookup', kind: 'unverified', required: [], defaults: [], selectable: [] },
    { id: 'mcp__b__tool', kind: 'mcp', service: 'b', required: [], defaults: [], selectable: [] },
    { id: 'exa_search', kind: 'builtin', required: [], defaults: [], selectable: [] },
    { id: 'read', kind: 'builtin', required: memberGroups, defaults: memberGroups, selectable: memberGroups },
    { id: 'mcp__docs__lookup', kind: 'mcp', service: 'docs', required: [], defaults: [], selectable: [] },
    { id: 'mnemon_recall', kind: 'unverified', required: [], defaults: [], selectable: [] },
    { id: 'web_search', kind: 'builtin', required: ['librarian'], defaults: researchGroups, selectable: researchGroups },
    { id: 'agent_teams_create', kind: 'unverified', required: [], defaults: [], selectable: [] },
    { id: 'exa_fetch', kind: 'builtin', required: [], defaults: [], selectable: [] },
    { id: 'platform_search', kind: 'builtin', required: [], defaults: researchGroups, selectable: researchGroups },
    { id: 'glob', kind: 'builtin', required: [], defaults: [], selectable: [] },
    { id: 'mcp__docs__search', kind: 'mcp', service: 'docs', required: [], defaults: [], selectable: [] },
    { id: 'grep', kind: 'builtin', required: [], defaults: [], selectable: [] },
  ]
  const host = fixture(t)
  host.tab('memberPermissions')
  await refreshMemberTools(host, tableTools)
  const panel = findNode(host.render(), n => n.id === 'das-panel-memberPermissions')
  const table = findNode(panel, n => n.tag === 'table')
  assert.ok(hasClass(table, 'member-tool-table'))
  const groups = findAllNodes(table, n => n.tag === 'tbody')
  const builtin = ['Built-in tools', ['read', 'web_search', 'platform_search', 'glob', 'grep']]
  const expected = [
    builtin,
    ['Neartoken', ['exa_search', 'exa_fetch']],
    ['Mnemon', ['mnemon_recall']],
    ['AgentTeams', ['agent_teams_create']],
    ['MCP service · docs', ['mcp__docs__lookup', 'mcp__docs__search']],
    ['MCP service · b', ['mcp__b__tool']],
    ['lookup', ['lookup']],
  ]
  const ordered = [builtin, ...expected.slice(1).sort(([a], [b]) => a.localeCompare(b))]
  assert.equal(groups.length, ordered.length)
  assert.deepEqual(groups.map(group => textOf(findNode(group, n => n.tag === 'th'))), ordered.map(([label]) => label))
  for (const [index, [label, ids]] of ordered.entries()) {
    const rows = findAllNodes(groups[index], n => n.tag === 'tr')
    assert.equal(rows.length, Math.ceil(ids.length / 2), label)
    assert.ok(rows.length > 0 && rows.every(row => row.children.length <= 3), label)
    assert.equal(rows[0].children[0].tag, 'th')
    assert.equal(rows[0].children[0].scope, 'rowgroup')
    assert.equal(rows[0].children[0].rowSpan, Math.ceil(ids.length / 2))
    assert.equal(textOf(rows[0].children[0]), label)
    for (const row of rows.slice(1)) assert.equal(findAllNodes(row, n => n.tag === 'th').length, 0)
    const inputs = findAllNodes(groups[index], n => n.tag === 'input')
    if (index > 0) {
      const groupInput = inputs.shift()
      assert.equal(groupInput['aria-label'], `Select or deselect all selectable tools in ${label}`)
    }
    assert.deepEqual(inputs.map(input => input['aria-label']), ids)
    for (const [rowIndex, row] of rows.entries()) {
      const cells = row.children.filter(child => child.tag === 'td')
      assert.ok(cells.length <= 2)
      assert.equal(findAllNodes(row, n => n.tag === 'input').length, cells.length + (rowIndex === 0 && index > 0 ? 1 : 0))
      for (const cell of cells) {
        assert.equal(cell.children.length, 1)
        const toolLabel = cell.children[0]
        assert.equal(toolLabel.tag, 'label')
        assert.deepEqual(toolLabel.children.map(child => child.tag), ['input', 'span'])
        assert.equal(toolLabel.children[1].className, 'member-tool-id')
        assert.equal(textOf(toolLabel.children[1]), toolLabel.children[0]['aria-label'])
      }
    }
  }
  const view = readingView(panel)
  assert.doesNotMatch(view, /unverified|risk|required|role prohibited|third-party|only some roles/i)
  assert.equal(findAllNodes(panel, n => hasClass(n, 'member-tag') || hasClass(n, 'member-tool-note')
    || hasClass(n, 'member-tool-main') || hasClass(n, 'member-intro')).length, 0)
  const zhPanel = findNode(host.render('zh'), n => n.id === 'das-panel-memberPermissions')
  const zhLabels = findAllNodes(zhPanel, n => n.tag === 'tbody').map(group => textOf(findNode(group, n => n.tag === 'th')))
  assert.equal(zhLabels[0], '内置工具')
  for (const label of ['Neartoken', 'Mnemon', 'AgentTeams', 'MCP 服务 · docs', 'lookup']) assert.ok(zhLabels.includes(label), label)
  assert.doesNotMatch(readingView(zhPanel), /来源未验证|未知源|其他工具/)
})

test('member permission group checkboxes reflect tri-state selection and toggle inherited tools', async t => {
  const extra = { id: 'lookup_extra', kind: 'unverified', required: [], defaults: [], selectable: [] }
  const docs = { id: 'mcp__docs__lookup', kind: 'mcp', service: 'docs', required: [], defaults: ['designer', 'fixer'], selectable: [] }
  const host = fixture(t)
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, lookup, extra, docs])
  const builtin = memberGroupNode(host, 'Built-in tools')
  assert.equal(findAllNodes(findNode(builtin, n => n.tag === 'th'), n => n.tag === 'input').length, 0)
  const lookupBox = memberGroupInput(host, 'lookup')
  assert.equal(lookupBox['aria-label'], 'Select or deselect all selectable tools in lookup')
  assert.equal(lookupBox.checked, false)
  assert.equal(lookupBox.disabled, false)
  assert.equal(lookupBox['aria-checked'], undefined)
  assert.equal(memberGroupIndeterminate(lookupBox), false)
  assert.equal(textOf(findNode(memberGroupNode(host, 'lookup'), n => n.tag === 'th')), 'lookup')
  const mcpBox = memberGroupInput(host, 'MCP service · docs')
  assert.equal(mcpBox['aria-label'], 'Select or deselect all selectable tools in MCP service · docs')
  assert.equal(mcpBox.checked, false)

  host.change('Member', 'designer')
  const inheritedBox = memberGroupInput(host, 'lookup')
  assert.equal(inheritedBox.checked, false)
  assert.equal(inheritedBox['aria-checked'], 'mixed')
  assert.equal(memberGroupIndeterminate(inheritedBox), true)
  assert.ok(host.find('input', 'lookup').checked)
  assert.equal(host.find('input', 'lookup_extra').checked, false)
  assert.ok(memberGroupInput(host, 'MCP service · docs').checked)
  setMemberGroup(host, 'lookup', true)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    designer: { allow: ['web_search', 'platform_search', 'lookup', 'mcp__docs__lookup', 'lookup_extra'], deny: [] },
  })
  const allBox = memberGroupInput(host, 'lookup')
  assert.equal(allBox.checked, true)
  assert.equal(allBox['aria-checked'], undefined)
  assert.equal(memberGroupIndeterminate(allBox), false)
  assert.ok(host.find('input', 'lookup').checked)
  assert.ok(host.find('input', 'lookup_extra').checked)
  setMemberGroup(host, 'lookup', false)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    designer: { allow: ['web_search', 'platform_search', 'mcp__docs__lookup'], deny: [] },
  })
  const clearedBox = memberGroupInput(host, 'lookup')
  assert.equal(clearedBox.checked, false)
  assert.equal(clearedBox['aria-checked'], undefined)

  setMemberTool(host, 'lookup', true)
  const partialBox = memberGroupInput(host, 'lookup')
  assert.equal(partialBox.checked, false)
  assert.equal(partialBox['aria-checked'], 'mixed')
  assert.equal(memberGroupIndeterminate(partialBox), true)
  setMemberGroup(host, 'lookup', true)
  assert.ok(host.find('input', 'lookup_extra').checked)
  assert.equal(memberGroupInput(host, 'lookup').checked, true)
  setMemberGroup(host, 'lookup', false)

  host.change('Member', 'readOnly')
  assert.equal(memberGroupInput(host, 'lookup').checked, false)
  setMemberGroup(host, 'lookup', true)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: ['lookup', 'lookup_extra'], deny: [] },
    designer: { allow: ['web_search', 'platform_search', 'mcp__docs__lookup'], deny: [] },
  })
  assert.equal(memberGroupInput(host, 'lookup').checked, true)
  assert.equal(host.requests.length, 1)
  assert.equal(host.writes.length, 0)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).memberPermissions, {
    readOnly: { allow: ['lookup', 'lookup_extra'], deny: [] },
    designer: { allow: ['web_search', 'platform_search', 'mcp__docs__lookup'], deny: [] },
  })
})

test('member permission group checkboxes handle required, forced-denied, and locked tools', async t => {
  const required = { id: 'slim_required', kind: 'unverified', required: ['readOnly'], defaults: ['readOnly'], selectable: [] }
  const helper = { id: 'slim_helper', kind: 'unverified', required: [], defaults: [], selectable: [] }
  const denied = { id: 'slim_auto_delegate', kind: 'unverified', required: [], defaults: memberGroups, selectable: [] }
  const solo = { id: 'solo_required', kind: 'unverified', required: ['readOnly'], defaults: ['readOnly'], selectable: [] }
  const host = fixture(t)
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, required, helper, denied, solo])
  const box = memberGroupInput(host, 'slim')
  assert.equal(box.checked, false)
  assert.equal(box['aria-checked'], 'mixed')
  assert.equal(box.disabled, false)
  assert.equal(memberGroupIndeterminate(box), true)
  assert.ok(host.find('input', 'slim_required').checked)
  assert.equal(host.find('input', 'slim_required').disabled, true)
  assert.equal(host.find('input', 'slim_auto_delegate').checked, false)
  assert.equal(host.find('input', 'slim_auto_delegate').disabled, true)
  assert.equal(host.find('input', 'slim_helper').checked, false)
  setMemberGroup(host, 'slim', true)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: ['slim_helper'], deny: [] },
  })
  const selectedBox = memberGroupInput(host, 'slim')
  assert.equal(selectedBox.checked, true)
  assert.equal(selectedBox['aria-checked'], undefined)
  assert.equal(memberGroupIndeterminate(selectedBox), false)
  assert.ok(host.find('input', 'slim_helper').checked)
  assert.ok(host.find('input', 'slim_required').checked)
  setMemberGroup(host, 'slim', false)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: [], deny: [] },
  })
  const partialBox = memberGroupInput(host, 'slim')
  assert.equal(partialBox.checked, false)
  assert.equal(partialBox['aria-checked'], 'mixed')
  assert.equal(memberGroupIndeterminate(partialBox), true)
  assert.ok(host.find('input', 'slim_required').checked)
  const soloBox = memberGroupInput(host, 'solo')
  assert.equal(soloBox.checked, false)
  assert.equal(soloBox.disabled, true)
  assert.equal(soloBox['aria-checked'], undefined)
  assert.equal(soloBox.onChange, undefined)
  assert.equal(memberGroupIndeterminate(soloBox), false)
  assert.equal(host.find('input', 'solo_required').checked, true)
  host.push({ writable: false })
  const lockedBox = memberGroupInput(host, 'slim')
  assert.equal(lockedBox.disabled, true)
  assert.equal(lockedBox.onChange, undefined)
  assert.equal(memberGroupIndeterminate(lockedBox), true)
})

test('member permission group checkboxes update custom allow lists and grant aliases without touching other selections', async t => {
  const extra = { id: 'lookup_extra', kind: 'unverified', required: [], defaults: [], selectable: [] }
  const host = fixture(t, { schemes: [{ id: 'default', memberPermissions: {
    readOnly: { allow: ['lookup', 'plugin:user-trusted#lookup', 'legacy_tool'], deny: [] },
    designer: { allow: ['web_search'], deny: [] },
  } }] })
  host.tab('memberPermissions')
  await refreshMemberTools(host, [...memberTools, lookup, extra])
  const box = memberGroupInput(host, 'lookup')
  assert.equal(box.checked, false)
  assert.equal(box['aria-checked'], 'mixed')
  assert.equal(memberGroupIndeterminate(box), true)
  assert.ok(host.find('input', 'lookup').checked)
  assert.equal(host.find('input', 'lookup_extra').checked, false)
  setMemberGroup(host, 'lookup', true)
  let permissions = structuredClone(host.scheme().memberPermissions)
  assert.deepEqual(permissions.readOnly.allow.slice().sort(), ['legacy_tool', 'lookup', 'lookup_extra'])
  assert.deepEqual(permissions.designer, { allow: ['web_search'], deny: [] })
  const selectedBox = memberGroupInput(host, 'lookup')
  assert.equal(selectedBox.checked, true)
  assert.equal(selectedBox['aria-checked'], undefined)
  assert.equal(memberGroupIndeterminate(selectedBox), false)
  setMemberGroup(host, 'lookup', false)
  permissions = structuredClone(host.scheme().memberPermissions)
  assert.deepEqual(permissions.readOnly.allow, ['legacy_tool'])
  assert.deepEqual(permissions.designer, { allow: ['web_search'], deny: [] })
  const clearedBox = memberGroupInput(host, 'lookup')
  assert.equal(clearedBox.checked, false)
  assert.equal(clearedBox['aria-checked'], undefined)
  assert.equal(host.writes.length, 0)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).memberPermissions, {
    readOnly: { allow: ['legacy_tool'], deny: [] },
    designer: { allow: ['web_search'], deny: [] },
  })
})

test('member permission group checkbox is mixed for a single partially inherited tool', async t => {
  const host = fixture(t, {
    schemes: [{ id: 'default', specialists: { explorer: { externalTools: ['books'] } } }],
    externalToolPolicies: { docs: 'read-only', books: 'read-only' },
  })
  host.tab('memberPermissions')
  await refreshMemberTools(host, [{
    id: 'mcp__docs__lookup', kind: 'mcp', service: 'docs',
    required: [], defaults: memberGroups, selectable: memberGroups,
  }])
  const child = host.find('input', 'mcp__docs__lookup')
  assert.equal(child.checked, false)
  assert.equal(child['aria-checked'], 'mixed')
  const group = memberGroupInput(host, 'MCP service · docs')
  assert.equal(group.checked, false)
  assert.equal(group['aria-checked'], 'mixed')
  assert.equal(memberGroupIndeterminate(group), true)
  assert.equal(host.requests.length, 1)

  setMemberGroup(host, 'MCP service · docs', true)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: ['mcp__docs__lookup'], deny: [] },
  })
  const all = memberGroupInput(host, 'MCP service · docs')
  assert.equal(all.checked, true)
  assert.equal(all['aria-checked'], undefined)
  assert.equal(memberGroupIndeterminate(all), false)

  setMemberGroup(host, 'MCP service · docs', false)
  assert.deepEqual(structuredClone(host.scheme().memberPermissions), {
    readOnly: { allow: [], deny: [] },
  })
  assert.equal(memberGroupInput(host, 'MCP service · docs')['aria-checked'], undefined)
  assert.equal(host.requests.length, 1)
})

test('required terminal tools stay on in every member group without refreshing or rewriting custom denies', async t => {
  const extra = { id: 'lookup_extra', kind: 'unverified', required: [], defaults: [], selectable: [] }
  const host = fixture(t, { schemes: [
    { id: 'default', memberPermissions: { readOnly: { allow: ['lookup_extra'], deny: ['bash', 'cmd', 'pwsh'] } } },
    { id: 'B' },
  ] })
  host.tab('memberPermissions')
  assert.equal(host.requests.length, 0)
  assert.match(readingView(findNode(host.render(), n => n.id === 'das-panel-memberPermissions')),
    /Terminal tools provided by the host \(bash, cmd, pwsh\) are always on for every member\./)
  await refreshMemberTools(host, [...memberTools, ...terminalTools, lookup, extra])
  const builtin = memberGroupNode(host, 'Built-in tools')
  for (const id of ['bash', 'cmd', 'pwsh']) {
    const input = findNode(builtin, n => n.tag === 'input' && n['aria-label'] === id)
    assert.equal(input.checked, true)
    assert.equal(input.disabled, true)
    assert.equal(input.onChange, undefined)
    assert.notEqual(input['aria-checked'], 'mixed')
  }
  for (const group of ['librarian', 'designer', 'fixer', 'readOnly']) {
    host.change('Member', group)
    for (const id of ['bash', 'cmd', 'pwsh']) {
      const input = host.find('input', id)
      assert.equal(input.checked, true, `${group}:${id}`)
      assert.equal(input.disabled, true, `${group}:${id}`)
    }
    assert.equal(host.requests.length, 1)
  }
  assert.match(readingView(findNode(host.render('zh'), n => n.id === 'das-panel-memberPermissions')),
    /宿主提供的终端工具（bash、cmd、pwsh）对所有成员始终启用。/)

  setMemberGroup(host, 'lookup', true)
  let permissions = structuredClone(host.scheme().memberPermissions)
  assert.deepEqual(permissions.readOnly.allow, ['lookup_extra', 'lookup'])
  assert.deepEqual(permissions.readOnly.deny, ['bash', 'cmd', 'pwsh'])
  setMemberGroup(host, 'lookup', false)
  permissions = structuredClone(host.scheme().memberPermissions)
  assert.deepEqual(permissions.readOnly.allow, [])
  assert.deepEqual(permissions.readOnly.deny, ['bash', 'cmd', 'pwsh'])
  assert.equal(memberGroupInput(host, 'lookup')['aria-checked'], undefined)
  assert.equal(host.requests.length, 1)

  host.change('Member', 'fixer')
  setMemberGroup(host, 'lookup', true)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).memberPermissions, {
    readOnly: { allow: [], deny: ['bash', 'cmd', 'pwsh'] },
    fixer: { allow: ['web_search', 'platform_search', 'lookup', 'lookup_extra'], deny: [] },
  })
})


test('member tools refresh shows the no-session reason and keeps the previous list', async t => {
  const host = fixture(t)
  host.tab('memberPermissions')
  assert.equal(host.requests.length, 0)
  host.click('Refresh tools')
  host.requests[0].fail({ error: 'noSession' }, 409)
  await setImmediate()
  const emptyPanel = findNode(host.render(), n => n.id === 'das-panel-memberPermissions')
  assert.match(readingView(emptyPanel), /No open session\. Open a session before refreshing the tool list\./)
  assert.equal(findAllNodes(emptyPanel, n => n.tag === 'table').length, 0)
  assert.equal(host.page().memberTools.status, 'noSession')
  assert.equal(host.page().memberTools.tools, undefined)
  host.click('Refresh tools')
  await replyMemberTools(host, memberTools)
  assert.equal(host.page().memberTools.status, 'ready')
  assert.ok(host.find('input', 'platform_search'))
  host.click('Refresh tools')
  host.requests[2].fail({ error: 'noSession' }, 409)
  await setImmediate()
  const keptPanel = findNode(host.render(), n => n.id === 'das-panel-memberPermissions')
  assert.match(readingView(keptPanel), /No open session\. Open a session before refreshing the tool list\./)
  assert.equal(findAllNodes(keptPanel, n => n.tag === 'table').length, 1)
  assert.ok(host.find('input', 'read').disabled)
  assert.equal(host.page().memberTools.status, 'noSession')
  assert.deepEqual([...host.page().memberTools.tools].map(tool => tool.id), memberTools.map(tool => tool.id))
})

test('member tools stay cached across tools/change and reconnects until the user refreshes', async t => {
  const host = fixture(t)
  host.tab('memberPermissions')
  assert.equal(host.requests.length, 0)
  await refreshMemberTools(host, memberTools)
  assert.equal(host.requests.length, 1)
  assert.equal(host.events.has('tools/change'), false, 'tools/change is not observed')
  host.events.get('tools/change')?.()
  host.render()
  assert.equal(host.requests.length, 1)
  assert.equal(findAllNodes(host.render(), n => n.tag === 'table' && hasClass(n, 'member-tool-table')).length, 1)
  host.events.get('connection/reset')()
  host.push({})
  assert.equal(host.requests.length, 1, 'reconnect does not request tools again')
  assert.equal(host.page().memberTools.status, 'ready')
  host.tab('memberPermissions')
  const panel = findNode(host.render(), n => n.id === 'das-panel-memberPermissions')
  assert.equal(findAllNodes(panel, n => n.tag === 'table' && hasClass(n, 'member-tool-table')).length, 1)
  assert.ok(host.find('input', 'web_search'))
  host.tab('general')
  host.tab('memberPermissions')
  assert.equal(host.requests.length, 1)
  assert.equal(findAllNodes(host.render(), n => n.tag === 'table' && hasClass(n, 'member-tool-table')).length, 1)
})

test('settings put core controls first and keep diagnostics, policies and role details one disclosure away', t => {
  const host = fixture(t)
  const root = host.render('en')
  const visible = readingView(root)
  const order = ['Slim Delegation', 'Enable delegation', 'Active preset', 'Model availability check', 'Advanced tools'].map(text => visible.indexOf(text))
  assert.ok(order.every(index => index >= 0))
  assert.deepEqual([...order].sort((a, b) => a - b), order)
  assert.match(visible, /Balanced · Follow host \(no override\)/)
  assert.doesNotMatch(visible, /Paste redacted|Service IDs|Fallbacks and retries|Additional instructions/)

  const advanced = findNode(root, node => hasClass(node, 'advanced-settings'))
  assert.match(textOf(advanced.children[0]), /Trusted read-only services 0$/)
  assert.doesNotMatch(textOf(advanced), /Preview legacy settings|Preview and clear input/)
  assert.ok(!advanced.open)
  assert.equal(findAllNodes(advanced, node => node.tag === 'details' && hasClass(node, 'settings-subsection')).length, 1)
  assert.ok(findNode(advanced, node => node.tag === 'details' && hasClass(node, 'settings-subsection')
    && /Trusted read-only services/.test(textOf(node.children[0]))))
  assert.ok(findNode(advanced, node => node.tag === 'button' && textOf(node) === 'Back up settings'))
  assert.ok(findNode(advanced, node => node.tag === 'button' && textOf(node) === 'Restore from JSON'))

  assert.match(readingView(host.tab('specialists')), /Prefer specialists.*Strategy/)
  assert.match(readingView(host.tab('other')), /Main model effort/)
  assert.equal(textOf(findNode(root, node => hasClass(node, 'overview-summary'))),
    'Balanced · Follow host (no override)')
  host.change('Main model effort', 'dynamic')
  assert.equal(textOf(findNode(host.render('en'), node => hasClass(node, 'overview-summary'))),
    'Balanced · Dynamic Auto · Auto: Local rules')
  host.change('Main model effort', 'follow')
  assert.equal(textOf(findNode(host.render('en'), node => hasClass(node, 'overview-summary'))),
    'Balanced · Follow host (no override)')

  host.expand(0)
  const opened = host.render('en')
  const role = findNode(opened, node => hasClass(node, 'role') && hasClass(node, 'is-open'))
  const sections = descendants(role).filter(node => node.tag === 'details' && hasClass(node, 'role-advanced'))
  assert.deepEqual(sections.map(node => textOf(node.children[0])),
    ['Fallbacks and retries · 0/3', 'Additional instructions'])
  assert.equal(findAllNodes(role, node => node.tag === 'details' && textOf(node.children[0]) === 'External tools').length, 0)
  assert.equal(findNode(role, node => node.tag === 'select' && node['aria-label'] === 'External tools').style.width, '5rem')
  assert.match(readingView(role), /Fast reading, code search and long context/)

  const choices = descendants(opened).filter(node => node.tag === 'input' && node.name === 'das-council-synthesis')
  assert.deepEqual(choices.map(node => node['aria-label']), ['Independent synthesizer', 'Synthesize with the main model'])
  assert.ok(choices.every(node => node.name === 'das-council-synthesis'))
  assert.equal(choices[1].checked, false)
  host.useMain(true)
  const after = descendants(host.render('en')).find(node => node.tag === 'input' && node['aria-label'] === 'Synthesize with the main model')
  assert.equal(after.checked, true)
  assert.equal(host.writes.length, 0)
})

test('slim_auto_read has a visible dedicated block, bilingual controls and preserves its preference when unavailable', async t => {
  const config = configWithSlimRead()
  delete config.slimAutoRead
  const host = fixture(t, config)
  const name = 'Enable slim_auto_read'
  const numericLabels = [
    ['Max requests per call', '请求上限'],
    ['Max lines per read request', '单项行数'],
    ['Max output bytes per call', '输出字节'],
  ]
  const checkLabels = [
    ['Align host readLimit', '对齐宿主 readLimit'],
    ['Save complete result to spill', '溢出存入 spill'],
  ]
  for (const [lang, label, hint] of [
    ['zh', '启用 slim_auto_read', /本地 Native.*总开关关闭时不可用.*恢复原选择/],
    ['en', name, /local Native.*main switch is off.*returns/i],
  ]) {
    host.render(lang)
    const button = host.find('button', label)
    assert.equal(button['aria-label'], label)
    assert.equal(button['aria-checked'], true)
    assert.equal(button.disabled, false)
    assert.match(button['aria-description'], hint)
    for (const [enLabel, zhLabel] of numericLabels) {
      const text = lang === 'zh' ? zhLabel : enLabel
      const labelNode = host.find('label', text)
      assert.equal(labelNode.children[0], text)
      assert.equal(labelNode.children[1], host.find('input', text))
    }
    for (const [enLabel, zhLabel] of checkLabels) {
      assert.equal(host.find('input', lang === 'zh' ? zhLabel : enLabel).type, 'checkbox')
    }
  }

  let root = host.render('zh')
  assert.match(host.find('input', '对齐宿主 readLimit')['aria-description'], /宿主.*readLimit/)
  assert.match(host.find('input', '溢出存入 spill')['aria-description'], /截断.*spillStore.*部分/)

  root = host.render('en')
  const requests = host.find('input', 'Max requests per call')
  assert.equal(requests.value, 4)
  assert.deepEqual([requests.type, requests.min, requests.max, requests.step], ['number', 1, 8, 1])
  assert.match(requests['aria-description'], /1–8.*default 4/i)
  const lines = host.find('input', 'Max lines per read request')
  assert.equal(lines.value, 80)
  assert.deepEqual([lines.type, lines.min, lines.max, lines.step], ['number', 1, 500, 1])
  assert.match(lines['aria-description'], /1–500.*default 80/i)
  const bytes = host.find('input', 'Max output bytes per call')
  assert.equal(bytes.value, 8192)
  assert.deepEqual([bytes.type, bytes.min, bytes.max, bytes.step], ['number', 1024, 65536, 1])
  assert.match(bytes['aria-description'], /1024–65536.*default 8192/i)
  const align = host.find('input', 'Align host readLimit')
  assert.equal(align.checked, true)
  assert.match(align['aria-description'], /host read.*readLimit/i)
  const spill = host.find('input', 'Save complete result to spill')
  assert.equal(spill.checked, false)
  assert.match(spill['aria-description'], /truncated.*spillStore.*inline partial/i)

  const overview = findNode(host.tab('other'), node => node.id === 'das-panel-other')
  const control = host.find('button', name)
  const block = findNode(overview, node => hasClass(node, 'slim-auto-read'))
  assert.ok(overview.children.includes(block), 'block sits directly on Other, not in a collapsed details')
  assert.ok(descendants(block).includes(control))
  for (const [enLabel] of [...numericLabels, ...checkLabels]) {
    assert.ok(descendants(block).includes(host.find('input', enLabel)))
  }
  const effort = findNode(overview, node => hasClass(node, 'effort-settings'))
  assert.equal(overview.children.indexOf(block) + 1, overview.children.indexOf(effort))
  assert.ok(descendants(overview).indexOf(control) < descendants(overview).indexOf(findNode(overview, node => hasClass(node, 'auto-settings'))))

  const subcontrols = () => [
    ...numericLabels.map(([enLabel]) => host.find('input', enLabel)),
    ...checkLabels.map(([enLabel]) => host.find('input', enLabel)),
  ]

  host.push({ writable: false })
  root = host.render('en')
  const locked = host.find('button', name)
  assert.equal(locked.disabled, true)
  assert.equal(locked.onClick, undefined)
  assert.equal(locked['aria-checked'], true)
  for (const input of subcontrols()) {
    assert.equal(input.disabled, true)
    assert.equal(input.onChange, undefined)
  }
  assert.match(host.find('input', 'Max requests per call')['aria-description'], /1–8.*default 4/i)
  host.push({ writable: true })
  root = host.render('en')

  host.click('Enable delegation')
  root = host.render('en')
  const suspended = host.find('button', name)
  assert.equal(suspended.disabled, true)
  assert.equal(suspended.onClick, undefined)
  assert.equal(suspended['aria-checked'], false, 'main switch off shows the effective off state')
  assert.equal(host.scheme().slimAutoRead, true, 'the preferred value stays in the draft')
  for (const input of subcontrols()) {
    assert.equal(input.disabled, true)
    assert.equal(input.onChange, undefined)
  }
  assert.deepEqual(subcontrols().map(input => input.type === 'checkbox' ? input.checked : input.value),
    [4, 80, 8192, true, false], 'stored budgets and flags remain visible while master is off')
  await host.click('Save changes')
  assert.equal(host.writes.length, 1)
  assert.equal(host.writes[0].revision, 0)
  assert.deepEqual(host.writes[0].ops.map(op => op.path), [['enabled'], ['schemes']])
  assert.equal(host.writes[0].ops[0].value, false)
  assert.equal(host.writes[0].ops[1].value[0].slimAutoRead, true)
  root = host.render('en')
  assert.equal(host.scheme().slimAutoRead, true)
  assert.equal(host.snapshot.value.slimAutoRead, undefined)
  host.click('Enable delegation')
  root = host.render('en')
  assert.equal(host.find('button', name)['aria-checked'], true)
  assert.equal(host.find('button', name).disabled, false)
  assert.ok(subcontrols().every(input => !input.disabled && typeof input.onChange === 'function'))
  await host.click('Save changes')
  root = host.render('en')

  host.click(name)
  root = host.render('en')
  assert.equal(host.find('button', name)['aria-checked'], false)
  assert.equal(host.find('button', name).disabled, false)
  assert.equal(typeof host.find('button', name).onClick, 'function', 'slim_auto_read toggle remains available')
  for (const input of subcontrols()) {
    assert.equal(input.disabled, true)
    assert.equal(input.onChange, undefined)
  }
  assert.match(host.find('input', 'Max requests per call')['aria-description'], /Enable slim_auto_read/)
  assert.deepEqual(subcontrols().map(input => input.type === 'checkbox' ? input.checked : input.value),
    [4, 80, 8192, true, false], 'stored budgets and flags remain visible while slim_auto_read is off')
  await host.click('Save changes')
  checkSchemeSave(host, 2, { slimAutoRead: false })
  root = host.render('en')
  host.click('Enable delegation')
  root = host.render('en')
  assert.equal(host.find('button', name)['aria-checked'], false)
  assert.equal(host.scheme().slimAutoRead, false)
  host.click('Enable delegation')
  root = host.render('en')
  assert.equal(host.find('button', name)['aria-checked'], false)
  assert.equal(host.find('button', name).disabled, false)
  assert.ok(subcontrols().every(input => input.disabled), 'stored slimAutoRead=false still disables subcontrols')
})

test('slim_auto_read budgets, alignment and spill update only the active preset', async t => {
  const host = fixture(t, configWithSlimRead())
  host.tab('other')
  const expected = { ...slimAutoReadDefaults }
  assert.equal(host.page().dirty, false)
  for (const [revision, [label, field, value]] of [
    ['Max requests per call', 'slimAutoReadMaxRequests', 6],
    ['Max lines per read request', 'slimAutoReadMaxReadLines', 120],
    ['Max output bytes per call', 'slimAutoReadMaxOutputBytes', 16384],
  ].entries()) {
    assert.equal(host.scheme()[field], expected[field])
    host.change(label, String(value))
    assert.equal(host.scheme()[field], value)
    assert.equal(host.page().dirty, true)
    await host.click('Save changes')
    expected[field] = value
    checkSchemeSave(host, revision, expected)
    host.render()
  }
  host.find('input', 'Align host readLimit').onChange({ target: { checked: false } })
  host.render()
  assert.equal(host.scheme().slimAutoReadAlignReadLimit, false)
  host.find('input', 'Save complete result to spill').onChange({ target: { checked: true } })
  host.render()
  assert.equal(host.scheme().slimAutoReadSpill, true)
  await host.click('Save changes')
  checkSchemeSave(host, 3, { ...expected, slimAutoReadAlignReadLimit: false, slimAutoReadSpill: true })
  host.render()
  for (const [field, value] of Object.entries(slimAutoReadDefaults)) assert.equal(host.snapshot.value[field], value)
  assert.equal(host.find('input', 'Max requests per call').value, 6)
  assert.equal(host.find('input', 'Max lines per read request').value, 120)
  assert.equal(host.find('input', 'Max output bytes per call').value, 16384)
  assert.equal(host.find('input', 'Align host readLimit').checked, false)
  assert.equal(host.find('input', 'Save complete result to spill').checked, true)
})

test('slim_auto_read numeric controls reject empty and out-of-range values until fixed', async t => {
  const host = fixture(t, configWithSlimRead())
  host.render('en')
  const save = () => host.find('button', 'Save changes')
  for (const [label, valid, stored, invalidValues, reason] of [
    ['Max requests per call', ['1', '8'], '4', ['', '0', '9', '2.5', 'abc'], 'slimAutoReadRequestsError'],
    ['Max lines per read request', ['1', '500'], '80', ['', '0', '501', '3.5'], 'slimAutoReadReadLinesError'],
    ['Max output bytes per call', ['1024', '65536'], '8192', ['', '0', '1023', '65537', '1024.5'], 'slimAutoReadOutputBytesError'],
  ]) {
    for (const value of invalidValues) {
      host.change(label, value)
      assert.equal(host.page().issues.some(issue => issue.reason === reason), true, `${label}=${JSON.stringify(value)}`)
      assert.equal(save().disabled, true, `${label}=${JSON.stringify(value)}`)
    }
    for (const value of valid) {
      host.change(label, value)
      assert.equal(host.page().issues.length, 0, `${label}=${value}`)
      assert.equal(save().disabled, false, `${label}=${value}`)
      assert.equal(host.page().dirty, true, `${label}=${value}`)
    }
    host.change(label, stored)
    assert.equal(host.page().dirty, false, `${label} restored to stored default`)
    assert.equal(save().disabled, true, `${label} restored to stored default`)
  }
  assert.equal(host.writes.length, 0)
})

test('switching slim_auto_read or the master off restores invalid budget drafts without losing valid edits', async t => {
  for (const [label, field] of [['Enable slim_auto_read', 'slimAutoRead'], ['Enable delegation', 'enabled']]) {
    const host = fixture(t, configWithSlimRead({ slimAutoReadMaxRequests: 6 }))
    host.render('en')
    host.change('Max requests per call', '9')
    host.change('Max lines per read request', '120')
    assert.equal(host.find('button', 'Save changes').disabled, true)

    host.click(label)
    host.render('en')
    const requests = host.find('input', 'Max requests per call')
    assert.equal(requests.disabled, true)
    assert.equal(requests.value, 6)
    assert.equal(host.find('input', 'Max lines per read request').value, 120)
    await host.click('Save changes')
    assert.equal(host.writes.length, 1)
    assert.equal(host.writes[0].revision, 0)
    assert.deepEqual(host.writes[0].ops.map(op => op.path), field === 'enabled' ? [['enabled'], ['schemes']] : [['schemes']])
    assert.equal(field === 'enabled' ? host.snapshot.value.enabled : host.scheme().slimAutoRead, false)
    assert.equal(host.scheme().slimAutoReadMaxRequests, 6)
    assert.equal(host.scheme().slimAutoReadMaxReadLines, 120)
  }
})

test('imported presets keep valid budgets as fallback when slim_auto_read or the master switch turns off', async t => {
  for (const [sameId, field, label] of [
    [false, 'slimAutoRead', 'Enable slim_auto_read'],
    [false, 'enabled', 'Enable delegation'],
    [true, 'slimAutoRead', 'Enable slim_auto_read'],
    [true, 'enabled', 'Enable delegation'],
  ]) {
    const host = fixture(t, configWithSlimRead({ slimAutoReadMaxRequests: 6 }))
    host.render('en')
    const imported = structuredClone(host.page().config)
    const target = imported.schemes[0]
    if (!sameId) {
      target.id = 'imported'
      target.name = 'Imported'
    }
    target.slimAutoReadMaxRequests = 5
    imported.activeScheme = target.id
    imported.schemes = [target]
    const file = {
      size: 1,
      text: async () => JSON.stringify({ format: 'dsh-auto-slim-settings', version: 1, config: imported }),
    }
    await host.find('input', 'Restore from JSON').onChange({ target: { files: [file], value: 'backup.json' } })
    host.render('en')
    assert.equal(host.scheme().slimAutoReadMaxRequests, 5)
    host.change('Max requests per call', '9')
    host.change('Max lines per read request', '120')
    assert.equal(host.find('button', 'Save changes').disabled, true)
    host.click(label)
    host.render('en')
    assert.equal(host.find('input', 'Max requests per call').value, 5)
    assert.equal(host.find('input', 'Max lines per read request').value, 120)
    await host.click('Save changes')
    assert.equal(host.writes.length, 1)
    const saved = host.writes[0].ops.find(op => op.path[0] === 'schemes').value.find(scheme => scheme.id === target.id)
    assert.equal(saved.slimAutoReadMaxRequests, 5)
    assert.equal(saved.slimAutoReadMaxReadLines, 120)
    assert.equal(saved.slimAutoRead, field !== 'slimAutoRead')
  }
})

test('200 prompt edits share untouched branches and do no whole-draft JSON work', async t => {
  const seed = defaultConfig()
  delete seed.schemes[0].specialists.explorer.prompt
  const freeze = value => {
    if (value && typeof value === 'object') {
      Object.freeze(value)
      Object.values(value).forEach(freeze)
    }
    return value
  }
  const input = freeze({ ...seed, schemes: Array.from({ length: 64 }, (_, i) => ({
    ...structuredClone(seed.schemes[0]), id: i ? `preset-${i}` : 'default', name: `Preset ${i}`,
  })) })
  const counts = { wholeStringify: 0, wholeParse: 0 }
  const whole = value => Array.isArray(value?.schemes) && !!value?.auto && !!value?.council
  const host = fixture(t, input, { JSON: {
    stringify(value, ...args) {
      if (whole(value)) counts.wholeStringify++
      return JSON.stringify(value, ...args)
    },
    parse(...args) {
      const value = JSON.parse(...args)
      if (whole(value)) counts.wholeParse++
      return value
    },
  } })
  host.render()
  host.expand(0)
  host.render()
  await setImmediate()
  const base = host.page().config
  for (let i = 1; i <= 200; i++) host.prompt('explorer', `prompt ${i}`)
  const edited = host.page().config
  const active = edited.schemes[0], original = base.schemes[0]
  assert.equal(active.specialists.explorer.prompt, 'prompt 200')
  assert.deepEqual(counts, { wholeStringify: 0, wholeParse: 0 })
  assert.notEqual(active, original)
  assert.equal(edited.schemes[1], base.schemes[1])
  assert.equal(active.auto, original.auto)
  assert.equal(active.council, original.council)
  assert.equal(active.specialists.oracle, original.specialists.oracle)
  assert.equal(active.specialists.explorer.fallbacks, original.specialists.explorer.fallbacks)
  assert.equal(original.specialists.explorer.prompt, '', 'projected default remains untouched')
  assert.equal(input.schemes[0].specialists.explorer.prompt, undefined, 'no implicit default is written to the host snapshot')
  assert.equal(host.writes.length, 0)
  await host.click('Save changes')
  assert.deepEqual(host.writes[0].ops.map(op => op.path), [['schemes']])
  assert.equal(host.snapshot.value.schemes[0].specialists.explorer.prompt, 'prompt 200')
})

test('reverting one field preserves other pending edits and fully reverting clears dirty', async t => {
  const host = fixture(t)
  host.render()
  host.click('Enable delegation')
  host.render()
  host.change('Strategy', 'aggressive')
  host.click('Enable delegation')
  host.render()
  await host.click('Save changes')
  checkSchemeSave(host, 0, { delegationStrategy: 'aggressive' })
  host.render()
  host.expand(0)
  host.render()
  const base = host.page().config
  host.prompt('explorer', 'an unsaved prompt')
  host.prompt('explorer', base.schemes[0].specialists.explorer.prompt)
  assert.equal(host.page().dirty, false)
  assert.equal(host.page().config, base)
  assert.equal(host.find('button', 'Save changes').disabled, true)
  assert.equal(host.writes.length, 1)
})

const delegationGuide = (section, lang) => textOf(findNode(section, node => node.tag === 'details' && textOf(node.children[0]) === (lang === 'zh' ? '说明与模型选择' : 'Guidance and model selection')))
function assertIncludesAll(text, phrases, label) {
  const haystack = text.toLowerCase()
  for (const phrase of phrases) assert.ok(haystack.includes(phrase.toLowerCase()), `${label}: missing ${phrase}`)
}

test('settings describe delegation choices in both languages without changing control or option names', t => {
  const host = fixture(t)
  for (const [lang, heading, enabled, prefer, strategy, names, summary, variants] of [
    ['zh', 'Slim委派', '启用专家委派', '专家优先', '委派策略', ['保守', '均衡', '积极'],
      ['保守只委派', '低难度', '无需主会话上下文', '均衡（默认）先委派', '可独立交付', '积极先委派', '规格清楚、可独立交付的高难度执行任务'],
      [['只委派低难度', '可独立说清', '无需主会话上下文', '其余自办'],
        ['默认先委派可独立交付的任务', '改动与对应检查一并委派', '独立任务并行'],
        ['明确的低、中难度', '规格清楚、可独立交付的高难度执行任务', '独立任务并行', '不硬造任务', '主代理负责规划、权衡与验收']]],
    ['en', 'Slim Delegation', 'Enable delegation', 'Prefer specialists', 'Strategy', ['Conservative', 'Balanced', 'Aggressive'],
      ['Conservative delegates only easy', 'self-contained tasks needing no parent context', 'Balanced (default) delegates self-contained tasks first', 'Aggressive delegates clear low/medium', 'well-specified, independently deliverable high-difficulty execution tasks first'],
      [['Delegate only low-difficulty', 'self-contained tasks that need no parent context', 'handle the rest yourself'],
        ['delegate self-contained tasks up front', 'bundle edits with their checks', 'run independent tasks in parallel'],
        ['First delegate clear', 'low- and medium-difficulty', 'well-specified, independently deliverable high-difficulty execution tasks', 'in parallel when independent', 'never invent tasks', 'planning, trade-offs and acceptance']]],
  ]) {
    const section = host.render(lang)
    assert.equal(section['aria-label'], heading)
    assert.match(host.find('button', enabled)['aria-description'], /当前会话|session/)
    assert.match(host.find('button', prefer)['aria-description'], /不强制|does not force/)
    const label = host.find('label', strategy)
    const select = label.children[1]
    assert.equal(label.children.length, 2)
    assert.equal(select.tag, 'select')
    assert.equal(select['aria-label'], undefined)
    assertIncludesAll(select['aria-description'], summary, `${lang} strategy summary`)
    const readOnlyKeys = lang === 'zh'
      ? ['按完整问题判断', '仅单点查证（少于 4 次独立工具调用、不跨文件追查、无需综合判断）可自办', '其余交匹配的只读专家', '无匹配不以写角色替代', '范围扩大只交接剩余工作', '复用已有证据']
      : ['assess the whole question', 'single-point lookups (under 4 individual tool calls, no cross-file tracing, no synthesis or judgment)', 'matching read-only specialist', 'never a writer', 'hand off only the remainder', 'reuse existing evidence']
    const gateKeys = lang === 'zh'
      ? ['委派可用时', '本轮须先有委派被接受或完成', '主代理才能写文件、运行命令或代码、使用原生委派', '专用只读工具不受限']
      : ['When delegation is available', 'accepted or completed delegation is required this turn', 'before the main agent may edit files, run commands or code, or use native delegation', 'dedicated read-only tools are exempt']
    const gatePattern = lang === 'zh'
      ? /委派可用时|本轮须先有委派被接受或完成|专用只读工具不受限/
      : /When delegation is available|accepted or completed delegation is required this turn|dedicated read-only tools are exempt/i
    assert.doesNotMatch(select['aria-description'], gatePattern)
    for (const text of [select['aria-description'], ...select.children.map(option => option.title)]) {
      const [execution, readOnly] = text.split(lang === 'zh' ? '只读任务（三档相同）' : 'Read-only work (all modes)')
      assert.match(execution, lang === 'zh' ? /执行分工按策略，不看耗时/ : /Execution is divided by strategy, not duration/)
      assert.doesNotMatch(execution, /快速|无需拆分|耗时任务|quick|no splitting|time-consuming/i)
      assert.doesNotMatch(execution, /Fixer|同一组件|混合交付|same component|mixed delivery/i)
      assert.doesNotMatch(execution, /没有匹配执行者|保留原有明确 UI 兜底|no matching executor|existing explicit UI fallback/i)
      assert.doesNotMatch(execution, /文件或目录范围|file or directory scope/i)
      assertIncludesAll(readOnly, readOnlyKeys, `${lang} shared read-only rules`)
    }
    const marker = lang === 'zh' ? '只读任务（三档相同）' : 'Read-only work (all modes)'
    const readOnlyRules = [select['aria-description'], ...select.children.map(option => option.title)]
      .map(text => text.split(marker)[1])
    assert.ok(readOnlyRules.every(Boolean))
    assert.equal(new Set(readOnlyRules).size, 1, `${lang}: read-only rules must be identical for every strategy`)
    assert.ok(readOnlyRules.every(rule => rule.length <= (lang === 'zh' ? 100 : 300)), `${lang}: read-only suffix stays concise`)
    assert.deepEqual(select.children.map(option => option.children[0]), names)
    select.children.forEach((option, i) => {
      assertIncludesAll(option.title, variants[i], `${lang} ${option.value}`)
      if (option.value === 'aggressive') assertIncludesAll(option.title, gateKeys, `${lang} aggressive gate`)
      else assert.doesNotMatch(option.title, gatePattern)
      host.change(strategy, option.value)
      assert.ok(delegationGuide(host.render(lang), lang).includes(option.title), `${lang}: ${option.value}`)
    })
  }
  assert.equal(host.calls, 0)
  assert.equal(host.requests.length, 0)
  assert.equal(host.writes.length, 0)
})

test('delegation guide follows the chosen strategy and explains which entry points the switches affect', t => {
  const host = fixture(t)
  const visible = language => readingView(host.tab('specialists', language))
  const guide = language => delegationGuide(host.render(language), language)
  assert.doesNotMatch(visible('zh'), /专家委派.*议会.*Auto.*模型菜单/)
  assert.match(guide('zh'), /专家委派.*议会.*Auto.*模型菜单/)
  assert.match(guide('zh'), /主会话.*隐藏.*原生.*专家优先.*开关本身不强制/)
  assert.match(guide('zh'), /默认先委派可独立交付的任务.*改动与对应检查一并委派/)
  assert.match(host.find('button', '专家优先')['aria-description'], /slim_auto_orchestrator.*subagent.*workflow/)
  assert.match(guide('en'), /main session.*hide.*native.*prefer specialists.*switch itself does not force/i)
  host.change('Strategy', 'conservative')
  assert.match(guide('en'), /Delegate only low-difficulty, self-contained tasks that need no parent context/i)
  host.change('Strategy', 'aggressive')
  assert.match(guide('zh'), /先委派明确的低、中难度.*规格清楚、可独立交付的高难度执行任务.*主代理负责规划、权衡与验收/)
  assert.match(guide('en'), /First delegate clear low- and medium-difficulty.*well-specified, independently deliverable high-difficulty execution tasks.*planning, trade-offs and acceptance/i)
  host.click('Prefer specialists')
  assert.match(guide('en'), /native.*alongside.*slim_auto_orchestrator/i)
  assert.match(guide('zh'), /原生.*与.*slim_auto_orchestrator.*并存/)
  assert.equal(host.writes.length, 0)
})

test('disabled delegation never promises an active specialist dispatcher; preview and trust limits stay visible', t => {
  const host = fixture(t)
  host.render()
  host.click('Enable delegation')
  const closedNode = host.render('zh')
  const closed = readingView(closedNode)
  assert.match(closed, /总开关已关闭.*已开始/)
  assert.equal(textOf(findNode(closedNode, node => hasClass(node, 'overview-summary'))), '已停用')
  assert.match(closed, /模型可用性测试.*高级工具.*可信只读服务 0/)
  assert.match(textOf(closedNode), /备份设置.*从 JSON 恢复/)
  assert.doesNotMatch(textOf(closedNode), /旧配置导入预览|预览并清空输入/)
  assert.doesNotMatch(closed, /主会话隐藏原生/)
  host.render()
  host.click('Enable delegation')
  for (const role of specialists) {
    host.render()
    host.click(`${role[0].toUpperCase()}${role.slice(1)} · ${role}`)
  }
  const noRole = readingView(host.tab('specialists'))
  assert.match(noRole, /No specialists.*council/i)
  assert.doesNotMatch(noRole, /hide native delegation/)
  assert.equal(host.writes.length, 0)
})

test('settings show one contextual hint on hover or keyboard focus and release Escape on dismissal', t => {
  const window = new EventTarget()
  const host = fixture(t, undefined, { window })
  const render = () => host.render('en')
  const root = render()
  const help = () => textOf(host.find('aside'))
  const idle = help()
  const footer = findNode(root, node => node.tag === 'footer')
  assert.equal(host.find('aside').hidden, undefined, 'the idle hint stays in the footer flow and reserves space')
  assert.equal(host.find('aside')['data-active'], false)
  assert.equal(host.find('aside')['aria-hidden'], true)
  assert.equal(idle, 'Hover over an option or press Tab for help.')
  assert.equal(footer.children.at(-1).tag, 'aside')
  assert.ok(footer.children.slice(0, -1).some(child => hasClass(child, 'row')))
  assert.match(textOf(findNode(root, node => hasClass(node, 'settings-help-access'))), /Hover.*Tab/)
  assert.match(idle, /Hover.*Tab/)
  const control = host.find('button', 'Enable delegation')
  const target = { closest: () => target, getAttribute: key => control[key], matches: selector => selector === ':focus-visible' }
  root.onPointerOver({ target })
  render()
  assert.equal(help(), control['aria-description'])
  assert.equal(host.find('aside').hidden, undefined)
  assert.equal(host.find('aside')['data-active'], true)
  const escape = () => window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }))
  escape()
  const cleared = render()
  assert.equal(help(), idle)
  assert.equal(escape(), true, 'once dismissed, Escape belongs to the host again')
  cleared.onFocus({ target })
  render()
  assert.equal(help(), control['aria-description'])
  root.onBlur({ target })
  render()
  assert.equal(help(), idle)
  root.onPointerOver({ target })
  render()
  root.onPointerOut({ target, relatedTarget: null })
  render()
  assert.equal(help(), idle)
  assert.equal(host.calls, 0)
  assert.equal(host.writes.length, 0)
  assert.equal(host.page().dirty, false)
})

test('settings explain main effort, judge scope and failure choices; session controls stay separate', async t => {
  const host = fixture(t)
  const field = name => host.find('label', name).children[1]
  const select = name => host.find('select', name)
  const help = name => field(name)['aria-description']
  host.render()
  assert.match(help('Main model effort'), /host.*default.*Dynamic Auto.*native auto/i)
  const summary = () => findNode(host.render(), node => hasClass(node, 'auto-settings')).children[0]
  assert.match(summary()['aria-description'], /Dynamic Auto/)
  assert.match(help('Decision method'), /local.*decision timing.*card/i)
  assert.match(help('Timeout (ms)'), /local rules/i)
  field('Main model effort').onFocus()
  await setImmediate()
  host.render()
  const values = field('Main model effort').children
  assert.match(values.find(o => o.value === 'auto').title, /native auto/)
  assert.match(values.find(o => o.value === 'dynamic').title, /Auto Slim/)
  host.change('Decision method', 'model')
  assert.match(help('Timeout (ms)'), /100.*60000.*not.*task/i)
  assert.match(select('Judge model')['aria-description'], /task model.*fixed/i)
  assert.match(select('Judge model')['aria-description'], /best-effort.*sensitive/i)
  host.choose('Judge model', 'fixed')
  assert.match(help('Provider'), /judge/i)
  assert.match(help('Model'), /judge/i)
  assert.match(select('If judging fails')['aria-description'], /local.*default/i)
  const zhAutoView = host.render('zh')
  assert.match(help('判断来源'), /本地.*判断策略.*便签/)
  assert.match(help('判断超时（毫秒）'), /不.*任务/)
  assert.match(findNode(zhAutoView, node => hasClass(node, 'auto-settings')).children[0]['aria-description'], /只.*强度.*不.*任务模型/)
  host.menu('S')
  host.requests[0].reply({ enabled: true, mainEffort: 'dynamic' })
  await setImmediate()
  const menu = host.effort('S')
  assert.equal(menu['aria-description'], undefined)
  assert.ok(menu.children.every(option => option.title === undefined))
})

test('Auto helps users choose local rules or a judge and separates selection calls from card updates', t => {
  const host = fixture(t)
  const root = host.tab('other', 'zh')
  const closed = readingView(root)
  const guide = textOf(findNode(root, node => node.tag === 'details' && textOf(node.children[0]) === '说明与模型选择'))
  assert.match(guide, /手动.*重新.*Auto/)
  assert.match(closed, /本地规则.*不.*判断模型/)
  host.render()
  host.change('Decision method', 'model')
  for (const [lang, summary, timeout, skip] of [
    ['zh', /脱敏.*200.*便签/, /5000.*超时.*跳过.*本地.*默认/, /短追问.*跳过.*便签.*选档/],
    ['en', /redacted.*200.*card/i, /5000.*timeout.*skipped.*local.*default/i, /follow-ups.*skip.*card.*effort/i],
  ]) {
    const content = textOf(findNode(host.render(lang), node => hasClass(node, 'auto-settings')))
    assert.match(content, summary)
    assert.match(content, timeout)
    assert.match(content, skip)
  }
  assert.equal(host.writes.length, 0)
  assert.equal(host.requests.length, 0)
})

test('cross-turn task card defaults off, edits only in judge mode and preserves the saved value under local rules', async t => {
  const auto = { trigger: 'adaptive', mode: 'local', judgeModel: 'model', timeoutMs: 3200, failure: 'default' }
  const host = fixture(t, { ...defaultConfig(), auto })
  const card = () => host.find('input', 'Cross-turn task card')
  host.render()
  assert.equal(host.scheme().auto.taskCard, false)
  assert.equal(card().type, 'checkbox')
  assert.equal(card().checked, false)
  assert.equal(card().disabled, true)
  assert.equal(card().onChange, undefined)
  assert.equal(host.page().dirty, false)
  assert.equal(host.writes.length, 0)
  host.change('Decision method', 'model')
  assert.equal(card().disabled, false)
  card().onChange({ target: { checked: true } })
  host.render()
  await host.click('Save changes')
  checkSchemeSave(host, 0, { auto: { ...auto, mode: 'model', taskCard: true } })
  host.render()
  host.change('Decision method', 'local')
  assert.equal(card().disabled, true)
  assert.equal(card().checked, true)
  assert.equal(card().onChange, undefined)
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).auto, { ...auto, taskCard: true })
  host.render()
  host.change('Decision method', 'model')
  assert.equal(card().checked, true)
  card().onChange({ target: { checked: false } })
  host.render()
  await host.click('Save changes')
  assert.deepEqual(active(host.snapshot.value).auto, { ...auto, mode: 'model', taskCard: false })
  assert.equal(host.requests.length, 0)
})

test('cross-turn task card explains extra calls, privacy, accounting and local follow-ups on hover and focus', t => {
  const host = fixture(t)
  host.render()
  const name = 'Cross-turn task card'
  assert.match(host.find('input', name)['aria-description'], /judge model.*local/i)
  host.change('Decision method', 'model')
  const root = host.render()
  const card = host.find('input', name)
  assert.match(card.title, /extra judge call.*follow-up/i)
  assert.match(card['aria-description'], /off by default.*extra judge call/i)
  const target = { closest: () => target, getAttribute: key => card[key], matches: s => s === ':focus-visible' }
  root.onPointerOver({ target })
  const text = textOf(host.render())
  assert.equal(textOf(host.find('aside')), card['aria-description'])
  assert.match(text, /120.*memory.*restart/i)
  assert.match(text, /confirmations.*chat/i)
  assert.match(readingView(findNode(root, n => hasClass(n, 'auto-settings')).children[1]), /judge calls.*session totals/i)
  assert.match(text, /local rules.*previous.*follow-ups.*complex.*questions.*model default/i)
  root.onPointerOut({ target })
  const zh = host.render('zh')
  const field = host.find('input', '跨轮任务便签')
  assert.match(field.title, /额外.*判断.*追问/)
  const focus = { ...target, closest: () => focus, getAttribute: k => field[k] }
  zh.onFocus({ target: focus })
  const localized = textOf(host.render('zh'))
  assert.equal(textOf(host.find('aside')), field['aria-description'])
  assert.match(localized, /未取消.*额外.*一次.*判断模型/)
  assert.match(localized, /脱敏.*120.*内存.*重启.*确认.*闲聊/)
  assert.match(localized, /判断调用.*会话总量/)
  assert.match(localized, /本地规则.*上一轮.*复杂.*疑问.*模型默认/)
  assert.equal(host.writes.length, 0)
})

test('settings explain preset edits, trusted services, backup and restore, refresh and saving before any write', t => {
  const host = fixture(t)
  host.render()
  const hint = (tag, label) => host.find(tag, label)['aria-description']
  assert.match(host.find('label', 'Active preset').children[1]['aria-description'], /specialists/i)
  assert.match(hint('button', 'New'), /default/i)
  assert.match(hint('button', 'Duplicate'), /current preset/)
  assert.match(hint('button', 'Refresh models'), /providers.*models.*effort/i)
  assert.match(hint('summary', 'Trusted read-only services'), /read-only/)
  assert.match(host.find('label', 'Service IDs, one per line').children[1]['aria-description'], /verified.*read-only/i)
  assert.match(hint('button', 'Back up settings'), /unsaved.*JSON/i)
  assert.match(hint('button', 'Restore from JSON'), /draft.*Save changes/i)
  assert.match(hint('button', 'Save changes'), /next.*requests.*meetings/i)
  host.click('New')
  host.render()
  assert.match(hint('button', 'Rename'), /rename/i)
  host.click('Rename')
  host.render()
  assert.equal(host.find('label', 'New name').children[1].value, 'Active preset · 1')
  assert.match(host.find('label', 'New name').children[1]['aria-description'], /rename/i)
  assert.match(hint('button', 'Delete'), /confirm/i)
  host.click('Delete')
  host.render('zh')
  assert.match(hint('button', '确认删除'), /默认方案/)
  assert.match(hint('button', '取消'), /保留/)
  assert.match(hint('button', '放弃草稿'), /未保存/)
  assert.match(hint('button', '保存更改'), /下次.*请求.*会议/)
  assert.equal(host.writes.length, 0)
})

const descendants = tree => typeof tree === 'object' ? [tree, ...tree.children.flatMap(descendants)] : []

function readingView(node) {
  if (typeof node !== 'object') return String(node)
  if (node.tag === 'option' || node.hidden) return ''
  const visible = node.tag === 'details' ? node.children.filter(child => child.tag === 'summary') : node.children
  return visible.map(readingView).join(' ')
}

test('collapsed settings keep role rows compact while purpose and deeper guidance stay available', t => {
  const host = fixture(t)
  for (const [lang, lead, guideTitle, purposes, details] of [
    ['zh', /启用角色不会自动派发/, '说明与模型选择', [/快速阅读.*定位代码.*本地资料.*日志.*前端状态逻辑.*Oracle.*只读权限同议员席位.*速度与成本优先/, /多模态视觉理解.*截图.*图表.*PDF.*视觉呈现.*不审代码或状态逻辑.*视觉能力优先/, /工具调用.*外部官方文档.*API.*版本.*引用.*本地项目资料.*主代理或 Explorer.*五项检索工具.*性价比优先/, /深度推理.*已有证据.*复杂并发.*前端状态逻辑.*架构取舍.*能力优先/, /前端开发.*交互设计.*UI 与组件交互.*UI 测试.*独立文档.*逐项明确授权.*项目自身发布版本号.*工作区版本控制.*能力优先/, /UI 之外的明确代码改动.*业务逻辑.*复现.*非 UI 测试.*第三方依赖升级.*锁文件.*注释或类型说明.*性价比优先/],
      [[/只读查找.*相关文件.*定义.*跨文件调用链.*本地资料.*日志证据.*前端代码状态逻辑.*Oracle/, /查历史.*看差异.*只读/], [/宿主和工具.*视觉解读.*不是.*代码或状态逻辑审查.*Explorer.*Oracle/], [/只读检索外部官方资料.*哪个版本.*API.*来源/], [/已有充分证据.*只读分析根因与风险.*不直接改动.*不重复查证/], [/实现或修改 UI.*组件交互.*UI 测试和交互检查/, /按用户逐项明确授权.*项目自身发布版本号.*工作区版本控制/, /提交仅含指定改动/, /其他操作.*另行授权/], [/修改 UI 之外的代码与业务逻辑.*对应非 UI 测试.*实际复现/, /升级第三方依赖.*锁文件.*注释或类型说明.*Fixer/, /混合.*Fixer 负责非 UI 代码与执行验证.*独立文档由 Designer 负责/, /项目自身发布版本号与工作区版本控制归 Designer.*逐项明确授权/, /默认 UI 测试优先 Designer.*Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试.*不转派/]]],
    ['en', /Enabling a role never starts delegation/i, 'Guidance and model selection', [/fast reading.*locate code.*local materials.*logs.*frontend state logic.*Oracle.*read-only permissions.*speed and cost first/i, /multimodal visual understanding.*screenshots.*charts.*PDFs.*visual presentation.*not code or state logic.*visual capability first/i, /tool use.*external official documentation.*APIs.*versions.*citations.*main agent or Explorer.*local project materials.*five search tools.*cost-performance first/i, /deep reasoning.*complex concurrency.*frontend state logic.*gathered evidence.*architecture trade-offs.*capability first/i, /frontend development.*interaction design.*UI and component interactions.*UI tests.*independent documentation.*per-action authorization.*project’s own release version numbers.*workspace version control.*capability first/i, /defined non-UI code changes.*business logic.*reproduction.*non-UI tests.*third-party dependency upgrades.*lockfiles.*comments or type notes.*cost-performance first/i],
      [[/read files.*definitions.*cross-file call chains.*local materials.*log evidence.*frontend code state logic.*Oracle/i, /history and diffs.*read-only/i], [/host and tools.*visual analysis.*not code or state-logic review.*Explorer.*Oracle/i], [/read-only documentation lookup of external official sources.*version.*API.*sources/i], [/read-only advice.*root causes and risks.*sufficient evidence already available.*without editing.*repeating checks/i], [/implement or change UI.*component interactions.*UI tests and interaction checks/i, /release version numbers.*workspace version control.*explicitly authorized.*each action/i, /commit includes only the specified changes/i, /other operations require separate authorization/i], [/changes outside the UI.*business logic.*corresponding non-UI tests.*actual reproduction/i, /Fixer also upgrades third-party dependencies.*updates lockfiles.*comments or type notes/i, /mixed delivery.*Fixer owns non-UI code and execution verification.*Designer owns independent documentation/i, /Designer owns the project’s own release version numbers and workspace version control.*explicit user authorization/i, /UI tests prioritize Designer by default.*when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests.*not reassigned/i]]],
  ]) {
    const section = host.render(lang)
    const visible = readingView(section)
    const guide = textOf(findNode(section, node => node.tag === 'details' && textOf(node.children[0]) === guideTitle))
    assert.doesNotMatch(visible, lead)
    assert.match(guide, lead)
    const dispatch = lang === 'zh'
      ? ['不会自动派发', '满员只推迟受阻任务', '不得凑任务解锁', '可自办', '具体文件或目录', '不代替授权', '仅跑测试、复现或执行验证时不改文件', '失败也报告并停止', '按依赖推进', '同一文件不并写', '仅 Designer 可按授权提交']
      : ['never starts delegation', 'defer only blocked tasks', 'unlock self-work', 'self-handled', 'file or directory scope', 'does not replace authorization', 'do not edit files', 'report and stop even on failure', 'by dependency', 'same file concurrently', 'only Designer may commit as authorized']
    assertIncludesAll(guide, dispatch, `${lang} dispatch`)
    const rows = descendants(section).filter(item => item['aria-expanded'] === false && hasClass(item, 'role-toggle'))
    const roles = descendants(section).filter(item => hasClass(item, 'role'))
    assert.equal(rows.length, 6)
    if (lang === 'zh') assert.deepEqual(rows.map(row => textOf(row.children[0])), ['探索', '观察', '文献检索', '顾问', '设计', '实现'])
    for (const [i, row] of rows.entries()) {
      assert.match(row['aria-description'], purposes[i])
      for (const pattern of [].concat(details[i])) assert.match(row['aria-description'], pattern)
      if (i === 3) assert.doesNotMatch(row['aria-description'], /Explorer/i)
      if (i === 4) assert.doesNotMatch(row['aria-description'], lang === 'zh' ? /手机端|窄屏/ : /mobile|narrow/i)
      assert.doesNotMatch(readingView(roles[i]), purposes[i])
      const target = { closest: () => target, getAttribute: key => row[key] }
      section.onPointerOver({ target })
      host.render(lang)
      assert.equal(textOf(host.find('aside')), row['aria-description'])
    }
    const designer = rows[4]['aria-description']
    const fixer = rows[5]['aria-description']
    assertIncludesAll(designer, lang === 'zh'
      ? ['实现或修改 UI、组件交互与 UI 测试和交互检查', '独立文档', '按用户逐项明确授权负责项目自身发布版本号与工作区版本控制', '只处理职责范围内的授权任务', '不接手非 UI 复现', '提交仅含指定改动，其他操作需另行授权']
      : ['implement or change UI, component interactions, UI tests and interaction checks', 'write or edit independent documentation', 'explicitly authorized by the user for each action', 'Handle only authorized tasks in this role', 'do not take over non-UI reproduction', 'commit includes only the specified changes', 'other operations require separate authorization'], `${lang} Designer role`)
    assert.doesNotMatch(designer, lang === 'zh' ? /仅运行测试|共用只读分工/ : /when only running tests|shared read-only division/i)
    assertIncludesAll(fixer, lang === 'zh'
      ? ['用于修改 UI 之外的代码与业务逻辑', '对应非 UI 测试', '实际复现', '升级第三方依赖与更新锁文件', '注释或类型说明', '混合交付中，Fixer 负责非 UI 代码与执行验证，独立文档由 Designer 负责', '纯分析、诊断按只读路由', '仅处理获授权的职责范围内任务', '项目自身发布版本号与工作区版本控制归 Designer', '须经用户逐项明确授权', '默认 UI 测试优先 Designer', 'Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试', '不转派']
      : ['changes outside the UI, including business logic', 'corresponding non-UI tests', 'actual reproduction', 'upgrades third-party dependencies', 'updates lockfiles', 'comments or type notes', 'mixed delivery, Fixer owns non-UI code and execution verification while Designer owns independent documentation', 'pure analysis and diagnosis follow read-only routing', 'handle only authorized tasks within this role', 'Designer owns the project’s own release version numbers and workspace version control', 'explicit user authorization for each action', 'UI tests prioritize Designer by default', 'when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests', 'not reassigned'], `${lang} Fixer role`)
    assert.doesNotMatch(fixer, lang === 'zh' ? /仅运行测试|共用只读分工/ : /when only running tests|shared read-only division/i)
  }
  assert.equal(host.calls, 0)
  assert.equal(host.writes.length, 0)
})

test('expanded roles separate model changes, safe retries, MCP permissions and prompt-only guidance', t => {
  const host = fixture(t)
  host.render()
  host.expand(0)
  const first = host.render('zh')
  assert.match(textOf(first), /续派.*供应商.*模型.*新建/)
  assert.match(textOf(first), /最多 3.*供应商.*模型.*取消.*不.*重试/)
  assert.match(host.find('select', '外部工具范围')['aria-description'], /MCP.*列表.*网页检索/)
  assert.match(textOf(first), /按既有政策使用只读 MCP/)
  assert.match(textOf(first), /可加载宿主可用的任意技能.*加载技能不授予额外工具或权限/)
  assert.match(textOf(first), /slim_auto_feedback.*核实父会话.*反馈不是结果，不代替最终答复/)
  assert.doesNotMatch(textOf(first), /不使用 MCP|仅最终答复/)
  assert.match(textOf(first), /提示词.*权限/)
  host.render()
  host.click('Fixer · fixer')
  host.render()
  host.expand(4)
  const writing = textOf(host.render())
  assert.match(writing, /write.*Shell.*MCP.*automatic retry/i)
  assert.match(writing, /instructions.*permissions/i)
  host.expand(2)
  const librarian = textOf(host.render())
  assert.match(librarian, /web_search.*web_fetch.*exa_search.*exa_fetch.*platform_search/)
  assert.match(librarian, /read-only MCP under existing policy/i)
  assert.match(librarian, /slim_auto_feedback.*verified parent session/i)
  assert.doesNotMatch(librarian, /no MCP|final-only/i)
  assert.equal(host.writes.length, 0)
})

test('settings explain every specialist, role-level access, prompts and each fallback without mixing them up', async t => {
  const host = fixture(t)
  const rows = descendants(host.render()).filter(node => node['aria-expanded'] === false && hasClass(node, 'role-toggle'))
  assert.equal(rows.length, 6)
  for (const [i, purpose] of [/code/i, /review/i, /read-only.*documentation/i, /advice/i, /design/i, /implement/i].entries()) {
    assert.match(rows[i]['aria-description'], purpose)
  }
  assert.match(host.find('button', 'Librarian · librarian')['aria-description'], /preset/)
  rows[2].onClick()
  host.render()
  await setImmediate()
  host.render()
  const help = name => host.find('label', name).children[1]['aria-description']
  const rendered = host.render()
  assert.match(help('Routing'), /parent.*fixed/i)
  assert.match(help('Reasoning effort'), /default.*inherit.*dynamic.*native/i)
  assert.match(host.find('textarea', 'librarian · Additional instructions')['aria-description'], /8000.*permissions/i)
  assert.match(textOf(rendered), /web_search.*web_fetch.*exa_search.*exa_fetch.*platform_search/)
  assert.match(textOf(rendered), /Same read-only access as a councillor seat.*read-only MCP.*slim_auto_feedback/is)
  assert.match(textOf(rendered), /load any skill available to the host/i)
  assert.doesNotMatch(textOf(rendered), /no MCP|final-only/i)
  assert.match(host.find('select', 'External tools')['aria-description'], /services.*list/i)
  host.choose('External tools', 'selected')
  assert.match(host.find('label', 'Service IDs, one per line', 1).children[1]['aria-description'], /empty.*disable/i)
  host.click('Add fallback · 0/3')
  host.render()
  host.click('Add fallback · 1/3')
  host.render()
  assert.match(host.find('button', 'Move up')['aria-description'], /earlier/)
  assert.ok(findAllNodes(host.render(), node => node.tag === 'button' && textOf(node) === 'Delete'
    && /fallback/.test(node['aria-description'])).length > 0)
  assert.match(host.find('button', 'Add fallback · 2/3')['aria-description'], /three|3/)
  host.render('zh')
  assert.match(host.find('textarea', 'librarian · 附加提示词')['aria-description'], /8000.*权限/)
  assert.match(host.find('select', '外部工具范围')['aria-description'], /全部.*列表/)
  assert.match(textOf(host.render('zh')), /web_search.*exa_search.*platform_search.*五项检索工具/)
  assert.match(textOf(host.render('zh')), /按既有政策使用只读 MCP/)
  assert.match(textOf(host.render('zh')), /slim_auto_feedback/)
  assert.doesNotMatch(textOf(host.render('zh')), /不使用 MCP|仅最终答复/)
  assert.match(help('模型来源'), /跟随.*固定/)
  assert.equal(host.writes.length, 0)
})

test('read-only role guidance lists the forced terminals and keeps write tools unavailable', t => {
  const host = fixture(t)
  const rows = descendants(host.render()).filter(node => node['aria-expanded'] === false && hasClass(node, 'role-toggle'))
  rows[0].onClick()
  host.render()
  const zh = textOf(host.render('zh'))
  assert.match(zh, /只读：可查文件、使用 bash、cmd 和 pwsh 终端.*不可使用写入工具或运行 run_code/)
  assert.doesNotMatch(zh, /不可写入、运行 Shell/)
  const en = textOf(host.render('en'))
  assert.match(en, /Read only: inspect files, use bash, cmd, and pwsh terminals.*No write tools or run_code/)
  assert.doesNotMatch(en, /No writes, shell commands/)
})

test('expanded settings keep disclosure titles out of field labels while preserving counts, help and controls', t => {
  const count = (text, value) => text.split(value).length - 1
  const openReading = node => typeof node !== 'object' ? String(node)
    : node.tag === 'option' || node.hidden ? ''
      : node.children.map(openReading).join(' ')
  const host = fixture(t)
  host.render('en')
  host.expand(0)
  let root = host.render('en')
  const openRole = () => findNode(root, node => hasClass(node, 'role') && hasClass(node, 'is-open'))
  const advanced = (node, name) => descendants(node).find(section => section.tag === 'details'
    && hasClass(section, 'role-advanced') && textOf(section.children[0]) === name)
  let role = openRole()
  let prompt = advanced(role, 'Additional instructions')
  let row = findNode(role, node => hasClass(node, 'setting-line') && hasClass(node, 'prompt-tools'))
  let tools = findNode(row, node => hasClass(node, 'tool-scope-group'))
  assert.equal(row.children.at(-1), tools)
  assert.ok(row.children.indexOf(prompt) < row.children.indexOf(tools))
  assert.equal(count(openReading(prompt), 'Additional instructions'), 1)
  assert.match(openReading(prompt), /0\/8000/)
  assert.match(openReading(prompt), /guidance, not permissions/i)
  const promptField = findNode(prompt, node => node.tag === 'textarea')
  assert.equal(promptField['aria-label'], 'explorer · Additional instructions')
  assert.match(promptField['aria-description'], /8000.*permissions/i)
  assert.equal(promptField.maxLength, 8000)
  host.prompt('explorer', 'Be brief.')
  root = host.render('en')
  role = openRole()
  prompt = advanced(role, 'Additional instructions')
  assert.equal(findNode(prompt, node => node.tag === 'textarea').value, 'Be brief.')
  assert.equal(count(openReading(prompt), 'Additional instructions'), 1)
  assert.match(openReading(prompt), /9\/8000/)

  let toolsField = host.find('select', 'External tools')
  assert.equal(toolsField.value, 'all')
  assert.equal(toolsField.style.width, '5rem')
  assert.match(toolsField['aria-description'], /services.*list/i)
  host.choose('External tools', 'selected')
  root = host.render('en')
  role = openRole()
  assert.equal(findAllNodes(role, node => node.tag === 'details' && hasClass(node, 'role-advanced')
    && textOf(node.children[0]) === 'External tools').length, 0)
  toolsField = findNode(role, node => node.tag === 'select' && node['aria-label'] === 'External tools')
  assert.equal(toolsField.value, 'selected')
  assert.match(openReading(role), /Service IDs, one per line/)
  row = findNode(role, node => hasClass(node, 'setting-line') && hasClass(node, 'prompt-tools'))
  tools = findNode(row, node => hasClass(node, 'tool-scope-group'))
  assert.equal(row.children.at(-1), tools)
  assert.deepEqual(tools.children.map(node => node.className), ['tool-scope', 'tool-scope-ids'])

  host.click('Add fallback · 0/3')
  root = host.render('en')
  const backup = findNode(openRole(), node => hasClass(node, 'backup'))
  assert.equal(findAllNodes(backup, node => hasClass(node, 'prompt-tools') || hasClass(node, 'route-prompt')
    || hasClass(node, 'tool-scope-group')).length, 0, 'fallback route has no prompt or tool scope')
  const routePrompt = findNode(root, node => node.tag === 'details' && hasClass(node, 'route-prompt'))
  assert.equal(count(openReading(routePrompt), 'Additional instructions'), 1)
  assert.match(openReading(routePrompt), /0\/8000/)
  assert.match(findNode(routePrompt, node => node.tag === 'textarea')['aria-description'], /8000.*permissions/i)

  host.tab('other', 'en')
  host.change('Decision method', 'model')
  root = host.render('en')
  const auto = findNode(root, node => node.tag === 'details' && hasClass(node, 'auto-settings'))
  assert.equal(auto.hidden, false)
  const judge = findNode(auto, node => node.tag === 'select' && node['aria-label'] === 'Judge model')
  const failure = findNode(auto, node => node.tag === 'select' && node['aria-label'] === 'If judging fails')
  assert.equal(judge.value, 'model')
  assert.match(judge['aria-description'], /task model.*fixed/i)
  assert.equal(failure.value, 'local')
  assert.match(failure['aria-description'], /local.*default/i)
  const autoReading = openReading(auto)
  assert.equal(count(autoReading, 'Judge model'), 1)
  assert.equal(count(autoReading, 'If judging fails'), 1)
  assert.equal(host.writes.length, 0)
})

test('settings explain role model priorities, Designer documentation and version ownership, and Fixer test ownership in both languages', t => {
  const host = fixture(t)
  for (const [lang, lead, roles, fixerDetail] of [
    ['zh', /模型选择优先级/, [
      /Orchestrator.*综合推理.*任务规划.*指令遵循.*能力优先/,
      /Oracle.*深度推理.*架构分析.*复杂代码理解.*能力优先/,
      /Explorer.*快速阅读.*代码检索.*长上下文.*速度与成本优先/,
      /Librarian.*工具调用.*联网研究.*资料归纳.*性价比优先/,
      /Designer.*前端开发.*视觉审美.*交互设计.*能力优先/,
      /Fixer.*代码生成.*准确执行.*工具调用.*性价比优先/,
      /Observer.*多模态视觉理解.*OCR.*视觉能力优先/,
      /Councillor.*独立分析.*不同模型.*模型多样性优先/,
      /Council.*长文本理解.*逻辑归纳.*分歧分析.*综合能力与成本平衡/,
    ], ['测试分工', '非 UI 测试由 Fixer 负责', '默认 UI 测试优先 Designer', 'Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试', '编写或补充回归测试', '运行相关测试', '精确命令、结果与跳过项', '获准修复时才在范围内处理失败', '无法解决再升级']],
    ['en', /Model priorities/, [
      /Orchestrator.*comprehensive reasoning.*task planning.*instruction following.*capability first/i,
      /Oracle.*deep reasoning.*architecture analysis.*complex code understanding.*capability first/i,
      /Explorer.*fast reading.*code search.*long context.*speed and cost first/i,
      /Librarian.*tool use.*web research.*source synthesis.*cost-performance first/i,
      /Designer.*frontend development.*visual taste.*interaction design.*capability first/i,
      /Fixer.*code generation.*accurate execution.*tool use.*cost-performance first/i,
      /Observer.*multimodal visual understanding.*OCR.*visual capability first/i,
      /Councillor.*independent analysis.*different-model perspectives.*model diversity first/i,
      /Council.*long-context understanding.*logical synthesis.*disagreement analysis.*balance overall capability and cost/i,
    ], ['Testing split', 'Fixer owns non-UI tests', 'UI tests prioritize Designer by default', 'when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests', 'writing or extending regression tests', 'running the relevant checks', 'reporting exact commands, results and skips', 'Address failures within scope only when authorized to fix', 'escalate unresolved issues']],
  ]) {
    const section = host.render(lang)
    const visible = readingView(section)
    const guide = textOf(findNode(section, node => node.tag === 'details' && textOf(node.children[0]) === (lang === 'zh' ? '说明与模型选择' : 'Guidance and model selection')))
    assert.doesNotMatch(visible, lead)
    assert.match(guide, lead)
    for (const pattern of roles) assert.match(guide, pattern)
    const priorities = guide.slice(guide.indexOf(lang === 'zh' ? '模型选择优先级：' : 'Model priorities:'))
    assert.ok(priorities.length > 0, `${lang}: model priorities rendered`)
    assertIncludesAll(priorities, lang === 'zh'
      ? ['Designer 前端开发', 'UI 与组件交互实现及验证', '负责 UI 测试与独立文档', '仅在用户逐项明确授权时负责项目自身发布版本号与工作区版本控制', '能力优先', 'Fixer 代码生成', '负责非 UI 测试的编写与执行', '默认 UI 测试优先 Designer', 'Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试']
      : ['Designer — frontend development', 'UI and component interaction implementation and verification', 'owns UI tests and independent documentation', 'owns the project’s own release version numbers and workspace version control only with the user’s explicit per-action authorization', 'capability first', 'Fixer — code generation', 'owns writing and running non-UI tests', 'UI tests prioritize Designer by default', 'when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests'], `${lang} model priorities`)
    const rows = descendants(section).filter(item => item['aria-expanded'] === false && hasClass(item, 'role-toggle'))
    assert.match(rows[0]['aria-description'], lang === 'zh' ? /快速阅读.*速度与成本优先/ : /fast reading.*speed and cost first/i)
    assert.match(rows[1]['aria-description'], lang === 'zh' ? /多模态视觉理解.*视觉能力优先/ : /multimodal visual understanding.*visual capability first/i)
    host.expand(5)
    const opened = host.render(lang)
    const expanded = textOf(opened)
    assertIncludesAll(expanded, fixerDetail, `${lang} Fixer test detail`)
    const fixerGuides = lang === 'zh'
      ? ['用于修改 UI 之外的代码与业务逻辑', '对应非 UI 测试', '实际复现', '升级第三方依赖与更新锁文件', '注释或类型说明', '混合交付中，Fixer 负责非 UI 代码与执行验证，独立文档由 Designer 负责', '纯分析、诊断按只读路由', '仅处理获授权的职责范围内任务', '项目自身发布版本号与工作区版本控制归 Designer', '须经用户逐项明确授权', '默认 UI 测试优先 Designer', 'Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试', '不转派']
      : ['changes outside the UI, including business logic', 'corresponding non-UI tests', 'actual reproduction', 'upgrades third-party dependencies', 'updates lockfiles', 'comments or type notes', 'mixed delivery, Fixer owns non-UI code and execution verification while Designer owns independent documentation', 'pure analysis and diagnosis follow read-only routing', 'handle only authorized tasks within this role', 'Designer owns the project’s own release version numbers and workspace version control', 'explicit user authorization for each action', 'UI tests prioritize Designer by default', 'when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests', 'not reassigned']
    assertIncludesAll(expanded, fixerGuides, `${lang} Fixer guidance`)
    descendants(opened).find(item => item['aria-expanded'] === true).onClick()
    host.render(lang)
    host.expand(4)
    const designed = textOf(host.render(lang))
    const designerGuides = lang === 'zh'
      ? ['用于实现或修改 UI、组件交互与 UI 测试和交互检查', '独立文档', '按用户逐项明确授权负责项目自身发布版本号与工作区版本控制', '只处理职责范围内的授权任务', '不接手非 UI 复现', '提交仅含指定改动', '其他操作需另行授权']
      : ['implement or change UI, component interactions, UI tests and interaction checks', 'write or edit independent documentation', 'explicitly authorized by the user for each action', 'Handle only authorized tasks in this role', 'do not take over non-UI reproduction', 'commit includes only the specified changes', 'other operations require separate authorization']
    assertIncludesAll(designed, designerGuides, `${lang} Designer guidance`)
    descendants(host.render(lang)).find(item => item['aria-expanded'] === true).onClick()
    host.render(lang)
  }
  assert.equal(host.writes.length, 0)
})

test('librarian guidance distinguishes external research from local materials and dependency work in both languages', t => {
  const host = fixture(t)
  for (const [lang, pattern] of [
    ['zh', /查阅外部官方文档.*本地项目资料.*主代理或 Explorer.*依赖升级与锁文件改动归 Fixer/],
    ['en', /Check external official documentation.*main agent or Explorer.*local project materials.*dependency upgrades.*lockfile changes.*Fixer/i],
  ]) {
    host.render(lang)
    host.expand(2)
    const opened = host.render(lang)
    assert.match(textOf(opened), pattern)
    const expanded = descendants(opened).find(item => item['aria-expanded'] === true)
    assert.ok(expanded)
    expanded.onClick()
    host.render(lang)
  }
  assert.equal(host.writes.length, 0)
})

test('council explains the request before opening, then separates seating, outcomes and synthesis', t => {
  const host = fixture(t)
  for (const [lang, intro, request, seats, outcomes, synthesis] of [
    ['zh', /仅在明确请求时召开/, /slim_auto_council.*\/council.*不是.*命令/, /已启用.*2.*5.*同一.*独立.*只读/,
      /一份.*不.*共识.*没有.*失败/, /独立合成器.*主模型/],
    ['en', /explicit request only/i, /slim_auto_council.*\/council.*not.*command/i, /enabled.*2.*5.*same.*independent.*read-only/i,
      /one.*not.*consensus.*no.*fail/i, /independent synthesizer.*main model/i],
  ]) {
    const root = host.tab('council', lang)
    const council = findNode(root, node => hasClass(node, 'council-settings'))
    assert.match(readingView(root), intro)
    assert.ok(!readingView(root).includes('slim_auto_council'), 'implementation details stay in the disclosure')
    assert.match(findNode(council, node => node.tag === 'h3')['aria-description'], request)
    assert.match(host.find('button', lang === 'zh' ? '只读席位 · alpha' : 'Read-only seat · alpha')['aria-description'], seats)
    assert.match(host.find('h3', lang === 'zh' ? '独立合成模型' : 'Independent synthesizer')['aria-description'], outcomes)
    assert.match(textOf(council), synthesis)
  }
  assert.equal(host.calls, 1)
  assert.equal(host.writes.length, 0)
})

test('council clarifies independent permissions, startup failures and which settings are fixed per meeting', t => {
  const host = fixture(t)
  host.render()
  const report = language => textOf(findNode(host.render(language), node => hasClass(node, 'council-settings')))
  const zh = report('zh')
  assert.doesNotMatch(zh, /须同时开启总开关|默认使用全部已启用席位|等待超时、有席位未启动/)
  assert.match(host.find('button', '启用议会')['aria-description'], /总开关.*议会.*不依赖.*专家/)
  assert.match(host.find('button', '只读席位 · alpha')['aria-description'], /默认.*全部已启用.*bash、cmd、pwsh.*可用.*外部工具范围筛选可加载的外部 MCP 服务.*全局“可信只读服务”并获宿主授权.*可加载宿主可用的任意技能.*slim_auto_feedback.*核实父会话.*不代替最终答复.*不得横向联系其他席位/)
  assert.match(host.find('input', '席位等待上限（毫秒）')['aria-description'], /未启动.*无法核实.*不合成/)
  assert.match(zh, /各席独立作答.*保留每份报告原文和席位归属.*全部选定席位已启动.*结束状态已核实.*至少一份意见有效.*最终合成.*不提前裁决或改代码.*独立合成器只读、不可委派.*主模型模式从首份有效报告起边等边核验.*仅根可委派.*不向在评席位透露/)
  assert.match(zh, /本场按主张和证据复用.*其他席位换种说法.*不重复查同一引用.*只查新主张、新增或矛盾证据及未核实项.*通知或资源不可用.*补核/)
  assert.match(zh, /默认沿用独立合成器配置预核验早到报告.*可能增加模型调用.*只核对已引用来源.*不扩大调查或横向联系席位.*工具与权限见“独立合成模型”说明/)
  assert.doesNotMatch(zh, /只能用宿主的 read/)
  assert.doesNotMatch(zh, /不使用 MCP|仅最终答复|不能使用 MCP/)
  const en = report('en')
  assert.doesNotMatch(en, /Both the main switch|All enabled seats participate|If a seat times out waiting/)
  assert.match(host.find('button', 'Enable council')['aria-description'], /both.*switch.*council.*specialist/i)
  assert.match(host.find('button', 'Read-only seat · alpha')['aria-description'], /enabled.*2 to 5.*read-only file tools and the bash, cmd, and pwsh terminals.*uses? an external-tool range to filter loadable external MCP services.*must still be trusted under the global “Trusted read-only services” and allowed by the host.*any skill available to the host.*slim_auto_feedback.*verified parent session.*no lateral contact with other seats/i)
  assert.match(host.find('input', 'Seat wait limit (ms)')['aria-description'], /never starts.*unverified.*no synthesis/i)
  assert.match(en, /independent synthesizer is read-only and cannot delegate.*main-model mode.*first valid report.*only the root may delegate.*never disclosed to seats under review/i)
  assert.match(en, /within this meeting.*reuse notes by claim and evidence.*do not recheck the same citation.*another seat rephrases.*only new claims, new or conflicting evidence and unverified items.*notifications or resources are unavailable.*outstanding checks/i)
  assert.match(en, /each original report.*attributed to its seat.*one final synthesis.*every selected seat.*started.*all outcomes.*confirmed.*at least one opinion is valid.*do not pre-judge or edit code/i)
  assert.match(en, /early checks reuse the independent synthesizer settings.*may add model calls.*checks only already-cited sources.*no expanded investigation or lateral contact.*Independent synthesizer/i)
  assert.match(en, /loading a skill grants no extra tools or permissions/i)
  assert.doesNotMatch(en, /no MCP|final-only/i)
  assert.doesNotMatch(en, /only the host’s read/i)
  const limits = [
    ['zh', '独立合成模型', /查找或核对失败.*工具不可用.*未核实/, /可用 bash、cmd、pwsh 终端只读核对引用.*不可运行测试、使用写入工具.*LSP.*发送普通消息.*调用代理工具或再委派.*slim_auto_feedback 仅用于向核实父会话反馈.*不得横向联系其他席位/,
      /核对引用不代表执行过命令或测试/, /可用宿主的 read、grep、glob.*只读批量包装器 slim_auto_read.*查找并核对已引用来源.*宿主和模型支持时.*也可读取图片、音频、视频.*并加载宿主可用的任意技能.*office 技能仍是读取 PDF、Office 文件的前提.*可用.*外部工具范围筛选可加载的外部 MCP 服务.*全局“可信只读服务”并获宿主授权.*slim_auto_feedback.*查找与核对仅限已引用来源，不扩大调查范围.*未核实/],
    ['en', 'Independent synthesizer', /lookup or check fails.*tool is unavailable.*unverified/i, /can use bash, cmd, and pwsh terminals for read-only citation checks.*cannot run tests, use write tools.*LSP.*send ordinary messages.*call agent tools or delegate.*slim_auto_feedback is only for reporting to the verified parent session.*never for lateral contact with other seats/i,
      /citation check does not show that a command or test ran/i, /can use the host’s read, grep, and glob tools.*plugin-provided read-only batching wrapper slim_auto_read.*find and check already-cited sources.*host and model support.*can also read images, audio, and video.*load any skill available to the host.*the office skill is still required before reading PDF and Office files.*uses? an external-tool range to filter loadable external MCP services.*must still be trusted under the global “Trusted read-only services” and allowed by the host.*slim_auto_feedback.*limited to already-cited sources.*no expanded investigation and no lateral contact with other seats.*unverified/i],
  ]
  for (const [lang, label, unverified, restricted, noRunClaim, help] of limits) {
    host.render(lang)
    const note = textOf(host.find('fieldset', label))
    assert.match(note, unverified)
    assert.match(note, restricted)
    assert.doesNotMatch(note, lang === 'zh' ? /使用 MCP 或 LSP|不使用 MCP|仅最终答复/ : /use MCP or LSP|no MCP|final-only/i)
    assert.match(note, noRunClaim)
    const description = host.find('h3', label)['aria-description']
    assert.match(description, help)
    assert.doesNotMatch(description, lang === 'zh' ? /只能用宿主的 read/ : /only the host’s read/i)
  }
  host.useMain(true)
  for (const [lang, label] of limits) {
    host.render(lang)
    assert.throws(() => host.find('fieldset', label), /missing fieldset/)
  }
  assert.equal(host.calls, 0)
  assert.equal(host.writes.length, 0)
})

test('every role shows an inline MCP scope control and saving preserves service lists', async t => {
  const config = defaultConfig()
  Object.assign(config.schemes[0].specialists.explorer, { externalTools: ['docs'] })
  Object.assign(config.schemes[0].specialists.designer, { externalTools: ['design'] })
  Object.assign(config.schemes[0].specialists.fixer, { externalTools: ['build'] })
  Object.assign(config.schemes[0].specialists.observer, { externalTools: ['obs'] })
  Object.assign(config.schemes[0].specialists.librarian, { externalTools: ['docs', 'archive'] })
  const host = fixture(t, config)
  const open = (language, role) => {
    const root = host.render(language)
    const toggle = descendants(root).filter(node => hasClass(node, 'role-toggle'))[roleOrder.indexOf(role)]
    if (toggle['aria-expanded'] !== true) toggle.onClick()
    return host.render(language)
  }
  const copy = {
    zh: {
      skills: /可加载宿主可用的任意技能.*加载技能不授予额外工具或权限/,
      mcp: /按既有政策使用只读 MCP/,
      feedback: /slim_auto_feedback.*核实父会话.*反馈不是结果，不代替最终答复/,
      forbidden: /不使用 MCP|仅最终答复/,
      role: { explorer: /只读权限同议员席位/, librarian: /在议员席位只读权限上增加五项检索工具/ },
      five: /web_search.*web_fetch.*exa_search.*exa_fetch.*platform_search.*五项检索工具/,
    },
    en: {
      skills: /load any skill available to the host.*loading a skill grants no extra tools or permissions/i,
      mcp: /read-only MCP under existing policy/i,
      feedback: /slim_auto_feedback.*verified parent session.*reports are not results and never replace the final answer/i,
      forbidden: /no MCP|final-only/i,
      role: { explorer: /same read-only permissions as a councillor seat/i, librarian: /councillor read-only permissions plus five search tools/i },
      five: /web_search.*web_fetch.*exa_search.*exa_fetch.*platform_search/,
    },
  }
  const expectedTools = { explorer: ['docs'], oracle: null, designer: ['design'], fixer: ['build'],
    observer: ['obs'], librarian: ['docs', 'archive'] }
  for (const language of ['zh', 'en']) {
    const label = language === 'zh' ? '外部工具范围' : 'External tools'
    for (const role of specialists) {
      const root = open(language, role)
      const roleNode = findNode(root, node => hasClass(node, 'role') && hasClass(node, 'is-open'))
      const text = textOf(roleNode)
      const summaries = findAllNodes(roleNode, node => node.tag === 'summary' && textOf(node) === label)
      const tools = findAllNodes(roleNode, node => node.tag === 'select' && node['aria-label'] === label)
      const textareas = findAllNodes(roleNode, node => node.tag === 'textarea')
      assert.equal(summaries.length, 0, role)
      assert.equal(tools.length, 1, role)
      assert.ok(!tools[0].disabled)
      assert.equal(tools[0].style.width, '5rem')
      assert.equal(tools[0].value, expectedTools[role] ? 'selected' : 'all')
      const idLabels = findAllNodes(roleNode, node => hasClass(node, 'tool-scope-ids'))
      if (expectedTools[role]) {
        assert.equal(idLabels.length, 1, role)
        assert.equal(findNode(idLabels[0], node => node.tag === 'textarea').value, expectedTools[role].join('\n'))
      } else {
        assert.equal(idLabels.length, 0, role)
        assert.equal(textareas.length, 1, role)
      }
      if (role === 'designer' || role === 'fixer') continue
      assert.match(text, copy[language].skills)
      assert.match(text, copy[language].mcp)
      assert.match(text, copy[language].feedback)
      assert.doesNotMatch(text, copy[language].forbidden)
      if (copy[language].role[role]) assert.match(text, copy[language].role[role])
      if (role === 'librarian') assert.match(text, copy[language].five)
    }
  }
  open('en', 'designer')
  host.choose('External tools', 'all')
  open('en', 'fixer')
  const fixer = findNode(host.render('en'), node => hasClass(node, 'role') && hasClass(node, 'is-open'))
  findNode(findNode(fixer, node => hasClass(node, 'tool-scope-ids')), node => node.tag === 'textarea')
    .onChange({ target: { value: 'build\nlint\n' } })
  host.render()
  for (const role of ['designer', 'fixer']) {
    open('en', role)
    host.prompt(role, 'Keep changes small.')
  }
  open('en', 'explorer')
  host.prompt('explorer', 'Trace calls.')
  open('en', 'librarian')
  host.prompt('librarian', 'Cite primary docs.')
  await host.click('Save changes')
  const saved = active(host.snapshot.value).specialists
  assert.equal(saved.explorer.prompt, 'Trace calls.')
  assert.equal(saved.librarian.prompt, 'Cite primary docs.')
  assert.deepEqual(saved.explorer.externalTools, ['docs'])
  assert.equal(saved.oracle.externalTools, 'all')
  assert.equal(saved.designer.externalTools, 'all')
  assert.deepEqual(saved.fixer.externalTools, ['build', 'lint'])
  assert.deepEqual(saved.observer.externalTools, ['obs'])
  assert.deepEqual(saved.librarian.externalTools, ['docs', 'archive'])
  assert.equal(host.writes.length, 1)
})

test('settings describe read-only council seats and explain why independent controls are hidden', t => {
  const host = fixture(t)
  host.render()
  assert.match(host.find('h3', 'Council')['aria-description'], /explicit.*start/i)
  assert.match(host.find('button', 'Enable council')['aria-description'], /next meeting/i)
  for (const id of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
    assert.match(host.find('button', `Read-only seat · ${id}`)['aria-description'], /read-only.*2.*5/i)
  }
  const mainMode = host.find('input', 'Synthesize with the main model')
  const independent = host.find('input', 'Independent synthesizer')
  assert.equal(independent.checked, true)
  assert.match(independent['aria-description'], /without calling the main model/i)
  assert.match(mainMode['aria-description'], /main model.*independent.*keep/i)
  assert.match(mainMode['aria-description'], /delegat.*check/i)
  mainMode.onChange({ target: { checked: true } })
  const english = textOf(host.render())
  assert.match(english, /background job sends confirmed reports to this session.*main-model mode.*first valid report.*only the root may delegate.*independent synthesizer is read-only and cannot delegate, run tests, or edit code.*never disclosed to seats under review.*pre-judging or code editing/i)
  assertIncludesAll(mainMode['aria-description'], ['first valid report', 'only the root (main model) may delegate', 'matching read-only specialist for pure checks (including UI visual review), analysis and diagnosis', 'Fixer for authorized reproduction and non-UI tests', 'prioritize Designer for UI tests', 'independent synthesizer is off but keeps its settings', 'uses its current effort at synthesis'], 'main-model synthesis English')
  assert.match(english, /main model.*review.*evidence.*decid/i)
  assert.match(english, /Native and PTC.*background.*job ID is not a result.*yield for notifications without blocking or polling.*job_output.*job_kill/i)
  assert.match(english, /Overall council wait limit.*default 99999.*stops only the council/)
  assert.match(english, /uses its current effort at synthesis.*previously saved.*retained but has no effect/i)
  assert.doesNotMatch(english, /restored after synthesis/i)
  const chinese = textOf(host.render('zh'))
  assert.match(chinese, /后台任务将已确认完成的报告送至本会话.*首份有效报告.*边等边核验.*仅根可委派.*分工见“由主模型合成”.*独立合成器只读、不可委派.*不能运行测试或改代码.*不向在评席位透露.*不提前裁决或改代码/)
  assert.match(chinese, /主模型.*审查证据.*裁决/)
  assert.match(chinese, /原生和 PTC.*后台.*任务 ID 不是结果.*让出本轮等待通知.*不阻塞或轮询.*job_output.*job_kill/)
  assert.match(chinese, /整场议会.*默认 99999.*只停止议会/)
  assert.match(chinese, /沿用合成时的推理强度.*以前保存.*保留.*不影响后台议会/)
  assert.doesNotMatch(chinese, /合成后.*恢复/)
  assert.match(host.find('input', '由主模型合成')['aria-description'], /首份有效报告.*边等边核验.*仅根（主模型）可委派.*纯查证（含界面视觉审查）、分析和诊断用匹配的只读专家.*获准的复现和非 UI 测试用 Fixer.*UI 测试优先用 Designer.*不向在评席位透露.*不提前裁决或改代码.*独立合成器.*保留.*沿用合成时的推理强度/)
  assert.throws(() => host.find('label', '主模型合成强度'), /missing label/)
  assert.throws(() => host.find('select', '独立合成模型 · 模型来源'), /missing select/)
  assert.throws(() => host.find('textarea', '独立合成模型 · 附加提示词'), /missing textarea/)
  const wait = host.find('input', '最大等待（分钟）')
  assert.equal(wait.value, 99999)
  assert.match(wait['aria-description'], /1–99999 分钟，默认 99999.*只停止议会/)
  host.click('启用议会')
  host.render('zh')
  assert.match(host.find('button', '只读席位 · alpha')['aria-description'], /启用议会/)
  assert.match(host.find('select', 'alpha · 模型来源')['aria-description'], /启用议会/)
  assert.equal(host.writes.length, 0)
})

test('settings cover every field and option, including unavailable and disabled choices, without stale help', async t => {
  const window = new EventTarget()
  const config = defaultConfig()
  const fixed = { provider: 'p', model: 'a' }
  config.auto = { mode: 'model', judgeModel: fixed }
  config.council = { seats: { alpha: { model: fixed } }, synthesizer: { model: fixed } }
  Object.assign(config.schemes[0].specialists.explorer, { model: fixed, effort: 'removed', externalTools: ['private'],
    fallbacks: ['a', 'b', 'plain'].map(model => ({ provider: 'p', model, effort: 'default' })) })
  const host = fixture(t, config, { window })
  host.render()
  host.expand(0)
  await setImmediate()
  host.render()
  host.click('Duplicate')
  for (const language of ['zh', 'en']) {
    const root = host.render(language)
    const fields = descendants(root).filter(node => ['input', 'button', 'textarea', 'select', 'summary', 'option'].includes(node.tag))
    for (const field of fields) {
      const help = field.tag === 'option' ? field.title : field['aria-description']
      assert.ok(help && help.length > 8, `${field.tag}: ${field['aria-label'] || textOf(field)}`)
      assert.doesNotMatch(help, /private|undefined|removed/)
      assert.ok(!textOf(field).includes(help))
    }
  }
  const root = host.render()
  const target = host.find('button', 'Add fallback · 3/3')
  assert.ok(target.disabled)
  root.onPointerOver({ target: { closest: () => ({ getAttribute: key => target[key] }) } })
  host.render()
  assert.match(textOf(host.find('aside')), /All 3 fallback/)
  host.events.get('connection/reset')()
  host.render()
  const escape = new Event('keydown', { cancelable: true })
  window.dispatchEvent(Object.assign(escape, { key: 'Escape' }))
  assert.equal(escape.defaultPrevented, false, 'unavailable sections must immediately release Escape')
  assert.equal(host.writes.length, 0)
})

test('disabled settings explain how to make them available, and hovered options can offer more detail', t => {
  const host = fixture(t)
  const root = host.render()
  const save = host.find('button', 'Save changes')
  assert.equal(save.disabled, true)
  assert.match(save['aria-description'], /change.*before saving.*next/i)
  const timeout = host.find('label', 'Timeout (ms)').children[1]
  assert.match(timeout['aria-description'], /wait.*local rules/i)
  const failure = host.find('select', 'If judging fails')
  assert.match(failure['aria-description'], /fallback.*local rules/i)
  const strategy = host.find('label', 'Strategy').children[1]
  const option = strategy.children.find(entry => entry.value === 'aggressive')
  const item = { tagName: 'OPTION', closest: () => item, getAttribute: key => option[key] }
  root.onPointerOver({ target: item })
  host.render()
  assert.equal(textOf(host.find('aside')), option.title)
  host.push({ writable: false })
  host.render()
  assert.match(host.find('button', 'Save changes')['aria-description'], /read-only/i)
})

test('refusal and transport failure retain draft; external revision prevents overwrite', async t => {
  const host = fixture(t)
  host.render()
  host.click('Enable delegation')
  for (const reject of [() => false, () => { throw new Error('private') }]) {
    host.reject = reject
    host.render()
    await host.click('Save changes')
    assert.equal(host.page().notice, 'failed')
    assert.equal(host.page().config.enabled, false)
    assert.equal(host.snapshot.value.enabled, true)
  }
  host.push({ revision: 4 })
  host.render()
  assert.ok(host.page().conflict)
  await host.find('button', 'Save changes').onClick()
  assert.equal(host.writes.length, 2)
  host.click('Discard')
  assert.equal(host.page().revision, 4)
  assert.equal(host.page().config.enabled, true)
  host.push({ writable: false })
  host.render()
  assert.equal(host.find('fieldset').disabled, true)
})

test('preset copy, fixed model, effort revalidation, fallback limit and tool scope', async t => {
  const host = fixture(t)
  host.render()
  const [preset, create, copy] = host.group('preset-controls')
  assert.equal(preset, host.find('label', 'Active preset'))
  assert.equal(preset.className, 'preset-select')
  assert.equal(create, host.find('button', 'New'))
  assert.equal(copy, host.find('button', 'Duplicate'))
  host.click('Duplicate')
  host.render()
  host.click('Rename')
  host.render()
  host.change('New name', 'Build')
  host.click('Save name')
  host.render()
  host.expand(0)
  host.render()
  await setImmediate()
  host.render()
  host.change('Routing', 'fixed')
  host.change('Provider', 'p')
  host.change('Model', 'a')
  const [effort, temperature, proxy] = host.group('request-fields')
  assert.equal(effort.children[1], host.find('select', 'explorer · Reasoning effort'))
  assert.equal(temperature.children[1], host.find('input', 'explorer · Temperature'))
  assert.equal(proxy.children[1], host.find('span', 'Proxy · Host network policy'))
  assert.match(proxy.children[1]['aria-description'], /not been verified on the tested host/)
  assert.match(proxy.children[1]['aria-description'], /follows the host network policy, which does not mean a direct connection/)
  assert.match(proxy.children[1]['aria-description'], /may vary across DSH versions/)
  host.change('Reasoning effort', 'high')
  host.change('Model', 'b')
  assert.equal(host.page().issues[0].reason, 'unsupported')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.change('Reasoning effort', 'low')
  host.choose('External tools', 'selected')
  host.change('Service IDs, one per line', 'docs\ndocs\n', 1)
  for (let i = 0; i < 3; i++) {
    host.click(`Add fallback · ${i}/3`)
    host.render()
    host.change('Provider', i === 2 ? 'q' : 'p', i + 1)
    host.change('Model', ['a', 'plain', 'c'][i], i + 1)
  }
  assert.equal(host.find('button', 'Add fallback · 3/3').disabled, true)
  assert.equal(host.page().issues.length, 0)
  host.change('Provider', 'p', 3)
  host.change('Model', 'b', 3)
  assert.equal(host.page().issues.length, 0)
  host.change('Reasoning effort', 'low', 3)
  assert.equal(host.page().issues[0].reason, 'duplicateFallback')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.change('Provider', 'q', 3)
  host.change('Model', 'c', 3)
  host.change('Reasoning effort', 'default', 3)
  await host.click('Save changes')
  const [original, edited] = host.snapshot.value.schemes
  assert.equal(original.specialists.explorer.model, 'inherit')
  assert.equal(edited.name, 'Build')
  assert.deepEqual(edited.specialists.explorer.externalTools, ['docs'])
  assert.equal(edited.specialists.explorer.effort, 'low')
  assert.equal(edited.specialists.explorer.fallbacks.length, 3)
  assert.equal(host.calls, 1)
})

test('fallback duplicates include temperature, treating blank as the provider default', async t => {
  const config = defaultConfig()
  const role = config.schemes[0].specialists.explorer
  role.model = { provider: 'p', model: 'a', temperature: 0.2 }
  role.fallbacks = [{ provider: 'p', model: 'a', effort: 'default' }]
  const host = fixture(t, config)
  host.render()
  host.expand(0)
  host.render()
  await setImmediate()
  host.render()
  host.change('Temperature', '')
  assert.equal(host.page().issues[0].reason, 'duplicateFallback')
  host.change('Temperature', '0.2')
  host.change('Temperature', '0.2', 1)
  assert.equal(host.page().issues[0].reason, 'duplicateFallback')
  host.change('Temperature', '0.7', 1)
  await host.click('Save changes')
  const saved = host.snapshot.value.schemes[0].specialists.explorer
  assert.deepEqual([saved.model.temperature, saved.fallbacks[0].temperature], [0.2, 0.7])
})

test('model directory retry and host reset reject stale responses, including pending writes', async t => {
  const config = defaultConfig()
  config.schemes[0].specialists.fixer.model = { provider: 'p', model: 'gone' }
  const host = fixture(t, config)
  assert.equal(host.calls, 0)
  host.catalog = async () => ({ ok: false })
  host.render()
  host.click('Duplicate')
  const loading = host.render()
  assert.equal(host.page().catalog.status, 'loading')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  assert.equal(findAllNodes(loading, node => node.role === 'alert').length, 0)
  assert.doesNotMatch(textOf(findNode(loading, node => node.role === 'tablist')), /!\d/)
  host.click('Discard')
  await setImmediate()
  assert.equal(host.page().catalog.status, 'error')
  const failedView = host.render()
  const alert = findNode(failedView, node => node.role === 'alert' && /Could not load models/.test(textOf(node)))
  const alertRow = findNode(failedView, node => hasClass(node, 'row') && node.children.includes(alert))
  assert.ok(findNode(alertRow, node => node.tag === 'button' && textOf(node) === 'Refresh models'),
    'a failed catalog keeps a retry button beside the error')
  host.catalog = async () => catalog
  await host.click('Refresh models')
  assert.equal(host.page().issues[0].reason, 'missing')
  host.render()
  host.click('Fixer · fixer')
  host.render()
  let write, pull
  host.reject = () => new Promise(resolve => { write = resolve })
  host.catalog = () => new Promise(resolve => { pull = resolve })
  const save = host.click('Save changes')
  const load = host.click('Refresh models')
  host.events.get('connection/reset')()
  assert.equal(host.page().status, 'loading')
  host.push({ revision: 0, value: defaultConfig() })
  write(true)
  pull(catalog)
  await Promise.all([save, load])
  assert.equal(host.page().notice, 'reset')
  assert.equal(host.page().catalog.status, 'idle')
  assert.equal(host.page().dirty, false)
  assert.equal(host.page().config.schemes[0].specialists.fixer.model, 'inherit')
})

test('settings backup includes the current draft and restore validates before replacing it', async t => {
  const prompts = []
  let accept = false
  const { host, blobs, downloads, revoked } = backupFixture(t, defaultConfig(), {
    window: { confirm(message) { prompts.push(message); return accept } },
  })
  host.render()
  host.change('Main model effort', 'dynamic')
  assert.equal(host.page().dirty, true)
  host.click('Back up settings')
  assert.equal(blobs.length, 1)
  assert.equal(downloads[0].download, 'dsh-auto-slim-settings.json')
  const exported = JSON.parse(await blobs[0].text())
  assert.deepEqual([exported.format, exported.version], ['dsh-auto-slim-settings', 1])
  assert.equal(exported.config.schemes[0].mainEffort, 'dynamic')
  assert.equal(exported.config.schemes[0].specialists.explorer.externalTools, 'all')
  assert.equal(host.writes.length, 0)

  const restoredConfig = structuredClone(exported.config)
  restoredConfig.schemes[0].name = 'Restored'
  const before = host.page().config
  const promptsBefore = prompts.length
  const errors = () => findAllNodes(host.render(), node => node.role === 'alert').map(textOf)
  for (const file of [
    { size: 1, text: async () => '{' },
    { size: 1, text: async () => JSON.stringify({ format: 'other', version: 1, config: restoredConfig }) },
    { size: 1, text: async () => JSON.stringify({ format: 'dsh-auto-slim-settings', version: 2, config: restoredConfig }) },
    { size: 1, text: async () => JSON.stringify({ format: 'dsh-auto-slim-settings', version: 1,
      config: { ...restoredConfig, schemes: [{ id: 'same' }, { id: 'same' }] } }) },
    { size: 4 * 1024 * 1024 + 1, text: async () => JSON.stringify({ format: 'dsh-auto-slim-settings', version: 1, config: restoredConfig }) },
  ]) {
    const target = { files: [file], value: 'backup.json' }
    await host.find('input', 'Restore from JSON').onChange({ target })
    assert.equal(target.value, '')
    assert.ok(errors().some(text => /Could not restore the backup|settings backup exceeds 4 MiB/.test(text)))
    assert.equal(host.page().config, before)
    assert.equal(host.page().dirty, true)
    assert.equal(host.writes.length, 0)
  }
  assert.equal(prompts.length, promptsBefore)

  const validFile = { size: 1, text: async () => JSON.stringify({ format: 'dsh-auto-slim-settings', version: 1, config: restoredConfig }) }
  const restore = () => host.find('input', 'Restore from JSON').onChange({ target: { files: [validFile], value: 'backup.json' } })
  const previous = errors()
  await restore()
  assert.equal(prompts.length, promptsBefore + 1)
  assert.deepEqual(errors(), previous)
  assert.equal(host.page().config, before)
  assert.equal(host.page().dirty, true)
  assert.equal(host.writes.length, 0)

  accept = true
  await restore()
  const restored = host.render()
  assert.deepEqual(errors(), [])
  assert.equal(prompts.length, promptsBefore + 2)
  assert.match(prompts.at(-1), /overwrite.*unsaved draft/i)
  assert.equal(host.scheme().name, 'Restored')
  assert.equal(host.page().dirty, true)
  assert.equal(host.writes.length, 0)
  assert.match(readingView(findNode(restored, node => node.tag === 'footer')), /Backup loaded into the draft.*Save changes to apply/)
  await host.click('Save changes')
  assert.equal(host.snapshot.value.schemes[0].name, 'Restored')
  assert.equal(host.page().dirty, false)
  assert.equal(host.writes.length, 1)

  host.push({ writable: false })
  host.render()
  assert.equal(host.find('button', 'Back up settings').disabled, true)
  assert.equal(host.find('button', 'Restore from JSON').disabled, true)
  host.push({ writable: true })
  host.render()
  host.change('Main model effort', 'default')
  host.push({ revision: host.snapshot.revision + 1 })
  host.render()
  assert.equal(host.page().conflict, true)
  assert.equal(host.find('button', 'Back up settings').disabled, true)
  assert.equal(host.find('button', 'Restore from JSON').disabled, true)
  await setImmediate()
  assert.deepEqual(revoked, ['blob:settings'])
})

test('backup refuses invalid drafts with bilingual alerts while valid unsaved drafts export', async t => {
  const { host, blobs, downloads } = backupFixture(t, configWithSlimRead())
  host.render('en')
  host.change('Max requests per call', '9')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.click('Back up settings')
  assert.equal(blobs.length, 0)
  assert.equal(downloads.length, 0)
  assert.ok(findAllNodes(host.render('en'), node => node.role === 'alert').map(textOf)
    .some(text => /cannot be restored as a backup.*nothing was downloaded/i.test(text)))
  host.render('zh')
  host.click('备份设置')
  assert.equal(blobs.length, 0)
  assert.ok(findAllNodes(host.render('zh'), node => node.role === 'alert').map(textOf)
    .some(text => /无法作为备份恢复.*未下载/.test(text)))
  host.render('en')
  host.change('Max requests per call', '5')
  host.click('Back up settings')
  assert.equal(blobs.length, 1)
  assert.equal(downloads.length, 1)
  const exported = JSON.parse(await blobs[0].text())
  assert.equal(exported.config.schemes[0].slimAutoReadMaxRequests, 5)
  assert.equal(host.writes.length, 0)
})

test('backup accepts restorable drafts while the catalog loads or a configured model is missing', async t => {
  for (const loading of [true, false]) {
    const config = defaultConfig()
    config.schemes[0].specialists.fixer.model = { provider: 'p', model: 'gone' }
    const { host, blobs, downloads } = backupFixture(t, config)
    if (loading) host.catalog = () => new Promise(() => {})
    host.render('en')
    if (!loading) await setImmediate()
    host.render('en')
    assert.ok(host.page().issues.some(issue => issue.reason === (loading ? 'catalogLoading' : 'missing')),
      JSON.stringify(host.page().issues))
    host.click('Back up settings')
    assert.equal(blobs.length, 1)
    assert.equal(downloads.length, 1)
    const text = await blobs[0].text()
    const exported = JSON.parse(text)
    assert.deepEqual(exported.config.schemes[0].specialists.fixer.model, { provider: 'p', model: 'gone' })
    await host.find('input', 'Restore from JSON').onChange({
      target: { files: [{ size: blobs[0].size, text: async () => text }], value: 'backup.json' },
    })
    host.render('en')
    assert.equal(host.page().dirty, true)
    assert.equal(host.page().notice, 'restored')
    assert.equal(host.page().config.schemes[0].specialists.fixer.model.provider, 'p')
    assert.equal(host.page().config.schemes[0].specialists.fixer.model.model, 'gone')
    assert.equal(findAllNodes(host.render('en'), node => node.role === 'alert').map(textOf)
      .some(value => /Could not restore/.test(value)), false)
  }
})

test('backup enforces the 4 MiB byte limit, allows exactly 4 MiB, and reports oversize bilingually', async t => {
  const limit = 4 * 1024 * 1024
  const serialized = value => `${JSON.stringify({ format: 'dsh-auto-slim-settings', version: 1, config: value }, null, 2)}\n`
  const sizeOf = value => new Blob([serialized(value)]).size
  const config = defaultConfig()
  config.schemes[0].name = '中文方案'
  const exact = backupFixture(t, config)
  exact.host.render('en')
  const shown = structuredClone(exact.host.page().config)
  const padding = (shown.schemes[0].future = { pad: 'a'.repeat(limit) })
  padding.pad = padding.pad.slice(0, padding.pad.length - (sizeOf(shown) - limit))
  assert.equal(sizeOf(shown), limit)
  exact.host.push({ value: shown })
  exact.host.render('en')
  assert.equal(exact.host.page().issues.length, 0)
  assert.equal(sizeOf(exact.host.page().config), limit)
  exact.host.click('Back up settings')
  assert.equal(exact.blobs.length, 1)
  assert.equal(exact.downloads.length, 1)
  assert.equal(exact.blobs[0].size, limit)
  const exactText = await exact.blobs[0].text()
  await exact.host.find('input', 'Restore from JSON').onChange({
    target: { files: [{ size: limit, text: async () => exactText }], value: 'backup.json' },
  })
  exact.host.render('en')
  assert.equal(exact.host.page().dirty, true)
  assert.equal(findAllNodes(exact.host.render('en'), node => node.role === 'alert').length, 0)
  await setImmediate()
  assert.deepEqual(exact.revoked, ['blob:settings'])

  const oversized = structuredClone(shown)
  oversized.schemes[0].future.pad += 'a'
  assert.equal(sizeOf(oversized), limit + 1)
  const big = backupFixture(t, oversized)
  big.host.render('en')
  assert.equal(big.host.page().issues.length, 0)
  assert.equal(sizeOf(big.host.page().config), limit + 1)
  big.host.click('Back up settings')
  assert.equal(big.blobs.length, 0)
  assert.equal(big.downloads.length, 0)
  assert.ok(findAllNodes(big.host.render('en'), node => node.role === 'alert').map(textOf)
    .some(text => /exceeds 4 MiB.*not downloaded/i.test(text)))
  big.host.render('zh')
  big.host.click('备份设置')
  assert.equal(big.blobs.length, 0)
  assert.equal(big.downloads.length, 0)
  assert.ok(findAllNodes(big.host.render('zh'), node => node.role === 'alert').map(textOf)
    .some(text => /超过 4 MiB.*未下载/.test(text)))
  await big.host.find('input', '从 JSON 恢复').onChange({
    target: { files: [{ size: limit + 1, text: async () => { throw new Error('oversized file should not be read') } }], value: 'backup.json' },
  })
  assert.ok(findAllNodes(big.host.render('zh'), node => node.role === 'alert').map(textOf)
    .some(text => /超过 4 MiB.*未恢复/.test(text)))
})

test('legacy judge strings keep their runtime meaning and are not rewritten by unrelated edits', async t => {
  for (const judgeModel of [' MODEL ', '  ', 'fast', ' p/org/a ']) {
    const host = fixture(t, { ...defaultConfig(), auto: { mode: 'model', judgeModel } })
    host.catalog = async () => ({ ok: true, value: { groups: [{ id: 'p', models: [{ id: 'org/a' }] }] } })
    host.render()
    await setImmediate()
    const view = host.render()
    const selected = host.find('select', 'Judge model').value
    if (judgeModel === 'fast') assert.match(textOf(view), /Task provider · fast/)
    else if (judgeModel.includes('/')) {
      assert.equal(selected, 'fixed')
      assert.equal(host.find('label', 'Provider').children[1].value, 'p')
      assert.equal(host.find('label', 'Model').children[1].value, 'org/a')
    } else assert.equal(selected, 'model')
    host.change('Timeout (ms)', '6000')
    await host.click('Save changes')
    assert.equal(active(host.snapshot.value).auto.judgeModel, judgeModel)
    if (judgeModel.includes('/')) {
      host.render()
      host.change('Temperature', '0')
      await host.click('Save changes')
      assert.deepEqual(active(host.snapshot.value).auto.judgeModel, { provider: 'p', model: 'org/a', temperature: 0 })
    }
  }
  const invalid = fixture(t, { ...defaultConfig(), auto: { mode: 'model', judgeModel: 'p/' } })
  invalid.render()
  assert.equal(invalid.page().issues[0].reason, 'incomplete')
})

test('main effort distinguishes host, dynamic and native Auto; judge route and timeout are validated', async t => {
  const host = fixture(t)
  host.render()
  const main = () => host.find('label', 'Main model effort').children[1]
  assert.equal(main().value, 'follow')
  assert.match(readingView(host.render()), /Balanced · Follow host \(no override\)/)
  main().onFocus()
  await setImmediate()
  host.render()
  assert.deepEqual(main().children.map(o => o.value), ['follow', 'default', 'dynamic', 'high', 'auto', 'low'])
  assert.equal(main().children.find(o => o.value === 'auto').children[0], 'Model native · auto')
  host.change('Main model effort', 'dynamic')
  host.change('Decision method', 'model')
  assert.equal(host.scheme().auto.judgeModel, 'model')
  host.choose('Judge model', 'fixed')
  assert.equal(host.page().issues[0].reason, 'incomplete')
  host.change('Provider', 'p')
  host.change('Model', 'missing')
  assert.equal(host.page().issues[0].reason, 'missing')
  host.change('Model', 'a')
  const [temperature, proxy, timeout] = host.group('judge-fields')
  assert.equal(temperature.children[1], host.find('input', 'Judge model · Temperature'))
  assert.equal(proxy.children[1], host.find('span', 'Proxy · Host network policy'))
  assert.match(proxy.children[1]['aria-description'], /not been verified on the tested host/)
  assert.equal(timeout.children[0], 'Timeout (ms)')
  host.find('input', 'Judge model · Temperature').onChange({ target: { value: '3' } })
  host.render()
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.find('input', 'Judge model · Temperature').onChange({ target: { value: '0' } })
  host.render()
  host.choose('If judging fails', 'default')
  for (const invalid of ['99', '60001', '500.5', '']) {
    host.change('Timeout (ms)', invalid)
    assert.equal(host.find('button', 'Save changes').disabled, true)
  }
  host.change('Timeout (ms)', '60000')
  await host.click('Save changes')
  assert.equal(host.scheme().mainEffort, 'dynamic')
  assert.ok(host.writes[0].ops.every(op => op.path[0] !== 'mainEffort'), 'implicit defaults should not create overrides')
  assert.deepEqual(active(host.snapshot.value).auto, { trigger: 'adaptive', mode: 'model', judgeModel: { provider: 'p', model: 'a', temperature: 0 }, timeoutMs: 60000, failure: 'default', taskCard: false })
  host.render()
  host.change('Main model effort', 'auto')
  host.expand(0)
  host.render()
  host.change('Reasoning effort', 'dynamic')
  await host.click('Save changes')
  assert.equal(active(host.snapshot.value).mainEffort, 'auto')
  assert.equal(host.snapshot.value.schemes[0].specialists.explorer.effort, 'dynamic')
})

test('main effort keeps explicit choices across presets while new presets default to host-follow', async t => {
  const config = { ...defaultConfig(), activeScheme: 'dynamic', schemes: [
    { id: 'default' },
    { id: 'dynamic', name: 'Dynamic', mainEffort: 'dynamic' },
    { id: 'model-default', name: 'Model default', mainEffort: 'default' },
    { id: 'native-auto', name: 'Native Auto', mainEffort: 'auto' },
  ] }
  const host = fixture(t, config)
  host.render()
  const main = () => host.find('label', 'Main model effort').children[1]
  assert.equal(main().value, 'dynamic')
  host.change('Active preset', 'default')
  assert.equal(main().value, 'follow')
  assert.match(readingView(host.render()), /Balanced · Follow host \(no override\)/)
  host.change('Active preset', 'model-default')
  assert.equal(main().value, 'default')
  host.change('Active preset', 'native-auto')
  assert.equal(main().value, 'auto')
  host.change('Active preset', 'dynamic')
  host.click('Duplicate')
  host.render()
  assert.equal(host.scheme().mainEffort, 'dynamic')
  assert.equal(main().value, 'dynamic')
  host.click('New')
  host.render()
  assert.equal(host.scheme().mainEffort, 'follow')
  assert.equal(main().value, 'follow')
  assert.equal(host.writes.length, 0)
  await host.click('Save changes')
  assert.deepEqual(host.snapshot.value.schemes.slice(0, 4).map(scheme => scheme.mainEffort),
    ['follow', 'dynamic', 'default', 'auto'])
  assert.equal(active(host.snapshot.value).mainEffort, 'follow')
})

test('council accepts 2–5 active seats and checks each selected model and effort', async t => {
  const host = fixture(t)
  host.render()
  const count = () => Object.values(host.scheme().council.seats).filter(s => s.enabled).length
  assert.equal(count(), 3)
  assert.equal(host.find('input', 'Synthesize with the main model').checked, false)
  host.click('Read-only seat · gamma')
  host.render()
  assert.equal(count(), 2)
  assert.equal(host.find('button', 'Save changes').disabled, false)
  host.click('Read-only seat · beta')
  host.render()
  assert.equal(host.page().issues[0].reason, 'seatCount')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  for (const id of ['beta', 'gamma', 'delta', 'epsilon']) {
    host.click(`Read-only seat · ${id}`)
    host.render()
  }
  assert.equal(count(), 5)
  host.choose('delta · Routing', 'fixed')
  await setImmediate()
  host.render()
  host.choose('delta · Provider', 'p')
  host.choose('delta · Model', 'a')
  host.choose('delta · Reasoning effort', 'high')
  host.choose('delta · Model', 'b')
  assert.equal(host.page().issues[0].reason, 'unsupported')
  host.choose('delta · Reasoning effort', 'dynamic')
  await host.click('Save changes')
  assert.equal(active(host.snapshot.value).council.seats.delta.effort, 'dynamic')
  assert.equal(active(host.snapshot.value).council.seats.epsilon.enabled, true)
})

test('council admissionWaitMs defaults cleanly, rejects invalid values and saves valid ms', async t => {
  const host = fixture(t)
  const view = host.render()
  assert.equal(host.scheme().council.admissionWaitMs, 30000)
  const input = host.find('input', 'Seat wait limit (ms)')
  const [label] = host.group('council-admission-controls')
  assert.equal(host.find('button', 'Enable council')['aria-checked'], true)
  assert.equal(textOf(label.children[0]), 'Seat wait limit (ms)')
  assert.equal(label.children[1], input)
  const control = { getAttribute: key => input[key], matches: selector => selector === ':focus-visible' }
  control.closest = () => control
  const span = { closest: () => ({ tagName: 'LABEL', control }) }
  view.onPointerOver({ target: span })
  host.render()
  assert.equal(textOf(host.find('aside')), input['aria-description'])
  view.onPointerOut({ target: span, relatedTarget: null })
  host.render()
  assert.match(textOf(host.find('aside')), /Hover.*Tab/)
  view.onFocus({ target: control })
  host.render()
  assert.equal(textOf(host.find('aside')), input['aria-description'])
  const changeWait = value => {
    host.find('input', 'Seat wait limit (ms)').onChange({ target: { value } })
    host.render()
  }
  assert.equal(input.value, 30000)
  assert.match(input['aria-description'], /1–2147483647.*30000/i)
  for (const invalid of ['', '0', '-1', '1.5', '2147483648']) {
    changeWait(invalid)
    assert.equal(host.page().issues.some(issue => issue.reason === 'admissionWaitError'), true, `invalid=${invalid}`)
    assert.equal(host.find('button', 'Save changes').disabled, true, `invalid=${invalid}`)
  }
  changeWait('45000')
  assert.equal(host.page().issues.length, 0)
  await host.click('Save changes')
  assert.equal(active(host.snapshot.value).council.admissionWaitMs, 45000)
  host.render('zh')
  assert.match(host.find('input', '席位等待上限（毫秒）')['aria-description'], /1–2147483647.*30000/)
  host.click('启用议会')
  host.render('zh')
  assert.equal(host.find('input', '席位等待上限（毫秒）').disabled, true)
})

test('background main synthesis preserves unused settings without validating or testing its legacy effort', async t => {
  const synthesizer = { model: { provider: 'p', model: 'removed' }, effort: 'high', prompt: 'Summarize independently.' }
  const mainEffort = 'removed-tier'
  const host = fixture(t, { ...defaultConfig(), council: { useMain: true, synthesizer, mainEffort, maxWaitMinutes: 90 } })
  host.render()
  assert.equal(host.calls, 0)
  assert.equal(host.page().issues.length, 0)
  const pending = host.click('Test models')
  const [{ init, reply }] = host.requests
  const { targets } = JSON.parse(init.body)
  assert.deepEqual(targets.filter(target => ['main', 'main-synthesis', 'synthesis'].includes(target.id)),
    [{ id: 'main', route: 'inherit', effort: 'follow' }])
  reply({ interrupted: false, rows: targets.map(({ id }) => ({ id, modelCheck: { status: 'passed' } })) })
  await pending
  host.useMain(false)
  await setImmediate()
  host.render()
  assert.equal(host.page().issues[0].reason, 'missing')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.useMain(true)
  assert.throws(() => host.find('fieldset', 'Independent synthesizer'), /missing fieldset/)
  assert.throws(() => host.find('textarea', 'Independent synthesizer · Additional instructions'), /missing textarea/)
  const [mode] = host.group('council-synthesis-controls')
  const [, wait] = host.group('council-admission-controls')
  assert.equal(mode.tag, 'fieldset')
  assert.equal(findNode(mode, node => node.tag === 'input' && node['aria-label'] === 'Synthesize with the main model').checked, true)
  assert.equal(wait.tag, 'label')
  assert.equal(wait.children[0].tag, 'span')
  assert.equal(textOf(wait.children[0]), 'Maximum wait (min)')
  assert.equal(wait.children[1], host.find('input', 'Maximum wait (min)'))
  assert.equal(wait.children[1].value, 90)
  assert.match(wait.children[1]['aria-description'], /1–99999 minutes, default 99999.*stops only the council/)
  const changeWait = value => {
    host.find('input', 'Maximum wait (min)').onChange({ target: { value } })
    host.render()
  }
  for (const invalid of ['0', '100000']) {
    changeWait(invalid)
    assert.equal(host.find('button', 'Save changes').disabled, true)
  }
  changeWait('90')
  assert.throws(() => host.find('label', 'Main synthesis effort'), /missing label/)
  host.click('Read-only seat · delta')
  host.render()
  await host.click('Save changes')
  assert.equal(active(host.snapshot.value).council.useMain, true)
  assert.equal(active(host.snapshot.value).council.mainEffort, mainEffort)
  assert.equal(active(host.snapshot.value).council.maxWaitMinutes, 90)
  assert.deepEqual(active(host.snapshot.value).council.synthesizer, { ...synthesizer, externalTools: 'all' })
  host.render()
  host.useMain(false)
  assert.equal(host.find('select', 'Independent synthesizer · Model').value, 'removed')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.choose('Independent synthesizer · Model', 'a')
  changeWait('91')
  await host.click('Save changes')
  assert.equal(active(host.snapshot.value).council.useMain, false)
  assert.equal(active(host.snapshot.value).council.mainEffort, mainEffort)
  assert.equal(active(host.snapshot.value).council.maxWaitMinutes, 91)
  assert.equal(active(host.snapshot.value).council.synthesizer.effort, 'high')
  assert.equal(active(host.snapshot.value).council.synthesizer.model.model, 'a')
})

test('inherited models offer real manual levels for each role, seat and synthesizer; fixed routes narrow the list', async t => {
  const host = fixture(t)
  host.render()
  host.tab('council')
  await setImmediate()
  assert.equal(host.calls, 1)
  const choices = id => host.find('select', `${id} · Reasoning effort`).children.map(o => o.value)
  const expected = ['default', 'inherit', 'dynamic', 'high', 'auto', 'low']
  for (const [index, id] of roleOrder.entries()) {
    host.render()
    host.expand(index ? index - 1 : 0)
    host.render()
    assert.deepEqual(choices(id), expected)
    host.choose(`${id} · Reasoning effort`, 'high')
    host.prompt(id, `${id}\nReview the evidence.`)
  }
  host.click('Read-only seat · delta')
  host.render()
  host.click('Read-only seat · epsilon')
  host.render()
  for (const id of ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'Independent synthesizer']) {
    assert.deepEqual(choices(id), expected)
    host.choose(`${id} · Reasoning effort`, 'low')
    host.prompt(id, `Guidance: ${id}`)
  }
  await host.click('Save changes')
  const saved = host.snapshot.value
  for (const [id, a] of Object.entries(saved.schemes[0].specialists)) {
    assert.equal(a.model, 'inherit')
    assert.equal(a.effort, 'high')
    assert.equal(a.prompt, `${id}\nReview the evidence.`)
  }
  for (const [id, seat] of Object.entries(active(saved).council.seats)) {
    assert.equal(seat.effort, 'low')
    assert.equal(seat.prompt, `Guidance: ${id}`)
  }
  assert.equal(active(saved).council.synthesizer.prompt, 'Guidance: Independent synthesizer')
  host.render()
  host.expand(roleOrder.indexOf('librarian'))
  host.render()
  host.choose('librarian · Routing', 'fixed')
  host.choose('librarian · Provider', 'p')
  host.choose('librarian · Model', 'a')
  assert.deepEqual(choices('librarian'), expected.slice(0, -1))
  host.choose('librarian · Model', 'plain')
  assert.equal(host.page().issues[0].reason, 'unsupported')
  host.choose('librarian · Reasoning effort', 'default')
  assert.deepEqual(choices('librarian'), expected.slice(0, 3))
  assert.match(JSON.stringify(host.render()), /no manual effort levels for this model/)
  assert.equal(host.calls, 1)
})

test('prompt length, draft isolation across presets, and blank reset', async t => {
  const host = fixture(t)
  host.render()
  host.expand(0)
  host.render()
  const field = () => host.find('textarea', 'explorer · Additional instructions')
  assert.equal(field().maxLength, 8000)
  assert.equal(field().value, '')
  host.prompt('explorer', 'a'.repeat(8001))
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.prompt('explorer', 'a'.repeat(8000))
  assert.equal(host.find('button', 'Save changes').disabled, false)
  host.click('Duplicate')
  host.render()
  host.prompt('explorer', 'other preset')
  host.change('Active preset', 'default')
  assert.equal(field().value.length, 8000)
  host.prompt('explorer', '')
  await host.click('Save changes')
  assert.equal(host.snapshot.value.schemes[0].specialists.explorer.prompt ?? '', '')
  assert.equal(host.snapshot.value.schemes[1].specialists.explorer.prompt, 'other preset')
})

test('five-role presets gain Librarian without rewriting other assignments or council seats', async t => {
  const legacy = Object.fromEntries(specialists.slice(0, -1).map(id => [id, { enabled: id !== 'oracle',
    model: 'inherit', effort: 'inherit', externalTools: ['docs', 'docs'], fallbacks: [], extra: id }]))
  const old = { id: 'default', name: 'Legacy', specialists: legacy, extra: 'preserve' }
  const host = fixture(t, { ...defaultConfig(), schemes: [old, { id: 'other', specialists: { ...legacy } }] })
  assert.equal(textOf(findNode(host.render(), n => n.id === 'das-tab-specialists')), 'Specialists 5/6')
  assert.deepEqual(Object.keys(host.page().config.schemes[0].specialists), specialists)
  assert.equal(host.writes.length, 0)
  host.expand(roleOrder.indexOf('librarian'))
  assert.match(JSON.stringify(host.render('zh')), /文献检索.*官方文档.*API 版本.*源码示例.*引用/)
  await setImmediate()
  assert.match(JSON.stringify(host.render()), /Librarian.*official documentation.*API versions.*source code examples.*cite sources/)
  host.choose('librarian · Routing', 'fixed')
  host.choose('librarian · Provider', 'p')
  host.choose('librarian · Model', 'b')
  host.choose('librarian · Reasoning effort', 'low')
  host.prompt('librarian', 'Cite official manuals.')
  host.choose('External tools', 'selected')
  host.change('Service IDs, one per line', 'docs\narchive', 1)
  for (let i = 0; i < 3; i++) {
    host.click(`Add fallback · ${i}/3`)
    host.render()
    host.change('Provider', i === 2 ? 'q' : 'p', i + 1)
    host.change('Model', ['a', 'plain', 'c'][i], i + 1)
  }
  assert.equal(host.find('button', 'Add fallback · 3/3').disabled, true)
  assert.equal(host.page().issues.length, 0)
  host.change('Provider', 'p', 3)
  host.change('Model', 'b', 3)
  assert.equal(host.page().issues.length, 0)
  host.change('Reasoning effort', 'low', 3)
  assert.equal(host.page().issues.some(issue => issue.reason === 'duplicateFallback'), true)
  host.change('Provider', 'q', 3)
  host.change('Model', 'c', 3)
  host.change('Reasoning effort', 'default', 3)
  assert.equal(host.page().issues.length, 0)
  await host.click('Save changes')
  assert.deepEqual(host.writes[0].ops.map(op => op.path), [['schemes']])
  const [edited, other] = host.snapshot.value.schemes
  const { librarian, ...others } = edited.specialists
  assert.deepEqual(others, legacy)
  assert.equal(edited.extra, 'preserve')
  assert.deepEqual(librarian.model, { provider: 'p', model: 'b' })
  assert.equal(librarian.effort, 'low')
  assert.equal(librarian.prompt, 'Cite official manuals.')
  assert.deepEqual(librarian.externalTools, ['docs', 'archive'])
  assert.equal(librarian.fallbacks.length, 3)
  assert.deepEqual(other.specialists.librarian, { enabled: true, model: 'inherit', effort: 'default', prompt: '', externalTools: 'all', fallbacks: [] })
  assert.equal(host.page().config.schemes[0].specialists.librarian.prompt, librarian.prompt)
})

test('empty and new presets provide exactly six ordinary specialists, with independent council counts', async t => {
  const host = fixture(t, { ...defaultConfig(), activeScheme: 'gone', schemes: [] })
  const view = host.render()
  assert.equal(textOf(findNode(view, n => n.id === 'das-tab-specialists')), 'Specialists 6/6')
  assert.equal(textOf(findNode(view, n => n.id === 'das-tab-council')), 'Council 3/5')
  host.click('New')
  host.render()
  host.click('Librarian · librarian')
  host.render()
  await host.click('Save changes')
  const [initial, created] = host.snapshot.value.schemes
  assert.deepEqual(Object.keys(created.specialists), specialists)
  assert.equal(initial.specialists.librarian.enabled, true)
  assert.equal(created.specialists.librarian.enabled, false)
})

test('session presets use saved IDs, reflect renamed choices and restore the confirmed selection on failure', async t => {
  const host = fixture(t)
  host.render()
  host.click('New')
  const draft = host.page().config.activeScheme
  const schemes = [{ id: 's1', name: 'Coding' }, { id: 's2', name: 'Review' }]
  const initial = { enabled: true, mainEffort: 'high', schemes, schemeId: 's1' }
  host.menu('A')
  host.requests[0].reply(initial)
  await setImmediate()
  const control = host.menu('A')
  assert.equal(control.tag, 'select')
  const schemeLabel = host.find('label', 'Auto Slim')
  assert.equal(schemeLabel.className, 'scheme-control')
  assert.equal(textOf(schemeLabel.children[0]), 'Auto Slim')
  assert.equal(schemeLabel.children[1], control)
  assert.equal(findAllNodes(host.menuView, n => n.role === 'switch').length, 0)
  assert.equal(control.value, 's1')
  assert.deepEqual(control.children.map(o => o.value), ['', 's1', 's2'])
  assert.match(textOf(control.children[0]), /^(Off|Disabled)$/i)
  assert.deepEqual(control.children.slice(1).map(textOf), ['Coding', 'Review'])
  assert.ok(control.children.every(o => !o.disabled))
  assert.ok(host.menu('A', true).disabled)
  assert.ok(host.effort('A', true).disabled)

  const switching = control.onChange({ target: { value: 's2' } })
  assert.ok(host.menu('A').disabled)
  host.requests[1].reply({ ...initial, schemeId: 's2', schemes: [schemes[0], { id: 's2', name: 'Audit' }] })
  await switching
  const renamed = host.menu('A')
  assert.equal(renamed.value, 's2')
  assert.equal(textOf(renamed.children[2]), 'Audit')
  const thinking = host.find('label', 'Thinking level')
  assert.equal(thinking.className, 'scheme-control')
  assert.equal(textOf(thinking.children[0]), 'Thinking level')
  assert.equal(thinking.children[1].tag, 'select')
  assert.equal(thinking.children[1].value, 'high')
  assert.equal(thinking.children[1].disabled, false)

  const failed = renamed.onChange({ target: { value: 's1' } })
  host.requests[2].fail({ error: 'write_failed' })
  await failed
  assert.equal(host.menu('A').value, 's2')
  const error = textOf(findNode(host.menuView, n => n.role === 'alert'))
  assert.match(error, /could not|failed|try again/i)
  assert.ok(host.failures.at(-1).includes(error))

  const closing = host.menu('A').onChange({ target: { value: '' } })
  host.requests[3].reply({ ...initial, enabled: false, schemeId: null })
  await closing
  const off = host.menu('A')
  assert.equal(off.value, '')
  assert.equal(findAllNodes(host.menuView, n => n.role === 'alert').length, 0)
  assert.equal(host.effort('A').disabled, true)
  assert.match(textOf(host.menuView), /Thinking level/)
  host.menu('B')
  await off.onChange({ target: { value: 's2' } })
  host.requests[4].reply(initial)
  await setImmediate()
  assert.equal(host.menu('B').value, 's1')
  assert.deepEqual(host.requests.map(({ url, init }) => [url, init.method, init.body && JSON.parse(init.body)]), [
    ['api/dsh-auto-slim/session?sessionId=A', 'GET', undefined],
    ['api/dsh-auto-slim/session?sessionId=A', 'POST', { schemeId: 's2' }],
    ['api/dsh-auto-slim/session?sessionId=A', 'POST', { schemeId: 's1' }],
    ['api/dsh-auto-slim/session?sessionId=A', 'POST', { schemeId: null }],
    ['api/dsh-auto-slim/session?sessionId=B', 'GET', undefined],
  ])
  assert.equal(host.page().config.activeScheme, draft)
  assert.equal(host.page().dirty, true)
  assert.equal(host.writes.length, 0)
})

test('an invalid session preset stays off until a valid saved preset is selected', async t => {
  const host = fixture(t)
  const schemes = [{ id: 's1', name: 'Coding' }]
  host.menu('A')
  host.requests[0].reply({ enabled: false, mainEffort: 'follow', schemes, schemeId: null, schemeInvalid: true })
  await setImmediate()
  const off = host.menu('A')
  assert.equal(off.value, '')
  assert.match(textOf(findNode(host.menuView, n => n.role === 'alert')), /choose|select/i)
  assert.equal(host.effort('A').disabled, true)
  assert.equal(host.requests.length, 1)
  const enabling = off.onChange({ target: { value: 's1' } })
  assert.deepEqual(JSON.parse(host.requests[1].init.body), { schemeId: 's1' })
  host.requests[1].reply({ enabled: true, mainEffort: 'dynamic', schemes, schemeId: 's1' })
  await enabling
  assert.equal(host.menu('A').value, 's1')
  const effort = host.effort('A')
  assert.equal(effort.value, 'dynamic')
  assert.equal(effort.disabled, false)
  assert.equal(findAllNodes(host.menuView, n => n.role === 'alert').length, 0)
  assert.equal(host.writes.length, 0)
})

test('model menu only changes the addressed session, leaves defaults and unsaved drafts intact', async t => {
  const host = fixture(t)
  host.render()
  host.click('Prefer specialists')
  assert.equal(host.menu(), undefined)
  assert.equal(host.requests.length, 0)
  const id = 'A &?'
  host.menu(id)
  assert.equal(host.requests[0].url, 'api/dsh-auto-slim/session?sessionId=A%20%26%3F')
  assert.equal(host.requests[0].init.method, 'GET')
  host.requests[0].reply({ enabled: false, mainEffort: 'follow' })
  await setImmediate()
  assert.ok(host.menu(id, true).disabled)
  const control = host.menu(id)
  assert.equal(control['aria-checked'], false)
  assert.match(JSON.stringify(control), /Auto Slim.*This session only/)
  assert.doesNotMatch(textOf(host.menuView), /Thinking level/)
  const save = control.onClick()
  assert.ok(host.menu(id).disabled)
  await control.onClick()
  assert.equal(host.requests.length, 2)
  assert.equal(host.requests[1].url, host.requests[0].url)
  assert.equal(host.requests[1].init.method, 'POST')
  assert.equal(host.requests[1].init.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(host.requests[1].init.body), { enabled: true })
  host.requests[1].reply({ enabled: true, mainEffort: 'dynamic' })
  await save
  assert.equal(host.menu(id)['aria-checked'], true)
  const effort = host.effort(id)
  assert.equal(effort.value, 'dynamic')
  assert.equal(effort.disabled, false)
  assert.deepEqual(effort.children.map(o => o.value), ['dynamic', 'default', 'follow', 'high', 'auto'])
  assert.equal(effort.children.find(o => o.value === 'auto').children[0], 'Model native · auto')
  const manual = effort.onChange({ target: { value: 'high' } })
  assert.deepEqual(JSON.parse(host.requests[2].init.body), { mainEffort: 'high' })
  host.requests[2].reply({ enabled: true, mainEffort: 'high' })
  await manual
  assert.equal(host.effort(id).value, 'high')
  assert.equal(host.page().dirty, true)
  assert.equal(host.scheme().specialistsFirst, false)
  assert.equal(host.snapshot.value.specialistsFirst, true)
  assert.equal(host.writes.length, 0)
  assert.equal(host.calls, 0)
})

test('menu isolates sessions, ignores stale callbacks and cancels responses after host changes', async t => {
  const host = fixture(t)
  host.menu('A')
  host.menu('B')
  assert.equal(host.requests[0].init.signal.aborted, true)
  host.requests[1].reply({ enabled: true, mainEffort: 'follow' })
  host.requests[0].reply({ enabled: false, mainEffort: 'high' })
  await setImmediate()
  const stale = host.menu('B')
  assert.equal(stale['aria-checked'], true)
  assert.equal(host.effort('B').value, 'follow')
  host.menu('C')
  await stale.onClick()
  assert.equal(host.requests.length, 3)
  host.requests[2].reply({ enabled: true, mainEffort: 'dynamic' })
  await setImmediate()
  const pending = host.menu('C').onClick()
  host.events.get('connection/reset')()
  assert.equal(host.requests[3].init.signal.aborted, true)
  host.requests[3].reply({ enabled: false, mainEffort: 'follow' })
  await pending
  assert.equal(host.menu('C'), undefined)
  host.requests[4].reply({ enabled: true, mainEffort: 'default' })
  await setImmediate()
  assert.equal(host.menu('C')['aria-checked'], true)
  assert.equal(host.writes.length, 0)
})

test('session menu offers exact route levels, retries failed reads and preserves confirmed values on write failure', async t => {
  const host = fixture(t)
  host.menu('A')
  host.requests[0].fail()
  await setImmediate()
  host.menu('A')
  const retry = host.click('Auto Slim · Could not load session settings. Retry')
  host.requests[1].reply({ enabled: true, mainEffort: 'dynamic' })
  await retry
  const state = host.directories.get('A').store.getSnapshot()
  state.current.model = 'b'
  const pane = host.effort('A')
  assert.deepEqual(pane.children.map(o => o.value), ['dynamic', 'default', 'follow', 'low'])
  await pane.onChange({ target: { value: 'high' } })
  assert.equal(host.requests.length, 2)
  const pending = pane.onChange({ target: { value: 'low' } })
  host.requests[2].fail()
  await pending
  assert.equal(host.effort('A').value, 'dynamic')
  assert.match(host.failures.at(-1), /Could not confirm/)
  assert.equal(host.writes.length, 0)
})

test('a timed-out session save offers a read-only retry and ignores its late response', async t => {
  const clock = fakeClock()
  const host = fixture(t, defaultConfig(), { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
  host.menu('A')
  host.requests[0].reply({ enabled: true, mainEffort: 'dynamic' })
  await setImmediate()
  const pending = host.menu('A').onClick()
  clock.advance(15_000)
  await pending
  assert.equal(host.requests[1].init.signal.aborted, true)
  host.menu('A')
  const retry = host.click('Auto Slim · Save outcome unconfirmed. Reload session settings. Retry')
  assert.equal(host.requests[2].init.method, 'GET')
  host.requests[2].reply({ enabled: true, mainEffort: 'dynamic' })
  await retry
  host.requests[1].reply({ enabled: false, mainEffort: 'dynamic' })
  await setImmediate()
  assert.equal(host.menu('A')['aria-checked'], true)
  assert.equal(host.requests.length, 3)
})

test('menu distinguishes an unavailable catalog from a model that does not support native auto', async t => {
  const host = fixture(t)
  host.menu('A')
  host.requests[0].reply({ enabled: true, mainEffort: 'auto' })
  await setImmediate()
  const state = host.directories.get('A').store.getSnapshot()
  Object.assign(state, { routable: null, status: 'error', error: 'private' })
  host.menu('A')
  assert.equal(host.effort('A').value, 'auto')
  assert.match(JSON.stringify(host.menuView), /Could not load models/)
  const pane = host.effort('A')
  const saved = pane.children.find(o => o.value === 'auto')
  assert.ok(saved.disabled)
  assert.equal(saved.children[0], 'Model native · auto')
  assert.match(JSON.stringify(host.menuView), /Could not load models/)
  assert.doesNotMatch(JSON.stringify(host.menuView), /private|Loading models|Unsupported effort/)
  Object.assign(state, { routable: true, status: 'ready', current: { provider: 'p', model: 'b' } })
  assert.equal(host.effort('A').value, 'auto')
  assert.match(JSON.stringify(host.menuView), /Unsupported effort/)
  const save = host.effort('A').onChange({ target: { value: 'dynamic' } })
  assert.deepEqual(JSON.parse(host.requests[1].init.body), { mainEffort: 'dynamic' })
  host.requests[1].reply({ enabled: true, mainEffort: 'dynamic' })
  await save
  assert.equal(host.effort('A').value, 'dynamic')
  assert.doesNotMatch(JSON.stringify(host.menuView), /Unsupported effort/)
})

test('reopening the menu waits for the host takeover before offering Auto again', async t => {
  const host = fixture(t)
  host.menu('A')
  host.requests[0].reply({ enabled: true, mainEffort: 'dynamic' })
  await setImmediate()
  host.reopenMenu('A')
  assert.equal(host.requests.length, 2)
  assert.equal(host.requests[1].init.method, 'GET')
  assert.equal(host.effort('A').disabled, true)
  host.requests[1].reply({ enabled: true, mainEffort: 'follow' })
  await setImmediate()
  const pane = host.effort('A')
  assert.equal(pane.value, 'follow')
  assert.equal(pane.disabled, false)
  const save = pane.onChange({ target: { value: 'dynamic' } })
  assert.deepEqual(JSON.parse(host.requests[2].init.body), { mainEffort: 'dynamic' })
  host.requests[2].reply({ enabled: true, mainEffort: 'dynamic' })
  await save
  assert.equal(host.effort('A').value, 'dynamic')
})

test('session effort rejections explain the cause and retain the last confirmed level', async t => {
  const host = fixture(t)
  host.menu('A')
  host.requests[0].reply({ enabled: true, mainEffort: 'auto' })
  await setImmediate()
  for (const [error, language, text] of [
    ['unsupported_effort', 'en', /support the new level.*previous setting is unchanged/],
    ['effort_unavailable', 'zh', /暂时无法验证此强度/],
    ['private', 'en', /Could not confirm/],
  ]) {
    const save = host.effort('A', false, language).onChange({ target: { value: 'high' } })
    host.requests.at(-1).fail({ error, message: 'private' })
    await save
    assert.match(host.failures.at(-1), text)
    assert.equal(host.effort('A', false, language).value, 'auto')
    assert.match(JSON.stringify(host.menuView), text)
    assert.doesNotMatch(JSON.stringify([host.menuView, host.failures]), /private/)
  }
  assert.equal(host.writes.length, 0)
})

test('menu shows application failures and pending verification until a new level is confirmed', async t => {
  const host = fixture(t)
  host.menu('A')
  host.requests[0].reply({ enabled: true, mainEffort: 'high', effortStatus: 'failed' })
  await setImmediate()
  host.menu('A')
  assert.equal(host.effort('A').value, 'high')
  assert.match(JSON.stringify(host.menuView), /Could not apply/)
  let pane = host.effort('A', false, 'zh')
  assert.equal(pane.value, 'high')
  assert.match(JSON.stringify(host.menuView), /未能应用/)
  const save = pane.onChange({ target: { value: 'auto' } })
  assert.deepEqual(JSON.parse(host.requests.at(-1).init.body), { mainEffort: 'auto' })
  host.requests.at(-1).reply({ enabled: true, mainEffort: 'auto', effortStatus: 'pending' })
  await save
  pane = host.effort('A')
  assert.equal(pane.value, 'auto')
  assert.match(JSON.stringify(host.menuView), /Pending verification/)
  assert.doesNotMatch(JSON.stringify(host.menuView), /Could not apply/)
  const retry = pane.onChange({ target: { value: 'dynamic' } })
  host.requests.at(-1).reply({ enabled: true, mainEffort: 'dynamic' })
  await retry
  assert.equal(host.effort('A').value, 'dynamic')
  assert.doesNotMatch(JSON.stringify(host.menuView), /Pending verification|Could not apply/)
})

const textOf = node => typeof node === 'object' ? node?.children?.map(textOf).join('') ?? '' : String(node)

test('Auto Slim registers its client slots including the composer reminder dock', t => {
  const host = fixture(t)
  const expected = [
    ['settings.section', 'auto-slim'],
    ['conversation.input.model.options', 'auto-slim'],
    ['conversation.view', 'auto-slim-usage'],
    ['conversation.composer.dock', 'auto-slim'],
  ]
  assert.deepEqual(host.slotInjections, expected.map(([name]) => name))
  assert.deepEqual(host.slotRegistrations, expected)
  assert.equal(host.requests.length, 0, 'applying the plugin does not fetch progress')
})

const silenceSource = { kind: 'agent-message', form: 'relay', senderSessionId: 'PRIVATE_CHILD_ID', reportKind: 'silence' }
const pendingMessage = source => ({ id: 'PRIVATE_MESSAGE_ID', role: 'user', content: [{ type: 'text', text: 'PRIVATE_REPORT_BODY' }], source })

test('composer reminder shows only pending child silence reports and disappears once consumed', t => {
  const host = fixture(t)
  assert.equal(host.reminder(undefined), null)
  assert.equal(host.reminder({ 'next-step': [], 'next-turn': [] }), null)
  assert.equal(host.reminder({ 'next-step': 'invalid', 'next-turn': [null] }), null)
  assert.equal(host.reminder({ 'next-step': [pendingMessage({ kind: 'user' })] }), null)
  assert.equal(host.reminder({ 'next-turn': [pendingMessage({ ...silenceSource, reportKind: 'result' })] }), null)
  assert.equal(host.reminder({ 'next-step': [pendingMessage({ ...silenceSource, form: 'result' })] }), null)
  assert.equal(host.reminder({ 'next-step': [pendingMessage({ ...silenceSource, kind: 'system' })] }), null)
  assert.equal(host.reminder({ 'next-step': [pendingMessage({ kind: 'agent-message', form: 'relay' })] }), null)
  const zh = host.reminder({ 'next-step': [pendingMessage(silenceSource)] }, 'zh')
  assert.equal(zh.tag, 'p')
  assert.equal(zh.role, 'status')
  assert.equal(zh.className, 'das-silence')
  assert.equal(textOf(zh), '有子任务的静默提醒待你查看')
  assert.doesNotMatch(JSON.stringify(zh), /PRIVATE|pending/)
  const en = host.reminder({ 'next-turn': [pendingMessage(silenceSource)] }, 'en')
  assert.equal(textOf(en), 'A child-task silence reminder is waiting for your review')
  assert.equal(host.reminder({ 'next-step': [pendingMessage(silenceSource)] }, 'en', false), null)
  const active = { 'next-step': [pendingMessage(silenceSource)] }
  assert.equal(host.reminder(active).role, 'status')
  assert.deepEqual(active, { 'next-step': [pendingMessage(silenceSource)] }, 'rendering does not consume the inbox')
  assert.equal(host.reminder({ 'next-step': [], 'next-turn': [] }), null, 'consumed reminders disappear')
})

function usageReport(label = 'Model A') {
  const bucket = { inputTokens: 300, cacheRead: 400, cacheWrite: 100, outputTokens: 72, totalTokens: 872, calls: 5,
    cacheReadReportedCalls: 5, cacheWriteReportedCalls: 5, cacheHitRate: 0.5 }
  return {
    totals: bucket, rootTotals: { ...bucket, totalTokens: 470 }, subagentTotals: { ...bucket, totalTokens: 402 },
    byModel: [{ label, ...bucket }], byEffort: [{ label: 'high', ...bucket }],
    byAgent: [{ label: 'root', ...bucket, totalTokens: 470 }, { label: 'council-alpha', ...bucket, totalTokens: 402 }],
    judges: [{ label: 'Judge R', ...bucket, totalTokens: 99, unreported: 0 },
      { label: 'Judge U', totalTokens: 0, calls: 0, unreported: 2 }], warnings: [],
  }
}

const summaryTimeOptions = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
const zonedTimeOptions = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }
const shortTimeOf = (ms, tag = 'en-US') => new Intl.DateTimeFormat(tag, summaryTimeOptions).format(new Date(ms))
const zonedTimeOf = (ms, tag = 'en-US') => new Intl.DateTimeFormat(tag, zonedTimeOptions).format(new Date(ms))
const emptyRange = (subagentCount = 0) => ({ sessionCount: 1, subagentCount, activeSessionCount: 1, idleSessionCount: 0,
  excludedNonSubagentCount: 0, assistantWithoutUsage: 0 })
function reportV3({ auto, auxiliaryCalls, range = emptyRange(), immediateDeletionSupported } = {}) {
  const report = typedUsageReport()
  report.schemaVersion = 3
  report.sessionId = 'S'
  report.range = range
  if (auto !== undefined) report.auto = auto
  if (auxiliaryCalls !== undefined) report.auxiliaryCalls = auxiliaryCalls
  if (immediateDeletionSupported !== undefined) report.immediateDeletionSupported = immediateDeletionSupported
  return report
}
function auxRow(kind, fields = {}) {
  return { kind, label: `PRIVATE_LABEL_${kind}`, calls: 0, unreported: 0, pending: 0,
    inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0, totalTokens: 0, ...fields }
}
const summaryOf = root => findNode(root, node => Object.hasOwn(node, 'data-auto-decision-summary'))
const summaryRowsOf = root => findAllNodes(findNode(summaryOf(root), node => node.tag === 'table'), node => node.tag === 'tr' && node['data-decision-source'] !== undefined)
const summaryTotalsOf = root => findNode(summaryOf(root), node => node['data-summary-total'] !== undefined).children
  .filter(node => hasClass(node, 'auto-total')).map(node => textOf(node.children.find(child => child.tag === 'strong')))
const auxSectionOf = root => findNode(root, node => Object.hasOwn(node, 'data-auto-auxiliary'))
const auxRowOf = (root, kind) => findNode(auxSectionOf(root), node => node.tag === 'tr' && node['data-aux-kind'] === kind)
const auxCellOf = (root, kind, attr) => textOf(findNode(auxRowOf(root, kind), node => Object.hasOwn(node, attr)))

function fakeClock() {
  let now = 0, nextId = 0
  const timers = new Map()
  const setTimeout = (fn, ms = 0) => {
    const id = ++nextId
    timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) })
    return id
  }
  const clearTimeout = id => { timers.delete(id) }
  function advance(ms) {
    const until = now + ms
    for (;;) {
      let nextKey, next
      for (const [key, timer] of timers) {
        if (timer.at <= until && (!next || timer.at < next.at)) { nextKey = key; next = timer }
      }
      if (!next) break
      timers.delete(nextKey)
      now = next.at
      next.fn()
    }
    now = until
  }
  return { setTimeout, clearTimeout, advance, timers }
}

function quietDom() {
  const events = []
  const listen = name => ({
    addEventListener(type, fn) { events.push({ name, type, fn }) },
    removeEventListener(type, fn) {
      const index = events.findIndex(event => event.name === name && event.type === type && event.fn === fn)
      if (index >= 0) events.splice(index, 1)
    },
  })
  const document = { ...listen('document'), visibilityState: 'visible', querySelector: () => ({}) }
  const window = listen('window')
  return { document, window, events }
}

function fireDom(dom, target, type) {
  for (const event of [...dom.events]) if (event.name === target && event.type === type) event.fn({ type })
}

function walkNodes(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walkNodes(child, visit)
}
function findAllNodes(root, predicate) {
  const found = []
  walkNodes(root, node => { if (predicate(node)) found.push(node) })
  return found
}
function findNode(root, predicate, message = 'missing node') {
  let found = null
  walkNodes(root, node => { if (!found && predicate(node)) found = node })
  if (!found) throw new Error(message)
  return found
}
const hasClass = (node, name) => typeof node?.className === 'string' && node.className.split(/\s+/).includes(name)
function tableOf(root, source) {
  return findNode(root, node => node.tag === 'table' && node['data-source'] === source, `missing table ${source}`)
}
function parentRows(root, source) {
  return findAllNodes(tableOf(root, source), node => node.tag === 'tr' && node['data-label'] !== undefined)
}
function parentLabels(root, source) { return parentRows(root, source).map(row => row['data-label']) }
function rowOf(root, source, label) {
  return findNode(tableOf(root, source), node => node.tag === 'tr' && node['data-label'] === label, `missing row ${source}:${label}`)
}
function cellsOf(row) { return findAllNodes(row, node => node.tag === 'td') }
function metricsOf(row) {
  return Object.fromEntries(cellsOf(row).filter(cell => cell['data-metric'] !== undefined)
    .map(cell => [cell['data-metric'], textOf(cell)]))
}
function effortRowsOf(root, source, label) {
  return findAllNodes(tableOf(root, source), node => node.tag === 'tr' && node['data-kind'] === 'effort' && node['data-parent'] === label)
}
function effortLabels(root, source, label) { return effortRowsOf(root, source, label).map(row => row['data-effort']) }
function overviewOf(root) {
  return findNode(root, node => node.tag === 'section' && hasClass(node, 'overview'), 'missing overview')
}
function heroText(root) { return textOf(findNode(overviewOf(root), node => hasClass(node, 'hero'))) }
function statsOf(root) {
  const stats = findAllNodes(root, node => node.tag === 'dl' && hasClass(node, 'stats'))[0]
  return stats ? Object.fromEntries(findAllNodes(stats, node => node['data-stat'] !== undefined)
    .map(node => [node['data-stat'], textOf(node.children.find(child => child.tag === 'dd'))])) : {}
}
function overviewMetrics(root) {
  return findNode(overviewOf(root), node => node.tag === 'dl' && hasClass(node, 'metrics'), 'missing overview metrics')
}
function metricsText(root) { return textOf(overviewMetrics(root)) }
function searchInput(root) { return findNode(root, node => node.tag === 'input' && node.type === 'search', 'missing search') }
function rowTitleOf(row) { return textOf(findNode(row, node => hasClass(node, 'row-title'), 'missing row title')) }
function rowMetaOf(row) { return findAllNodes(row, node => hasClass(node, 'row-meta')).map(textOf) }
function rowToggleOf(row) { return findNode(row, node => node.tag === 'button' && hasClass(node, 'row-toggle'), 'missing row toggle') }
function headerOf(root) { return findNode(root, node => hasClass(node, 'usage-head'), 'missing usage header') }
function refreshButton(root) {
  return findNode(root, node => node.tag === 'button' && node.children?.[0] === 'Refresh usage' || node.tag === 'button' && node.children?.[0] === '刷新用量', 'missing refresh button')
}
const stampOptions = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
const stampOf = (ms, tag = 'en-US') => new Intl.DateTimeFormat(tag, stampOptions).format(new Date(ms))

function typed({ input, read, write, output, reasoning = 0, calls, rCalls = 0, readCalls = 0, writeCalls = 0 }) {
  const promptTokens = input + read + write
  return {
    inputTokens: input, cacheRead: read, cacheWrite: write, outputTokens: output,
    reasoningTokens: reasoning, reasoningReportedCalls: rCalls,
    cacheReadReportedCalls: readCalls, cacheWriteReportedCalls: writeCalls,
    totalTokens: promptTokens + output, cacheHitRate: promptTokens > 0 ? read / promptTokens : null, calls,
    promptTokens, cacheHitRateComplete: calls > 0 && readCalls === calls && writeCalls === calls && promptTokens > 0,
    reasoningComplete: calls > 0 && rCalls === calls,
  }
}
function mergeTyped(...parts) {
  const sum = key => parts.reduce((total, part) => total + part[key], 0)
  return typed({
    input: sum('inputTokens'), read: sum('cacheRead'), write: sum('cacheWrite'), output: sum('outputTokens'),
    reasoning: sum('reasoningTokens'), calls: sum('calls'), rCalls: sum('reasoningReportedCalls'),
    readCalls: sum('cacheReadReportedCalls'), writeCalls: sum('cacheWriteReportedCalls'),
  })
}
function typedUsageReport() {
  const mainDefault = typed({ input: 100, read: 0, write: 0, output: 40, reasoning: 10, calls: 1, rCalls: 1, readCalls: 1, writeCalls: 1 })
  const mainHigh = typed({ input: 400, read: 400, write: 100, output: 160, reasoning: 60, calls: 3, rCalls: 2, readCalls: 3, writeCalls: 3 })
  const main = mergeTyped(mainDefault, mainHigh)
  const fixerLow = typed({ input: 200, read: 0, write: 0, output: 60, calls: 2 })
  const otherMedium = typed({ input: 50, read: 0, write: 0, output: 20, reasoning: 5, calls: 1, rCalls: 1, writeCalls: 1 })
  const judge = typed({ input: 100, read: 0, write: 0, output: 20, reasoning: 5, calls: 2, rCalls: 2, readCalls: 2, writeCalls: 2 })
  return {
    schemaVersion: 2, sessionId: 'S', generatedAt: 1766560000000, dataVersion: 'hash-v1',
    totals: mergeTyped(main, fixerLow, otherMedium), rootTotals: main, subagentTotals: mergeTyped(fixerLow, otherMedium),
    byModel: [
      { label: 'q/beta', ...fixerLow, efforts: [{ label: 'low', ...fixerLow }] },
      { label: 'p/alpha', ...main, efforts: [{ label: 'default', ...mainDefault }, { label: 'high', ...mainHigh }] },
      { label: 'r/gamma', ...otherMedium, efforts: [{ label: 'medium', ...otherMedium }] },
    ],
    byEffort: [
      { label: 'medium', ...otherMedium },
      { label: 'default', ...mainDefault },
      { label: 'low', ...fixerLow },
      { label: 'high', ...mainHigh, efforts: [{ label: 'bogus', ...mainHigh }] },
    ],
    byAgent: [{ label: 'root', ...main, efforts: [] }, { label: 'native-child-7', ...otherMedium, efforts: [] }],
    byAgentType: [
      { label: 'fixer', ...fixerLow, efforts: [{ label: 'low', ...fixerLow }], unreported: 0, roleSource: 'registered' },
      { label: 'other', ...otherMedium, efforts: [{ label: 'medium', ...otherMedium }], unreported: 2, roleSource: 'unknown' },
      { label: 'main', ...main, efforts: [{ label: 'default', ...mainDefault }, { label: 'high', ...mainHigh }], unreported: 0, roleSource: 'registered' },
    ],
    council: [],
    judges: [{ label: 'Judge R', ...judge, unreported: 0 }],
    unavailable: [], warnings: [],
    range: { sessionCount: 3, subagentCount: 2, activeSessionCount: 2, idleSessionCount: 1,
      excludedNonSubagentCount: 0, assistantWithoutUsage: 2 },
  }
}

test('usage view fetches on demand, rejects stale responses, refreshes only on request and retains data on failure', async t => {
  const host = fixture(t)
  host.menu()
  assert.equal(host.requests.length, 0)
  host.usage('old')
  host.usage('new /?')
  assert.equal(host.requests[0].init.signal.aborted, true)
  assert.equal(host.requests[1].url, 'api/dsh-auto-slim/usage?sessionId=new%20%2F%3F')
  assert.equal(host.requests[1].init.method, 'GET')
  assert.equal(host.requests[1].init.mode, 'same-origin')
  host.requests[1].reply(usageReport('New results'))
  await setImmediate()
  host.requests[0].reply(usageReport('Stale results'))
  await setImmediate()
  const view = () => JSON.stringify(host.usage('new /?'))
  assert.match(view(), /New results/)
  assert.doesNotMatch(view(), /Stale results/)
  assert.equal(host.requests.length, 2)
  const refresh = host.click('Refresh usage')
  assert.equal(host.requests[2].url, 'api/dsh-auto-slim/usage?sessionId=new%20%2F%3F&refresh=1')
  host.requests[2].fail()
  await refresh
  assert.match(view(), /Refresh failed/)
  assert.match(view(), /New results/)
  const retry = host.click('Refresh usage')
  host.requests[3].reply(usageReport('Updated results'))
  await retry
  assert.match(view(), /Updated results/)
  assert.doesNotMatch(JSON.stringify(host.usage('other')), /Updated results/)
  assert.equal(host.requests.length, 5)
})

test('usage handles malformed responses and reports a missing cache rate without inventing a percentage', async t => {
  const host = fixture(t)
  host.usage('S')
  host.requests[0].reply({ message: 'internal details' })
  await setImmediate()
  const failure = JSON.stringify(host.usage('S'))
  assert.match(failure, /Could not load usage/)
  assert.doesNotMatch(failure, /internal details/)
  const retry = host.click('Refresh usage')
  const data = usageReport()
  data.totals = { ...data.totals, cacheHitRate: null }
  data.warnings = ['internal details']
  host.requests[1].reply(data)
  await retry
  const recovered = JSON.stringify(host.usage('S'))
  assert.match(recovered, /Cache hit rate.*—/)
  assert.match(recovered, /Only reported usage is shown/)
  assert.doesNotMatch(recovered, /internal details/)
})

test('usage shows only reported cache values and withholds rates without complete coverage and input', async t => {
  const host = fixture(t)
  host.usage('A')
  const data = usageReport()
  const zero = { calls: 2, totalTokens: 8, inputTokens: 8, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheHitRate: 0 }
  const full = { ...zero, cacheReadReportedCalls: 2, cacheWriteReportedCalls: 2 }
  data.totals = { ...full, cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0 }
  data.byModel = [
    { label: 'Legacy report', ...zero }, { label: 'Reported zero', ...full },
    { label: 'No prompt', ...full, inputTokens: 0, outputTokens: 8 },
    { label: 'No write field', ...full, cacheWriteReportedCalls: 0 },
  ]
  data.judges = [{ label: 'Judge', ...full, cacheReadReportedCalls: 0 }]
  host.requests[0].reply(data)
  await setImmediate()
  const root = host.usage('A')
  assert.equal(heroText(root), 'Execution tokens8Main session470Subagents402')
  assert.deepEqual(statsOf(root), {
    inputTotal: '8Partial coverage', cacheHit: 'Not reported', cacheHitRate: '—',
    outputTokens: '0', reasoningTokens: 'Not reported',
  })
  assert.equal(metricsText(root),
    'Uncached input8Output0Cache readNot reportedCache writeNot reportedCache hit rate— · Read 0 / 2 · Write 0 / 2Reported calls2ReasoningNot reportedReasoning reported—')

  assert.deepEqual(parentLabels(root, 'byModel'), ['Legacy report', 'No prompt', 'No write field', 'Reported zero'])
  assert.deepEqual(metricsOf(rowOf(root, 'byModel', 'Legacy report')), {
    calls: '2', totalTokens: '8', inputTotal: '8*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '0', reasoningTokens: 'Not reported',
  })
  assert.deepEqual(metricsOf(rowOf(root, 'byModel', 'Reported zero')), {
    calls: '2', totalTokens: '8', inputTotal: '8', cacheHit: '0', cacheHitRate: '0%', outputTokens: '0', reasoningTokens: 'Not reported',
  })
  assert.deepEqual(metricsOf(rowOf(root, 'byModel', 'No prompt')), {
    calls: '2', totalTokens: '8', inputTotal: '0', cacheHit: '0', cacheHitRate: '—', outputTokens: '8', reasoningTokens: 'Not reported',
  })
  assert.deepEqual(metricsOf(rowOf(root, 'byModel', 'No write field')), {
    calls: '2', totalTokens: '8', inputTotal: '8*', cacheHit: '0',
    cacheHitRate: '≈0%', outputTokens: '0', reasoningTokens: 'Not reported',
  })
  assert.deepEqual(metricsOf(rowOf(root, 'judges', 'Judge')), {
    calls: '2', totalTokens: '8', inputTotal: '8*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '0', reasoningTokens: 'Not reported',
  })
  assert.equal(host.requests.length, 1)
})

test('usage marks partial cache reporting per field, also within a confirmed council seat', async t => {
  const host = fixture(t)
  host.usage('A')
  const data = usageReport()
  data.totals = { ...data.totals, cacheReadReportedCalls: 3 }
  data.council = [{ ...data.subagentTotals, label: 'councillor-alpha', cacheWriteReportedCalls: 1, cacheWrite: 0 }]
  host.requests[0].reply(data)
  await setImmediate()
  let root = host.usage('A')
  assert.equal(heroText(root), 'Execution tokens872Main session470Subagents402')
  assert.deepEqual(statsOf(root), {
    inputTotal: '800Partial coverage', cacheHit: '400Coverage 3 / 5', cacheHitRate: '≈50%',
    outputTokens: '72', reasoningTokens: 'Not reported',
  })
  assert.equal(metricsText(root),
    'Uncached input300Output72Cache read400 · Partial: 3 / 5Cache write100Cache hit rate≈50% · Reported partial value · Read 3 / 5 · Write 5 / 5Reported calls5ReasoningNot reportedReasoning reported—')

  host.click('Agent instances (legacy)')
  root = host.usage('A')
  assert.equal(tableOf(root, 'byAgent')['data-dimension'], 'byAgentType')
  assert.match(textOf(findNode(root, n => n['data-legacy-agent'] !== undefined)), /has no Agent type data/)
  assert.deepEqual(parentLabels(root, 'byAgent'), ['root', 'council-alpha'])
  host.find('label').children[0].onChange({ target: { checked: true } })
  root = host.usage('A', 'zh')
  assert.equal(tableOf(root, 'council')['data-source'], 'council')
  const seat = rowOf(root, 'council', 'councillor-alpha')
  assert.equal(rowTitleOf(seat), '席位 alpha')
  assert.deepEqual(metricsOf(seat), {
    calls: '5', totalTokens: '402', inputTotal: '700*', cacheHit: '400',
    cacheHitRate: '≈50%', outputTokens: '72', reasoningTokens: '未上报',
  })
  assert.equal(host.requests.length, 1)
})

test('usage distinguishes explicit zeros from absent reports, including mixed judge and reasoning coverage', async t => {
  const host = fixture(t)
  host.usage('A')
  const zero = { calls: 2, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0,
    cacheHitRate: null, reasoningTokens: 0, reasoningReportedCalls: 1 }
  const absent = { ...zero, calls: 0, reasoningReportedCalls: 0 }
  const data = { ...usageReport(), totals: zero, rootTotals: zero, subagentTotals: absent,
    byModel: [{ ...zero, reasoningReportedCalls: 0, label: 'Reported model' }], byAgent: [], byEffort: [],
    judges: [{ ...zero, label: 'Judge Zero', unreported: 3 }, { ...absent, label: 'Judge Missing', unreported: 2 }] }
  host.requests[0].reply(data)
  await setImmediate()
  let root = host.usage('A')
  assert.equal(heroText(root), 'Execution tokens0Main session0SubagentsNo reported calls yet')
  assert.deepEqual(statsOf(root), {
    inputTotal: '0Partial coverage', cacheHit: 'Not reported', cacheHitRate: '—',
    outputTokens: '0', reasoningTokens: '0Coverage 1 / 2',
  })
  assert.equal(metricsText(root),
    'Uncached input0Output0Cache readNot reportedCache writeNot reportedCache hit rate— · Read 0 / 2 · Write 0 / 2Reported calls2Reasoning0 · Coverage 1 / 2Reasoning reported1 / 2')
  assert.deepEqual(metricsOf(rowOf(root, 'byModel', 'Reported model')), {
    calls: '2', totalTokens: '0', inputTotal: '0*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '0', reasoningTokens: 'Not reported',
  })
  assert.deepEqual(parentLabels(root, 'judges'), ['Judge Missing', 'Judge Zero'])
  const missingJudge = rowOf(root, 'judges', 'Judge Missing')
  assert.equal(textOf(missingJudge), 'Judge MissingNot reported × 2No reported calls yet')
  assert.equal(cellsOf(missingJudge).length, 1)
  assert.equal(cellsOf(missingJudge)[0].colSpan, 7)
  assert.deepEqual(metricsOf(missingJudge), {})
  const zeroJudge = rowOf(root, 'judges', 'Judge Zero')
  assert.equal(textOf(findNode(zeroJudge, n => n.tag === 'th')), 'Judge ZeroNot reported × 3')
  assert.deepEqual(metricsOf(zeroJudge), {
    calls: '2', totalTokens: '0', inputTotal: '0*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '0', reasoningTokens: '0*',
  })

  const refresh = host.click('Refresh usage')
  host.requests[1].reply({ ...data, totals: absent, rootTotals: absent, byModel: [], judges: [] })
  await refresh
  const missingRoot = host.usage('A', 'zh')
  const missing = textOf(missingRoot)
  assert.match(missing, /执行 Token暂无已上报调用主会话暂无已上报调用子代理暂无已上报调用/)
  const hint = textOf(findNode(missingRoot, n => n.tag === 'p' && hasClass(n, 'note') && textOf(n).startsWith('输入合计 = ')))
  assert.match(hint, /≈ 与斜纹条显示已上报部分的近似值，未上报部分不计入/)
  assert.doesNotMatch(missing.replace(hint, ''), /输入0|输出0|推理0|命中率0%|未上报/)
})

test('usage v3 renders Auto suggestions by source sorted by lastAt with readable local zoned times and drops old details', async t => {
  const host = fixture(t)
  const older = Date.UTC(2026, 5, 10, 5, 23)
  const middle = Date.UTC(2026, 5, 10, 6, 26)
  const newer = Date.UTC(2026, 5, 10, 6, 31)
  const data = reportV3({
    auto: {
      storage: 'persistent', history: 'retained', incomplete: false, truncated: false, legacyCounts: true,
      decisionSummary: [
        { source: 'model', level: 'max', count: 1, totalMs: 999, lastAt: middle, provider: 'PRIVATE_PROVIDER' },
        { source: 'local', level: 'high', count: 2, lastAt: newer, taskId: 'PRIVATE_TASK' },
        { source: 'local', level: null, count: 3, totalMs: 4000, lastAt: older, caller: 'PRIVATE_CALLER' },
        { source: 'judge', level: 'low', count: 4, lastAt: newer, prompt: 'PRIVATE_PROMPT' },
      ],
    },
    auxiliaryCalls: {
      history: 'untraceable', storage: 'persistent', unreconciled: 0,
      byKind: [auxRow('auto-judge', { calls: 3, totalTokens: 240, totalDurationMs: 2100, timedCalls: 3 })],
      rootByKind: [auxRow('auto-judge', { calls: 2, totalTokens: 160, totalDurationMs: 1200, timedCalls: 2 })],
      byModel: [{ ...auxRow('auto-judge'), label: 'PRIVATE_BY_MODEL', calls: 99, totalTokens: 99999 }],
    },
    range: emptyRange(1),
  })
  host.usage('S')
  host.requests[0].reply(data)
  await setImmediate()
  const root = host.usage('S')
  assert.equal(host.requests.length, 1)
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-auto-statistics')).length, 0)
  assert.doesNotMatch(JSON.stringify(root), /PRIVATE_|99999/)
  const panel = summaryOf(root)
  assert.equal(panel['aria-label'], 'Auto-Level summary')
  const text = textOf(panel)
  assert.match(text, /^Auto-Level summaryCurrent session tree · data retained within limits/)
  assert.match(text, /Legacy counts/)
  assert.match(text, /Historical counts follow the older method and may include reused or cached decisions/)
  assert.deepEqual(summaryTotalsOf(root), ['6', '5', '1'])
  const rows = summaryRowsOf(root)
  assert.deepEqual(rows.map(row => [row['data-decision-source'], row['data-decision-level']]), [
    ['local', 'high'], ['model', 'max'], ['local', ''],
  ])
  assert.equal(rows[2]['data-decision-default'], '')
  assert.deepEqual(rows.map(row => textOf(row.children[2])), ['2', '1', '3'])
  assert.equal(textOf(rows[2].children[1]), 'Model default')
  const time = findNode(rows[0], node => node.tag === 'time')
  assert.equal(textOf(time), shortTimeOf(newer))
  assert.equal(time.title, zonedTimeOf(newer))
  assert.equal(time['aria-label'], zonedTimeOf(newer))
  assert.equal(time.dateTime, new Date(newer).toISOString())
  assert.match(time.title, /2026/)
  assert.doesNotMatch(textOf(panel), /Average latency|totalMs|4,000/)
  assert.match(text, /Some summary entries were invalid and were ignored; counts are incomplete/)
  assert.equal(textOf(findNode(panel, node => Object.hasOwn(node, 'data-summary-partial'))), 'Partial')
  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330')
  assert.equal(auxSectionOf(root)['aria-label'], 'Auto overhead')
  assert.match(textOf(auxSectionOf(root)), /Not included in execution tokens/)
  const zhPanel = summaryOf(host.usage('S', 'zh'))
  const zhText = textOf(zhPanel)
  assert.match(zhText, /^Auto-Level 建议汇总当前会话树 · 保留期内可用数据/)
  assert.match(zhText, /旧口径/)
  assert.match(zhText, /历史计数沿用旧口径/)
  assert.deepEqual(findAllNodes(findNode(zhPanel, node => node.tag === 'table'), node => node.tag === 'th').map(textOf),
    ['来源', '建议档位', '次数', '最后建议时间（本地）'])
  const zhTime = findNode(zhPanel, node => node.tag === 'time')
  assert.equal(textOf(zhTime), shortTimeOf(newer, 'zh-CN'))
  assert.equal(zhTime.title, zonedTimeOf(newer, 'zh-CN'))
  assert.equal(zhText.includes('模型默认'), true)
})

test('usage v3 separates known zero, unknown, limited and partial Auto summaries without breaking execution usage', async t => {
  const host = fixture(t)
  const ts = Date.UTC(2026, 5, 10, 6, 26)
  const base = { storage: 'persistent', history: 'retained', incomplete: false, truncated: false }
  host.usage('S')
  let index = 0
  const load = async auto => {
    const report = { ...reportV3({ auto }), dataVersion: `state-${index++}` }
    if (index === 1) host.requests[0].reply(report)
    else {
      const pending = host.click('Refresh usage')
      host.requests.at(-1).reply(report)
      await pending
    }
    await setImmediate()
    return host.usage('S')
  }
  let root = await load({ ...base, decisionSummary: [] })
  assert.deepEqual(summaryTotalsOf(root), ['0', '0', '0'])
  assert.match(textOf(summaryOf(root)), /No Auto-Level suggestions were recorded in the retained data\./)
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-summary-partial')).length, 0)
  assert.equal(findAllNodes(root, node => node['data-auto-summary-table'] !== undefined).length, 0)
  assert.match(textOf(host.usage('S', 'zh')), /保留期内没有 Auto-Level 建议记录。/)
  host.usage('S')
  root = await load({ ...base, decisionSummary: [{ source: 'local', level: 'low', count: 2, lastAt: ts }] })
  assert.deepEqual(summaryTotalsOf(root), ['2', '2', '0'])
  assert.equal(summaryRowsOf(root).length, 1)
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-summary-partial')).length, 0)
  root = await load({ ...base, incomplete: true, decisionSummary: [] })
  assert.deepEqual(summaryTotalsOf(root), ['—', '—', '—'])
  assert.match(textOf(summaryOf(root)), /Some Auto observations are incomplete or missing/)
  assert.match(textOf(summaryOf(root)), /Coverage limits mean it cannot be confirmed whether suggestions were recorded/)
  assert.doesNotMatch(textOf(summaryOf(root)), /No Auto-Level suggestions were recorded/)
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-auto-summary-table')).length, 0)
  root = await load({ storage: 'memory', history: 'live-only', incomplete: false, truncated: false, decisionSummary: [] })
  assert.deepEqual(summaryTotalsOf(root), ['—', '—', '—'])
  assert.match(textOf(summaryOf(root)), /Auto records are memory-only and not persisted/)
  assert.match(textOf(summaryOf(root)), /Live-only: shows only Auto observations/)
  assert.match(textOf(summaryOf(root)), /Coverage limits mean it cannot be confirmed/)
  root = await load({ storage: 'unavailable', history: 'retained', incomplete: true, truncated: true })
  assert.deepEqual(summaryTotalsOf(root), ['—', '—', '—'])
  assert.match(textOf(summaryOf(root)), /No suggestion summary is available, so suggestion counts are unknown/)
  assert.match(textOf(summaryOf(root)), /Auto persisted history is unavailable/)
  assert.match(textOf(summaryOf(root)), /Some Auto observations are incomplete or missing/)
  assert.match(textOf(summaryOf(root)), /The retention limit was reached; some records are not counted/)
  root = await load({ ...base, decisionSummary: [
    { source: 'local', level: 'low', count: 2, lastAt: ts },
    { source: 'local', level: '', count: 1, lastAt: ts },
    null,
  ] })
  assert.deepEqual(summaryTotalsOf(root), ['2', '2', '—'])
  assert.equal(summaryRowsOf(root).length, 1)
  assert.match(textOf(summaryOf(root)), /Some summary entries were invalid and were ignored; counts are incomplete/)
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-summary-partial')).length, 1)
  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330', 'a bad summary row never hides execution usage')
  root = await load({ ...base, decisionSummary: [{ source: 'local', level: '', count: 1, lastAt: ts }] })
  assert.deepEqual(summaryTotalsOf(root), ['—', '—', '—'])
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-auto-summary-table')).length, 0)
  assert.match(textOf(summaryOf(root)), /Some summary entries were invalid and were ignored/)
  assert.doesNotMatch(textOf(summaryOf(root)), /No Auto-Level suggestions were recorded|Coverage limits mean/)
  root = await load({ ...base, decisionSummary: 'rows' })
  assert.deepEqual(summaryTotalsOf(root), ['—', '—', '—'])
  assert.match(textOf(summaryOf(root)), /No suggestion summary is available/)
  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330')
  root = await load(null)
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-auto-decision-summary')).length, 0)
  assert.match(textOf(root), /Auto-Level suggestion summary is unavailable/)
  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330')
  assert.equal(host.requests.length, 9)
})

test('usage v3 auxiliary overhead separates root judgement timing from tree categories without adding them', async t => {
  const host = fixture(t)
  const data = reportV3({
    auxiliaryCalls: {
      history: 'untraceable', storage: 'persistent', unreconciled: 2,
      byKind: [
        auxRow('auto-judge', { calls: 3, unreported: 1, pending: 0, totalTokens: 240, totalDurationMs: 2100, timedCalls: 3 }),
        auxRow('task-card', { calls: 1, unreported: 0, pending: 1, totalTokens: 80, totalDurationMs: 350, timedCalls: 1 }),
      ],
      rootByKind: [
        auxRow('auto-judge', { calls: 2, unreported: 1, pending: 0, totalTokens: 160, totalDurationMs: 1200, timedCalls: 2 }),
        auxRow('task-card', { calls: 1, unreported: 0, pending: 0, totalTokens: 80, totalDurationMs: 350, timedCalls: 1 }),
      ],
      byModel: [{ ...auxRow('auto-judge'), label: 'PRIVATE_BY_MODEL', calls: 99, totalTokens: 99999 }],
    },
    range: emptyRange(1),
  })
  host.usage('S')
  host.requests[0].reply(data)
  await setImmediate()
  const root = host.usage('S')
  const section = auxSectionOf(root)
  const text = textOf(section)
  assert.doesNotMatch(JSON.stringify(root), /PRIVATE_|99999/)
  assert.match(text, /^Auto overheadNot included in execution tokens/)
  const rootMetric = findNode(section, node => Object.hasOwn(node, 'data-aux-root'))
  assert.equal(rootMetric['data-timing-state'], 'partial')
  assert.equal(textOf(findNode(rootMetric, node => Object.hasOwn(node, 'data-aux-root-average'))), '600 ms · 2/3 timed')
  assert.doesNotMatch(textOf(rootMetric), /350 ms/)
  assert.doesNotMatch(textOf(rootMetric), /(^|[^0-9])0 ms/)
  assert.deepEqual(findAllNodes(findNode(section, node => node.tag === 'thead'), node => node.tag === 'th').map(textOf),
    ['Category', 'Calls', 'Reported tokens', 'Average duration', 'Timing samples'])
  assert.equal(textOf(auxRowOf(root, 'auto-judge').children[0]), 'Effort judgement')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-calls'), '4Not reported 1')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-tokens'), '240Partially reported')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '700 ms')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-timing'), '3 / 4')
  assert.equal(textOf(auxRowOf(root, 'task-card').children[0]), 'Task card')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-calls'), '2Usage pending 1')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-tokens'), '80Partially reported')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-average'), '350 ms')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-timing'), '1 / 2')
  assert.equal(auxRowOf(root, 'task-card')['data-timing-state'], 'partial')
  assert.equal((text.match(/350 ms/g) || []).length, 1)
  assert.doesNotMatch(text, /3,300|1,300|160/)
  assert.match(text, /Missing history from before this tracking was available/)
  assert.match(text, /2 records were not reconciled and are not included/)
  assert.doesNotMatch(text, /does not support immediate cleanup|Some auxiliary overhead records/)
  const zh = textOf(auxSectionOf(host.usage('S', 'zh')))
  assert.match(zh, /^Auto 辅助开销未计入执行 Token/)
  assert.match(zh, /本会话选档模型平均耗时仅当前会话600 ms · 2\/3 次有计时/)
  assert.match(zh, /类别（含子会话）/)
  assert.match(zh, /选档判断4未上报 1240部分已上报700 ms3 \/ 4/)
  assert.match(zh, /任务便签2用量待确认 180部分已上报350 ms1 \/ 2/)
})

test('usage v3 auxiliary distinguishes true zero, missing samples and invalid timing; identical root and tree data shows once', async t => {
  const host = fixture(t)
  host.usage('S')
  const reply = async (data, version) => {
    if (version === 't1') host.requests[0].reply({ ...data, dataVersion: version })
    else {
      const pending = host.click('Refresh usage')
      host.requests.at(-1).reply({ ...data, dataVersion: version })
      await pending
    }
    await setImmediate()
    return host.usage('S')
  }
  const shared = [
    auxRow('auto-judge', { calls: 1, totalTokens: 50, totalDurationMs: 0, timedCalls: 1 }),
    auxRow('task-card', { calls: 0, totalTokens: 0 }),
  ]
  let root = await reply(reportV3({
    auxiliaryCalls: { history: 'untraceable', storage: 'persistent', unreconciled: 0, byKind: shared, rootByKind: shared.map(row => ({ ...row })) },
    range: emptyRange(0),
  }), 't1')
  let section = auxSectionOf(root)
  let text = textOf(section)
  assert.equal(findAllNodes(section, node => Object.hasOwn(node, 'data-aux-root')).length, 0)
  assert.match(text, /By category/)
  assert.doesNotMatch(text, /including subagents/)
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-calls'), '1')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-tokens'), '50')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '0 ms')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-timing'), '1 / 1')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-calls'), '0')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-tokens'), '0')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-average'), '—No timing data in older records')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-timing'), '—')
  assert.equal((text.match(/0 ms/g) || []).length, 1, 'true zero appears once across the merged view')
  root = await reply(reportV3({
    auxiliaryCalls: {
      history: 'untraceable', storage: 'persistent', unreconciled: 0,
      byKind: [
        auxRow('auto-judge', { calls: 3, totalTokens: 300, totalDurationMs: 0, timedCalls: 1 }),
        auxRow('task-card', { calls: 2, totalTokens: 10, totalDurationMs: 900, timedCalls: 1 }),
      ],
      rootByKind: [auxRow('auto-judge', { calls: 2, totalTokens: 120, totalDurationMs: 0, timedCalls: 0 })],
    },
    range: emptyRange(1),
  }), 't2')
  section = auxSectionOf(root)
  const rootMetric = findNode(section, node => Object.hasOwn(node, 'data-aux-root'))
  assert.equal(rootMetric['data-timing-state'], 'none')
  assert.equal(textOf(findNode(rootMetric, node => Object.hasOwn(node, 'data-aux-root-average'))), '—')
  assert.match(textOf(rootMetric), /No valid timing samples/)
  assert.doesNotMatch(textOf(rootMetric), /0 ms|900 ms/)
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '0 ms')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-average'), '900 ms')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-timing'), '1 / 2')
  assert.equal(auxRowOf(root, 'task-card')['data-timing-state'], 'partial')
  root = await reply(reportV3({
    auxiliaryCalls: {
      history: 'untraceable', storage: 'persistent', unreconciled: 0,
      byKind: [auxRow('auto-judge', { calls: 1, totalTokens: 10, totalDurationMs: 100, timedCalls: 2 })],
      rootByKind: [auxRow('auto-judge', { calls: 1, totalTokens: 10, totalDurationMs: 100, timedCalls: 2 })],
    },
    range: emptyRange(1),
  }), 't3')
  section = auxSectionOf(root)
  text = textOf(section)
  assert.equal(findNode(section, node => Object.hasOwn(node, 'data-aux-root'))['data-timing-state'], 'invalid')
  assert.equal(textOf(findNode(section, node => Object.hasOwn(node, 'data-aux-root-average'))), '—')
  assert.match(text, /Timing data is invalid and was ignored/)
  assert.doesNotMatch(text, /200 ms|50 ms/)
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '—Timing data is invalid and was ignored')
  root = await reply(reportV3({
    auxiliaryCalls: { history: 'untraceable', storage: 'persistent', unreconciled: 0, byKind: [], rootByKind: [] },
    range: emptyRange(0),
  }), 't4')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-calls'), '—')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-tokens'), '—')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '—Not recorded')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-tokens'), '—')
  assert.equal(host.requests.length, 4)
})

test('usage v3 timing coverage counts pending in the recorded denominator while validity uses settled calls', async t => {
  const host = fixture(t)
  host.usage('S')
  let index = 0
  const reply = async auxiliary => {
    const report = { ...reportV3({ auxiliaryCalls: auxiliary, range: emptyRange(1) }), dataVersion: `cov-${index++}` }
    if (index === 1) host.requests[0].reply(report)
    else {
      const pending = host.click('Refresh usage')
      host.requests.at(-1).reply(report)
      await pending
    }
    await setImmediate()
    return host.usage('S')
  }
  let root = await reply({
    history: 'untraceable', storage: 'persistent', unreconciled: 0,
    byKind: [
      auxRow('auto-judge', { calls: 1, unreported: 1, pending: 1, totalTokens: 0, totalDurationMs: 300, timedCalls: 1 }),
      auxRow('task-card', { calls: 0, unreported: 2, pending: 0, totalTokens: 0, totalDurationMs: 1200, timedCalls: 2 }),
    ],
    rootByKind: [auxRow('auto-judge', { calls: 2, unreported: 1, pending: 2, totalTokens: 100, totalDurationMs: 1200, timedCalls: 2 })],
  })
  let section = auxSectionOf(root)
  const rootMetric = findNode(section, node => Object.hasOwn(node, 'data-aux-root'))
  assert.equal(rootMetric['data-timing-state'], 'partial')
  assert.equal(textOf(findNode(rootMetric, node => Object.hasOwn(node, 'data-aux-root-average'))), '600 ms · 2/5 timed')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-calls'), '3Not reported 1 · Usage pending 1')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-tokens'), '0Partially reported')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '300 ms')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-timing'), '1 / 3')
  assert.equal(auxRowOf(root, 'auto-judge')['data-timing-state'], 'partial')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-calls'), '2Not reported 2')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-tokens'), '—')
  assert.equal(findAllNodes(auxRowOf(root, 'task-card'), node => Object.hasOwn(node, 'data-aux-tokens-partial')).length, 0)
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-average'), '600 ms')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-timing'), '2 / 2')
  assert.equal(auxRowOf(root, 'task-card')['data-timing-state'], 'full')
  const zh = textOf(auxSectionOf(host.usage('S', 'zh')))
  assert.match(zh, /600 ms · 2\/5 次有计时/)
  assert.match(zh, /1 \/ 3/)
  host.usage('S')
  root = await reply({
    history: 'untraceable', storage: 'persistent', unreconciled: 0,
    byKind: [auxRow('task-card', { calls: 0, unreported: 0, pending: 2, totalTokens: 0 })],
    rootByKind: [auxRow('auto-judge', { calls: 1, unreported: 0, pending: 2, totalTokens: 50, totalDurationMs: 200, timedCalls: 1 })],
  })
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-calls'), '2Usage pending 2')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-tokens'), '—')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-timing'), '—')
  assert.equal(auxCellOf(root, 'task-card', 'data-aux-average'), '—No timing data in older records')
  assert.equal(findAllNodes(auxRowOf(root, 'task-card'), node => Object.hasOwn(node, 'data-aux-tokens-partial')).length, 0)
  root = await reply({
    history: 'untraceable', storage: 'persistent', unreconciled: 0,
    byKind: [auxRow('auto-judge', { calls: 1, unreported: 0, pending: 2, totalTokens: 10, totalDurationMs: 100, timedCalls: 2 })],
    rootByKind: [auxRow('auto-judge', { calls: 1, unreported: 0, pending: 2, totalTokens: 10, totalDurationMs: 100, timedCalls: 2 })],
  })
  section = auxSectionOf(root)
  assert.equal(findNode(section, node => Object.hasOwn(node, 'data-aux-root'))['data-timing-state'], 'invalid')
  assert.equal(textOf(findNode(section, node => Object.hasOwn(node, 'data-aux-root-average'))), '—')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-timing'), '—')
  assert.match(textOf(section), /Timing data is invalid and was ignored/)
  assert.doesNotMatch(textOf(section), /50 ms|100 ms|2 \/ 3/)
  assert.equal(host.requests.length, 3)
})

test('usage v2 reports only project trusted summary and overhead, discarding legacy details and never treating totalMs as timing', async t => {
  const host = fixture(t)
  const older = Date.UTC(2026, 5, 1, 2, 3, 4)
  const newer = Date.UTC(2026, 5, 2, 3, 4, 5)
  const legacy = typedUsageReport()
  delete legacy.range
  legacy.auto = {
    storage: 'persistent', history: 'retained', incomplete: false, truncated: false,
    logicalTasks: 9, applied: 8, unconfirmed: 1, fallbacks: 4, requests: 12,
    coverage: ['main', 'delegation'], coverageSince: '2026-01-02T03:04:05.000Z',
    byEffort: [{ status: 'explicit', effort: 'high', requests: 5 }],
    byDecisionEffort: [{ status: 'explicit', effort: 'high', tasks: 1 }],
    bySynthesisEffort: [{ status: 'model-default', tasks: 1 }],
    byFallback: [{ reason: 'judge-failure:timeout', tasks: 2 }],
    recentRequests: [{ scope: 'main', turn: 7, step: 2, status: 'explicit', effort: 'high', reason: 'judge', taskId: 'PRIVATE_RECENT' }],
    decisionSummary: [
      { source: 'model', level: 'low', count: 2, totalMs: 9000, lastAt: older, provider: 'PRIVATE_PROVIDER' },
      { source: 'local', level: null, count: 1, totalMs: 0, lastAt: newer, prompt: 'PRIVATE_PROMPT' },
    ],
  }
  const bucket = { inputTokens: 100, cacheRead: 0, cacheWrite: 0, outputTokens: 20, totalTokens: 120, calls: 2, unreported: 1, pending: 0 }
  legacy.auxiliaryCalls = {
    history: 'untraceable', storage: 'persistent', unreconciled: 0,
    byKind: [{ ...bucket, kind: 'auto-judge', label: 'PRIVATE_JUDGE_LABEL' }],
    byModel: [{ ...bucket, kind: 'auto-judge', label: 'PRIVATE_BY_MODEL', calls: 50, totalTokens: 99999 }],
  }
  let oldReads = 0
  for (const key of ['byEffort', 'byFallback', 'recentRequests', 'byDecisionEffort', 'bySynthesisEffort']) {
    const old = legacy.auto[key]
    Object.defineProperty(legacy.auto, key, { enumerable: true, get() { oldReads += 1; return old } })
  }
  const oldByModel = legacy.auxiliaryCalls.byModel
  Object.defineProperty(legacy.auxiliaryCalls, 'byModel', { enumerable: true, get() { oldReads += 1; return oldByModel } })
  host.usage('S')
  host.requests[0].reply(legacy)
  await setImmediate()
  assert.equal(oldReads, 0, 'legacy detail fields are dropped before they can be cached or read again')
  let root = host.usage('S')
  assert.equal(host.requests.length, 1)
  assert.doesNotMatch(JSON.stringify(root), /PRIVATE_|99999|9,000/)
  const text = textOf(root)
  for (const old of ['Auto triggers', 'Host config observed', 'Observed requests', 'Final effort levels', 'Fallback reasons',
    'Recent Auto requests', 'Coverage since', 'Saved Auto decision summary', 'Average latency', 'Turn 7']) {
    assert.equal(text.includes(old), false, 'legacy detail not rendered: ' + old)
  }
  assert.deepEqual(summaryTotalsOf(root), ['3', '1', '2'])
  const rows = summaryRowsOf(root)
  assert.deepEqual(rows.map(row => [row['data-decision-source'], row['data-decision-level']]), [['local', ''], ['model', 'low']])
  assert.doesNotMatch(textOf(summaryOf(root)), /ms|Average|latency/i, 'legacy totalMs is never shown as timing')
  assert.match(textOf(summaryOf(root)), /^Auto-Level summaryLegacy report scope · not a complete session tree; historical counts differ/)
  assert.equal(findAllNodes(summaryOf(root), node => Object.hasOwn(node, 'data-legacy-report')).length, 1)
  assert.equal(findAllNodes(summaryOf(root), node => Object.hasOwn(node, 'data-legacy-counts')).length, 1)
  assert.doesNotMatch(textOf(root), /Current session tree/)
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-calls'), '3Not reported 1')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-tokens'), '120Partially reported')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '—No timing data in older records')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-timing'), '—')
  const legacyAux = textOf(auxSectionOf(root))
  assert.match(legacyAux, /^Auto overheadNot included in execution tokensCategory \(legacy; includes subagents\)/)
  assert.match(legacyAux, /Legacy category totals include discovered subagents, cannot isolate this session, and may not include every subagent; historical counts differ from current totals/)
  assert.doesNotMatch(legacyAux, /including subagents\)/)
  assert.equal(findAllNodes(auxSectionOf(root), node => Object.hasOwn(node, 'data-aux-root')).length, 0, 'legacy byKind is never shown as the current-session root metric')
  assert.equal(findAllNodes(auxSectionOf(root), node => Object.hasOwn(node, 'data-aux-legacy-root')).length, 1)
  assert.match(textOf(auxSectionOf(root)), /Missing history from before this tracking was available/)
  let pending = host.click('Refresh usage')
  host.requests[1].reply({ ...legacy, dataVersion: 'v2-empty', auto: {
    storage: 'persistent', history: 'retained', incomplete: false, truncated: false, decisionSummary: [],
  } })
  await pending
  root = host.usage('S')
  assert.deepEqual(summaryTotalsOf(root), ['0', '0', '0'])
  assert.match(textOf(summaryOf(root)), /No Auto-Level suggestions were recorded/)
  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330')
  assert.equal(findNode(overviewOf(root), node => Object.hasOwn(node, 'data-execution-note')).children[0],
    'Execution tokens only. Auto overhead is counted separately and is not included.')
  pending = host.click('Refresh usage')
  host.requests[2].reply({ ...legacy, dataVersion: 'v2-legacy-only', auto: {
    storage: 'persistent', history: 'retained', incomplete: false, truncated: false,
    byEffort: [], byFallback: [], recentRequests: [],
  } })
  await pending
  root = host.usage('S')
  assert.deepEqual(summaryTotalsOf(root), ['—', '—', '—'])
  assert.match(textOf(summaryOf(root)), /No suggestion summary is available/)
  assert.doesNotMatch(textOf(summaryOf(root)), /No Auto-Level suggestions were recorded|\b0\b/)
  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330')
})

test('usage shows host immediate-cleanup limits and auxiliary history gaps without hiding valid values', async t => {
  const host = fixture(t)
  const data = reportV3({
    immediateDeletionSupported: false,
    auxiliaryCalls: {
      history: 'untraceable', storage: 'persistent', unreconciled: 3, incomplete: true, truncated: true,
      byKind: [auxRow('auto-judge', { calls: 2, unreported: 1, pending: 0, totalTokens: 240, totalDurationMs: 2100, timedCalls: 3 })],
      rootByKind: [auxRow('auto-judge', { calls: 1, unreported: 0, pending: 0, totalTokens: 80, totalDurationMs: 0, timedCalls: 1 })],
    },
    range: emptyRange(1),
  })
  host.usage('S')
  host.requests[0].reply(data)
  await setImmediate()
  let root = host.usage('S')
  const text = textOf(root)
  assert.match(text, /The host does not support immediate cleanup of usage statistics; records for deleted or cleared sessions may remain until expiry or capacity eviction/)
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-no-immediate-delete')).length, 1)
  const auxText = textOf(auxSectionOf(root))
  assert.match(auxText, /Some auxiliary overhead records are incomplete or missing; figures below cover recorded data only, not complete counts/)
  assert.match(auxText, /Auxiliary overhead history reached its retention limit; some records are not counted/)
  assert.match(auxText, /3 records were not reconciled and are not included/)
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-calls'), '3Not reported 1')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-tokens'), '240Partially reported')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-average'), '700 ms')
  assert.equal(auxCellOf(root, 'auto-judge', 'data-aux-timing'), '3 / 3')
  assert.equal(textOf(findNode(auxSectionOf(root), node => Object.hasOwn(node, 'data-aux-root-average'))), '0 ms (1 timed)')
  const zh = textOf(host.usage('S', 'zh'))
  assert.match(zh, /宿主不支持即时清理用量统计；已删除或清空会话的记录可能保留到过期或容量回收/)
  assert.match(zh, /部分辅助开销记录不完整或缺失；以下仅为已记录部分，不代表完整计数/)
  assert.match(zh, /辅助开销历史已达到保留上限；部分记录未计入/)
  assert.match(zh, /未核对记录 3 条，未计入/)
  host.usage('S')
  let pending = host.click('Refresh usage')
  host.requests[1].reply({ ...reportV3({ auto: null }), dataVersion: 'no-flag' })
  await pending
  root = host.usage('S')
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-no-immediate-delete')).length, 0, 'legacy reports do not infer cleanup support')
  assert.match(textOf(root), /Auto-Level suggestion summary is unavailable/)
  pending = host.click('Refresh usage')
  host.requests[2].reply({ ...reportV3({ immediateDeletionSupported: true }), dataVersion: 'true-flag' })
  await pending
  root = host.usage('S')
  assert.equal(findAllNodes(root, node => Object.hasOwn(node, 'data-no-immediate-delete')).length, 0)
  assert.equal(host.requests.length, 3)
})

test('usage clears cached data only on an explicit 410 deletion or clear and rejects late responses', async t => {
  const clock = fakeClock()
  const host = fixture(t, defaultConfig(), { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
  const report = (sessionId, name, version, generatedAt = 1000000000000) => {
    const value = usageReport(name)
    value.sessionId = sessionId
    value.dataVersion = version
    value.generatedAt = generatedAt
    return value
  }
  host.usage('A')
  host.requests[0].reply(report('A', 'Old A', 'a1'))
  await setImmediate()
  let root = host.usage('A')
  assert.match(JSON.stringify(root), /Old A/)
  const clearedOf = view => findAllNodes(view, node => Object.hasOwn(node, 'data-cleared'))
  let pending = host.click('Refresh usage')
  host.requests.at(-1).fail({ error: 'usage_unavailable' }, 500)
  await pending
  root = host.usage('A')
  assert.match(JSON.stringify(root), /Old A/)
  assert.match(textOf(root), /Refresh failed\. Showing data from/)
  pending = host.click('Refresh usage')
  host.requests.at(-1).fail({ error: 'session_deleted' }, 500)
  await pending
  root = host.usage('A')
  assert.match(JSON.stringify(root), /Old A/, 'a 500 never clears cached data even with a deletion-looking error')
  assert.equal(clearedOf(root).length, 0)
  pending = host.click('Refresh usage')
  host.requests.at(-1).fail({ error: 'other_error' }, 410)
  await pending
  root = host.usage('A')
  assert.match(JSON.stringify(root), /Old A/, 'a 410 without a known error code never clears cached data')
  assert.equal(clearedOf(root).length, 0)
  pending = host.click('Refresh usage')
  host.requests.at(-1).fail({ error: 'usage_cleared' }, 410)
  await pending
  root = host.usage('A')
  assert.equal(clearedOf(root).length, 1)
  assert.equal(clearedOf(root)[0]['data-cleared'], 'usage_cleared')
  assert.match(textOf(root), /Usage was cleared; cached data on this page was removed/)
  assert.doesNotMatch(JSON.stringify(root), /Old A/)
  assert.equal(findAllNodes(root, node => node.tag === 'section' && hasClass(node, 'overview')).length, 0)
  assert.equal(refreshButton(root).disabled, false)
  pending = host.click('Refresh usage')
  host.requests.at(-1).reply(report('A', 'Fresh A', 'a2', 1000000005000))
  await pending
  root = host.usage('A')
  assert.match(JSON.stringify(root), /Fresh A/)
  assert.equal(clearedOf(root).length, 0)
  assert.equal(host.requests.length, 6)

  const clock2 = fakeClock()
  const host2 = fixture(t, defaultConfig(), { setTimeout: clock2.setTimeout, clearTimeout: clock2.clearTimeout })
  host2.usage('A')
  host2.usage('B')
  host2.usage('A')
  assert.equal(host2.requests.length, 3)
  assert.equal(host2.requests[0].init.signal.aborted, true)
  assert.equal(host2.requests[1].init.signal.aborted, true)
  host2.requests[2].fail({ error: 'session_deleted' }, 410)
  await setImmediate()
  let view = host2.usage('A')
  assert.equal(clearedOf(view)[0]['data-cleared'], 'session_deleted')
  assert.match(textOf(view), /This session was deleted; cached data on this page was cleared/)
  host2.requests[0].reply(report('A', 'Old A', 'old-a'))
  host2.requests[1].reply(report('B', 'Old B', 'old-b'))
  await setImmediate()
  view = host2.usage('A')
  assert.equal(clearedOf(view)[0]['data-cleared'], 'session_deleted')
  assert.doesNotMatch(JSON.stringify(view), /Old A|Old B|Fresh A/)
  host2.usage('B')
  assert.equal(host2.requests.length, 4)
  view = host2.usage('B')
  assert.equal(clearedOf(view).length, 0)
  assert.doesNotMatch(JSON.stringify(view), /Old A|Old B|Fresh A/)
  host2.requests[3].reply(report('B', 'New B', 'b2'))
  await setImmediate()
  view = host2.usage('B')
  assert.match(JSON.stringify(view), /New B/)
  host2.usage('A')
  assert.equal(host2.requests.length, 5)
  view = host2.usage('A')
  assert.equal(clearedOf(view).length, 0, 'returning to a cleared session does not resurrect its old cache')
  assert.doesNotMatch(JSON.stringify(view), /Old A|Old B|Fresh A|New B/)
  host2.requests[4].reply(report('A', 'New A', 'a3'))
  await setImmediate()
  view = host2.usage('A')
  assert.match(JSON.stringify(view), /New A/)
  assert.doesNotMatch(JSON.stringify(view), /Old A|Old B|Fresh A/)
})

test('usage reports the observed range and separates missing reasons without exposing session details', async t => {
  const host = fixture(t)
  const view = language => host.usage('A', language)
  view()
  const data = usageReport()
  data.range = { sessionCount: 6, subagentCount: 5, activeSessionCount: 2, idleSessionCount: 4,
    excludedNonSubagentCount: 7, assistantWithoutUsage: 3, unattributedUsageCalls: 4, invalidUsageCalls: 1, private: 'private' }
  data.unavailable = ['unreadable', 'external', 'missing-log', 'unreadable'].map(reason => ({ reason,
    sessionId: 'private', parentSessionId: 'private', name: 'private', label: 'private' }))
  data.warnings = ['private']
  host.requests[0].reply(data)
  await setImmediate()
  const tree = view()
  assert.doesNotMatch(JSON.stringify(tree), /private/)
  const coverage = textOf(host.find('section', 'Coverage and gaps'))
  assert.match(coverage, /Only discovered session links/)
  assert.match(coverage, /Included sessions6Subagents5With usage2Without usage4/)
  assert.match(coverage, /Excluded non-subagents7/)
  assert.match(coverage, /Assistant messages without usage3/)
  assert.match(coverage, /Valid usage calls without route attribution4/)
  assert.match(coverage, /Invalid reported usage calls1/)
  assert.match(coverage, /Unreadable2External1Missing logs1/)
  assert.match(textOf(view('zh')), /统计范围与缺报.*不可读2外部执行1缺少日志1/)
  assert.equal(host.requests.length, 1)
})

test('usage group filters and council drill-down are local; unreported judge usage is not zero', async t => {
  const host = fixture(t)
  const view = language => host.usage('S', language)
  view()
  const data = usageReport()
  const zero = { calls: 1, totalTokens: 0, reasoningReportedCalls: 0, reasoningTokens: 0 }
  data.council = [
    { ...data.subagentTotals, label: 'councillor-alpha', unreported: 1 },
    { ...zero, label: 'councillor-beta', calls: 0, unreported: 2 },
    { ...zero, label: 'council', unreported: 0 },
    { ...zero, label: 'private', unreported: 0 },
  ]
  host.requests[0].reply(data)
  await setImmediate()
  let root = view()
  assert.equal(heroText(root), 'Execution tokens872Main session470Subagents402')
  assert.match(textOf(findNode(root, n => n.tag === 'dl' && hasClass(n, 'stats'))), /50%/)
  assert.deepEqual(parentLabels(root, 'judges'), ['Judge R', 'Judge U'])
  assert.deepEqual(metricsOf(rowOf(root, 'judges', 'Judge R')), {
    calls: '5', totalTokens: '99', inputTotal: '800', cacheHit: '400', cacheHitRate: '50%', outputTokens: '72', reasoningTokens: 'Not reported',
  })
  const judgeU = rowOf(root, 'judges', 'Judge U')
  assert.equal(textOf(judgeU), 'Judge UNot reported × 2No reported calls yet')
  assert.deepEqual(metricsOf(judgeU), {})
  assert.doesNotMatch(textOf(judgeU), /0/)
  assert.match(textOf(view('zh')), /未上报/)
  root = view()

  host.click('By effort')
  root = view()
  assert.equal(tableOf(root, 'byEffort')['data-dimension'], 'byEffort')
  assert.deepEqual(parentLabels(root, 'byEffort'), ['high'])
  assert.equal(rowTitleOf(rowOf(root, 'byEffort', 'high')), 'high')
  assert.deepEqual(findAllNodes(tableOf(root, 'byEffort'), n => n.tag === 'button'), [])

  host.click('Agent instances (legacy)')
  root = view()
  assert.equal(tableOf(root, 'byAgent')['data-source'], 'byAgent')
  assert.deepEqual(parentLabels(root, 'byAgent'), ['root', 'council-alpha'])
  assert.equal(rowTitleOf(rowOf(root, 'byAgent', 'root')), 'root')
  host.find('label').children[0].onChange({ target: { checked: true } })
  root = view()
  assert.doesNotMatch(JSON.stringify(root), /"root"|"council-alpha"|"private"/)
  assert.equal(tableOf(root, 'council')['data-source'], 'council')
  const seat = rowOf(root, 'council', 'councillor-alpha')
  assert.equal(rowTitleOf(seat), 'Seat alpha')
  assert.match(textOf(seat), /^Seat alphaNot reported × 1.*402/)
  const beta = rowOf(root, 'council', 'councillor-beta')
  assert.equal(rowTitleOf(beta), 'Seat beta')
  assert.equal(textOf(beta), 'Seat betaNot reported × 2No reported calls yet')
  const synthesis = rowOf(root, 'council', 'council')
  assert.equal(rowTitleOf(synthesis), 'Council synthesis')
  assert.equal(textOf(synthesis), 'Council synthesis10—*———Not reported')
  assert.deepEqual(metricsOf(synthesis), {
    calls: '1', totalTokens: '0', inputTotal: '—*', cacheHit: '—',
    cacheHitRate: '—', outputTokens: '—', reasoningTokens: 'Not reported',
  })
  assert.deepEqual(findAllNodes(tableOf(root, 'council'), n => n.tag === 'button'), [])

  const zh = view('zh')
  assert.match(textOf(rowOf(zh, 'council', 'councillor-alpha')), /^席位 alpha未上报 × 1.*402/)
  assert.equal(rowTitleOf(rowOf(zh, 'council', 'councillor-beta')), '席位 beta')
  assert.equal(rowTitleOf(rowOf(zh, 'council', 'council')), '议会合成')

  root = view('en')
  host.find('input', 'Filter groups').onChange({ target: { value: 'alpha' } })
  root = view('en')
  assert.deepEqual(parentLabels(root, 'council'), ['councillor-alpha'])
  assert.match(JSON.stringify(root), /Judge R/)
  host.find('input', 'Filter groups').onChange({ target: { value: 'absent' } })
  root = view()
  assert.equal(findAllNodes(root, n => n.tag === 'table' && n['data-source'] === 'council').length, 0)
  assert.match(textOf(root), /No matching groups/)
  assert.equal(host.requests.length, 1)
  assert.equal(host.writes.length, 0)
})

test('usage council-only filters never fall back to ordinary agents on refresh', async t => {
  const host = fixture(t)
  const view = () => host.usage('A')
  view()
  const data = usageReport()
  host.requests[0].reply({ ...data, council: [{ ...data.subagentTotals, label: 'councillor-alpha', unreported: 0 }] })
  await setImmediate()
  view()
  host.click('Agent instances (legacy)')
  view()
  host.find('label').children[0].onChange({ target: { checked: true } })
  assert.match(textOf(view()), /Seat alpha/)
  const refresh = host.click('Refresh usage')
  host.requests[1].reply({ ...data, council: [] })
  await refresh
  const empty = view()
  assert.doesNotMatch(JSON.stringify(empty), /councillor-alpha|"root"/)
  assert.match(textOf(empty), /No matching groups\./)
  assert.equal(findAllNodes(empty, n => n.tag === 'table' && n['data-source'] !== 'judges').length, 0)
  host.find('label').children[0].onChange({ target: { checked: false } })
  const ordinary = view()
  assert.match(JSON.stringify(ordinary), /"root"/)
  assert.match(JSON.stringify(ordinary), /"council-alpha"/)
  assert.throws(() => host.find('label'), /missing label/, 'a council-like name does not enable the council filter')
  assert.equal(host.requests.length, 2)
})

test('usage renders model, agent type and effort tables with five metrics, sorted effort rows and locale formatting', async t => {
  const host = fixture(t)
  host.usage('S')
  host.requests[0].reply(typedUsageReport())
  await setImmediate()
  const view = (language = 'en') => host.usage('S', language)
  let root = view()
  assert.match(textOf(root), /Loaded once when this view opens or the session changes.*never automatically/)
  assert.doesNotMatch(textOf(root), /Auto updating|Paused|自动更新中|已暂停|Loading usage|Refreshed/)
  assert.equal(host.requests.length, 1)
  assert.equal(host.requests[0].url, 'api/dsh-auto-slim/usage?sessionId=S')
  assert.equal(findNode(root, n => hasClass(n, 'usage-time'))['data-generated-at'], 1766560000000)
  assert.equal(textOf(findNode(root, n => hasClass(n, 'usage-meta'))), `Last generated ${stampOf(1766560000000)}`)

  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330')
  assert.deepEqual(statsOf(root), {
    inputTotal: '1,250Partial coverage', cacheHit: '400Coverage 4 / 7',
    cacheHitRate: '≈32%', outputTokens: '280', reasoningTokens: '75Coverage 4 / 7',
  })
  assert.equal(metricsText(root),
    'Uncached input750Output280Cache read400 · Partial: 4 / 7Cache write100 · Partial: 5 / 7Cache hit rate≈32% · Reported partial value · Read 4 / 7 · Write 5 / 7Reported calls7Reasoning75 · Coverage 4 / 7Reasoning reported4 / 7')

  let table = tableOf(root, 'byModel')
  assert.equal(table['data-dimension'], 'byModel')
  assert.equal(table['data-source'], 'byModel')
  assert.equal(table['aria-label'], 'By model')
  const region = findNode(root, n => n.role === 'region' && n.tag === 'div')
  assert.equal(region.tabIndex, 0)
  assert.equal(region['aria-label'], 'By model usage table')
  assert.deepEqual(findAllNodes(table, n => n.tag === 'th' && n.scope === 'col').map(textOf),
    ['Dimension', 'Calls', 'Total tokens', 'Input total', 'Cache hits', 'Cache hit rate', 'Output', 'ReasoningIncluded in output'])
  assert.deepEqual(findAllNodes(table, n => n.tag === 'tr' && n['data-label'] !== undefined).map(n => n['data-label']),
    ['p/alpha', 'q/beta', 'r/gamma'])
  assert.ok(findAllNodes(table, n => n.tag === 'th' && n.scope === 'row').length >= 3)

  const alpha = rowOf(root, 'byModel', 'p/alpha')
  assert.deepEqual(metricsOf(alpha), {
    calls: '4', totalTokens: '1,200', inputTotal: '1,000', cacheHit: '400', cacheHitRate: '40%',
    outputTokens: '200', reasoningTokens: '70*',
  })
  assert.equal(rowToggleOf(alpha)['aria-expanded'], true)
  assert.equal(effortLabels(root, 'byModel', 'p/alpha').length, 2)
  assert.deepEqual(effortLabels(root, 'byModel', 'p/alpha'), ['high', 'default'])
  assert.ok(findNode(table, n => n.id === rowToggleOf(alpha)['aria-controls']).tag === 'tbody')
  assert.deepEqual(metricsOf(effortRowsOf(root, 'byModel', 'p/alpha')[0]), {
    calls: '3', totalTokens: '1,060', inputTotal: '900', cacheHit: '400', cacheHitRate: '44.4%',
    outputTokens: '160', reasoningTokens: '60*',
  })
  assert.equal(rowTitleOf(effortRowsOf(root, 'byModel', 'p/alpha')[0]), 'high')
  assert.deepEqual(metricsOf(effortRowsOf(root, 'byModel', 'p/alpha')[1]), {
    calls: '1', totalTokens: '140', inputTotal: '100', cacheHit: '0', cacheHitRate: '0%',
    outputTokens: '40', reasoningTokens: '10',
  })
  assert.equal(rowTitleOf(effortRowsOf(root, 'byModel', 'p/alpha')[1]), 'Default / not recorded')
  const beta = rowOf(root, 'byModel', 'q/beta')
  assert.equal(rowToggleOf(beta)['aria-expanded'], false)
  assert.equal(effortLabels(root, 'byModel', 'q/beta').length, 0)
  const betaCells = {
    calls: '2', totalTokens: '260', inputTotal: '200*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '60', reasoningTokens: 'Not reported',
  }
  assert.deepEqual(metricsOf(beta), betaCells)
  assert.deepEqual(metricsOf(rowOf(root, 'byModel', 'r/gamma')), {
    calls: '1', totalTokens: '70', inputTotal: '50*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '20', reasoningTokens: '5',
  })
  rowToggleOf(beta).onClick()
  root = view()
  assert.equal(rowToggleOf(rowOf(root, 'byModel', 'q/beta'))['aria-expanded'], true)
  assert.deepEqual(effortLabels(root, 'byModel', 'q/beta'), ['low'])
  assert.deepEqual(metricsOf(effortRowsOf(root, 'byModel', 'q/beta')[0]), betaCells)
  rowToggleOf(rowOf(root, 'byModel', 'p/alpha')).onClick()
  root = view()
  assert.equal(rowToggleOf(rowOf(root, 'byModel', 'p/alpha'))['aria-expanded'], false)
  assert.deepEqual(effortLabels(root, 'byModel', 'p/alpha'), [])
  assert.deepEqual(effortLabels(root, 'byModel', 'q/beta'), ['low'])
  rowToggleOf(rowOf(root, 'byModel', 'p/alpha')).onClick()
  root = view()
  assert.equal(rowToggleOf(rowOf(root, 'byModel', 'p/alpha'))['aria-expanded'], true)

  host.click('By agent type')
  root = view()
  assert.equal(findNode(root, n => n.tag === 'button' && n.children?.[0] === 'By agent type')['aria-pressed'], true)
  assert.equal(findNode(root, n => n.tag === 'button' && n.children?.[0] === 'By model')['aria-pressed'], false)
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main', 'fixer', 'other'])
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'main')), 'Main model')
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'fixer')), 'Fixer')
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'other')), 'Other')
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'main')), ['Role source: Registered at creation'])
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'other')), ['Not reported × 2', 'Role source: Source unknown'])
  assert.deepEqual(metricsOf(rowOf(root, 'byAgentType', 'main')), metricsOf(alpha))
  assert.deepEqual(metricsOf(rowOf(root, 'byAgentType', 'fixer')), betaCells)
  assert.deepEqual(metricsOf(rowOf(root, 'byAgentType', 'other')), {
    calls: '1', totalTokens: '70', inputTotal: '50*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '20', reasoningTokens: '5',
  })
  assert.deepEqual(effortLabels(root, 'byAgentType', 'main'), ['high', 'default'])
  assert.equal(effortLabels(root, 'byAgentType', 'fixer').length, 0)
  assert.equal(effortLabels(root, 'byAgentType', 'other').length, 0)
  assert.equal(findAllNodes(root, n => n['data-label'] === 'root' || n['data-label'] === 'native-child-7').length, 0, 'byAgent instances never feed the type view')
  rowToggleOf(rowOf(root, 'byAgentType', 'fixer')).onClick()
  root = view()
  assert.deepEqual(effortLabels(root, 'byAgentType', 'fixer'), ['low'])
  for (const row of effortRowsOf(root, 'byAgentType', 'fixer')) {
    assert.deepEqual(Object.keys(metricsOf(row)).sort(),
      ['cacheHit', 'cacheHitRate', 'calls', 'inputTotal', 'outputTokens', 'reasoningTokens', 'totalTokens'])
  }
  rowToggleOf(rowOf(root, 'byAgentType', 'other')).onClick()
  root = view()
  const otherEffort = effortRowsOf(root, 'byAgentType', 'other')[0]
  assert.equal(otherEffort['data-effort'], 'medium')
  assert.equal(rowTitleOf(otherEffort), 'medium')
  assert.deepEqual(metricsOf(otherEffort), metricsOf(rowOf(root, 'byAgentType', 'other')))

  root = view('zh')
  assert.match(textOf(root), /不会自动更新/)
  assert.equal(findNode(root, n => n.tag === 'button' && n.children?.[0] === '按 Agent 类型')['aria-pressed'], true)
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'main')), '主模型')
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'fixer')), '实现')
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'other')), '其他')
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'main')), ['角色来源：创建时登记'])
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'other')), ['未上报 × 2', '角色来源：来源未知'])
  assert.deepEqual(statsOf(root), {
    inputTotal: '1,250部分覆盖', cacheHit: '400覆盖 4 / 7', cacheHitRate: '≈32%',
    outputTokens: '280', reasoningTokens: '75覆盖 4 / 7',
  })
  assert.equal(findNode(root, n => n.tag === 'section' && hasClass(n, 'overview'))['aria-label'], '用量总览')
  assert.equal(textOf(findNode(overviewOf(root), node => hasClass(node, 'hero'))), '执行 Token1,530主会话1,200子代理330')
  assert.equal(findNode(overviewOf(root), node => Object.hasOwn(node, 'data-execution-note')).children[0],
    '仅统计执行 Token；Auto 辅助开销另计，不含在内。')
  assert.match(textOf(root), /输出已包含推理，推理单独列出，不重复计入。/)
  assert.deepEqual(findAllNodes(tableOf(root, 'byAgentType'), n => n.tag === 'th' && n.scope === 'col').map(textOf),
    ['维度', '调用', '总 Token', '输入合计', '缓存命中', '缓存命中率', '输出', '推理已含于输出'])

  root = view('en')
  host.click('By effort')
  root = view()
  table = tableOf(root, 'byEffort')
  assert.equal(table['data-dimension'], 'byEffort')
  assert.equal(table['data-source'], 'byEffort')
  assert.deepEqual(parentLabels(root, 'byEffort'), ['high', 'low', 'default', 'medium'])
  assert.equal(rowTitleOf(rowOf(root, 'byEffort', 'high')), 'high')
  assert.equal(rowTitleOf(rowOf(root, 'byEffort', 'low')), 'low')
  assert.equal(rowTitleOf(rowOf(root, 'byEffort', 'default')), 'Default / not recorded')
  assert.equal(rowTitleOf(rowOf(root, 'byEffort', 'medium')), 'medium')
  assert.deepEqual(metricsOf(rowOf(root, 'byEffort', 'high')), {
    calls: '3', totalTokens: '1,060', inputTotal: '900', cacheHit: '400', cacheHitRate: '44.4%',
    outputTokens: '160', reasoningTokens: '60*',
  })
  assert.deepEqual(metricsOf(rowOf(root, 'byEffort', 'default')), {
    calls: '1', totalTokens: '140', inputTotal: '100', cacheHit: '0', cacheHitRate: '0%',
    outputTokens: '40', reasoningTokens: '10',
  })
  assert.deepEqual(metricsOf(rowOf(root, 'byEffort', 'low')), betaCells)
  assert.deepEqual(metricsOf(rowOf(root, 'byEffort', 'medium')), {
    calls: '1', totalTokens: '70', inputTotal: '50*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '20', reasoningTokens: '5',
  })
  assert.deepEqual(findAllNodes(table, n => n.tag === 'button'), [], 'effort rows never nest another effort table')
  assert.equal(findAllNodes(table, n => n.tag === 'tr' && n['data-kind'] === 'effort').length, 0)
  assert.doesNotMatch(JSON.stringify(root), /bogus/)

  const judgeRow = rowOf(root, 'judges', 'Judge R')
  assert.deepEqual(metricsOf(judgeRow), {
    calls: '2', totalTokens: '120', inputTotal: '100', cacheHit: '0', cacheHitRate: '0%', outputTokens: '20', reasoningTokens: '5',
  })
  assert.equal(findAllNodes(tableOf(root, 'judges'), n => n.tag === 'button').length, 0)
  assert.equal(host.requests.length, 1)
})

test('usage rejects malformed reports, efforts, agent types and council rows instead of rendering untrusted data', async t => {
  const host = fixture(t)
  host.usage('S')
  const badEffortLabel = typedUsageReport()
  badEffortLabel.byModel[1].efforts = [{ label: 5 }]
  host.requests[0].reply(badEffortLabel)
  await setImmediate()
  let failed = JSON.stringify(host.usage('S'))
  assert.match(failed, /Could not load usage/)
  assert.doesNotMatch(failed, /p\/alpha/)

  let retry = host.click('Refresh usage')
  const nonArray = typedUsageReport()
  nonArray.byAgentType[0].efforts = 'not-an-array'
  host.requests[1].reply(nonArray)
  await retry
  failed = JSON.stringify(host.usage('S'))
  assert.match(failed, /Could not load usage/)
  assert.doesNotMatch(failed, /Fixer|not-an-array/)
  assert.equal(host.requests.length, 2)

  retry = host.click('Refresh usage')
  const badCouncil = typedUsageReport()
  badCouncil.council = [{ label: 'councillor-alpha', efforts: [null] }]
  host.requests[2].reply(badCouncil)
  await retry
  failed = JSON.stringify(host.usage('S'))
  assert.match(failed, /Could not load usage/)
  assert.doesNotMatch(failed, /Seat alpha/)

  retry = host.click('Refresh usage')
  const badTypes = typedUsageReport()
  badTypes.byAgentType = 'other'
  host.requests[3].reply(badTypes)
  await retry
  assert.match(JSON.stringify(host.usage('S')), /Could not load usage/)

  retry = host.click('Refresh usage')
  const badSession = typedUsageReport()
  badSession.sessionId = 7
  host.requests[4].reply(badSession)
  await retry
  assert.match(JSON.stringify(host.usage('S')), /Could not load usage/)

  retry = host.click('Refresh usage')
  const badVersion = typedUsageReport()
  badVersion.schemaVersion = 4
  host.requests[5].reply(badVersion)
  await retry
  assert.match(JSON.stringify(host.usage('S')), /Could not load usage/)

  retry = host.click('Refresh usage')
  const badAux = typedUsageReport()
  badAux.auxiliaryCalls = { byKind: [{ kind: '' }] }
  host.requests[6].reply(badAux)
  await retry
  assert.match(JSON.stringify(host.usage('S')), /Could not load usage/)

  retry = host.click('Refresh usage')
  const badSummary = typedUsageReport()
  badSummary.schemaVersion = 3
  badSummary.auto = { decisionSummary: [{ source: 'local', level: '', count: 0, lastAt: 0 }, null] }
  host.requests[7].reply(badSummary)
  await retry
  const recovered = host.usage('S')
  assert.match(heroText(recovered), /Execution tokens1,530/)
  assert.match(textOf(summaryOf(recovered)), /Some summary entries were invalid and were ignored/)
  assert.equal(host.requests.length, 8)
})

test('usage agent type view maps canonical roles, unifies other and unknown, and labels legacy instance fallback', async t => {
  const host = fixture(t)
  host.usage('S')
  const report = typedUsageReport()
  const high = report.byModel[1].efforts[1]
  const other = report.byModel[2].efforts[0]
  report.byAgentType = [
    { ...report.rootTotals, label: 'main', efforts: [{ label: 'high', ...high }], unreported: 0, roleSource: 'registered' },
    { ...report.byModel[2], label: 'unknown', efforts: [{ label: 'default', ...other }], unreported: 1, roleSource: 'unknown' },
    { ...report.byModel[2], label: 'other', efforts: [{ label: 'medium', ...other }], unreported: 1, roleSource: 'unknown' },
    { ...report.totals, label: 'councillor-alpha', efforts: [{ label: 'high', ...high }], unreported: 0, roleSource: 'derived' },
    { ...report.totals, label: 'council', efforts: [], unreported: 0, roleSource: 'derived' },
    { ...report.totals, label: 'mystery', efforts: [], unreported: 0, roleSource: 'unknown' },
    { ...report.totals, label: 'explorer', efforts: [], unreported: 0, roleSource: 'registered' },
  ]
  host.requests[0].reply(report)
  await setImmediate()
  host.usage('S')
  host.click('By agent type')
  let root = host.usage('S')
  assert.deepEqual(parentLabels(root, 'byAgentType'),
    ['council', 'councillor-alpha', 'explorer', 'mystery', 'main', 'other', 'unknown'])
  const titles = Object.fromEntries(parentLabels(root, 'byAgentType').map(label => [label, rowTitleOf(rowOf(root, 'byAgentType', label))]))
  assert.deepEqual(titles, {
    council: 'Council synthesis', 'councillor-alpha': 'Seat alpha', explorer: 'Explorer', mystery: 'Other',
    main: 'Main model', other: 'Other', unknown: 'Other',
  })
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'councillor-alpha')), ['Role source: Derived from role name'])
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'explorer')), ['Role source: Registered at creation'])
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'mystery')), ['Role source: Source unknown'])
  assert.deepEqual(rowMetaOf(rowOf(root, 'byAgentType', 'unknown')), ['Not reported × 1', 'Role source: Source unknown'])

  host.find('input', null, 0).onChange({ target: { value: 'unknown' } })
  root = host.usage('S')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['mystery', 'other', 'unknown'])
  assert.deepEqual(parentLabels(root, 'byAgentType').map(label => rowTitleOf(rowOf(root, 'byAgentType', label))),
    ['Other', 'Other', 'Other'])
  host.find('input', null, 0).onChange({ target: { value: 'other' } })
  root = host.usage('S')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['mystery', 'other', 'unknown'])
  assert.equal(host.requests.length, 1)

  const legacy = fixture(t)
  legacy.usage('L')
  legacy.requests[0].reply(usageReport('Legacy model'))
  await setImmediate()
  let oldRoot = legacy.usage('L')
  assert.deepEqual(parentLabels(oldRoot, 'byModel'), ['Legacy model'])
  assert.match(textOf(oldRoot), /By modelAgent instances \(legacy\)By effort/)
  legacy.click('Agent instances (legacy)')
  oldRoot = legacy.usage('L')
  assert.equal(tableOf(oldRoot, 'byAgent')['data-dimension'], 'byAgentType')
  assert.equal(tableOf(oldRoot, 'byAgent')['data-source'], 'byAgent')
  assert.match(textOf(findNode(oldRoot, n => n['data-legacy-agent'] !== undefined)), /has no Agent type data.*not by agent type/)
  assert.deepEqual(parentLabels(oldRoot, 'byAgent'), ['root', 'council-alpha'])
  assert.equal(rowTitleOf(rowOf(oldRoot, 'byAgent', 'root')), 'root')
  assert.equal(rowTitleOf(rowOf(oldRoot, 'byAgent', 'council-alpha')), 'council-alpha')
  assert.equal(findAllNodes(oldRoot, n => n.tag === 'tr' && n['data-kind'] === 'effort').length, 0)
  legacy.click('By model')
  oldRoot = legacy.usage('L')
  assert.deepEqual(parentLabels(oldRoot, 'byModel'), ['Legacy model'])
  assert.equal(legacy.requests.length, 1)
})

test('usage search matches labels, localized roles and effort names, and switching dimensions clears it', async t => {
  const host = fixture(t)
  host.usage('S')
  host.requests[0].reply(typedUsageReport())
  await setImmediate()
  const search = value => host.find('input', null, 0).onChange({ target: { value } })
  const view = (language = 'en') => host.usage('S', language)
  let root = view()
  search('high')
  root = view()
  assert.deepEqual(parentLabels(root, 'byModel'), ['p/alpha'])
  assert.deepEqual(effortLabels(root, 'byModel', 'p/alpha'), ['high', 'default'])
  assert.equal(rowToggleOf(rowOf(root, 'byModel', 'p/alpha'))['aria-expanded'], true)
  search('gamma')
  root = view()
  assert.deepEqual(parentLabels(root, 'byModel'), ['r/gamma'])
  assert.equal(effortLabels(root, 'byModel', 'r/gamma').length, 0)
  search('low')
  root = view()
  assert.deepEqual(parentLabels(root, 'byModel'), ['q/beta'])
  assert.deepEqual(effortLabels(root, 'byModel', 'q/beta'), ['low'])
  search('zzz')
  root = view()
  assert.equal(findAllNodes(root, n => n.tag === 'table' && ['byModel', 'byAgentType', 'byEffort'].includes(n['data-source'])).length, 0)
  const emptyNote = findNode(root, n => n.role === 'status' && hasClass(n, 'empty-note'))
  assert.equal(textOf(emptyNote), 'No matching groups.')
  assert.match(JSON.stringify(root), /Judge R/)

  host.click('By agent type')
  root = view()
  assert.equal(searchInput(root).value, '')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main', 'fixer', 'other'])
  search('main model')
  root = view()
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main'])
  search('fixer')
  root = view()
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['fixer'])
  search('high')
  root = view()
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main'])
  assert.ok(effortLabels(root, 'byAgentType', 'main').includes('high'))
  search('default / not recorded')
  root = view()
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main'])
  search('default')
  root = view()
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main'])
  search('其他')
  root = view('zh')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['other'])
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'other')), '其他')
  search('other')
  root = view('zh')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['other'])
  assert.equal(rowTitleOf(rowOf(root, 'byAgentType', 'other')), '其他')

  host.click('按思考强度')
  root = view('zh')
  assert.equal(searchInput(root).value, '')
  assert.deepEqual(parentLabels(root, 'byEffort'), ['high', 'low', 'default', 'medium'])
  search('默认')
  root = view('zh')
  assert.deepEqual(parentLabels(root, 'byEffort'), ['default'])
  assert.equal(rowTitleOf(rowOf(root, 'byEffort', 'default')), '默认/未记录')
  search('未记录')
  root = view('zh')
  assert.deepEqual(parentLabels(root, 'byEffort'), ['default'])
  search('medium')
  root = view('zh')
  assert.deepEqual(parentLabels(root, 'byEffort'), ['medium'])
  assert.equal(rowTitleOf(rowOf(root, 'byEffort', 'medium')), 'medium')
  host.click('按模型')
  root = view('zh')
  assert.equal(searchInput(root).value, '')
  assert.deepEqual(parentLabels(root, 'byModel'), ['p/alpha', 'q/beta', 'r/gamma'])

  root = view('en')
  search('high')
  root = view()
  assert.equal(rowToggleOf(rowOf(root, 'byModel', 'p/alpha'))['aria-expanded'], true)
  rowToggleOf(rowOf(root, 'byModel', 'p/alpha')).onClick()
  root = view()
  assert.equal(rowToggleOf(rowOf(root, 'byModel', 'p/alpha'))['aria-expanded'], false)
  assert.deepEqual(effortLabels(root, 'byModel', 'p/alpha'), [])
  search('')
  root = view()
  assert.deepEqual(parentLabels(root, 'byModel'), ['p/alpha', 'q/beta', 'r/gamma'])
  assert.equal(rowToggleOf(rowOf(root, 'byModel', 'p/alpha'))['aria-expanded'], false)
  assert.equal(host.requests.length, 1)
})

test('usage refresh is manual and single-flight; the same dataVersion keeps stats, expansion, search and dimension', async t => {
  const clock = fakeClock(), dom = quietDom()
  const host = fixture(t, defaultConfig(), {
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: dom.document, window: dom.window,
  })
  const v1 = typedUsageReport()
  const v2 = structuredClone(v1)
  v2.generatedAt = v1.generatedAt + 120000
  v2.dataVersion = 'hash-v2'
  v2.totals = { ...v2.totals, totalTokens: 9999, outputTokens: 999 }
  v2.byAgentType = v2.byAgentType.map(row => row.label === 'fixer'
    ? { ...row, outputTokens: 66, totalTokens: 333, efforts: row.efforts.map(effort => ({ ...effort, outputTokens: 66, totalTokens: 333 })) }
    : row)
  host.usage('S')
  assert.equal(host.requests.length, 1)
  assert.equal(host.requests[0].url, 'api/dsh-auto-slim/usage?sessionId=S')
  assert.equal(clock.timers.size, 1, 'only the bounded request timeout is scheduled')
  host.requests[0].reply(v1)
  await setImmediate()
  assert.equal(clock.timers.size, 0, 'a settled request clears its timeout')
  assert.equal(dom.events.filter(event => ['visibilitychange', 'focus', 'blur', 'pageshow', 'online'].includes(event.type)).length, 0)
  clock.advance(10 * 60 * 1000)
  for (const [target, type] of [['document', 'visibilitychange'], ['window', 'focus'], ['document', 'focus'], ['window', 'blur']]) {
    fireDom(dom, target, type)
  }
  let root = host.usage('S')
  assert.equal(host.requests.length, 1, 'nothing polls or reloads usage on its own')
  assert.equal(clock.timers.size, 0)
  assert.match(textOf(headerOf(root)), /never automatically/)
  assert.doesNotMatch(textOf(root), /Auto updating|Paused|Loading usage|Refreshed/)

  host.click('By agent type')
  root = host.usage('S')
  rowToggleOf(rowOf(root, 'byAgentType', 'main')).onClick()
  root = host.usage('S')
  assert.deepEqual(effortLabels(root, 'byAgentType', 'main'), [])
  rowToggleOf(rowOf(root, 'byAgentType', 'fixer')).onClick()
  root = host.usage('S')
  assert.deepEqual(effortLabels(root, 'byAgentType', 'fixer'), ['low'])
  host.find('input', null, 0).onChange({ target: { value: 'fixer' } })
  root = host.usage('S')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['fixer'])
  assert.deepEqual(effortLabels(root, 'byAgentType', 'fixer'), ['low'])

  const pending = host.click('Refresh usage')
  assert.equal(host.requests.length, 2)
  assert.equal(host.requests[1].url, 'api/dsh-auto-slim/usage?sessionId=S&refresh=1')
  assert.equal(host.requests[1].init.method, 'GET')
  assert.equal(clock.timers.size, 1)
  root = host.usage('S')
  assert.equal(root['aria-busy'], true)
  assert.equal(refreshButton(root).disabled, true)
  assert.equal(textOf(findNode(root, n => n.role === 'status')), 'Loading usage…')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['fixer'], 'old data stays visible while refreshing')
  refreshButton(root).onClick()
  assert.equal(host.requests.length, 2, 'no stacked request while refreshing')

  const same = structuredClone(v2)
  same.dataVersion = v1.dataVersion
  same.generatedAt = v1.generatedAt + 60000
  host.requests[1].reply(same)
  await pending
  assert.equal(clock.timers.size, 0)
  root = host.usage('S')
  assert.equal(root['aria-busy'], false)
  assert.equal(refreshButton(root).disabled, false)
  assert.equal(findAllNodes(root, n => n.role === 'alert').length, 0)
  assert.equal(textOf(findNode(root, n => hasClass(n, 'usage-meta'))),
    `Last generated ${stampOf(same.generatedAt)}Refreshed · no changes`)
  assert.equal(findNode(root, n => hasClass(n, 'usage-time'))['data-generated-at'], same.generatedAt)
  assert.equal(findNode(root, n => n.role === 'status')['data-outcome'], 'unchanged')
  assert.equal(searchInput(root).value, 'fixer')
  assert.equal(findNode(root, n => n.tag === 'button' && n.children?.[0] === 'By agent type')['aria-pressed'], true)
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['fixer'])
  assert.deepEqual(effortLabels(root, 'byAgentType', 'fixer'), ['low'])
  assert.deepEqual(metricsOf(rowOf(root, 'byAgentType', 'fixer'))['outputTokens'], '60')
  assert.equal(statsOf(root)['outputTokens'], '280')
  assert.doesNotMatch(textOf(root), /9,999|999/)

  const again = host.click('Refresh usage')
  assert.equal(host.requests.length, 3)
  assert.equal(host.requests[2].url, 'api/dsh-auto-slim/usage?sessionId=S&refresh=1')
  host.requests[2].reply(v2)
  await again
  root = host.usage('S')
  assert.equal(textOf(findNode(root, n => hasClass(n, 'usage-meta'))), `Last generated ${stampOf(v2.generatedAt)}Refreshed`)
  assert.equal(findNode(root, n => n.role === 'status')['data-outcome'], 'updated')
  assert.equal(findAllNodes(root, n => n.role === 'alert').length, 0)
  assert.equal(searchInput(root).value, 'fixer')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['fixer'])
  assert.equal(rowToggleOf(rowOf(root, 'byAgentType', 'fixer'))['aria-expanded'], true)
  assert.deepEqual(metricsOf(rowOf(root, 'byAgentType', 'fixer')), {
    calls: '2', totalTokens: '333', inputTotal: '200*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '66', reasoningTokens: 'Not reported',
  })
  assert.equal(metricsOf(effortRowsOf(root, 'byAgentType', 'fixer')[0])['outputTokens'], '66')
  host.find('input', null, 0).onChange({ target: { value: '' } })
  root = host.usage('S')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main', 'fixer', 'other'])
  assert.equal(rowToggleOf(rowOf(root, 'byAgentType', 'main'))['aria-expanded'], false, 'collapsed rows stay collapsed after data updates')
  assert.deepEqual(effortLabels(root, 'byAgentType', 'main'), [])
  assert.equal(rowToggleOf(rowOf(root, 'byAgentType', 'fixer'))['aria-expanded'], true, 'expanded rows stay expanded after data updates')
  assert.deepEqual(effortLabels(root, 'byAgentType', 'fixer'), ['low'])
  assert.equal(host.requests.length, 3)
})

test('usage refresh timeout aborts, retains the last good data and ignores the late response', async t => {
  const clock = fakeClock()
  const host = fixture(t, defaultConfig(), { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
  const first = typedUsageReport()
  host.usage('S')
  host.requests[0].reply(first)
  await setImmediate()
  let root = host.usage('S')
  assert.equal(clock.timers.size, 0)
  const pending = host.click('Refresh usage')
  assert.equal(host.requests.length, 2)
  assert.equal(clock.timers.size, 1)
  root = host.usage('S')
  assert.equal(root['aria-busy'], true)
  assert.match(heroText(root), /Execution tokens1,530/)
  clock.advance(12999)
  root = host.usage('S')
  assert.equal(root['aria-busy'], true, 'the timeout has not fired yet')
  assert.equal(host.requests[1].init.signal.aborted, false)
  clock.advance(1)
  root = host.usage('S')
  assert.equal(host.requests[1].init.signal.aborted, true)
  assert.equal(clock.timers.size, 0)
  assert.equal(root['aria-busy'], false)
  assert.equal(refreshButton(root).disabled, false)
  const staleMessage = `Refresh failed. Showing data from ${stampOf(first.generatedAt)}.`
  assert.equal(textOf(findNode(root, n => n.role === 'alert')), staleMessage)
  assert.match(heroText(root), /Execution tokens1,530/)
  assert.equal(findNode(root, n => hasClass(n, 'usage-time'))['data-generated-at'], first.generatedAt)
  assert.equal(findAllNodes(root, n => n.role === 'status').length, 0)

  const late = structuredClone(first)
  late.generatedAt += 5000
  late.dataVersion = 'late'
  late.totals = { ...late.totals, totalTokens: 424242 }
  host.requests[1].reply(late)
  await pending
  root = host.usage('S')
  assert.equal(heroText(root), 'Execution tokens1,530Main session1,200Subagents330')
  assert.equal(textOf(findNode(root, n => n.role === 'alert')), staleMessage)
  assert.doesNotMatch(textOf(root), /424,242/)

  const retry = host.click('Refresh usage')
  assert.equal(host.requests.length, 3)
  const fixed = structuredClone(first)
  fixed.generatedAt += 90000
  fixed.dataVersion = 'hash-fixed'
  fixed.totals = { ...fixed.totals, totalTokens: 2048 }
  host.requests[2].reply(fixed)
  await retry
  root = host.usage('S')
  assert.equal(findAllNodes(root, n => n.role === 'alert').length, 0)
  assert.match(heroText(root), /Execution tokens2,048/)
  assert.equal(findNode(root, n => n.role === 'status')['data-outcome'], 'updated')
  assert.equal(host.requests.length, 3)
})

test('usage first-load failures clear pending without data and recover on manual refresh', async t => {
  const clock = fakeClock()
  const host = fixture(t, defaultConfig(), { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
  let root = host.usage('A')
  assert.equal(root['aria-busy'], true)
  assert.equal(host.requests.length, 1)
  assert.equal(host.requests[0].url, 'api/dsh-auto-slim/usage?sessionId=A')
  assert.equal(textOf(findNode(root, n => n.role === 'status')), 'Loading usage…')
  clock.advance(13000)
  root = host.usage('A')
  assert.equal(host.requests[0].init.signal.aborted, true)
  assert.equal(root['aria-busy'], false)
  assert.equal(textOf(findNode(root, n => n.role === 'alert')), 'Could not load usage. Try again.')
  assert.doesNotMatch(textOf(root), /Refresh failed|No reported calls/)
  assert.equal(refreshButton(root).disabled, false)

  const retry = host.click('Refresh usage')
  assert.equal(host.requests.length, 2)
  assert.equal(host.requests[1].url, 'api/dsh-auto-slim/usage?sessionId=A&refresh=1')
  root = host.usage('A')
  assert.equal(root['aria-busy'], true)
  assert.equal(findAllNodes(root, n => n.role === 'alert').length, 0, 'the previous error clears while retrying')
  const report = typedUsageReport()
  report.sessionId = 'A'
  host.requests[1].reply(report)
  await retry
  root = host.usage('A')
  assert.equal(root['aria-busy'], false)
  assert.equal(findAllNodes(root, n => n.role === 'alert').length, 0)
  assert.match(heroText(root), /Execution tokens1,530/)

  const second = fixture(t)
  second.usage('B')
  second.requests[0].fail()
  await setImmediate()
  root = second.usage('B')
  assert.equal(root['aria-busy'], false)
  assert.equal(textOf(findNode(root, n => n.role === 'alert')), 'Could not load usage. Try again.')
  assert.equal(second.requests.length, 1)
})

test('usage switching session, epoch or unmounting aborts old requests and discards mismatched or stale responses', async t => {
  const labelled = (sessionId, name, version, generatedAt) => {
    const report = typedUsageReport()
    report.sessionId = sessionId
    report.dataVersion = version
    report.generatedAt = generatedAt
    report.byModel = report.byModel.map(row => ({ ...row, label: `${name}/${row.label}` }))
    return report
  }
  const clock = fakeClock()
  const host = fixture(t, defaultConfig(), { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
  host.usage('A')
  host.usage('B')
  assert.equal(host.requests.length, 2)
  assert.equal(host.requests[0].url, 'api/dsh-auto-slim/usage?sessionId=A')
  assert.equal(host.requests[1].url, 'api/dsh-auto-slim/usage?sessionId=B')
  assert.equal(host.requests[0].init.signal.aborted, true)
  assert.equal(clock.timers.size, 1)
  host.requests[1].reply(labelled('B', 'B', 'vb1', 2000000000000))
  await setImmediate()
  let root = host.usage('B')
  assert.deepEqual(parentLabels(root, 'byModel'), ['B/p/alpha', 'B/q/beta', 'B/r/gamma'])
  assert.equal(findNode(root, n => hasClass(n, 'usage-time'))['data-generated-at'], 2000000000000)

  host.requests[0].reply(labelled('A', 'A', 'va1', 1000000000000))
  await setImmediate()
  root = host.usage('B')
  assert.deepEqual(parentLabels(root, 'byModel'), ['B/p/alpha', 'B/q/beta', 'B/r/gamma'])
  assert.doesNotMatch(JSON.stringify(root), /A\/p\/alpha/)
  assert.equal(findAllNodes(root, n => n.role === 'alert').length, 0)
  assert.equal(findNode(root, n => hasClass(n, 'usage-time'))['data-generated-at'], 2000000000000)

  const refresh = host.click('Refresh usage')
  assert.equal(host.requests[2].url, 'api/dsh-auto-slim/usage?sessionId=B&refresh=1')
  const wrong = labelled('A', 'Wrong', 'vbad', 3000000000000)
  wrong.totals = { ...wrong.totals, totalTokens: 777777 }
  host.requests[2].reply(wrong)
  await refresh
  root = host.usage('B')
  assert.deepEqual(parentLabels(root, 'byModel'), ['B/p/alpha', 'B/q/beta', 'B/r/gamma'])
  assert.doesNotMatch(JSON.stringify(root), /Wrong|777,777/)
  assert.equal(textOf(findNode(root, n => n.role === 'alert')), `Refresh failed. Showing data from ${stampOf(2000000000000)}.`)
  assert.equal(refreshButton(root).disabled, false)

  const legacyRefresh = host.click('Refresh usage')
  assert.equal(host.requests[3].url, 'api/dsh-auto-slim/usage?sessionId=B&refresh=1')
  host.requests[3].reply(usageReport('Legacy accepted'))
  await legacyRefresh
  root = host.usage('B')
  assert.equal(findAllNodes(root, n => n.role === 'alert').length, 0)
  assert.deepEqual(parentLabels(root, 'byModel'), ['Legacy accepted'])
  assert.equal(host.requests.length, 4)

  const clock2 = fakeClock()
  const host2 = fixture(t, defaultConfig(), { setTimeout: clock2.setTimeout, clearTimeout: clock2.clearTimeout })
  host2.usage('E')
  host2.requests[0].reply(labelled('E', 'First', 'e1', 4000000000000))
  await setImmediate()
  let root2 = host2.usage('E')
  assert.deepEqual(parentLabels(root2, 'byModel'), ['First/p/alpha', 'First/q/beta', 'First/r/gamma'])
  const pending = host2.click('Refresh usage')
  assert.equal(host2.requests.length, 2)
  assert.equal(clock2.timers.size, 1)
  host2.events.get('connection/reset')()
  root2 = host2.usage('E')
  assert.equal(host2.requests.length, 3)
  assert.equal(host2.requests[1].init.signal.aborted, true)
  assert.equal(host2.requests[2].url, 'api/dsh-auto-slim/usage?sessionId=E')
  assert.equal(clock2.timers.size, 1)
  host2.requests[1].reply(labelled('E', 'StaleEpoch', 'stale', 4100000000000))
  await pending
  root2 = host2.usage('E')
  assert.equal(root2['aria-busy'], true)
  assert.doesNotMatch(JSON.stringify(root2), /StaleEpoch|First\//)
  host2.requests[2].reply(labelled('E', 'NewEpoch', 'e2', 4200000000000))
  await setImmediate()
  root2 = host2.usage('E')
  assert.deepEqual(parentLabels(root2, 'byModel'), ['NewEpoch/p/alpha', 'NewEpoch/q/beta', 'NewEpoch/r/gamma'])
  assert.doesNotMatch(JSON.stringify(root2), /StaleEpoch|First\//)
  assert.equal(clock2.timers.size, 0)

  const pendingUnmount = host2.click('Refresh usage')
  assert.equal(host2.requests.length, 4)
  assert.equal(clock2.timers.size, 1)
  host2.unmountUsage()
  assert.equal(host2.requests[3].init.signal.aborted, true)
  assert.equal(clock2.timers.size, 0)
  host2.requests[3].reply(labelled('E', 'AfterUnmount', 'u1', 4300000000000))
  await pendingUnmount
  assert.equal(host2.requests.length, 4)
})

test('usage follows completeness flags, sums available input parts and shows explicit zeros', async t => {
  const host = fixture(t)
  const missingRead = { calls: 3, inputTokens: 100, cacheWrite: 50, outputTokens: 30, reasoningTokens: 5, reasoningReportedCalls: 3,
    cacheReadReportedCalls: 0, cacheWriteReportedCalls: 3, totalTokens: 180, promptTokens: 999, cacheHitRate: 0,
    cacheHitRateComplete: false, reasoningComplete: true }
  const noInput = { calls: 2, inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 8, reasoningTokens: 0, reasoningReportedCalls: 2,
    cacheReadReportedCalls: 2, cacheWriteReportedCalls: 2, totalTokens: 8, promptTokens: 0, cacheHitRate: null,
    cacheHitRateComplete: false, reasoningComplete: true }
  const explicitZero = { calls: 1, inputTokens: 10, cacheRead: 0, cacheWrite: 0, outputTokens: 0, reasoningTokens: 0, reasoningReportedCalls: 1,
    cacheReadReportedCalls: 1, cacheWriteReportedCalls: 1, totalTokens: 10, promptTokens: 10, cacheHitRate: 0,
    cacheHitRateComplete: true, reasoningComplete: true }
  const unreported = { calls: 2, inputTokens: 20, cacheRead: 0, cacheWrite: 0, outputTokens: 10, reasoningTokens: 0, reasoningReportedCalls: 0,
    cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0, totalTokens: 30, promptTokens: 20, cacheHitRate: 0,
    cacheHitRateComplete: false, reasoningComplete: false }
  const partialReasoning = { calls: 4, inputTokens: 40, cacheRead: 40, cacheWrite: 0, outputTokens: 20, reasoningTokens: 0, reasoningReportedCalls: 1,
    cacheReadReportedCalls: 4, cacheWriteReportedCalls: 4, totalTokens: 100, promptTokens: 80, cacheHitRate: 0.5,
    cacheHitRateComplete: true, reasoningComplete: false }
  const flagIncomplete = { calls: 1, inputTokens: 10, cacheRead: 10, cacheWrite: 0, outputTokens: 5, reasoningTokens: 2, reasoningReportedCalls: 1,
    cacheReadReportedCalls: 1, cacheWriteReportedCalls: 1, totalTokens: 25, promptTokens: 20, cacheHitRate: 0.5,
    cacheHitRateComplete: false, reasoningComplete: true }
  const rows = [
    ['Missing read', missingRead], ['No input', noInput], ['Explicit zero', explicitZero],
    ['Unreported', unreported], ['Partial reasoning', partialReasoning], ['Flag incomplete', flagIncomplete],
  ]
  const report = typedUsageReport()
  report.byModel = rows.map(([label, fields]) => ({ label, ...fields, efforts: [] }))
  report.byAgentType = []
  report.byEffort = rows.map(([label, fields]) => ({ label, ...fields }))
  report.totals = explicitZero
  report.rootTotals = explicitZero
  report.subagentTotals = { calls: 0, totalTokens: 0 }
  report.judges = []
  host.usage('S')
  host.requests[0].reply(report)
  await setImmediate()
  let root = host.usage('S')
  assert.equal(heroText(root), 'Execution tokens10Main session10SubagentsNo reported calls yet')
  assert.deepEqual(statsOf(root), { inputTotal: '10', cacheHit: '0', cacheHitRate: '0%', outputTokens: '0', reasoningTokens: '0' })
  const cells = label => metricsOf(rowOf(root, 'byModel', label))
  assert.deepEqual(cells('Missing read'), {
    calls: '3', totalTokens: '180', inputTotal: '150*', cacheHit: '—',
    cacheHitRate: '—', outputTokens: '30', reasoningTokens: '5',
  })
  assert.deepEqual(cells('No input'), {
    calls: '2', totalTokens: '8', inputTotal: '0', cacheHit: '0', cacheHitRate: '—',
    outputTokens: '8', reasoningTokens: '0',
  })
  assert.deepEqual(cells('Explicit zero'), {
    calls: '1', totalTokens: '10', inputTotal: '10', cacheHit: '0', cacheHitRate: '0%', outputTokens: '0', reasoningTokens: '0',
  })
  assert.deepEqual(cells('Unreported'), {
    calls: '2', totalTokens: '30', inputTotal: '20*', cacheHit: 'Not reported',
    cacheHitRate: '—', outputTokens: '10', reasoningTokens: 'Not reported',
  })
  assert.deepEqual(cells('Partial reasoning'), {
    calls: '4', totalTokens: '100', inputTotal: '80', cacheHit: '40', cacheHitRate: '50%',
    outputTokens: '20', reasoningTokens: '0*',
  })
  assert.deepEqual(cells('Flag incomplete'), {
    calls: '1', totalTokens: '25', inputTotal: '20', cacheHit: '10', cacheHitRate: '≈50%',
    outputTokens: '5', reasoningTokens: '2',
  })
  const noInputCells = metricsOf(rowOf(root, 'byModel', 'No input'))
  host.click('By effort')
  root = host.usage('S')
  assert.deepEqual(parentLabels(root, 'byEffort'),
    ['Missing read', 'Partial reasoning', 'Unreported', 'Flag incomplete', 'Explicit zero', 'No input'])
  assert.deepEqual(metricsOf(rowOf(root, 'byEffort', 'No input')), noInputCells)
  assert.equal(host.requests.length, 1)
})

test('usage typed council drilldown renders confirmed seats with effort splits and hides unrecognized rows', async t => {
  const host = fixture(t)
  const report = typedUsageReport()
  const high = report.byModel[1].efforts[1]
  report.council = [
    { ...high, label: 'councillor-alpha', efforts: [{ ...high, label: 'high' }], unreported: 1 },
    { label: 'councillor-beta', calls: 0, totalTokens: 0, efforts: [], unreported: 2 },
    { ...high, label: 'private', efforts: [{ ...high, label: 'high' }], unreported: 0 },
  ]
  host.usage('S')
  host.requests[0].reply(report)
  await setImmediate()
  host.usage('S')
  host.click('By agent type')
  let root = host.usage('S')
  assert.deepEqual(parentLabels(root, 'byAgentType'), ['main', 'fixer', 'other'])
  assert.match(textOf(findNode(root, n => hasClass(n, 'council-filter'))), /Council only/)
  host.find('label').children[0].onChange({ target: { checked: true } })
  root = host.usage('S')
  assert.equal(tableOf(root, 'council')['data-dimension'], 'byAgentType')
  assert.equal(tableOf(root, 'council')['data-source'], 'council')
  assert.deepEqual(parentLabels(root, 'council'), ['councillor-alpha', 'councillor-beta'])
  assert.doesNotMatch(JSON.stringify(root), /private/)
  const seat = rowOf(root, 'council', 'councillor-alpha')
  assert.equal(rowTitleOf(seat), 'Seat alpha')
  assert.deepEqual(rowMetaOf(seat), ['Not reported × 1'])
  assert.equal(rowToggleOf(seat)['aria-expanded'], true)
  assert.deepEqual(effortLabels(root, 'council', 'councillor-alpha'), ['high'])
  const effort = effortRowsOf(root, 'council', 'councillor-alpha')[0]
  assert.equal(rowTitleOf(effort), 'high')
  assert.deepEqual(metricsOf(effort), metricsOf(seat))
  assert.equal(metricsOf(seat)['reasoningTokens'], '60*')
  const beta = rowOf(root, 'council', 'councillor-beta')
  assert.equal(textOf(beta), 'Seat betaNot reported × 2No reported calls yet')
  assert.deepEqual(metricsOf(beta), {})
  root = host.usage('S', 'zh')
  assert.equal(rowTitleOf(rowOf(root, 'council', 'councillor-alpha')), '席位 alpha')
  assert.equal(rowTitleOf(effortRowsOf(root, 'council', 'councillor-alpha')[0]), 'high')
  assert.ok(findNode(root, n => n.tag === 'h3' && textOf(n) === '议会明细'))
  assert.equal(host.requests.length, 1)
})

const screenshotRateBucket = {
  calls: 1349, inputTokens: 15000, cacheRead: 60000, cacheWrite: 5000, outputTokens: 12000,
  totalTokens: 92000, reasoningTokens: 1200, reasoningReportedCalls: 1000,
  cacheReadReportedCalls: 1341, cacheWriteReportedCalls: 0, cacheHitRate: 0.75, cacheHitRateComplete: false,
}

function meterReport(bucket, { label = 'p/meter', efforts = [] } = {}) {
  return {
    schemaVersion: 2, sessionId: 'S', generatedAt: 1766560000000, dataVersion: 'meter-v1',
    totals: bucket, rootTotals: bucket, subagentTotals: { calls: 0, totalTokens: 0 },
    byModel: [{ ...bucket, label, efforts: efforts.map(effort => ({ ...bucket, ...effort })) }],
    byEffort: efforts.map(effort => ({ ...bucket, ...effort })),
    byAgent: [], byAgentType: [], council: [], judges: [], unavailable: [], warnings: [],
    range: { sessionCount: 1, subagentCount: 0, activeSessionCount: 1, idleSessionCount: 0,
      excludedNonSubagentCount: 0, assistantWithoutUsage: 0 },
  }
}

function assertRateMeter(container, expected) {
  const { state, value, now, width, description, muted = false,
    label = 'Cache hit rate' } = expected
  const outer = findNode(container, node => hasClass(node, 'rate-meter'), 'missing rate meter')
  assert.equal(outer.tag, 'span')
  assert.equal(outer['data-state'], state)
  assert.equal(outer.title, label + ' · ' + description)
  const track = findNode(outer, node => hasClass(node, 'rate-track'), 'missing meter track')
  assert.equal(track.tag, 'span')
  assert.equal(track.className, 'rate-track')
  assert.equal(track.title, outer.title)
  if (now === null) {
    assert.equal(track.role, 'img')
    assert.equal(track['aria-label'], outer.title)
    for (const attribute of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext']) {
      assert.equal(Object.hasOwn(track, attribute), false, state + ': no ' + attribute + ' without a value')
    }
  } else {
    assert.equal(track.role, 'meter')
    assert.equal(track['aria-label'], label)
    assert.equal(track['aria-valuemin'], 0)
    assert.equal(track['aria-valuemax'], 100)
    assert.equal(track['aria-valuenow'], now)
    assert.equal(track['aria-valuetext'], description)
  }
  const fill = track.children.find(child => hasClass(child, 'rate-fill'))
  if (width === null) {
    assert.equal(fill, undefined, state + ': empty track without a value')
    assert.equal(track.children.length, 0)
  } else {
    assert.ok(fill, 'missing rate fill')
    assert.equal(fill.style.width, width)
    assert.equal(fill.children.length, 0)
  }
  const valueNode = findNode(outer, node => hasClass(node, 'rate-value'), 'missing rate value')
  assert.equal(valueNode['aria-hidden'], true)
  assert.equal(textOf(valueNode), value)
  assert.equal(hasClass(valueNode, 'cell-muted'), muted)
  assert.equal(findAllNodes(outer, node => hasClass(node, 'rate-partial')).length, 0,
    state + ': no rate-partial node')
}

test('usage rate meter exposes complete, partial, missing, no-prompt and explicit-zero states in summary and tables', async t => {
  const cases = [
    {
      label: 'full',
      bucket: { calls: 5, inputTokens: 300, cacheRead: 400, cacheWrite: 100, outputTokens: 72, totalTokens: 872,
        cacheReadReportedCalls: 5, cacheWriteReportedCalls: 5, cacheHitRate: 0.5 },
      expected: { state: 'full', value: '50%', now: 50, width: '50%', summary: '50%',
        description: '50%, complete value; cache read 5 / 5, cache write 5 / 5.' },
    },
    {
      label: 'screenshot partial with unreported writes',
      bucket: screenshotRateBucket,
      expected: { state: 'partial', value: '≈75%', now: 75, width: '75%', summary: '≈75%',
        description: 'Approximately 75%, reported partial value; cache read 1,341 / 1,349, cache write 0 / 1,349; calls without cache reads are excluded and unreported writes are not in the denominator.' },
    },
    {
      label: 'explicit false downgrades full counters to partial',
      bucket: { calls: 5, inputTokens: 300, cacheRead: 400, cacheWrite: 100, outputTokens: 72, totalTokens: 872,
        cacheReadReportedCalls: 5, cacheWriteReportedCalls: 5, cacheHitRate: 0.5, cacheHitRateComplete: false },
      expected: { state: 'partial', value: '≈50%', now: 50, width: '50%', summary: '≈50%',
        description: 'Approximately 50%, reported partial value; cache read 5 / 5, cache write 5 / 5; calls without cache reads are excluded and unreported writes are not in the denominator.' },
    },
    {
      label: 'missing without reported reads',
      bucket: { calls: 2, inputTokens: 8, cacheRead: 0, cacheWrite: 0, outputTokens: 0, totalTokens: 8,
        cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0, cacheHitRate: 0 },
      expected: { state: 'missing', value: '—', now: null, width: null, summary: '—', muted: true,
        description: 'Hit rate unavailable, not counted as zero; cache read 0 / 2, cache write 0 / 2.' },
    },
    {
      label: 'no prompt tokens',
      bucket: { calls: 2, inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 8, totalTokens: 8, promptTokens: 0,
        cacheReadReportedCalls: 2, cacheWriteReportedCalls: 2, cacheHitRate: null, cacheHitRateComplete: false },
      expected: { state: 'noPrompt', value: '—', now: null, width: null, summary: '—', muted: true,
        description: 'No input tokens, so the hit rate cannot be calculated; cache read 2 / 2, cache write 2 / 2.' },
    },
    {
      label: 'explicit zero stays complete',
      bucket: { calls: 1, inputTokens: 10, cacheRead: 0, cacheWrite: 0, outputTokens: 0, totalTokens: 10, promptTokens: 10,
        cacheReadReportedCalls: 1, cacheWriteReportedCalls: 1, cacheHitRate: 0, cacheHitRateComplete: true },
      expected: { state: 'full', value: '0%', now: 0, width: '0%', summary: '0%',
        description: '0%, complete value; cache read 1 / 1, cache write 1 / 1.' },
    },
  ]
  for (const { label, bucket, expected } of cases) {
    const host = fixture(t)
    host.usage('S')
    host.requests[0].reply(meterReport(bucket, { efforts: [{ label: 'high' }] }))
    await setImmediate()
    const root = host.usage('S')
    const stats = findNode(root, node => node.tag === 'dl' && hasClass(node, 'stats'))
    const stat = findNode(stats, node => node.tag === 'div' && node['data-stat'] === 'cacheHitRate', 'missing summary stat: ' + label)
    const dd = stat.children.find(child => child.tag === 'dd')
    assertRateMeter(dd, expected)
    assert.equal(statsOf(root)['cacheHitRate'], expected.summary, label)
    assert.equal(findAllNodes(stats, node => hasClass(node, 'rate-meter')).length, 1, label + ': one summary meter')
    const parent = rowOf(root, 'byModel', 'p/meter')
    assertRateMeter(cellsOf(parent).find(cell => cell['data-metric'] === 'cacheHitRate'), expected)
    assert.equal(metricsOf(parent)['cacheHitRate'], expected.summary, label + ': parent row')
    const effortRows = effortRowsOf(root, 'byModel', 'p/meter')
    assert.equal(effortRows.length, 1, label + ': expanded effort row')
    assertRateMeter(cellsOf(effortRows[0]).find(cell => cell['data-metric'] === 'cacheHitRate'), expected)
    assert.equal(metricsOf(effortRows[0])['cacheHitRate'], expected.summary, label + ': effort row')
    assert.equal(host.requests.length, 1)
  }
})

test('usage tables replace stacked hints with short inline markers and keep the reported partial rate when writes are unreported', async t => {
  const host = fixture(t)
  host.usage('S')
  host.requests[0].reply(meterReport(screenshotRateBucket, { efforts: [{ label: 'high' }] }))
  await setImmediate()
  let root = host.usage('S')
  const table = tableOf(root, 'byModel')
  assert.equal(findAllNodes(table, node => hasClass(node, 'cell-hint')).length, 0, 'tables do not stack hint lines')
  const parent = rowOf(root, 'byModel', 'p/meter')
  const effortRows = effortRowsOf(root, 'byModel', 'p/meter')
  assert.equal(effortRows.length, 1)
  const expectedCells = {
    calls: '1,349', totalTokens: '92,000', inputTotal: '80,000*', cacheHit: '60,000*',
    cacheHitRate: '≈75%', outputTokens: '12,000', reasoningTokens: '1,200*',
  }
  assert.deepEqual(metricsOf(parent), expectedCells)
  assert.deepEqual(metricsOf(effortRows[0]), expectedCells)
  const titles = {
    inputTotal: 'Partial coverage: not every call reported uncached input, cache read, and cache write.',
    cacheHit: 'Cache read coverage: 1,341 / 1,349 calls.',
    reasoningTokens: 'Reasoning reported coverage: 1,000 / 1,349 calls.',
  }
  for (const row of [parent, effortRows[0]]) {
    assert.equal(findAllNodes(row, node => hasClass(node, 'cell-hint')).length, 0)
    const cells = cellsOf(row)
    for (const [metric, title] of Object.entries(titles)) {
      const cell = cells.find(candidate => candidate['data-metric'] === metric)
      const marks = findAllNodes(cell, node => hasClass(node, 'cell-mark'))
      assert.equal(marks.length, 1, metric + ': exactly one inline mark')
      assert.equal(textOf(marks[0]), '*')
      assert.equal(marks[0].role, 'note')
      assert.equal(marks[0].title, title)
      assert.equal(marks[0]['aria-label'], title)
      assert.equal(findAllNodes(cell, node => hasClass(node, 'cell-hint')).length, 0)
    }
    for (const metric of ['calls', 'totalTokens', 'cacheHitRate', 'outputTokens']) {
      const cell = cells.find(candidate => candidate['data-metric'] === metric)
      assert.equal(findAllNodes(cell, node => hasClass(node, 'cell-mark')).length, 0, metric + ': no coverage mark')
    }
    assertRateMeter(cells.find(candidate => candidate['data-metric'] === 'cacheHitRate'), {
      state: 'partial', value: '≈75%', now: 75, width: '75%',
      description: 'Approximately 75%, reported partial value; cache read 1,341 / 1,349, cache write 0 / 1,349; calls without cache reads are excluded and unreported writes are not in the denominator.',
    })
  }
  const header = findNode(table, node => node.tag === 'th' && node['data-column'] === 'cacheHitRate')
  assert.equal(header.title, 'A complete value needs fully reported cache reads and writes with input present. When cache reads or writes are not fully reported (incomplete coverage), ≈ and stripes mark an estimate; unreported calls are not counted. No input or no usable report shows —, never 0. Hover for cache read / write coverage.')
  assert.equal(statsOf(root)['cacheHitRate'], '≈75%')
  assert.ok(metricsText(root).includes('Cache hit rate≈75% · Reported partial value · Read 1,341 / 1,349 · Write 0 / 1,349'))

  root = host.usage('S', 'zh')
  const zhTable = tableOf(root, 'byModel')
  assert.equal(findAllNodes(zhTable, node => hasClass(node, 'cell-hint')).length, 0)
  const zhParent = rowOf(root, 'byModel', 'p/meter')
  const zhEffort = effortRowsOf(root, 'byModel', 'p/meter')[0]
  assert.deepEqual(metricsOf(zhParent), {
    calls: '1,349', totalTokens: '92,000', inputTotal: '80,000*', cacheHit: '60,000*',
    cacheHitRate: '≈75%', outputTokens: '12,000', reasoningTokens: '1,200*',
  })
  assert.deepEqual(metricsOf(zhEffort), metricsOf(zhParent))
  const zhTitles = {
    inputTotal: '部分覆盖：并非每次调用都上报了未缓存输入、缓存读和缓存写。',
    cacheHit: '缓存读覆盖：1,341 / 1,349 次调用。',
    reasoningTokens: '推理上报覆盖：1,000 / 1,349 次调用。',
  }
  for (const row of [zhParent, zhEffort]) {
    const cells = cellsOf(row)
    for (const [metric, title] of Object.entries(zhTitles)) {
      const mark = findNode(cells.find(candidate => candidate['data-metric'] === metric), node => hasClass(node, 'cell-mark'))
      assert.equal(textOf(mark), '*')
      assert.equal(mark.title, title)
      assert.equal(mark['aria-label'], title)
    }
  }
  assertRateMeter(cellsOf(zhParent).find(candidate => candidate['data-metric'] === 'cacheHitRate'), {
    state: 'partial', value: '≈75%', now: 75, width: '75%',
    label: '缓存命中率',
    description: '约 75%，已上报部分值；缓存读 1,341 / 1,349，缓存写 0 / 1,349；缺缓存读的调用不纳入；未上报的缓存写不进分母，仅供参考。',
  })
  assert.equal(statsOf(root)['cacheHitRate'], '≈75%')
  assert.ok(metricsText(root).includes('缓存命中率≈75% · 已上报部分值 · 读 1,341 / 1,349 · 写 0 / 1,349'))
  assert.equal(findNode(zhTable, node => node.tag === 'th' && node['data-column'] === 'cacheHitRate').title,
    '完整值需要缓存读写均完整上报且有输入。缓存读写未完整上报（覆盖率不完整）时显示 ≈ 与斜纹近似值，未上报部分不计入。没有输入或没有可估算的上报时显示 —，不按 0 计。悬停可查看缓存读 / 写覆盖。')
  assert.equal(host.requests.length, 1)
})

function parseCssRules(css, start = 0, end = css.length, context = []) {
  const rules = []
  let index = start
  while (index < end) {
    const open = css.indexOf('{', index)
    if (open === -1 || open >= end) break
    const selector = css.slice(index, open).trim()
    let depth = 1, cursor = open + 1
    while (cursor < end && depth > 0) {
      if (css[cursor] === '{') depth++
      else if (css[cursor] === '}') depth--
      cursor++
    }
    assert.equal(depth, 0, 'unclosed CSS block: ' + selector)
    const bodyEnd = cursor - 1
    if (selector.startsWith('@media') || selector.startsWith('@container')) {
      rules.push(...parseCssRules(css, open + 1, bodyEnd, [...context, selector]))
    } else {
      rules.push({ selector, body: css.slice(open + 1, bodyEnd), context })
    }
    index = cursor
  }
  return rules
}

function cssDeclarations(body) {
  return Object.fromEntries(body.split(';').filter(Boolean).map(part => {
    const colon = part.indexOf(':')
    return [part.slice(0, colon).trim(), part.slice(colon + 1).trim()]
  }))
}

function cssRule(rules, selector, inContext = null) {
  const rule = rules.find(item => item.selector === selector &&
    (inContext === null ? item.context.length === 0 : item.context.some(context => context.includes(inContext))))
  assert.ok(rule, 'missing CSS rule ' + selector + (inContext ? ' in ' + inContext : ''))
  return cssDeclarations(rule.body)
}

test('settings CSS matches host card material and stacks fields inside the real options column', t => {
  const styles = []
  const document = {
    querySelector: () => null,
    createElement() {
      return {
        setAttribute() {},
        set textContent(value) { styles.push(value) },
      }
    },
    head: { appendChild() {} },
  }
  const host = fixture(t, defaultConfig(), { document })
  assert.equal(styles.length, 1)
  const rules = parseCssRules(styles[0])
  const panel = cssRule(rules, '.das.settings .panel')
  assert.equal(panel.background, 'var(--dsw-alias-settings-card-fill,var(--base))')
  assert.equal(panel['border-radius'], 'var(--dsw-radius-xl,16px)')
  assert.equal(panel.padding, '12px 14px')
  assert.equal(panel['background-image'], 'none')
  assert.equal(cssRule(rules, '.das.settings .lead')['background-image'], 'none')
  assert.equal(cssRule(rules, '.das.settings h2')['font-size'], '16px')
  assert.equal(cssRule(rules, '.das.settings h2')['font-weight'], '500')
  assert.equal(cssRule(rules, '.das.settings .judge-fields')['grid-template-columns'], 'repeat(auto-fit,minmax(min(100%,7rem),1fr))')
  assert.equal(cssRule(rules, '.das.settings .grid')['grid-template-columns'], 'repeat(auto-fit,minmax(min(100%,9rem),1fr))')
  assert.ok(!rules.some(r => r.context.includes('width < 640px') && r.selector.includes('.das.settings .grid')))
  assert.equal(cssRule(rules, '.das.settings .preset-select')['max-width'], '12rem')
  assert.ok(!rules.some(r => r.selector.includes('.preset-select') && cssDeclarations(r.body)['flex-basis'] === '100%'))
  assert.equal(cssRule(rules, '.das.settings .preset-fields').display, 'grid')
  assert.equal(cssRule(rules, '.das.settings .preset-fields>.preset-controls').width, '100%')
  assert.equal(cssRule(rules, '.das.settings .tool-scope select').width, '5rem')
  const scopeGroup = cssRule(rules, '.das.settings .tool-scope-group')
  assert.equal(scopeGroup.display, 'contents')
  const scopeIds = cssRule(rules, '.das.settings .tool-scope-ids')
  assert.equal(scopeIds.display, 'block')
  assert.equal(scopeIds.flex, '1 0 100%')
  assert.equal(cssRule(rules, '.das.settings .setting-line.prompt-tools')['align-items'], 'baseline')
  assert.equal(cssRule(rules, '.das.settings .tab-count', 'width < 430px').display, 'none')
  assert.equal(cssRule(rules, '.das.settings .trigger-options', 'width < 430px')['flex-direction'], 'column')
  assert.equal(cssRule(rules, '.das.settings .role-toggle').width, '100%')
  assert.equal(cssRule(rules, '.das.settings .model-check-table td[data-label]::before', 'max-width:540px').content, "attr(data-label) ' · '")
  const genericButton = cssRule(rules, '.das.settings :where(button:not(.switch):not(.role-toggle))')
  assert.equal(genericButton.background, 'transparent', 'zero-specificity generic rule cannot repaint primary or quiet buttons')
  assert.equal(genericButton['min-height'], '34px')
  assert.equal(cssRule(rules, '.das.settings button.primary').background, 'var(--dsw-alias-button-primary-fill,var(--accent))')
  assert.equal(cssRule(rules, '.das.settings :where(button:not(.switch):not(.role-toggle):not(:disabled):hover,.switch:not(:disabled):hover,.role-toggle:hover)').background,
    'var(--dsw-alias-interactive-bg-hover,var(--soft))')
  assert.equal(cssRule(rules, '.das.settings :where(input:not([type=checkbox]):not([type=radio]),select)').background,
    'var(--dsw-alias-bg-layer-1,var(--base))')
  assert.equal(cssRule(rules, '.das.settings textarea')['font-size'], '13px')
  assert.equal(cssRule(rules, '.das footer').position, 'sticky')
  assert.equal(rules.some(rule => rule.selector === '.das.settings footer' && cssDeclarations(rule.body).position), false,
    'settings footer styling leaves the sticky position intact')
  const footerHelp = cssRule(rules, '.das.settings footer>.help')
  assert.equal(footerHelp.position, undefined, 'footer help stays in flow instead of floating above the footer')
  assert.equal(footerHelp.bottom, undefined)
  assert.equal(footerHelp['inset-inline'], undefined)
  assert.equal(footerHelp['z-index'], undefined)
  assert.equal(footerHelp['box-shadow'], undefined)
  assert.equal(footerHelp['pointer-events'], undefined)
  assert.equal(footerHelp.border, '.5px solid var(--line)')
  assert.equal(footerHelp['border-radius'], '8px')
  assert.equal(footerHelp.background, 'var(--soft)')
  const settingsHelp = cssRule(rules, '.das.settings .help')
  assert.equal(settingsHelp['min-height'], 'calc(3em + 10px)')
  assert.equal(settingsHelp.padding, '5px 10px')
  assert.equal(rules.some(rule => rule.selector === '.das.settings .help[hidden]'), false)
  const tree = host.render()
  const footer = findNode(tree, n => n.tag === 'footer')
  const rowNode = footer.children.find(child => hasClass(child, 'row'))
  const aside = findNode(footer, n => n.tag === 'aside' && hasClass(n, 'help'))
  assert.ok(rowNode)
  assert.ok(footer.children.indexOf(aside) > footer.children.indexOf(rowNode), 'help renders after the footer controls row')
  assert.equal(aside.hidden, undefined)
  assert.equal(aside['data-active'], false)
  const schemeControl = cssRule(rules, '.das.menu .scheme-control')
  assert.equal(schemeControl.display, 'flex')
  assert.equal(schemeControl['align-items'], 'center')
  assert.equal(schemeControl['justify-content'], 'space-between')
  assert.equal(schemeControl['flex-wrap'], undefined)
  assert.equal(schemeControl.gap, '8px')
  assert.equal(schemeControl.padding, '6px 8px')
  assert.equal(schemeControl['white-space'], 'nowrap')
  const schemeSelect = cssRule(rules, '.das.menu .scheme-control select')
  assert.equal(schemeSelect.flex, '0 1 6rem')
  assert.equal(schemeSelect.width, '6rem')
  assert.equal(schemeSelect['min-width'], '0')
  assert.equal(schemeSelect['max-width'], '6rem')
  assert.equal(schemeSelect['margin-top'], '0')
  assert.equal(schemeSelect['font-size'], '13px')
  assert.equal(schemeSelect['font-weight'], '400')
  assert.equal(schemeSelect['min-height'], '32px')
  assert.equal(schemeSelect.padding, '5px 8px')
  assert.equal(schemeSelect['text-overflow'], 'ellipsis')
  const memberTable = cssRule(rules, '.das.settings .member-tool-table')
  assert.equal(memberTable.width, '100%')
  assert.equal(memberTable['table-layout'], 'fixed')
  assert.equal(memberTable['border-collapse'], 'collapse')
  assert.equal(memberTable['font-size'], '12.5px')
  const memberTh = cssRule(rules, '.das.settings .member-tool-table th')
  assert.equal(memberTh.width, '8.5rem')
  assert.equal(memberTh['text-align'], 'start')
  assert.equal(memberTh['vertical-align'], 'top')
  assert.equal(memberTh.color, 'var(--muted)')
  assert.equal(memberTh['white-space'], 'nowrap')
  assert.match(memberTh['border-right'], /solid/)
  assert.match(memberTh['border-bottom'], /solid/)
  const memberTd = cssRule(rules, '.das.settings .member-tool-table td')
  assert.equal(memberTd.padding, '4px 8px')
  assert.equal(memberTd['vertical-align'], 'top')
  assert.match(memberTd['border-bottom'], /solid/)
  assert.equal(cssRule(rules, '.das.settings .member-tool').display, 'flex')
  assert.equal(cssRule(rules, '.das.settings .member-tool input[type=checkbox]').width, '15px')
  assert.equal(cssRule(rules, '.das.settings .member-tool input[type=checkbox]').height, '15px')
  const memberId = cssRule(rules, '.das.settings .member-tool-id')
  assert.match(memberId['font-family'], /monospace/)
  assert.equal(memberId['font-size'], '12px')
  assert.equal(memberId['overflow-wrap'], 'anywhere')
  for (const removed of ['.das.settings .member-intro', '.das.settings .member-tools', '.das.settings .member-tool-main',
    '.das.settings .member-tool-line', '.das.settings .member-tool .member-tag', '.das.settings .member-tool-note',
    '.das.settings .member-tool-sources', '.das.settings .member-tool-group', '.das.settings .member-tool-source']) {
    assert.equal(rules.some(rule => rule.selector === removed), false, removed + ' is removed')
  }
  assert.equal(rules.some(rule => rule.selector === '.das .judge-fields'
    && rule.context.some(context => context.includes('min-width:600px'))), false,
  'the unreachable four-column judge breakpoint stays removed')
})

test('usage CSS keeps tables compact and gives the rate meter solid and striped fills', t => {
  const styles = []
  const document = {
    querySelector: () => null,
    createElement() {
      return {
        setAttribute() {},
        set textContent(value) { styles.push(value) },
      }
    },
    head: { appendChild() {} },
  }
  fixture(t, defaultConfig(), { document })
  assert.equal(styles.length, 1)
  const rules = parseCssRules(styles[0])

  const usage = cssRule(rules, '.das.usage')
  assert.equal(usage['max-width'], '1200px')
  assert.equal(usage.padding, '22px clamp(14px,3.2%,36px) 40px')
  assert.equal(usage.gap, '18px')
  assert.equal(cssRule(rules, '.das.usage .usage-note')['max-width'], '100ch')
  for (const [selector, old] of [['.das.usage', '960px'], ['.das.usage .usage-note', '66ch']]) {
    for (const rule of rules.filter(item => item.selector === selector)) {
      assert.notEqual(cssDeclarations(rule.body)['max-width'], old, selector + ' no longer uses ' + old)
    }
  }
  const panel = cssRule(rules, '.das.usage .panel')
  assert.equal(panel.padding, '20px 22px')
  assert.equal(panel.border, '.5px solid var(--dsw-alias-settings-card-stroke,var(--line))')
  assert.equal(panel['border-radius'], 'var(--dsw-radius-xl,16px)')
  assert.equal(cssRule(rules, '.das.usage .panel', 'max-width:640px').padding, '16px 14px')
  assert.equal(cssRule(rules, '.das.usage .panel', 'max-width:375px').padding, '14px 12px')
  assert.equal(cssRule(rules, '.das.usage .stack').gap, '14px')
  assert.equal(cssRule(rules, '.das.usage h2')['font-size'], '20px')
  assert.equal(cssRule(rules, '.das.usage .hero').gap, '18px')
  assert.equal(cssRule(rules, '.das.usage .meter').height, '8px')

  const tableCells = cssRule(rules, '.das.usage .dim-table th,.das.usage .dim-table td')
  assert.equal(tableCells.padding, '8px 7px')
  assert.equal(tableCells['vertical-align'], 'middle')
  assert.equal(tableCells['text-align'], 'start')
  assert.equal(cssRule(rules, '.das.usage .dim-table thead th').padding, '8px 7px')
  assert.equal(cssRule(rules, '.das.usage .dim-table .group-col')['min-width'], '200px')
  const rowToggle = cssRule(rules, '.das.usage .row-toggle')
  assert.equal(rowToggle['min-height'], '26px')
  assert.equal(rowToggle.padding, '3px 7px')
  assert.equal(cssRule(rules, '.das.usage .row-heading').display, 'flex')
  assert.equal(cssRule(rules, '.das.usage .row-meta').display, 'inline-flex')
  const cellMark = cssRule(rules, '.das.usage .cell-mark')
  assert.equal(cellMark.display, 'inline-block')
  assert.equal(cellMark['font-size'], '11px')
  assert.equal(cellMark['margin-inline-start'], '2px')
  assert.equal(cellMark.cursor, 'help')
  assert.equal(cellMark['white-space'], 'nowrap')
  assert.equal(cellMark['vertical-align'], 'middle')
  assert.equal(rules.some(rule => rule.selector.includes('.dim-table') && rule.selector.includes('.cell-hint')), false,
    'tables no longer stack .cell-hint rows')
  const stats = cssRule(rules, '.das.usage dl.stats')
  assert.equal(stats.display, 'grid')
  assert.equal(stats['grid-template-columns'], 'repeat(5,minmax(0,1fr))')
  assert.equal(stats.gap, '10px')
  const statCell = cssRule(rules, '.das.usage dl.stats>div')
  assert.equal(statCell.padding, '10px 12px 11px')
  assert.equal(statCell['border-radius'], '12px')
  assert.equal(rules.some(rule => rule.selector === '.das.usage dl.stats>[data-stat=cacheHitRate]' && rule.context.length === 0), false,
    'no base cacheHitRate column span')
  assert.equal(cssRule(rules, '.das.usage dl.stats', 'max-width:760px')['grid-template-columns'], 'repeat(4,minmax(0,1fr))')
  assert.equal(cssRule(rules, '.das.usage dl.stats>[data-stat=cacheHitRate]', 'max-width:760px')['grid-column'], 'span 2')
  assert.equal(cssRule(rules, '.das.usage dl.stats', 'max-width:640px')['grid-template-columns'], 'repeat(2,minmax(0,1fr))')
  for (const removed of ['data-auto-statistics', 'data-aux-kind', 'data-decision-source', 'data-decision-level', 'auto-counts']) {
    assert.equal(rules.some(rule => rule.selector.includes(removed)), false, 'removed AutoStatistics style is gone: ' + removed)
  }
  const autoTable = cssRule(rules, '.das.usage .auto-table')
  assert.equal(autoTable.width, '100%')
  assert.equal(autoTable['border-collapse'], 'collapse')
  assert.equal(cssRule(rules, '.das.usage .auto-table th,.das.usage .auto-table td').padding, '7px 10px')
  assert.equal(cssRule(rules, '.das.usage .auto-root-metric strong')['font-size'], '17px')
  assert.ok(rules.some(rule => rule.selector === '.das.usage .auto-summary-totals'))
  assert.ok(rules.some(rule => rule.selector === '.das.usage .auto-table .cell-hint'))
  const metrics = cssRule(rules, '.das.usage dl.metrics')
  assert.equal(metrics.gap, '10px 16px')
  assert.equal(metrics.padding, '12px 14px')
  assert.equal(metrics['border-radius'], '12px')
  assert.equal(cssRule(rules, '.das.usage .view-head h3')['font-size'], '15px')

  const meter = cssRule(rules, '.das.usage .rate-meter')
  assert.equal(meter.display, 'inline-flex')
  assert.equal(meter['align-items'], 'center')
  const track = cssRule(rules, '.das.usage .rate-track')
  assert.equal(track.width, '64px')
  assert.equal(cssRule(rules, '.das.usage dl.stats .rate-track').width, 'auto')
  assert.equal(track.height, '8px')
  assert.equal(track['border-radius'], '999px')
  assert.equal(track.overflow, 'hidden')
  const fill = cssRule(rules, '.das.usage .rate-fill')
  assert.equal(fill.height, '100%')
  assert.equal(fill.background, 'var(--accent)')
  const striped = cssRule(rules, '.das.usage .rate-meter[data-state=partial] .rate-fill')
  assert.ok(striped.background.startsWith('repeating-linear-gradient(135deg,var(--accent) 0 3px,transparent 3px 7px)'),
    'partial fills use a striped approximation')
  assert.equal(rules.some(rule => rule.selector.includes('rate-partial')), false, 'no rate-partial CSS remains')
  assert.equal(cssRule(rules, '.das.usage .rate-value')['white-space'], 'nowrap')
  const forcedFill = cssRule(rules, '.das.usage .rate-fill', 'forced-colors:active')
  assert.equal(forcedFill.background, 'Highlight')
  const forcedStripes = cssRule(rules, '.das.usage .rate-meter[data-state=partial] .rate-fill', 'forced-colors:active')
  assert.ok(forcedStripes.background.startsWith('repeating-linear-gradient(135deg,Highlight 0 3px,Canvas 3px 7px)'),
    'forced colors keep the partial fill distinguishable')
})

test('preset controls share the row below the master switch and rename or delete only in the draft', async t => {
  const config = defaultConfig()
  config.activeScheme = 'A'
  config.schemes = [
    { id: 'default', name: '' },
    { id: 'A', name: 'Audit' },
    { id: 'B', name: 'Build' },
  ]
  const host = fixture(t, config)
  const root = host.render('en')
  const overview = findNode(root, node => hasClass(node, 'overview-panel'))
  assert.equal(overview.children[0].className, 'row')
  assert.match(textOf(overview.children[0]), /Enable delegation/)
  assert.ok(hasClass(overview.children.at(-1), 'preset-fields'))
  assert.equal(findAllNodes(root, node => node.tag === 'label' && node.children[0] === 'Preset name').length, 0)
  const controls = host.group('preset-controls')
  assert.equal(controls[0], host.find('label', 'Active preset'))
  assert.deepEqual(controls.slice(1).map(textOf), ['New', 'Duplicate', 'Delete', 'Rename'])
  assert.ok(!host.find('button', 'Delete').disabled)
  assert.ok(!host.find('button', 'Rename').disabled)

  host.click('Rename')
  host.render()
  assert.equal(host.find('label', 'New name').children[1].value, 'Audit')
  host.change('New name', 'Pending')
  host.click('Cancel')
  host.render()
  assert.equal(host.scheme().name, 'Audit')
  assert.equal(findAllNodes(host.render(), node => node.tag === 'label' && node.children[0] === 'New name').length, 0)

  host.click('Rename')
  host.render()
  host.change('New name', 'Renamed')
  host.click('Save name')
  host.render()
  assert.equal(host.scheme().name, 'Renamed')
  assert.equal(host.scheme().id, 'A')
  assert.equal(host.page().dirty, true)
  assert.equal(host.writes.length, 0)

  host.click('Rename')
  host.render()
  host.change('New name', 'Uncommitted')
  host.change('Active preset', 'B')
  assert.equal(findAllNodes(host.render(), node => node.tag === 'label' && node.children[0] === 'New name').length, 0)
  assert.equal(host.scheme().id, 'B')
  host.change('Active preset', 'A')
  assert.equal(host.scheme().name, 'Renamed')

  host.click('Delete')
  host.render()
  assert.match(textOf(findNode(host.render(), node => node.role === 'alert')), /Deleting “Renamed”/)
  assert.ok(host.find('button', 'Confirm deletion'))
  assert.ok(host.find('button', 'Cancel'))
  host.click('Cancel')
  host.render()
  assert.throws(() => host.find('button', 'Confirm deletion'))
  assert.equal(host.scheme().id, 'A')
  host.click('Delete')
  host.render()
  host.click('Confirm deletion')
  host.render()
  assert.equal(host.scheme().id, 'default')
  assert.equal(host.page().config.schemes.some(scheme => scheme.id === 'A'), false)
  assert.equal(host.find('button', 'Delete').disabled, true)
  assert.equal(host.find('button', 'Rename').disabled, true)
  assert.match(host.find('button', 'Rename')['aria-description'], /default.*cannot be renamed/i)
  assert.equal(host.writes.length, 0)
  await host.click('Save changes')
  assert.deepEqual(host.snapshot.value.schemes.map(scheme => scheme.id), ['default', 'B'])
  assert.equal(host.snapshot.value.activeScheme, 'default')
})

test('specialist count and rendered role tables contain the same unique roles', () => {
  const literal = name => {
    const match = script.match(new RegExp(`^    const ${name} = (\\[[\\s\\S]*?\\])`, 'm'))
    assert.ok(match, `missing client ${name} list`)
    return runInNewContext(match[1])
  }
  const roles = literal('roles'), roleOrder = literal('roleOrder')
  assert.equal(new Set(roles).size, roles.length, 'roles has duplicates')
  assert.equal(new Set(roleOrder).size, roleOrder.length, 'roleOrder has duplicates')
  assert.deepEqual([...roles].sort(), [...roleOrder].sort())
  assert.deepEqual([...roles].sort(), [...AGENT_IDS].sort())
})

test('council seats and the independent synthesizer expose inline MCP scope controls', async t => {
  const config = defaultConfig()
  config.schemes[0].council = {
    seats: Object.fromEntries(['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map(id => [id, {
      enabled: true, externalTools: id === 'beta' ? ['docs'] : 'all',
    }])),
    synthesizer: { externalTools: 'all' },
  }
  const host = fixture(t, config)
  host.render()
  let root = host.tab('council')
  const scopeSelects = tree => findAllNodes(tree, node => node.tag === 'select' && node['aria-label'] === 'External tools')
  let selects = scopeSelects(root)
  assert.equal(selects.length, 6)
  const councilPanel = findNode(root, node => node.id === 'das-panel-council')
  const promptRows = findAllNodes(councilPanel, node => hasClass(node, 'setting-line') && hasClass(node, 'prompt-tools'))
  assert.equal(promptRows.length, 6)
  assert.ok(promptRows.every(row => row.children.length === 2 && row.children[0].className === 'route-prompt'
    && row.children[1].className === 'tool-scope-group'))
  assert.ok(selects.every(select => select.style.width === '5rem' && !select.disabled))
  assert.deepEqual(selects.map(select => select.value), ['all', 'selected', 'all', 'all', 'all', 'all'])
  assert.equal(findAllNodes(root, node => node.tag === 'summary' && textOf(node) === 'External tools').length, 0)
  let idLabels = findAllNodes(root, node => hasClass(node, 'tool-scope-ids'))
  assert.equal(idLabels.length, 1)
  assert.equal(findNode(idLabels[0], node => node.tag === 'textarea').value, 'docs')

  selects[0].onChange({ target: { value: 'selected' } })
  root = host.render('en')
  const customRow = findNode(findNode(root, node => node.id === 'das-panel-council'), node => hasClass(node, 'prompt-tools'))
  assert.equal(customRow.children.length, 2)
  assert.deepEqual(customRow.children[1].children.map(node => node.className), ['tool-scope', 'tool-scope-ids'])
  idLabels = findAllNodes(root, node => hasClass(node, 'tool-scope-ids'))
  assert.equal(idLabels.length, 2)
  findNode(idLabels[0], node => node.tag === 'textarea').onChange({ target: { value: 'docs\nalpha\n' } })
  host.render()
  selects = scopeSelects(host.render('en'))
  selects.at(-1).onChange({ target: { value: 'selected' } })
  root = host.render('en')
  idLabels = findAllNodes(root, node => hasClass(node, 'tool-scope-ids'))
  assert.equal(idLabels.length, 3)
  findNode(idLabels.at(-1), node => node.tag === 'textarea').onChange({ target: { value: 'docs\nsynth\n' } })
  host.render()
  await host.click('Save changes')
  const saved = active(host.snapshot.value).council
  assert.deepEqual(saved.seats.alpha.externalTools, ['docs', 'alpha'])
  assert.deepEqual(saved.seats.beta.externalTools, ['docs'])
  assert.deepEqual(saved.synthesizer.externalTools, ['docs', 'synth'])

  host.render('en')
  host.useMain(true)
  root = host.render('en')
  assert.equal(scopeSelects(root).length, 5)
  assert.throws(() => host.find('fieldset', 'Independent synthesizer'))
  host.useMain(false)
  host.click('Read-only seat · alpha')
  root = host.render('en')
  const alphaRow = findNode(root, node => node['data-seat'] === 'alpha')
  assert.equal(findAllNodes(alphaRow, node => node.tag === 'select' && node['aria-label'] === 'External tools').length, 0)
  host.click('Enable council')
  root = host.render('en')
  selects = scopeSelects(root)
  assert.ok(selects.length > 0 && selects.every(select => select.disabled))
})

test('member permission defaults reflect each role preset external tool scope', async t => {
  const config = defaultConfig()
  const seats = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
  config.externalToolPolicies = { docs: 'read-only' }
  Object.assign(config.schemes[0].specialists.designer, { externalTools: ['design'] })
  config.schemes[0].council = {
    seats: Object.fromEntries(seats.map(id => [id, { externalTools: id === 'alpha' ? ['docs'] : ['other'] }])),
    synthesizer: { externalTools: ['docs'] },
  }
  const host = fixture(t, config)
  host.tab('memberPermissions')
  const docsTool = { id: 'mcp__docs__read_page', kind: 'mcp', service: 'docs', required: [],
    defaults: memberGroups, selectable: memberGroups }
  await refreshMemberTools(host, [...memberTools, docsTool])
  let box = host.find('input', docsTool.id)
  assert.equal(box.checked, false)
  assert.equal(box['aria-checked'], 'mixed')
  assert.equal(memberGroupIndeterminate(box), true)

  host.change('Member', 'designer')
  box = host.find('input', docsTool.id)
  assert.equal(box.checked, false)
  assert.equal(box['aria-checked'], undefined)
  host.tab('specialists')
  descendants(host.render('en')).filter(node => hasClass(node, 'role-toggle'))[roleOrder.indexOf('designer')].onClick()
  host.render('en')
  host.choose('External tools', 'all')
  host.tab('memberPermissions')
  box = host.find('input', docsTool.id)
  assert.equal(box.checked, true)
  assert.equal(host.writes.length, 0)
})
