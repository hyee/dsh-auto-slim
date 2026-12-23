// Classic DSH Web module. No build step, Node imports or network assets.
window.__ModuleLoader__.load({
  id: 'dsh-auto-slim',
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const ns = 'auto-slim'
    const roles = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian']
    const strategies = ['conservative', 'balanced', 'aggressive']
    const effortModes = ['default', 'inherit', 'dynamic']
    const mainModes = ['follow', 'default', 'dynamic']
    const seats = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
    const cap = 3
    const maxPrompt = 8000
    const labels = {
      nav: ['专家委派', 'Delegation'], enabled: ['启用专家委派', 'Enable delegation'],
      first: ['专家优先', 'Prefer specialists'], strategy: ['委派策略', 'Strategy'],
      conservative: ['保守', 'Conservative'], balanced: ['均衡', 'Balanced'], aggressive: ['积极', 'Aggressive'],
      timing: ['此处的开关和主模型强度是会话默认值。模型菜单可单独覆盖当前会话。保存后从下次操作生效。', 'The switch and main effort here are defaults. Override them for one session in its model menu. Changes apply on the next operation.'],
      scheme: ['当前方案', 'Active preset'], factory: ['默认方案', 'Default'],
      create: ['新建', 'New'], copy: ['复制', 'Duplicate'], name: ['方案名称', 'Preset name'],
      remove: ['删除', 'Delete'], confirm: ['确认删除', 'Confirm deletion'], cancel: ['取消', 'Cancel'],
      roles: ['专家角色', 'Specialists'], explorer: ['探索', 'Explorer'], oracle: ['顾问', 'Oracle'],
      designer: ['设计', 'Designer'], fixer: ['实现', 'Fixer'], observer: ['审查', 'Observer'],
      librarian: ['文献检索', 'Librarian'],
      librarianHelp: ['查阅官方文档，核对 API 版本，查找源码示例并引用出处。', 'Research official documentation, verify API versions, find source code examples and cite sources.'],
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
      followHint: ['跟随模型时，手动档汇集自模型目录。请求时会按实际模型复核。', 'Manual levels come from across the catalog. The actual model is checked at request time.'],
      noLevels: ['目录未提供此模型的手动强度档位。', 'The catalog lists no manual effort levels for this model.'],
      noManual: ['当前模型目录未提供可选的手动强度档位。', 'No manual effort levels are listed in this catalog.'],
      missingLevel: ['目录中找不到该强度档位，请刷新目录或重新选择。', 'Level not listed. Refresh the catalog or choose another.'],
      prompt: ['附加提示词', 'Additional instructions'],
      promptHint: ['补充角色指引。留空恢复默认，请勿填写密钥。', 'Add role guidance. Leave blank for defaults. Do not include secrets.'],
      promptLimit: ['附加提示词不能超过 8000 个字符。', 'Additional instructions must not exceed 8000 characters.'],
      scope: ['仅当前会话', 'This session only'],
      sessionLoading: ['正在读取会话设置…', 'Loading session settings…'],
      sessionFailed: ['无法读取当前会话设置。', 'Could not load session settings.'],
      toggleFailed: ['未能确认更改，请重试。', 'Could not confirm the change. Try again.'],
      effortRejected: ['当前模型不支持新选的强度，已保留原设置。', 'This model doesn’t support the new level. Your previous setting is unchanged.'],
      effortUnavailable: ['暂时无法验证此强度，已保留原设置。请稍后重试。', 'Could not verify this level. Your previous setting is unchanged. Try again later.'],
      effortFailed: ['未能应用所选强度，请检查模型或改选其他档位。', 'Could not apply this level. Check the model or choose another level.'],
      effortPending: ['强度待验证，将在请求前核对。', 'Pending verification. This level will be checked before the request.'],
      retry: ['重试', 'Retry'], thinking: ['思考等级', 'Thinking level'],
      manual: ['跟随手动', 'Follow manual selection'],
      sessionHint: ['Auto 按任务选择强度，不是模型原生 auto。已准备或已发出的请求不受影响。', 'Auto picks a level per task, unlike the model’s native auto. Requests already prepared or sent won’t change.'],
      followManual: ['当前跟随手动选择。要恢复按任务选档，请选择 Auto。', 'Following your manual selection. Choose Auto to let Auto Slim pick a level for each task.'],
      dynamic: ['动态 Auto', 'Dynamic Auto'], mainEffort: ['主模型推理强度', 'Main model effort'],
      unchanged: ['跟随宿主（不接管）', 'Follow host (no override)'],
      manualHint: ['手动档来自模型目录，发起请求时按实际主模型复核。在宿主手动改档会接管自动选择。', 'Manual levels come from the catalog and are checked against the actual model at request time. A manual change in the host takes over from Auto.'],
      automation: ['Auto 判断设置', 'Auto settings'], local: ['本地规则', 'Local rules'], judge: ['判断模型', 'Judge model'],
      source: ['判断方式', 'Decision method'], taskModel: ['跟随任务模型', 'Follow task model'],
      taskHint: ['请求时使用任务的供应商和模型，届时检查可用性。', 'The task provider and model are resolved and checked at request time.'],
      available: ['目录可用', 'Available in catalog'],
      autoHint: ['仅动态 Auto 使用判断设置。判断模型只选强度，不替换任务模型。固定供应商可能与任务供应商不同。', 'Only dynamic Auto uses these settings. The judge chooses effort, not the task model. A fixed judge may use a different provider.'],
      timeout: ['判断超时（毫秒）', 'Timeout (ms)'], timeoutError: ['请输入 100 至 60000 之间的整数毫秒数。', 'Enter a whole number from 100 to 60000 ms.'],
      failure: ['判断失败时', 'If judging fails'], council: ['议会', 'Council'], councilEnable: ['启用议会', 'Enable council'],
      seatCount: ['请选择 2 至 5 个席位。', 'Choose 2 to 5 seats.'], seat: ['只读席位', 'Read-only seat'],
      meeting: ['仅在明确要求时召开。更改从下次会议生效，已开始的会议保持原设置。', 'Only convened on request. Changes apply to the next meeting, not one in progress.'],
      useMain: ['由主模型合成', 'Synthesize with the main model'], synthesizer: ['独立合成模型', 'Independent synthesizer'],
      mainUsed: ['使用主模型合成，不调用独立合成器。', 'Uses the main model without calling an independent synthesizer.'],
      synthesisEffort: ['主模型合成强度', 'Main synthesis effort'],
      useCurrent: ['沿用主模型当前强度', 'Use current main effort'],
      verify: ['主模型须先派发全部选定席位，等待每席结束或明确失败，再逐项核验分歧和一致意见。', 'The main model must dispatch every selected seat and wait for each to finish or explicitly fail before checking both disagreements and consensus.'],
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
      usage: ['Token 用量', 'Tokens'], usageTitle: ['会话 Token 用量', 'Session token usage'],
      usageRefresh: ['刷新用量', 'Refresh usage'], usageLoading: ['正在读取用量…', 'Loading usage…'],
      usageFailed: ['无法读取会话用量，请重试。', 'Could not load usage. Try again.'],
      staleUsage: ['刷新失败，以下仍是上次读取的用量。', 'Refresh failed. Showing the last available usage.'],
      usageEmpty: ['暂无上报的用量。', 'No usage reported yet.'], noMatches: ['没有匹配的分组。', 'No matching groups.'],
      totals: ['总用量', 'Total tokens'], rootTotals: ['主会话', 'Main session'], subagentTotals: ['子代理', 'Subagents'],
      inputTokens: ['输入', 'Input'], outputTokens: ['输出', 'Output'], calls: ['调用次数', 'Calls'],
      cacheRead: ['缓存读取', 'Cache read'], cacheWrite: ['缓存写入', 'Cache write'], cacheHitRate: ['缓存命中率', 'Cache hit rate'],
      groupBy: ['用量分组', 'Group usage by'], byModel: ['模型', 'Model'], byEffort: ['推理强度', 'Effort'], byAgent: ['代理', 'Agent'],
      filter: ['筛选分组', 'Filter groups'], usageHint: ['输出已含推理。展开分组查看明细，筛选不改变总用量。', 'Output includes reasoning. Expand a group for details. Filters do not change totals.'],
      judges: ['Auto 判断调用', 'Auto judge calls'], judgeNote: ['单独列出，不计入会话总用量。', 'Shown separately, excluded from session totals.'],
      unreported: ['未上报', 'Not reported'], usageWarnings: ['部分记录无法统计，请以已上报的用量为准。', 'Some records could not be included. Only reported usage is shown.'],
      councilOnly: ['仅议会', 'Council only'], councilNote: ['议会明细已计入相应代理，不重复累计。', 'Council usage is already included under the corresponding agents.'],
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
.das .check{display:flex;align-items:center;gap:9px;min-height:36px;color:inherit;font-size:14px;cursor:pointer}.das .check input{width:17px;height:17px;min-height:0;padding:0;margin:0;accent-color:var(--accent)}.das .subsection{border-top:1px solid var(--line);padding-top:12px}.das .info{background:var(--soft);padding:10px 12px;border-radius:10px}.das .muted{color:var(--muted)}
.das .prompt{font:inherit;font-size:13px;line-height:1.6;min-height:76px}.das.menu{padding:0;width:100%;container-type:normal}.das.menu .switch{width:100%;text-align:start;padding:7px 8px;font-size:13px}.das.menu small{display:block;line-height:1.4;margin-top:2px}.das.menu .switch:not(:disabled):hover{box-shadow:none;background:var(--dsw-alias-interactive-bg-hover,var(--soft))}.das.menu .switch:focus-visible{outline-offset:-2px}.das.menu .switch:disabled{opacity:1}.das.menu .switch:disabled i{opacity:.5}.das.menu .error{padding:0 8px 6px;font-size:12px}
.das.menu .detail{width:100%;display:flex;align-items:center;text-align:start;justify-content:space-between;gap:8px;padding:6px 8px;background:transparent;border:0}.das.menu .detail:not(:disabled):hover{box-shadow:none;background:var(--dsw-alias-interactive-bg-hover,var(--soft))}.das.menu .detail:focus-visible{outline-offset:-2px}.das.menu .pane{padding:8px;gap:8px}.das.menu .pane label{font-weight:500}.das.menu .pane select{font-size:14px;font-weight:400}
@container (max-width:375px){.das .panel{padding-inline:10px}.das .grid{grid-template-columns:1fr}.das footer .grow{flex-basis:100%}.das .grid button{justify-self:start}}
@media(prefers-reduced-motion:no-preference){.das .switch i:after{transition:transform .16s}.das .body{animation:das-show .18s ease-out}@keyframes das-show{from{opacity:0;transform:translateY(-3px)}}}
@media(forced-colors:active){.das .switch i{outline:1px solid ButtonText}.das .switch i:after{background:ButtonText}}
.das.usage{box-sizing:border-box;width:100%;max-width:960px;margin-inline:auto;padding:18px clamp(12px,3%,32px) 32px;gap:18px;font-variant-numeric:tabular-nums;align-content:start}
.das.usage .panel{padding:18px}.das.usage .hero{display:grid;grid-template-columns:2fr 1fr 1fr;align-items:end;gap:16px}.das.usage .hero strong{display:block;font-size:18px;line-height:1.25;margin-top:3px;font-weight:550}.das.usage .hero>div:first-child strong{font-size:clamp(25px,5cqi,40px);letter-spacing:-.035em}
.das.usage .meter{display:flex;height:6px;gap:2px;border-radius:6px;overflow:hidden;background:var(--line)}.das.usage .meter span{background:var(--accent)}.das.usage .meter span+span{background:var(--dsw-alias-state-success-primary,#258778)}
.das.usage dl{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px;margin:0}.das.usage dt{font-size:12px;color:var(--muted)}.das.usage dd{margin:3px 0 0;font-size:14px}
.das.usage .segment{display:flex;gap:4px;padding:4px;border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--soft))}.das.usage .segment button{flex:auto;background:transparent;border:0}.das.usage .segment button[aria-pressed=true]{background:var(--base);color:var(--accent);box-shadow:0 1px 4px #0001;font-weight:600}.das.usage input[type=search]{margin:0}
.das.usage .ledger{padding-block:4px}.das.usage .entry{padding:13px 0}.das.usage .entry+.entry{border-top:1px solid var(--line)}.das.usage .entry>summary{list-style:none;display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:12px;align-items:center}.das.usage .entry>summary:after{content:'+';color:var(--muted);font:18px monospace}.das.usage .entry[open]>summary:after{content:'−'}.das.usage .entry>summary strong{font-weight:600}.das.usage .entry>summary span{overflow-wrap:anywhere}.das.usage .entry .meter{height:3px;margin-top:6px}.das.usage .entry .meter span{flex:none}.das.usage .entry[open]{padding-bottom:18px}
@container (max-width:640px){.das.usage dl{grid-template-columns:repeat(3,minmax(0,1fr))}.das.usage .hero{grid-template-columns:1fr 1fr;gap:10px}.das.usage .hero>div:first-child{grid-column:1/-1}.das.usage .segment{flex-basis:100%}.das.usage .panel{padding-inline:12px}}
@container (max-width:340px){.das.usage dl{grid-template-columns:repeat(2,minmax(0,1fr))}.das.usage .entry>summary{gap:6px}.das.usage .segment button{padding-inline:4px}}
`
      document.head.appendChild(style)
    }

    const copy = value => JSON.parse(JSON.stringify(value))
    const list = value => Array.isArray(value) ? value : []
    const fresh = () => ({ enabled: true, model: 'inherit', effort: 'default', prompt: '', fallbacks: [], externalTools: 'all' })
    const schemeOf = config => config.schemes.find(s => s.id === config.activeScheme)
    const title = (s, t) => s.name || (s.id === 'default' ? t('factory') : s.id)
    const cleanIds = ids => [...new Set(ids.map(id => id.trim()).filter(Boolean))]

    // Only project editable fields. Older snapshots can omit the newer groups.
    function draftOf(raw) {
      const schemes = copy(list(raw.schemes))
      if (!schemes.some(s => s.id === 'default')) schemes.unshift({ id: 'default', name: '', specialists: {} })
      for (const s of schemes) {
        s.specialists ??= {}
        for (const role of roles) s.specialists[role] = { ...fresh(), ...s.specialists[role] }
      }
      const auto = { mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local', ...copy(raw.auto ?? {}) }
      const council = { enabled: true, useMain: false, mainEffort: 'inherit', ...copy(raw.council ?? {}) }
      council.seats ??= {}
      for (const [i, id] of seats.entries()) {
        council.seats[id] = { enabled: i < 3, model: 'inherit', effort: 'inherit', prompt: '', ...council.seats[id] }
      }
      council.synthesizer = { model: 'inherit', effort: 'inherit', prompt: '', ...council.synthesizer }
      return {
        enabled: raw.enabled !== false, specialistsFirst: raw.specialistsFirst !== false,
        delegationStrategy: strategies.includes(raw.delegationStrategy) ? raw.delegationStrategy : 'balanced',
        activeScheme: schemes.some(s => s.id === raw.activeScheme) ? raw.activeScheme : 'default', schemes,
        externalToolPolicies: Object.keys(raw.externalToolPolicies || {}).filter(id => raw.externalToolPolicies[id] === 'read-only'),
        mainEffort: raw.mainEffort ?? 'dynamic', auto, council,
      }
    }

    function operations(base, draft, storedSchemes) {
      const changes = []
      for (const field of Object.keys(base)) {
        if (JSON.stringify(base[field]) === JSON.stringify(draft[field])) continue
        let value = copy(draft[field])
        if (field === 'externalToolPolicies') value = Object.fromEntries(cleanIds(value).map(id => [id, 'read-only']))
        if (field === 'schemes') for (const scheme of value) {
          // Keep untouched legacy assignments as stored, including omitted fields.
          // A missing specialist (e.g. Librarian in a five-role preset) gets its
          // own defaults on the next preset write, never on page load.
          const original = list(storedSchemes).find(s => s.id === scheme.id)?.specialists
          const before = base.schemes.find(s => s.id === scheme.id)?.specialists
          for (const role of roles) {
            const a = scheme.specialists[role]
            if (original?.[role] && JSON.stringify(a) === JSON.stringify(before?.[role])) {
              scheme.specialists[role] = copy(original[role])
            } else if (a.externalTools !== 'all') a.externalTools = cleanIds(a.externalTools)
          }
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

    const providerOf = (catalog, route) => catalog.groups.find(g => g.id === route?.provider)
    const modelOf = (catalog, route) => providerOf(catalog, route)?.models.find(m => m.id === route?.model)
    // rc.4 exposes adapter-owned {id, name} entries per exact provider/model.
    // For a moving parent we can only offer the union, never the host default.
    const levels = model => list(model?.reasoning?.efforts).filter(e => typeof e?.id === 'string' && e.id && !effortModes.includes(e.id) && e.id !== 'follow')
    const needsLevels = a => a.model !== 'inherit' || !effortModes.includes(a.effort)
    const effortLabel = (t, id, name) => id === 'auto' ? `${t('native')} · auto` : name || id
    const effortChoices = (t, items) => items.map(e => [e.id, effortLabel(t, e.id, e.name)])
    const enabledSeats = council => seats.filter(id => council.seats[id].enabled)
    const catalogError = catalog => catalog.status === 'error' ? 'catalogError' : 'catalogLoading'
    function routeError(catalog, route, effort) {
      if (route === 'inherit') {
        if (effortModes.includes(effort)) return null
        if (catalog.status !== 'ready') return catalogError(catalog)
        return catalog.levels.some(e => e.id === effort) ? null : 'missingLevel'
      }
      if (!route?.provider || !route.model) return 'incomplete'
      if (catalog.status !== 'ready') return catalogError(catalog)
      const model = modelOf(catalog, route)
      if (!model) return 'missing'
      if (!effortModes.includes(effort) && !levels(model).some(e => e.id === effort)) return 'unsupported'
      return null
    }
    function errors(config, catalog) {
      const issues = []
      const { auto, mainEffort, council } = config
      if (config.enabled && !mainModes.includes(mainEffort) && !catalog.levels.some(e => e.id === mainEffort)) {
        issues.push({ role: 'mainEffort', reason: catalog.status === 'ready' ? 'missingLevel' : catalogError(catalog) })
      }
      if (!Number.isInteger(auto.timeoutMs) || auto.timeoutMs < 100 || auto.timeoutMs > 60000) {
        issues.push({ role: 'automation', reason: 'timeoutError' })
      }
      if (config.enabled && auto.mode === 'model' && auto.judgeModel !== 'model') {
        const reason = routeError(catalog, auto.judgeModel, 'default')
        if (reason) issues.push({ role: 'judge', reason })
      }
      if (config.enabled && council.enabled) {
        const active = enabledSeats(council)
        if (active.length < 2) issues.push({ role: 'council', reason: 'seatCount' })
        for (const id of active) {
          const seat = council.seats[id]
          if (seat.prompt.length > maxPrompt) issues.push({ role: 'council', seat: id, reason: 'promptLimit' })
          const reason = routeError(catalog, seat.model, seat.effort)
          if (reason) issues.push({ role: 'council', seat: id, reason })
        }
        if (council.useMain) {
          const reason = routeError(catalog, 'inherit', council.mainEffort)
          if (reason) issues.push({ role: 'synthesisEffort', reason })
        } else {
          const { model, effort } = council.synthesizer
          if (council.synthesizer.prompt?.length > maxPrompt) issues.push({ role: 'synthesizer', reason: 'promptLimit' })
          const reason = routeError(catalog, model, effort)
          if (reason) issues.push({ role: 'synthesizer', reason })
        }
      }
      if (cleanIds(config.externalToolPolicies).some(id => ['__proto__', 'constructor', 'prototype'].includes(id))) {
        issues.push({ reason: 'invalidId' })
      }
      for (const scheme of config.schemes) for (const role of roles) {
        const a = scheme.specialists[role]
        if (a.prompt.length > maxPrompt) issues.push({ scheme, role, reason: 'promptLimit' })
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
      const idle = () => ({ status: 'idle', groups: [], levels: [] })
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
          const available = groups.filter(g => g.models?.length && (!routableProviders || routableProviders.includes(g.id)))
          catalog = {
            status: 'ready', partial: !!failures?.length,
            groups: available,
            levels: [...new Map(available.flatMap(g => g.models.flatMap(levels)).map(e => [e.id, e])).values()],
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
        if (JSON.stringify(base) === JSON.stringify(next)) clear()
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
        try { ok = await form.mutate(operations(base, draft, form.getSnapshot().value.schemes), revision) } catch { /* redacted */ }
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
        ensureCatalog() { if (catalog.status === 'idle') void load() },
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
    function select(label, value, choices, change, disabled = false, { retained = value, ...props } = {}) {
      const unknown = !choices.some(([id]) => id === value)
      return h('label', { className: 'grow' }, label,
        h('select', { value, disabled, onChange: disabled ? undefined : e => change(e.target.value), ...props },
          unknown && h('option', { value, disabled: true }, retained),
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

    function Prompt({ t, context, value, update, disabled }) {
      const text = typeof value === 'string' ? value : ''
      return h('label', null, h('span', { className: 'row' }, h('span', { className: 'grow' }, t('prompt')), h('small', null, `${text.length}/${maxPrompt}`)),
        h('textarea', {
          className: 'prompt', 'aria-label': `${context} · ${t('prompt')}`, rows: 3, maxLength: maxPrompt,
          value: text, disabled, spellCheck: false,
          onChange: disabled ? undefined : e => update(a => { a.prompt = e.target.value }),
        }), h('small', null, t('promptHint')))
    }
    const options = (t, items) => [['', t('choose')], ...list(items).map(m => [m.id, m.name || m.id])]
    function Route({ t, catalog, a, index = -1, update, disabled = false, context = '', hideEffort = false }) {
      const fallback = index >= 0
      const route = fallback ? a.fallbacks[index] : a.model
      const effort = fallback ? route.effort : a.effort
      const fixed = route !== 'inherit'
      const group = providerOf(catalog, route)
      const available = fixed ? levels(modelOf(catalog, route)) : catalog.levels
      const problem = !disabled && routeError(catalog, route, effort)
      const field = (key, value, choices, change, blocked) => select(t(key), value, choices, change, disabled || blocked,
        context ? { 'aria-label': `${context} · ${t(key)}` } : {})
      function patch(change) {
        update(target => {
          if (fallback) Object.assign(target.fallbacks[index], change)
          else target.model = { ...target.model, ...change }
        })
      }
      return h('div', { className: fallback ? 'stack backup' : 'stack' },
        fallback && row(h('strong', { className: 'grow' }, t('fallback'), ` ${index + 1}`),
          index > 0 && button(t('up'), () => update(x => {
            x.fallbacks.splice(index - 1, 0, ...x.fallbacks.splice(index, 1))
          })), button(t('remove'), () => update(x => x.fallbacks.splice(index, 1)))),
        h('div', { className: 'grid' },
          !fallback && field('route', fixed ? 'fixed' : 'follow', [['follow', t('follow')], ['fixed', t('fixed')]],
            mode => update(x => { x.model = mode === 'fixed' ? { provider: '', model: '' } : 'inherit' })),
          fixed && field('provider', route?.provider || '', options(t, catalog.groups), provider => patch({ provider, model: '' }), !catalog.groups.length),
          fixed && field('model', route?.model || '', options(t, group?.models), model => patch({ model }), !group),
          !hideEffort && field('effort', effort, [ ...effortModes.map(id => [id, t(id)]),
            ...effortChoices(t, available),
          ], value => update(x => { (fallback ? x.fallbacks[index] : x).effort = value }))),
        problem && h('p', { className: 'error' }, t(problem)),
        !disabled && !problem && !fixed && note(t('followHint')),
        !disabled && !problem && catalog.status === 'ready' && !available.length && note(t(fixed ? 'noLevels' : 'noManual')),
        !fallback && h(Prompt, { t, context, value: a.prompt, update, disabled }))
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
          role === 'librarian' && note(t('librarianHelp')),
          h(Route, { t, catalog, a, context: role, update }),
          a.fallbacks.map((_, index) => h(Route, { key: index, t, catalog, a, index, update })),
          button(`${t('add')} · ${a.fallbacks.length}/${cap}`, () => update(x => {
            if (x.fallbacks.length < cap) x.fallbacks.push({ provider: '', model: '', effort: 'default' })
          }), { disabled: a.fallbacks.length >= cap }),
          select(t('tools'), all ? 'all' : 'selected', [['all', t('all')], ['selected', t('selected')]],
            mode => update(x => { x.externalTools = mode === 'all' ? 'all' : [] })),
          !all && ids(t, a.externalTools, value => update(x => { x.externalTools = value }))))
    }

    function EffortSettings({ t, catalog, config, edit, load }) {
      const { auto, mainEffort } = config
      const judge = auto.judgeModel
      const fixed = judge !== 'model'
      const problem = auto.mode === 'model' && fixed && routeError(catalog, judge, 'default')
      const group = fixed && providerOf(catalog, judge)
      const set = changes => edit(c => Object.assign(c.auto, changes))
      return h('div', { className: 'panel stack' },
        select(t('mainEffort'), mainEffort, [
          ['follow', t('unchanged')], ['default', t('default')], ['dynamic', t('dynamic')], ...effortChoices(t, catalog.levels),
        ], value => edit(c => { c.mainEffort = value }), false, { onFocus: load }),
        note(t('manualHint')),
        catalog.status === 'ready' && !catalog.levels.length && note(t('noManual')),
        h('details', { className: 'subsection' }, h('summary', null, t('automation'), ' · ', t(auto.mode === 'local' ? 'local' : 'judge')),
          h('div', { className: 'stack' }, note(t('autoHint')),
            select(t('source'), auto.mode, [['local', t('local')], ['model', t('judge')]], mode => set({ mode })),
            auto.mode === 'model' && h(React.Fragment, null,
              h('div', { className: 'grid' },
                select(t('judge'), fixed ? 'fixed' : 'model', [['model', t('taskModel')], ['fixed', t('fixed')]],
                  value => set({ judgeModel: value === 'model' ? 'model' : { provider: '', model: '' } })),
                fixed && select(t('provider'), judge.provider, options(t, catalog.groups), provider => set({ judgeModel: { provider, model: '' } }), !catalog.groups.length),
                fixed && select(t('model'), judge.model, options(t, group?.models), model => set({ judgeModel: { ...judge, model } }), !group)),
              h('p', { role: 'status', className: problem ? 'error' : 'note' }, !fixed ? t('taskHint') :
                `${judge.provider || '—'} / ${judge.model || '—'} · ${t(problem || 'available')}`)),
            h('div', { className: 'grid' },
              h('label', null, t('timeout'), h('input', { type: 'number', min: 100, max: 60000, step: 1,
                disabled: auto.mode !== 'model', value: auto.timeoutMs, onChange: e => set({ timeoutMs: e.target.value === '' ? '' : Number(e.target.value) }) })),
              select(t('failure'), auto.failure, [['local', t('local')], ['default', t('default')]], failure => set({ failure }), auto.mode !== 'model')))))
    }

    function Council({ t, catalog, council, edit, load }) {
      const { enabled, useMain, synthesizer } = council
      const active = enabledSeats(council)
      const changeSeat = id => change => edit(c => change(c.council.seats[id]))
      return h('details', { className: 'panel', onToggle: e => { if (e.currentTarget.open) load() } },
        h('summary', null, t('council'), ` · ${enabled ? `${active.length}/${seats.length}` : t('off')}`),
        h('div', { className: 'stack' },
          toggle(t('councilEnable'), enabled, () => edit(c => { c.council.enabled = !enabled }), true),
          note(t('meeting')),
          h('fieldset', { className: 'stack', disabled: !enabled },
            h('p', { className: active.length < 2 ? 'error' : 'note' }, t('seatCount')),
            seats.map(id => {
              const seat = council.seats[id]
              const label = `${t('seat')} · ${id}`
              return h('div', { key: id, className: 'stack subsection' },
                toggle(label, seat.enabled, () => changeSeat(id)(target => { target.enabled = !target.enabled }), true),
                seat.enabled && h(Route, { t, catalog, context: id, a: seat, update: changeSeat(id), disabled: !enabled }))
            }),
            h('label', { className: 'check subsection' }, h('input', {
              type: 'checkbox', checked: useMain, 'aria-label': t('useMain'),
              onChange: e => edit(c => { c.council.useMain = e.target.checked }),
            }), t('useMain')),
            useMain && h('div', { className: 'stack info' }, h('p', null, t('mainUsed')),
              select(t('synthesisEffort'), council.mainEffort, [
                ['inherit', t('useCurrent')], ['default', t('default')], ['dynamic', t('dynamic')], ...effortChoices(t, catalog.levels),
              ], value => edit(c => { c.council.mainEffort = value }), !enabled, { onFocus: load }),
              note(t('followHint')), note(t('verify'))),
            h('fieldset', { disabled: useMain || !enabled, 'aria-label': t('synthesizer'), className: 'stack' },
              h('h3', { className: useMain ? 'muted' : undefined }, t('synthesizer')),
              h(Route, { t, catalog, context: t('synthesizer'), a: synthesizer, disabled: useMain || !enabled, hideEffort: useMain,
                update: change => edit(c => { if (!c.council.useMain) change(c.council.synthesizer) }) })))))
    }

    function Delegation({ t, page, actions }) {
      const [open, setOpen] = React.useState(null)
      React.useEffect(actions.mount, [actions])
      const { config, writable, catalog, issues, dirty, conflict, notice, saving } = page
      const scheme = schemeOf(config)
      const edit = change => actions.edit(page, change)
      const { auto, mainEffort, council } = config
      const needsCatalog = open || !mainModes.includes(mainEffort) || (auto.mode === 'model' && auto.judgeModel !== 'model') ||
        (council.enabled && (enabledSeats(council).some(id => needsLevels(council.seats[id])) ||
          (council.useMain ? !effortModes.includes(council.mainEffort) : needsLevels(council.synthesizer)))) || roles.some(role => {
        const a = scheme.specialists[role]
        return a.enabled && (needsLevels(a) || a.fallbacks.length)
      })
      React.useEffect(() => {
        if (needsCatalog) actions.ensureCatalog()
      }, [needsCatalog, catalog.status, actions])
      const issue = issues[0]
      const error = conflict ? t('conflict') : notice === 'failed' ? t(notice) : issue &&
        [issue.scheme && title(issue.scheme, t), issue.role && t(issue.role), issue.seat, issue.i ? `${t('fallback')} ${issue.i}` : '', t(issue.reason)].filter(Boolean).join(' · ')
      const status = saving ? 'saving' : !writable ? 'readonly' : dirty ? 'dirty' : notice
      return h(React.Fragment, null,
        h('fieldset', { className: 'stack', disabled: !writable || saving || conflict },
          h('div', { className: 'panel stack lead' },
            row(h('div', { className: 'grow' }, h('h2', null, t('nav')), h('span', { className: 'meta' }, `AUTO SLIM  /  r${page.revision}`)),
              toggle(t('enabled'), config.enabled, () => edit(c => { c.enabled = !c.enabled }))),
            note(t('timing')),
            h('div', { className: 'grid' }, toggle(t('first'), config.specialistsFirst, () => edit(c => { c.specialistsFirst = !c.specialistsFirst }), true),
              select(t('strategy'), config.delegationStrategy, strategies.map(k => [k, t(k)]), value => edit(c => { c.delegationStrategy = value })))),
          h(EffortSettings, { t, catalog, config, edit, load: actions.ensureCatalog }),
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
        h('fieldset', { disabled: !writable || saving || conflict }, h(Council, { t, catalog, council, edit, load: actions.ensureCatalog })),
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

    // Root menu and detail pane are separate mounts. Share only the session's
    // confirmed overrides and in-flight write; never submit a settings draft.
    const effortPane = 'auto-slim-effort'
    function sessionOptions(id, page) {
      const listeners = new Set()
      let state = {}, active, mounts = 0
      const publish = next => {
        state = next
        for (const listener of listeners) listener()
      }
      async function request(epoch, patch) {
        if (!mounts || !id || page.getSnapshot().epoch !== epoch || active) return
        const pending = new AbortController()
        active = pending
        const previous = epoch === state.epoch ? state.value : undefined
        publish({ epoch, value: previous, busy: patch ? 'saving' : 'sessionLoading' })
        const unsubscribe = page.subscribe(() => {
          if (page.getSnapshot().epoch !== epoch) {
            pending.abort()
            if (active === pending) active = null
          }
        })
        let error = patch ? 'toggleFailed' : 'sessionFailed'
        try {
          const response = await fetch(`api/dsh-auto-slim/session?sessionId=${encodeURIComponent(id)}`, {
            signal: pending.signal, mode: 'same-origin', cache: 'no-store',
            ...patch ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) } : { method: 'GET' },
          })
          const result = await response.json()
          if (!response.ok) {
            if (patch?.mainEffort && result?.error === 'unsupported_effort') error = 'effortRejected'
            if (patch?.mainEffort && result?.error === 'effort_unavailable') error = 'effortUnavailable'
            throw new Error()
          }
          const { enabled, mainEffort, effortStatus } = result
          if (typeof enabled !== 'boolean' || typeof mainEffort !== 'string' || !mainEffort ||
            (patch?.enabled !== undefined && enabled !== patch.enabled) || (patch?.mainEffort && mainEffort !== patch.mainEffort)) throw new Error()
          if (!pending.signal.aborted) publish({ epoch, value: { enabled, mainEffort, effortStatus } })
        } catch {
          if (pending.signal.aborted) return
          publish({ epoch, value: previous, error })
          if (mounts) return error
        } finally {
          unsubscribe()
          if (active === pending) active = null
        }
      }
      return {
        source: { getSnapshot: () => state, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } },
        mount(epoch, detail) {
          mounts++
          if (!detail || state.epoch !== epoch || !state.value) void request(epoch)
          return () => {
            // An accepted POST can outlive a pane. Do not race it with a new GET.
            if (!--mounts && state.busy === 'sessionLoading') {
              active?.abort()
              active = null
            }
          }
        },
        retry: epoch => request(epoch),
        save: (expected, patch) => expected === state && state.value && !state.busy && request(state.epoch, patch),
      }
    }

    function menuInjection(ctx, editor) {
      const page = editor.inject().hooks.page
      const byDirectory = new WeakMap()
      return id => {
        if (typeof id !== 'string' || !id.trim()) return {}
        const directory = ctx.modelDirectories.directoryFor(id).store
        let session = byDirectory.get(directory)
        if (!session || session.id !== id) {
          session = { id, ...sessionOptions(id, page) }
          byDirectory.set(directory, session)
        }
        return { sessionOptions: session, hooks: { page, slimDirectory: directory, slimOptions: session.source } }
      }
    }
    function SessionControls({ usePage, useSlimOptions, useSlimDirectory, sessionOptions: api, t, locked, openPane, reportFailure, detail }) {
      const epoch = usePage(state => state.epoch)
      const view = useSlimOptions(state => state)
      const directory = useSlimDirectory(state => state)
      React.useEffect(() => api.mount(epoch, detail), [api, epoch, detail])
      const current = view.epoch === epoch
      const value = current && view.value
      const error = current && view.error
      const blocked = !!(locked || view.busy || directory.status === 'selecting')
      const model = directory.routable === true && modelOf(directory, directory.current)
      const choices = [['dynamic', 'Auto'], ['default', t('default')], ['follow', t('manual')], ...effortChoices(t, levels(model))]
      const level = value && choices.find(([id]) => id === value.mainEffort)?.[1]
      async function save(patch) {
        if (!value || blocked) return
        const failed = await api.save(view, patch)
        if (failed) reportFailure?.(`Auto Slim · ${t(failed)}`)
      }
      if (!value) return h('div', { className: 'das menu' }, error
        ? button(`Auto Slim · ${t(error)} ${t('retry')}`, () => api.retry(epoch), { role: 'menuitem', className: 'detail' })
        : h('small', { role: 'status' }, `Auto Slim · ${t('sessionLoading')}`))
      const title = `Auto Slim · ${t('thinking')}`
      const retained = level || effortLabel(t, value.mainEffort)
      const catalogIssue = !model && (directory.routable === null ? catalogError(directory) : 'missing')
      const application = value.effortStatus === 'failed' ? 'effortFailed' : value.effortStatus === 'pending' && 'effortPending'
      const unavailable = !level && (catalogIssue || 'unsupported')
      const issue = error || (value.enabled && (application || unavailable))
      const feedback = issue && (issue === 'catalogLoading' || issue === 'effortPending'
        ? h('small', { role: 'status' }, t(issue))
        : h('p', { className: 'error', role: 'alert' }, t(issue)))
      if (detail) {
        return h('div', { className: 'das menu' }, h('div', { className: 'pane stack' },
          select(title, value.mainEffort, choices, mainEffort => {
            if (choices.some(([id]) => id === mainEffort)) return save({ mainEffort })
          }, blocked || !value.enabled, { autoFocus: true, retained }),
          note(t(value.mainEffort === 'follow' ? 'followManual' : 'sessionHint')),
          !issue && (catalogIssue ? note(t(catalogIssue)) : !levels(model).length && note(t('noLevels'))),
          view.busy && h('small', { role: 'status' }, t(view.busy)), feedback))
      }
      return h('div', { className: 'das menu' },
        button(h(React.Fragment, null,
          h('span', null, 'Auto Slim', h('small', null, t('scope'))), h('i', { 'aria-hidden': true })),
        () => save({ enabled: !value.enabled }),
        { className: 'switch', role: 'switch', 'aria-checked': value.enabled, disabled: blocked }),
        value.enabled && button(`${t('thinking')} · ${retained}  ›`,
          () => openPane({ key: effortPane, title }),
          { role: 'menuitem', className: 'detail', 'data-model-menu-pane': effortPane, disabled: blocked }),
        feedback)
    }
    function ModelMenu(props) {
      return props.sessionOptions?.id && props.sessionOptions.id === props.sessionId ? h(SessionControls, props) : null
    }

    // conversation.view mounts only the selected tab. A request belongs to
    // this occurrence, never the global settings controller or a timer.
    const breakdowns = ['byModel', 'byEffort', 'byAgent']
    const fields = ['inputTokens', 'outputTokens', 'cacheRead', 'cacheWrite', 'cacheHitRate', 'calls']
    const number = new Intl.NumberFormat('en-US')
    const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 })
    const amount = (value, rate = false) => Number.isFinite(value) ? (rate ? percent : number).format(value) : '—'
    function Metrics({ t, bucket }) {
      return h('dl', null, fields.map(field => h('div', { key: field }, h('dt', null, t(field)),
        h('dd', null, amount(bucket[field], field === 'cacheHitRate')))))
    }
    function Overview({ data, t }) {
      return h('div', { className: 'panel stack lead' },
        h('div', { className: 'hero' }, ['totals', 'rootTotals', 'subagentTotals'].map(key =>
          h('div', { key }, h('small', null, t(key)), h('strong', null, amount(data[key].totalTokens))))),
        data.totals.totalTokens > 0 && h('div', { className: 'meter', 'aria-hidden': true },
          h('span', { style: { flex: data.rootTotals.totalTokens } }),
          h('span', { style: { flex: data.subagentTotals.totalTokens } })),
        h(Metrics, { t, bucket: data.totals }), note(t('usageHint')))
    }
    function Ledger({ t, entries, total, group }) {
      return h('div', { className: 'panel ledger', 'aria-label': t(group), role: 'group' }, entries.map((bucket, i) => {
        const key = `${group}:${bucket.label}:${i}`
        const missing = group === 'judges' && bucket.unreported > 0
        if (missing && !bucket.totalTokens) {
          return h('div', { key, className: 'entry row' }, h('span', { className: 'grow' }, bucket.label),
            h('small', null, `${t('unreported')} × ${amount(bucket.unreported)}`))
        }
        return h('details', { key, className: 'entry' },
          h('summary', null,
            h('span', null, bucket.label,
              missing && h('small', null, ` · ${t('unreported')} × ${amount(bucket.unreported)}`),
              total > 0 && h('span', { className: 'meter', 'aria-hidden': true },
                h('span', { style: { width: `${Math.min(100, 100 * bucket.totalTokens / total)}%` } }))),
            h('strong', null, amount(bucket.totalTokens))),
          h(Metrics, { t, bucket }))
      }))
    }
    function Breakdown({ data, t }) {
      const [group, setGroup] = React.useState('byModel')
      const [query, setQuery] = React.useState('')
      const [onlyCouncil, setOnlyCouncil] = React.useState(false)
      const text = query.trim().toLowerCase()
      const items = data[group]
      const council = group === 'byAgent' ? items.filter(item => /(?:^|[\s:/_-])(?:council|councillor|synthesizer)(?:$|[\s:/_-])/i.test(item.label)) : []
      const filtered = (onlyCouncil && council.length ? council : items).filter(item => item.label.toLowerCase().includes(text))
      return h('div', { className: 'stack' },
        row(h('div', { className: 'segment', role: 'group', 'aria-label': t('groupBy') },
          breakdowns.map(name => button(t(name), () => { setGroup(name); setQuery(''); setOnlyCouncil(false) },
            { key: name, 'aria-pressed': group === name }))),
        h('input', { className: 'grow', type: 'search', placeholder: t('filter'), 'aria-label': t('filter'),
          value: query, onChange: e => setQuery(e.target.value) })),
        council.length > 0 && row(h('label', { className: 'check' }, h('input', { type: 'checkbox',
          checked: onlyCouncil, onChange: e => setOnlyCouncil(e.target.checked) }), t('councilOnly')), note(t('councilNote'))),
        filtered.length ? h(Ledger, { t, entries: filtered, group, total: data.totals.totalTokens })
          : h('p', { className: 'note', role: 'status' }, t(text ? 'noMatches' : 'usageEmpty')))
    }
    function UsageView({ sessionId, usePage, t }) {
      const epoch = usePage(state => state.epoch)
      return h(Usage, { key: `${epoch}:${sessionId}`, sessionId, epoch, t })
    }
    function Usage({ sessionId, epoch, t }) {
      const [state, setState] = React.useState({})
      const active = React.useRef(null)
      const current = state.id === sessionId && state.epoch === epoch
      const data = current ? state.data : null
      const pending = !current || state.pending
      async function load(refresh) {
        active.current?.abort()
        const request = new AbortController()
        active.current = request
        const next = { id: sessionId, epoch, data: refresh ? data : null }
        setState({ ...next, pending: true })
        try {
          if (!sessionId || typeof sessionId !== 'string') throw new Error()
          const url = `api/dsh-auto-slim/usage?sessionId=${encodeURIComponent(sessionId)}${refresh ? '&refresh=1' : ''}`
          const response = await fetch(url, { method: 'GET', signal: request.signal, mode: 'same-origin', cache: 'no-store' })
          if (!response.ok) throw new Error()
          const value = await response.json()
          if (!['totals', 'rootTotals', 'subagentTotals'].every(k => Number.isFinite(value[k]?.totalTokens)) ||
            ![...breakdowns, 'judges'].every(k => Array.isArray(value[k]) && value[k].every(row => typeof row?.label === 'string'))) {
            throw new Error()
          }
          if (!request.signal.aborted) setState({ ...next, data: value })
        } catch {
          if (!request.signal.aborted) setState({ ...next, failed: true })
        }
      }
      React.useEffect(() => {
        void load(false)
        return () => active.current?.abort()
      }, [sessionId, epoch])
      return h('section', { className: 'das usage stack', 'aria-label': t('usageTitle'), 'aria-busy': !!pending },
        row(h('div', { className: 'grow' }, h('span', { className: 'meta' }, 'AUTO SLIM'), h('h2', null, t('usageTitle'))),
          button(t('usageRefresh'), () => load(true), { disabled: !!pending })),
        pending && h('p', { role: 'status', className: 'note' }, t('usageLoading')),
        current && state.failed && h('p', { role: 'alert', className: 'error' }, t(data ? 'staleUsage' : 'usageFailed')),
        data && h(React.Fragment, null,
          list(data.warnings).length > 0 && h('p', { className: 'info', role: 'status' }, t('usageWarnings')),
          h(Overview, { data, t }), h(Breakdown, { data, t }),
          data.judges.length > 0 && h('div', { className: 'stack subsection' },
            h('h3', null, t('judges')), note(t('judgeNote')), h(Ledger, { entries: data.judges, group: 'judges', t }))))
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.models', 'configForms', 'modelDirectories'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { zh: dictionary(0), en: dictionary(1) }), 'auto-slim: locale')
        const t = ctx.locale.bind(ns)
        const editor = controller(ctx)
        ctx.effect(() => editor.dispose, 'auto-slim: settings')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: ns, label: () => t('nav'), order: 12, locale: ns, inject: editor.inject,
        }, Section))
        const injectMenu = menuInjection(ctx, editor)
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options', id: ns, label: 'Auto Slim', order: 20, locale: ns, inject: injectMenu,
        }, ModelMenu))
        ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
          name: 'conversation.input.model.pane', key: effortPane, locale: ns, inject: injectMenu,
        }, props => h(ModelMenu, { ...props, detail: true })))
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'auto-slim-usage', label: () => t('usage'), order: 45, locale: ns, inject: editor.inject,
        }, UsageView))
      },
    }
  },
})
