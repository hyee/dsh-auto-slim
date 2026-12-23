import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { defaultConfig } from '../lib/normalize-config.js'

const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const catalog = { ok: true, value: {
  groups: [{ id: 'p', name: 'Provider', models: [
    { id: 'a', name: 'A', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
    { id: 'b', name: 'B', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
  ] }], failures: [], routableProviders: ['p'],
} }

// Minimal synchronous function-component renderer. Re-render explicitly after
// each action. All changes go through the actual settings slot and controls.
function fixture(t, value = defaultConfig()) {
  let slot, section, dictionaries, calls = 0, snapshot = { status: 'ready', writable: true, revision: 0, value }
  const subscriptions = new Set(), events = new Map(), effects = [], modules = [], writes = []
  const hooks = []
  let cursor, nodes
  const React = {
    Fragment: Symbol('fragment'),
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type(props)
      const element = { type, ...props, children: children.flat(Infinity).filter(x => x != null && x !== false) }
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
  runInNewContext(script, { window: { __ModuleLoader__: { load: entry => modules.push(entry) } } })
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
    render() {
      nodes = []
      cursor = 0
      return section({ ...face, t: k => dictionaries.en[k], usePage: selector => selector(face.hooks.page.getSnapshot()) })
    },
    page: () => face.hooks.page.getSnapshot(),
    expand(index) { nodes.filter(n => n['aria-expanded'] === false)[index].onClick() },
    find(type, label, index = 0) {
      const matches = nodes.filter(n => n.type === type && (label == null || (n['aria-label'] || n.children[0]) === label))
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
  }
  plugin.apply({
    effect(fn) { effects.push(fn()) }, on,
    locale: {
      register(ns, dicts) { assert.equal(ns, 'auto-slim'); dictionaries = dicts; return () => {} },
      bind: () => key => dictionaries.zh[key],
    },
    slots: {
      inject(name, register) { assert.equal(name, 'settings.section'); register() },
      register(options, component) { slot = options; section = component; return () => {} },
    },
    configForms: { get(ns) { assert.equal(ns, 'auto-slim'); return form } },
    remote: { $on: on, models: { catalog() { calls++; return host.catalog() } } },
  })
  assert.equal(slot.id, 'auto-slim')
  assert.equal(slot.name, 'settings.section')
  assert.equal(slot.label(), '专家委派')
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
  const input = host.find('textarea', null, 1).ref
  input.current = { value: JSON.stringify({ apiKey: 'private', schemes: [{ name: 'private', specialists: {
    fixer: { model: { provider: 'private', model: 'private' } },
  } }] }) }
  host.click('Preview and clear input')
  assert.equal(input.current.value, '')
  const output = JSON.stringify(host.render())
  assert.doesNotMatch(output, /private/)
  assert.match(output, /Fixed routes/)
  assert.equal(host.writes.length, 0)
  assert.equal(host.page().dirty, false)
})
