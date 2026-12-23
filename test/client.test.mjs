import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { defaultConfig } from '../lib/normalize-config.js'

const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const specialists = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian']
const catalog = { ok: true, value: {
  groups: [{ id: 'p', name: 'Provider', models: [
    { id: 'a', name: 'A', reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'auto', name: 'Auto' }] } },
    { id: 'b', name: 'B', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
    { id: 'plain', name: 'Non-reasoning model' },
  ] }], failures: [], routableProviders: ['p'],
} }

// Minimal synchronous function-component renderer. Re-render explicitly after
// each action. All changes go through the actual settings slot and controls.
function fixture(t, value = defaultConfig()) {
  let slot, section, menu, usage, dictionaries, calls = 0, snapshot = { status: 'ready', writable: true, revision: 0, value }
  const subscriptions = new Set(), events = new Map(), effects = [], modules = [], writes = []
  const requests = []
  const fetch = (url, init) => new Promise(resolve => requests.push({ url, init,
    reply: value => resolve({ ok: true, json: async () => value }), fail: () => resolve({ ok: false }),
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
  runInNewContext(script, { window: { __ModuleLoader__: { load: entry => modules.push(entry) } }, fetch, AbortController })
  assert.equal(modules.length, 1)
  assert.equal(modules[0].id, 'dsh-auto-slim')
  const plugin = modules[0].factory(name => { assert.equal(name, 'react'); return React })
  assert.ok(plugin.inject.includes('remote.models'))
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
    failures: [], requests,
    usage(sessionId, language = 'en') {
      nodes = []
      cursor = 0
      const injected = usage.options.inject(sessionId)
      return usage.component({ ...injected, sessionId, t: key => dictionaries[language][key],
        usePage: selector => selector(injected.hooks.page.getSnapshot()) })
    },
    menu(locked = false) {
      nodes = []
      const injected = menu.options.inject()
      menu.component({ ...injected, locked, t: k => dictionaries.en[k], reportFailure: message => host.failures.push(message),
        usePage: selector => selector(injected.hooks.page.getSnapshot()) })
      return nodes.find(n => n.role === 'switch')
    },
    prompt(id, value) {
      host.find('textarea', `${id} · Additional instructions`).onChange({ target: { value } })
      host.render()
    },
    page: () => face.hooks.page.getSnapshot(),
    expand(index) { nodes.filter(n => n['aria-expanded'] === false)[index].onClick() },
    find(type, label, index = 0) {
      const matches = nodes.filter(n => n.tag === type && (label == null || (n['aria-label'] || n.children[0]) === label))
      assert.ok(matches[index], `missing ${type} ${label} ${index}`)
      return matches[index]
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
      host.find('input', 'Synthesize with the main model').onChange({ target: { checked } })
      host.render()
    },
  }
  plugin.apply({
    effect(fn) { effects.push(fn()) }, on,
    locale: {
      register(ns, dicts) { assert.equal(ns, 'auto-slim'); dictionaries = dicts; return () => {} },
      bind: () => key => dictionaries.zh[key],
    },
    slots: {
      inject(name, register) { assert.ok(['settings.section', 'conversation.input.model.options', 'conversation.view'].includes(name)); register() },
      register(options, component) {
        if (options.name === 'settings.section') { slot = options; section = component }
        else if (options.name === 'conversation.view') usage = { options, component }
        else menu = { options, component }
        return () => {}
      },
    },
    configForms: { get(ns) { assert.equal(ns, 'auto-slim'); return form } },
    remote: { $on: on, models: { catalog() { calls++; return host.catalog() } } },
  })
  assert.equal(slot.id, 'auto-slim')
  assert.equal(slot.name, 'settings.section')
  assert.equal(slot.label(), '专家委派')
  assert.equal(menu.options.name, 'conversation.input.model.options')
  assert.equal(menu.options.label, 'Auto Slim')
  assert.equal(usage.options.name, 'conversation.view')
  assert.equal(usage.options.label(), 'Token 用量')
  const face = slot.inject()
  t.after(() => {
    for (const hook of hooks) hook?.cleanup?.()
    for (const stop of effects) stop()
    assert.equal(subscriptions.size, 0)
    assert.equal(events.size, 0)
  })
  return host
}

test('classic module loads without DOM, only saves changed fields with revision zero', async t => {
  const host = fixture(t)
  host.render()
  assert.equal(host.calls, 0)
  host.click('Prefer specialists')
  host.render()
  assert.equal(host.snapshot.value.specialistsFirst, true)
  host.change('Strategy', 'aggressive')
  await host.click('Save changes')
  assert.deepEqual(host.writes, [{ ops: [
    { op: 'set', path: ['specialistsFirst'], value: false },
    { op: 'set', path: ['delegationStrategy'], value: 'aggressive' },
  ], revision: 0 }])
  assert.equal(host.page().notice, 'saved')
  assert.equal(host.page().dirty, false)
  assert.equal(host.calls, 0)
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
  host.click('Duplicate')
  host.render()
  host.change('Preset name', 'Build')
  host.expand(0)
  host.render()
  await setImmediate() // the RPC crosses the VM's Promise realm
  host.render()
  host.change('Routing', 'fixed')
  host.change('Provider', 'p')
  host.change('Model', 'a')
  host.change('Reasoning effort', 'high')
  host.change('Model', 'b')
  assert.equal(host.page().issues[0].reason, 'unsupported')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.change('Reasoning effort', 'low')
  host.change('External tools', 'selected')
  host.change('Service IDs, one per line', 'docs\ndocs\n')
  for (let i = 0; i < 3; i++) {
    host.click(`Add fallback · ${i}/3`)
    host.render()
    host.change('Provider', 'p', i + 1)
    host.change('Model', 'a', i + 1)
  }
  assert.equal(host.find('button', 'Add fallback · 3/3').disabled, true)
  await host.click('Save changes')
  const [original, edited] = host.snapshot.value.schemes
  assert.equal(original.specialists.explorer.model, 'inherit')
  assert.equal(edited.name, 'Build')
  assert.deepEqual(edited.specialists.explorer.externalTools, ['docs'])
  assert.equal(edited.specialists.explorer.effort, 'low')
  assert.equal(edited.specialists.explorer.fallbacks.length, 3)
  assert.equal(host.calls, 1)
})

test('model directory retry and host reset reject stale responses, including pending writes', async t => {
  const config = defaultConfig()
  config.schemes[0].specialists.fixer.model = { provider: 'p', model: 'gone' }
  const host = fixture(t, config)
  assert.equal(host.calls, 0)
  host.catalog = async () => ({ ok: false })
  host.render()
  await setImmediate()
  assert.equal(host.page().catalog.status, 'error')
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

test('legacy preview clears pasted data, displays no secrets and never mutates', t => {
  const host = fixture(t)
  host.render()
  const input = host.find('label', 'Paste redacted plugin JSON only. Local summary only; no old profile access, import or write.').children[1].ref
  input.current = { value: JSON.stringify({ apiKey: 'private', schemes: [{ name: 'private', specialists: {
    fixer: { model: { provider: 'private', model: 'private' } },
    librarian: { model: { provider: 'private', model: 'private' }, prompt: 'private', fallbacks: [{}] },
    'councillor-alpha': { model: { provider: 'private', model: 'private' }, fallbacks: [{}] },
  } }] }) }
  host.click('Preview and clear input')
  assert.equal(input.current.value, '')
  const output = JSON.stringify(host.render())
  assert.doesNotMatch(output, /private/)
  assert.match(output, /Fixed routes"," · ","2"/)
  assert.match(output, /Fallbacks"," · ","1"/)
  assert.equal(host.writes.length, 0)
  assert.equal(host.page().dirty, false)
})

test('main effort distinguishes host, dynamic and native Auto; judge route and timeout are validated', async t => {
  const host = fixture(t)
  host.render()
  const main = () => host.find('label', 'Main model effort').children[1]
  assert.equal(main().value, 'follow')
  main().onFocus()
  await setImmediate()
  host.render()
  assert.deepEqual(main().children.map(o => o.value), ['follow', 'default', 'dynamic', 'high', 'auto', 'low'])
  assert.equal(main().children.find(o => o.value === 'auto').children[0], 'Model native · auto')
  host.change('Main model effort', 'dynamic')
  host.change('Decision method', 'model')
  assert.equal(host.page().config.auto.judgeModel, 'model')
  host.change('Judge model', 'fixed')
  assert.equal(host.page().issues[0].reason, 'incomplete')
  host.change('Provider', 'p')
  host.change('Model', 'missing')
  assert.equal(host.page().issues[0].reason, 'missing')
  host.change('Model', 'a')
  host.change('If judging fails', 'default')
  for (const invalid of ['99', '60001', '500.5', '']) {
    host.change('Timeout (ms)', invalid)
    assert.equal(host.find('button', 'Save changes').disabled, true)
  }
  host.change('Timeout (ms)', '60000')
  await host.click('Save changes')
  assert.equal(host.snapshot.value.mainEffort, 'dynamic')
  assert.deepEqual(host.snapshot.value.auto, { mode: 'model', judgeModel: { provider: 'p', model: 'a' }, timeoutMs: 60000, failure: 'default' })
  host.render()
  host.change('Main model effort', 'auto')
  host.expand(0)
  host.render()
  host.change('Reasoning effort', 'dynamic')
  await host.click('Save changes')
  assert.equal(host.snapshot.value.mainEffort, 'auto')
  assert.equal(host.snapshot.value.schemes[0].specialists.explorer.effort, 'dynamic')
})

test('council accepts 2–5 active seats and checks each selected model and effort', async t => {
  const host = fixture(t)
  host.render()
  const count = () => Object.values(host.page().config.council.seats).filter(s => s.enabled).length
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
  assert.equal(host.snapshot.value.council.seats.delta.effort, 'dynamic')
  assert.equal(host.snapshot.value.council.seats.epsilon.enabled, true)
})

test('main synthesis disables every independent control, preserves invalid data and revalidates on restore', async t => {
  const synthesizer = { model: { provider: 'p', model: 'removed' }, effort: 'high', prompt: 'Summarize independently.' }
  const host = fixture(t, { ...defaultConfig(), council: { useMain: true, synthesizer } })
  host.render()
  assert.equal(host.calls, 0)
  assert.equal(host.page().issues.length, 0)
  host.useMain(false)
  await setImmediate()
  host.render()
  assert.equal(host.page().issues[0].reason, 'missing')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.useMain(true)
  assert.equal(host.find('fieldset', 'Independent synthesizer').disabled, true)
  assert.equal(host.find('textarea', 'Independent synthesizer · Additional instructions').disabled, true)
  for (const name of ['Routing', 'Provider', 'Model', 'Reasoning effort']) {
    const control = host.find('select', `Independent synthesizer · ${name}`)
    assert.equal(control.disabled, true)
    assert.equal(control.onChange, undefined)
  }
  host.click('Read-only seat · delta')
  host.render()
  await host.click('Save changes')
  assert.equal(host.snapshot.value.council.useMain, true)
  assert.deepEqual(host.snapshot.value.council.synthesizer, synthesizer)
  host.render()
  host.useMain(false)
  assert.equal(host.find('select', 'Independent synthesizer · Model').value, 'removed')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.choose('Independent synthesizer · Model', 'a')
  await host.click('Save changes')
  assert.equal(host.snapshot.value.council.useMain, false)
  assert.equal(host.snapshot.value.council.synthesizer.model.model, 'a')
})

test('inherited models offer real manual levels for each role, seat and synthesizer; fixed routes narrow the list', async t => {
  const host = fixture(t)
  host.render()
  host.find('details', null, 1).onToggle({ currentTarget: { open: true } })
  await setImmediate()
  assert.equal(host.calls, 1)
  const choices = id => host.find('select', `${id} · Reasoning effort`).children.map(o => o.value)
  const expected = ['default', 'inherit', 'dynamic', 'high', 'auto', 'low']
  for (const [index, id] of specialists.entries()) {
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
  for (const [id, seat] of Object.entries(saved.council.seats)) {
    assert.equal(seat.effort, 'low')
    assert.equal(seat.prompt, `Guidance: ${id}`)
  }
  assert.equal(saved.council.synthesizer.prompt, 'Guidance: Independent synthesizer')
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
  assert.match(JSON.stringify(host.render()), /Specialists"," · 5\/6/)
  assert.deepEqual(Object.keys(host.page().config.schemes[0].specialists), specialists)
  assert.equal(host.writes.length, 0)
  host.expand(specialists.indexOf('librarian'))
  assert.match(JSON.stringify(host.render('zh')), /文献检索.*官方文档.*API 版本.*源码示例.*引用/)
  await setImmediate()
  assert.match(JSON.stringify(host.render()), /Librarian.*official documentation.*API versions.*source code examples.*cite sources/)
  host.choose('librarian · Routing', 'fixed')
  host.choose('librarian · Provider', 'p')
  host.choose('librarian · Model', 'b')
  host.choose('librarian · Reasoning effort', 'low')
  host.prompt('librarian', 'Cite official manuals.')
  host.change('External tools', 'selected')
  host.change('Service IDs, one per line', 'docs\narchive')
  for (let i = 0; i < 3; i++) {
    host.click(`Add fallback · ${i}/3`)
    host.render()
    host.change('Provider', 'p', i + 1)
    host.change('Model', 'a', i + 1)
  }
  assert.equal(host.find('button', 'Add fallback · 3/3').disabled, true)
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
  const view = JSON.stringify(host.render())
  assert.match(view, /Specialists"," · 6\/6/)
  assert.match(view, /Council"," · 3\/5/)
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

test('model menu toggles the persisted profile flag only and never replaces a draft', async t => {
  const host = fixture(t)
  const event = { stopPropagation() {} }
  const control = host.menu()
  assert.ok(control['aria-checked'])
  assert.equal(host.menu(true).disabled, true)
  assert.match(JSON.stringify(control), /Auto Slim.*All sessions using this profile/)
  await control.onClick(event)
  assert.deepEqual(host.writes, [{ ops: [{ op: 'set', path: ['enabled'], value: false }], revision: 0 }])
  assert.equal(host.menu()['aria-checked'], false)
  host.render()
  assert.equal(host.find('button', 'Enable delegation')['aria-checked'], false)
  host.click('Enable delegation')
  const dirty = host.menu()
  assert.equal(dirty.disabled, true)
  assert.equal(dirty['aria-checked'], false)
  assert.match(JSON.stringify(dirty), /discard your settings draft/)
  await dirty.onClick(event)
  assert.equal(host.writes.length, 1)
  assert.equal(host.page().config.enabled, true)
  assert.equal(host.page().dirty, true)
  host.render()
  await host.click('Save changes')
  assert.equal(host.menu()['aria-checked'], true)
  assert.equal(host.calls, 0)
})

test('model menu handles stale revisions, refusal, transport errors, pending and read-only states', async t => {
  const host = fixture(t)
  const event = { stopPropagation() {} }
  const stale = host.menu()
  host.push({ revision: 3 })
  await stale.onClick(event)
  assert.equal(host.writes.length, 0)
  assert.match(host.failures[0], /Settings changed/)
  for (const reject of [() => false, () => { throw new Error('not for display') }]) {
    host.reject = reject
    await host.menu().onClick(event)
    assert.equal(host.menu()['aria-checked'], true)
    assert.match(host.failures.at(-1), /Could not confirm/)
    assert.equal(host.writes.at(-1).revision, 3)
  }
  let resolve
  host.reject = () => new Promise(done => { resolve = done })
  const pending = host.menu().onClick(event)
  assert.equal(host.menu().disabled, true)
  host.push({ revision: 4 })
  resolve(false)
  await pending
  assert.match(host.failures.at(-1), /Settings changed/)
  host.push({ writable: false })
  assert.equal(host.menu().disabled, true)
  host.push({ status: 'unavailable' })
  assert.equal(host.menu(), undefined)
})

function usageReport(label = 'Model A') {
  const bucket = { inputTokens: 300, cacheRead: 400, cacheWrite: 100, outputTokens: 72, totalTokens: 872, calls: 5, cacheHitRate: 0.5 }
  return {
    totals: bucket, rootTotals: { ...bucket, totalTokens: 470 }, subagentTotals: { ...bucket, totalTokens: 402 },
    byModel: [{ label, ...bucket }], byEffort: [{ label: 'high', ...bucket }],
    byAgent: [{ label: 'root', ...bucket, totalTokens: 470 }, { label: 'council-alpha', ...bucket, totalTokens: 402 }],
    judges: [{ label: 'Judge R', ...bucket, totalTokens: 99, unreported: 0 },
      { label: 'Judge U', totalTokens: 0, calls: 0, unreported: 2 }], warnings: [],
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

test('usage group filters and council drill-down are local; unreported judge usage is not zero', async t => {
  const host = fixture(t)
  const view = language => JSON.stringify(host.usage('S', language))
  view()
  host.requests[0].reply(usageReport())
  await setImmediate()
  const initial = view()
  assert.match(initial, /Total tokens.*872.*470.*402/)
  assert.match(initial, /50%/)
  assert.match(initial, /Judge R.*99.*Judge U.*Not reported × 2/)
  assert.doesNotMatch(initial, /Judge U.*"0"/)
  assert.match(view('zh'), /未上报/)
  view()
  host.click('Effort')
  assert.match(view(), /high/)
  host.click('Agent')
  assert.match(view(), /root.*council-alpha/)
  host.find('label').children[0].onChange({ target: { checked: true } })
  assert.doesNotMatch(view(), /"root"/)
  assert.match(view(), /872.*council-alpha/)
  host.find('input', 'Filter groups').onChange({ target: { value: 'absent' } })
  assert.match(view(), /No matching groups/)
  assert.equal(host.requests.length, 1)
  assert.equal(host.writes.length, 0)
})
