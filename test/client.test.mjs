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
  ] }, { id: 'q', name: 'Other', models: [
    { id: 'c', name: 'C' },
  ] }], failures: [], routableProviders: ['p', 'q'],
} }

// Minimal synchronous function-component renderer. Re-render explicitly after
// each action. All changes go through the actual settings slot and controls.
function fixture(t, value = defaultConfig(), { window = {}, ...globals } = {}) {
  let slot, section, menu, pane, dock, usage, dictionaries, calls = 0, snapshot = { status: 'ready', writable: true, revision: 0, value }
  const subscriptions = new Set(), events = new Map(), effects = [], modules = [], writes = []
  const requests = []
  const fetch = (url, init) => new Promise(resolve => requests.push({ url, init,
    reply: value => resolve({ ok: true, json: async () => value }), fail: value => resolve({ ok: false, json: async () => value }),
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
  window.__ModuleLoader__ = { load: entry => modules.push(entry) }
  runInNewContext(script, { window, fetch, AbortController, setTimeout, clearTimeout, ...globals })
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
    progress(sessionId, session = {}, language = 'en') {
      assert.ok(dock, 'progress is registered above the composer')
      nodes = []
      cursor = 200 // the composer stays mounted independently of the selected view
      const injected = dock.options.inject(sessionId)
      return dock.component({ ...injected, sessionId, session: { sessionId, running: false, ...session },
        t: key => dictionaries[language][key], usePage: selector => selector(injected.hooks.page.getSnapshot()) })
    },
    closeDock() { for (const hook of hooks.splice(200)) hook?.cleanup?.() },
    usage(sessionId, language = 'en') {
      nodes = []
      cursor = 0
      const injected = usage.options.inject(sessionId)
      return usage.component({ ...injected, sessionId, t: key => dictionaries[language][key],
        usePage: selector => selector(injected.hooks.page.getSnapshot()) })
    },
    directories: new Map(),
    menu(sessionId, detail = false, locked = false, language = 'en') {
      nodes = []
      cursor = 100 // model menu is a separate mounted component
      const entry = detail ? pane : menu
      const injected = entry.options.inject(sessionId)
      host.menuView = entry.component({ ...injected, sessionId, locked, t: k => dictionaries[language][k], reportFailure: message => host.failures.push(message),
        openPane: ref => { host.opened = ref },
        usePage: selector => selector(injected.hooks.page.getSnapshot()),
        useSlimOptions: selector => selector(injected.hooks.slimOptions.getSnapshot()),
        useSlimDirectory: selector => selector(injected.hooks.slimDirectory.getSnapshot()) })
      return nodes.find(n => detail ? n.tag === 'select' : n.role === 'switch')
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
      inject(name, register) { assert.ok(['settings.section', 'conversation.input.model.options', 'conversation.input.model.pane', 'conversation.input.dock', 'conversation.view'].includes(name)); register() },
      register(options, component) {
        if (options.name === 'settings.section') { slot = options; section = component }
        else if (options.name === 'conversation.view') usage = { options, component }
        else if (options.name === 'conversation.input.dock') dock = { options, component }
        else if (options.name === 'conversation.input.model.pane') pane = { options, component }
        else menu = { options, component }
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
    remote: { $on: on, models: { catalog() { calls++; return host.catalog() } } },
  })
  assert.equal(slot.id, 'auto-slim')
  assert.equal(slot.name, 'settings.section')
  assert.equal(slot.label(), '专家委派')
  assert.equal(menu.options.name, 'conversation.input.model.options')
  assert.equal(menu.options.label, 'Auto Slim')
  assert.equal(pane.options.key, 'auto-slim-effort')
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

test('settings describe delegation choices in both languages without changing control or option names', t => {
  const host = fixture(t)
  for (const [lang, heading, enabled, prefer, strategy, names, explanation, variants] of [
    ['zh', '专家委派', '启用专家委派', '专家优先', '委派策略', ['保守', '均衡', '积极'], /保守.*均衡.*积极/,
      [/高推理.*上下文.*低难度/, /高推理.*独立.*并行/, /高推理.*并行/]],
    ['en', 'Delegation', 'Enable delegation', 'Prefer specialists', 'Strategy', ['Conservative', 'Balanced', 'Aggressive'],
      /Conservative.*Balanced.*Aggressive/, [/higher-reasoning.*low-difficulty/i, /higher-reasoning.*independent.*parallel/i, /higher-reasoning.*parallel/i]],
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
    assert.match(select['aria-description'], explanation)
    const reserve = lang === 'zh' ? /主模型只.*重要.*高推理/ : /main model.*only.*important.*reasoning/i
    assert.match(select['aria-description'], reserve)
    assert.deepEqual(select.children.map(option => option.children[0]), names)
    select.children.forEach((option, i) => {
      assert.match(option.title, variants[i])
      assert.match(option.title, reserve)
    })
  }
  assert.equal(host.calls, 0)
  assert.equal(host.requests.length, 0)
  assert.equal(host.writes.length, 0)
})

test('delegation guide follows the chosen strategy and explains which entry points the switches affect', t => {
  const host = fixture(t)
  const visible = language => readingView(host.render(language))
  assert.match(visible('zh'), /专家委派.*议会.*Auto.*模型菜单/)
  assert.match(visible('zh'), /主会话.*隐藏.*原生.*不强制/)
  assert.match(visible('zh'), /独立子任务.*并行/)
  assert.match(host.find('button', '专家优先')['aria-description'], /subagent.*workflow/)
  assert.match(visible('en'), /main session.*hide.*native.*does not force/i)
  host.change('Strategy', 'conservative')
  assert.match(visible('en'), /low-difficulty.*parent context/)
  host.change('Strategy', 'aggressive')
  assert.match(visible('en'), /delegate clear tasks in parallel/i)
  host.click('Prefer specialists')
  assert.match(visible('en'), /native.*alongside.*orchestrator/i)
  assert.match(visible('zh'), /原生.*与.*orchestrator.*并存/)
  assert.equal(host.writes.length, 0)
})

test('disabled delegation never promises an active specialist dispatcher; preview and trust limits stay visible', t => {
  const host = fixture(t)
  host.render()
  host.click('Enable delegation')
  const closed = readingView(host.render('zh'))
  assert.match(closed, /总开关已关闭.*已开始/)
  assert.match(closed, /可信只读服务.*MCP.*旧配置导入预览.*不写入/)
  assert.doesNotMatch(closed, /主会话隐藏原生/)
  host.render()
  host.click('Enable delegation')
  for (const role of specialists) {
    host.render()
    host.click(`${role[0].toUpperCase()}${role.slice(1)} · ${role}`)
  }
  const noRole = readingView(host.render())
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
  assert.match(idle, /Hover.*Tab/)
  const control = host.find('button', 'Enable delegation')
  const target = { closest: () => target, getAttribute: key => control[key], matches: selector => selector === ':focus-visible' }
  root.onPointerOver({ target })
  render()
  assert.equal(help(), control['aria-description'])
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
  const help = name => field(name)['aria-description']
  host.render()
  assert.match(help('Main model effort'), /host.*default.*Dynamic Auto.*native auto/i)
  assert.match(host.find('summary')['aria-description'], /Dynamic Auto/)
  assert.match(help('Decision method'), /local.*once.*task/i)
  assert.match(help('Timeout (ms)'), /local rules/i)
  field('Main model effort').onFocus()
  await setImmediate()
  host.render()
  const values = field('Main model effort').children
  assert.match(values.find(o => o.value === 'auto').title, /native auto/)
  assert.match(values.find(o => o.value === 'dynamic').title, /Auto Slim/)
  host.change('Decision method', 'model')
  assert.match(help('Timeout (ms)'), /100.*60000.*not.*task/i)
  assert.match(help('Judge model'), /task model.*fixed/i)
  host.change('Judge model', 'fixed')
  assert.match(help('Provider'), /judge/i)
  assert.match(help('Model'), /judge/i)
  assert.match(help('If judging fails'), /local.*default/i)
  host.render('zh')
  assert.match(help('判断方式'), /本地.*最多.*一次/)
  assert.match(help('判断超时（毫秒）'), /不.*任务/)
  assert.match(host.find('summary')['aria-description'], /只.*强度.*不.*任务模型/)
  host.menu('S')
  host.requests[0].reply({ enabled: true, mainEffort: 'dynamic' })
  await setImmediate()
  const menu = host.menu('S', true)
  assert.equal(menu['aria-description'], undefined)
  assert.ok(menu.children.every(option => option.title === undefined))
})

test('Auto helps users choose local rules or a judge and separates selection calls from card updates', t => {
  const host = fixture(t)
  const closed = readingView(host.render('zh'))
  assert.match(closed, /手动.*重新.*Auto/)
  assert.match(closed, /本地规则.*不.*判断模型/)
  host.render()
  host.change('Decision method', 'model')
  for (const [lang, summary, timeout, skip] of [
    ['zh', /脱敏.*200.*便签/, /5000.*超时.*跳过.*本地.*默认/, /短追问.*跳过.*便签.*选档/],
    ['en', /redacted.*200.*card/i, /5000.*timeout.*skipped.*local.*default/i, /follow-ups.*skip.*card.*effort/i],
  ]) {
    host.render(lang)
    const content = textOf(host.find('details'))
    assert.match(content, summary)
    assert.match(content, timeout)
    assert.match(content, skip)
  }
  assert.equal(host.writes.length, 0)
  assert.equal(host.requests.length, 0)
})

test('cross-turn task card defaults off, edits only in judge mode and preserves the saved value under local rules', async t => {
  const auto = { mode: 'local', judgeModel: 'model', timeoutMs: 3200, failure: 'default' }
  const host = fixture(t, { ...defaultConfig(), auto })
  const card = () => host.find('input', 'Cross-turn task card')
  host.render()
  assert.equal(host.page().config.auto.taskCard, false)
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
  assert.deepEqual(host.writes[0].ops, [{ op: 'set', path: ['auto'], value: { ...auto, mode: 'model', taskCard: true } }])
  host.render()
  host.change('Decision method', 'local')
  assert.equal(card().disabled, true)
  assert.equal(card().checked, true)
  assert.equal(card().onChange, undefined)
  await host.click('Save changes')
  assert.deepEqual(host.snapshot.value.auto, { ...auto, taskCard: true })
  host.render()
  host.change('Decision method', 'model')
  assert.equal(card().checked, true)
  card().onChange({ target: { checked: false } })
  host.render()
  await host.click('Save changes')
  assert.deepEqual(host.snapshot.value.auto, { ...auto, mode: 'model', taskCard: false })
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
  assert.match(text, /confirmations.*chat.*judge calls.*session totals/i)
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
  assert.match(localized, /脱敏.*120.*内存.*重启.*确认.*闲聊.*判断调用.*会话总量/)
  assert.match(localized, /本地规则.*上一轮.*复杂.*疑问.*模型默认/)
  assert.equal(host.writes.length, 0)
})

test('settings explain preset edits, trusted services, local preview, refresh and saving before any write', t => {
  const host = fixture(t)
  host.render()
  const hint = (tag, label) => host.find(tag, label)['aria-description']
  assert.match(host.find('label', 'Active preset').children[1]['aria-description'], /specialists/i)
  assert.match(hint('button', 'New'), /default/i)
  assert.match(hint('button', 'Duplicate'), /current preset/)
  assert.match(hint('button', 'Refresh models'), /providers.*models.*effort/i)
  assert.match(hint('summary', 'Trusted read-only services'), /read-only/)
  assert.match(host.find('label', 'Service IDs, one per line').children[1]['aria-description'], /verified.*read-only/i)
  assert.match(hint('summary', 'Preview legacy settings'), /not import/i)
  assert.match(hint('button', 'Preview and clear input'), /clear.*input/i)
  assert.match(hint('button', 'Save changes'), /next.*requests.*meetings/i)
  host.click('New')
  host.render()
  assert.match(host.find('label', 'Preset name').children[1]['aria-description'], /rename/i)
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

// What is available without opening any disclosures or the native option picker?
function readingView(node) {
  if (typeof node !== 'object') return String(node)
  if (node.tag === 'option' || node.hidden) return ''
  const visible = node.tag === 'details' ? node.children.filter(child => child.tag === 'summary') : node.children
  return visible.map(readingView).join(' ')
}

test('collapsed settings show when the main session can delegate to each specialist, with deeper role guidance', t => {
  const host = fixture(t)
  for (const [lang, lead, purposes, details] of [
    ['zh', /启用.*不会自动.*主会话.*编排/, [/定位.*代码/, /架构.*反复失败/, /界面.*交互/, /明确.*测试/, /截图.*图表.*PDF/, /官方.*版本.*引用/],
      [/调用.*文件/, /只读.*风险/, /验证.*布局/, /实现.*指派.*测试/, /宿主.*工具.*不是.*代码审查/, /只读.*API.*来源/]],
    ['en', /Enabling.*does not.*main session.*orchestrator/i, [/locate.*code/i, /architecture.*repeated failures/i, /interface.*interaction/i, /defined.*tests/i, /screenshots.*charts.*PDF/i, /official.*versions.*citations/i],
      [/calls.*files/i, /read-only.*risk/i, /verify.*layout/i, /implement.*assigned.*tests/i, /host.*tools.*not.*code review/i, /read-only.*API.*sources/i]],
  ]) {
    const section = host.render(lang)
    assert.match(readingView(section), lead)
    const rows = descendants(section).filter(item => item['aria-expanded'] === false)
    const roles = descendants(section).filter(item => item.className === 'role')
    assert.equal(rows.length, 6)
    for (const [i, row] of rows.entries()) {
      assert.match(readingView(roles[i]), purposes[i])
      assert.match(row['aria-description'], details[i])
      const target = { closest: () => target, getAttribute: key => row[key] }
      section.onPointerOver({ target })
      host.render(lang)
      assert.equal(textOf(host.find('aside')), row['aria-description'])
    }
  }
  assert.equal(host.calls, 0)
  assert.equal(host.writes.length, 0)
})

test('expanded roles separate model changes, safe retries, MCP permissions and prompt-only guidance', t => {
  const host = fixture(t)
  host.render()
  host.expand(0)
  const first = textOf(host.render('zh'))
  assert.match(first, /续派.*供应商.*模型.*新建/)
  assert.match(first, /最多 3.*供应商.*模型.*取消.*不.*重试/)
  assert.match(first, /MCP.*可信只读服务.*网页检索/)
  assert.match(first, /提示词.*权限/)
  host.render()
  host.click('Fixer · fixer') // disable, do not erase its configuration or hide the instructions
  host.render()
  host.expand(2)
  const writing = textOf(host.render())
  assert.match(writing, /write.*Shell.*MCP.*automatic retry/i)
  assert.match(writing, /MCP.*does not restrict.*writ/i)
  assert.match(writing, /instructions.*permissions/i)
  host.expand(4)
  assert.match(textOf(host.render()), /web search.*host/i)
  assert.equal(host.writes.length, 0)
})

test('settings explain every specialist, role-level access, prompts and each fallback without mixing them up', async t => {
  const host = fixture(t)
  const rows = descendants(host.render()).filter(node => node['aria-expanded'] === false)
  assert.equal(rows.length, 6)
  for (const [i, purpose] of [/code/i, /advice/i, /design/i, /implement/i, /review/i, /read-only.*documentation/i].entries()) {
    assert.match(rows[i]['aria-description'], purpose)
  }
  assert.match(host.find('button', 'Librarian · librarian')['aria-description'], /preset/)
  rows[5].onClick()
  host.render()
  await setImmediate()
  host.render()
  const help = name => host.find('label', name).children[1]['aria-description']
  assert.match(help('Routing'), /parent.*fixed/i)
  assert.match(help('Reasoning effort'), /default.*inherit.*dynamic.*native/i)
  assert.match(host.find('textarea', 'librarian · Additional instructions')['aria-description'], /8000.*permissions/i)
  assert.match(help('External tools'), /services.*list/i)
  host.change('External tools', 'selected')
  assert.match(help('Service IDs, one per line'), /empty.*disable/i)
  host.click('Add fallback · 0/3')
  host.render()
  host.click('Add fallback · 1/3')
  host.render()
  assert.match(host.find('button', 'Move up')['aria-description'], /earlier/)
  assert.match(host.find('button', 'Delete')['aria-description'], /fallback/)
  assert.match(host.find('button', 'Add fallback · 2/3')['aria-description'], /three|3/)
  host.render('zh')
  assert.match(host.find('textarea', 'librarian · 附加提示词')['aria-description'], /8000.*权限/)
  assert.match(help('外部工具范围'), /全部.*列表/)
  assert.match(help('模型来源'), /跟随.*固定/)
  assert.equal(host.writes.length, 0)
})

test('settings explain role model priorities and Fixer test ownership in both languages', t => {
  const host = fixture(t)
  for (const [lang, lead, roles, fixerDetail] of [
    ['zh', /模型选择优先级/, [
      /Orchestrator.*综合推理.*任务规划.*指令遵循.*能力优先/,
      /Oracle.*深度推理.*架构分析.*复杂代码理解.*能力优先/,
      /Explorer.*快速阅读.*代码检索.*长上下文.*速度与成本优先/,
      /Librarian.*工具调用.*联网研究.*资料归纳.*性价比优先/,
      /Designer.*前端开发.*视觉审美.*交互设计.*能力优先/,
      /Fixer.*代码生成.*准确执行.*工具调用.*性价比优先.*失败再升级.*测试/,
      /Observer.*多模态视觉理解.*OCR.*视觉能力优先/,
      /Councillor.*独立分析.*不同模型.*模型多样性优先/,
      /Council.*长文本理解.*逻辑归纳.*分歧分析.*综合能力与成本平衡/,
    ], /Fixer 同时承担测试工作.*编写或补充回归测试.*运行相关测试.*精确命令.*结果.*跳过项/],
    ['en', /Model priorities/, [
      /Orchestrator.*comprehensive reasoning.*task planning.*instruction following.*capability first/i,
      /Oracle.*deep reasoning.*architecture analysis.*complex code understanding.*capability first/i,
      /Explorer.*fast reading.*code search.*long context.*speed and cost first/i,
      /Librarian.*tool use.*web research.*source synthesis.*cost-performance first/i,
      /Designer.*frontend development.*visual taste.*interaction design.*capability first/i,
      /Fixer.*code generation.*accurate execution.*tool use.*cost-performance first.*escalate after failure.*test writing and execution/i,
      /Observer.*multimodal visual understanding.*OCR.*visual capability first/i,
      /Councillor.*independent analysis.*different-model perspectives.*model diversity first/i,
      /Council.*long-context understanding.*logical synthesis.*disagreement analysis.*balance overall capability and cost/i,
    ], /Fixer also owns testing.*write or extend regression tests.*run the relevant tests.*exact commands.*results.*skips/i],
  ]) {
    const section = host.render(lang)
    const visible = readingView(section)
    assert.match(visible, lead)
    for (const pattern of roles) assert.match(visible, pattern)
    assert.match(visible, lang === 'zh' ? /快速阅读.*速度与成本优先/ : /fast reading.*speed and cost first/i)
    assert.match(visible, lang === 'zh' ? /多模态视觉理解.*视觉能力优先/ : /multimodal visual understanding.*visual capability first/i)
    host.expand(3)
    const expanded = textOf(host.render(lang))
    assert.match(expanded, fixerDetail)
    host.expand(3)
  }
  assert.equal(host.writes.length, 0)
})

test('council explains the request before opening, then separates seating, outcomes and synthesis', t => {
  const host = fixture(t)
  for (const [lang, intro, request, seats, outcomes, synthesis] of [
    ['zh', /明确.*请用议会评审/, /slim_council.*\/council.*不是.*命令/, /已启用.*2.*5.*同一.*独立.*只读/,
      /一份.*不.*共识.*没有.*失败/, /独立合成器.*主模型/],
    ['en', /explicit.*council review/i, /slim_council.*\/council.*not.*command/i, /enabled.*2.*5.*same.*independent.*read-only/i,
      /one.*not.*consensus.*no.*fail/i, /independent synthesizer.*main model/i],
  ]) {
    const root = host.render(lang)
    const council = host.find('details', null, 1)
    assert.match(readingView(root), intro)
    assert.ok(!readingView(root).includes('slim_council'), 'implementation details stay in the disclosure')
    assert.match(textOf(council), request)
    assert.match(textOf(council), seats)
    assert.match(textOf(council), outcomes)
    assert.match(textOf(council), synthesis)
  }
  assert.equal(host.calls, 0)
  assert.equal(host.writes.length, 0)
})

test('council clarifies independent permissions, startup failures and which settings are fixed per meeting', t => {
  const host = fixture(t)
  host.render()
  const report = language => { host.render(language); return textOf(host.find('details', null, 1)) }
  const zh = report('zh')
  assert.match(zh, /总开关.*议会.*不依赖.*专家/)
  assert.match(zh, /默认.*全部已启用.*MCP/)
  assert.match(zh, /未启动.*无法核实.*不合成/)
  assert.match(zh, /独立合成器.*不调用工具/)
  const en = report('en')
  assert.match(en, /both.*switch.*council.*specialist/i)
  assert.match(en, /never starts.*unverified.*no synthesis/i)
  assert.match(en, /independent synthesizer.*no tools/i)
  host.useMain(true)
  assert.match(report('zh'), /合成后.*恢复/)
  assert.match(report('en'), /restored after synthesis/)
  assert.equal(host.writes.length, 0)
})

test('settings describe read-only council seats and explain why independent controls are disabled', t => {
  const host = fixture(t)
  host.render()
  assert.match(host.find('summary', 'Council')['aria-description'], /explicit.*start/i)
  assert.match(host.find('button', 'Enable council')['aria-description'], /next meeting/i)
  for (const id of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
    assert.match(host.find('button', `Read-only seat · ${id}`)['aria-description'], /read-only.*2.*5/i)
  }
  const checkbox = host.find('input', 'Synthesize with the main model')
  assert.match(checkbox['aria-description'], /main model.*independent.*keep/i)
  assert.match(checkbox['aria-description'], /delegat.*check/i)
  checkbox.onChange({ target: { checked: true } })
  const english = textOf(host.render())
  assert.match(english, /available.*permission.*fixer.*oracle.*designer/i)
  assert.match(english, /main model.*review.*evidence.*decid/i)
  const chinese = textOf(host.render('zh'))
  assert.match(chinese, /角色可用.*权限允许.*fixer.*oracle.*designer/)
  assert.match(chinese, /主模型.*审查证据.*裁决/)
  assert.match(host.find('input', '由主模型合成')['aria-description'], /委派.*验证.*独立合成器.*保留/)
  const main = host.find('label', '主模型合成强度').children[1]
  assert.match(main['aria-description'], /合成.*沿用.*默认.*动态.*原生/)
  const disabled = host.find('select', '独立合成模型 · 模型来源')
  assert.equal(disabled.disabled, true)
  assert.match(disabled['aria-description'], /主模型.*合成.*保留/)
  assert.match(host.find('textarea', '独立合成模型 · 附加提示词')['aria-description'], /主模型.*合成.*保留/)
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
  const failure = host.find('label', 'If judging fails').children[1]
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
    host.change('Provider', i === 2 ? 'q' : 'p', i + 1)
    host.change('Model', ['a', 'plain', 'c'][i], i + 1)
  }
  assert.equal(host.find('button', 'Add fallback · 3/3').disabled, true)
  assert.equal(host.page().issues.length, 0)
  host.change('Provider', 'p', 3)
  host.change('Model', 'b', 3)
  assert.equal(host.page().issues[0].reason, 'duplicateFallback')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.change('Provider', 'q', 3)
  host.change('Model', 'c', 3)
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
  assert.equal(main().value, 'dynamic')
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
  assert.equal(host.page().config.mainEffort, 'dynamic')
  assert.ok(host.writes[0].ops.every(op => op.path[0] !== 'mainEffort'), 'implicit defaults should not create overrides')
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

test('council admissionWaitMs defaults cleanly, rejects invalid values and saves valid ms', async t => {
  const host = fixture(t)
  host.render()
  assert.equal(host.page().config.council.admissionWaitMs, 30000)
  const input = host.find('input', 'Seat wait limit (ms)')
  assert.equal(input.value, 30000)
  assert.match(input['aria-description'], /1–2147483647.*30000/i)
  for (const invalid of ['', '0', '-1', '1.5', '2147483648']) {
    host.change('Seat wait limit (ms)', invalid)
    assert.equal(host.page().issues.some(issue => issue.reason === 'admissionWaitError'), true, `invalid=${invalid}`)
    assert.equal(host.find('button', 'Save changes').disabled, true, `invalid=${invalid}`)
  }
  host.change('Seat wait limit (ms)', '45000')
  assert.equal(host.page().issues.length, 0)
  await host.click('Save changes')
  assert.equal(host.snapshot.value.council.admissionWaitMs, 45000)
  host.render('zh')
  assert.match(host.find('input', '席位等待上限（毫秒）')['aria-description'], /1–2147483647.*30000/)
})

test('main synthesis can choose its own effort and keeps disabled independent data until restore', async t => {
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
  for (const name of ['Routing', 'Provider', 'Model']) {
    const control = host.find('select', `Independent synthesizer · ${name}`)
    assert.equal(control.disabled, true)
    assert.equal(control.onChange, undefined)
  }
  assert.throws(() => host.find('select', 'Independent synthesizer · Reasoning effort'), /missing select/)
  const level = host.find('label', 'Main synthesis effort').children[1]
  assert.equal(level.disabled, false)
  assert.equal(level.value, 'inherit')
  assert.deepEqual(level.children.map(item => item.value), ['inherit', 'default', 'dynamic', 'high', 'auto', 'low'])
  host.change('Main synthesis effort', 'nonexistent')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.change('Main synthesis effort', 'low')
  host.click('Read-only seat · delta')
  host.render()
  await host.click('Save changes')
  assert.equal(host.snapshot.value.council.useMain, true)
  assert.equal(host.snapshot.value.council.mainEffort, 'low')
  assert.deepEqual(host.snapshot.value.council.synthesizer, synthesizer)
  host.render()
  host.useMain(false)
  assert.equal(host.find('select', 'Independent synthesizer · Model').value, 'removed')
  assert.equal(host.find('button', 'Save changes').disabled, true)
  host.choose('Independent synthesizer · Model', 'a')
  await host.click('Save changes')
  assert.equal(host.snapshot.value.council.useMain, false)
  assert.equal(host.snapshot.value.council.mainEffort, 'low')
  assert.equal(host.snapshot.value.council.synthesizer.effort, 'high')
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
    host.change('Provider', i === 2 ? 'q' : 'p', i + 1)
    host.change('Model', ['a', 'plain', 'c'][i], i + 1)
  }
  assert.equal(host.find('button', 'Add fallback · 3/3').disabled, true)
  assert.equal(host.page().issues.length, 0)
  host.change('Provider', 'p', 3)
  host.change('Model', 'b', 3)
  assert.equal(host.page().issues.some(issue => issue.reason === 'duplicateFallback'), true)
  host.change('Provider', 'q', 3)
  host.change('Model', 'c', 3)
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
  assert.ok(host.menu(id, false, true).disabled)
  const control = host.menu(id)
  assert.equal(control['aria-checked'], false)
  assert.match(JSON.stringify(control), /Auto Slim.*This session only/)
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
  host.click('Thinking level · Auto  ›')
  assert.equal(host.opened.key, 'auto-slim-effort')
  const pane = host.menu(id, true)
  assert.equal(pane.value, 'dynamic')
  assert.ok(pane.autoFocus)
  assert.deepEqual(pane.children.map(o => o.value), ['dynamic', 'default', 'follow', 'high', 'auto'])
  assert.equal(pane.children.find(o => o.value === 'auto').children[0], 'Model native · auto')
  const manual = pane.onChange({ target: { value: 'high' } })
  assert.deepEqual(JSON.parse(host.requests[2].init.body), { mainEffort: 'high' })
  host.requests[2].reply({ enabled: true, mainEffort: 'high' })
  await manual
  assert.equal(host.menu(id, true).value, 'high')
  assert.equal(host.page().dirty, true)
  assert.equal(host.page().config.specialistsFirst, false)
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
  host.find('button', 'Thinking level · Follow manual selection  ›')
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
  const pane = host.menu('A', true)
  assert.deepEqual(pane.children.map(o => o.value), ['dynamic', 'default', 'follow', 'low'])
  await pane.onChange({ target: { value: 'high' } })
  assert.equal(host.requests.length, 2)
  const pending = pane.onChange({ target: { value: 'low' } })
  host.requests[2].fail()
  await pending
  assert.equal(host.menu('A', true).value, 'dynamic')
  assert.match(host.failures.at(-1), /Could not confirm/)
  assert.equal(host.writes.length, 0)
})

test('menu distinguishes an unavailable catalog from a model that does not support native auto', async t => {
  const host = fixture(t)
  host.menu('A')
  host.requests[0].reply({ enabled: true, mainEffort: 'auto' })
  await setImmediate()
  const state = host.directories.get('A').store.getSnapshot()
  Object.assign(state, { routable: null, status: 'error', error: 'private' })
  host.menu('A')
  host.find('button', 'Thinking level · Model native · auto  ›')
  assert.match(JSON.stringify(host.menuView), /Could not load models/)
  const pane = host.menu('A', true)
  const saved = pane.children.find(o => o.value === 'auto')
  assert.ok(saved.disabled)
  assert.equal(saved.children[0], 'Model native · auto')
  assert.match(JSON.stringify(host.menuView), /Could not load models/)
  assert.doesNotMatch(JSON.stringify(host.menuView), /private|Loading models|Unsupported effort/)
  Object.assign(state, { routable: true, status: 'ready', current: { provider: 'p', model: 'b' } })
  assert.equal(host.menu('A', true).value, 'auto')
  assert.match(JSON.stringify(host.menuView), /Unsupported effort/)
  const save = host.menu('A', true).onChange({ target: { value: 'dynamic' } })
  assert.deepEqual(JSON.parse(host.requests[1].init.body), { mainEffort: 'dynamic' })
  host.requests[1].reply({ enabled: true, mainEffort: 'dynamic' })
  await save
  assert.equal(host.menu('A', true).value, 'dynamic')
  assert.doesNotMatch(JSON.stringify(host.menuView), /Unsupported effort/)
})

test('reopening the menu waits for the host takeover before offering Auto again', async t => {
  const host = fixture(t)
  host.menu('A')
  host.requests[0].reply({ enabled: true, mainEffort: 'dynamic' })
  await setImmediate()
  host.menu('A', true)
  host.menu('A')
  host.menu('A')
  assert.ok(host.find('button', 'Thinking level · Auto  ›').disabled)
  host.requests[1].reply({ enabled: true, mainEffort: 'follow' })
  await setImmediate()
  host.menu('A')
  host.click('Thinking level · Follow manual selection  ›')
  const pane = host.menu('A', true)
  assert.equal(pane.value, 'follow')
  const save = pane.onChange({ target: { value: 'dynamic' } })
  assert.deepEqual(JSON.parse(host.requests[2].init.body), { mainEffort: 'dynamic' })
  host.requests[2].reply({ enabled: true, mainEffort: 'dynamic' })
  await save
  assert.equal(host.menu('A', true).value, 'dynamic')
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
    const save = host.menu('A', true, false, language).onChange({ target: { value: 'high' } })
    host.requests.at(-1).fail({ error, message: 'private' })
    await save
    assert.match(host.failures.at(-1), text)
    assert.equal(host.menu('A', true, false, language).value, 'auto')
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
  host.find('button', 'Thinking level · High  ›')
  assert.match(JSON.stringify(host.menuView), /Could not apply/)
  let pane = host.menu('A', true, false, 'zh')
  assert.equal(pane.value, 'high')
  assert.match(JSON.stringify(host.menuView), /未能应用/)
  const save = pane.onChange({ target: { value: 'auto' } })
  assert.deepEqual(JSON.parse(host.requests.at(-1).init.body), { mainEffort: 'auto' })
  host.requests.at(-1).reply({ enabled: true, mainEffort: 'auto', effortStatus: 'pending' })
  await save
  pane = host.menu('A', true)
  assert.equal(pane.value, 'auto')
  assert.match(JSON.stringify(host.menuView), /Pending verification/)
  assert.doesNotMatch(JSON.stringify(host.menuView), /Could not apply/)
  const retry = pane.onChange({ target: { value: 'dynamic' } })
  host.requests.at(-1).reply({ enabled: true, mainEffort: 'dynamic' })
  await retry
  assert.equal(host.menu('A', true).value, 'dynamic')
  assert.doesNotMatch(JSON.stringify(host.menuView), /Pending verification|Could not apply/)
})

const textOf = node => typeof node === 'object' ? node?.children?.map(textOf).join('') ?? '' : String(node)

test('progress dock names only confirmed roles and stages, never infers execution from the parent', async t => {
  const host = fixture(t)
  const sessionId = 'main /?'
  const view = language => host.progress(sessionId, { running: true, lastAgentError: 'private' }, language)
  assert.equal(view(), null)
  const [read] = host.requests
  assert.equal(read.url, 'api/dsh-auto-slim/progress?sessionId=main%20%2F%3F')
  assert.equal(read.init.method, 'GET')
  assert.equal(read.init.mode, 'same-origin')
  assert.equal(read.init.cache, 'no-store')
  read.reply({ sessionId, items: [
    { id: 'private', role: 'designer', stage: 'waiting' }, { id: 'b', role: 'oracle', stage: 'judging' },
    { id: 'c', role: 'councillor-alpha', stage: 'starting' }, { id: 'd', role: 'fixer', stage: 'running' },
    { id: 'e', role: 'private', stage: 'running' }, { id: 'f', role: 'observer', stage: 'tool/call' },
  ] })
  await setImmediate()
  assert.equal(view()['aria-label'], 'Delegation progress')
  const rows = () => host.find('ul').children.map(textOf)
  assert.deepEqual(rows(), ['Designer · Waiting', 'Oracle · Judging', 'Seat alpha · Starting', 'Fixer · Running'])
  assert.doesNotMatch(JSON.stringify(view('zh')), /private|tool\/call/)
  assert.deepEqual(rows(), ['设计 · 等待中', '顾问 · 判断中', '席位 alpha · 启动中', '实现 · 执行中'])
  assert.equal(host.requests.length, 1, 'opening a chat does not fetch usage')
})

test('progress separates multiple attempts, known past steps and unconfirmed outcomes', async t => {
  const host = fixture(t)
  const view = language => host.progress('A', {}, language)
  view()
  host.requests[0].reply({ sessionId: 'A', items: [
    { id: '1', role: 'librarian', stage: 'completed', attempt: 3, fallbackIndex: 2, judged: true, waited: true },
    { id: '2', role: 'council', stage: 'unreconciled', reasonCode: 'private' },
    { id: '3', role: 'councillor-epsilon', stage: 'cancelled' },
    { id: '4', role: 'designer', stage: 'retrying', attempt: 2 },
    { id: '5', role: 'observer', stage: 'fallback', fallbackIndex: 1 },
    { id: '6', role: 'explorer', stage: 'failed', reasonCode: 'private', message: 'private', attempt: 'private' },
  ] })
  await setImmediate()
  const dock = view('zh')
  assert.doesNotMatch(JSON.stringify(dock), /private|执行中/)
  const headline = textOf(host.find('summary'))
  assert.match(headline, /失败|未对账/)
  assert.match(headline, /设计 · 重试中/, 'older failures do not crowd current work out of the summary')
  const rows = host.find('ul').children.map(textOf)
  assert.ok(rows.includes('议会合成 · 未对账'))
  assert.ok(rows.includes('席位 epsilon · 已取消'))
  assert.ok(rows.includes('设计 · 重试中 · 第 2 次尝试'))
  assert.ok(rows.includes('观察 · 切换备选 · 备选 1'))
  assert.ok(rows.includes('文献检索 · 已完成 · 第 3 次尝试 · 备选 2 · 曾等待 · 曾调用判断模型'))
  assert.match(textOf(view()), /Council synthesis · Unreconciled/)
  assert.match(textOf(view()), /Waited · Judge model called/)
})

test('progress explains allowed reasons without echoing exceptions, unsupported codes or guessed causes', async t => {
  const host = fixture(t)
  const view = language => host.progress('A', {}, language)
  view()
  const reasons = [
    ['failed', 'ADMISSION_TIMEOUT', '等待名额超时'], ['failed', 'no-capacity', '没有可用名额'],
    ['failed', 'start-failed', '未能启动'], ['failed', 'UNKNOWN_MODEL', '模型不可用'],
    ['unreconciled', 'TASK_LEDGER_UNAVAILABLE', '无法核实任务记录'],
    ['cancelled', 'CHILD_ABORTED', '任务已中止'], ['failed', 'SEAT_FAILED', '席位未能完成任务'],
    ['failed', 'failed-before-dispatch', '派发前失败'], ['cancelled', 'cancelled-before-dispatch', '派发前取消'],
  ]
  host.requests[0].reply({ sessionId: 'A', items: [...reasons,
    ['failed', 'private'], ['unreconciled', 'constructor'], ['running', 'LEDGER_REFUSED'], ['cancelled', ['CHILD_ERROR']],
  ].map(([stage, reasonCode], index) => ({ id: String(index), role: 'oracle', stage, reasonCode, message: 'private' })) })
  await setImmediate()
  assert.doesNotMatch(JSON.stringify(view('zh')), /private|constructor|LEDGER_REFUSED|CHILD_ERROR/)
  const rows = host.find('ul').children.map(textOf)
  for (const [, code, explanation] of reasons) {
    assert.ok(rows.some(row => row.includes(code) && row.includes(explanation)), code)
  }
  assert.match(textOf(view('en')), /Timed out waiting for capacity/)
})

test('progress reads only a visible bound session, aborts on hide or switch, and rejects stale results', async t => {
  const window = new EventTarget()
  const document = Object.assign(new EventTarget(), { hidden: true, querySelector: () => true })
  const host = fixture(t, undefined, { window, document })
  const visibility = hidden => { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')) }
  const focus = () => window.dispatchEvent(new Event('focus'))
  const running = sessionId => ({ sessionId, items: [{ id: '1', role: 'fixer', stage: 'running' }] })
  host.progress('A')
  focus()
  assert.equal(host.requests.length, 0)
  visibility(false)
  focus()
  assert.equal(host.requests.length, 1, 'focus while a read is pending must not duplicate it')
  host.progress('B')
  assert.ok(host.requests[0].init.signal.aborted)
  host.requests[1].reply(running('A'))
  await setImmediate()
  assert.equal(host.progress('B'), null, 'wrong-session reply is never visible')
  focus()
  host.requests[2].reply(running('B'))
  host.requests[0].reply(running('A'))
  await setImmediate()
  assert.match(textOf(host.progress('B')), /Fixer · Running/)
  visibility(true)
  assert.equal(host.progress('B'), null, 'the last running label must not reappear on wake')
  visibility(false)
  visibility(true)
  assert.ok(host.requests[3].init.signal.aborted)
  visibility(false)
  host.events.get('connection/reset')()
  assert.equal(host.progress('B'), null)
  assert.ok(host.requests[4].init.signal.aborted)
  host.closeDock()
  assert.ok(host.requests[5].init.signal.aborted)
  focus()
  visibility(false)
  for (const session of [{ blank: true }, { sessionId: 'C' }, { removed: true }, { openState: 'loading' }]) host.progress('B', session)
  host.progress('')
  assert.equal(host.requests.length, 6)
})

function progressClock() {
  const timers = new Map()
  const clock = {
    setTimeout(fn, delay) { const id = {}; timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
  }
  const advance = () => {
    assert.equal(timers.size, 1, 'one future read or request deadline')
    const [[id, task]] = timers
    timers.delete(id)
    task.fn()
    return task.delay
  }
  return { clock, timers, advance }
}

test('progress polls active work, backs off without stale execution, and stops on the first confirmed outcome', async t => {
  const { clock, timers, advance } = progressClock()
  const host = fixture(t, undefined, clock)
  const view = running => host.progress('A', { running })
  async function reply(stage) {
    host.requests.at(-1).reply({ sessionId: 'A', items: stage ? [{ id: '1', role: 'oracle', stage }] : [] })
    await setImmediate()
  }
  view(false)
  await reply()
  assert.equal(view(false), null)
  assert.equal(timers.size, 0)
  view(true)
  assert.equal(host.requests.length, 2, 'parent starts: refresh even without current items')
  await reply('judging')
  const period = advance()
  assert.ok(period >= 1000 && period <= 3000)
  await reply('running')
  assert.match(textOf(view(true)), /Running/)
  view(false)
  await reply('running')
  assert.match(textOf(view(false)), /Running/, 'a child can outlive the parent turn')
  advance()
  host.requests.at(-1).fail({ message: 'private' })
  await setImmediate()
  assert.doesNotMatch(JSON.stringify(view(false)), /Running|private/)
  const backoff = advance()
  assert.ok(backoff > period)
  advance() // the new read stalls until its deadline
  assert.ok(host.requests.at(-1).init.signal.aborted)
  assert.ok(advance() > backoff)
  await reply('unreconciled')
  assert.match(textOf(view(false)), /Unreconciled/)
  assert.equal(advance(), 2000)
  await reply('completed')
  assert.match(textOf(view(false)), /Oracle · Completed/)
  assert.equal(timers.size, 0)
  view(true)
  await reply('waiting')
  host.closeDock()
  assert.equal(timers.size, 0)
  assert.ok(host.requests.every(request => request.url === 'api/dsh-auto-slim/progress?sessionId=A'))
})

test('progress limits idle rechecks even on errors; focus wakes them and visibility or unmount cancels them', async t => {
  const { clock, timers, advance } = progressClock()
  const window = new EventTarget()
  const document = Object.assign(new EventTarget(), { hidden: false, querySelector: () => true })
  const host = fixture(t, undefined, { ...clock, window, document })
  const view = () => host.progress('A')
  const unknown = async () => {
    host.requests.at(-1).reply({ sessionId: 'A', items: [{ id: '1', role: 'oracle', stage: 'unreconciled', attempt: 2 }] })
    await setImmediate()
    assert.match(textOf(view()), /Oracle · Unreconciled · Attempt 2/)
    assert.doesNotMatch(textOf(view()), /Running|Completed/)
  }
  view()
  await unknown()
  for (const delay of [2000, 5000, 10000]) {
    assert.equal(advance(), delay)
    await unknown()
  }
  assert.equal(host.requests.length, 4)
  assert.equal(timers.size, 0, 'passive checks must stop even if the record has not settled')
  window.dispatchEvent(new Event('focus'))
  await unknown()
  assert.equal(advance(), 2000)
  host.requests.at(-1).fail({ message: 'private' })
  await setImmediate()
  assert.equal(advance(), 5000, 'a failed check consumes one of the three attempts')
  await unknown()
  assert.equal(advance(), 10000)
  host.requests.at(-1).fail()
  await setImmediate()
  assert.equal(timers.size, 0)
  window.dispatchEvent(new Event('focus'))
  await unknown()
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(timers.size, 0)
  assert.equal(view(), null)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  await unknown()
  assert.equal(timers.size, 1)
  host.closeDock()
  assert.equal(timers.size, 0)
  assert.ok(host.requests.every(request => request.url === 'api/dsh-auto-slim/progress?sessionId=A'))
})

test('progress never publishes contradictory or unidentified tasks as running', async t => {
  const host = fixture(t)
  const progress = () => host.progress('A')
  progress()
  host.requests[0].reply({ sessionId: 'A', items: [
    { role: 'oracle', stage: 'running' }, { id: '', role: 'designer', stage: 'running' },
    { id: 'conflict', role: 'fixer', stage: 'running' }, { id: 'conflict', role: 'fixer', stage: 'failed' },
  ] })
  await setImmediate()
  assert.equal(progress(), null)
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
  const view = textOf(host.usage('A'))
  const metrics = i => textOf(host.find('dl', null, i))
  assert.match(view, /Total tokens8/)
  assert.match(metrics(0), /Cache readNot reportedCache writeNot reportedCache hit rate—/)
  assert.match(metrics(1), /Cache readNot reportedCache writeNot reportedCache hit rate—/)
  assert.match(metrics(2), /Cache read0Cache write0Cache hit rate0%/)
  assert.match(metrics(3), /Cache read0Cache write0Cache hit rate—/)
  assert.match(metrics(4), /Cache read0Cache writeNot reportedCache hit rate—/)
  assert.match(metrics(5), /Cache readNot reportedCache write0Cache hit rate—/)
})

test('usage marks partial cache reporting per field, also within a confirmed council seat', async t => {
  const host = fixture(t)
  host.usage('A')
  const data = usageReport()
  data.totals = { ...data.totals, cacheReadReportedCalls: 3 }
  data.council = [{ ...data.subagentTotals, label: 'councillor-alpha', cacheWriteReportedCalls: 1, cacheWrite: 0 }]
  host.requests[0].reply(data)
  await setImmediate()
  const initial = textOf(host.usage('A'))
  assert.match(initial, /Total tokens872/)
  assert.match(textOf(host.find('dl')), /Cache read400 · Partial: 3 \/ 5Cache write100Cache hit rate—/)
  host.click('Agent')
  host.usage('A')
  host.find('label').children[0].onChange({ target: { checked: true } })
  const view = textOf(host.usage('A', 'zh'))
  assert.match(view, /席位 alpha.*缓存读取400缓存写入0 · 部分上报：1 \/ 5缓存命中率—/)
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
  const view = textOf(host.usage('A'))
  assert.match(view, /Total tokens0Main session0SubagentsNot reported/)
  assert.match(textOf(host.find('dl')), /Cache hit rate—/)
  assert.match(textOf(host.find('dl')), /Reasoning tokens0Reasoning reported1 \/ 2/)
  assert.match(textOf(host.find('dl', null, 1)), /Reasoning tokensNot reported/)
  const judge = host.find('summary', null, 1)
  assert.equal(textOf(judge.children[0]), 'Judge Zero · Not reported × 3')
  assert.equal(textOf(judge.children[1]), '0')
  assert.match(view, /Judge MissingNot reported × 2$/)
  const refresh = host.click('Refresh usage')
  host.requests[1].reply({ ...data, totals: absent, rootTotals: absent, byModel: [], judges: [] })
  await refresh
  const missing = textOf(host.usage('A', 'zh'))
  assert.match(missing, /总用量未上报主会话未上报子代理未上报/)
  assert.doesNotMatch(missing, /输入0|输出0|推理0|命中率0%/)
})

test('usage reports the observed range and separates missing reasons without exposing session details', async t => {
  const host = fixture(t)
  const view = language => host.usage('A', language)
  view()
  const data = usageReport()
  data.range = { sessionCount: 6, subagentCount: 5, activeSessionCount: 2, idleSessionCount: 4,
    excludedNonSubagentCount: 7, assistantWithoutUsage: 3, private: 'private' }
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
  assert.match(coverage, /Unreadable2External1Missing logs1/)
  assert.match(textOf(view('zh')), /统计范围与缺报.*不可读2外部执行1缺少日志1/)
  assert.equal(host.requests.length, 1)
})

test('usage group filters and council drill-down are local; unreported judge usage is not zero', async t => {
  const host = fixture(t)
  const view = language => JSON.stringify(host.usage('S', language))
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
  assert.doesNotMatch(view(), /"root"|"council-alpha"|private/)
  assert.match(view(), /872.*Seat alpha.*Not reported × 1.*402/)
  assert.match(view(), /Seat beta.*Not reported × 2.*Council synthesis.*"0"/)
  assert.match(view('zh'), /席位 alpha.*席位 beta.*议会合成/)
  host.find('input', '筛选分组').onChange({ target: { value: 'alpha' } })
  assert.doesNotMatch(view(), /Seat beta|Council synthesis/)
  assert.match(view(), /872.*Seat alpha.*Judge R/)
  host.find('input', 'Filter groups').onChange({ target: { value: 'absent' } })
  assert.match(view(), /No matching groups/)
  assert.equal(host.requests.length, 1)
  assert.equal(host.writes.length, 0)
})

test('usage council-only filters never fall back to ordinary agents on refresh', async t => {
  const host = fixture(t)
  const view = () => textOf(host.usage('A'))
  view()
  const data = usageReport()
  host.requests[0].reply({ ...data, council: [{ ...data.subagentTotals, label: 'councillor-alpha', unreported: 0 }] })
  await setImmediate()
  view()
  host.click('Agent')
  view()
  host.find('input', null, 1).onChange({ target: { checked: true } })
  assert.match(view(), /Seat alpha/)
  const refresh = host.click('Refresh usage')
  host.requests[1].reply({ ...data, council: [] })
  await refresh
  const empty = view()
  assert.doesNotMatch(empty, /council-alpha|root/)
  assert.match(empty, /No matching groups/)
  host.find('input', null, 1).onChange({ target: { checked: false } })
  assert.match(view(), /council-alpha/)
  assert.throws(() => host.find('label'), /missing label/, 'a council-like name does not enable the council filter')
  assert.equal(host.requests.length, 2)
})
