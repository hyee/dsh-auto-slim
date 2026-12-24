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
    const defaultAdmissionWaitMs = 30000
    const maxAdmissionWaitMs = 2147483647
    const labels = {
      nav: ['专家委派', 'Delegation'], enabled: ['启用专家委派', 'Enable delegation'],
      first: ['专家优先', 'Prefer specialists'], strategy: ['委派策略', 'Strategy'],
      conservative: ['保守', 'Conservative'], balanced: ['均衡', 'Balanced'], aggressive: ['积极', 'Aggressive'],
      helpEnabled: ['设置专家委派的默认开关。当前会话可在模型菜单中单独调整。', 'Set the delegation default. Override it for one session in the model menu.'],
      helpIdle: ['将鼠标停在选项上，或按 Tab 键查看说明。', 'Hover over an option or press Tab for help.'],
      helpFirst: ['建议主模型优先考虑匹配的专家，不强制每个请求都委派。', 'Ask the main model to consider matching specialists first. This does not force delegation.'],
      helpStrategy: ['保守：主模型留给高推理重要工作，只派独立的低难度匹配任务。均衡：独立子任务并行委派。积极：委派优先，主模型只做重要决策与整合。', 'Conservative: keep the main model for high-reasoning work; delegate simple self-contained tasks. Balanced: delegate independent subtasks. Aggressive: delegate first, keep high-reasoning decisions.'],
      helpConservative: ['主模型只处理重要、需较高推理强度的工作；仅在任务无需父会话上下文且匹配启用角色时委派低难度任务。', 'Keep the main model for important, higher-reasoning work. Delegate low-difficulty tasks that match an enabled role without parent context.'],
      helpBalanced: ['默认策略。主模型聚焦重要、需较高推理强度的工作，将独立子任务（含常规改动、写/跑测试与检索）并行交给匹配专家。', 'Default. Keep the main model for important, higher-reasoning work and delegate independent subtasks (edits, tests, lookups) in parallel.'],
      helpAggressive: ['委派优先。主模型只做重要、需较高推理强度的规划、权衡与整合，其余明确任务并行交给匹配专家。', 'Delegate first. Reserve the main model for important, higher-reasoning framing, trade-offs and integration; delegate clear tasks in parallel.'],
      helpMainEffort: ['跟随宿主不改档。默认由模型决定，动态 Auto 按任务选档，原生 auto 是模型自己的档位。', 'Follow the host or use model defaults. Dynamic Auto picks per task; native auto is the model’s own level.'],
      helpHost: ['沿用宿主设置，Auto Slim 不接管强度。', 'Keep the host setting without an Auto Slim override.'],
      helpDefault: ['使用模型的默认推理强度，不指定手动档位。', 'Use the model’s default reasoning effort instead of a manual level.'],
      helpDynamic: ['由 Auto Slim 按任务选择推理强度。', 'Let Auto Slim choose the reasoning effort for each task.'],
      helpNative: ['使用模型原生 auto，不由 Auto Slim 选档。', 'Use the model’s native auto rather than asking Auto Slim to choose.'],
      helpLevel: ['指定目录中的手动档位，请求时按实际模型复核。', 'Request this manual level. Support is checked against the actual model.'],
      helpAutomation: ['动态 Auto 只调整推理强度，不会替换任务模型。短追问可沿用上一轮档位。', 'Dynamic Auto adjusts effort, not the task model. Short follow-ups can reuse the previous level.'],
      helpSource: ['本地规则可沿用上一轮档位。判断模型每个逻辑任务最多选档一次，维护便签另计。', 'Local rules can reuse prior effort. A judge picks once at most per logical task. Card updates are extra.'],
      helpLocal: ['短追问可沿用本会话上一轮的强度。未匹配规则的复杂短句或疑问句回退到模型默认。', 'Short follow-ups can reuse prior effort. Unmatched complex phrases or questions use the model default.'],
      helpTaskCard: ['默认关闭以节省调用。每轮未取消时，结束后额外调用一次判断模型，帮助判断下一轮短追问的难度。', 'Off by default. One extra judge call after each uncancelled turn helps assess the next short follow-up.'],
      helpLocalCard: ['仅判断模型模式可编辑。使用本地规则时不维护便签，保留已保存的选择。', 'Select a judge model to edit this. Local rules keep your choice but do not update the card.'],
      taskCardNote: ['每次更新额外调用一次判断模型。脱敏便签最多 120 字，仅存于内存，重启清空。纯确认和闲聊跳过。额外用量单列在判断调用中，不计入会话总量。', 'Each update adds one judge call. Redacted cards hold up to 120 characters in memory and clear on restart. Pure confirmations and casual chat are skipped. Usage is listed under judge calls, outside session totals.'],
      helpJudge: ['跟随任务模型，或另选固定模型来判断强度。两者都不更换执行任务的模型。', 'Use the task model or a fixed judge to pick effort. Neither changes the model doing the task.'],
      helpJudgeFixed: ['另选判断用的供应商和模型，可以与任务模型不同。', 'Choose a separate judge. Its provider and model can differ from the task’s.'],
      helpJudgeProvider: ['选择判断模型的供应商。更换供应商后需要重新选模型。', 'Choose a provider for the judge. After switching providers, select a model again.'],
      helpJudgeModel: ['选择只用于判断强度的模型，不会替换任务模型。', 'Choose the model that judges effort only. It does not replace the task model.'],
      helpTimeout: ['最多等待判断结果的时间（100 至 60000 毫秒），不限制任务执行时长。', 'Wait 100 to 60000 ms for a decision. This does not limit task execution time.'],
      helpFailure: ['判断失败或超时后，改用本地规则选档，或使用模型默认强度。', 'If judging fails or times out, use local rules or fall back to the model default.'],
      helpLocalTimeout: ['这里设置等待判断结果的时间。当前使用本地规则，无需等待判断模型。', 'Set how long to wait for the judge. Local rules do not need this timeout.'],
      helpLocalFailure: ['这里选择判断失败后的替代方式。当前使用本地规则，不会调用判断模型。', 'Select a fallback if judging fails. Local rules do not call a judge.'],
      helpScheme: ['切换要编辑的专家方案。保存后按该方案委派，议会设置不随方案切换。', 'Choose a preset for specialists. Save to apply it. Council settings are separate.'],
      helpNew: ['用六个专家的初始设置新建方案并切换到它。', 'Start a new preset with the default settings for all six specialists.'],
      helpCopy: ['复制当前方案的专家设置，另存为可独立编辑的新方案。', 'Copy the current preset’s specialists into a new, editable preset.'],
      helpName: ['修改当前方案的显示名称，不改变其中的专家设置。', 'Rename this preset without changing its specialists.'],
      helpRemove: ['下一步需要确认删除。默认方案不能删除。', 'Ask for confirmation before deleting this preset. The default cannot be deleted.'],
      helpConfirm: ['从草稿中删除这个方案并切回默认方案。保存前可放弃草稿撤销。', 'Remove this preset and switch to the default. Discard the draft to undo before saving.'],
      helpCancel: ['取消删除并保留当前方案。', 'Cancel deletion and keep this preset.'],
      helpRefresh: ['重新读取可用的供应商、模型和强度档位，不保存或清空草稿。', 'Refresh providers, models and effort levels without saving or clearing the draft.'],
      helpPolicy: ['指定可供只读角色使用的外部服务。还须符合角色范围和宿主权限。', 'Mark services for read-only roles. Role limits and host permissions still apply.'],
      helpTrusted: ['每行只填一个已核实为只读的服务 ID。这不是角色的服务允许列表。', 'Enter one verified read-only service ID per line. This is separate from the role’s allow list.'],
      helpPreview: ['在本页查看旧设置的摘要，不读取旧配置文件，也不导入或写入。', 'Preview a summary here. This does not import settings, read old files or write changes.'],
      helpPaste: ['仅粘贴脱敏的插件 JSON，最多 128 KiB。不要包含密钥。', 'Paste only redacted plugin JSON, up to 128 KiB. Omit secrets.'],
      helpInspect: ['预览可识别的开关、策略和数量。即使无法识别，也会清空输入。', 'Show recognized switches, strategy and counts. Clear the input even if it cannot be read.'],
      helpSave: ['仅保存改动，下次相关操作生效。不改变已准备或发出的请求，也不影响已开始的会议。', 'Save for the next operation. Prepared or sent requests and ongoing meetings stay unchanged.'],
      helpSaveClean: ['请先更改设置。保存后从下次相关操作生效，不改变已准备或发出的请求和已开始的会议。', 'Change a setting before saving for the next operation. Existing requests and meetings stay unchanged.'],
      helpSaveInvalid: ['请先解决标出的设置问题，再保存草稿。', 'Resolve the reported setting issue before saving the draft.'],
      helpDiscard: ['放弃本页所有未保存的更改，恢复主机上的最新设置。', 'Discard all unsaved edits here and return to the latest host settings.'],
      helpExplorer: ['定位相关文件和代码，梳理调用关系。展开配置这位专家。', 'Find files and trace how code fits together. Expand to configure this specialist.'],
      helpOracle: ['分析复杂问题，提供技术方案和取舍建议。展开配置这位专家。', 'Get advice on complex problems and technical trade-offs. Expand to configure this specialist.'],
      helpDesigner: ['设计或改进界面、布局和交互。展开配置这位专家。', 'Design or refine interfaces, layouts and interactions. Expand to configure this specialist.'],
      helpFixer: ['根据明确要求实现功能或修复问题。展开配置这位专家。', 'Implement a specified change or fix a bug. Expand to configure this specialist.'],
      helpObserver: ['审查改动，指出风险和遗漏。展开配置这位专家。', 'Review changes for risks and omissions. Expand to configure this specialist.'],
      helpLibrarian: ['只读检索官方文档和源码示例，核对 API 并引用出处。展开配置这位专家。', 'Read-only research in official documentation and code examples, with API checks and citations.'],
      helpRole: ['允许或停用当前方案中的这位专家，不删除其设置。', 'Enable or disable this specialist in the current preset without losing its settings.'],
      helpRoute: ['跟随主模型会随主模型切换。固定模型需另选供应商和模型。', 'Follow the parent as it changes, or choose a fixed provider and model.'],
      helpParent: ['使用委派时主模型的供应商和模型。', 'Use the parent’s provider and model at delegation time.'],
      helpFixed: ['指定供应商与模型，不随主模型切换。', 'Use a specific provider and model even when the parent changes.'],
      helpProvider: ['选择模型供应商。更换供应商将清空此处已选的模型。', 'Choose a provider. Changing it clears this model selection.'],
      helpModel: ['从所选供应商的目录中选择模型。可用的手动强度档位取决于模型。', 'Choose a model from this provider. Its capabilities determine the available effort levels.'],
      helpPickProvider: ['先选择供应商，再从其目录中选择模型。', 'Select a provider first to see its models.'],
      helpCatalog: ['暂无可选供应商。刷新模型目录或在模型设置中添加模型。', 'No providers available. Refresh the catalog or add a model in Models.'],
      helpEffort: ['默认由模型决定，继承沿用主模型强度。动态 Auto 按任务选档，原生 auto 由模型处理。', 'Use the model default or inherit parent effort. Dynamic Auto picks per task; native auto is model-driven.'],
      helpInherit: ['沿用主模型当前的推理强度。', 'Use the main model’s current reasoning effort.'],
      helpPrompt: ['最多 8000 个字符。只补充指引，不改变权限。留空使用默认提示词，不要填写密钥。', 'Add up to 8000 characters of guidance, not permissions. Leave blank for defaults. Omit secrets.'],
      helpAdd: ['最多添加 3 个备选模型。允许重试时按顺序尝试，不保证每次失败都切换。', 'Add up to 3 fallbacks. They are tried in order only when a retry is allowed.'],
      helpAtLimit: ['已有 3 个备选模型。先删除一个，再添加新的备选。', 'All 3 fallback slots are in use. Remove one before adding another.'],
      helpUp: ['将这个备选模型前移一位，让它在允许重试时更早被尝试。', 'Move this fallback one place earlier in the retry order.'],
      helpDeleteFallback: ['只删除这个备选，不改变主选模型和其他备选的相对顺序。', 'Remove this fallback only. Keep the primary model and the order of other fallbacks.'],
      helpTools: ['使用全部可用外部服务，或只允许列表内的服务。仍受宿主权限与只读限制。', 'Use all eligible services or only those on the list. Host and read-only limits still apply.'],
      helpAll: ['允许使用权限范围内的全部外部服务。', 'Allow all external services permitted for this role.'],
      helpSelected: ['仅允许下方列表中的服务。列表留空时禁用该角色的外部服务。', 'Allow listed services only. An empty list disables external services for this role.'],
      helpIds: ['每行填写一个允许的服务 ID。留空禁用外部服务，不改变宿主权限。', 'One allowed service ID per line. An empty list disables external services. Host limits still apply.'],
      helpCouncil: ['仅在明确要求时召开议会。会议开始时固定席位与合成设置，中途修改不影响本次会议。', 'Council meets only on explicit request. Seats and synthesis settings are fixed at the start.'],
      helpCouncilEnable: ['允许下次明确要求时召开议会。关闭不会改变已开始的会议。', 'Allow the next meeting on request. Turning this off does not change a meeting in progress.'],
      helpAdmissionWait: [`议会等待空闲席位的最长时间（毫秒），范围 1–${maxAdmissionWaitMs}，默认 ${defaultAdmissionWaitMs}（30 秒）。修改仅影响下一场。截止只结束未准入等待，不停止进行中的席位。`, `Max wait for a free council seat in ms (1–${maxAdmissionWaitMs}, default ${defaultAdmissionWaitMs} / 30 s). Changes affect only the next meeting. Timeout ends waiting, not active seats.`],
      helpSeat: ['选择参与下次会议的只读席位。每次会议需要 2 至 5 席，各自提供意见。', 'Include this read-only seat in the next meeting. Choose 2 to 5 seats for separate opinions.'],
      helpUseMain: ['主模型核验各席意见并合成结论。暂时禁用独立合成器，保留其设置。', 'The main model checks and combines replies. Disable the independent synthesizer but keep its settings.'],
      helpSynthesis: ['只影响主模型合成。可沿用当前强度、使用模型默认或动态 Auto；原生 auto 由模型处理。', 'For synthesis only, keep current effort or use model defaults, Dynamic Auto or native auto.'],
      helpSynthesizer: ['独立合成器汇总各席意见。可单独指定模型、推理强度与附加指引。', 'The independent synthesizer combines seat replies using its own model, effort and instructions.'],
      helpMainUsed: ['主模型负责合成，独立合成器设置已保留。取消勾选后可编辑。', 'The main model synthesizes. Independent settings are kept. Uncheck to edit.'],
      helpCouncilOff: ['请先启用议会，再设置席位和合成方式。', 'Enable council first to edit seats and synthesis.'],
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
      taskCard: ['跨轮任务便签', 'Cross-turn task card'],
      source: ['判断方式', 'Decision method'], taskModel: ['跟随任务模型', 'Follow task model'],
      taskHint: ['请求时使用任务的供应商和模型，届时检查可用性。', 'The task provider and model are resolved and checked at request time.'],
      available: ['目录可用', 'Available in catalog'],
      autoHint: ['仅动态 Auto 使用。判断模型不替换任务模型，可另选供应商。本地规则也能让短追问沿用本会话上一轮的档位；未命中词表的复杂短句或疑问句回退到模型默认。', 'Only Dynamic Auto uses these settings. A judge may use another provider without replacing the task model. Local rules can reuse the previous level in this session for short follow-ups. Unmatched complex phrases or questions use the model default.'],
      timeout: ['判断超时（毫秒）', 'Timeout (ms)'], timeoutError: ['请输入 100 至 60000 之间的整数毫秒数。', 'Enter a whole number from 100 to 60000 ms.'],
      failure: ['判断失败时', 'If judging fails'], council: ['议会', 'Council'], councilEnable: ['启用议会', 'Enable council'],
      admissionWait: ['席位等待上限（毫秒）', 'Seat wait limit (ms)'],
      admissionWaitHint: [`默认 ${defaultAdmissionWaitMs}（30 秒），范围 1–${maxAdmissionWaitMs}。仅影响下一场；超时只结束等待，不停止进行中的席位。`, `Default ${defaultAdmissionWaitMs} (30 s), range 1–${maxAdmissionWaitMs}. Next meeting only; timeout ends waiting, not active seats.`],
      admissionWaitError: [`请输入 1 至 ${maxAdmissionWaitMs} 之间的整数毫秒数。`, `Enter a whole number from 1 to ${maxAdmissionWaitMs} ms.`],
      duplicateFallback: ['同一供应商和模型已存在（保留首个强度）。', 'Duplicate provider and model route (first effort is kept).'],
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
      progress: ['委派进度', 'Delegation progress'], seatName: ['席位', 'Seat'], synthesis: ['议会合成', 'Council synthesis'],
      waiting: ['等待中', 'Waiting'], judging: ['判断中', 'Judging'], starting: ['启动中', 'Starting'], running: ['执行中', 'Running'],
      retrying: ['重试中', 'Retrying'], switching: ['切换备选', 'Switching models'], completed: ['已完成', 'Completed'],
      taskFailed: ['失败', 'Failed'], cancelled: ['已取消', 'Cancelled'], unreconciled: ['未对账', 'Unreconciled'],
      attemptPrefix: ['第 ', 'Attempt '], attemptSuffix: [' 次尝试', ''], waited: ['曾等待', 'Waited'], judged: ['曾调用判断模型', 'Judge model called'],
      whyCapacity: ['没有可用名额', 'No capacity available'], whyTimeout: ['等待名额超时', 'Timed out waiting for capacity'],
      whyJudge: ['判断超时', 'Judging timed out'], whyAborted: ['任务已中止', 'Task stopped'],
      whyCancel: ['未能确认取消', 'Cancellation not confirmed'], whyStart: ['未能启动', 'Could not start'],
      whyStartUnknown: ['启动结果不明确', 'Start not confirmed'], whyModel: ['模型不可用', 'Model unavailable'],
      whyRoute: ['无法确认模型选择', 'Could not verify the model selection'], whyEffort: ['无法应用推理强度', 'Could not apply reasoning effort'],
      whyLedger: ['无法核实任务记录', 'Could not verify the task record'], whySave: ['未能确认保存任务记录', 'Task record save not confirmed'],
      whyResult: ['无法核实任务结果', 'Could not verify the result'], whyDuplicate: ['任务已被接收', 'Task already accepted'],
      whyBusy: ['前一次尝试尚未结束', 'An earlier attempt has not finished'], whyRetry: ['不允许重试', 'Retry not allowed'],
      whyContinue: ['无法继续此任务', 'Cannot continue this task'], whyIdentity: ['任务与代理记录不符', 'Agent and task records do not match'],
      whyConfig: ['请检查委派设置', 'Check delegation settings'], whyDisabled: ['相关角色或议会未启用', 'Role or council disabled'],
      whyRequest: ['请求不符合要求', 'Invalid request'], whyScope: ['超出允许范围', 'Outside the allowed scope'],
      whyOffline: ['相关服务不可用', 'Service unavailable'], whyLimit: ['输入过长', 'Input too long'],
      whyEmpty: ['没有可用结果', 'No usable result'], whyPreflight: ['启动前检查未通过', 'Preflight check failed'],
      whyFailed: ['任务未能完成', 'Task could not be completed'], whySeat: ['席位未能完成任务', 'Seat could not finish its task'],
      whySynthesis: ['未能合成议会结论', 'Could not synthesize council results'], whyClosed: ['任务已关闭', 'Task closed'],
      whyBefore: ['派发前失败', 'Failed before dispatch'], whyCancelledBefore: ['派发前取消', 'Cancelled before dispatch'],
      whyHidden: ['未提供详细原因', 'No further details available'],
      usage: ['Token 用量', 'Tokens'], usageTitle: ['会话 Token 用量', 'Session token usage'],
      usageRefresh: ['刷新用量', 'Refresh usage'], usageLoading: ['正在读取用量…', 'Loading usage…'],
      usageFailed: ['无法读取会话用量，请重试。', 'Could not load usage. Try again.'],
      staleUsage: ['刷新失败，以下仍是上次读取的用量。', 'Refresh failed. Showing the last available usage.'],
      usageEmpty: ['暂无上报的用量。', 'No usage reported yet.'], noMatches: ['没有匹配的分组。', 'No matching groups.'],
      totals: ['总用量', 'Total tokens'], rootTotals: ['主会话', 'Main session'], subagentTotals: ['子代理', 'Subagents'],
      inputTokens: ['未缓存输入', 'Uncached input'], outputTokens: ['输出', 'Output'], calls: ['已上报调用', 'Reported calls'],
      reasoningTokens: ['推理 Token', 'Reasoning tokens'], reasoningReportedCalls: ['上报推理的调用', 'Reasoning reported'],
      cacheRead: ['缓存读取', 'Cache read'], cacheWrite: ['缓存写入', 'Cache write'], cacheHitRate: ['缓存命中率', 'Cache hit rate'],
      cachePartial: ['部分上报：', 'Partial: '],
      groupBy: ['用量分组', 'Group usage by'], byModel: ['模型', 'Model'], byEffort: ['推理强度', 'Effort'], byAgent: ['代理', 'Agent'],
      filter: ['筛选分组', 'Filter groups'], usageHint: ['输出已含推理，推理用量仅列已上报部分。仅在有输入且缓存读写均完整上报时显示命中率。筛选不改变总用量。', 'Output includes reasoning. Only reported reasoning is shown. Cache hit rate requires input tokens and complete cache read and write reports. Filters do not change totals.'],
      judges: ['Auto 判断调用', 'Auto judge calls'], judgeNote: ['单独列出，不计入会话总用量。', 'Shown separately, excluded from session totals.'],
      unreported: ['未上报', 'Not reported'], usageWarnings: ['部分记录无法统计，请以已上报的用量为准。', 'Some records could not be included. Only reported usage is shown.'],
      coverage: ['统计范围与缺报', 'Coverage and gaps'], noRange: ['未提供统计范围。', 'Coverage unavailable.'],
      rangeNote: ['仅沿已发现的会话关系统计。会话数与缺报数只涵盖可读的主会话和子代理，未发现的会话不在此列。', 'Only discovered session links are checked. Session and missing-report counts cover readable logs for the main session and its subagents.'],
      sessionCount: ['纳入会话', 'Included sessions'], subagentCount: ['其中子代理', 'Subagents'],
      activeSessionCount: ['有用量上报', 'With usage'], idleSessionCount: ['无用量上报', 'Without usage'],
      assistantWithoutUsage: ['缺少有效用量的助手消息', 'Assistant messages without usage'],
      excludedNonSubagentCount: ['排除的非子代理', 'Excluded non-subagents'], unreadable: ['不可读', 'Unreadable'],
      external: ['外部执行', 'External'], 'missing-log': ['缺少日志', 'Missing logs'], unavailableLogs: ['未纳入日志', 'Unavailable logs'],
      councilOnly: ['仅议会', 'Council only'], councilNote: ['仅列已确认的席位与独立合成器，用量已计入对应代理。由主模型合成时计入主会话。', 'Confirmed seats and the independent synthesizer are already counted under their agents. Main-model synthesis stays in the main session.'],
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
.das.settings footer{padding:8px 0;gap:6px}.das.settings :is(button,select,textarea,input,summary){scroll-margin-bottom:168px}
.das .help{display:flex;align-items:center;gap:9px;padding:6px 10px;height:calc(3em + 12px);font-size:12px;line-height:1.5;border-radius:10px;background:var(--soft);color:var(--muted)}.das .help[data-active=true]{color:inherit}.das .help:before{content:'i';display:grid;place-items:center;flex:none;width:15px;height:15px;border-radius:50%;border:1px solid currentColor;font:600 12px/1 Georgia,serif;color:var(--accent)}
@container (max-width:490px){.das .help{height:calc(4.5em + 12px)}}@container (max-width:355px){.das .help{height:calc(6em + 12px)}}
.das .check{display:flex;align-items:center;gap:9px;min-height:36px;color:inherit;font-size:14px;cursor:pointer}.das .check input{width:17px;height:17px;min-height:0;padding:0;margin:0;accent-color:var(--accent)}.das .subsection{border-top:1px solid var(--line);padding-top:12px}.das .info{background:var(--soft);padding:10px 12px;border-radius:10px}.das .muted{color:var(--muted)}
.das .prompt{font:inherit;font-size:13px;line-height:1.6;min-height:76px}.das.menu{padding:0;width:100%;container-type:normal}.das.menu .switch{width:100%;text-align:start;padding:7px 8px;font-size:13px}.das.menu small{display:block;line-height:1.4;margin-top:2px}.das.menu .switch:not(:disabled):hover{box-shadow:none;background:var(--dsw-alias-interactive-bg-hover,var(--soft))}.das.menu .switch:focus-visible{outline-offset:-2px}.das.menu .switch:disabled{opacity:1}.das.menu .switch:disabled i{opacity:.5}.das.menu .error{padding:0 8px 6px;font-size:12px}
.das.menu .detail{width:100%;display:flex;align-items:center;text-align:start;justify-content:space-between;gap:8px;padding:6px 8px;background:transparent;border:0}.das.menu .detail:not(:disabled):hover{box-shadow:none;background:var(--dsw-alias-interactive-bg-hover,var(--soft))}.das.menu .detail:focus-visible{outline-offset:-2px}.das.menu .pane{padding:8px;gap:8px}.das.menu .pane label{font-weight:500}.das.menu .pane select{font-size:14px;font-weight:400}
@container (max-width:375px){.das .panel{padding-inline:10px}.das .grid{grid-template-columns:1fr}.das footer .grow{flex-basis:100%}.das .grid button{justify-self:start}}
@media(prefers-reduced-motion:no-preference){.das .switch i:after{transition:transform .16s}.das .body{animation:das-show .18s ease-out}@keyframes das-show{from{opacity:0;transform:translateY(-3px)}}}
@media(forced-colors:active){.das .switch i{outline:1px solid ButtonText}.das .switch i:after{background:ButtonText}}
.das.progress{box-sizing:border-box;flex:none;width:calc(100% - 2 * var(--dsh-composer-side-clearance,12px) - 4 * var(--dsh-composer-dock-inset,8px));max-width:calc(var(--dsh-composer-card-max-width,900px) - 4 * var(--dsh-composer-dock-inset,8px));margin-inline:auto;padding:0;border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-specific-menu,var(--base));box-shadow:var(--dsw-elevation-panel,0 0 0 1px var(--line));backdrop-filter:var(--dsw-menu-backdrop-filter,none);font-size:13px;line-height:1.5}
.das.progress details>summary{display:flex;align-items:center;gap:9px;list-style:none;margin:0;padding:8px 12px;border-radius:inherit}.das.progress summary::-webkit-details-marker{display:none}.das.progress summary:after{content:'';width:7px;height:7px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(45deg);margin:0 2px 4px 0;flex:none}.das.progress details[open]>summary:after{transform:rotate(225deg);margin-bottom:-4px}
.das.progress strong{font-weight:550}.das.progress summary span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.das.progress summary:hover{color:var(--accent)}.das.progress ul{list-style:none;margin:0 12px;padding:3px 0 6px;border-top:1px solid var(--line);max-height:min(160px,24dvh);overflow-y:auto;overscroll-behavior:contain}.das.progress li{padding:4px 0}.das.progress [data-stage=running]{color:var(--accent)}
.das.progress [data-stage=failed]{color:var(--dsw-alias-state-error-primary,#c53d37)}.das.progress [data-stage=unreconciled]{color:var(--dsw-alias-state-warning-primary,#99620c)}.das.progress [data-stage=completed]{color:var(--muted)}
@container (max-width:430px){.das.progress summary strong{display:none}.das.progress details>summary{gap:6px;padding-inline:9px}}
.das.usage{box-sizing:border-box;width:100%;max-width:960px;margin-inline:auto;padding:18px clamp(12px,3%,32px) 32px;gap:18px;font-variant-numeric:tabular-nums;align-content:start}
.das.usage .panel{padding:18px}.das.usage .hero{display:grid;grid-template-columns:2fr 1fr 1fr;align-items:end;gap:16px}.das.usage .hero strong{display:block;font-size:18px;line-height:1.25;margin-top:3px;font-weight:550}.das.usage .hero>div:first-child strong{font-size:clamp(25px,5cqi,40px);letter-spacing:-.035em}
.das.usage .meter{display:flex;height:6px;gap:2px;border-radius:6px;overflow:hidden;background:var(--line)}.das.usage .meter span{background:var(--accent)}.das.usage .meter span+span{background:var(--dsw-alias-state-success-primary,#258778)}
.das.usage dl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:0}.das.usage dt{font-size:12px;color:var(--muted)}.das.usage dd{margin:3px 0 0;font-size:14px}.das.usage .hero>div strong.muted{font-size:15px;font-weight:500;letter-spacing:normal}
.das.usage .coverage summary small{display:inline-block;margin-inline-start:12px}.das.usage .gap{display:flex;justify-content:space-between;align-items:baseline;gap:8px;background:var(--soft);border-radius:8px;padding:6px 10px;font-size:13px}
.das.usage .segment{display:flex;gap:4px;padding:4px;border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--soft))}.das.usage .segment button{flex:auto;background:transparent;border:0}.das.usage .segment button[aria-pressed=true]{background:var(--base);color:var(--accent);box-shadow:0 1px 4px #0001;font-weight:600}.das.usage input[type=search]{margin:0}
.das.usage .ledger{padding-block:4px}.das.usage .entry{padding:13px 0}.das.usage .entry+.entry{border-top:1px solid var(--line)}.das.usage .entry>summary{list-style:none;display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:12px;align-items:center}.das.usage .entry>summary:after{content:'+';color:var(--muted);font:18px monospace}.das.usage .entry[open]>summary:after{content:'−'}.das.usage .entry>summary strong{font-weight:600}.das.usage .entry>summary span{overflow-wrap:anywhere}.das.usage .entry .meter{height:3px;margin-top:6px}.das.usage .entry .meter span{flex:none}.das.usage .entry[open]{padding-bottom:18px}
@container (max-width:640px){.das.usage dl{grid-template-columns:repeat(2,minmax(0,1fr))}.das.usage .hero{grid-template-columns:1fr 1fr;gap:10px}.das.usage .hero>div:first-child{grid-column:1/-1}.das.usage .segment{flex-basis:100%}.das.usage .panel{padding-inline:12px}}
@container (max-width:340px){.das.usage .entry>summary{gap:6px}.das.usage .segment button{padding-inline:4px}}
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
      const auto = { mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local', taskCard: false, ...copy(raw.auto ?? {}) }
      const council = { enabled: true, admissionWaitMs: defaultAdmissionWaitMs, useMain: false, mainEffort: 'inherit', ...copy(raw.council ?? {}) }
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

    function operations(base, draft, stored) {
      const changes = []
      for (const field of Object.keys(base)) {
        if (JSON.stringify(base[field]) === JSON.stringify(draft[field])) continue
        let value = copy(draft[field])
        // Do not materialize an implicit opt-out when editing another Auto setting on older hosts.
        if (field === 'auto' && stored.auto?.taskCard === undefined && value.taskCard === false) delete value.taskCard
        if (field === 'externalToolPolicies') value = Object.fromEntries(cleanIds(value).map(id => [id, 'read-only']))
        if (field === 'schemes') for (const scheme of value) {
          // Keep untouched legacy assignments as stored, including omitted fields.
          // A missing specialist (e.g. Librarian in a five-role preset) gets its
          // own defaults on the next preset write, never on page load.
          const original = list(stored.schemes).find(s => s.id === scheme.id)?.specialists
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
    const settingLevels = (t, items) => effortChoices(t, items).map(([id, label]) => [id, label, t(id === 'auto' ? 'helpNative' : 'helpLevel')])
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
      if (!Number.isInteger(council.admissionWaitMs) || council.admissionWaitMs < 1 || council.admissionWaitMs > maxAdmissionWaitMs) {
        issues.push({ role: 'council', reason: 'admissionWaitError' })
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
        const seenRoutes = new Set()
        routes.forEach((route, i) => {
          const reason = routeError(catalog, route, i ? route.effort : a.effort)
          // Never persist half-built model references, even in another preset.
          if (reason && (active || reason === 'incomplete')) issues.push({ scheme, role, i, reason })
          if (route && route !== 'inherit' && route.provider && route.model) {
            const key = JSON.stringify([route.provider, route.model])
            if (seenRoutes.has(key)) issues.push({ scheme, role, i, reason: 'duplicateFallback' })
            else seenRoutes.add(key)
          }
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
        try { ok = await form.mutate(operations(base, draft, form.getSnapshot().value), revision) } catch { /* redacted */ }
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
    const describe = text => ({ 'aria-description': text })
    const helpFor = (t, id) => t(`help${id[0].toUpperCase()}${id.slice(1)}`)
    const toggle = (name, checked, onClick, show, hint) => button(
      h(React.Fragment, null, show && name, h('i', { 'aria-hidden': true })), onClick,
      { className: 'switch', role: 'switch', 'aria-label': name, 'aria-checked': checked, ...describe(hint) })
    function select(label, value, choices, change, disabled = false, { retained = value, ...props } = {}) {
      const unknown = !choices.some(([id]) => id === value)
      return h('label', { className: 'grow' }, label,
        h('select', { value, disabled, onChange: disabled ? undefined : e => change(e.target.value), ...props },
          unknown && h('option', { value, disabled: true, title: props['aria-description'] }, retained),
          choices.map(([id, text, title = props['aria-description']]) => h('option', { key: id, value: id, disabled: id === '', title }, text))))
    }
    const ids = (t, value, change, hint) => h('label', null, t('ids'), h('textarea', {
      ...describe(hint),
      spellCheck: false, rows: 2, value: value.join('\n'), onChange: e => change(e.target.value.split('\n')),
    }))

    function Preview({ t }) {
      const [summary, setSummary] = React.useState()
      const input = React.useRef(null)
      return h('details', { className: 'panel' }, h('summary', describe(t('helpPreview')), t('preview')),
        h('div', { className: 'stack' }, h('label', null, t('paste'), h('textarea', {
          ...describe(t('helpPaste')), ref: input, rows: 3, spellCheck: false, autoComplete: 'off', onChange: () => setSummary(undefined),
        })), button(t('inspect'), () => {
          setSummary(preview(input.current.value))
          input.current.value = ''
        }, describe(t('helpInspect'))), h('div', { role: 'status' }, summary === null ? t('invalid') : summary &&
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
        row(select(t('scheme'), scheme.id, config.schemes.map(s => [s.id, title(s, t)]), id => edit(c => { c.activeScheme = id }), false, describe(t('helpScheme'))),
          button(t('create'), () => add(false), describe(t('helpNew'))), button(t('copy'), () => add(true), describe(t('helpCopy')))),
        scheme.id !== 'default' && row(h('label', { className: 'grow' }, t('name'), h('input', {
          ...describe(t('helpName')), value: scheme.name, onChange: e => edit((_, s) => { s.name = e.target.value }),
        })), deleting && button(t('cancel'), () => setDeleting(false), describe(t('helpCancel'))),
        button(t(deleting ? 'confirm' : 'remove'), () => {
          if (!deleting) return setDeleting(true)
          edit(c => {
            c.schemes = c.schemes.filter(s => s.id !== scheme.id)
            c.activeScheme = 'default'
          })
        }, { className: 'danger', ...describe(t(deleting ? 'helpConfirm' : 'helpRemove')) })))
    }

    function Prompt({ t, context, value, update, disabled, disabledHint }) {
      const text = typeof value === 'string' ? value : ''
      return h('label', null, h('span', { className: 'row' }, h('span', { className: 'grow' }, t('prompt')), h('small', null, `${text.length}/${maxPrompt}`)),
        h('textarea', {
          ...describe(disabledHint || t('helpPrompt')), className: 'prompt', 'aria-label': `${context} · ${t('prompt')}`, rows: 3, maxLength: maxPrompt,
          value: text, disabled, spellCheck: false,
          onChange: disabled ? undefined : e => update(a => { a.prompt = e.target.value }),
        }), h('small', null, t('promptHint')))
    }
    const options = (t, items) => [['', t('choose')], ...list(items).map(m => [m.id, m.name || m.id])]
    function Route({ t, catalog, a, index = -1, update, disabled = false, disabledHint, context = '', hideEffort = false }) {
      const fallback = index >= 0
      const route = fallback ? a.fallbacks[index] : a.model
      const effort = fallback ? route.effort : a.effort
      const fixed = route !== 'inherit'
      const group = providerOf(catalog, route)
      const available = fixed ? levels(modelOf(catalog, route)) : catalog.levels
      const problem = !disabled && routeError(catalog, route, effort)
      const field = (key, value, choices, change, blocked) => select(t(key), value, choices, change, disabled || blocked, {
        ...describe(disabledHint || (blocked ? t(key === 'model' ? 'helpPickProvider' : 'helpCatalog') : helpFor(t, key))),
        ...context && { 'aria-label': `${context} · ${t(key)}` },
      })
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
          }), describe(t('helpUp'))), button(t('remove'), () => update(x => x.fallbacks.splice(index, 1)), describe(t('helpDeleteFallback')))),
        h('div', { className: 'grid' },
          !fallback && field('route', fixed ? 'fixed' : 'follow', [['follow', t('follow'), t('helpParent')], ['fixed', t('fixed'), t('helpFixed')]],
            mode => update(x => { x.model = mode === 'fixed' ? { provider: '', model: '' } : 'inherit' })),
          fixed && field('provider', route?.provider || '', options(t, catalog.groups), provider => patch({ provider, model: '' }), !catalog.groups.length),
          fixed && field('model', route?.model || '', options(t, group?.models), model => patch({ model }), !group),
          !hideEffort && field('effort', effort, [ ...effortModes.map(id => [id, t(id), helpFor(t, id)]),
            ...settingLevels(t, available),
          ], value => update(x => { (fallback ? x.fallbacks[index] : x).effort = value }))),
        problem && h('p', { className: 'error' }, t(problem)),
        !disabled && !problem && !fixed && note(t('followHint')),
        !disabled && !problem && catalog.status === 'ready' && !available.length && note(t(fixed ? 'noLevels' : 'noManual')),
        !fallback && h(Prompt, { t, context, value: a.prompt, update, disabled, disabledHint }))
    }

    function Role({ t, catalog, role, assignment: a, edit, expanded, expand }) {
      const update = change => edit((_, s) => change(s.specialists[role]))
      const route = a.model === 'inherit' ? t('follow') : `${a.model.provider} / ${a.model.model}`
      const summary = a.enabled ? `${route} · ${effortModes.includes(a.effort) ? t(a.effort) : a.effort}` : t('off')
      const all = a.externalTools === 'all'
      return h('div', { className: 'role' },
        row(button(h(React.Fragment, null, h('span', { className: 'badge', 'aria-hidden': true }, role.slice(0, 2).toUpperCase()),
          h('span', null, h('strong', null, t(role)), ' ', h('span', { className: 'meta' }, role),
            h('small', null, summary, !!a.fallbacks.length && ` +${a.fallbacks.length}`))),
        expand, { className: 'grow quiet reveal', 'aria-expanded': expanded, ...describe(helpFor(t, role)) }),
        toggle(`${t(role)} · ${role}`, a.enabled, () => update(x => { x.enabled = !x.enabled }), false, t('helpRole'))),
        expanded && h('div', { className: 'stack body' },
          role === 'librarian' && note(t('librarianHelp')),
          h(Route, { t, catalog, a, context: role, update }),
          a.fallbacks.map((_, index) => h(Route, { key: index, t, catalog, a, index, update })),
          button(`${t('add')} · ${a.fallbacks.length}/${cap}`, () => update(x => {
            if (x.fallbacks.length < cap) x.fallbacks.push({ provider: '', model: '', effort: 'default' })
          }), { disabled: a.fallbacks.length >= cap, ...describe(t(a.fallbacks.length >= cap ? 'helpAtLimit' : 'helpAdd')) }),
          select(t('tools'), all ? 'all' : 'selected', [['all', t('all'), t('helpAll')], ['selected', t('selected'), t('helpSelected')]],
            mode => update(x => { x.externalTools = mode === 'all' ? 'all' : [] }), false, describe(t('helpTools'))),
          !all && ids(t, a.externalTools, value => update(x => { x.externalTools = value }), t('helpIds'))))
    }

    function EffortSettings({ t, catalog, config, edit, load }) {
      const { auto, mainEffort } = config
      const judge = auto.judgeModel
      const fixed = judge !== 'model'
      const problem = auto.mode === 'model' && fixed && routeError(catalog, judge, 'default')
      const group = fixed && providerOf(catalog, judge)
      const set = changes => edit(c => Object.assign(c.auto, changes))
      const cardHint = t(auto.mode === 'model' ? 'helpTaskCard' : 'helpLocalCard')
      return h('div', { className: 'panel stack' },
        select(t('mainEffort'), mainEffort, [
          ['follow', t('unchanged'), t('helpHost')], ['default', t('default'), t('helpDefault')],
          ['dynamic', t('dynamic'), t('helpDynamic')], ...settingLevels(t, catalog.levels),
        ], value => edit(c => { c.mainEffort = value }), false, { onFocus: load, ...describe(t('helpMainEffort')) }),
        note(t('manualHint')),
        catalog.status === 'ready' && !catalog.levels.length && note(t('noManual')),
        h('details', { className: 'subsection' }, h('summary', describe(t('helpAutomation')), t('automation'), ' · ', t(auto.mode === 'local' ? 'local' : 'judge')),
          h('div', { className: 'stack' }, note(t('autoHint')),
            select(t('source'), auto.mode, [['local', t('local'), t('helpLocal')], ['model', t('judge'), t('helpAutomation')]],
              mode => set({ mode }), false, describe(t('helpSource'))),
            auto.mode === 'model' && h(React.Fragment, null,
              h('div', { className: 'grid' },
                select(t('judge'), fixed ? 'fixed' : 'model', [['model', t('taskModel'), t('taskHint')], ['fixed', t('fixed'), t('helpJudgeFixed')]],
                  value => set({ judgeModel: value === 'model' ? 'model' : { provider: '', model: '' } }), false, describe(t('helpJudge'))),
                fixed && select(t('provider'), judge.provider, options(t, catalog.groups), provider => set({ judgeModel: { provider, model: '' } }),
                  !catalog.groups.length, describe(t('helpJudgeProvider'))),
                fixed && select(t('model'), judge.model, options(t, group?.models), model => set({ judgeModel: { ...judge, model } }),
                  !group, describe(t('helpJudgeModel')))),
              h('p', { role: 'status', className: problem ? 'error' : 'note' }, !fixed ? t('taskHint') :
                `${judge.provider || '—'} / ${judge.model || '—'} · ${t(problem || 'available')}`)),
            h('div', { className: 'grid' },
              h('label', null, t('timeout'), h('input', { type: 'number', min: 100, max: 60000, step: 1,
                ...describe(t(auto.mode === 'model' ? 'helpTimeout' : 'helpLocalTimeout')),
                disabled: auto.mode !== 'model', value: auto.timeoutMs, onChange: e => set({ timeoutMs: e.target.value === '' ? '' : Number(e.target.value) }) })),
              select(t('failure'), auto.failure, [['local', t('local'), t('helpLocal')], ['default', t('default'), t('helpDefault')]],
                failure => set({ failure }), auto.mode !== 'model', describe(t(auto.mode === 'model' ? 'helpFailure' : 'helpLocalFailure')))),
            h('div', null, h('label', { className: 'check' }, h('input', {
              type: 'checkbox', 'aria-label': t('taskCard'), ...describe(cardHint), title: cardHint,
              checked: auto.taskCard === true, disabled: auto.mode !== 'model',
              onChange: auto.mode === 'model' ? e => set({ taskCard: e.target.checked }) : undefined,
            }), t('taskCard')), note(t('taskCardNote'))))))
    }

    function Council({ t, catalog, council, edit, load }) {
      const { enabled, useMain, synthesizer } = council
      const active = enabledSeats(council)
      const changeSeat = id => change => edit(c => change(c.council.seats[id]))
      const disabledHint = !enabled && t('helpCouncilOff')
      const synthHint = disabledHint || (useMain && t('helpMainUsed'))
      return h('details', { className: 'panel', onToggle: e => { if (e.currentTarget.open) load() } },
        h('summary', describe(t('helpCouncil')), t('council'), ` · ${enabled ? `${active.length}/${seats.length}` : t('off')}`),
        h('div', { className: 'stack' },
          toggle(t('councilEnable'), enabled, () => edit(c => { c.council.enabled = !enabled }), true, t('helpCouncilEnable')),
          note(t('meeting')),
          h('fieldset', { className: 'stack', disabled: !enabled },
            h('label', null, t('admissionWait'), h('input', {
              type: 'number', min: 1, max: maxAdmissionWaitMs, step: 1,
              'aria-label': t('admissionWait'), ...describe(disabledHint || t('helpAdmissionWait')),
              value: council.admissionWaitMs,
              onChange: e => edit(c => { c.council.admissionWaitMs = e.target.value === '' ? '' : Number(e.target.value) }),
            })),
            note(t('admissionWaitHint')),
            h('p', { className: active.length < 2 ? 'error' : 'note' }, t('seatCount')),
            seats.map(id => {
              const seat = council.seats[id]
              const label = `${t('seat')} · ${id}`
              return h('div', { key: id, className: 'stack subsection' },
                toggle(label, seat.enabled, () => changeSeat(id)(target => { target.enabled = !target.enabled }), true, disabledHint || t('helpSeat')),
                seat.enabled && h(Route, { t, catalog, context: id, a: seat, update: changeSeat(id), disabled: !enabled, disabledHint }))
            }),
            h('label', { className: 'check subsection' }, h('input', {
              type: 'checkbox', checked: useMain, 'aria-label': t('useMain'), ...describe(disabledHint || t('helpUseMain')),
              onChange: e => edit(c => { c.council.useMain = e.target.checked }),
            }), t('useMain')),
            useMain && h('div', { className: 'stack info' }, h('p', null, t('mainUsed')),
              select(t('synthesisEffort'), council.mainEffort, [
                ['inherit', t('useCurrent'), t('helpInherit')], ['default', t('default'), t('helpDefault')],
                ['dynamic', t('dynamic'), t('helpDynamic')], ...settingLevels(t, catalog.levels),
              ], value => edit(c => { c.council.mainEffort = value }), !enabled, { onFocus: load, ...describe(disabledHint || t('helpSynthesis')) }),
              note(t('followHint')), note(t('verify'))),
            h('fieldset', { disabled: useMain || !enabled, 'aria-label': t('synthesizer'), className: 'stack' },
              h('h3', { className: useMain ? 'muted' : undefined, ...describe(synthHint || t('helpSynthesizer')) }, t('synthesizer')),
              h(Route, { t, catalog, context: t('synthesizer'), a: synthesizer, disabled: useMain || !enabled, disabledHint: synthHint, hideEffort: useMain,
                update: change => edit(c => { if (!c.council.useMain) change(c.council.synthesizer) }) })))))
    }

    function Delegation({ t, page, actions, hint }) {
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
      const saveHint = saving ? 'saving' : !writable ? 'readonly' : conflict ? 'conflict' : issue ? 'helpSaveInvalid' : dirty ? 'helpSave' : 'helpSaveClean'
      return h(React.Fragment, null,
        h('fieldset', { className: 'stack', disabled: !writable || saving || conflict },
          h('div', { className: 'panel stack lead' },
            row(h('div', { className: 'grow' }, h('h2', null, t('nav')), h('span', { className: 'meta' }, `AUTO SLIM  /  r${page.revision}`)),
              toggle(t('enabled'), config.enabled, () => edit(c => { c.enabled = !c.enabled }), false, t('helpEnabled'))),
            note(t('timing')),
            h('div', { className: 'grid' }, toggle(t('first'), config.specialistsFirst, () => edit(c => { c.specialistsFirst = !c.specialistsFirst }), true, t('helpFirst')),
              select(t('strategy'), config.delegationStrategy, strategies.map(k => [k, t(k), helpFor(t, k)]),
                value => edit(c => { c.delegationStrategy = value }), false, describe(t('helpStrategy'))))),
          h(EffortSettings, { t, catalog, config, edit, load: actions.ensureCatalog }),
          h(Schemes, { key: scheme.id, t, scheme, config, edit })),
        row(h('h3', { className: 'grow' }, t('roles'), ` · ${roles.filter(id => scheme.specialists[id].enabled).length}/${roles.length}`),
          button(t('refresh'), actions.load, { className: 'quiet', ...describe(t('helpRefresh')) })),
        catalog.status === 'loading' && note(t('catalogLoading')),
        catalog.status === 'error' && h('p', { role: 'alert', className: 'error' }, t('catalogError')),
        catalog.status === 'ready' && !catalog.groups.length && note(t('empty')),
        catalog.partial && note(t('partial')),
        h('fieldset', { className: 'panel roles', disabled: !writable || saving || conflict, 'aria-label': t('roles') },
          roles.map(role => h(Role, { key: role, t, catalog, role, assignment: scheme.specialists[role], edit,
            expanded: open === role, expand: () => setOpen(open === role ? null : role) }))),
        h('fieldset', { disabled: !writable || saving || conflict }, h(Council, { t, catalog, council, edit, load: actions.ensureCatalog })),
        h('details', { className: 'panel' }, h('summary', describe(t('helpPolicy')), t('policy')),
          h('fieldset', { className: 'stack', disabled: !writable || saving || conflict }, note(t('policyHelp')),
            ids(t, config.externalToolPolicies, value => edit(c => { c.externalToolPolicies = value }), t('helpTrusted')))),
        h(Preview, { t }),
        h('footer', { className: 'stack' },
          h('aside', { className: 'help', 'data-auto-slim-help': '', 'data-active': !!hint, 'aria-hidden': true }, hint || t('helpIdle')),
          row(h('div', { className: 'grow', role: error ? 'alert' : 'status' }, error ? h('p', { className: 'error' }, error) : status && note(t(status))),
            dirty && button(t('discard'), actions.discard, { disabled: saving, ...describe(t(saving ? 'saving' : 'helpDiscard')) }),
            button(t('save'), actions.save, { className: 'primary', disabled: !dirty || saving || !writable || conflict || !!issue, ...describe(t(saveHint)) }))))
    }

    // Use one reserved line block outside every disclosure, never a floating layer over a control.
    function helpTarget(target) {
      const field = target?.closest?.('[aria-description],label,option[title]')
      return field?.tagName === 'LABEL' ? field.control : field
    }
    function Section({ usePage, actions, t }) {
      const page = usePage(state => state)
      const [hint, show] = React.useState('')
      const hasHint = page.status === 'ready' && !!hint
      const clear = () => show('')
      function describeTarget(target) {
        const field = helpTarget(target)
        show(field?.getAttribute(field.tagName === 'OPTION' ? 'title' : 'aria-description') || '')
      }
      React.useEffect(() => {
        if (!hasHint) return
        function dismiss(event) {
          if (event.key !== 'Escape' || event.isComposing) return
          event.stopPropagation()
          event.preventDefault()
          clear()
        }
        window.addEventListener?.('keydown', dismiss, true)
        return () => window.removeEventListener?.('keydown', dismiss, true)
      }, [hasHint])
      React.useEffect(clear, [page.epoch, page.status, t('helpIdle')])
      return h('section', { className: 'das settings stack', 'aria-label': t('nav'),
        onPointerOver: event => { if (helpTarget(event.target) !== helpTarget(event.relatedTarget)) describeTarget(event.target) },
        onPointerOut: event => { if (helpTarget(event.target) !== helpTarget(event.relatedTarget)) clear() },
        onFocus: event => { if (event.target.matches(':focus-visible')) describeTarget(event.target) }, onBlur: clear,
      }, page.status === 'ready' ? h(Delegation, { key: page.epoch, page, t, actions, hint }) : h('p', { role: 'status' }, t(page.status)))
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

    const liveStages = ['waiting', 'judging', 'starting', 'running', 'retrying', 'fallback']
    const stages = [...liveStages, 'completed', 'failed', 'cancelled', 'unreconciled']
    const councilRoles = ['council', ...seats.map(id => `councillor-${id}`)]
    // Closed groups, not a pattern: even an apparently well-formed unknown error can carry private text.
    const reasons = new Map(Object.entries({
      whyCapacity: 'capacity-unavailable no-capacity CAPACITY_UNAVAILABLE COUNCIL_CAPACITY_BLOCKED NO_CAPACITY',
      whyTimeout: 'ADMISSION_TIMEOUT COUNCIL_ADMISSION_TIMEOUT',
      whyJudge: 'EFFORT_JUDGE_TIMEOUT',
      whyAborted: 'aborted cancelled CHILD_ABORTED COUNCIL_ABORTED DISPATCH_ABORTED EFFORT_ABORTED',
      whyCancel: 'cancel-unconfirmed ABORT_UNVERIFIED CANCEL_CONFIRMATION_FAILED',
      whyStart: 'activation-rejected start-failed ACTIVATION_RESULT_REJECTED ACTIVATION_START_FAILED COUNCIL_SEATS_NOT_STARTED SEAT_NOT_STARTED',
      whyStartUnknown: 'started-before-reject START_REJECTED_UNRECONCILED ACTIVATION_RESULT_UNVERIFIED',
      whyModel: 'NO_ADAPTER UNKNOWN_MODEL ROLE_ROUTE_UNAVAILABLE COUNCIL_PARENT_ROUTE_UNAVAILABLE',
      whyRoute: 'CHILD_ROUTE_CHANGED CHILD_ROUTE_UNVERIFIABLE MODEL_CAPABILITY_UNKNOWN ROLE_PARENT_ROUTE_INVALID ROLE_ROUTE_INVALID',
      whyEffort: 'CHILD_EFFORT_CHANGE_FAILED CHILD_EFFORT_CHANGE_UNAVAILABLE EFFORT_NOT_APPLIED EFFORT_PREFLIGHT_FAILED UNSUPPORTED_REASONING_EFFORT',
      whyLedger: 'ledger-error registry-claim-failed storage-unavailable COUNCIL_LEDGER_REFUSED LEDGER_REFUSED REGISTRY_CLAIM_FAILED REGISTRY_FORGET_FAILED REGISTRY_INVALID REGISTRY_RESERVE_FAILED REGISTRY_TASK_LOST TASK_LEDGER_CLOSED TASK_LEDGER_UNAVAILABLE CHILD_LOOKUP_FAILED CHILD_NOT_FOUND USAGE_SESSION_UNREADABLE',
      whySave: 'persistence PERSISTENCE_UNCONFIRMED TASK_LEDGER_PERSISTENCE',
      whyResult: 'completion-unverified observation-unavailable unreconciled COMPLETION_UNVERIFIED COUNCIL_SEAT_UNVERIFIED COUNCIL_SYNTHESIS_UNVERIFIED EVENT_OBSERVATION_UNAVAILABLE RESULT_UNVERIFIED SIDE_EFFECTS_OBSERVED SIDE_EFFECTS_UNVERIFIED TASK_UNRECONCILED TERMINAL_UNVERIFIED',
      whyDuplicate: 'duplicate CHILD_ALREADY_CLAIMED COUNCIL_DUPLICATE_REQUEST TASK_ALREADY_CLAIMED TASK_DUPLICATE',
      whyBusy: 'attempt-active CHILD_TASK_ACTIVE TASK_IN_PROGRESS',
      whyRetry: 'retry-denied TASK_RETRY_DENIED',
      whyContinue: 'continuation-denied CHILD_CONTINUATION_REFUSED CHILD_CONTINUATION_UNAVAILABLE TASK_CONTINUATION_DENIED TASK_NOT_ACTIVE',
      whyIdentity: 'child-id-mismatch CHILD_ID_MISMATCH CHILD_PARENT_MISMATCH CHILD_ROLE_MISMATCH TASK_MISMATCH',
      whyConfig: 'CONFIG_UNAVAILABLE COUNCIL_CONFIG_INVALID COUNCIL_CONFIG_UNAVAILABLE COUNCIL_SEATS_INVALID COUNCIL_SEAT_CONFIG_INVALID COUNCIL_SYNTHESIZER_INVALID ROLE_CONFIG_INVALID ROLE_NOT_CONFIGURED ROLE_SCHEME_MISSING UNKNOWN_ROLE',
      whyDisabled: 'COUNCIL_DISABLED ROLE_CONFIG_DISABLED ROLE_DISABLED',
      whyRequest: 'invalid invalid-activation invalid-selection INVALID_ACTIVATION INVALID_ARGUMENT INVALID_PARENT INVALID_SELECTION TASK_REQUEST_INVALID COUNCIL_INVALID_ARGUMENT COUNCIL_INVALID_PARENT INHERIT_CONTEXT_UNSUPPORTED',
      whyScope: 'SCOPE_CONFLICT SCOPE_ESCALATION TASK_GATED',
      whyOffline: 'COUNCIL_DISPOSED COUNCIL_SERVICES_UNAVAILABLE DISPATCHER_DISPOSED SERVICES_UNAVAILABLE',
      whyLimit: 'INPUT_LIMIT COUNCIL_SYNTHESIS_INPUT_LIMIT',
      whyEmpty: 'COUNCIL_NO_VALID_OPINIONS COUNCIL_SYNTHESIS_EMPTY EMPTY_COMPLETION',
      whyPreflight: 'preflight-failed COUNCIL_SYNTHESIS_PREFLIGHT_FAILED PREFLIGHT_FAILED SEAT_PREFLIGHT_FAILED',
      whyFailed: 'child-error not-completed CHILD_ERROR CHILD_NOT_COMPLETED COUNCIL_FAILED DISPATCH_FAILED',
      whySeat: 'COUNCIL_CHILD_FAILED COUNCIL_SEAT_WORKER_FAILED SEAT_ATTEMPT_FAILED SEAT_FAILED',
      whyBefore: 'failed-before-dispatch', whyCancelledBefore: 'cancelled-before-dispatch',
      whySynthesis: 'COUNCIL_SYNTHESIS_FAILED', whyClosed: 'closed', whyHidden: 'redacted',
    }).flatMap(([key, values]) => values.split(' ').map(code => [code, key])))
    function roleTitle(role, t) {
      if (roles.includes(role)) return t(role)
      return role === 'council' ? t('synthesis') : `${t('seatName')} ${role.slice('councillor-'.length)}`
    }
    function progressDetails(item, t) {
      const parts = []
      if (Number.isSafeInteger(item.attempt) && item.attempt > 1) parts.push(`${t('attemptPrefix')}${item.attempt}${t('attemptSuffix')}`)
      if (Number.isSafeInteger(item.fallbackIndex) && item.fallbackIndex > 0) parts.push(`${t('fallback')} ${item.fallbackIndex}`)
      if (item.waited === true && item.stage !== 'waiting') parts.push(t('waited'))
      if (item.judged === true && item.stage !== 'judging') parts.push(t('judged'))
      const why = ['failed', 'cancelled', 'unreconciled'].includes(item.stage) && reasons.get(item.reasonCode)
      if (why) parts.push(`${t(why)} (${item.reasonCode})`)
      return parts.length ? h('small', null, ` · ${parts.join(' · ')}`) : null
    }
    const live = item => liveStages.includes(item.stage)
    function ProgressDock({ sessionId, session, usePage, t }) {
      const epoch = usePage(state => state.epoch)
      const [snapshot, setSnapshot] = React.useState({})
      // The parent can wake the reader; only the progress endpoint can name a running child.
      const running = session?.running === true
      const eligible = typeof sessionId === 'string' && !!sessionId.trim() && session?.sessionId === sessionId &&
        !session.removed && (!session.blank || running) && (!session.openState || session.openState === 'open')
      React.useEffect(() => {
        if (!eligible) { setSnapshot({}); return }
        const page = typeof document !== 'undefined' ? document : null
        const interval = 1800
        const checkDelays = [2000, 5000, 10000]
        let pending, timer, failures = 0, checks = 0
        // A late settlement can correct an unknown outcome. Recheck briefly, never mark it live.
        function recheck() {
          if (checks < checkDelays.length) timer = setTimeout(read, checkDelays[checks++])
        }
        function stop() {
          clearTimeout(timer)
          pending?.abort()
          pending = null
        }
        function failed() {
          stop()
          setSnapshot({}) // Never leave a stale Running label on screen.
          if (checks) return recheck()
          failures++
          if (running || failures <= 3) timer = setTimeout(read, Math.min(30000, interval * 2 ** failures))
        }
        async function read() {
          if (page?.hidden || page?.visibilityState === 'hidden') {
            stop()
            setSnapshot({})
            return
          }
          if (pending) return
          clearTimeout(timer)
          const request = new AbortController()
          pending = request
          timer = setTimeout(failed, 9000)
          try {
            const response = await fetch(`api/dsh-auto-slim/progress?sessionId=${encodeURIComponent(sessionId)}`, {
              signal: request.signal, method: 'GET', mode: 'same-origin', cache: 'no-store',
            })
            if (!response.ok) throw new Error()
            const data = await response.json()
            if (pending !== request) return
            if (data.sessionId !== sessionId || !Array.isArray(data.items)) throw new Error()
            const items = data.items.filter(item => typeof item?.id === 'string' && item.id.trim() &&
              stages.includes(item.stage) && (roles.includes(item.role) || councilRoles.includes(item.role)))
            if (new Set(items.map(item => item.id)).size !== items.length) throw new Error()
            clearTimeout(timer)
            pending = null
            failures = 0
            setSnapshot({ sessionId, epoch, items })
            if (running || items.some(live)) {
              checks = 0
              timer = setTimeout(read, interval)
            } else if (items.some(item => item.stage === 'unreconciled')) recheck()
          } catch {
            if (pending === request) failed()
          }
        }
        function wake() {
          checks = 0
          void read()
        }
        page?.addEventListener('visibilitychange', wake)
        window.addEventListener?.('focus', wake)
        void read()
        return () => {
          page?.removeEventListener('visibilitychange', wake)
          window.removeEventListener?.('focus', wake)
          stop()
        }
      }, [sessionId, epoch, eligible, running])
      if (!eligible || snapshot.sessionId !== sessionId || snapshot.epoch !== epoch || !snapshot.items?.length) return null
      const items = snapshot.items
      const title = item => `${roleTitle(item.role, t)} · ${t(item.stage === 'failed' ? 'taskFailed' : item.stage === 'fallback' ? 'switching' : item.stage)}`
      const problem = items.find(item => item.stage === 'failed' || item.stage === 'unreconciled')
      const first = items.find(live) ?? problem ?? items[0]
      const second = problem && problem !== first ? problem : items.find(item => item !== first)
      const headline = [first, second].filter(Boolean).map(title).join(' / ')
      return h('section', { className: 'das progress', 'aria-label': t('progress'), 'data-auto-slim-progress': '' },
        h('details', null, h('summary', null, h('strong', null, t('progress')),
          h('span', { role: 'status' }, headline), items.length > 2 && h('small', null, `+${items.length - 2}`)),
        h('ul', { tabIndex: 0 }, items.map((item, index) => h('li', {
          key: `${item.role}:${index}`, 'data-role': item.role, 'data-stage': item.stage,
        }, title(item), progressDetails(item, t))))))
    }

    // conversation.view mounts only the selected tab. A request belongs to
    // this occurrence, never the global settings controller or a timer.
    const breakdowns = ['byModel', 'byEffort', 'byAgent']
    const fields = ['inputTokens', 'outputTokens', 'cacheRead', 'cacheWrite', 'cacheHitRate', 'calls', 'reasoningTokens', 'reasoningReportedCalls']
    const number = new Intl.NumberFormat('en-US')
    const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 })
    const amount = (value, rate = false) => Number.isFinite(value) ? (rate ? percent : number).format(value) : '—'
    const reported = bucket => Number.isSafeInteger(bucket.calls) && bucket.calls > 0
    function Metrics({ t, bucket }) {
      if (!reported(bucket)) return note(t('usageEmpty'))
      const cacheFields = ['cacheRead', 'cacheWrite']
      function cacheCount(field) {
        const count = bucket[`${field}ReportedCalls`]
        return Number.isSafeInteger(count) && count > 0 && count <= bucket.calls && Number.isFinite(bucket[field]) ? count : 0
      }
      function metric(field) {
        if (cacheFields.includes(field)) {
          const count = cacheCount(field)
          if (!count) return t('unreported')
          if (count < bucket.calls) return h(React.Fragment, null, amount(bucket[field]),
            h('small', null, ` · ${t('cachePartial')}${amount(count)} / ${amount(bucket.calls)}`))
        }
        if (field === 'cacheHitRate' && (!cacheFields.every(key => cacheCount(key) === bucket.calls) ||
          !Number.isFinite(bucket.inputTokens) || bucket.inputTokens + bucket.cacheRead + bucket.cacheWrite <= 0)) return '—'
        if (field === 'reasoningTokens' && !(bucket.reasoningReportedCalls > 0)) return t('unreported')
        if (field === 'reasoningReportedCalls') return `${amount(bucket.reasoningReportedCalls)} / ${amount(bucket.calls)}`
        return amount(bucket[field], field === 'cacheHitRate')
      }
      return h('dl', null, fields.map(field => h('div', { key: field }, h('dt', null, t(field)),
        h('dd', null, metric(field)))))
    }
    function Coverage({ data, t }) {
      const range = data.range
      const unavailable = data.unavailable
      const count = key => Number.isSafeInteger(range?.[key]) && range[key] >= 0 ? amount(range[key]) : '—'
      const cell = (key, value) => h('div', { key }, h('dt', null, t(key)), h('dd', null, value))
      return h('section', { className: 'coverage subsection', 'aria-label': t('coverage'), 'data-auto-slim-coverage': '' },
        !range ? note(t('noRange')) : h('details', null,
          h('summary', null, h('strong', null, t('coverage')),
            h('small', null, `${t('sessionCount')} · ${count('sessionCount')}`),
            range.assistantWithoutUsage > 0 && h('small', null, `${t('unreported')} × ${count('assistantWithoutUsage')}`),
            list(unavailable).length > 0 && h('small', null, `${t('unavailableLogs')} × ${unavailable.length}`)),
          h('div', { className: 'stack' }, note(t('rangeNote')),
            h('dl', null, ['sessionCount', 'subagentCount', 'activeSessionCount', 'idleSessionCount'].map(key => cell(key, count(key)))),
            h('div', { className: 'gap' }, t('assistantWithoutUsage'), h('strong', null, count('assistantWithoutUsage'))),
            h('dl', null, cell('excludedNonSubagentCount', count('excludedNonSubagentCount')),
              ['unreadable', 'external', 'missing-log'].map(key => cell(key, Array.isArray(unavailable) ?
                amount(unavailable.filter(record => record?.reason === key).length) : '—'))))))
    }
    function Overview({ data, t }) {
      return h('div', { className: 'panel stack lead' },
        h('div', { className: 'hero' }, ['totals', 'rootTotals', 'subagentTotals'].map(key =>
          h('div', { key }, h('small', null, t(key)), reported(data[key]) ? h('strong', null, amount(data[key].totalTokens))
            : h('strong', { className: 'muted' }, t('unreported'))))),
        reported(data.totals) && data.totals.totalTokens > 0 && h('div', { className: 'meter', 'aria-hidden': true },
          h('span', { style: { flex: data.rootTotals.totalTokens } }),
          h('span', { style: { flex: data.subagentTotals.totalTokens } })),
        h(Metrics, { t, bucket: data.totals }), note(t('usageHint')), h(Coverage, { data, t }))
    }
    function Ledger({ t, entries, total, group }) {
      return h('div', { className: 'panel ledger', 'aria-label': t(group), role: 'group' }, entries.map((bucket, i) => {
        const key = `${group}:${bucket.label}:${i}`
        const label = group === 'council' ? roleTitle(bucket.label, t) : bucket.label
        const missing = Number.isSafeInteger(bucket.unreported) && bucket.unreported > 0
        if (!reported(bucket)) {
          return h('div', { key, className: 'entry row' }, h('span', { className: 'grow' }, label),
            h('small', null, missing ? `${t('unreported')} × ${amount(bucket.unreported)}` : t('unreported')))
        }
        return h('details', { key, className: 'entry' },
          h('summary', null,
            h('span', null, label,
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
      // Agent names are free text. Only the server's dedicated breakdown can identify seats.
      const council = group === 'byAgent' ? list(data.council).filter(item => councilRoles.includes(item?.label)) : []
      const drillDown = group === 'byAgent' && onlyCouncil
      const filtered = (drillDown ? council : data[group]).filter(item => item.label.toLowerCase().includes(text) ||
        (drillDown && roleTitle(item.label, t).toLowerCase().includes(text)))
      return h('div', { className: 'stack' },
        row(h('div', { className: 'segment', role: 'group', 'aria-label': t('groupBy') },
          breakdowns.map(name => button(t(name), () => { setGroup(name); setQuery(''); setOnlyCouncil(false) },
            { key: name, 'aria-pressed': group === name }))),
        h('input', { className: 'grow', type: 'search', placeholder: t('filter'), 'aria-label': t('filter'),
          value: query, onChange: e => setQuery(e.target.value) })),
        (council.length > 0 || drillDown) && row(h('label', { className: 'check', 'data-auto-slim-council': '' }, h('input', { type: 'checkbox',
          checked: onlyCouncil, onChange: e => setOnlyCouncil(e.target.checked) }), t('councilOnly')), note(t('councilNote'))),
        filtered.length ? h(Ledger, { t, entries: filtered, group: drillDown ? 'council' : group, total: data.totals.totalTokens })
          : h('p', { className: 'note', role: 'status' }, t(text || drillDown ? 'noMatches' : 'usageEmpty')))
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
      return h('section', { className: 'das usage stack', 'aria-label': t('usageTitle'), 'aria-busy': !!pending, 'data-auto-slim-usage': '' },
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
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'auto-slim-progress', order: 10, locale: ns, inject: editor.inject,
        }, ProgressDock))
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'auto-slim-usage', label: () => t('usage'), order: 45, locale: ns, inject: editor.inject,
        }, UsageView))
      },
    }
  },
})
