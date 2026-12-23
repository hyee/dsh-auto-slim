// Classic DSH Web module. No build step, Node imports or network assets.
window.__ModuleLoader__.load({
  id: 'dsh-auto-slim',
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const ns = 'auto-slim'
    const roles = ['explorer', 'oracle', 'designer', 'fixer', 'observer']
    const strategies = ['conservative', 'balanced', 'aggressive']
    const effortModes = ['default', 'inherit']
    const cap = 3
    const labels = {
      nav: ['专家委派', 'Delegation'], enabled: ['启用专家委派', 'Enable delegation'],
      first: ['专家优先', 'Prefer specialists'], strategy: ['委派策略', 'Strategy'],
      conservative: ['保守', 'Conservative'], balanced: ['均衡', 'Balanced'], aggressive: ['积极', 'Aggressive'],
      timing: ['保存后从下一次相关操作开始生效，不影响正在执行的请求。', 'Saved changes apply to the next operation, not requests in progress.'],
      scheme: ['当前方案', 'Active preset'], factory: ['默认方案', 'Default'],
      create: ['新建', 'New'], copy: ['复制', 'Duplicate'], name: ['方案名称', 'Preset name'],
      remove: ['删除', 'Delete'], confirm: ['确认删除', 'Confirm deletion'], cancel: ['取消', 'Cancel'],
      roles: ['专家角色', 'Specialists'], explorer: ['探索', 'Explorer'], oracle: ['顾问', 'Oracle'],
      designer: ['设计', 'Designer'], fixer: ['实现', 'Fixer'], observer: ['审查', 'Observer'],
      off: ['已停用', 'Disabled'], follow: ['跟随主模型', 'Follow parent'], fixed: ['固定模型', 'Fixed model'],
      route: ['模型来源', 'Routing'], provider: ['供应商', 'Provider'], model: ['模型', 'Model'],
      choose: ['请选择', 'Select…'], effort: ['推理强度', 'Reasoning effort'], default: ['模型默认', 'Model default'],
      inherit: ['继承主模型强度', 'Inherit parent effort'], native: ['模型原生', 'Model native'],
      fallback: ['备选', 'Fallback'], add: ['添加备选', 'Add fallback'], up: ['上移', 'Move up'],
      tools: ['外部工具范围', 'External tools'], all: ['全部可用服务', 'All eligible services'],
      selected: ['仅限列表（留空即禁用）', 'Allow list (empty disables all)'],
      ids: ['服务 ID，每行一个', 'Service IDs, one per line'], policy: ['可信只读服务', 'Trusted read-only services'],
      policyHelp: ['仅填写已核实只读的服务 ID。只读角色还须允许该服务，所有角色均受宿主权限限制。', 'Only mark verified read-only services. Read-only roles must also allow them. Host permissions always apply.'],
      refresh: ['刷新模型目录', 'Refresh models'], catalogLoading: ['正在读取模型目录…', 'Loading models…'],
      partial: ['部分供应商未能加载。', 'Some providers could not be loaded.'],
      catalogError: ['无法读取模型目录，请重试。', 'Could not load models. Please retry.'],
      empty: ['目录暂无可用模型，请先在模型设置中添加。', 'No available models. Add one in Models first.'],
      incomplete: ['请选择供应商和模型。', 'Select a provider and a model.'],
      missing: ['模型不可用，请重新选择或刷新目录。', 'Model unavailable. Choose another or refresh.'],
      unsupported: ['当前模型不支持此强度，请重新选择。', 'Unsupported effort. Choose another.'],
      dynamic: ['跟随主模型时请选择模型默认或继承。', 'For a changing parent, use model default or inherit.'],
      invalidId: ['请检查服务 ID。', 'Check the service IDs.'],
      loading: ['正在读取委派设置…', 'Loading delegation settings…'],
      unavailable: ['此主机未提供委派设置。请检查插件是否启用。', 'Settings unavailable. Check that this plugin is enabled.'],
      readonly: ['当前主机为只读。', 'This host is read-only.'],
      reset: ['主机连接已更新，已清除旧草稿。', 'Connection changed. Previous drafts were cleared.'],
      conflict: ['设置已在别处更新。草稿未覆盖新版本，请放弃草稿后重新编辑。', 'Settings changed elsewhere. Discard your draft and reapply changes to the new version.'],
      save: ['保存更改', 'Save changes'], discard: ['放弃草稿', 'Discard'], dirty: ['有未保存的更改', 'Unsaved changes'],
      saving: ['正在保存…', 'Saving…'], saved: ['已保存，下次相关操作生效。', 'Saved for the next operation.'],
      failed: ['未能确认保存。草稿已保留，请检查连接后重试。', 'Save not confirmed. Draft retained. Check your connection and retry.'],
      preview: ['旧配置导入预览', 'Preview legacy settings'],
      paste: ['只粘贴脱敏后的插件 JSON。仅在本页统计，不读取旧配置文件，也不会导入或写入。', 'Paste redacted plugin JSON only. Local summary only; no old profile access, import or write.'],
      inspect: ['预览并清空输入', 'Preview and clear input'], invalid: ['无法识别配置。请检查 JSON（最多 128 KiB）。', 'Unrecognized configuration. Check the JSON (128 KiB max).'],
      count: ['方案数', 'Presets'], fixedCount: ['固定模型角色数', 'Fixed routes'], fallbackCount: ['备选数', 'Fallbacks'],
    }
    const dictionary = i => Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v[i]]))

    // The shell owns theme, typography, scrolling and module stylesheet eviction.
    if (typeof document !== 'undefined' && !document.querySelector('style[data-plugin-css="dsh-auto-slim/settings.css"]')) {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'dsh-auto-slim')
      style.setAttribute('data-plugin-css', 'dsh-auto-slim/settings.css')
      style.textContent = `
.das{--accent:var(--dsw-alias-state-business-primary,#385be8);--line:var(--dsw-alias-border-l2,#878fa333);--muted:var(--dsw-alias-label-secondary,#6a7281);--base:var(--dsw-alias-bg-layer-2,Canvas);--soft:color-mix(in srgb,var(--accent) 8%,transparent);container-type:inline-size;color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:14px;line-height:1.5;overflow-wrap:anywhere;padding-block:8px;min-width:0}
.das *{box-sizing:border-box;min-width:0}.das :is(h2,h3,p,fieldset){margin:0}.das h2{font-size:18px;font-weight:600}.das h3{font-size:14px;font-weight:550}.das small,.das .note,.das label{font-size:12px;color:var(--muted)}
.das.stack,.das .stack{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}.das fieldset{padding:0;border:0}.das .row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.das .grow{flex:1 1 110px}.das .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(140px,100%),1fr));gap:10px}
.das .panel{border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--base));border:1px solid var(--dsw-alias-settings-card-stroke,var(--line));padding:14px 16px}.das .lead{background-image:linear-gradient(115deg,var(--soft),transparent 68%)}
.das :is(button,input,select,textarea){font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,CanvasText);padding:6px 10px;min-height:34px;border-radius:9px;border:1px solid var(--line);background:var(--base);max-width:100%}.das :is(input,textarea,select){display:block;width:100%;margin-top:4px}.das textarea{resize:vertical;font:12px/1.6 ui-monospace,monospace}.das :is(button,select,summary){cursor:pointer}.das :is(button,select,textarea,input):disabled{opacity:.54;cursor:not-allowed}.das :focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--accent));outline-offset:2px;scroll-margin-bottom:108px}
.das .primary{background:var(--accent);color:var(--dsw-alias-label-primary-foreground,white);border-color:transparent;padding-inline:16px}.das .quiet{border-color:transparent;background:transparent}.das .danger,.das .error{color:var(--dsw-alias-state-error-primary,#c53d37)}.das .error{font-size:13px}.das button:not(:disabled):hover{box-shadow:inset 0 0 0 1px var(--accent)}
.das .switch{display:flex;align-items:center;justify-content:space-between;gap:10px;border:0;background:transparent;padding:4px;font-size:14px}.das .switch i{padding:3px;width:38px;height:22px;border-radius:14px;background:var(--muted);flex:none}.das .switch i:after{content:'';display:block;border-radius:50%;width:16px;height:16px;background:#fff;box-shadow:0 1px 3px #0002}.das .switch[aria-checked=true] i{background:var(--accent)}.das .switch[aria-checked=true] i:after{transform:translateX(16px)}
.das .roles{padding-block:2px}.das .role+.role{border-top:1px solid var(--line)}.das .reveal{padding:10px 2px;text-align:start;display:flex;align-items:center;gap:10px}.das .reveal strong{font-weight:550}.das .reveal small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.das .badge{font:600 12px ui-monospace,monospace;background:var(--soft);color:var(--accent);padding:8px;border-radius:10px;flex:none}.das .reveal:after{content:'';width:7px;height:7px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(45deg);margin:0 6px 4px auto;flex:none}.das .reveal[aria-expanded=true]:after{transform:rotate(225deg);margin-bottom:-4px}.das .body{padding-bottom:16px}.das .backup{border-left:2px solid var(--accent);padding-left:10px}.das summary{font-size:13px;padding:4px 0}.das details[open]>summary{margin-bottom:10px}
.das footer{position:sticky;bottom:0;background:var(--base);border-top:1px solid var(--line);padding:12px 0;z-index:1}.das .meta{font:11px ui-monospace,monospace;color:var(--muted);letter-spacing:.04em}.das .full{flex-basis:100%}
@container (max-width:375px){.das .panel{padding-inline:10px}.das .grid{grid-template-columns:1fr}.das footer .grow{flex-basis:100%}.das .grid button{justify-self:start}}
@media(prefers-reduced-motion:no-preference){.das .switch i:after{transition:transform .16s}.das .body{animation:das-show .18s ease-out}@keyframes das-show{from{opacity:0;transform:translateY(-3px)}}}
@media(forced-colors:active){.das .switch i{outline:1px solid ButtonText}.das .switch i:after{background:ButtonText}}
`
      document.head.appendChild(style)
    }

    const copy = value => JSON.parse(JSON.stringify(value))
    const list = value => Array.isArray(value) ? value : []
    const fresh = () => ({ enabled: true, model: 'inherit', effort: 'default', fallbacks: [], externalTools: 'all' })
    const schemeOf = config => config.schemes.find(s => s.id === config.activeScheme)
    const title = (s, t) => s.name || (s.id === 'default' ? t('factory') : s.id)
    const cleanIds = ids => [...new Set(ids.map(id => id.trim()).filter(Boolean))]

    // Only project the six editable fields. Keep unknown scheme properties intact.
    function draftOf(raw) {
      const schemes = copy(list(raw.schemes))
      if (!schemes.some(s => s.id === 'default')) schemes.unshift({ id: 'default', name: '', specialists: {} })
      for (const s of schemes) {
        s.specialists ??= {}
        for (const role of roles) s.specialists[role] = { ...fresh(), ...s.specialists[role] }
      }
      return {
        enabled: raw.enabled !== false, specialistsFirst: raw.specialistsFirst !== false,
        delegationStrategy: strategies.includes(raw.delegationStrategy) ? raw.delegationStrategy : 'balanced',
        activeScheme: schemes.some(s => s.id === raw.activeScheme) ? raw.activeScheme : 'default', schemes,
        externalToolPolicies: Object.keys(raw.externalToolPolicies || {}).filter(id => raw.externalToolPolicies[id] === 'read-only'),
      }
    }

    function operations(base, draft) {
      const changes = []
      for (const field of Object.keys(base)) {
        if (JSON.stringify(base[field]) === JSON.stringify(draft[field])) continue
        let value = copy(draft[field])
        if (field === 'externalToolPolicies') value = Object.fromEntries(cleanIds(value).map(id => [id, 'read-only']))
        if (field === 'schemes') for (const scheme of value) for (const role of roles) {
          const a = scheme.specialists[role]
          if (a.externalTools !== 'all') a.externalTools = cleanIds(a.externalTools)
        }
        changes.push({ op: 'set', path: [field], value })
      }
      return changes
    }

    // Never render arbitrary input, even strings inside recognized fields. Only
    // counts, boolean switches and known enum values leave this local preview.
    function preview(text) {
      if (text.length > 131072) return null
      try {
        const input = JSON.parse(text)
        const old = input['opencode-slim'] ?? input['dsh-opencode-slim'] ?? input
        const result = {}
        if (typeof old.enabled === 'boolean') result.enabled = old.enabled
        if (typeof old.specialistsFirst === 'boolean') result.first = old.specialistsFirst
        if (strategies.includes(old.delegationStrategy)) result.strategy = old.delegationStrategy
        if (Array.isArray(old.schemes)) {
          result.count = old.schemes.length
          result.fixedCount = result.fallbackCount = 0
          for (const scheme of old.schemes) for (const role of roles) {
            const a = scheme?.specialists?.[role]
            if (a?.model?.model && a.model.provider) result.fixedCount++
            result.fallbackCount += a?.fallbackModel ? 1 : Math.min(cap, list(a?.fallbacks).length)
          }
        }
        return Object.keys(result).length ? result : null
      } catch { return null }
    }

    const providerOf = (catalog, route) => catalog.groups.find(g => g.id === route.provider)
    const modelOf = (catalog, route) => providerOf(catalog, route)?.models.find(m => m.id === route.model)
    const levels = model => list(model?.reasoning?.efforts).filter(e => e.id && !effortModes.includes(e.id))
    function routeError(catalog, route, effort) {
      if (route === 'inherit') return effortModes.includes(effort) ? null : 'dynamic'
      if (!route.provider || !route.model) return 'incomplete'
      if (catalog.status !== 'ready') return catalog.status === 'error' ? 'catalogError' : 'catalogLoading'
      const model = modelOf(catalog, route)
      if (!model) return 'missing'
      if (!effortModes.includes(effort) && !levels(model).some(e => e.id === effort)) return 'unsupported'
      return null
    }
    function errors(config, catalog) {
      const issues = []
      if (cleanIds(config.externalToolPolicies).some(id => ['__proto__', 'constructor', 'prototype'].includes(id))) {
        issues.push({ reason: 'invalidId' })
      }
      for (const scheme of config.schemes) for (const role of roles) {
        const a = scheme.specialists[role]
        const active = config.enabled && scheme.id === config.activeScheme && a.enabled
        const routes = [a.model, ...a.fallbacks]
        routes.forEach((route, i) => {
          const reason = routeError(catalog, route, i ? route.effort : a.effort)
          // Never persist half-built model references, even in another preset.
          if (reason && (active || reason === 'incomplete')) issues.push({ scheme, role, i, reason })
        })
      }
      return issues
    }

    function controller(ctx) {
      const form = ctx.configForms.get(ns)
      const listeners = new Set()
      const idle = () => ({ status: 'idle', groups: [] })
      let catalog = idle(), epoch = 0, request = 0, mounted = 0, wanted = false
      let snapshot, base, draft, revision, saving = false, notice, waiting = false, disposed = false

      function publish() {
        if (disposed) return
        const host = form.getSnapshot()
        const ready = !waiting && host.status === 'ready' && host.value && Number.isInteger(host.revision)
        const conflict = !!(draft && ready && revision !== host.revision && !saving)
        const config = draft ?? (ready ? draftOf(host.value) : null)
        snapshot = {
          config, revision: draft ? revision : host.revision, epoch, catalog, saving, notice,
          status: ready ? 'ready' : waiting ? 'loading' : host.status === 'unavailable' ? 'unavailable' : 'loading',
          writable: !!(ready && host.writable), conflict, dirty: !!draft,
          issues: config ? errors(config, catalog) : [],
        }
        for (const listener of listeners) listener()
      }
      async function load() {
        if (!mounted || disposed) return
        wanted = true
        const id = ++request
        catalog = { ...idle(), status: 'loading' }
        publish()
        try {
          const result = await ctx.remote.models.catalog()
          if (id !== request) return
          if (!result.ok || !Array.isArray(result.value.groups)) throw new Error()
          const { groups, failures, routableProviders } = result.value
          catalog = {
            status: 'ready', partial: !!failures?.length,
            groups: groups.filter(g => g.models?.length && (!routableProviders || routableProviders.includes(g.id))),
          }
        } catch {
          if (id !== request) return
          catalog = { ...idle(), status: 'error' }
        }
        publish()
      }
      function clear() { draft = base = revision = notice = undefined }
      function edit(view, change) {
        if (view.epoch !== epoch || saving || !snapshot.writable || snapshot.conflict || disposed) return
        if (!draft) {
          base = view.config
          revision = view.revision
        }
        const next = copy(draft ?? base)
        change(next, schemeOf(next))
        notice = undefined
        draft = next
        if (!operations(base, next).length) clear()
        publish()
      }
      async function save() {
        if (!draft || saving || disposed) return
        publish() // recheck the revision even when a mirror notification was delayed
        if (snapshot.conflict || !snapshot.writable || snapshot.issues.length) return
        const generation = epoch
        saving = true
        publish()
        let ok = false
        try { ok = await form.mutate(operations(base, draft), revision) } catch { /* redacted */ }
        if (generation !== epoch || disposed) return
        saving = false
        if (ok) clear()
        notice = ok ? 'saved' : 'failed'
        publish()
      }
      function reset() {
        ++epoch
        ++request
        saving = wanted = false
        waiting = true // the settings provider reloads this namespace on connection/reset
        clear()
        notice = 'reset'
        catalog = idle()
        publish()
      }
      const actions = {
        edit, save, load,
        discard() { if (!saving) { clear(); publish() } },
        mount() {
          mounted++
          return () => { if (!--mounted) { ++request; catalog = idle(); wanted = false; publish() } }
        },
      }
      const page = {
        getSnapshot: () => snapshot,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      }
      publish()
      const off = [form.subscribe(() => {
        waiting = false
        if (!draft && snapshot.revision !== form.getSnapshot().revision && notice === 'saved') notice = undefined
        publish()
      }), ctx.on('connection/reset', reset)]
      for (const event of ['llm/adapters-updated', 'llm/models-updated', 'credentials/record-updated', 'credentials/reference-updated']) {
        off.push(ctx.remote.$on(event, () => { if (wanted) void load() }))
      }
      return {
        inject: () => ({ hooks: { page }, actions }),
        dispose() { disposed = true; ++request; for (const stop of off) stop(); listeners.clear() },
      }
    }

    const row = (...items) => h('div', { className: 'row' }, ...items)
    const note = text => h('p', { className: 'note' }, text)
    const button = (text, onClick, props) => h('button', { type: 'button', onClick, ...props }, text)
    const toggle = (name, checked, onClick, show = false) => button(
      h(React.Fragment, null, show && name, h('i', { 'aria-hidden': true })), onClick,
      { className: 'switch', role: 'switch', 'aria-label': name, 'aria-checked': checked })
    function select(label, value, choices, change, disabled = false) {
      const unknown = !choices.some(([id]) => id === value)
      return h('label', { className: 'grow' }, label,
        h('select', { value, disabled, onChange: e => change(e.target.value) },
          unknown && h('option', { value, disabled: true }, value),
          choices.map(([id, text]) => h('option', { key: id, value: id, disabled: id === '' }, text))))
    }
    const ids = (t, value, change) => h('label', null, t('ids'), h('textarea', {
      spellCheck: false, rows: 2, value: value.join('\n'), onChange: e => change(e.target.value.split('\n')),
    }))

    function Preview({ t }) {
      const [summary, setSummary] = React.useState()
      const input = React.useRef(null)
      return h('details', { className: 'panel' }, h('summary', null, t('preview')),
        h('div', { className: 'stack' }, h('label', null, t('paste'), h('textarea', {
          ref: input, rows: 3, spellCheck: false, autoComplete: 'off', onChange: () => setSummary(undefined),
        })), button(t('inspect'), () => {
          setSummary(preview(input.current.value))
          input.current.value = ''
        }), h('div', { role: 'status' }, summary === null ? t('invalid') : summary &&
          Object.entries(summary).map(([k, v]) => h('p', { key: k }, t(k), ' · ', k === 'strategy' ? t(v) : String(v))))))
    }

    function Schemes({ t, config, scheme, edit }) {
      const [deleting, setDeleting] = React.useState(false)
      function add(clone) {
        edit(c => {
          let index = c.schemes.length
          while (c.schemes.some(s => s.id === `preset-${index}`)) index++
          const next = clone ? copy(scheme) : { specialists: Object.fromEntries(roles.map(id => [id, fresh()])) }
          next.id = `preset-${index}`
          next.name = `${clone ? title(scheme, t) : t('scheme')} · ${index}`
          c.schemes.push(next)
          c.activeScheme = next.id
        })
      }
      return h('div', { className: 'panel stack' },
        row(select(t('scheme'), scheme.id, config.schemes.map(s => [s.id, title(s, t)]), id => edit(c => { c.activeScheme = id })),
          button(t('create'), () => add(false)), button(t('copy'), () => add(true))),
        scheme.id !== 'default' && row(h('label', { className: 'grow' }, t('name'), h('input', {
          value: scheme.name, onChange: e => edit((_, s) => { s.name = e.target.value }),
        })), deleting && button(t('cancel'), () => setDeleting(false)),
        button(t(deleting ? 'confirm' : 'remove'), () => {
          if (!deleting) return setDeleting(true)
          edit(c => {
            c.schemes = c.schemes.filter(s => s.id !== scheme.id)
            c.activeScheme = 'default'
          })
        }, { className: 'danger' })))
    }

    function Route({ t, catalog, a, index, update }) {
      const fallback = index >= 0
      const route = fallback ? a.fallbacks[index] : a.model
      const effort = fallback ? route.effort : a.effort
      const fixed = route !== 'inherit'
      const group = providerOf(catalog, route)
      const options = items => [['', t('choose')], ...list(items).map(m => [m.id, m.name || m.id])]
      const problem = routeError(catalog, route, effort)
      function patch(change) {
        update(target => {
          const ref = fallback ? target.fallbacks[index] : target.model
          Object.assign(ref, change)
        })
      }
      return h('div', { className: fallback ? 'stack backup' : 'stack' },
        fallback && row(h('strong', { className: 'grow' }, t('fallback'), ` ${index + 1}`),
          index > 0 && button(t('up'), () => update(x => {
            x.fallbacks.splice(index - 1, 0, ...x.fallbacks.splice(index, 1))
          })), button(t('remove'), () => update(x => x.fallbacks.splice(index, 1)))),
        h('div', { className: 'grid' },
          !fallback && select(t('route'), fixed ? 'fixed' : 'follow', [['follow', t('follow')], ['fixed', t('fixed')]],
            mode => update(x => { x.model = mode === 'fixed' ? { provider: '', model: '' } : 'inherit' })),
          fixed && select(t('provider'), route.provider, options(catalog.groups), provider => patch({ provider, model: '' }), !catalog.groups.length),
          fixed && select(t('model'), route.model, options(group?.models), model => patch({ model }), !group),
          select(t('effort'), effort, [ ...effortModes.map(id => [id, t(id)]),
            ...levels(modelOf(catalog, route)).map(e => [e.id, e.id === 'auto' ? `${t('native')} · auto` : e.name || e.id]),
          ], value => update(x => { (fallback ? x.fallbacks[index] : x).effort = value }))),
        problem && h('p', { className: 'error' }, t(problem)))
    }

    function Role({ t, catalog, role, assignment: a, edit, expanded, expand }) {
      const update = change => edit((_, s) => change(s.specialists[role]))
      const route = a.model === 'inherit' ? t('follow') : `${a.model.provider} / ${a.model.model}`
      const summary = a.enabled ? `${route} · ${effortModes.includes(a.effort) ? t(a.effort) : a.effort}` : t('off')
      const all = a.externalTools === 'all'
      return h('div', { className: 'role' },
        row(button(h(React.Fragment, null, h('span', { className: 'badge', 'aria-hidden': true }, role.slice(0, 2).toUpperCase()),
          h('span', null, h('strong', null, t(role)), ' ', h('span', { className: 'meta' }, role),
            h('small', { title: summary }, summary, !!a.fallbacks.length && ` +${a.fallbacks.length}`))),
        expand, { className: 'grow quiet reveal', 'aria-expanded': expanded }),
        toggle(`${t(role)} · ${role}`, a.enabled, () => update(x => { x.enabled = !x.enabled }))),
        expanded && h('div', { className: 'stack body' },
          h(Route, { t, catalog, a, index: -1, update }),
          a.fallbacks.map((_, index) => h(Route, { key: index, t, catalog, a, index, update })),
          button(`${t('add')} · ${a.fallbacks.length}/${cap}`, () => update(x => {
            if (x.fallbacks.length < cap) x.fallbacks.push({ provider: '', model: '', effort: 'default' })
          }), { disabled: a.fallbacks.length >= cap }),
          select(t('tools'), all ? 'all' : 'selected', [['all', t('all')], ['selected', t('selected')]],
            mode => update(x => { x.externalTools = mode === 'all' ? 'all' : [] })),
          !all && ids(t, a.externalTools, value => update(x => { x.externalTools = value }))))
    }

    function Delegation({ t, page, actions }) {
      const [open, setOpen] = React.useState(null)
      React.useEffect(actions.mount, [actions])
      const { config, writable, catalog, issues, dirty, conflict, notice, saving } = page
      const scheme = schemeOf(config)
      const edit = change => actions.edit(page, change)
      const needsCatalog = open || roles.some(role => {
        const a = scheme.specialists[role]
        return a.enabled && (a.model !== 'inherit' || a.fallbacks.length)
      })
      React.useEffect(() => {
        if (needsCatalog && catalog.status === 'idle') void actions.load()
      }, [needsCatalog, catalog.status, actions])
      const issue = issues[0]
      const error = conflict ? t('conflict') : notice === 'failed' ? t(notice) : issue &&
        [issue.scheme && title(issue.scheme, t), issue.role && t(issue.role), issue.i ? `${t('fallback')} ${issue.i}` : '', t(issue.reason)].filter(Boolean).join(' · ')
      const status = saving ? 'saving' : !writable ? 'readonly' : dirty ? 'dirty' : notice
      return h(React.Fragment, null,
        h('fieldset', { className: 'stack', disabled: !writable || saving || conflict },
          h('div', { className: 'panel stack lead' },
            row(h('div', { className: 'grow' }, h('h2', null, t('nav')), h('span', { className: 'meta' }, `AUTO SLIM  /  r${page.revision}`)),
              toggle(t('enabled'), config.enabled, () => edit(c => { c.enabled = !c.enabled }))),
            note(t('timing')),
            h('div', { className: 'grid' }, toggle(t('first'), config.specialistsFirst, () => edit(c => { c.specialistsFirst = !c.specialistsFirst }), true),
              select(t('strategy'), config.delegationStrategy, strategies.map(k => [k, t(k)]), value => edit(c => { c.delegationStrategy = value })))),
          h(Schemes, { key: scheme.id, t, scheme, config, edit })),
        row(h('h3', { className: 'grow' }, t('roles'), ` · ${roles.filter(id => scheme.specialists[id].enabled).length}/${roles.length}`),
          button(t('refresh'), actions.load, { className: 'quiet' })),
        catalog.status === 'loading' && note(t('catalogLoading')),
        catalog.status === 'error' && h('p', { role: 'alert', className: 'error' }, t('catalogError')),
        catalog.status === 'ready' && !catalog.groups.length && note(t('empty')),
        catalog.partial && note(t('partial')),
        h('fieldset', { className: 'panel roles', disabled: !writable || saving || conflict, 'aria-label': t('roles') },
          roles.map(role => h(Role, { key: role, t, catalog, role, assignment: scheme.specialists[role], edit,
            expanded: open === role, expand: () => setOpen(open === role ? null : role) }))),
        h('details', { className: 'panel' }, h('summary', null, t('policy')),
          h('fieldset', { className: 'stack', disabled: !writable || saving || conflict }, note(t('policyHelp')),
            ids(t, config.externalToolPolicies, value => edit(c => { c.externalToolPolicies = value })))),
        h(Preview, { t }),
        h('footer', { className: 'row' },
          h('div', { className: 'grow', role: error ? 'alert' : 'status' }, error ? h('p', { className: 'error' }, error) : status && note(t(status))),
          dirty && button(t('discard'), actions.discard, { disabled: saving }),
          button(t('save'), actions.save, { className: 'primary', disabled: !dirty || saving || !writable || conflict || !!issue })))
    }

    function Section({ usePage, actions, t }) {
      const page = usePage(state => state)
      return h('section', { className: 'das stack', 'aria-label': t('nav') },
        page.status === 'ready' ? h(Delegation, { key: page.epoch, page, t, actions }) : h('p', { role: 'status' }, t(page.status)))
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.models', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { zh: dictionary(0), en: dictionary(1) }), 'auto-slim: locale')
        const t = ctx.locale.bind(ns)
        const editor = controller(ctx)
        ctx.effect(() => editor.dispose, 'auto-slim: settings')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: ns, label: () => t('nav'), order: 12, locale: ns, inject: editor.inject,
        }, Section))
      },
    }
  },
})
