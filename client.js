window.__ModuleLoader__.load({
  id: 'dsh-auto-slim',
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const ns = 'auto-slim'
    const roles = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian']
    const roleOrder = ['explorer', 'observer', 'librarian', 'oracle', 'designer', 'fixer']
    const strategies = ['conservative', 'balanced', 'aggressive']
    const effortModes = ['default', 'inherit', 'dynamic']
    const mainModes = ['follow', 'default', 'dynamic']
    const seats = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
    const cap = 3
    const maxPrompt = 8000
    const defaultAdmissionWaitMs = 30000
    const maxAdmissionWaitMs = 2147483647
    const councilWaitMinutes = 99999
    const memberGroups = ['readOnly', 'librarian', 'designer', 'fixer']
    const memberGroupRoles = {
      readOnly: ['explorer', 'oracle', 'observer', 'council', ...seats.map(id => `councillor-${id}`)],
      librarian: ['librarian'], designer: ['designer'], fixer: ['fixer'],
    }
    const strategyHelp = (zh, en) => [
      `执行分工按策略，不看耗时。${zh}只读任务（三档相同）：按完整问题判断。仅单点查证（少于 4 次独立工具调用、不跨文件追查、无需综合判断）可自办；其余交匹配的只读专家，无匹配不以写角色替代。范围扩大只交接剩余工作，复用已有证据。`,
      `Execution is divided by strategy, not duration. ${en} Read-only work (all modes): assess the whole question. Self-handle only single-point lookups (under 4 individual tool calls, no cross-file tracing, no synthesis or judgment); otherwise use a matching read-only specialist, never a writer. If scope grows, hand off only the remainder and reuse existing evidence.`,
    ]
    const labels = {
      nav: ['Slim委派', 'Slim Delegation'], enabled: ['启用专家委派', 'Enable delegation'],
      first: ['专家优先', 'Prefer specialists'], strategy: ['委派策略', 'Strategy'],
      conservative: ['保守', 'Conservative'], balanced: ['均衡', 'Balanced'], aggressive: ['积极', 'Aggressive'],
      helpEnabled: ['关闭后不再发起插件委派、议会或主模型自动调档，不中断已开始的任务。当前会话可单独覆盖。', 'Off stops new delegations, councils and Auto adjustments, not ongoing work. Override per session.'],
      helpIdle: ['将鼠标停在选项上，或按 Tab 键查看说明。', 'Hover over an option or press Tab for help.'],
      helpFirst: ['优先使用 slim_auto_orchestrator，隐藏 subagent、subagent_fork 和 workflow，不强制委派。', 'Prefer slim_auto_orchestrator. Hides subagent, subagent_fork and workflow; this does not force delegation.'],
      firstOn: ['委派可用时，主会话隐藏原生委派入口，改用专家编排器。“专家优先”开关本身不强制委派。', 'In the main session, hide native delegation tools when specialists are available. The “Prefer specialists” switch itself does not force delegation.'],
      firstOff: ['允许原生委派入口与专家编排器 slim_auto_orchestrator 并存。关闭“专家优先”不会停用专家。', 'Allow native delegation tools alongside slim_auto_orchestrator. Turning off this preference does not disable specialists.'],
      masterOff: ['此处总开关已关闭。保存后，使用此默认值的会话不再发起插件委派或议会，已开始的任务不受影响。', 'This default is off. After saving, sessions using it cannot start plugin delegations or councils. Ongoing work continues.'],
      noRole: ['当前方案没有启用专家，无法委派。开启任一角色即可参与选择；议会仍按自己的开关运行。', 'No specialists are enabled in this preset. Enable a role to allow delegation. Council has its own switch.'],
      helpStrategy: strategyHelp('保守只委派低难度、可独立说清且无需主会话上下文的任务；均衡（默认）先委派可独立交付的任务；积极先委派明确的低、中难度及规格清楚、可独立交付的高难度执行任务。', 'Conservative delegates only easy, self-contained tasks needing no parent context; Balanced (default) delegates self-contained tasks first; Aggressive delegates clear low/medium and well-specified, independently deliverable high-difficulty execution tasks first.'),
      helpConservative: strategyHelp('只委派低难度、可独立说清且无需主会话上下文的任务，其余自办。', 'Delegate only low-difficulty, self-contained tasks that need no parent context; handle the rest yourself.'),
      helpBalanced: strategyHelp('默认先委派可独立交付的任务；改动与对应检查一并委派，独立任务并行。', 'By default delegate self-contained tasks up front; bundle edits with their checks and run independent tasks in parallel.'),
      helpAggressive: strategyHelp('先委派明确的低、中难度及规格清楚、可独立交付的高难度执行任务，独立任务并行；不硬造任务。主代理负责规划、权衡与验收。委派可用时，本轮须先有委派被接受或完成，主代理才能写文件、运行命令或代码、使用原生委派；专用只读工具不受限。', 'First delegate clear low- and medium-difficulty and well-specified, independently deliverable high-difficulty execution tasks, in parallel when independent; never invent tasks. You own planning, trade-offs and acceptance. When delegation is available, an accepted or completed delegation is required this turn before the main agent may edit files, run commands or code, or use native delegation; dedicated read-only tools are exempt.'),
      modelPriority: ['模型选择优先级：Orchestrator（主会话）综合推理、任务规划、指令遵循，能力优先；Oracle 深度推理、架构分析、复杂代码理解，能力优先；Explorer 快速阅读、代码检索、长上下文，速度与成本优先；Librarian 工具调用、联网研究、资料归纳，性价比优先；Designer 前端开发、视觉审美、交互设计、UI 与组件交互实现及验证，负责 UI 测试与独立文档，并仅在用户逐项明确授权时负责项目自身发布版本号与工作区版本控制，能力优先；Fixer 代码生成、准确执行、工具调用，性价比优先、失败再升级，负责非 UI 测试的编写与执行；默认 UI 测试优先 Designer，Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试；Observer 多模态视觉理解、OCR，视觉能力优先；Councillor 独立分析、不同模型的观点差异，模型多样性优先；Council 长文本理解、逻辑归纳、分歧分析，综合能力与成本平衡。', 'Model priorities: Orchestrator (main session) — comprehensive reasoning, task planning, instruction following; capability first. Oracle — deep reasoning, architecture analysis, complex code understanding; capability first. Explorer — fast reading, code search, long context; speed and cost first. Librarian — tool use, web research, source synthesis; cost-performance first. Designer — frontend development, visual taste, interaction design, and UI and component interaction implementation and verification; owns UI tests and independent documentation, and owns the project’s own release version numbers and workspace version control only with the user’s explicit per-action authorization; capability first. Fixer — code generation, accurate execution, tool use; cost-performance first, escalate after failure; owns writing and running non-UI tests. UI tests prioritize Designer by default; when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests. Observer — multimodal visual understanding, OCR; visual capability first. Councillor — independent analysis and different-model perspectives; model diversity first. Council — long-context understanding, logical synthesis, disagreement analysis; balance overall capability and cost.'],
      helpMainEffort: ['跟随宿主不改档。默认由模型决定，动态 Auto 按所选判断策略选档，原生 auto 是模型自己的档位。', 'Follow the host or use model defaults. Dynamic Auto picks according to the selected decision timing; native auto is the model’s own level.'],
      helpHost: ['沿用宿主设置，Auto Slim 不接管强度。', 'Keep the host setting without an Auto Slim override.'],
      helpDefault: ['使用模型的默认推理强度，不指定手动档位。', 'Use the model’s default reasoning effort instead of a manual level.'],
      helpDynamic: ['由 Auto Slim 按所选判断策略选择推理强度。', 'Let Auto Slim choose reasoning effort according to the selected decision timing.'],
      helpNative: ['使用模型原生 auto，不由 Auto Slim 选档。', 'Use the model’s native auto rather than asking Auto Slim to choose.'],
      helpLevel: ['指定目录中的手动档位，请求时按实际模型复核。', 'Request this manual level. Support is checked against the actual model.'],
      helpAutomation: ['动态 Auto 只调整推理强度，不会替换任务模型。短追问可沿用上一轮档位。', 'Dynamic Auto adjusts effort, not the task model. Short follow-ups can reuse the previous level.'],
      helpSource: ['本地规则可沿用上一轮档位。判断模型按所选判断策略调用，维护便签另计。', 'Local rules can reuse prior effort. Judge calls follow the selected decision timing; card updates are extra.'],
      helpLocal: ['短追问可沿用本会话上一轮的强度。未匹配规则的复杂短句或疑问句回退到模型默认。', 'Short follow-ups can reuse prior effort. Unmatched complex phrases or questions use the model default.'],
      helpTaskCard: ['默认关闭。符合条件的轮次未取消时，结束后额外调用一次判断模型，帮助评估下一轮短追问。', 'Off by default. One extra judge call after an eligible, uncancelled turn helps assess short follow-ups.'],
      helpLocalCard: ['仅判断模型模式可编辑。使用本地规则时不维护便签，保留已保存的选择。', 'Select a judge model to edit this. Local rules keep your choice but do not update the card.'],
      taskCardNote: ['脱敏便签最多 120 字，仅存内存，重启清空。纯确认、闲聊、短追问和独立小问题会跳过便签更新，选档照常。', 'Redacted cards hold up to 120 characters in memory and clear on restart. Confirmations, casual chat, short follow-ups and small standalone questions skip card updates, not effort selection.'],
      cardCost: ['每次更新多一次判断调用，用量单列，不计入会话总量。', 'Each update adds one call, listed under judge calls and excluded from session totals.'],
      helpJudge: ['跟随任务模型或选用固定判断模型。会发送尽力脱敏的摘要，仍可能含敏感文本；不替换任务模型。', 'Use the task model or a fixed judge. Best-effort-redacted summaries may still contain sensitive text. This does not replace the task model.'],
      helpJudgeFixed: ['所选供应商会收到尽力脱敏的摘要；与任务供应商不同也会发送。敏感任务请用本地规则。', 'The selected provider receives best-effort-redacted summaries, even when it differs from the task provider. Use local rules for sensitive work.'],
      helpJudgeProvider: ['选择判断模型的供应商。更换供应商后需要重新选模型。', 'Choose a provider for the judge. After switching providers, select a model again.'],
      helpJudgeModel: ['选择只用于判断强度的模型，不会替换任务模型。', 'Choose the model that judges effort only. It does not replace the task model.'],
      helpTimeout: ['最多等待判断结果的时间（100 至 60000 毫秒），不限制任务执行时长。', 'Wait 100 to 60000 ms for a decision. This does not limit task execution time.'],
      helpFailure: ['本地规则会再按任务选档，不支持时用默认档。选择模型默认则直接回退，本次不再判断。', 'Local rules try an effort level, then use the default if unsupported. Model default skips that step.'],
      helpLocalTimeout: ['这里设置等待判断结果的时间。当前使用本地规则，无需等待判断模型。', 'Set how long to wait for the judge. Local rules do not need this timeout.'],
      helpLocalFailure: ['这里选择判断失败后的替代方式。当前使用本地规则，不会调用判断模型。', 'Select a fallback if judging fails. Local rules do not call a judge.'],
      general: ['通用', 'General'], specialists: ['专家', 'Specialists'], other: ['其他', 'Other'],
      memberPermissions: ['成员权限', 'Member permissions'], member: ['成员', 'Member'],
      memberReadOnly: ['只读成员', 'Read-only members'], memberLibrarian: ['文件检索', 'File search'],
      helpMember: ['切换到其他成员组，勾选按当前方案草稿回填，不保存。', 'Switch member group. Selections follow the current preset draft without saving.'],
      memberHidden: ['已隐藏 {0} 项已选工具，选择已保留。', '{0} selected tool(s) are hidden; selections are kept.'],
      memberSourceBuiltin: ['内置工具', 'Built-in tools'],
      memberSourceMcp: ['MCP 服务 · {0}', 'MCP service · {0}'],
      memberSelectGroup: ['选择或取消选择本组全部可选工具：{0}', 'Select or deselect all selectable tools in {0}'],
      memberRequiredTools: ['宿主提供的终端工具（bash、cmd、pwsh）对所有成员始终启用。', 'Terminal tools provided by the host (bash, cmd, pwsh) are always on for every member.'],
      memberToolsIdle: ['点击“刷新工具列表”读取最近打开的主会话的可用工具。', 'Click “Refresh tools” to load tools available in the most recently opened main session.'],
      memberToolsNoSession: ['没有打开的会话，无法读取工具列表。请先打开一个会话再刷新。', 'No open session. Open a session before refreshing the tool list.'],
      memberToolsLoading: ['正在读取工具列表…', 'Loading tools…'],
      memberToolsError: ['无法读取工具列表，请重试。', 'Could not load tools. Please retry.'],
      memberToolsRefreshError: ['刷新失败，仍显示上次的工具列表。请重试。', 'Refresh failed; showing the last tool list. Please retry.'],
      memberToolsEmpty: ['当前没有已启用且可见的工具。', 'No enabled, visible tools.'],
      restoreGroupDefaults: ['恢复本组默认', 'Restore group defaults'], refreshTools: ['刷新工具列表', 'Refresh tools'],
      helpRestoreGroup: ['只移除本组自定义设置，保存后重新跟随默认策略，不影响其他组。', 'Remove this group\u2019s customization so it follows the default policy after saving. Other groups are unchanged.'],
      helpRefreshTools: ['重新读取已启用且可见的工具，不执行工具或加载技能。', 'Reload enabled, visible tools without running tools or loading skills.'],
      councillorSeat: ['议员席位', 'Council seat'],
      shared: ['所有方案共享', 'Shared by all presets'],
      editing: ['编辑中：{0}', 'Editing: {0}'], active: ['生效中：{0}', 'In use: {0}'],
      helpTabs: ['方向键切换标签；Home、End 跳至首尾。切换不保存。', 'Use arrows or Home and End to switch tabs without saving.'],
      helpScheme: ['切换正在编辑的方案，保存后应用于后续任务，不改派进行中的任务。', 'Select a preset to edit. Save to apply it to future work without changing ongoing tasks.'],
      presetScope: ['保存后，专家、议会、批量读取和 Auto 将一起切换。', 'Saving switches specialists, council, batch reading and Auto together.'],
      helpNew: ['使用出厂默认值新建方案并切换到它。', 'Start a new preset with factory defaults.'],
      helpCopy: ['复制当前方案的所有设置，包括未保存的修改。', 'Copy the current preset, including all unsaved changes.'],
      helpName: ['修改显示名称，不影响方案内容或 ID。', 'Rename this preset without changing its settings or ID.'],
      rename: ['重命名', 'Rename'], renameLabel: ['新名称', 'New name'], confirmRename: ['保存名称', 'Save name'],
      helpRenameDefault: ['默认方案不能重命名。', 'The default preset cannot be renamed.'],
      helpRenameCancel: ['取消重命名并保留当前名称。', 'Cancel renaming and keep the current name.'],
      deleteWarning: ['删除「{0}」也会删除其中未保存的更改。', 'Deleting “{0}” removes its unsaved changes too.'],
      duplicateScheme: ['方案 ID 重复。请先修复原配置，以免覆盖同名 ID 的方案。', 'Duplicate preset IDs. Fix them in the source configuration before saving.'],
      unsafeSchemes: ['无法安全还原原始方案。请先检查宿主配置。', 'Cannot safely restore the original presets. Check the host configuration before saving.'],
      invalidPreference: ['原配置中有无效的策略，暂按安全默认值显示。请先修复原配置。', 'Invalid strategy in the source configuration. Safe defaults are shown; correct the source before saving.'],
      invalidField: ['请检查此项的格式或取值。', 'Check the format and value of this field.'],
      locate: ['定位问题', 'Show issue'], locatePreset: ['切换到「{0}」并定位（会改变待保存的选择）', 'Show issue in “{0}” (changes the preset to be saved)'],
      helpLocate: ['展开有问题的设置并聚焦，切换方案不会立即保存。', 'Open and focus the setting with the issue. Switching presets will not save changes.'],
      trigger: ['判断策略', 'Decision timing'], turn: ['每轮判断', 'Per turn'], step: ['每步判断', 'Per step'], adaptive: ['智能动态', 'Adaptive'],
      triggerStatus: ['保存：{0}', 'Preference: {0}'],
      triggerLimit: ['首步沿用入口档位，同一步重试不重判；后续判断下一步生效。', 'The first step keeps the entry level and retries of the same step are not re-decided; later decisions take effect on the next step.'],
      turnHint: ['任务入口选档，后续步骤沿用入口档位。', 'Choose at task entry and keep the entry level for subsequent steps.'],
      stepHint: ['每步为下一步评估档位；使用判断模型会增加等待时间和费用。', 'Evaluate the level for the next step on each step. A judge model adds latency and cost.'],
      adaptiveHint: ['每步看本地信号，有变化才重判，下一步生效。', 'Check local signals at each step and re-decide only when they change; the new level takes effect on the next step.'],
      helpRemove: ['下一步需要确认删除。默认方案不能删除。', 'Ask for confirmation before deleting this preset. The default cannot be deleted.'],
      helpConfirm: ['从草稿中删除这个方案并切回默认方案。保存前可放弃草稿撤销。', 'Remove this preset and switch to the default. Discard the draft to undo before saving.'],
      helpCancel: ['取消删除并保留当前方案。', 'Cancel deletion and keep this preset.'],
      helpRefresh: ['重新读取可用的供应商、模型和强度档位，不保存或清空草稿。', 'Refresh providers, models and effort levels without saving or clearing the draft.'],
      helpPolicy: ['只读专家使用 MCP 服务须同时满足此处可信、角色允许和宿主授权。不授予网页访问权。', 'For read-only roles, MCP requires trust, role approval and host permission. This does not enable web access.'],
      policyScope: ['只读专家使用 MCP 前，服务需在此登记并获角色允许；议员席位与独立合成器也须先在此登记，再按各自的外部工具范围筛选。', 'Read-only specialists need a trusted MCP service and role approval; council seats and the independent synthesizer also need trust here, then follow their own external-tool range.'],
      helpTrusted: ['每行只填一个已核实为只读的服务 ID。这不是角色的服务允许列表。', 'Enter one verified read-only service ID per line. This is separate from the role’s allow list.'],
      helpSave: ['仅保存改动，下次相关操作生效。不改变已准备或发出的请求，也不影响已开始的会议。', 'Save for the next operation. Prepared or sent requests and ongoing meetings stay unchanged.'],
      helpSaveClean: ['请先更改设置。保存后从下次相关操作生效，不改变已准备或发出的请求和已开始的会议。', 'Change a setting before saving for the next operation. Existing requests and meetings stay unchanged.'],
      helpSaveInvalid: ['请先解决标出的设置问题，再保存草稿。', 'Resolve the reported setting issue before saving the draft.'],
      helpDiscard: ['放弃所有方案及共享设置的未保存更改，恢复主机上的最新设置。', 'Discard all unsaved changes across presets and shared settings and return to the latest host settings.'],
      dispatch: ['启用角色不会自动派发。满员只推迟受阻任务。无匹配角色时，指定委派、已有归属、专属职责或积极档尚需先委派的任务应说明阻塞，不得凑任务解锁；其余获准且符合策略的执行任务可自办。新派写角色或含写阶段的流水线须指定具体文件或目录，范围用于协调，不代替授权。仅跑测试、复现或执行验证时不改文件，失败也报告并停止。混合任务按依赖推进，同一文件不并写；终验通过后，仅 Designer 可按授权提交。', 'Enabling a role never starts delegation. Capacity limits defer only blocked tasks. With no matching role, state the blocker when delegation or a role is specified, ownership exists, the duty is exclusive, or aggressive mode still requires delegation first; never invent tasks to unlock self-work. Other authorized execution allowed by permissions and strategy may be self-handled. New write-role delegations or pipelines with a write stage need a specific file or directory scope; scope coordinates and does not replace authorization. When only running tests, reproducing or validating, do not edit files; report and stop even on failure. Advance mixed work by dependency and never write the same file concurrently; after final verification, only Designer may commit as authorized.'],
      roleExplorer: ['快速阅读、代码检索与长上下文：定位代码、定义与跨文件调用，查阅本地资料、日志和前端状态逻辑，复杂诊断交 Oracle；只读权限同议员席位；速度与成本优先', 'Fast reading, code search and long context: locate code, definitions and cross-file callers; read local materials, logs and frontend state logic; hand complex diagnosis to Oracle; same read-only permissions as a councillor seat; speed and cost first'],
      roleOracle: ['深度推理、架构分析与复杂代码理解：基于已有证据诊断复杂并发与前端状态逻辑，分析架构取舍、风险与反复失败的原因；能力优先', 'Deep reasoning, architecture analysis and complex code understanding: diagnose complex concurrency and frontend state logic from gathered evidence; assess architecture trade-offs, risks and repeated failures; capability first'],
      roleDesigner: ['前端开发、视觉审美与交互设计：实现并验证 UI 与组件交互，编写或运行 UI 测试，撰写独立文档，经用户逐项明确授权负责项目自身发布版本号与工作区版本控制；能力优先', 'Frontend development, visual taste and interaction design: implement and verify UI and component interactions, write or run UI tests, write independent documentation, and, only with the user’s explicit per-action authorization, own the project’s own release version numbers and workspace version control; capability first'],
      roleFixer: ['代码生成、准确执行与工具调用：落实 UI 之外的明确代码改动与业务逻辑，承担复现、非 UI 测试、第三方依赖升级与锁文件，并随代码更新注释或类型说明；性价比优先，失败再升级', 'Code generation, accurate execution and tool use: implement defined non-UI code changes and business logic; own reproduction, non-UI tests, third-party dependency upgrades and lockfiles, and update comments or type notes with the code; cost-performance first, escalate after failure'],
      roleObserver: ['多模态视觉理解与 OCR：解读截图、图表与 PDF 等视觉资料，审查界面截图的视觉呈现；不审代码或状态逻辑；视觉能力优先', 'Multimodal visual understanding and OCR: interpret screenshots, charts and PDFs; review the visual presentation of UI screenshots, not code or state logic; visual capability first'],
      roleLibrarian: ['工具调用、联网研究与资料归纳：查外部官方文档、API 与版本并提供引用；本地项目资料由主代理或 Explorer 按工作量处理；在议员席位只读权限上增加五项检索工具；性价比优先', 'Tool use, web research and source synthesis: check external official documentation, APIs and versions with citations; the main agent or Explorer handles local project materials by workload; councillor read-only permissions plus five search tools; cost-performance first'],
      helpExplorer: ['例如“谁调用了保存函数？”只读查找相关文件、定义、跨文件调用链和本地资料，梳理日志证据与前端代码状态逻辑；复杂并发或状态诊断交 Oracle。查历史、看差异亦为只读。权限同议员席位：可按既有政策使用只读 MCP、加载宿主可用的任意技能（加载技能不授予额外工具或权限），可用 slim_auto_feedback 向核实父会话反馈。适合快速阅读、代码检索与长上下文任务；模型选择速度与成本优先。', 'Who calls save()? Read files, definitions, cross-file call chains and local materials, gather log evidence and trace frontend code state logic without editing; hand complex concurrency or state diagnosis to Oracle. Reading history and diffs is also read-only. Same permissions as a councillor seat: read-only MCP under existing policy, any skill available to the host (skills grant no extra tools or permissions), and slim_auto_feedback to the verified parent session. Best for fast reading, code search and long context; choose models for speed and cost first.'],
      helpOracle: ['多次修复无效、方案难选或复杂并发/状态逻辑需要诊断时，对已有充分证据只读分析根因与风险并给出建议，不直接改动，也不重复查证。适合深度推理、架构分析与复杂代码理解；模型能力优先。', 'When fixes keep failing, designs are hard to choose, or complex concurrency/state logic needs diagnosis, give read-only advice on root causes and risks from sufficient evidence already available, without editing or repeating checks. Best for deep reasoning, architecture analysis and complex code understanding; capability first.'],
      helpDesigner: ['用于实现或修改 UI、组件交互与 UI 测试和交互检查，撰写或编辑独立文档，或按用户逐项明确授权负责项目自身发布版本号与工作区版本控制。只处理职责范围内的授权任务，不接手非 UI 复现；提交仅含指定改动，其他操作需另行授权。模型能力优先。', 'Use to implement or change UI, component interactions, UI tests and interaction checks; write or edit independent documentation; or own the project’s own release version numbers and workspace version control only as explicitly authorized by the user for each action. Handle only authorized tasks in this role; do not take over non-UI reproduction. A commit includes only the specified changes; other operations require separate authorization. Capability first.'],
      helpFixer: ['用于修改 UI 之外的代码与业务逻辑、编写或运行对应非 UI 测试，或实际复现；升级第三方依赖与更新锁文件、随代码修改注释或类型说明也归 Fixer。混合交付中，Fixer 负责非 UI 代码与执行验证，独立文档由 Designer 负责；纯分析、诊断按只读路由；仅处理获授权的职责范围内任务。项目自身发布版本号与工作区版本控制归 Designer，须经用户逐项明确授权；默认 UI 测试优先 Designer，Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试；独立文档与版本控制职责不转派。性价比优先。', 'Use for changes outside the UI, including business logic; corresponding non-UI tests; or actual reproduction. Fixer also upgrades third-party dependencies, updates lockfiles, and changes comments or type notes that accompany code. In mixed delivery, Fixer owns non-UI code and execution verification while Designer owns independent documentation; pure analysis and diagnosis follow read-only routing; handle only authorized tasks within this role. Designer owns the project’s own release version numbers and workspace version control, each requiring explicit user authorization for each action. UI tests prioritize Designer by default; when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests; independent documentation and version-control responsibilities are not reassigned. Cost-performance first.'],
      helpObserver: ['例如“图表中哪段异常？”或审查界面截图是否美观；需宿主和工具能读取该材料。这是视觉解读，不是代码或状态逻辑审查；代码与状态逻辑交 Explorer，复杂问题交 Oracle。适合多模态视觉理解与 OCR；模型视觉能力优先。', 'Spot a spike in a chart or review whether a UI screenshot looks good, when the host and tools can read the material. This is visual analysis, not code or state-logic review; Explorer handles code and state logic, with complex questions going to Oracle. Best for multimodal visual understanding and OCR; prioritize visual capability.'],
      helpLibrarian: ['只读检索外部官方资料，例如“哪个版本新增了这个 API？”给出可核对的来源。与议员席位相同的只读权限，另加五项检索工具；可按既有政策使用只读 MCP、加载宿主可用的任意技能、用 slim_auto_feedback 向核实父会话反馈。适合工具调用、联网研究与资料归纳；模型性价比优先。', 'Read-only documentation lookup of external official sources: which version added this API? Cite verifiable sources. Same read-only access as a councillor seat plus five search tools; read-only MCP under existing policy, any skill available to the host, and slim_auto_feedback to the verified parent session. Best for tool use, web research and source synthesis; cost-performance first.'],
      helpRole: ['只决定当前方案能否选用这位专家。关闭保留设置，开启不保证每次调用。', 'Make this role eligible in the current preset. Disabling keeps its settings; enabling does not force a call.'],
      roleRead: ['只读：可查文件、使用 bash、cmd 和 pwsh 终端、按既有政策使用只读 MCP、可加载宿主可用的任意技能（加载技能不授予额外工具或权限）；可用 slim_auto_feedback 向核实父会话提交 blocker、decision_needed 或 evidence 中途反馈，反馈不是结果，不代替最终答复。不可使用写入工具或运行 run_code，也不得发送普通消息、横向联系其他代理或再委派。', 'Read only: inspect files, use bash, cmd, and pwsh terminals, use read-only MCP under existing policy, and load any skill available to the host (loading a skill grants no extra tools or permissions); use slim_auto_feedback for blocker, decision_needed or evidence reports to the verified parent session. Reports are not results and never replace the final answer. No write tools or run_code, ordinary messages, lateral contact with other agents, or further delegation.'],
      roleWrite: ['可在宿主授权内写文件、运行命令，不能再委派。', 'Can write files and run commands if the host allows, but cannot delegate further.'],
      fixerTests: ['测试分工：非 UI 测试由 Fixer 负责；默认 UI 测试优先 Designer，Designer 未启用时，Fixer 可接明确指派的 UI 实现或测试。测试工作包括编写或补充回归测试、运行相关测试/检查，并报告精确命令、结果与跳过项。获准修复时才在范围内处理失败，无法解决再升级。', 'Testing split: Fixer owns non-UI tests; UI tests prioritize Designer by default; when Designer is disabled, Fixer may take explicitly assigned UI implementation or tests. Test work includes writing or extending regression tests, running the relevant checks, and reporting exact commands, results and skips. Address failures within scope only when authorized to fix; escalate unresolved issues.'],
      continueRoute: ['续派须沿用原供应商和模型。更换其中之一，请新建委派。', 'Continue with the same provider and model. Start a new delegation to switch either.'],
      retryRoute: ['最多 3 个，按顺序尝试。供应商、模型、强度和温度全部相同才算重复。取消后不重试。', 'Up to 3, tried in order. Only identical provider, model, effort and temperature settings count as duplicates. No retry after cancellation.'],
      retryRead: ['预检失败、启动被拒或只读任务执行失败时，才可能切换备选。', 'A failed preflight, rejected start or failed read-only task may use the next fallback.'],
      retryWrite: ['启动后，只有能核实全程仅查看或搜索文件时才可重试。写入、Shell、MCP 或操作不明时不自动改派。', 'After launch, only verified file reads and searches allow retry. A write, Shell, MCP or unknown action blocks automatic retry.'],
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
      helpAdd: ['最多 3 个备选，按顺序尝试，可能改由另一家供应商处理。', 'Add up to 3 fallbacks, tried in order. A retry can send the task to another provider.'],
      helpAtLimit: ['已有 3 个备选模型。先删除一个，再添加新的备选。', 'All 3 fallback slots are in use. Remove one before adding another.'],
      helpUp: ['将这个备选模型前移一位，让它在允许重试时更早被尝试。', 'Move this fallback one place earlier in the retry order.'],
      helpDeleteFallback: ['只删除这个备选，不改变主选模型和其他备选的相对顺序。', 'Remove this fallback only. Keep the primary model and the order of other fallbacks.'],
      helpTools: ['按外部 MCP 服务限制成员可加载的工具，以节省上下文，不是额外权限。选择“全部”或“自选”；自选时在下方列表每行填写一个服务 ID，留空即不使用外部服务。宿主授权和成员权限仍然生效，此处不控制网页检索或其他工具。', 'Limit which external MCP services members load to save context; this is not a permission grant. Choose All or Custom; for Custom, list one service ID per line below, or leave it empty for no external services. Host permissions and member settings still apply, and web search or other tools are unaffected.'],
      helpAll: ['不按服务过滤；仍遵循宿主授权与成员权限。', 'Do not filter by service; host permissions and member settings still apply.'],
      helpSelected: ['仅加载下方列出的外部服务；列表留空时不使用外部服务。', 'Load only the listed external services; an empty list uses no external services.'],
      helpIds: ['每行填写一个外部 MCP 服务 ID。留空禁用外部服务，不改变宿主权限。', 'One external MCP service ID per line. An empty list disables external services. Host limits still apply.'],
      helpCouncil: ['只在用户明确要求时才考虑召开。开会时固定席位、模型和合成设置，中途修改不影响本场。议会综合需要长文本理解、逻辑归纳与分歧分析，模型选择兼顾综合能力与成本。', 'Only an explicit request can start a council. Seats, models and synthesis settings are fixed at the start. Council synthesis needs long-context understanding, logical synthesis and disagreement analysis; balance overall capability and cost.'],
      helpCouncilEnable: ['允许主会话按请求召开下一场议会。仅勾选不会开会，关闭也不会中断已开始的会议。', 'Allow the next meeting on request. This switch neither starts a meeting nor stops one in progress.'],
      helpAdmissionWait: [`等候空闲名额，单位毫秒（1–${maxAdmissionWaitMs}，默认 ${defaultAdmissionWaitMs} 即 30 秒）。仅影响下一场；超时不停止已开始的席位。`, `Wait for capacity in ms (1–${maxAdmissionWaitMs}, default ${defaultAdmissionWaitMs} or 30 s). Next meeting only; a timeout never stops active seats.`],
      helpSeat: ['允许此只读席位独立分析同一问题。从已启用席位中选 2 至 5 席；各席优先选用不同模型/供应商以增加观点多样性（模型多样性优先），也可设置不同视角。', 'Make this read-only seat available. Choose 2 to 5 seats; prefer different models/providers across seats for independent analysis and viewpoint diversity (model diversity first), and give each a different perspective if useful.'],
      helpUseMain: ['主模型从首份有效报告起边等边核验；仅根（主模型）可委派：纯查证（含界面视觉审查）、分析和诊断用匹配的只读专家；获准的复现和非 UI 测试用 Fixer，UI 测试优先用 Designer。不向在评席位透露，不提前裁决或改代码。主模型负责裁决，独立合成器停用但保留设置；沿用合成时的推理强度。', 'The main model verifies from the first valid report while waiting; only the root (main model) may delegate: use a matching read-only specialist for pure checks (including UI visual review), analysis and diagnosis; use Fixer for authorized reproduction and non-UI tests; prioritize Designer for UI tests. Do not disclose to seats under review, pre-judge, or edit code. The main model decides; the independent synthesizer is off but keeps its settings; the main model uses its current effort at synthesis.'],
      helpIndependentSynthesis: ['默认方式。独立合成器只读、不可委派，可提前核对已引用报告，可能增加模型调用。不调用主模型；切换时保留此设置。', 'Default. The independent synthesizer is read-only and cannot delegate; it may check cited reports early, adding model calls. It runs without calling the main model; switching keeps these settings.'],
      helpSynthesizer: ['独立合成器可用宿主的 read、grep、glob 和插件提供的只读批量包装器 slim_auto_read 查找并核对已引用来源；宿主和模型支持时，也可读取图片、音频、视频，并加载宿主可用的任意技能（office 技能仍是读取 PDF、Office 文件的前提；加载技能不授予额外工具或权限）。它可用外部工具范围筛选可加载的外部 MCP 服务；这些服务仍须列入全局“可信只读服务”并获宿主授权，可用 slim_auto_feedback 向核实父会话提交 blocker、decision_needed 或 evidence 中途反馈（不是结果，不代替最终答复）。查找与核对仅限已引用来源，不扩大调查范围，不得横向联系其他席位。无法核实的主张标为“未核实”。输入超出模型上下文时拒绝合成，不截断意见。综合需要长文本理解、逻辑归纳与分歧分析，模型选择兼顾综合能力与成本。', 'The independent synthesizer can use the host’s read, grep, and glob tools plus the plugin-provided read-only batching wrapper slim_auto_read to find and check already-cited sources. When the host and model support it, it can also read images, audio, and video, and load any skill available to the host (the office skill is still required before reading PDF and Office files; loading a skill grants no extra tools or permissions). It uses an external-tool range to filter loadable external MCP services; those services must still be trusted under the global “Trusted read-only services” and allowed by the host; slim_auto_feedback can send blocker, decision_needed or evidence reports to the verified parent session (not a result and never a substitute for the final answer). Lookup and checking are limited to already-cited sources, with no expanded investigation and no lateral contact with other seats. Claims it cannot verify stay unverified. It rejects oversized input rather than truncating opinions. Synthesis needs long-context understanding, logical synthesis and disagreement analysis; balance overall capability and cost.'],
      councilWait: ['最大等待（分钟）', 'Maximum wait (min)'],
      councilWaitHelp: ['整场议会的等待上限（1–99999 分钟，默认 99999），从下一场起生效。到期只停止议会，不中止主会话。', 'Overall council wait limit (1–99999 minutes, default 99999), applied from the next review. Expiry stops only the council, not the main session.'],
      councilWaitError: ['最大等待时间须为 1 至 99999 之间的整数分钟。', 'Enter a whole number from 1 to 99999 minutes.'],
      helpCouncilOff: ['请先启用议会，再设置席位和合成方式。', 'Enable council first to edit seats and synthesis.'],
      timing: ['总开关控制专家委派、议会和主模型 Auto。可在模型菜单单独调整当前会话的开关与强度。保存后从下次相关操作生效。', 'This switch controls delegation, council and main-model Auto. The model menu can override the switch and effort per session. Changes apply on the next operation.'],
      scheme: ['当前方案', 'Active preset'], factory: ['默认方案', 'Default'],
      create: ['新建', 'New'], copy: ['复制', 'Duplicate'],
      remove: ['删除', 'Delete'], confirm: ['确认删除', 'Confirm deletion'], cancel: ['取消', 'Cancel'],
      roles: ['专家角色', 'Specialists'], explorer: ['探索', 'Explorer'], oracle: ['顾问', 'Oracle'],
      designer: ['设计', 'Designer'], fixer: ['实现', 'Fixer'], observer: ['观察', 'Observer'],
      librarian: ['文献检索', 'Librarian'],
      librarianHelp: ['查阅外部官方文档，核对 API 版本，查找源码示例并引用出处；本地项目资料由主代理或 Explorer 按工作量处理，依赖升级与锁文件改动归 Fixer。与议员席位相同的只读权限，并可在宿主提供时使用 web_search、web_fetch、exa_search、exa_fetch、platform_search 五项检索工具；可按既有政策使用只读 MCP、加载宿主可用的任意技能（加载技能不授予额外工具或权限），可用 slim_auto_feedback 向核实父会话报告阻塞、决策或证据。适合工具调用、联网研究与资料归纳；模型性价比优先。', 'Check external official documentation, verify API versions, find source code examples and cite sources; the main agent or Explorer handles local project materials by workload, while dependency upgrades and lockfile changes belong to Fixer. Same read-only access as a councillor seat, plus the five search tools web_search, web_fetch, exa_search, exa_fetch and platform_search when the host provides them; read-only MCP under existing policy, any skill available to the host (skills grant no extra tools or permissions), and slim_auto_feedback to report blockers, decisions or evidence to the verified parent session. Best for tool use, web research and source synthesis; cost-performance first.'],
      off: ['已停用', 'Disabled'], follow: ['跟随主模型', 'Follow parent'], fixed: ['固定模型', 'Fixed model'],
      route: ['模型来源', 'Routing'], provider: ['供应商', 'Provider'], model: ['模型', 'Model'],
      choose: ['请选择', 'Select…'], effort: ['推理强度', 'Reasoning effort'], default: ['模型默认', 'Model default'],
      inherit: ['继承主模型强度', 'Inherit parent effort'], native: ['模型原生', 'Model native'],
      fallback: ['备选', 'Fallback'], add: ['添加备选', 'Add fallback'], up: ['上移', 'Move up'],
      tools: ['外部工具范围', 'External tools'], all: ['全部', 'All'],
      selected: ['自选', 'Custom'],
      ids: ['服务 ID，每行一个', 'Service IDs, one per line'], policy: ['可信只读服务', 'Trusted read-only services'],
      policyHelp: ['只登记已核实只读的 MCP 服务。留空时所有只读角色（含议员席位与独立合成器）都无法使用 MCP，即使角色选择了“全部可用服务”。', 'List only verified read-only MCP services. An empty trust list blocks MCP for every read-only role, including council seats and the independent synthesizer, even with “All eligible services”.'],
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
      promptHint: ['提示词只补充指引，不改变权限。留空恢复默认，勿填密钥。', 'Instructions add guidance, not permissions. Leave blank for defaults. Omit secrets.'],
      promptLimit: ['附加提示词不能超过 8000 个字符。', 'Additional instructions must not exceed 8000 characters.'],
      scope: ['仅当前会话', 'This session only'],
      sessionLoading: ['正在读取会话设置…', 'Loading session settings…'],
      sessionFailed: ['无法读取当前会话设置。', 'Could not load session settings.'],
      sessionWriteUnconfirmed: ['保存结果未确认，请重新读取设置。', 'Save outcome unconfirmed. Reload session settings.'],
      toggleFailed: ['未能确认更改，请重试。', 'Could not confirm the change. Try again.'],
      schemeOff: ['关闭', 'Off'],
      schemeInvalid: ['所选方案已失效，请重新选择方案或关闭。', 'The selected preset is no longer available. Choose another preset or turn it off.'],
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
      manualHint: ['手动档按实际模型复核。在会话中手动改档会接管自动选择；重新选择 Auto 可恢复。', 'Manual levels are checked against the actual model. A manual change in a session takes over until you select Auto again.'],
      slimAutoRead: ['启用 slim_auto_read', 'Enable slim_auto_read'],
      helpSlimAutoRead: ['仅适用于本地 Native。把多项搜索与定点读取合并为一次调用，不替换原生 read / grep；总开关关闭时不可用，重新开启后恢复原选择。可调整每次调用预算、对齐宿主限制与 spill。', 'Local Native only. Combines searches and targeted reads into one call without replacing native read / grep. Unavailable while the main switch is off; your choice returns when it is on again. Budgets, host-limit alignment and spill are adjustable below.'],
      helpSlimAutoReadOff: ['请先启用 slim_auto_read，再调整预算、对齐和 spill。', 'Enable slim_auto_read first to adjust budgets, alignment and spill.'],
      slimAutoReadMaxRequests: ['请求上限', 'Max requests per call'],
      helpSlimAutoReadMaxRequests: ['每次 slim_auto_read 调用最多合并的读取或检索请求数，整数 1–8，默认 4。', 'Maximum read or search requests combined into one slim_auto_read call. Whole number 1–8, default 4.'],
      slimAutoReadMaxReadLines: ['单项行数', 'Max lines per read request'],
      helpSlimAutoReadMaxReadLines: ['slim_auto_read 中每项 read 请求的行数上限，整数 1–500，默认 80。', 'Line limit for each read request within slim_auto_read. Whole number 1–500, default 80.'],
      slimAutoReadMaxOutputBytes: ['输出字节', 'Max output bytes per call'],
      helpSlimAutoReadMaxOutputBytes: ['单次 slim_auto_read 返回内容的字节上限，整数 1024–65536，默认 8192；超出时按截断与 spill 设置处理。', 'Byte limit for one slim_auto_read result. Whole number 1024–65536, default 8192; excess output follows truncation and spill settings.'],
      slimAutoReadAlignReadLimit: ['对齐宿主 readLimit', 'Align host readLimit'],
      helpSlimAutoReadAlignReadLimit: ['默认开启。能识别宿主 read 工具的 readLimit 时，逐项收紧读取请求和补读窗口的行数；否则由宿主校验请求行数。', 'On by default. When the host read tool’s readLimit is discoverable, clamps each read request and supplemental context window to that limit. Otherwise the host validates the requested limit.'],
      slimAutoReadSpill: ['溢出存入 spill', 'Save complete result to spill'],
      helpSlimAutoReadSpill: ['默认关闭。仅当结果被截断且宿主提供 spillStore 时，把完整结果另存并返回引用；保存失败时退回内联的部分结果。', 'Off by default. Only when output is truncated and the host provides spillStore, saves the complete result and returns a reference; failures degrade to the inline partial result.'],
      slimAutoReadRequestsError: ['每次调用请求数须为 1 至 8 之间的整数。', 'Requests per call must be a whole number from 1 to 8.'],
      slimAutoReadReadLinesError: ['每项读取请求的行数须为 1 至 500 之间的整数。', 'Lines per read request must be a whole number from 1 to 500.'],
      slimAutoReadOutputBytesError: ['单次输出上限须为 1024 至 65536 之间的整数。', 'Max output bytes per call must be a whole number from 1024 to 65536.'],
      automation: ['Auto-Level', 'Auto-Level'], local: ['本地规则', 'Local rules'], judge: ['判断模型', 'Judge model'],
      taskCard: ['跨轮任务便签', 'Cross-turn task card'],
      source: ['判断来源', 'Decision method'], taskModel: ['跟随任务模型', 'Follow task model'],
      taskProvider: ['任务供应商', 'Task provider'],
      taskHint: ['请求时使用任务的供应商和模型，届时检查可用性。', 'The task provider and model are resolved and checked at request time.'],
      available: ['目录可用', 'Available in catalog'],
      autoLocal: ['本地规则不调用判断模型。', 'Local rules make no judge calls.'],
      autoModel: ['判断模型按所选判断策略调用；便签更新另计。', 'Judge calls follow the selected decision timing; card updates cost extra.'],
      autoHint: ['主模型、专家和议会选择动态 Auto 时共用此设置。本地规则可让短追问沿用本会话上一轮档位；未匹配的复杂短句、疑问句或不支持的档位回退到模型默认。', 'Dynamic Auto shares these settings across the main model, specialists and council. Local rules can reuse the previous level for short follow-ups. Unmatched complex phrases, questions and unsupported levels use the model default.'],
      judgeInput: ['判断模型接收脱敏任务摘要（最多 200 字），也可能参考便签或上一轮摘要。固定其他供应商会把判断请求发给该供应商。', 'The judge receives a redacted summary of up to 200 characters and may use a card or prior summary. A fixed provider receives the judge request.'],
      judgeFallback: ['默认等待 5000 毫秒。超时、失败或跳过判断时，按下方设置改用本地规则或模型默认档。', 'The default wait is 5000 ms. A timeout, failure or skipped decision uses local rules or the model default, as selected below.'],
      timeout: ['判断超时（毫秒）', 'Timeout (ms)'], timeoutError: ['请输入 100 至 60000 之间的整数毫秒数。', 'Enter a whole number from 100 to 60000 ms.'],
      failure: ['判断失败时', 'If judging fails'], council: ['议会', 'Council'], councilEnable: ['启用议会', 'Enable council'],
      admissionWait: ['席位等待上限（毫秒）', 'Seat wait limit (ms)'],
      admissionWaitError: [`请输入 1 至 ${maxAdmissionWaitMs} 之间的整数毫秒数。`, `Enter a whole number from 1 to ${maxAdmissionWaitMs} ms.`],
      duplicateFallback: ['同一供应商、模型、强度和温度的组合已存在。', 'Duplicate provider, model, effort and temperature settings.'],
      seatCount: ['请选择 2 至 5 个席位。', 'Choose 2 to 5 seats.'], seat: ['只读席位', 'Read-only seat'],
      councilWhen: ['仅在明确请求时召开。', 'Runs on explicit request only.'],
      meetingGate: ['须同时开启总开关与议会，不依赖普通专家。会议开始时固定本场设置。', 'Both the main switch and council must be on. Specialists are not required. Settings are fixed at the start.'],
      meeting: ['主会话按请求调用 slim_auto_council。“/council 评审方案”也是请求示例，不是保证执行的命令。', 'The main session calls slim_auto_council on request. “/council review this plan” is an example, not a guaranteed command.'],
      meetingBackground: ['原生和 PTC 都在后台运行议会。任务 ID 不是结果；可继续已授权的独立工作，否则让出本轮等待通知，不阻塞或轮询。必要时用 job_output 查结果，用 job_kill 取消。主模型模式从首份有效报告起边等边核验；独立合成器只读、不可委派。本场按主张和证据复用核验笔记，其他席位换种说法也不重复查同一引用。只查新主张、新增或矛盾证据及未核实项。通知或资源不可用时，留到最终阶段补核。', 'Native and PTC both run council reviews in the background. A job ID is not a result. Continue authorized independent work or yield for notifications without blocking or polling. Use job_output if needed and job_kill to cancel. In main-model mode, verification starts with the first valid report while waiting; the independent synthesizer is read-only and cannot delegate. Within this meeting, reuse notes by claim and evidence. Do not recheck the same citation when another seat rephrases a claim. Check only new claims, new or conflicting evidence and unverified items. If notifications or resources are unavailable, finish outstanding checks at synthesis.'],
      meetingSeats: ['默认使用全部已启用席位，也可指定其中 2 至 5 席。各席对同一问题独立作答，可使用 bash、cmd、pwsh 终端只读查找文件；可用各自的外部工具范围筛选可加载的外部 MCP 服务，服务仍须列入全局“可信只读服务”并获宿主授权，可加载宿主可用的任意技能（加载技能不授予额外工具或权限）。可用 slim_auto_feedback 向核实父会话提交 blocker、decision_needed 或 evidence 中途反馈（不是结果，不代替最终答复），不得横向联系其他席位。', 'All enabled seats participate by default, or specify 2 to 5. Each answers the same question independently with read-only file tools and the bash, cmd, and pwsh terminals; seats use an external-tool range to filter loadable external MCP services, which must still be trusted under the global “Trusted read-only services” and allowed by the host, and may load any skill available to the host (skills grant no extra tools or permissions). Use slim_auto_feedback for blocker, decision_needed or evidence reports to the verified parent session (not a result and never a substitute for the final answer); no lateral contact with other seats.'],
      meetingStop: ['等待超时、有席位未启动、结束状态无法核实或会议取消时，不合成结论。', 'If a seat times out waiting, never starts or has an unverified outcome, or the meeting is cancelled, there is no synthesis.'],
      meetingResult: ['只有一份有效意见时标明“单一意见”，不当作共识。没有有效意见则会议失败。', 'One valid opinion is a single view, not consensus. With no valid opinions, the meeting fails.'],
      meetingMode: ['各席独立作答，保留每份报告原文和席位归属。全部选定席位已启动、结束状态已核实且至少一份意见有效后，才做一次最终合成；此前不提前裁决或改代码。独立合成器只读、不可委派。主模型模式从首份有效报告起边等边核验，仅根可委派，不向在评席位透露。默认沿用独立合成器配置预核验早到报告，可能增加模型调用。它只核对已引用来源，不扩大调查或横向联系席位；工具与权限见“独立合成模型”说明。选择“主模型合成”后改由主模型审查各席原文并裁决，独立设置保留。', 'Seats work independently and keep each original report attributed to its seat. One final synthesis runs only after every selected seat has started, all outcomes are confirmed and at least one opinion is valid; do not pre-judge or edit code before then. The independent synthesizer is read-only and cannot delegate. In main-model mode the root starts verifying from the first valid report and only the root may delegate; checks are never disclosed to seats under review. By default, early checks reuse the independent synthesizer settings and may add model calls. It checks only already-cited sources, with no expanded investigation or lateral contact with other seats; tools and permissions are described under Independent synthesizer. Choose “Synthesize with the main model” to have the main model review original replies and decide instead. Saved settings are kept.'],
      synthesizerLimits: ['查找或核对失败、所需工具不可用时，相关主张标为“未核实”。加载技能不授予额外工具或权限。合成器可用 bash、cmd、pwsh 终端只读核对引用，不可运行测试、使用写入工具、LSP、发送普通消息、调用代理工具或再委派；slim_auto_feedback 仅用于向核实父会话反馈，不得横向联系其他席位。核对引用不代表执行过命令或测试。', 'If a lookup or check fails or a required tool is unavailable, the affected claims stay unverified. Loading a skill grants no extra tools or permissions. The synthesizer can use bash, cmd, and pwsh terminals for read-only citation checks, but cannot run tests, use write tools, LSP, send ordinary messages, call agent tools or delegate; slim_auto_feedback is only for reporting to the verified parent session, never for lateral contact with other seats. A citation check does not show that a command or test ran.'],
      useMain: ['由主模型合成', 'Synthesize with the main model'], synthesizer: ['独立合成模型', 'Independent synthesizer'],
      mainUsed: ['主模型沿用合成时的推理强度，不调用独立合成器。以前保存的议会专用强度会保留，但不影响后台议会。', 'The main model uses its current effort at synthesis, without calling the independent synthesizer. A previously saved main synthesis effort is retained but has no effect on background reviews.'],
      verify: ['后台任务将已确认完成的报告送至本会话。主模型模式从首份有效报告起边等边核验，仅根可委派（分工见“由主模型合成”说明）。独立合成器只读、不可委派，不能运行测试或改代码；不向在评席位透露，不提前裁决或改代码。主模型审查证据并裁决分歧与共识。', 'The background job sends confirmed reports to this session. In main-model mode the root verifies from the first valid report while waiting; only the root may delegate (see “Synthesize with the main model” for role routing). The independent synthesizer is read-only and cannot delegate, run tests, or edit code; checks are never disclosed to seats under review, and there is no pre-judging or code editing. The main model reviews evidence and decides disputed and unanimous claims.'],
      invalidId: ['请检查服务 ID。', 'Check the service IDs.'],
      loading: ['正在读取委派设置…', 'Loading delegation settings…'],
      unavailable: ['此主机未提供委派设置。请检查插件是否启用。', 'Settings unavailable. Check that this plugin is enabled.'],
      readonly: ['当前主机为只读。', 'This host is read-only.'],
      reset: ['主机连接已更新，已清除旧草稿。', 'Connection changed. Previous drafts were cleared.'],
      conflict: ['设置已在别处更新。草稿未覆盖新版本，请放弃草稿后重新编辑。', 'Settings changed elsewhere. Discard your draft and reapply changes to the new version.'],
      save: ['保存更改', 'Save changes'], discard: ['放弃草稿', 'Discard'], dirty: ['有未保存的更改', 'Unsaved changes'],
      saving: ['正在保存…', 'Saving…'], saved: ['已保存，下次相关操作生效。', 'Saved for the next operation.'],
      failed: ['未能确认保存。草稿已保留，请检查连接后重试。', 'Save not confirmed. Draft retained. Check your connection and retry.'],
      seatName: ['席位', 'Seat'], synthesis: ['议会合成', 'Council synthesis'],
      temperature: ['温度', 'Temperature'],
      temperatureDefault: ['供应商默认', 'Provider default'],
      temperatureHelp: ['留空使用供应商默认值。模型是否接受温度取决于供应商，可用下方模型测试确认。', 'Leave blank for the provider default. Use the model test to check whether the provider accepts this temperature.'],
      temperatureError: ['温度须介于 0 和 2 之间。', 'Temperature must be between 0 and 2.'],
      requestProxy: ['代理', 'Proxy'], proxyHost: ['跟随宿主网络策略', 'Host network policy'],
      proxyHostHelp: ['尚未在受测宿主上验证按成员选择网络出口；此处跟随宿主网络策略，不意味着直连。不同 DSH 版本的代理能力可能不同。', 'Per-member network routing has not been verified on the tested host. This follows the host network policy, which does not mean a direct connection. Proxy capabilities may vary across DSH versions.'],
      modelCheckTitle: ['模型可用性测试', 'Model availability check'],
      modelCheckStart: ['测试模型', 'Test models'], modelCheckCancel: ['取消测试', 'Cancel test'],
      modelCheckHelp: ['测试主模型、当前方案启用的专家、已配置的备选模型，以及启用的议会席位与合成器。包含未保存改动，不写入设置。', 'Checks the main model, enabled specialists, configured fallbacks in the active preset, and enabled council routes. Includes unsaved edits without saving them.'],
      modelCheckCostShort: ['测试当前草稿，可能产生供应商用量。', 'Tests the current draft and may incur provider usage.'],
      settingsGuide: ['说明与模型选择', 'Guidance and model selection'], settingsHelp: ['使用提示', 'Help'],
      advanced: ['高级工具', 'Advanced tools'], helpAdvanced: ['管理可信只读服务，备份当前设置，或从 JSON 备份恢复草稿。', 'Manage trusted read-only services, back up current settings, or restore a draft from a JSON backup.'],
      backup: ['备份设置', 'Back up settings'], restore: ['从 JSON 恢复', 'Restore from JSON'],
      helpBackup: ['把当前显示的完整设置（含未保存草稿）下载为 JSON，不包含会话覆盖、用量或密钥。草稿须可恢复且备份不超过 4 MiB。', 'Download the complete settings shown here (including unsaved changes) as JSON. Session overrides, usage and secrets are excluded. The draft must be restorable and the backup cannot exceed 4 MiB.'],
      helpRestore: ['选择一个不超过 4 MiB 的设置备份 JSON 来替换草稿。合法文件仍需点击“保存更改”才会生效；非法文件不会改动当前草稿或设置。', 'Choose a settings backup JSON of at most 4 MiB to replace the draft. A valid file still needs Save changes; invalid files leave the draft and settings untouched.'],
      restoreConfirm: ['恢复备份会覆盖当前未保存的草稿，是否继续？', 'Restoring will overwrite the current unsaved draft. Continue?'],
      restoreInvalid: ['无法恢复备份。请选择有效的设置备份 JSON。', 'Could not restore the backup. Choose a valid settings backup JSON.'],
      restoreTooLarge: ['设置备份超过 4 MiB，未恢复。请精简设置后重试。', 'The settings backup exceeds 4 MiB and was not restored. Reduce the settings and try again.'],
      backupTooLarge: ['设置备份超过 4 MiB，未下载。请精简设置后重试。', 'The settings backup exceeds 4 MiB and was not downloaded. Reduce the settings and try again.'],
      backupInvalid: ['当前草稿无法作为备份恢复，未下载。请修正无效字段后重试。', 'The draft cannot be restored as a backup; nothing was downloaded. Fix invalid fields and try again.'],
      restored: ['备份已载入草稿，点击“保存更改”后生效。', 'Backup loaded into the draft. Click Save changes to apply.'],
      roleFallbacks: ['备选与重试', 'Fallbacks and retries'], helpRoleFallbacks: ['配置失败后可尝试的备选模型、顺序与重试规则。', 'Fallback routes, order and retry rules when a call cannot continue.'],
      independentSynthesis: ['独立合成器', 'Independent synthesizer'],
      resetSynthesizer: ['旧合成器格式无效，替换为默认配置', 'Replace invalid legacy synthesizer with defaults'],
      helpSettingsGuide: ['查看范围、策略差异与各角色的模型选择原则。', 'Read the scope, strategy differences and model priorities for each role.'],
      modelCheckCost: ['每项配置最多两次模型可用性采样。请求可能产生用量，不使用会话内容或会话覆盖。', 'Up to two availability probes per configuration. Requests may incur usage and do not use conversation content or overrides.'],
      modelCheckRunning: ['正在测试模型…', 'Testing models…'], modelCheckCancelled: ['测试已取消。', 'Test cancelled.'],
      modelCheckFailed: ['无法完成模型测试，请检查宿主连接后再试。', 'Could not complete the model test. Check the host connection and try again.'],
      modelCheckBusy: ['宿主正在执行另一项模型测试，请待其结束。', 'The host is already running a model test. Wait for it to finish.'],
      modelCheckDeadline: ['已达到测试时间上限，以下仅为部分结果。', 'The test reached its time limit. These results are partial.'],
      modelCheckSummary: ['通过 {0} · 失败 {1} · 未测试 {2}', 'Passed {0} · Failed {1} · Not tested {2}'],
      modelCheckMain: ['主模型（DSH 默认）', 'Main model (DSH default)'],
      modelCheckModel: ['响应', 'Response'],
      modelCheckTarget: ['测试项', 'Check'], modelCheckLatency: ['平均延迟', 'Avg. latency'],
      modelCheckProvider: ['服务商', 'Provider'],
      modelCheckLatencyValue: ['{0} 毫秒', '{0} ms'], modelCheckSamples: ['{0} 次', '{0} sample(s)'],
      modelCheckLatencyHint: ['同一配置最多测试两次。延迟从发起模型请求计到完成，仅平均成功样本；只有一次成功时显示单次值。', 'Up to two requests per configuration. Latency runs from request start to completion and averages successful samples only. One successful sample is shown as-is.'],
      modelCheckPassed: ['通过', 'Passed'], modelCheckFailedStatus: ['失败', 'Failed'], modelCheckSkipped: ['未测试', 'Not tested'],
      modelCheck_localRules: ['使用本地规则，无需判断模型', 'Local rules: no judge model needed'],
      modelCheck_noEffortLevels: ['目标模型未声明推理档位，动态 Auto 使用模型默认', 'Target declares no effort levels; Dynamic Auto uses its model default'],
      modelCheck_defaultUnavailable: ['无法取得 DSH 默认模型', 'DSH default model is unavailable'],
      modelCheck_notRun: ['未发出测试请求', 'No test request was sent'],
      modelCheck_timeout: ['等待超时', 'Timed out'], modelCheck_cancelled: ['已取消', 'Cancelled'],
      modelCheck_modelUnavailable: ['模型不在供应商目录中或供应商不可用', 'Model is not in the provider catalog or the provider is unavailable'],
      modelCheck_effortUnsupported: ['目标模型不支持此推理档位', 'The target model does not support this effort'],
      modelCheck_selectionMismatch: ['宿主未采用指定的模型或档位', 'The host did not honor the requested model or effort'],
      modelCheck_requestFailed: ['请求失败，请检查凭据、额度或供应商连接', 'Request failed. Check credentials, quota, or the provider connection'],
      modelCheck_invalidReply: ['没有收到有效的模型文本响应', 'No usable model text was received'],
      modelCheck_outputBudget: ['样本用完输出额度，未能判定是否可用', 'The sample exhausted its output budget; availability was not determined'],
      modelCheck_invalidJudgement: ['判断模型未返回有效档位（未使用回退）', 'The judge did not return a valid effort (no fallback used)'],
      modelCheck_incompleteConfiguration: ['供应商或模型未填完整', 'Provider or model selection is incomplete'],
      usage: ['Token 用量', 'Token Usages'], usageTitle: ['会话 Token 用量', 'Session token usage'],
      usageRefresh: ['刷新用量', 'Refresh usage'], usageLoading: ['正在读取用量…', 'Loading usage…'],
      usageFailed: ['无法读取会话用量，请重试。', 'Could not load usage. Try again.'],
      staleAt: ['刷新失败，仍显示 {0} 的数据。', 'Refresh failed. Showing data from {0}.'],
      usageOnDemand: ['打开此页或切换会话时读取一次；之后只有点击“刷新用量”才会重新统计，不会自动更新。', 'Loaded once when this view opens or the session changes. After that, usage is recounted only when you click Refresh usage — never automatically.'],
      lastGenerated: ['上次生成 {0}', 'Last generated {0}'],
      usageUpdated: ['已刷新', 'Refreshed'], usageUnchanged: ['已刷新，数据没有变化', 'Refreshed · no changes'],
      usageDeleted: ['会话已删除，已清除此页缓存。', 'This session was deleted; cached data on this page was cleared.'],
      usageCleared: ['用量记录已清空，已清除此页缓存；刷新可读取清空后的用量。', 'Usage was cleared; cached data on this page was removed. Refresh to load usage recorded after the clear.'],
      usageNoImmediateDelete: ['宿主不支持即时清理用量统计；已删除或清空会话的记录可能保留到过期或容量回收。', 'The host does not support immediate cleanup of usage statistics; records for deleted or cleared sessions may remain until expiry or capacity eviction.'],
      localeTag: ['zh-CN', 'en-US'],
      overview: ['用量总览', 'Usage overview'],
      totals: ['执行 Token', 'Execution tokens'], rootTotals: ['主会话', 'Main session'], subagentTotals: ['子代理', 'Subagents'],
      executionNote: ['仅统计执行 Token；Auto 辅助开销另计，不含在内。', 'Execution tokens only. Auto overhead is counted separately and is not included.'],
      totalTokens: ['总 Token', 'Total tokens'], inputTokens: ['未缓存输入', 'Uncached input'], outputTokens: ['输出', 'Output'],
      calls: ['已上报调用', 'Reported calls'], callsShort: ['调用', 'Calls'],
      reasoningTokens: ['推理', 'Reasoning'], reasoningIncluded: ['已含于输出', 'Included in output'],
      reasoningNote: ['输出已包含推理，推理单独列出，不重复计入。', 'Output includes reasoning; it is listed separately and never added again.'],
      reasoningReportedCalls: ['上报推理的调用', 'Reasoning reported'],
      cacheRead: ['缓存读取', 'Cache read'], cacheWrite: ['缓存写入', 'Cache write'], cacheHit: ['缓存命中', 'Cache hits'], cacheHitRate: ['缓存命中率', 'Cache hit rate'],
      cachePartial: ['部分上报：', 'Partial: '], inputTotal: ['输入合计', 'Input total'], inputPartial: ['部分覆盖', 'Partial coverage'],
      coverageValue: ['覆盖 {0} / {1}', 'Coverage {0} / {1}'],
      cacheReadCoverage: ['读 {0} / {1}', 'Read {0} / {1}'], cacheWriteCoverage: ['写 {0} / {1}', 'Write {0} / {1}'],
      noPrompt: ['没有输入', 'No input tokens'], noCalls: ['暂无已上报调用', 'No reported calls yet'],
      usageEmpty: ['暂无已上报调用。', 'No reported calls yet.'], noMatches: ['没有匹配的分组。', 'No matching groups.'],
      dimension: ['维度', 'Dimension'], groupBy: ['用量分组', 'Group usage by'],
      byModelView: ['按模型', 'By model'], byAgentTypeView: ['按 Agent 类型', 'By agent type'], byEffortView: ['按思考强度', 'By effort'],
      usageTable: ['{0}用量表', '{0} usage table'],
      agentLegacyTitle: ['代理实例（旧版兼容）', 'Agent instances (legacy)'],
      legacyAgentNote: ['旧版用量报告没有 Agent 类型字段，以下按代理实例名称显示，不代表 Agent 类型。', 'This older report has no Agent type data. It is shown by agent instance name below, not by agent type.'],
      agentMain: ['主模型', 'Main model'], otherAgent: ['其他', 'Other'], effortUnknown: ['默认/未记录', 'Default / not recorded'],
      overviewDetails: ['全部指标与主会话 / 子代理明细', 'All metrics and session breakdown'],
      roleSourceLabel: ['角色来源', 'Role source'], roleSourceFormat: ['{0}：{1}', '{0}: {1}'],
      roleRegistered: ['创建时登记', 'Registered at creation'], roleDerived: ['按角色名推断', 'Derived from role name'], roleSourceUnknown: ['来源未知', 'Source unknown'],
      filter: ['筛选分组', 'Filter groups'], filterPlaceholder: ['搜索标签或强度', 'Search labels or effort'],
      usageHint: ['输入合计 = 未缓存输入 + 缓存读 + 缓存写；输出已含推理，推理只单列、不重复相加。命中率在缓存读写完整上报且有输入时显示完整值；缓存读写未完整上报（覆盖率不完整）时，以 ≈ 与斜纹条显示已上报部分的近似值，未上报部分不计入。没有输入或没有可用上报时显示 —，不按 0 计。筛选只改变显示，总量不变。', 'Input total = uncached input + cache read + cache write. Output includes reasoning; reasoning is listed separately and never added again. Hit rate is a complete value when cache reads and writes are fully reported and input is present. When cache reads or writes are not fully reported (incomplete coverage), ≈ and a striped fill show an estimate of the reported part; unreported calls are not counted. No input or no usable report shows —, never 0. Filters change what is shown, never the totals.'],
      cacheHitRateNote: ['完整值需要缓存读写均完整上报且有输入。缓存读写未完整上报（覆盖率不完整）时显示 ≈ 与斜纹近似值，未上报部分不计入。没有输入或没有可估算的上报时显示 —，不按 0 计。悬停可查看缓存读 / 写覆盖。', 'A complete value needs fully reported cache reads and writes with input present. When cache reads or writes are not fully reported (incomplete coverage), ≈ and stripes mark an estimate; unreported calls are not counted. No input or no usable report shows —, never 0. Hover for cache read / write coverage.'],
      partialShort: ['*', '*'],
      inputPartialTitle: ['部分覆盖：并非每次调用都上报了未缓存输入、缓存读和缓存写。', 'Partial coverage: not every call reported uncached input, cache read, and cache write.'],
      cacheReadCoverageTitle: ['缓存读覆盖：{0} / {1} 次调用。', 'Cache read coverage: {0} / {1} calls.'],
      cacheWriteCoverageTitle: ['缓存写覆盖：{0} / {1} 次调用。', 'Cache write coverage: {0} / {1} calls.'],
      reasoningCoverageTitle: ['推理上报覆盖：{0} / {1} 次调用。', 'Reasoning reported coverage: {0} / {1} calls.'],
      ratePartialHint: ['已上报部分值 · 读 {0} / {1} · 写 {2} / {3}', 'Reported partial value · Read {0} / {1} · Write {2} / {3}'],
      rateValueFull: ['{0}，完整值；缓存读 {1} / {2}，缓存写 {3} / {4}。', '{0}, complete value; cache read {1} / {2}, cache write {3} / {4}.'],
      rateValuePartial: ['约 {0}，已上报部分值；缓存读 {1} / {2}，缓存写 {3} / {4}；缺缓存读的调用不纳入；未上报的缓存写不进分母，仅供参考。', 'Approximately {0}, reported partial value; cache read {1} / {2}, cache write {3} / {4}; calls without cache reads are excluded and unreported writes are not in the denominator.'],
      rateValueMissing: ['暂无命中率，不按 0 计；缓存读 {0} / {1}，缓存写 {2} / {3}。', 'Hit rate unavailable, not counted as zero; cache read {0} / {1}, cache write {2} / {3}.'],
      rateValueNoPrompt: ['没有输入 Token，无法计算命中率；缓存读 {0} / {1}，缓存写 {2} / {3}。', 'No input tokens, so the hit rate cannot be calculated; cache read {0} / {1}, cache write {2} / {3}.'],
      judges: ['独立判断调用', 'Separate judge calls'], judgeNote: ['单独列出，不计入会话总用量。', 'Listed separately; not included in session totals.'],
      moreHelp: ['说明', 'Help'], autoDetail: ['用量明细', 'Token details'],
      autoModelDefault: ['模型默认', 'Model default'],
      autoBounded: ['仅当前运行：只显示本插件挂载期间观察到的 Auto 记录；不补算更早历史。', 'Live-only: shows only Auto observations from this plugin mount; earlier history is not reconstructed.'],
      autoIncomplete: ['部分 Auto 观察不完整或缺失，以下仅为已记录部分，不代表完整计数。', 'Some Auto observations are incomplete or missing; the figures below cover recorded data only, not complete counts.'],
      autoReportMemory: ['Auto 记录仅保存在内存中，不写入持久历史；仅显示当前进程的记录。', 'Auto records are memory-only and not persisted; only this process’s records are shown.'],
      autoReportUnavailable: ['Auto 持久历史不可用，无法确认记录完整性；以下仅为已观察部分。', 'Auto persisted history is unavailable, so completeness cannot be confirmed; the figures below are only what was observed.'],
      autoTruncated: ['已达到保留上限；部分记录未计入。', 'The retention limit was reached; some records are not counted.'],
      autoNoStats: ['无法读取 Auto-Level 建议汇总。', 'Auto-Level suggestion summary is unavailable.'],
      autoAuxiliary: ['Auto 辅助开销', 'Auto overhead'],
      autoJudge: ['选档判断', 'Effort judgement'], autoTaskCard: ['任务便签', 'Task card'],
      autoAuxCalls: ['调用次数', 'Calls'], autoAuxPending: ['用量待确认', 'Usage pending'],
      autoSummaryTitle: ['Auto-Level 建议汇总', 'Auto-Level summary'],
      autoSummaryScope: ['当前会话树 · 保留期内可用数据', 'Current session tree · data retained within limits'],
      autoSummaryScopeLegacy: ['旧版报表口径 · 非完整会话树，历史计数口径不同', 'Legacy report scope · not a complete session tree; historical counts differ'],
      autoSummaryTotal: ['建议', 'Suggestions'], autoSummaryLocal: ['本地规则', 'Local rules'], autoSummaryModel: ['判断模型', 'Model judgement'],
      autoSummarySource: ['来源', 'Source'], autoSummaryLevel: ['建议档位', 'Suggested level'],
      autoSummaryCount: ['次数', 'Count'], autoSummaryLastAt: ['最后建议时间（本地）', 'Last suggested (local)'],
      autoSummaryNote: ['建议档位不代表执行模型的实际请求档位。', 'Suggested levels are not the levels actually requested by the execution model.'],
      autoSummaryUnknown: ['当前没有可用的建议汇总，无法确认建议次数。', 'No suggestion summary is available, so suggestion counts are unknown.'],
      autoSummaryEmpty: ['保留期内没有 Auto-Level 建议记录。', 'No Auto-Level suggestions were recorded in the retained data.'],
      autoSummaryPartial: ['部分保留：以下计数可能不完整。', 'Partially retained: the counts below may be incomplete.'],
      autoSummaryPartialBadge: ['部分', 'Partial'],
      autoAuxCategory: ['类别', 'Category'],
      autoSummaryInvalid: ['部分汇总记录格式无效，已忽略；计数不完整。', 'Some summary entries were invalid and were ignored; counts are incomplete.'],
      autoSummaryLimited: ['受覆盖范围限制，无法确认是否存在建议记录。', 'Coverage limits mean it cannot be confirmed whether suggestions were recorded.'],
      autoSummaryLegacyCounts: ['历史计数沿用旧口径，可能包含沿用与缓存复用，不能与新的建议次数直接比较。', 'Historical counts follow the older method and may include reused or cached decisions; they are not directly comparable with current suggestion counts.'],
      autoSummaryLegacyBadge: ['旧口径', 'Legacy counts'],
      autoAuxExcluded: ['未计入执行 Token', 'Not included in execution tokens'],
      autoAuxTokens: ['已上报 Token', 'Reported tokens'], autoAuxAverage: ['平均耗时', 'Average duration'], autoAuxTiming: ['计时样本', 'Timing samples'],
      autoAuxPartial: ['部分已上报', 'Partially reported'],
      autoAuxCallsHint: ['含已上报、未上报与待确认调用。', 'Includes reported, unreported and pending calls.'],
      autoAuxTimingHint: ['有效计时次数 / 已记录调用次数（已上报 + 未上报 + 待确认）。', 'Valid timing samples / recorded calls (reported + unreported + pending).'],
      autoRootAverage: ['本会话选档模型平均耗时', "This session's effort judgement average"],
      autoRootScope: ['仅当前会话', 'Current session only'],
      autoTreeTitle: ['类别（含子会话）', 'Category (including subagents)'], autoMergedTitle: ['按类别', 'By category'],
      autoLegacyTreeTitle: ['类别（旧版含子会话）', 'Category (legacy; includes subagents)'],
      autoMs: ['{0} ms', '{0} ms'],
      autoTimingFull: ['{0}（{1} 次计时）', '{0} ({1} timed)'],
      autoTimingPartial: ['{0} · {1}/{2} 次有计时', '{0} · {1}/{2} timed'],
      autoTimingNone: ['无有效计时样本', 'No valid timing samples'],
      autoTimingUnknown: ['旧记录没有计时数据', 'No timing data in older records'],
      autoTimingInvalid: ['计时数据无效，已忽略', 'Timing data is invalid and was ignored'],
      autoAuxLegacyRoot: ['旧版报表的类别合计含已发现的子会话，无法单列本会话，也可能未包含全部子会话；历史计数口径与当前不同。', 'Legacy category totals include discovered subagents, cannot isolate this session, and may not include every subagent; historical counts differ from current totals.'],
      autoAuxNotRecorded: ['未记录', 'Not recorded'],
      autoUnreconciled: ['未核对记录 {0} 条，未计入。', '{0} records were not reconciled and are not included.'],
      autoAuxIncomplete: ['部分辅助开销记录不完整或缺失；以下仅为已记录部分，不代表完整计数。', 'Some auxiliary overhead records are incomplete or missing; figures below cover recorded data only, not complete counts.'],
      autoAuxTruncated: ['辅助开销历史已达到保留上限；部分记录未计入。', 'Auxiliary overhead history reached its retention limit; some records are not counted.'],
      autoHistory: ['旧版或升级前缺失的历史不可追溯，不按零计。', 'Missing history from before this tracking was available cannot be reconstructed and is not counted as zero.'],
      autoMemory: ['持久化不可用；仅显示当前插件进程中的记录。', 'Persistent storage is unavailable; showing this plugin process’s records only.'],
      autoUnavailable: ['无法确认持久化记录是否完整。', 'The completeness of persisted records could not be confirmed.'],
      cacheRateSample: ['样本 {0} / {1}', 'Sample {0} / {1}'],
      cacheRateMethod: ['命中率只用同时上报未缓存输入、缓存读和缓存写的调用计算。', 'The hit rate uses only calls reporting uncached input, cache reads, and cache writes together.'],
      unreported: ['未上报', 'Not reported'], usageWarnings: ['部分记录无法统计，请以已上报的用量为准。', 'Some records could not be included. Only reported usage is shown.'],
      coverage: ['统计范围与缺报', 'Coverage and gaps'], noRange: ['未提供统计范围。', 'Coverage unavailable.'],
      rangeNote: ['仅沿已发现的会话关系统计。会话数与缺报数只涵盖可读的主会话和子代理，未发现的会话不在此列。', 'Only discovered session links are checked. Session and missing-report counts cover readable logs for the main session and its subagents.'],
      sessionCount: ['纳入会话', 'Included sessions'], subagentCount: ['其中子代理', 'Subagents'],
      activeSessionCount: ['有用量上报', 'With usage'], idleSessionCount: ['无用量上报', 'Without usage'],
      assistantWithoutUsage: ['缺少有效用量的助手消息', 'Assistant messages without usage'],
      excludedNonSubagentCount: ['排除的非子代理', 'Excluded non-subagents'],
      unattributedUsageCalls: ['无法归因的有效用量调用', 'Valid usage calls without route attribution'],
      invalidUsageCalls: ['无效用量上报', 'Invalid reported usage calls'], unreadable: ['不可读', 'Unreadable'],
      external: ['外部执行', 'External'], 'missing-log': ['缺少日志', 'Missing logs'], unavailableLogs: ['未纳入日志', 'Unavailable logs'],
      councilOnly: ['仅议会', 'Council only'], councilNote: ['仅列已确认的席位与独立合成器，用量已计入对应代理，不重复计入总量。由主模型合成时计入主会话。', 'Confirmed seats and the independent synthesizer only. Their usage is already counted under the corresponding agents, not added again. Main-model synthesis stays in the main session.'],
      councilDetails: ['议会明细', 'Council details'],
      silenceReminder: ['有子任务的静默提醒待你查看', 'A child-task silence reminder is waiting for your review'],
    }
    const dictionary = i => Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v[i]]))

    if (typeof document !== 'undefined' && !document.querySelector('style[data-plugin-css="dsh-auto-slim/settings.css"]')) {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'dsh-auto-slim')
      style.setAttribute('data-plugin-css', 'dsh-auto-slim/settings.css')
      style.textContent = `
.das{--accent:var(--dsw-alias-state-business-primary,#385be8);--line:var(--dsw-alias-border-l2,#878fa333);--muted:var(--dsw-alias-label-secondary,#6a7281);--base:var(--dsw-alias-bg-layer-2,Canvas);--soft:color-mix(in srgb,var(--accent) 8%,transparent);container-type:inline-size;color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:14px;line-height:1.5;overflow-wrap:anywhere;padding-block:8px;min-width:0}
.das *{box-sizing:border-box;min-width:0}.das :is(h2,h3,p,fieldset){margin:0}.das h2{font-size:18px;font-weight:600}.das h3{font-size:14px;font-weight:550}.das small,.das .note,.das label{font-size:12px;color:var(--muted)}
.das.stack,.das .stack{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}.das fieldset{padding:0;border:0}.das .row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.das .grow{flex:1 1 110px}.das .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(140px,100%),1fr));gap:10px}
.das.settings .roles{padding-block:12px}.das.settings .role-purpose{white-space:normal;color:var(--muted)}.das.settings .council-seat-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:start}.das.settings .role-advanced[open]>summary,.das.settings .council-seat[open]>summary{margin-bottom:6px}
.das .panel{border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--base));border:1px solid var(--dsw-alias-settings-card-stroke,var(--line));padding:14px 16px}.das .lead{background-image:linear-gradient(115deg,var(--soft),transparent 68%)}
.das :is(button,input,select,textarea){font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,CanvasText);padding:6px 10px;min-height:34px;border-radius:9px;border:1px solid var(--line);background:var(--base);max-width:100%}.das :is(input,textarea,select){display:block;width:100%;margin-top:4px}.das textarea{resize:vertical;font:12px/1.6 ui-monospace,monospace}.das :is(button,select,summary){cursor:pointer}.das :is(button,select,textarea,input):disabled{opacity:.54;cursor:not-allowed}.das :focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--accent));outline-offset:2px;scroll-margin-bottom:108px}
.das .primary{background:var(--accent);color:var(--dsw-alias-label-primary-foreground,white);border-color:transparent;padding-inline:16px}.das .quiet{border-color:transparent;background:transparent}.das .danger,.das .error{color:var(--dsw-alias-state-error-primary,#c53d37)}.das .error{font-size:13px}.das button:not(:disabled):hover{box-shadow:inset 0 0 0 1px var(--accent)}
.das .switch{display:flex;align-items:center;justify-content:space-between;gap:10px;border:0;background:transparent;padding:4px;font-size:14px}.das .switch i{padding:3px;width:38px;height:22px;border-radius:14px;background:var(--muted);flex:none}.das .switch i:after{content:'';display:block;border-radius:50%;width:16px;height:16px;background:#fff;box-shadow:0 1px 3px #0002}.das .switch[aria-checked=true] i{background:var(--accent)}.das .switch[aria-checked=true] i:after{transform:translateX(16px)}
.das .roles{padding-block:2px}.das .role+.role{border-top:1px solid var(--line)}.das .reveal{padding:10px 2px;text-align:start;display:flex;align-items:center;gap:10px}.das .reveal strong{font-weight:550}.das .reveal small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.das .badge{font:600 12px ui-monospace,monospace;background:var(--soft);color:var(--accent);padding:8px;border-radius:10px;flex:none}.das .reveal:after{content:'';width:7px;height:7px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(45deg);margin:0 6px 4px auto;flex:none}.das .reveal[aria-expanded=true]:after{transform:rotate(225deg);margin-bottom:-4px}.das .body{padding-bottom:16px}.das .backup{border-left:2px solid var(--accent);padding-left:10px}.das summary{font-size:13px;padding:4px 0}.das details[open]>summary{margin-bottom:10px}
.das footer{position:sticky;bottom:0;background:var(--base);border-top:1px solid var(--line);padding:12px 0;z-index:1}.das .meta{font:11px ui-monospace,monospace;color:var(--muted);letter-spacing:.04em}.das .full{flex-basis:100%}
.das.settings footer{padding:8px 0;gap:6px}.das.settings :is(button,select,textarea,input,summary){scroll-margin-block:8px calc(var(--das-footer,220px) + 8px)}.das.settings footer button{scroll-margin-block:8px}
.das.settings .role>.row button{scroll-margin-bottom:calc(var(--das-footer,220px) + 76px)}.das.settings .role .reveal{padding-block:12px 4px}.das.settings .role .reveal>span:nth-child(2){flex:1}.das.settings .role .purpose{font-size:13px;line-height:1.5;padding:0 0 12px 43px}.das.settings .role .body{padding-top:4px}
.das.settings summary .caption{display:block;margin:4px 0 0 16px;line-height:1.55}.das.settings .guide{display:grid;gap:5px;padding-inline-start:11px;border-inline-start:2px solid var(--line)}
.das .help{display:flex;align-items:center;gap:9px;padding:6px 10px;min-height:calc(3em + 12px);font-size:12px;line-height:1.5;border-radius:10px;background:var(--soft);color:var(--muted)}.das .help[data-active=true]{color:inherit}.das .help:before{content:'i';display:grid;place-items:center;flex:none;width:15px;height:15px;border-radius:50%;border:1px solid currentColor;font:600 12px/1 Georgia,serif;color:var(--accent)}
.das.settings .help{min-height:calc(3em + 10px);padding:5px 10px}.das.settings .settings-help-access{align-self:center}.das.settings .settings-help-access summary{color:var(--muted)}
.das .check{display:flex;align-items:center;gap:9px;min-height:36px;color:inherit;font-size:14px;cursor:pointer}.das .check input{width:17px;height:17px;min-height:0;padding:0;margin:0;accent-color:var(--accent)}.das .subsection{border-top:1px solid var(--line);padding-top:12px}.das .info{background:var(--soft);padding:10px 12px;border-radius:10px}.das .muted{color:var(--muted)}
.das.settings :is(.preset-select,.preset-rename,.delegation-strategy,.effort-controls>label){display:grid;grid-template-columns:max-content minmax(0,1fr);align-items:center;gap:8px}
.das.settings :is(.preset-select,.preset-rename,.delegation-strategy,.effort-controls>label) :is(input,select){margin-top:0;text-overflow:ellipsis}
.das.settings .delegation-strategy{flex:1 1 9rem;max-width:12rem}.das.settings .preset-rename{flex:1 1 9rem;max-width:20rem}
.das.settings .effort-controls>label{width:min(100%,20rem)}
.das :is(.council-admission-controls,.council-synthesis-controls){gap:4px 16px}.das .council-synthesis-controls{margin-top:6px}
.das.settings .grid.council-admission-controls{grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))}
.das.settings .council-admission-controls>label{display:grid;grid-template-columns:1fr 7rem;align-items:center;gap:6px}
.das.settings .slim-auto-read .grid{grid-template-columns:repeat(auto-fit,minmax(min(100%,9.5rem),1fr))}
.das.settings .slim-auto-read .grid label{display:flex;align-items:center;justify-content:space-between;gap:4px}
.das.settings .slim-auto-read .grid input{width:5.1rem;flex:none;padding-inline:6px}
.das.settings :is(.council-admission-controls,.slim-auto-read) input[type=number]{margin-top:0}
.das .request-fields{align-items:end;grid-template-columns:minmax(0,1.4fr) repeat(2,minmax(0,1fr))}.das .judge-fields{grid-template-columns:repeat(2,minmax(0,1fr))}
.das .proxy-field{font-size:12px;color:var(--muted)}.das .proxy-status{display:flex;align-items:center;min-height:34px;margin-top:4px;padding:6px 10px;border:1px solid var(--line);border-radius:9px;background:var(--base);font-size:13px}
.das .model-check-table-wrap{overflow:auto;max-block-size:22rem;border:1px solid var(--line);border-radius:10px}
.das .model-check-table{border-collapse:collapse;table-layout:fixed;width:100%;min-width:27rem;font-size:12px}
.das .model-check-table :is(th,td){padding:7px 8px;text-align:start;vertical-align:top;border-bottom:1px solid var(--line)}
.das .model-check-table thead th{position:sticky;top:0;z-index:1;background:color-mix(in srgb,var(--accent) 8%,var(--base));color:var(--muted);font-weight:600}.das .model-check-table tbody th{font-weight:550}.das .model-check-table tbody tr:last-child>*{border-bottom:0}
.das .model-route{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:1px 5px;margin:0;line-height:1.4}.das .model-route dt{color:var(--muted)}.das .model-route dd{margin:0;overflow-wrap:anywhere}
.das .model-check-table tbody tr:hover{background:var(--soft)}.das .model-check-table small{display:block;line-height:1.35;margin-top:2px}
.das .model-check-table .model-check-latency{text-align:end;font-variant-numeric:tabular-nums}.das .model-check-status{display:inline-block;padding:1px 5px;border-radius:5px;background:var(--soft)}
.das .model-check [data-check-status=passed]{color:var(--dsw-alias-state-success-primary,#258778)}.das .model-check [data-check-status=failed]{color:var(--dsw-alias-state-error-primary,#c53d37)}.das .model-check [data-check-status=skipped]{color:var(--muted)}
.das .prompt{font:inherit;font-size:13px;line-height:1.6;min-height:76px}.das.menu{padding:0;width:100%;container-type:normal}.das.menu .switch{width:100%;text-align:start;padding:7px 8px;font-size:13px}.das.menu small{display:block;line-height:1.4;margin-top:2px}.das.menu .switch:not(:disabled):hover{box-shadow:none;background:var(--dsw-alias-interactive-bg-hover,var(--soft))}.das.menu .switch:focus-visible{outline-offset:-2px}.das.menu .switch:disabled{opacity:1}.das.menu .switch:disabled i{opacity:.5}.das.menu .error{padding:0 8px 6px;font-size:12px}
.das.menu .detail{width:100%;display:flex;align-items:center;text-align:start;justify-content:space-between;gap:8px;padding:6px 8px;background:transparent;border:0}.das.menu .detail:not(:disabled):hover{box-shadow:none;background:var(--dsw-alias-interactive-bg-hover,var(--soft))}.das.menu .detail:focus-visible{outline-offset:-2px}
.das.menu .scheme-control{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;font-size:12px;color:var(--muted);white-space:nowrap}.das.menu .scheme-control select{flex:0 1 6rem;width:6rem;min-width:0;max-width:6rem;margin-top:0;font-size:13px;font-weight:400;min-height:32px;padding:5px 8px;text-overflow:ellipsis}
@container (max-width:375px){.das .panel{padding-inline:10px}.das .grid{grid-template-columns:1fr}.das footer .grow{flex-basis:100%}.das .grid button{justify-self:start}}
@media(prefers-reduced-motion:no-preference){.das .switch i:after{transition:transform .16s}.das .body{animation:das-show .18s ease-out}@keyframes das-show{from{opacity:0;transform:translateY(-3px)}}}
@media(forced-colors:active){.das .switch i{outline:1px solid ButtonText}.das .switch i:after{background:ButtonText}}
.das.settings.stack{gap:6px;padding-block:4px}
.das.settings .panel{background:var(--dsw-alias-settings-card-fill,var(--base));background-image:none;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--line));border-radius:var(--dsw-radius-xl,16px);padding:12px 14px}
.das.settings .panel.stack,.das.settings .stack{gap:6px}
.das.settings .overview-panel,.das.settings .setting-line{display:flex;align-items:center;flex-wrap:wrap;gap:5px 14px}
.das.settings .preset-fields{display:grid;gap:6px;min-width:0}
.das.settings .preset-fields>.row{gap:6px}
.das.settings .preset-fields>.preset-controls{width:100%}
.das.settings .setting-line>h3{margin:0}
.das.settings .inline-help{margin-inline-start:auto}
.das.settings .inline-help[open]{flex-basis:100%}
.das.settings .setting-line.prompt-tools{align-items:baseline}
.das.settings .inline-help>summary,.das.settings .model-check-help>summary{min-height:28px;padding-block:4px;color:var(--muted);font-size:12px}
.das.settings .setting-line>details[open]{flex-basis:100%}
.das.settings .setting-line>.note{flex:1 1 12rem}
.das.settings .setting-line .switch{gap:8px}
.das.settings .lead{background-image:none}
.das.settings h2{font-size:16px;line-height:24px;font-weight:500}
.das.settings h3{font-size:14px;line-height:22px;font-weight:500}
.das.settings small,.das.settings .note,.das.settings label{font-size:12px;line-height:18px;color:var(--muted)}
.das.settings .overview-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px 10px}
.das.settings .overview-head>div:first-child{display:flex;align-items:baseline;gap:2px 10px;flex-wrap:wrap}
.das.settings .overview-head>div:last-child{font-size:13px;color:var(--muted)}
.das.settings .overview-summary{display:block;margin-top:1px;color:var(--muted)}
.das.settings .delegation-controls{gap:6px 14px;align-items:center}
.das.settings .overview-hint{font-size:12px;line-height:18px;color:var(--muted)}
.das.settings [role=tablist]{display:flex;border-bottom:1px solid var(--line)}
.das.settings [role=tab]{flex:1 1 auto;background:none;border:0;border-bottom:2px solid transparent;border-radius:0;padding:6px 3px;color:var(--muted)}
.das.settings [role=tab][aria-selected=true]{border-color:var(--accent);color:var(--accent);font-weight:600}
.das.settings [role=tabpanel][hidden]{display:none}
.das.settings .grid{grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr));gap:6px 10px;align-items:end}
.das.settings .grid :is(select,input){margin-top:2px;text-overflow:ellipsis}
.das.settings .role .body>.setting-line{gap:4px 16px}
.das.settings .role .role-advanced{padding:0;border:0}
.das.settings .role-advanced[open]{order:1}
.das.settings .council-seat-row{padding-top:0;align-items:start}
.das.settings .council-seat>summary{display:flex;align-items:center;gap:10px;min-height:32px;padding-block:5px;white-space:nowrap}
.das.settings .council-seat>summary .caption{margin:0;overflow:hidden;text-overflow:ellipsis}
.das.settings .council-seat>summary .error{white-space:normal}
.das.settings .council-settings .seat-list{gap:0}
.das.settings .council-seat[open]{padding-bottom:6px}
.das.settings .advanced-settings>summary>.caption{display:inline;margin-inline-start:12px}
.das.settings .overview-summary{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.das.settings footer .catalog-status{display:flex;gap:6px;align-items:center}
.das.settings footer .catalog-status:has(.note:empty) .note{display:none}
.das.settings .preset-link{overflow-wrap:anywhere;color:var(--accent);text-align:start}
.das.settings .effort-settings{gap:6px}
.das.settings .auto-settings{border-top:.5px solid var(--line);padding-top:8px;margin-top:2px}
.das.settings .auto-settings[open]>summary{margin-bottom:8px}
.das.settings .guide-details{border-top:.5px solid var(--line);padding-top:8px}
.das.settings .guide{display:grid;gap:4px;padding-inline-start:10px;border-inline-start:1.5px solid var(--line)}
.das.settings :where(input:not([type=checkbox]):not([type=radio]),select){height:32px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l4,var(--line));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,var(--base));font-size:14px;line-height:22px}
.das.settings textarea{margin-top:4px;min-height:76px;padding:6px 10px;border:.5px solid var(--dsw-alias-border-l4,var(--line));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,var(--base));font-size:13px;line-height:1.55}
.das.settings textarea:not(.prompt){font-family:ui-monospace,monospace;font-size:12px;line-height:1.6}
.das.settings :where(button:not(.switch):not(.role-toggle)){min-height:34px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,var(--line));border-radius:var(--dsw-radius-md,8px);background:transparent;font-size:13px;line-height:20px}
.das.settings button.quiet{border-color:transparent;background:transparent}
.das.settings button.primary{min-height:36px;padding-inline:14px;background:var(--dsw-alias-button-primary-fill,var(--accent));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,white);font-size:14px;line-height:22px}
.das.settings .switch{min-height:30px;padding:3px 2px;font-size:13px;line-height:20px}
.das.settings .switch i{width:36px;height:20px;padding:2px;border-radius:10px}
.das.settings .switch i:after{width:16px;height:16px}
.das.settings .member-toolbar{gap:6px 10px;align-items:center}
.das.settings .member-toolbar .member-group{display:grid;grid-template-columns:max-content minmax(0,12rem);align-items:center;gap:8px}
.das.settings .member-toolbar .member-group select{margin-top:0}
.das.settings .member-toolbar>.grow{flex:1 1 auto}
.das.settings .member-tool-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:12.5px}
.das.settings .member-tool-table th{width:8.5rem;padding:4px 8px;text-align:start;vertical-align:top;color:var(--muted);font-weight:500;border-right:.5px solid var(--line);border-bottom:.5px solid var(--line);white-space:nowrap}
.das.settings .member-tool-table td{padding:4px 8px;vertical-align:top;border-bottom:.5px solid var(--line)}
.das.settings .member-tool{display:flex;align-items:flex-start;gap:7px;padding:3px 4px;border-radius:6px;color:inherit;cursor:pointer}
.das.settings .member-tool:hover{background:var(--dsw-alias-interactive-bg-hover,var(--soft))}
.das.settings .member-tool.is-disabled{cursor:not-allowed}
.das.settings .member-tool.is-disabled:hover{background:transparent}
.das.settings .member-tool input[type=checkbox]{display:block;width:15px;height:15px;min-height:0;margin:2px 0 0;padding:0;flex:none;accent-color:var(--accent)}
.das.settings .member-tool-id{font-family:ui-monospace,monospace;font-size:12px;overflow-wrap:anywhere}
.das.settings .member-tool.is-mixed .member-tool-id{font-weight:550}
@media(prefers-reduced-motion:no-preference){.das.settings .member-tool{transition:background .12s ease-out}}
@container (max-width:375px){.das.settings .member-toolbar .member-group{flex-basis:100%;grid-template-columns:max-content minmax(0,1fr)}.das.settings .member-toolbar>.grow{display:none}}
.das.settings .switch[aria-checked=true] i:after{transform:translateX(16px)}
.das.settings button:not(:disabled):hover,.das.settings summary:hover{box-shadow:none}
.das.settings :where(button:not(.switch):not(.role-toggle):not(:disabled):hover,.switch:not(:disabled):hover,.role-toggle:hover){background:var(--dsw-alias-interactive-bg-hover,var(--soft))}
.das.settings button.danger:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover,var(--soft)))}
.das.settings button.primary:not(:disabled):hover{background:var(--dsw-alias-button-primary-hover,var(--accent))}
.das.settings input[type=checkbox],.das.settings input[type=radio]{min-height:0;padding:0;margin:0;accent-color:var(--accent)}
.das.settings .check{min-height:32px;font-size:13px;line-height:20px}
.das.settings details>summary{position:relative;list-style:none;padding:5px 22px 5px 0;font-size:13px;font-weight:500;line-height:20px;cursor:pointer}
.das.settings details>summary::-webkit-details-marker{display:none}
.das.settings details>summary::after{content:'';position:absolute;top:14px;right:5px;width:7px;height:7px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(45deg);transition:transform .15s}
.das.settings details[open]>summary::after{transform:rotate(225deg)}
.das.settings details[open]>summary{margin-bottom:8px}
.das.settings details.panel>summary{padding-top:4px;padding-bottom:4px;font-size:14px;line-height:22px;font-weight:500}
.das.settings summary .caption{display:block;margin:2px 0 0;font-size:12px;font-weight:400;line-height:18px}
.das.settings .subsection,.das.settings .role-advanced{border-top:.5px solid var(--line);padding-top:8px}
.das.settings .role+.role{border-top:.5px solid var(--line)}
.das.settings .role-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:center}
.das.settings .role-toggle{display:grid;grid-template-columns:minmax(4.5rem,auto) minmax(0,1fr) 8px;gap:10px;align-items:center;width:100%;min-height:32px;padding:2px 4px;border:0;border-radius:var(--dsw-radius-md,8px);background:transparent;color:inherit;font:inherit;text-align:start}
.das.settings .role-name{font-size:14px;line-height:22px;font-weight:500;white-space:nowrap}
.das.settings .role-notes{display:grid;gap:1px;min-width:0}
.das.settings .role-notes .role-route{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:18px;color:var(--muted)}
.das.settings .role-notes .error{font-size:12px;line-height:18px;white-space:normal}
.das.settings .role-toggle .chevron{display:block;justify-self:end;width:7px;height:7px;margin-inline-end:4px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);transition:transform .15s}
.das.settings .role-toggle[aria-expanded=true] .chevron{transform:rotate(45deg)}
.das.settings .role.is-off .role-name,.das.settings .role.is-off .role-notes{color:var(--muted)}
.das.settings .role .body{padding:6px 4px 12px;border-top:.5px solid var(--line);gap:8px}
.das.settings .role .role-purpose{padding:0;font-size:12px;line-height:18px}
.das.settings .role .role-advanced>summary{font-size:13px;line-height:20px;padding-top:4px;padding-bottom:4px}
.das.settings .role .role-advanced[open]>summary{margin-bottom:6px}
.das.settings .role-advanced>div{gap:8px}
.das.settings .preset-select{flex:1 1 8rem;max-width:12rem}
.das.settings .preset-controls{gap:6px;align-items:center}
.das.settings .preset-controls button{flex:none;padding-inline:8px}
.das.settings .tool-scope{display:flex;align-items:center;gap:8px;min-width:0}
.das.settings .tool-scope>label{display:inline-flex;align-items:center;gap:8px;flex:none;white-space:nowrap}
.das.settings .tool-scope select{width:5rem;margin-top:0}
.das.settings .tool-scope-ids{display:block;flex:1 0 100%}
.das.settings .tool-scope-group{display:contents}
.das.settings .council-seat>.seat-config{gap:8px;padding-bottom:4px}
.das.settings .synthesis-mode{margin:0;padding:0;border:0;min-width:0}
.das.settings .synthesis-mode legend{float:left;padding:7px 12px 7px 0;font-size:12px;line-height:18px;color:var(--muted)}
.das.settings .synthesis-choices{display:flex;flex-wrap:wrap;gap:6px}
.das.settings .choice{display:flex;align-items:center;gap:6px;min-height:32px;padding:3px 10px;border:.5px solid var(--line);border-radius:var(--dsw-radius-md,8px);background:var(--base);font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,inherit);cursor:pointer}
.das.settings .choice:has(input:checked){border-color:var(--accent);background:var(--soft)}
.das.settings .choice:has(input:disabled){opacity:.54;cursor:not-allowed}
.das.settings .choice input{width:15px;height:15px}
.das.settings .judge-fields{grid-template-columns:repeat(auto-fit,minmax(min(100%,7rem),1fr))}
.das.settings .advanced-body{gap:12px}
.das.settings .advanced-body>.advanced-block,.das.settings .advanced-body>.settings-subsection,.das.settings .advanced-body>.panel{border-top:.5px solid var(--line);padding-top:10px}
.das.settings .advanced-body>:first-child{border-top:0;padding-top:0}
.das.settings .model-check{gap:8px}
.das.settings .advanced-settings,.das.settings .model-check{scroll-margin-block:8px calc(var(--das-footer,220px) + 8px)}
.das.settings .model-check .row{flex-wrap:wrap}
.das.settings .model-check-table-wrap{border:.5px solid var(--line);border-radius:var(--dsw-radius-md,8px)}
.das.settings footer{gap:6px;padding:8px 0 0;border-top:.5px solid var(--line)}
.das.settings footer>.help{padding:5px 10px;border:.5px solid var(--line);border-radius:8px;background:var(--soft)}
.das.settings .settings-help-access summary{font-size:12px;line-height:18px;font-weight:400}
@container (max-width:540px){
  .das.settings .model-check-table-wrap{max-block-size:none}
  .das.settings .model-check-table{display:block;min-width:0}
  .das.settings .model-check-table colgroup{display:none}
  .das.settings .model-check-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  .das.settings .model-check-table tbody,.das.settings .model-check-table tr{display:block}
  .das.settings .model-check-table tr{padding:7px 0;border-bottom:.5px solid var(--line)}
  .das.settings .model-check-table tr:last-child{border-bottom:0}
  .das.settings .model-check-table th,.das.settings .model-check-table td{display:block;width:auto;padding:2px 9px;border:0;text-align:start}
  .das.settings .model-check-table td[data-label]::before{content:attr(data-label) ' · ';color:var(--muted);font-weight:500}
  .das.settings .model-check-table .model-check-latency{text-align:start}
  .das.settings .model-check-table .model-check-row-head{padding-bottom:3px;font-size:13px;font-weight:500}
  .das.settings .model-check-table .model-check-row-head::before{content:none}
}
@container (width < 430px){
  .das.settings .panel{padding-inline:10px}
  .das.settings footer>.row{justify-content:flex-end}
  .das.settings footer .grow:empty{flex-basis:0}
  .das.settings footer .settings-help-access{margin-inline-end:auto}
  .das.settings .tab-count{display:none}
  .das.settings .trigger-options{flex-direction:column}
}
@media(prefers-reduced-motion:reduce){.das.settings details>summary::after,.das.settings .role-toggle .chevron{transition:none}}
.das.usage{box-sizing:border-box;width:100%;max-width:1200px;margin-inline:auto;padding:22px clamp(14px,3.2%,36px) 40px;gap:18px;font-variant-numeric:tabular-nums;align-content:start}
.das.usage .panel{padding:20px 22px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--line));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--base))}
.das.usage .stack{gap:14px}
.das.usage h2{font-size:20px;line-height:28px;font-weight:600;letter-spacing:-.01em}
.das.usage .usage-head{align-items:flex-start;gap:16px}.das.usage .usage-heading{flex:1 1 280px;min-width:0}.das.usage .usage-note{margin-top:6px;max-width:100ch;line-height:1.6}
.das.usage .usage-refresh{flex:none;display:inline-flex;align-items:center;gap:6px;min-height:40px;padding-inline:18px;font-weight:600;border-radius:var(--dsw-radius-lg,12px)}.das.usage .usage-refresh::before{content:'↻';display:inline-block;font-size:15px;line-height:1}
.das.usage .usage-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;margin-top:10px;min-height:20px}.das.usage .usage-time{font-size:12px;line-height:1.5;color:var(--muted)}
.das.usage .usage-state{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:1.5;color:var(--muted)}.das.usage .usage-state::before{content:'';flex:none;width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.75}.das.usage .usage-state[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#258778)}
.das.usage .usage-alert{margin-top:8px;padding:9px 12px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c53d37) 9%,transparent);line-height:1.5}
.das.usage .hero{display:grid;grid-template-columns:minmax(0,2.1fr) minmax(0,1fr) minmax(0,1fr);align-items:end;gap:18px}.das.usage .hero>div{min-width:0}.das.usage .hero small{display:block;font-size:12px;line-height:1.5;color:var(--muted)}
.das.usage .hero strong{display:block;margin-top:4px;font-size:20px;font-weight:600;line-height:1.25;letter-spacing:-.01em;overflow-wrap:anywhere}.das.usage .hero>div:first-child strong{font-size:clamp(26px,5cqi,38px);line-height:1.15;letter-spacing:-.03em}.das.usage .hero strong.muted{font-size:13px;font-weight:500;letter-spacing:normal;color:var(--muted)}
.das.usage .meter{display:flex;height:8px;gap:2px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-label-primary,CanvasText) 10%,transparent)}.das.usage .meter span{border-radius:999px;background:var(--accent);min-width:2px}.das.usage .meter span+span{background:var(--dsw-alias-state-success-primary,#258778)}
.das.usage dl.stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;margin:0}.das.usage dl.stats>div{min-width:0;padding:10px 12px 11px;border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--soft))}
.das.usage dl.stats dt{font-size:11px;line-height:1.4;color:var(--muted);letter-spacing:.01em}.das.usage dl.stats dd{margin:4px 0 0;font-size:17px;font-weight:600;line-height:1.25;letter-spacing:-.01em;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.das.usage dl.stats dd small{display:block;margin-top:2px;font-size:10.5px;font-weight:450;line-height:1.35;letter-spacing:normal;color:var(--muted)}.das.usage .cell-muted{font-size:.86em;font-weight:500;color:var(--muted)}
.das.usage .stats-empty{margin:0;padding:10px 12px;border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--soft));font-size:12.5px;line-height:1.5;color:var(--muted)}
.das.usage .cell-hint{display:block;margin-top:2px;font-size:10.5px;font-weight:450;line-height:1.35;color:var(--muted);letter-spacing:normal;white-space:normal}
.das.usage .auto-report{font-variant-numeric:tabular-nums;padding-block:12px}
.das.usage .auto-report section+section{border-top:1px solid var(--line);margin-top:4px;padding-top:8px}
.das.usage .auto-report .view-head{align-items:center;padding-block:4px}
.das.usage .auto-report section+section h3{font-size:13px}
.das.usage .auto-report h4{margin:0 0 6px;font-size:12px;font-weight:550}
.das.usage .auto-report .dim-more>summary{width:100%;flex-wrap:wrap;min-height:28px;color:var(--accent)}
.das.usage .auto-report .split-grid{margin-block:5px;gap:8px}
.das.usage .auto-report .stack{gap:4px}
.das.usage .auto-report .note{font-size:12px;line-height:1.5}
.das.usage .auto-summary-totals{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 18px;padding:8px 12px;border-radius:10px;background:var(--dsw-alias-bg-module-platform,var(--soft))}
.das.usage .auto-total{display:inline-flex;align-items:baseline;gap:6px;font-size:12px;color:var(--muted)}
.das.usage .auto-total strong{font-size:16px;font-weight:650;color:var(--dsw-alias-label-primary,CanvasText);font-variant-numeric:tabular-nums}
.das.usage .auto-badge{display:inline-block;margin-inline-start:6px;padding:0 5px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-label-primary,CanvasText) 8%,transparent);font-size:10px;color:var(--muted)}
.das.usage .auto-table{width:100%;border-collapse:collapse;font-size:13px;line-height:1.5}
.das.usage .auto-table th,.das.usage .auto-table td{padding:7px 10px;text-align:start;vertical-align:middle}
.das.usage .auto-table thead th{font-size:11px;font-weight:550;line-height:1.35;color:var(--muted);letter-spacing:.01em;white-space:nowrap;border-bottom:1px solid var(--line)}
.das.usage .auto-table tbody tr+tr>*{border-top:1px solid var(--line)}
.das.usage .auto-table tbody th{font-weight:600}
.das.usage .auto-table .num{text-align:end;white-space:nowrap;font-variant-numeric:tabular-nums}
.das.usage .auto-table .cell-hint{display:block;margin-top:2px;font-size:10.5px;font-weight:450;line-height:1.35;color:var(--muted);white-space:normal}
.das.usage .auto-table time{font-variant-numeric:tabular-nums}
.das.usage .auto-root-metric{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px}
.das.usage .auto-root-label{display:inline-flex;align-items:baseline;gap:6px;font-size:12px;color:var(--muted)}
.das.usage .auto-root-label small{font-size:10.5px}
.das.usage .auto-root-metric strong{font-size:17px;font-weight:650;font-variant-numeric:tabular-nums}
.das.usage .auto-timing-hint{font-size:11px;color:var(--muted)}
.das.usage .auto-subhead{display:flex;align-items:baseline;gap:8px}
.das.usage .rate-meter{display:inline-flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;vertical-align:middle}
.das.usage .rate-track{display:block;flex:none;width:64px;height:8px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-label-primary,CanvasText) 10%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,CanvasText) 8%,transparent)}
.das.usage .rate-fill{display:block;height:100%;border-radius:inherit;background:var(--accent)}
.das.usage .rate-meter[data-state=partial] .rate-fill{background:repeating-linear-gradient(135deg,var(--accent) 0 3px,transparent 3px 7px)}
.das.usage .rate-value{font-weight:600;line-height:1.45;letter-spacing:-.01em;white-space:nowrap}
.das.usage .rate-value.cell-muted{font-size:.86em;font-weight:500;letter-spacing:normal}
.das.usage dl.stats .rate-meter{display:flex;justify-content:flex-start;width:100%;gap:7px}
.das.usage dl.stats .rate-track{flex:1 1 76px;width:auto;min-width:56px;max-width:240px}
.das.usage dl.stats .rate-value{font-size:17px;line-height:1.25;letter-spacing:-.01em}
.das.usage dl.stats .rate-value.cell-muted{font-size:17px;font-weight:600}
.das.usage details>summary{list-style:none}.das.usage summary::-webkit-details-marker{display:none}
.das.usage .dim-more>summary{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:4px 2px;border-radius:6px;font-size:12px;font-weight:500;line-height:1.4;color:var(--muted);cursor:pointer}
.das.usage .dim-more>summary::before{content:'';flex:none;width:6px;height:6px;margin-inline:4px 3px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
.das.usage .dim-more[open]>summary::before{transform:rotate(45deg);margin-bottom:3px}.das.usage .dim-more[open]>summary{margin-bottom:2px}.das.usage .dim-more>summary:hover{color:var(--accent)}.das.usage .overview-more{margin-top:0}
.das.usage dl.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(124px,100%),1fr));gap:10px 16px;margin:4px 0 0;padding:12px 14px;border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--soft))}
.das.usage dl.metrics dt{font-size:11px;line-height:1.4;color:var(--muted)}.das.usage dl.metrics dd{margin:3px 0 0;font-size:13px;font-weight:500;line-height:1.45;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.das.usage dl.metrics dd small{display:inline;margin-inline-start:2px;font-size:11px;font-weight:400;color:var(--muted)}
.das.usage .split-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin-top:14px}.das.usage .split-grid h4{margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:.01em;color:var(--muted)}
.das.usage .coverage{padding-top:12px;border-top:1px solid var(--line)}.das.usage .coverage>details>summary{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;min-height:32px;padding:4px 0;border-radius:6px;cursor:pointer}.das.usage .coverage>details>summary strong{font-size:13px;font-weight:600}.das.usage .coverage>details>summary small{display:inline;font-size:11.5px;margin:0}
.das.usage .coverage dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(112px,100%),1fr));gap:10px 12px;margin:0}.das.usage .coverage dt{font-size:11px;line-height:1.35;color:var(--muted)}.das.usage .coverage dd{margin:2px 0 0;font-size:13px;font-weight:550;line-height:1.4;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.das.usage .gap{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:6px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform,var(--soft));font-size:13px}
.das.usage .dimension-panel{gap:12px}.das.usage .dimension-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.das.usage .segment{display:flex;flex:1 1 280px;flex-wrap:wrap;gap:2px;min-width:0;padding:3px;border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--soft))}
.das.usage .segment button{flex:1 1 auto;min-width:0;min-height:34px;padding:6px 10px;border:0;border-radius:9px;background:transparent;color:var(--muted);font-size:12.5px;font-weight:550;line-height:1.25;white-space:normal}
.das.usage .segment button:not(:disabled):hover{box-shadow:none;color:var(--dsw-alias-label-primary,CanvasText);background:var(--dsw-alias-interactive-bg-hover,var(--soft))}
.das.usage .segment button[aria-pressed=true]{background:var(--base);color:var(--accent);font-weight:650;box-shadow:0 1px 2px #00000014,inset 0 0 0 1px var(--line)}
.das.usage .dimension-search{flex:1 1 200px;min-width:0;margin:0;min-height:38px;padding-inline:12px;border-radius:10px;background:var(--base)}.das.usage .dimension-search::placeholder{color:var(--muted);opacity:.85}
.das.usage .council-filter{display:grid;gap:4px}.das.usage .council-filter .check{min-height:32px;font-size:13px}.das.usage .council-filter .note{line-height:1.5}
.das.usage .view-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 12px}.das.usage .view-head h3{font-size:15px;line-height:22px;font-weight:600;letter-spacing:-.01em}.das.usage .view-head small{font-size:12px;line-height:1.5;color:var(--muted)}
.das.usage .legacy-note{padding:9px 12px;border-radius:10px;background:var(--dsw-alias-bg-module-platform,var(--soft));font-size:12px;line-height:1.5;color:var(--muted)}
.das.usage .empty-note{padding:12px 14px;border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--soft));font-size:13px;line-height:1.5;color:var(--muted)}
.das.usage .table-scroll{overflow-x:auto;overscroll-behavior-x:contain;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--line));border-radius:12px;background:var(--base);-webkit-overflow-scrolling:touch}
.das.usage .dim-table{width:100%;min-width:780px;border-collapse:collapse;font-size:13px;line-height:1.5;font-variant-numeric:tabular-nums}
.das.usage .dim-table thead th{padding:8px 7px;text-align:start;vertical-align:bottom;font-size:11px;font-weight:550;line-height:1.3;color:var(--muted);letter-spacing:.01em;white-space:nowrap;background:linear-gradient(var(--dsw-alias-bg-module-platform,var(--soft)),var(--dsw-alias-bg-module-platform,var(--soft))),var(--base)}
.das.usage .dim-table thead th small{display:block;margin-top:2px;font-size:10px;font-weight:450;color:var(--muted);opacity:.9}
.das.usage .dim-table thead .group-col{z-index:3;background:linear-gradient(var(--dsw-alias-bg-module-platform,var(--soft)),var(--dsw-alias-bg-module-platform,var(--soft))),var(--base)}
.das.usage .dim-table th,.das.usage .dim-table td{padding:8px 7px;vertical-align:middle;text-align:start}
.das.usage .dim-table tbody tr+tr>*{border-top:1px solid var(--line)}.das.usage .dim-table tbody+tbody tr:first-child>*{border-top:1px solid var(--line)}
.das.usage .dim-table .group-col{position:sticky;inset-inline-start:0;z-index:1;min-width:200px;max-width:260px;background:var(--base)}
.das.usage .dim-table .num{text-align:end;white-space:nowrap}.das.usage .dim-table td.num{font-weight:550}.das.usage .dim-table .cell-value{display:inline-block}
.das.usage .cell-mark{display:inline-block;margin-inline-start:2px;padding:0;font-size:11px;font-weight:600;line-height:1.35;letter-spacing:.01em;color:var(--muted);vertical-align:middle;white-space:nowrap;cursor:help}.das.usage .dim-table .row-empty-cell{padding-block:12px;font-size:12px;color:var(--muted);white-space:normal}
.das.usage .row-toggle{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-height:26px;margin-inline-start:-4px;padding:3px 7px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-weight:600;line-height:1.35;text-align:start}
.das.usage .row-toggle:not(:disabled):hover{box-shadow:none;color:var(--accent);background:linear-gradient(var(--dsw-alias-interactive-bg-hover,var(--soft)),var(--dsw-alias-interactive-bg-hover,var(--soft))),var(--base)}
.das.usage .row-chevron{flex:none;width:6px;height:6px;margin:0 3px 0 2px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);color:var(--muted)}.das.usage .row-toggle[aria-expanded=true] .row-chevron{transform:rotate(45deg)}
.das.usage .row-heading{display:flex;flex-wrap:wrap;align-items:center;gap:2px 6px;min-width:0}.das.usage .row-heading>.row-toggle{min-width:0}.das.usage .row-title{font-weight:600;line-height:1.45;overflow-wrap:anywhere}.das.usage .row-meta{display:inline-flex;align-items:center;max-width:100%;padding:0 5px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-label-primary,CanvasText) 6%,transparent);font-size:10px;font-weight:450;line-height:1.55;color:var(--muted);letter-spacing:normal;overflow-wrap:anywhere}
.das.usage .dim-table .effort-row>*{background:linear-gradient(90deg,color-mix(in srgb,var(--accent) 7%,var(--base)),var(--base) 72%)}
.das.usage .dim-table .effort-row .group-col::before{content:'';position:absolute;inset-inline-start:17px;top:0;bottom:50%;width:7px;border-inline-start:1px solid var(--line);border-block-end:1px solid var(--line);border-end-start-radius:4px}
.das.usage .dim-table .effort-row th{padding-inline-start:34px;font-weight:500}.das.usage .dim-table .effort-row .row-title{font-weight:550}
.das.usage .judges-panel{gap:10px}
@container (max-width:760px){.das.usage dl.stats{grid-template-columns:repeat(4,minmax(0,1fr))}.das.usage dl.stats>[data-stat=cacheHitRate]{grid-column:span 2}}
@container (max-width:640px){.das.usage .panel{padding:16px 14px}.das.usage .hero{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.das.usage .hero>div:first-child{grid-column:1/-1}.das.usage .split-grid{grid-template-columns:minmax(0,1fr)}.das.usage dl.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container (max-width:375px){.das.usage .panel{padding:14px 12px}.das.usage .dimension-toolbar{gap:6px}.das.usage .segment{flex-basis:100%}.das.usage .dimension-search{flex-basis:100%}.das.usage .usage-refresh{flex-basis:100%;justify-content:center}.das.usage .hero{gap:10px}}
@media(prefers-reduced-motion:no-preference){.das.usage .usage-refresh[aria-busy=true]::before{animation:das-usage-spin .9s linear infinite}.das.usage .rate-fill{transition:width .18s ease}.das.usage .row-chevron,.das.usage .dim-more>summary::before{transition:transform .15s ease}@keyframes das-usage-spin{to{transform:rotate(360deg)}}}
@media(prefers-reduced-motion:reduce){.das.usage .usage-refresh::before{animation:none;transition:none}.das.usage .rate-fill{transition:none}.das.usage .row-chevron,.das.usage .dim-more>summary::before{transition:none}}
@media(forced-colors:active){.das.usage .rate-track{outline:1px solid CanvasText;box-shadow:none}.das.usage .rate-fill{background:Highlight;forced-color-adjust:none}.das.usage .rate-meter[data-state=partial] .rate-fill{background:repeating-linear-gradient(135deg,Highlight 0 3px,Canvas 3px 7px)}}
.das-silence{display:inline-flex;align-items:center;box-sizing:border-box;gap:6px;min-width:0;max-width:100%;margin:0;padding:1px 8px;color:var(--dsw-alias-label-secondary);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));overflow-wrap:anywhere;text-align:center}
.das-silence::before{content:'';flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}
`
      document.head.appendChild(style)
    }

    const list = value => Array.isArray(value) ? value : []
    const schemeOf = config => config.schemes.find(s => s.id === config.activeScheme)
    const title = (s, t) => s.name || (s.id === 'default' ? t('factory') : s.id)

    // BEGIN GENERATED settings-draft (node scripts/build-client.mjs)
    function validateMemberPermissions(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('memberPermissions must be an object')
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== null) {
        const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
        if (Object.getPrototypeOf(proto) !== null || ctor?.name !== 'Object' || ctor.prototype !== proto) {
          throw new TypeError('memberPermissions must be a plain object')
        }
      }

      const safePart = part => part && !/[\s:#\x00-\x1f\x7f]/.test(part)
        && part !== 'prototype' && !Object.hasOwn(Object.prototype, part)
      const isPlainObject = item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false
        const itemProto = Object.getPrototypeOf(item)
        if (itemProto === null) return true
        const ctor = Object.getOwnPropertyDescriptor(itemProto, 'constructor')?.value
        return Object.getPrototypeOf(itemProto) === null && ctor?.name === 'Object' && ctor.prototype === itemProto
      }
      function validTool(id) {
        if (typeof id !== 'string') return false
        const plugin = /^plugin:([^:#]+)#([^:#]+)$/.exec(id)
        if (plugin && !safePart(plugin[1])) return false
        let name = plugin?.[2] ?? id
        if (!safePart(name)) return false
        // Forced-denied ids are accepted structurally so old configs can be loaded and safely stripped on normalize/save.
        if (isForcedDeniedMemberTool(id)) return true
        if (/^mcp__/i.test(name)) {
          const parts = name.split('__')
          if (parts.length !== 3 || name.includes('___') || !safePart(parts[1]) || !safePart(parts[2])) return false
          name = parts[2]
        }
        return !/^(run_code$|slim_auto)/i.test(name)
      }

      for (const group of Reflect.ownKeys(value)) {
        if (!['readOnly', 'librarian', 'designer', 'fixer'].includes(group)) {
          throw new TypeError('Unknown memberPermissions group')
        }
        const selection = value[group]
        if (selection === undefined) continue
        if (!Array.isArray(selection) && !isPlainObject(selection)) {
          throw new TypeError(`memberPermissions.${group} must be an array or an allow/deny object`)
        }
        if (Array.isArray(selection)) {
          for (const id of selection) {
            if (!validTool(id)) throw new TypeError(`Invalid tool identifier in memberPermissions.${group}`)
          }
          continue
        }
        for (const key of Reflect.ownKeys(selection)) {
          if (key !== 'allow' && key !== 'deny') {
            throw new TypeError(`Unknown key in memberPermissions.${group}`)
          }
          const ids = selection[key]
          if (!Array.isArray(ids)) throw new TypeError(`memberPermissions.${group}.${key} must be an array`)
          for (const id of ids) {
            if (!validTool(id)) throw new TypeError(`Invalid tool identifier in memberPermissions.${group}.${key}`)
          }
        }
      }
      return value
    }

    function isForcedDeniedMemberTool(id) {
      if (typeof id !== 'string' || !id) return false
      const name = id.slice(id.lastIndexOf('#') + 1).toLowerCase()
      if (name === 'slim_auto_read' || name === 'slim_auto_feedback') return false
      if (name.startsWith('slim_auto_')) return true
      return [
        'subagent_oar', 'list_subagent_models', 'list_agents', 'wait_agent', 'interrupt_agent',
        'send_message', 'session_send_message', 'orchestrator', 'slim_council',
        'ask_user_question', 'present', 'todo_write', 'create_goal', 'get_goal', 'update_goal',
      ].includes(name)
    }

    function memberPermissionAllowList(value) {
      if (Array.isArray(value)) return value
      return value && typeof value === 'object' && Array.isArray(value.allow) ? value.allow : []
    }

    function memberPermissionDenyList(value) {
      return value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.deny) ? value.deny : []
    }

    function createSettingsDraft({ roles, strategies, seats, defaultAdmissionWaitMs, councilWaitMinutes = 99999 }) {
      const list = value => Array.isArray(value) ? value : []
      const copyJson = value => JSON.parse(JSON.stringify(value))
      const fresh = () => ({ enabled: true, model: 'inherit', effort: 'default', prompt: '', fallbacks: [], externalTools: 'all' })
      const cleanIds = ids => [...new Set(ids.map(id => id.trim()).filter(Boolean))]
      const stringIds = ids => Array.isArray(ids) && ids.every(id => typeof id === 'string')
      const validScope = value => value === 'all' || stringIds(value)
      const scoped = a => validScope(a.externalTools) ? a : { ...a, externalTools: 'all' }
      const cleanScope = a => Array.isArray(a?.externalTools) ? { ...a, externalTools: cleanIds(a.externalTools) } : a
      const allowedPermissionIds = ids => ids.filter(id => !isForcedDeniedMemberTool(id))

      const work = {
        specialistsFirst: true, delegationStrategy: 'balanced', mainEffort: 'dynamic', slimAutoRead: true,
        slimAutoReadMaxRequests: 4, slimAutoReadMaxReadLines: 80, slimAutoReadMaxOutputBytes: 8192,
        slimAutoReadAlignReadLimit: true, slimAutoReadSpill: false,
      }
      const autoDefaults = { trigger: 'adaptive', mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local', taskCard: false }
      const councilDefaults = { enabled: true, admissionWaitMs: defaultAdmissionWaitMs, maxWaitMinutes: councilWaitMinutes, useMain: false, mainEffort: 'inherit' }
      const seatDefaults = { model: 'inherit', effort: 'inherit', prompt: '', externalTools: 'all' }
      const record = v => isContainer(v) && !Array.isArray(v)
      // The host parses value and base; only user preserves original overrides inside the volatile array.
      const storedSchemes = (raw, host) => Object.hasOwn(host?.user ?? {}, 'schemes') ? host.user.schemes
        : host?.base?.schemes ?? raw.schemes ?? []

      function permissionsOf(scheme) {
        if (scheme.memberPermissions === undefined) return {}
        return validateMemberPermissions(scheme.memberPermissions)
      }

      function setMemberPermissions(scheme, group, ids) {
        validateMemberPermissions({ [group]: ids === undefined ? [] : ids })
        const permissions = { ...permissionsOf(scheme) }
        for (const existing of Object.keys(permissions)) if (permissions[existing] === undefined) delete permissions[existing]
        if (ids === undefined) delete permissions[group]
        else {
          const allow = allowedPermissionIds([...new Set(ids)])
          const deny = memberPermissionDenyList(permissions[group]).filter(id => !allow.includes(id))
          permissions[group] = { allow, deny }
        }
        const next = { ...scheme }
        if (Object.keys(permissions).length) next.memberPermissions = permissions
        else delete next.memberPermissions
        return next
      }

      function completeScheme(source, raw = {}) {
        permissionsOf(source)
        const scheme = { ...source, specialists: { ...source.specialists } }
        for (const [key, fallback] of Object.entries(work)) scheme[key] = source[key] ?? raw[key] ?? fallback
        if (!strategies.includes(scheme.delegationStrategy)) scheme.delegationStrategy = work.delegationStrategy
        for (const role of roles) {
          const a = scheme.specialists[role] = scoped({ ...fresh(), ...scheme.specialists[role] })
          a.fallbacks = list(a.fallbacks).map(route => ({ effort: 'default', ...route }))
        }
        const auto = scheme.auto = { ...autoDefaults, ...raw.auto, ...source.auto }
        if (!['turn', 'step', 'adaptive'].includes(auto.trigger)) auto.trigger = autoDefaults.trigger
        if (!['model', 'local'].includes(auto.mode)) auto.mode = autoDefaults.mode
        if (!['local', 'default'].includes(auto.failure)) auto.failure = autoDefaults.failure
        const legacy = raw.council, own = source.council
        const council = scheme.council = { ...councilDefaults, ...legacy, ...own }
        council.seats = { ...legacy?.seats, ...own?.seats }
        for (const [i, id] of seats.entries()) {
          council.seats[id] = scoped({ enabled: i < 3, ...seatDefaults, ...legacy?.seats?.[id], ...own?.seats?.[id] })
        }
        if (council.synthesizer === undefined || record(council.synthesizer)) {
          council.synthesizer = scoped({ ...seatDefaults, ...(record(legacy?.synthesizer) && legacy.synthesizer), ...own?.synthesizer })
        }
        return copyJson(scheme)
      }

      function draftOf(raw, host) {
        const schemes = list(storedSchemes(raw, host)).filter(record).map(s => completeScheme(s, raw))
        if (!schemes.some(s => s.id === 'default')) schemes.unshift(completeScheme({ id: 'default', name: '' }, raw))
        return {
          enabled: raw.enabled !== false,
          activeScheme: schemes.some(s => s.id === raw.activeScheme) ? raw.activeScheme : 'default', schemes,
          externalToolPolicies: Object.keys(raw.externalToolPolicies || {}).filter(id => raw.externalToolPolicies[id] === 'read-only'),
        }
      }

      const backup = config => ({ format: 'dsh-auto-slim-settings', version: 1, config })

      function restore(value) {
        const check = ok => { if (!ok) throw new TypeError('Invalid settings backup') }
        const text = v => typeof v === 'string' && v.trim()
        const integer = (v, min, max) => v === undefined || Number.isInteger(v) && v >= min && v <= max
        function modelRef(route) {
          check(record(route) && text(route.provider) && text(route.model))
          const t = route.temperature
          check(t == null || Number.isFinite(t) && t >= 0 && t <= 2)
        }
        function assignment(a, specialist = false) {
          check(record(a))
          const { enabled = true, model = 'inherit', effort = 'default', prompt = '', externalTools = 'all', fallbacks = [] } = a
          check(typeof enabled === 'boolean' && text(effort) && typeof prompt === 'string' && prompt.length <= 8000 && validScope(externalTools))
          const seen = new Set()
          function route(ref, level) {
            modelRef(ref)
            const key = JSON.stringify([ref.provider, ref.model, level, ref.temperature])
            check(text(level) && !seen.has(key))
            seen.add(key)
          }
          if (model !== 'inherit') route(model, effort)
          if (!specialist) return
          check(Array.isArray(fallbacks) && fallbacks.length <= 3)
          for (const fallback of fallbacks) route(fallback, fallback?.effort === undefined ? 'default' : fallback.effort)
        }

        // Check the original fields before draftOf fills defaults or repairs legacy settings.
        assertJson(value, true)
        check(record(value) && value.format === 'dsh-auto-slim-settings' && value.version === 1 && record(value.config))
        const { enabled = true, activeScheme, schemes, externalToolPolicies = [] } = value.config
        check(typeof enabled === 'boolean' && stringIds(externalToolPolicies) && !cleanIds(externalToolPolicies).some(unsafeKey))
        check(Array.isArray(schemes) && !projectionIssue(value.config) && schemes.some(s => s.id === activeScheme))
        for (const s of schemes) {
          const { auto = {}, council = {} } = s
          check(!unsafeKey(s.id.trim()) && (s.mainEffort === undefined || text(s.mainEffort)) &&
            (council.mainEffort === undefined || text(council.mainEffort)))
          check([s.specialistsFirst, s.slimAutoRead, s.slimAutoReadAlignReadLimit, s.slimAutoReadSpill,
            auto.taskCard, council.enabled, council.useMain].every(v => v === undefined || typeof v === 'boolean'))
          check(integer(s.slimAutoReadMaxRequests, 1, 8) && integer(s.slimAutoReadMaxReadLines, 1, 500) &&
            integer(s.slimAutoReadMaxOutputBytes, 1024, 65536) && integer(auto.timeoutMs, 100, 60000) &&
            integer(council.admissionWaitMs, 1, 2147483647) && integer(council.maxWaitMinutes, 1, councilWaitMinutes))
          if (typeof auto.judgeModel === 'string') {
            const judge = auto.judgeModel.trim(), slash = judge.indexOf('/')
            check(slash < 0 || text(judge.slice(0, slash)) && text(judge.slice(slash + 1)))
          } else if (auto.judgeModel !== undefined) modelRef(auto.judgeModel)
          for (const a of Object.values(s.specialists ?? {})) assignment(a, true)
          for (const seat of Object.values(council.seats ?? {})) assignment(seat)
          if (council.synthesizer !== undefined && (!council.useMain || record(council.synthesizer))) assignment(council.synthesizer)
        }
        const draft = draftOf({ enabled, activeScheme, schemes })
        for (const { council } of draft.schemes) check(!council.enabled || seats.filter(id => council.seats[id].enabled).length >= 2)
        draft.externalToolPolicies = [...externalToolPolicies]
        return draft
      }

      function projectionIssue(raw, host) {
        const schemes = storedSchemes(raw, host)
        if (!Array.isArray(schemes) || (raw.schemes !== undefined && !Array.isArray(raw.schemes))) return 'unsafeSchemes'
        try {
          schemes.forEach(permissionsOf)
          if (raw.schemes !== schemes) raw.schemes?.forEach(permissionsOf)
        } catch { return 'unsafeSchemes' }
        const expression = v => isContainer(v) && (Object.hasOwn(v, '__jsExpr') || Object.values(v).some(expression))
        if (expression(schemes)) return 'unsafeSchemes'
        const seen = new Set()
        for (const s of schemes) {
          if (!record(s) || typeof s.id !== 'string' || !s.id.trim()) return 'unsafeSchemes'
          if (seen.has(s.id)) return 'duplicateScheme'
          seen.add(s.id)
          if (s.name !== undefined && typeof s.name !== 'string') return 'unsafeSchemes'
          if ([s.auto, s.specialists, s.council, s.council?.seats].some(v => v !== undefined && !record(v))) return 'unsafeSchemes'
          if (roles.some(id => {
            const a = s.specialists?.[id]
            return a !== undefined && (!record(a) || a.fallbacks !== undefined && (!Array.isArray(a.fallbacks) || !a.fallbacks.every(record)))
          })) return 'unsafeSchemes'
          if (seats.some(id => s.council?.seats?.[id] !== undefined && !record(s.council.seats[id]))) return 'unsafeSchemes'
        }
        if (raw.schemes && (raw.schemes.length !== seen.size || raw.schemes.some(s => !seen.has(s?.id)))) return 'unsafeSchemes'
        for (const s of [raw, ...schemes]) {
          if (s.delegationStrategy !== undefined && !strategies.includes(s.delegationStrategy) ||
            s.auto?.trigger !== undefined && !['turn', 'step', 'adaptive'].includes(s.auto.trigger) ||
            s.auto?.mode !== undefined && !['model', 'local'].includes(s.auto.mode) ||
            s.auto?.failure !== undefined && !['local', 'default'].includes(s.auto.failure)) return 'invalidPreference'
        }
      }

      const missing = (value, defaults) => Object.keys(defaults).some(key => value?.[key] === undefined)
      const incomplete = s => missing(s, work) || missing(s.auto, autoDefaults) || missing(s.council, councilDefaults) ||
        seats.some(id => missing(s.council?.seats?.[id], seatDefaults) || s.council?.seats?.[id]?.enabled === undefined) ||
        (record(s.council?.synthesizer) ? missing(s.council.synthesizer, seatDefaults) : s.council?.synthesizer === undefined)

      function isContainer(value) {
        if (value === null || typeof value !== 'object') return false
        const proto = Object.getPrototypeOf(value)
        if (Array.isArray(value)) return Array.isArray(proto)
        return proto === null || (Object.getPrototypeOf(proto) === null &&
          Object.getOwnPropertyDescriptor(proto, 'constructor')?.value?.name === 'Object')
      }

      function sameValue(a, b) {
        if (a === b) return true
        if (!isContainer(a) || !isContainer(b) || Array.isArray(a) !== Array.isArray(b)) return false
        if (Array.isArray(a) && a.length !== b.length) return false
        const keys = Object.keys(a), others = Object.keys(b)
        return keys.length === others.length && keys.every((key, i) => key === others[i] && sameValue(a[key], b[key]))
      }

      function replaceAt(current, base, path, offset, update) {
        if (offset === path.length) {
          const next = typeof update === 'function' ? update(current) : update
          if (current === next || sameValue(current, next)) return current
          return sameValue(base, next) ? base : next
        }
        const key = path[offset]
        if (!isContainer(current)) return current
        const array = Array.isArray(current), owns = Object.hasOwn(current, key)
        if (!owns && (array || offset + 1 !== path.length)) return current
        const previous = owns ? current[key] : undefined
        const original = isContainer(base) && Object.hasOwn(base, key) ? base[key] : undefined
        const child = replaceAt(previous, original, path, offset + 1, update)
        if (child === previous) return current
        const next = array ? current.slice() : { ...current, [key]: child }
        if (array) next[key] = child
        return child === original && sameValue(base, next) ? base : next
      }

      function updateDraft(base, current, dirty, changes) {
        let value = current
        const fields = new Set(dirty)
        for (const [path, update] of changes) {
          const [field] = path
          if (!Object.hasOwn(base, field)) continue
          const next = replaceAt(value[field], base[field], path, 1, update)
          if (next === value[field]) continue
          if (value === current) value = { ...current }
          value[field] = next
          if (next === base[field]) fields.delete(field)
          else fields.add(field)
        }
        return { value: fields.size ? value : base, dirty: fields }
      }

      const unsafeKey = key => ['__proto__', 'prototype', 'constructor', '__jsExpr'].includes(key)

      function assertJson(value, restoring = false, ancestors = new Set()) {
        if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return
        const invalid = () => { throw new TypeError('Settings operation must be plain JSON') }
        if (!isContainer(value) || ancestors.has(value)) invalid()
        ancestors.add(value)
        const keys = Object.keys(value)
        if (Array.isArray(value) && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) invalid()
        for (const key of keys) {
          const field = Object.getOwnPropertyDescriptor(value, key)
          if (!Object.hasOwn(field, 'value') || restoring && unsafeKey(key)) invalid()
          assertJson(field.value, restoring, ancestors)
        }
        ancestors.delete(value)
      }

      function schemesForSave(base, schemes, stored) {
        const byId = values => {
          const index = new Map()
          for (const scheme of values) if (!index.has(scheme.id)) index.set(scheme.id, scheme)
          return index
        }
        const baseline = byId(base.schemes), originals = byId(list(stored.schemes))
        return schemes.map(scheme => {
          const original = originals.get(scheme.id)?.specialists
          const before = baseline.get(scheme.id)?.specialists
          let { specialists } = scheme
          for (const role of roles) {
            const assignment = specialists[role]
            const prior = original?.[role]
            const next = prior && (prior.externalTools === undefined || validScope(prior.externalTools)) && sameValue(assignment, before?.[role])
              ? prior : cleanScope(assignment)
            if (assignment === next) continue
            if (specialists === scheme.specialists) specialists = { ...specialists }
            specialists[role] = next
          }
          const { council } = scheme
          const members = { ...council.seats }
          for (const id of seats) members[id] = cleanScope(members[id])
          let next = { ...scheme, specialists, council: { ...council, seats: members, synthesizer: cleanScope(council.synthesizer) } }
          if (Object.hasOwn(scheme, 'memberPermissions')) {
            const permissions = permissionsOf(scheme)
            let cleaned = permissions
            for (const [group, value] of Object.entries(permissions)) {
              if (value === undefined) {
                if (cleaned === permissions) cleaned = { ...permissions }
                delete cleaned[group]
                continue
              }
              const ids = memberPermissionAllowList(value)
              const filtered = allowedPermissionIds(ids)
              const allow = filtered.length === ids.length ? ids : filtered
              const deny = memberPermissionDenyList(value)
              const normalized = !Array.isArray(value) && Object.hasOwn(value, 'allow') && Object.hasOwn(value, 'deny')
              if (normalized && allow === ids) continue
              if (cleaned === permissions) cleaned = { ...permissions }
              cleaned[group] = { allow, deny }
            }
            if (scheme.memberPermissions === undefined) {
              next = { ...next }
              delete next.memberPermissions
            } else if (cleaned !== permissions) next = { ...next, memberPermissions: cleaned }
          }
          return next
        })
      }

      function operations(base, draft, dirty, stored, host) {
        if (!dirty.size) return []
        const issue = projectionIssue(stored, host)
        if (issue) throw new TypeError(issue)
        draft.schemes.forEach(permissionsOf)
        const schemes = storedSchemes(stored, host)
        const migrate = !schemes.some(s => s.id === 'default') || schemes.some(incomplete)
        const groupAllow = value => memberPermissionAllowList(value)
        const hasForcedDenied = values => Array.isArray(values) && values.some(scheme =>
          record(scheme?.memberPermissions) && Object.values(scheme.memberPermissions)
            .some(value => groupAllow(value).some(id => isForcedDeniedMemberTool(id))))
        const hasLegacy = values => Array.isArray(values) && values.some(scheme =>
          record(scheme?.memberPermissions) && Object.values(scheme.memberPermissions).some(Array.isArray))
        const cleanup = !dirty.has('schemes') && (
          hasForcedDenied(base.schemes) || hasForcedDenied(draft.schemes) ||
          hasLegacy(base.schemes) || hasLegacy(draft.schemes))
        const changes = []
        for (const field of Object.keys(base)) {
          if (!dirty.has(field) && !(field === 'schemes' && (migrate || cleanup))) continue
          let value = draft[field]
          if (field === 'externalToolPolicies') {
            const retained = Object.entries(stored.externalToolPolicies ?? {}).filter(([, policy]) => policy !== 'read-only')
            value = Object.fromEntries([...retained, ...cleanIds(value).map(id => [id, 'read-only'])])
          }
          if (field === 'schemes') {
            value = schemesForSave(base, value, { schemes })
            if (cleanup && !migrate && sameValue(value, base.schemes)) continue
          }
          assertJson(value)
          changes.push({ op: 'set', path: [field], value })
        }
        return changes
      }

      return { cleanIds, completeScheme, projectionIssue, draftOf, backup, restore, updateDraft, setMemberPermissions, operations }
    }
    const { cleanIds, completeScheme, projectionIssue, draftOf, updateDraft, setMemberPermissions, operations, backup, restore } = createSettingsDraft({ roles, strategies, seats, defaultAdmissionWaitMs, councilWaitMinutes })
    // END GENERATED settings-draft

    const providerOf = (catalog, route) => catalog.groups.find(g => g.id === route?.provider)
    const modelOf = (catalog, route) => providerOf(catalog, route)?.models.find(m => m.id === route?.model)
    const levels = model => list(model?.reasoning?.efforts).filter(e => typeof e?.id === 'string' && e.id && !effortModes.includes(e.id) && e.id !== 'follow')
    const needsLevels = a => a?.model !== 'inherit' || !effortModes.includes(a.effort)
    const effortLabel = (t, id, name) => id === 'auto' ? `${t('native')} · auto` : name || id
    const effortChoices = (t, items) => items.map(e => [e.id, effortLabel(t, e.id, e.name)])
    const settingLevels = (t, items) => effortChoices(t, items).map(([id, label]) => [id, label, t(id === 'auto' ? 'helpNative' : 'helpLevel')])
    const enabledSeats = council => seats.filter(id => council.seats[id].enabled)
    const catalogError = catalog => catalog.status === 'error' ? 'catalogError' : 'catalogLoading'
    function judgeRoute(value) {
      if (typeof value !== 'string') return value ?? 'model'
      const id = value.trim()
      if (!id || /^model$/i.test(id)) return 'model'
      const slash = id.indexOf('/')
      return slash < 0 ? id : { provider: id.slice(0, slash), model: id.slice(slash + 1) }
    }
    const invalidTemperature = value => value != null && (!Number.isFinite(value) || value < 0 || value > 2)
    function routeError(catalog, route, effort) {
      if (route === 'inherit') {
        if (!catalog || effortModes.includes(effort)) return null
        if (catalog.status !== 'ready') return catalogError(catalog)
        return catalog.levels.some(e => e.id === effort) ? null : 'missingLevel'
      }
      if (typeof route?.provider !== 'string' || !route.provider.trim() || typeof route.model !== 'string' || !route.model.trim()) return 'incomplete'
      if (invalidTemperature(route.temperature)) return 'temperatureError'
      if (!catalog) return null
      if (catalog.status !== 'ready') return catalogError(catalog)
      const model = modelOf(catalog, route)
      if (!model) return 'missing'
      if (!effortModes.includes(effort) && !levels(model).some(e => e.id === effort)) return 'unsupported'
      return null
    }
    const slimReadBudgets = [
      ['slimAutoReadMaxRequests', 1, 8, 'slimAutoReadRequestsError'],
      ['slimAutoReadMaxReadLines', 1, 500, 'slimAutoReadReadLinesError'],
      ['slimAutoReadMaxOutputBytes', 1024, 65536, 'slimAutoReadOutputBytesError'],
    ]
    const invalidSlimReadBudgets = config => slimReadBudgets.filter(([field, min, max]) =>
      !Number.isInteger(config[field]) || config[field] < min || config[field] > max)
    function errors(config, catalog) {
      const issues = []
      if (cleanIds(config.externalToolPolicies).some(id => ['__proto__', 'constructor', 'prototype'].includes(id))) {
        issues.push({ tab: 'general', path: 'externalToolPolicies', reason: 'invalidId' })
      }
      for (const scheme of config.schemes) {
        const { auto, mainEffort, council } = scheme
        const active = config.enabled && scheme.id === config.activeScheme
        const add = (tab, role, path, reason, seat, i) => issues.push({ scheme, schemeId: scheme.id, tab, role, seat, i, path, reason })
        const budget = (path, value, min, max, reason, tab = 'other', role = 'automation') => {
          if (!Number.isInteger(value) || value < min || value > max) add(tab, role, path, reason)
        }
        if (active && !mainModes.includes(mainEffort) && !catalog.levels.some(e => e.id === mainEffort)) {
          add('other', 'mainEffort', 'mainEffort', catalog.status === 'ready' ? 'missingLevel' : catalogError(catalog))
        }
        budget('auto.timeoutMs', auto.timeoutMs, 100, 60000, 'timeoutError')
        for (const [field, , , reason] of invalidSlimReadBudgets(scheme)) add('other', 'slimAutoRead', field, reason)
        budget('council.admissionWaitMs', council.admissionWaitMs, 1, maxAdmissionWaitMs, 'admissionWaitError', 'council', 'council')
        budget('council.maxWaitMinutes', council.maxWaitMinutes, 1, councilWaitMinutes, 'councilWaitError', 'council', 'council')
        const judge = judgeRoute(auto.judgeModel)
        if (typeof judge !== 'string') {
          const reason = routeError(active && auto.mode === 'model' && catalog, judge, 'default')
          if (reason) add('other', 'judge', `auto.judgeModel.${routeField(reason, judge)}`, reason)
        }
        if (council.enabled && enabledSeats(council).length < 2) add('council', 'council', 'council.seats', 'seatCount')
        function assignment(a, tab, role, path, enabled, seat) {
          if (typeof a?.prompt !== 'string' || a.prompt.length > maxPrompt) add(tab, role, `${path}.prompt`, 'promptLimit', seat)
          const fallbacks = tab === 'specialists' ? a.fallbacks : []
          if (fallbacks.length > cap) add(tab, role, `${path}.fallbacks.${cap}.model`, 'helpAtLimit', seat, cap + 1)
          const seen = new Set()
          ;[a?.model, ...fallbacks].forEach((route, i) => {
            const effort = i ? route.effort : a?.effort
            const prefix = i ? `${path}.fallbacks.${i - 1}` : path
            const reason = typeof effort !== 'string' || !effort ? 'invalidField' : routeError(active && enabled && catalog, route, effort)
            if (reason) add(tab, role, `${prefix}.${routeField(reason, route, catalog)}`, reason, seat, i)
            if (route && route !== 'inherit' && route.provider && route.model) {
              const key = JSON.stringify([route.provider, route.model, effort, route.temperature])
              if (seen.has(key)) add(tab, role, `${prefix}.model`, 'duplicateFallback', seat, i)
              seen.add(key)
            }
          })
        }
        for (const id of seats) {
          const seat = council.seats[id]
          assignment(seat, 'council', 'council', `council.seats.${id}`, council.enabled && seat.enabled, id)
        }
        if (!council.useMain) assignment(council.synthesizer, 'council', 'synthesizer', 'council.synthesizer', council.enabled)
        for (const role of roles) {
          const a = scheme.specialists[role]
          assignment(a, 'specialists', role, `specialists.${role}`, a.enabled)
        }
      }
      return issues
    }
    function routeField(reason, route, catalog) {
      if (reason === 'temperatureError') return 'temperature'
      if (reason === 'invalidField' || reason === 'unsupported' || reason === 'missingLevel' || route === 'inherit') return 'effort'
      return !route?.provider || catalog && !providerOf(catalog, route) ? 'provider' : 'model'
    }

    const checkedRoute = route => route === 'inherit' ? route : route?.provider && route?.model
      ? { provider: route.provider, model: route.model, ...(route.temperature == null ? {} : { temperature: route.temperature }) } : null
    const checkCodes = new Set(['localRules', 'noEffortLevels', 'defaultUnavailable', 'notRun', 'timeout', 'cancelled',
      'modelUnavailable', 'effortUnsupported', 'selectionMismatch', 'requestFailed', 'invalidReply', 'outputBudget',
      'invalidJudgement', 'incompleteConfiguration'])
    function modelCheckPlan(config) {
      const targets = []
      const add = (id, route, effort) => targets.push({ id, route: checkedRoute(route), effort })
      const scheme = schemeOf(config)
      add('main', 'inherit', scheme.mainEffort)
      for (const role of roles) {
        const a = scheme.specialists[role]
        if (a.enabled) add(role, a.model, a.effort)
        a.fallbacks.slice(0, cap).forEach((fallback, i) => {
          if (checkedRoute(fallback)) add(`${role}-${i + 1}`, fallback, fallback.effort)
        })
      }
      const { council } = scheme
      if (council.enabled) {
        for (const seat of enabledSeats(council)) {
          const a = council.seats[seat]
          add(`seat-${seat}`, a.model, a.effort)
        }
        if (!council.useMain) add('synthesis', council.synthesizer?.model, council.synthesizer?.effort ?? 'inherit')
      }
      return targets.some(({ route }) => invalidTemperature(route?.temperature)) ? null : { targets, auto: null }
    }

    function validModelChecks(report, plan) {
      const valid = result => {
        if (!result) return false
        const hasLatency = result.averageLatencyMs !== undefined || result.latencySamples !== undefined
        if (result.status === 'passed') return (result.effort === undefined || typeof result.effort === 'string')
          && (!hasLatency || Number.isSafeInteger(result.averageLatencyMs) && result.averageLatencyMs >= 0
            && [1, 2].includes(result.latencySamples))
        return !hasLatency && ['failed', 'skipped'].includes(result.status) && checkCodes.has(result.code)
      }
      return typeof report?.interrupted === 'boolean' && Array.isArray(report.rows) && report.rows.length === plan.targets.length
        && report.rows.every((row, index) => row?.id === plan.targets[index].id && valid(row.modelCheck))
    }

    function modelCatalogOf(ctx) {
      for (const key of ['remote:models', 'remote.models']) {
        try {
          const service = ctx.get(key)
          if (service !== null && (typeof service === 'object' || typeof service === 'function')
            && typeof service.catalog === 'function') return service
        } catch {
        }
      }
      return undefined
    }

    function validMemberCatalog(tools) {
      if (!Array.isArray(tools)) return null
      const seen = new Set()
      const valid = []
      for (const tool of tools) {
        if (!tool || typeof tool !== 'object' || typeof tool.id !== 'string' || !tool.id) return null
        if (!['builtin', 'mcp', 'unverified'].includes(tool.kind)) return null
        if (!['required', 'defaults', 'selectable'].every(key => Array.isArray(tool[key]) && tool[key].every(group => memberGroups.includes(group)))) return null
        if (tool.kind === 'mcp' && (typeof tool.service !== 'string' || !tool.service)) return null
        if (seen.has(tool.id)) return null
        seen.add(tool.id)
        valid.push(tool)
      }
      return valid
    }
    function controller(ctx) {
      const form = ctx.configForms.get(ns)
      const listeners = new Set()
      const idle = () => ({ status: 'idle', groups: [], levels: [] })
      let catalog = idle(), epoch = 0, request = 0, mounted = 0, wanted = false
      let snapshot, base, draft, revision, saving = false, notice, waiting = false, disposed = false
      let dirtyFields = new Set(), projectedHost, projection, projectionError, nextId = 1
      const budgetBaselines = new Map()
      let modelCheck, pendingCheck
      let memberTools = { status: 'idle', tools: undefined }
      let memberToolsRequest = 0, memberToolsController
      function clearModelCheck() {
        const active = pendingCheck
        pendingCheck = modelCheck = undefined
        if (active) { clearTimeout(active.timer); active.controller.abort() }
      }
      function clearMemberTools() {
        ++memberToolsRequest
        if (memberToolsController) memberToolsController.abort()
        memberToolsController = undefined
        memberTools = { status: 'idle', tools: undefined }
      }
      function loadMemberTools() {
        if (disposed || memberTools.status === 'loading') return
        const id = ++memberToolsRequest
        const previous = memberTools.tools
        if (memberToolsController) memberToolsController.abort()
        const pending = typeof AbortController === 'function' ? new AbortController() : undefined
        memberToolsController = pending
        memberTools = { status: 'loading', tools: previous }
        publish()
        void (async () => {
          let next
          try {
            const response = await fetch('api/dsh-auto-slim/member-tools', {
              ...(pending ? { signal: pending.signal } : {}), mode: 'same-origin', cache: 'no-store',
            })
            if (id !== memberToolsRequest || disposed) return
            if (response.status === 409) {
              const body = await response.json().catch(() => undefined)
              if (id !== memberToolsRequest || disposed) return
              if (body?.error !== 'noSession') throw new Error()
              next = { status: 'noSession', tools: previous }
            } else {
              if (!response.ok) throw new Error()
              const body = await response.json()
              const tools = validMemberCatalog(body?.tools)
              if (!tools) throw new Error()
              next = { status: 'ready', tools }
            }
          } catch {
            next = { status: 'error', tools: previous }
          }
          if (id !== memberToolsRequest || disposed) return
          memberToolsController = undefined
          memberTools = next
          publish()
        })()
      }

      function publish() {
        if (disposed) return
        const host = form.getSnapshot()
        const ready = !waiting && host.status === 'ready' && host.value && Number.isInteger(host.revision)
        const conflict = !!(draft && ready && revision !== host.revision && !saving)
        if (!draft && ready && projectedHost !== host) {
          projectionError = projectionIssue(host.value, host)
          projection = projectionError === 'unsafeSchemes' ? draftOf({ ...host.value, schemes: [] }) : draftOf(host.value, host)
          projectedHost = host
        }
        const config = draft ?? (ready ? projection : null)
        if (modelCheck && (config !== modelCheck.config || !ready || conflict || !host.writable)) clearModelCheck()
        snapshot = {
          modelCheck, active: config && schemeOf(projection),
          config, revision: draft ? revision : host.revision, epoch, catalog, saving, notice,
          memberTools,
          status: ready ? 'ready' : waiting ? 'loading' : host.status === 'unavailable' ? 'unavailable' : 'loading',
          writable: !!(ready && host.writable && !projectionError), conflict, dirty: !!draft,
          checkPlan: config && modelCheckPlan(config),
          issues: projectionError ? [{ tab: 'general', reason: projectionError }] : config ? errors(config, catalog) : [],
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
          const models = modelCatalogOf(ctx)
          if (models === undefined) throw new Error()
          const result = await models.catalog()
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
      function clear() {
        draft = base = revision = notice = undefined
        dirtyFields.clear()
        budgetBaselines.clear()
      }
      function addScheme(view, clone, label) {
        edit(view, current => {
          while (current.schemes.some(s => s.id === `preset-${nextId}`) || projection.schemes.some(s => s.id === `preset-${nextId}`)) nextId++
          const id = `preset-${nextId}`, name = `${label} · ${nextId++}`
          const initial = completeScheme({ ...(clone && schemeOf(current)), id, name })
          const budgets = { ...initial }
          for (const [field] of invalidSlimReadBudgets(initial)) budgets[field] = completeScheme({})[field]
          budgetBaselines.set(id, budgets)
          return [[['schemes'], [...current.schemes, initial]], [['activeScheme'], id]]
        })
      }
      function edit(view, changesFor) {
        if (view.epoch !== epoch || view.revision !== snapshot.revision || saving || !snapshot.writable || snapshot.conflict || disposed) return
        const original = base ?? projection
        const current = draft ?? original
        if (current.activeScheme !== view.config.activeScheme) return
        let next = updateDraft(original, current, dirtyFields, changesFor(current))
        const masterOff = current.enabled && !next.value.enabled
        if (masterOff || current.activeScheme === next.value.activeScheme && schemeOf(current).slimAutoRead && !schemeOf(next.value).slimAutoRead) {
          const restore = []
          for (const [index, scheme] of next.value.schemes.entries()) {
            if (!masterOff && scheme.id !== current.activeScheme) continue
            for (const [field, min, max] of invalidSlimReadBudgets(scheme)) {
              const before = budgetBaselines.get(scheme.id) ?? original.schemes.find(s => s.id === scheme.id)
              const value = before?.[field]
              if (Number.isInteger(value) && value >= min && value <= max) restore.push([['schemes', index, field], value])
            }
          }
          if (restore.length) next = updateDraft(original, next.value, next.dirty, restore)
        }
        notice = undefined
        if (next.dirty.size) {
          base = original
          revision ??= view.revision
          draft = next.value
          dirtyFields = next.dirty
        } else clear()
        publish()
      }
      async function save() {
        if (!draft || saving || disposed) return
        publish()
        if (snapshot.conflict || !snapshot.writable || snapshot.issues.length) return
        const generation = epoch
        saving = true
        publish()
        let ok = false
        try { ok = await form.mutate(operations(base, draft, dirtyFields, projectedHost.value, projectedHost), revision) } catch {  }
        if (generation !== epoch || disposed) return
        saving = false
        if (ok) clear()
        notice = ok ? 'saved' : 'failed'
        publish()
      }
      function backupSettings() {
        if (disposed || !snapshot.config) return
        return backup(snapshot.config)
      }
      function restoreSettings(view, value, confirmText) {
        if (disposed || saving || view.epoch !== epoch || view.revision !== snapshot.revision || !snapshot.writable || snapshot.conflict) return false
        const restored = restore(value)
        if (draft && !window.confirm(confirmText)) return false
        const original = base ?? projection
        const fields = Object.keys(original).filter(field => Object.hasOwn(restored, field))
        clearModelCheck()
        budgetBaselines.clear()
        for (const scheme of restored.schemes) budgetBaselines.set(scheme.id, { ...scheme })
        if (fields.length) {
          base = original
          revision ??= view.revision
          draft = restored
          dirtyFields = new Set(fields)
        } else clear()
        notice = 'restored'
        publish()
        return true
      }
      async function checkModels(view) {
        if (pendingCheck || view !== snapshot || !view.writable || view.conflict || saving || disposed || !mounted) return
        const plan = view.checkPlan
        if (!plan) return
        const controller = new AbortController()
        const active = { controller }
        pendingCheck = active
        modelCheck = { config: view.config, state: 'running' }
        publish()
        active.timer = setTimeout(() => {
          if (pendingCheck !== active) return
          controller.abort()
          pendingCheck = undefined
          modelCheck = { config: view.config, state: 'failed' }
          publish()
        }, 60_000)
        try {
          const response = await fetch('api/dsh-auto-slim/model-check', {
            method: 'POST', signal: controller.signal, mode: 'same-origin', cache: 'no-store',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(plan),
          })
          const report = await response.json()
          if (pendingCheck !== active) return
          if (response.ok && validModelChecks(report, plan)) modelCheck = { config: view.config, state: 'done', report }
          else modelCheck = { config: view.config, state: report?.error === 'busy' ? 'busy' : 'failed' }
        } catch {
          if (pendingCheck === active) modelCheck = { config: view.config, state: 'failed' }
        } finally {
          clearTimeout(active.timer)
          if (pendingCheck === active) { pendingCheck = undefined; publish() }
        }
      }
      function cancelModelCheck() {
        if (!pendingCheck) return
        const config = modelCheck.config
        clearModelCheck()
        modelCheck = { config, state: 'cancelled' }
        publish()
      }
      function reset() {
        clearModelCheck()
        ++epoch
        ++request
        saving = wanted = false
        waiting = true
        projectedHost = projection = undefined
        clear()
        notice = 'reset'
        catalog = idle()
        publish()
      }
      const actions = {
        edit, addScheme, save, load, checkModels, cancelModelCheck, backup: backupSettings, restore: restoreSettings,
        ensureCatalog() { if (catalog.status === 'idle') void load() },
        refreshMemberTools() { loadMemberTools() },
        discard(view, message) {
          if (!saving && view.epoch === epoch && view.config === draft && window.confirm(message)) { clearModelCheck(); clear(); notice = undefined; publish() }
        },
        mount() {
          mounted++
          return () => { if (!--mounted) { ++request; catalog = idle(); wanted = false; clearModelCheck(); publish() } }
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
        dispose() { disposed = true; ++request; clearModelCheck(); clearMemberTools(); for (const stop of off) stop(); listeners.clear() },
      }
    }

    const row = (...items) => h('div', { className: 'row' }, ...items)
    const note = text => h('p', { className: 'note' }, text)
    const helpDetails = (t, ...items) => h('details', { className: 'inline-help' },
      h('summary', describe(items[0]), t('moreHelp')), h('div', { className: 'guide' }, items.map(note)))
    const caption = text => h('small', { className: 'caption', 'aria-hidden': true }, text)
    const button = (text, onClick, props) => h('button', { type: 'button', onClick, ...props }, text)
    const describe = text => ({ 'aria-description': text })
    const helpFor = (t, id) => t(`help${id[0].toUpperCase()}${id.slice(1)}`)
    const toggle = (name, checked, onClick, show, hint, disabled) => button(
      h(React.Fragment, null, show && name, h('i', { 'aria-hidden': true })), disabled ? undefined : onClick,
      { className: 'switch', role: 'switch', 'aria-label': name, 'aria-checked': checked, disabled, ...describe(hint) })
    function select(label, value, choices, change, disabled = false, { retained = value, labelClass = 'grow', allowEmpty = false, ...props } = {}) {
      const unknown = !choices.some(([id]) => id === value)
      return h('label', { className: labelClass }, label,
        h('select', { value, disabled, onChange: disabled ? undefined : e => change(e.target.value), ...props },
          unknown && h('option', { value, disabled: true, title: props['aria-description'] }, retained),
          choices.map(([id, text, title = props['aria-description']]) => h('option', { key: id, value: id, disabled: !allowEmpty && id === '', title }, text))))
    }
    const ids = (t, value, change, hint) => h('label', null, t('ids'), h('textarea', {
      ...describe(hint),
      spellCheck: false, rows: 2, value: value.join('\n'), onChange: e => change(e.target.value.split('\n')),
    }))

    function ToolScope({ t, value, update, disabled = false, disabledHint }) {
      const all = !Array.isArray(value)
      const hint = disabled && disabledHint ? `${t('helpTools')} ${disabledHint}` : t('helpTools')
      return h('div', { className: 'tool-scope-group' },
        h('div', { className: 'tool-scope' },
          h('label', null, t('tools'), h('select', {
            value: all ? 'all' : 'selected', style: { width: '5rem' }, disabled,
            'aria-label': t('tools'), ...describe(hint),
            onChange: disabled ? undefined : e => update(e.target.value === 'all' ? 'all' : []),
          },
          h('option', { value: 'all', title: t('helpAll') }, t('all')),
          h('option', { value: 'selected', title: t('helpSelected') }, t('selected'))))),
        !all && h('label', { className: 'tool-scope-ids' }, t('ids'), h('textarea', {
          ...describe(disabled && disabledHint ? `${t('helpIds')} ${disabledHint}` : t('helpIds')),
          spellCheck: false, rows: 2, disabled, value: Array.isArray(value) ? value.join('\n') : '',
          onChange: disabled ? undefined : e => update(e.target.value.split('\n')),
        })))
    }

    function Schemes({ t, config, scheme, edit, editScheme, editMany, add, locked }) {
      const [deleting, setDeleting] = React.useState(false)
      const [renaming, setRenaming] = React.useState(null)
      const isDefault = scheme.id === 'default'
      const disabled = locked || isDefault
      return h('div', { className: 'preset-fields' },
        h('div', { className: 'row preset-controls' },
          select(t('scheme'), scheme.id, config.schemes.map(s => [s.id, title(s, t)]), id => {
            setRenaming(null)
            setDeleting(false)
            edit(['activeScheme'], id)
          }, false,
            { labelClass: 'preset-select', ...describe(`${t('helpScheme')} ${t('presetScope')}`) }),
          button(t('create'), () => { setRenaming(null); setDeleting(false); add(false) }, describe(t('helpNew'))),
          button(t('copy'), () => { setRenaming(null); setDeleting(false); add(true) }, describe(t('helpCopy'))),
          button(t(deleting ? 'confirm' : 'remove'), () => {
            if (deleting) {
              editMany(current => [
                [['schemes'], current.schemes.filter(s => s.id !== scheme.id)],
                [['activeScheme'], 'default'],
              ])
              setDeleting(false)
              return
            }
            setRenaming(null)
            setDeleting(true)
          }, { className: 'danger', disabled, ...describe(t(deleting ? 'helpConfirm' : 'helpRemove')) }),
          deleting ? button(t('cancel'), () => setDeleting(false), describe(t('helpCancel'))) : button(t('rename'), () => {
            setDeleting(false)
            setRenaming(scheme.name ?? '')
          }, { disabled, ...describe(t(isDefault ? 'helpRenameDefault' : 'helpName')) })),
        deleting && h('p', { className: 'error full', role: 'alert' }, fill(t('deleteWarning'), title(scheme, t))),
        renaming !== null && row(h('label', { className: 'preset-rename' }, t('renameLabel'), h('input', {
          ...describe(t('helpName')), value: renaming, onChange: e => setRenaming(e.target.value),
        })), button(t('confirmRename'), () => {
          editScheme(['name'], renaming)
          setRenaming(null)
        }, describe(t('helpName'))), button(t('cancel'), () => setRenaming(null), describe(t('helpRenameCancel')))))
    }

    const assignmentPath = context => roles.includes(context) ? `specialists.${context}` : seats.includes(context) ? `council.seats.${context}` : 'council.synthesizer'
    function Prompt({ t, context, value, update, disabled, disabledHint }) {
      const text = typeof value === 'string' ? value : ''
      return h('label', null, h('span', { className: 'row' }, h('span', { className: 'grow' }), h('small', null, `${text.length}/${maxPrompt}`)),
        h('textarea', {
          'data-setting': `${assignmentPath(context)}.prompt`,
          ...describe(disabledHint || t('helpPrompt')), className: 'prompt', 'aria-label': `${context} · ${t('prompt')}`, rows: 3, maxLength: maxPrompt,
          value: text, disabled, spellCheck: false,
          onChange: disabled ? undefined : e => update(['prompt'], e.target.value),
        }), h('small', null, t('promptHint')))
    }
    const options = (t, items) => [['', t('choose')], ...list(items).map(m => [m.id, m.name || m.id])]
    function RequestFields({ t, route, change, disabled, context = '', path = 'auto.judgeModel' }) {
      const label = context ? `${context} · ${t('temperature')}` : t('temperature')
      const proxyHelp = t('proxyHostHelp')
      return h(React.Fragment, null,
        h('label', null, t('temperature'), h('input', { 'data-setting': `${path}.temperature`, type: 'number', step: 'any', min: 0, max: 2,
          value: route?.temperature ?? '', placeholder: t('temperatureDefault'), 'aria-label': label,
          disabled, ...describe(t('temperatureHelp')),
          onChange: event => change({ temperature: event.target.value === '' ? null : Number(event.target.value) }),
        })),
        h('div', { className: 'proxy-field' }, t('requestProxy'),
          h('span', { className: 'proxy-status', tabIndex: 0, role: 'note', title: proxyHelp,
            'aria-label': `${t('requestProxy')} · ${t('proxyHost')}`, ...describe(proxyHelp),
          }, t('proxyHost'))))
    }

    function Route({ t, catalog, a, index = -1, update, disabled = false, disabledHint, context = '', hidePrompt = false, toolScope }) {
      const fallback = index >= 0
      const route = fallback ? a.fallbacks[index] : a.model
      const effort = fallback ? route.effort : a.effort
      const fixed = route !== 'inherit'
      const group = providerOf(catalog, route)
      const available = fixed ? levels(modelOf(catalog, route)) : catalog.levels
      const problem = !disabled && routeError(catalog, route, effort)
      const path = assignmentPath(context) + (fallback ? `.fallbacks.${index}` : '')
      const field = (key, value, choices, change, blocked) => select(t(key), value, choices, change, disabled || blocked, {
        'data-setting': `${path}.${key}`,
        ...describe(disabledHint || (blocked ? t(key === 'model' ? 'helpPickProvider' : 'helpCatalog') : helpFor(t, key))),
        ...context && { 'aria-label': `${context} · ${t(key)}` },
      })
      const routePath = fallback ? ['fallbacks', index] : ['model']
      const patch = change => update(routePath, current => ({ ...current, ...change }))
      const effortField = field('effort', effort, [ ...effortModes.map(id => [id, t(id), helpFor(t, id)]),
        ...settingLevels(t, available),
      ], value => update(fallback ? [...routePath, 'effort'] : ['effort'], value))
      return h('div', { className: fallback ? 'stack backup' : 'stack' },
        fallback && row(h('strong', { className: 'grow' }, t('fallback'), ` ${index + 1}`),
          index > 0 && button(t('up'), () => update(['fallbacks'], current => {
            if (index >= current.length) return current
            const next = current.slice()
            next.splice(index - 1, 0, ...next.splice(index, 1))
            return next
          }), describe(t('helpUp'))),
          button(t('remove'), () => update(['fallbacks'], current => current.filter((_, i) => i !== index)), describe(t('helpDeleteFallback')))),
        h('div', { className: 'grid' },
          !fallback && field('route', fixed ? 'fixed' : 'follow', [['follow', t('follow'), t('helpParent')], ['fixed', t('fixed'), t('helpFixed')]],
            mode => update(['model'], mode === 'fixed' ? { provider: '', model: '' } : 'inherit')),
          fixed && field('provider', route?.provider || '', options(t, catalog.groups), provider => patch({ provider, model: '' }), !catalog.groups.length),
          fixed && field('model', route?.model || '', options(t, group?.models), model => patch({ model }), !group),
          !fixed && effortField),
        fixed && h('div', { className: 'grid request-fields' }, effortField,
          h(RequestFields, { t, route, change: patch, context, path, disabled: disabled || !route?.provider || !route.model })),
        problem && h('p', { className: problem === 'catalogLoading' ? 'note' : 'error' }, t(problem)),
        !disabled && !problem && !fixed && note(t('followHint')),
        !disabled && !problem && catalog.status === 'ready' && !available.length && note(t(fixed ? 'noLevels' : 'noManual')),
        !fallback && !hidePrompt && h('div', { className: 'setting-line prompt-tools' },
          h('details', { className: 'route-prompt' },
            h('summary', describe(t('helpPrompt')), t('prompt'), a.prompt && ` · ${a.prompt.length}`),
            h(Prompt, { t, context, value: a.prompt, update, disabled, disabledHint })),
          toolScope))
    }

    function routeSummary(t, assignment) {
      if (!assignment.enabled) return t('off')
      const route = assignment.model === 'inherit' ? t('follow')
        : [assignment.model?.provider, assignment.model?.model].filter(Boolean).join(' / ') || t('incomplete')
      const effort = effortModes.includes(assignment.effort) ? t(assignment.effort) : assignment.effort
      return `${route} · ${effort}`
    }

    function Role({ t, catalog, role, assignment: a, editScheme, issue, expanded, expand }) {
      const update = (path, value) => editScheme(['specialists', role, ...path], value)
      const summary = routeSummary(t, a)
      const purpose = t(`role${role[0].toUpperCase()}${role.slice(1)}`)
      const example = helpFor(t, role)
      const write = role === 'designer' || role === 'fixer'
      const roleDetails = () => [
        h('details', { className: 'role-advanced', open: issue && issue.i > 0 ? true : undefined },
        h('summary', describe(t('helpRoleFallbacks')), t('roleFallbacks'), ` · ${a.fallbacks.length}/${cap}`),
        h('div', { className: 'stack' },
          h('div', { className: 'guide' }, note(role === 'librarian' ? t('librarianHelp') : example),
            role === 'fixer' && note(t('fixerTests')), note(t(write ? 'roleWrite' : 'roleRead'))),
          note(t('continueRoute')),
          a.fallbacks.map((_, index) => h(Route, { key: index, t, catalog, a, index, context: role, update })),
          button(`${t('add')} · ${a.fallbacks.length}/${cap}`, () => update(['fallbacks'], current => current.length < cap ?
            [...current, { provider: '', model: '', effort: 'default' }] : current),
          { disabled: a.fallbacks.length >= cap, ...describe(t(a.fallbacks.length >= cap ? 'helpAtLimit' : 'helpAdd')) }),
          h('div', { className: 'guide' }, note(t('retryRoute')), note(t(write ? 'retryWrite' : 'retryRead'))))),
        h('details', { className: 'role-advanced', open: issue && issue.reason === 'promptLimit' ? true : undefined },
        h('summary', describe(t('helpPrompt')), t('prompt')),
        h(Prompt, { t, context: role, value: a.prompt, update }))]
      return h('div', { className: `role${a.enabled ? '' : ' is-off'}${expanded ? ' is-open' : ''}` },
        h('div', { className: 'role-head' },
          h('button', {
            type: 'button', className: 'role-toggle', 'aria-expanded': expanded, onClick: expand,
            ...describe(`${purpose} ${example}`),
          },
          h('span', { className: 'role-name' }, t(role)),
          h('span', { className: 'role-notes' },
            h('small', { className: 'role-route' }, summary, !!a.fallbacks.length && ` · ${t('fallback')} ${a.fallbacks.length}`),
            issue && h('small', { className: 'error' }, issue.i ? `${t('fallback')} ${issue.i} · ` : '', t(issue.reason))),
          h('span', { className: 'chevron', 'aria-hidden': true })),
          toggle(`${t(role)} · ${role}`, a.enabled, () => update(['enabled'], enabled => !enabled), false, t('helpRole'))),
        expanded && h('div', { className: 'stack body' },
          h('p', { className: 'role-purpose' }, purpose),
          h(Route, { t, catalog, a, context: role, update, hidePrompt: true }),
          h('div', { className: 'setting-line prompt-tools' }, ...roleDetails(),
            h(ToolScope, { t, value: a.externalTools, update: value => update(['externalTools'], value) })))
      )
    }

    function inputNumber(text) {
      const value = Number(text)
      return text === '' || !Number.isFinite(value) ? '' : value
    }
    function EffortSettings({ t, catalog, config, edit, load }) {
      const { auto, mainEffort } = config
      const judge = judgeRoute(auto.judgeModel)
      const fixed = typeof judge !== 'string'
      const legacy = !fixed && judge !== 'model' && `${t('taskProvider')} · ${judge}`
      const problem = auto.mode === 'model' && fixed && routeError(catalog, judge, 'default')
      const group = fixed && providerOf(catalog, judge)
      const set = (field, value) => edit(['auto', field], value)
      const cardHint = t(auto.mode === 'model' ? 'helpTaskCard' : 'helpLocalCard')
      return h('div', { className: 'panel effort-settings stack' },
        h('div', { className: 'setting-line' }, h('h3', null, t('automation')),
          note(fill(t('triggerStatus'), t(auto.trigger))), helpDetails(t, t('helpMainEffort'), t('triggerLimit'))),
        h('div', { className: 'grid effort-controls' },
          select(t('mainEffort'), mainEffort, [
            ['follow', t('unchanged'), t('helpHost')], ['default', t('default'), t('helpDefault')],
            ['dynamic', t('dynamic'), t('helpDynamic')], ...settingLevels(t, catalog.levels),
          ], value => edit(['mainEffort'], value), false, { 'data-setting': 'mainEffort', onFocus: load, ...describe(t('helpMainEffort')) }),
          select(t('source'), auto.mode, [['local', t('local'), t('helpLocal')], ['model', t('judge'), t('helpAutomation')]],
            mode => set('mode', mode), false, { 'data-setting': 'auto.mode', ...describe(t('helpSource')) })),
        catalog.status === 'ready' && !catalog.levels.length && note(t('noManual')),
        h('fieldset', { className: 'synthesis-mode' }, h('legend', null, t('trigger')),
          h('div', { className: 'synthesis-choices trigger-options' }, ['turn', 'step', 'adaptive'].map(value =>
            h('label', { className: 'choice', key: value }, h('input', {
              type: 'radio', name: 'das-auto-trigger', value, checked: auto.trigger === value,
              'aria-label': t(value), ...describe(t(`${value}Hint`)),
              onChange: () => set('trigger', value),
            }), t(value))))),
        note(`${t(`${auto.trigger}Hint`)} ${t(auto.mode === 'local' ? 'autoLocal' : 'autoModel')}`),
        h('details', { className: 'auto-settings', hidden: auto.mode !== 'model' }, h('summary', describe(t('helpAutomation')), t('judge'), ' · ', t('failure')),
          h('div', { className: 'stack' },
            auto.mode === 'model' && h(React.Fragment, null,
              h('div', { className: 'grid' },
                select('', fixed ? 'fixed' : legacy ? 'legacy' : 'model', [['model', t('taskModel'), t('taskHint')], ['fixed', t('fixed'), t('helpJudgeFixed')]],
                  value => set('judgeModel', value === 'model' ? 'model' : { provider: '', model: '' }), false, { retained: legacy, 'aria-label': t('judge'), ...describe(t('helpJudge')) }),
                fixed && select(t('provider'), judge.provider, options(t, catalog.groups), provider => set('judgeModel', { provider, model: '' }),
                  !catalog.groups.length, { 'data-setting': 'auto.judgeModel.provider', ...describe(t('helpJudgeProvider')) }),
                fixed && select(t('model'), judge.model, options(t, group?.models), model => set('judgeModel', { ...judge, model }),
                  !group, { 'data-setting': 'auto.judgeModel.model', ...describe(t('helpJudgeModel')) })),
              h('div', { className: 'setting-line' },
                h('p', { role: 'status', className: problem && problem !== 'catalogLoading' ? 'error' : 'note' }, !fixed ? legacy || t('taskHint') :
                  `${judge.provider || '—'} / ${judge.model || '—'} · ${t(problem || 'available')}`),
                helpDetails(t, t('judgeInput'), t('judgeFallback'), t('autoHint')))),
            h('div', { className: auto.mode === 'model' && fixed ? 'grid request-fields judge-fields' : 'grid' },
              auto.mode === 'model' && fixed && h(RequestFields, { t, route: judge, context: t('judge'),
                disabled: !judge.provider || !judge.model,
                change: patch => set('judgeModel', { ...judge, ...patch }) }),
              h('label', null, t('timeout'), h('input', { 'data-setting': 'auto.timeoutMs', type: 'number', min: 100, max: 60000, step: 1,
                ...describe(t(auto.mode === 'model' ? 'helpTimeout' : 'helpLocalTimeout')),
                disabled: auto.mode !== 'model', value: auto.timeoutMs, onChange: e => set('timeoutMs', inputNumber(e.target.value)) })),
              select('', auto.failure, [['local', t('local'), t('helpLocal')], ['default', t('default'), t('helpDefault')]],
                failure => set('failure', failure), auto.mode !== 'model', { 'aria-label': t('failure'), ...describe(t(auto.mode === 'model' ? 'helpFailure' : 'helpLocalFailure')) })),
            h('div', { className: 'setting-line' }, h('label', { className: 'check' }, h('input', {
              type: 'checkbox', 'aria-label': t('taskCard'), ...describe(cardHint), title: cardHint,
              checked: auto.taskCard === true, disabled: auto.mode !== 'model',
              onChange: auto.mode === 'model' ? e => set('taskCard', e.target.checked) : undefined,
            }), t('taskCard')), auto.mode === 'model'
              ? h(React.Fragment, null, note(t('cardCost')), helpDetails(t, t('taskCardNote')))
              : note(t('helpLocalCard'))))))
    }

    function Council({ t, catalog, council, edit, editMany, issues, load }) {
      const { enabled, useMain, synthesizer } = council
      const active = enabledSeats(council)
      const changeSeat = id => (path, value) => edit(['council', 'seats', id, ...path], value)
      const opaque = !synthesizer || typeof synthesizer !== 'object' || Array.isArray(synthesizer)
      const disabledHint = !enabled && t('helpCouncilOff')
      const help = (...keys) => keys.map(t).join(' ')
      return h('div', { className: 'panel council-settings' },
        h('div', { className: 'setting-line' },
          toggle(t('councilEnable'), enabled, () => edit(['council', 'enabled'], !enabled), true, help('helpCouncilEnable', 'meetingGate')),
          h('h3', { tabIndex: 0, ...describe(help('helpCouncil', 'meeting')) }, t('council'), ` · ${active.length}/${seats.length}`, enabled ? '' : ` · ${t('off')}`),
          note(disabledHint || t('councilWhen')), helpDetails(t, t('meetingBackground'), t('meetingMode'), t('councilWaitHelp'))),
        h('div', { className: 'stack' },
          h('fieldset', { className: 'stack seat-list', disabled: !enabled },
            enabled && active.length < 2 && h('p', { className: 'error' }, t('seatCount')),
            seats.map(id => {
              const seat = council.seats[id]
              const label = `${t('seat')} · ${id}`
              const issue = issues.find(item => item.seat === id)
              return h('div', { key: id, 'data-seat': id, className: 'council-seat-row subsection' },
                h('details', { className: 'council-seat' },
                  h('summary', describe(disabledHint || help('helpSeat', 'meetingSeats')), label,
                    h('small', { className: 'caption' }, routeSummary(t, seat)),
                    issue && h('small', { className: 'caption error' }, t(issue.reason))),
                  seat.enabled && h('div', { className: 'stack seat-config' },
                    h(Route, { t, catalog, context: id, a: seat, update: changeSeat(id), disabled: !enabled, disabledHint,
                      toolScope: h(ToolScope, { t, value: seat.externalTools, update: value => changeSeat(id)(['externalTools'], value), disabled: !enabled, disabledHint }) }))),
                toggle(label, seat.enabled, () => changeSeat(id)(['enabled'], enabled => !enabled), false, disabledHint || help('helpSeat', 'meetingSeats')))
            }),
            h('div', { className: 'subsection' },
              h('div', { className: 'row council-synthesis-controls' },
                h('fieldset', { className: 'synthesis-mode' },
                  h('legend', null, t('synthesis')),
                  h('div', { className: 'synthesis-choices' },
                    h('label', { className: 'choice' }, h('input', {
                      type: 'radio', name: 'das-council-synthesis', value: 'independent', checked: !useMain, disabled: !enabled,
                      'aria-label': t('independentSynthesis'), ...describe(disabledHint || t('helpIndependentSynthesis')),
                      onChange: () => edit(['council', 'useMain'], false),
                    }), t('independentSynthesis')),
                    h('label', { className: 'choice' }, h('input', {
                      type: 'radio', name: 'das-council-synthesis', value: 'main', checked: useMain, disabled: !enabled,
                      'aria-label': t('useMain'), ...describe(disabledHint || help('helpUseMain', 'meetingResult')),
                      onChange: () => edit(['council', 'useMain'], true),
                    }), t('useMain')))))),
            useMain && h('div', { className: 'setting-line' }, note(t('mainUsed')), helpDetails(t, t('verify'))),
            !useMain && h('fieldset', { disabled: !enabled, 'aria-label': t('synthesizer'), className: 'stack' },
              h('div', { className: 'setting-line' }, h('h3', { tabIndex: 0, ...describe(disabledHint || help('helpSynthesizer', 'meetingResult')) }, t('synthesizer')),
                helpDetails(t, t('synthesizerLimits'))),
              opaque ? button(t('resetSynthesizer'), () => edit(['council', 'synthesizer'], completeScheme({}).council.synthesizer), {
                'data-setting': 'council.synthesizer.prompt', ...describe(t('helpIndependentSynthesis')),
              }) : h(React.Fragment, null,
                h(Route, { t, catalog, context: t('synthesizer'), a: synthesizer, disabled: !enabled, disabledHint,
                  update: (path, value) => editMany(c => c.council.useMain ? [] : [[['council', 'synthesizer', ...path], value]]),
                  toolScope: h(ToolScope, { t, value: synthesizer.externalTools, disabled: !enabled, disabledHint,
                    update: value => editMany(c => c.council.useMain ? [] : [[['council', 'synthesizer', 'externalTools'], value]]) }) }))),
            h('div', { className: 'grid subsection council-admission-controls' },
              h('label', null, h('span', null, t('admissionWait')), h('input', {
                'data-setting': 'council.admissionWaitMs', type: 'number', min: 1, max: maxAdmissionWaitMs, step: 1, disabled: !enabled,
                'aria-label': t('admissionWait'), ...describe(disabledHint || help('helpAdmissionWait', 'meetingStop')),
                value: council.admissionWaitMs, onChange: e => edit(['council', 'admissionWaitMs'], inputNumber(e.target.value)),
              })),
              h('label', null, h('span', null, t('councilWait')), h('input', {
                'data-setting': 'council.maxWaitMinutes', type: 'number', min: 1, max: councilWaitMinutes, step: 1, disabled: !enabled,
                'aria-label': t('councilWait'), ...describe(disabledHint || t('councilWaitHelp')),
                value: council.maxWaitMinutes, onChange: e => edit(['council', 'maxWaitMinutes'], inputNumber(e.target.value)),
              }))))))
    }

    function measureFooter(element) {
      if (!element || typeof ResizeObserver === 'undefined') return
      const section = element.closest('.das.settings')
      const observer = new ResizeObserver(() => section.style.setProperty('--das-footer', `${element.offsetHeight}px`))
      observer.observe(element)
      return () => observer.disconnect()
    }
    function ModelCheck({ t, page, actions }) {
      const check = page.modelCheck
      const running = check?.state === 'running'
      const report = check?.report
      const checkLabel = id => {
        if (id === 'main') return t('modelCheckMain')
        if (id === 'synthesis') return t('synthesizer')
        if (id.startsWith('seat-')) return `${t('seat')} ${id.slice(5)}`
        const [role, fallback] = id.split('-')
        return fallback ? `${t(role)} · ${t('fallback')} ${fallback}` : t(role)
      }
      const routeLines = item => item.provider && item.model ? h('dl', { className: 'model-route' },
        h('dt', null, `${t('modelCheckProvider')}:`), h('dd', null, item.provider),
        h('dt', null, `${t('model')}:`), h('dd', null, item.model)) : null
      function result(check) {
        if (!check) return h('span', { className: 'muted' }, '—')
        const status = check.status === 'passed' ? 'modelCheckPassed' : check.status === 'failed' ? 'modelCheckFailedStatus' : 'modelCheckSkipped'
        return h(React.Fragment, null,
          h('span', { className: 'model-check-status', 'data-check-status': check.status }, t(status)),
          check.effort !== undefined && h('small', null, check.effort),
          check.code && h('small', null, t(`modelCheck_${check.code}`)))
      }
      const formatLatency = formatsFor(t).number
      const latency = result => result.averageLatencyMs === undefined ? h('span', { className: 'muted' }, '—') : h(React.Fragment, null,
        fill(t('modelCheckLatencyValue'), formatLatency.format(result.averageLatencyMs)),
        h('small', null, fill(t('modelCheckSamples'), result.latencySamples)))
      const checks = report?.rows.map(row => row.modelCheck) ?? []
      const count = status => checks.filter(item => item.status === status).length
      const status = running ? t('modelCheckRunning') : check?.state === 'cancelled' ? t('modelCheckCancelled')
        : check?.state === 'busy' ? t('modelCheckBusy') : check?.state === 'failed' ? t('modelCheckFailed')
          : report && fill(t('modelCheckSummary'), count('passed'), count('failed'), count('skipped'))
      const columns = ['modelCheckTarget', 'model', 'modelCheckModel', 'modelCheckLatency']
      return h('div', { className: 'advanced-block stack model-check', id: 'auto-slim-model-check', 'data-auto-slim-model-check': '', tabIndex: -1, 'aria-label': t('modelCheckTitle') },
        h('div', { className: 'setting-line' }, h('h3', null, t('modelCheckTitle')),
          note(t('modelCheckCostShort')),
          status && h('small', { role: 'status' }, status),
          h('details', { className: 'model-check-help' }, h('summary', describe(t('modelCheckLatencyHint')), t('moreHelp')),
            note(t('modelCheckHelp')), note(t('modelCheckCost'))),
          running ? button(t('modelCheckCancel'), actions.cancelModelCheck) : button(t('modelCheckStart'), () => actions.checkModels(page), {
            disabled: !page.writable || page.saving || page.conflict || !page.checkPlan,
            ...describe(t(page.checkPlan ? 'modelCheckHelp' : 'temperatureError')),
          })),
        report?.interrupted && note(t('modelCheckDeadline')),
        report && h('div', { className: 'model-check-table-wrap', role: 'region', tabIndex: 0, 'aria-label': t('modelCheckTitle') },
          h('table', { className: 'model-check-table', 'aria-label': t('modelCheckTitle') },
            h('colgroup', null, [20, 48, 14, 18].map((width, i) => h('col', { key: i, style: { width: `${width}%` } }))),
            h('thead', null, h('tr', null, columns.map(key =>
              h('th', { key, scope: 'col', ...(key === 'modelCheckLatency' && { className: 'model-check-latency',
                title: t('modelCheckLatencyHint'), ...describe(t('modelCheckLatencyHint')) }) }, t(key))))),
            h('tbody', null, report.rows.map(item => h('tr', { key: item.id },
              h('th', { scope: 'row', className: 'model-check-row-head' }, checkLabel(item.id)),
              h('td', { 'data-label': t('model') }, routeLines(item) || '—'),
              h('td', { 'data-label': t('modelCheckModel') }, result(item.modelCheck)),
              h('td', { className: 'model-check-latency', 'data-label': t('modelCheckLatency') }, latency(item.modelCheck))))))),
      )
    }
    const settingsBackupLimit = 4 * 1024 * 1024
    function downloadSettings(blob) {
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'dsh-auto-slim-settings.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
    }
    function Advanced({ t, page, edit, actions }) {
      const { config, writable, saving, conflict } = page
      const locked = !writable || saving || conflict
      const trusted = config.externalToolPolicies.length
      const [backupError, setBackupError] = React.useState('')
      const fileRef = React.useRef(null)
      async function restoreFile(event) {
        const input = event.target
        const file = input.files?.[0]
        if (!file) return
        try {
          if (file.size > settingsBackupLimit) { setBackupError(t('restoreTooLarge')); return }
          if (actions.restore(page, JSON.parse(await file.text()), t('restoreConfirm'))) setBackupError('')
        } catch {
          setBackupError(t('restoreInvalid'))
        } finally {
          if ('value' in input) input.value = ''
        }
      }
      function saveBackup() {
        try {
          const value = actions.backup(page)
          if (!value) throw new Error()
          restore(value)
          const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' })
          if (blob.size > settingsBackupLimit) { setBackupError(t('backupTooLarge')); return }
          downloadSettings(blob)
          setBackupError('')
        } catch {
          setBackupError(t('backupInvalid'))
        }
      }
      return h('details', { id: 'auto-slim-advanced-tools', className: 'panel advanced-settings' },
        h('summary', describe(t('helpAdvanced')), t('advanced'),
          caption(`${t('policy')} ${trusted}`)),
        h('div', { className: 'stack advanced-body' },
          h('details', { className: 'settings-subsection' },
            h('summary', describe(t('helpPolicy')), t('policy'), caption(`${t('shared')} · ${t('policyScope')}`)),
            h('fieldset', { className: 'stack', disabled: locked }, note(t('policyHelp')),
              ids(t, config.externalToolPolicies, value => edit(['externalToolPolicies'], value), t('helpTrusted')))),
          h('div', { className: 'row backup-controls' },
            button(t('backup'), saveBackup, { disabled: locked, ...describe(t('helpBackup')) }),
            button(t('restore'), () => fileRef.current?.click(), { disabled: locked, ...describe(t('helpRestore')) }),
            h('input', {
              ref: fileRef, type: 'file', accept: 'application/json,.json', hidden: true, tabIndex: -1,
              'aria-label': t('restore'), ...describe(t('helpRestore')), onChange: restoreFile,
            })),
          backupError && h('p', { className: 'error', role: 'alert' }, backupError)))
    }
    function SlimRead({ t, enabled, config, edit, locked }) {
      const slimReadDisabled = locked || !enabled || !config.slimAutoRead
      const slimReadHint = key => !enabled ? t('helpSlimAutoRead') : !config.slimAutoRead ? t('helpSlimAutoReadOff') : t(key)
      return h('div', { className: 'panel stack slim-auto-read' },
        h('div', { className: 'setting-line' },
          toggle(t('slimAutoRead'), enabled && config.slimAutoRead !== false,
            () => edit(['slimAutoRead'], slimAutoRead => !slimAutoRead), true, t('helpSlimAutoRead'), locked || !enabled),
          ['slimAutoReadAlignReadLimit', 'slimAutoReadSpill'].map(field =>
            h('label', { key: field, className: 'check' }, h('input', {
              type: 'checkbox', 'aria-label': t(field), ...describe(slimReadHint(`help${field[0].toUpperCase()}${field.slice(1)}`)),
              checked: config[field], disabled: slimReadDisabled,
              onChange: slimReadDisabled ? undefined : e => edit([field], e.target.checked),
            }), t(field))),
          helpDetails(t, t('helpSlimAutoRead'))),
        slimReadDisabled && note(slimReadHint('helpSlimAutoReadOff')),
        h('div', { className: 'grid' }, slimReadBudgets.map(([field, min, max]) =>
          h('label', { key: field }, t(field), h('input', {
            type: 'number', min, max, step: 1, 'aria-label': t(field), 'data-setting': field,
            ...describe(slimReadHint(`help${field[0].toUpperCase()}${field.slice(1)}`)),
            value: config[field], disabled: slimReadDisabled,
            onChange: slimReadDisabled ? undefined : e => edit([field], inputNumber(e.target.value)),
          })))))
    }
    const memberGroupLabel = (t, group) => group === 'readOnly' ? t('memberReadOnly')
      : group === 'librarian' ? t('memberLibrarian') : t(group)
    const MEMBER_BUILTIN_TOOLS = new Set(['read', 'glob', 'grep', 'read_image', 'read_audio', 'read_video',
      'document_render', 'document_convert', 'document_recalculate', 'skill', 'web_search', 'web_fetch', 'platform_search',
      'write', 'edit', 'apply_patch', 'bash', 'cmd', 'pwsh', 'cua', 'job_kill', 'job_list', 'job_output',
      'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'plugin_manager', 'todo_write',
      'ask_user_question', 'present', 'create_goal', 'get_goal', 'update_goal', 'schedule_create', 'schedule_list',
      'schedule_view', 'schedule_edit', 'list_agents', 'wait_agent', 'interrupt_agent', 'list_subagent_models', 'send_message'])
    const MEMBER_PLUGIN_GROUPS = [
      { match: id => id.startsWith('agent_teams_'), key: 'agent-teams', label: 'AgentTeams' },
      { match: id => id.startsWith('archive_'), key: 'archive-manager', label: 'Archive Manager' },
      { match: id => id === 'boost', key: 'boost', label: 'Boost' },
      { match: id => ['list_peer_agents', 'send_agent_message', 'check_delivery'].includes(id), key: 'agent-message', label: 'Agent Message' },
      { match: id => id === 'remote_list_hosts', key: 'harness-remote', label: 'Remote' },
      { match: id => ['dsh_market_pro', 'dsh_mcp_pro', 'dsh_skills_pro'].includes(id), key: 'market-pro', label: 'Market Pro' },
      { match: id => id === 'live_compact_context', key: 'live-compact', label: 'Live Compact' },
      { match: id => id.startsWith('mnemon_'), key: 'mnemon', label: 'Mnemon' },
      { match: id => id.startsWith('exa_'), key: 'neartoken', label: 'Neartoken' },
    ]
    function MemberPermissions({ t, page, actions, scheme, config, editScheme, locked }) {
      const [group, setGroup] = React.useState('readOnly')
      const memberTools = page.memberTools
      const tools = memberTools.tools
      const loaded = Array.isArray(tools)
      const list = loaded ? tools : []
      const permissions = scheme.memberPermissions
      const custom = !!(permissions && Object.hasOwn(permissions, group) && permissions[group] !== undefined)
      const denied = new Set(custom ? memberPermissionDenyList(permissions[group]) : [])
      const stored = custom ? memberPermissionAllowList(permissions[group])
        .filter(id => !denied.has(id) && !isForcedDeniedMemberTool(id)) : []
      const storedSet = new Set(stored)
      const roles = memberGroupRoles[group]
      const writeGroup = group === 'designer' || group === 'fixer'
      const trusted = new Set(config.externalToolPolicies)
      const externalToolsOf = role => role === 'council' ? scheme.council?.synthesizer?.externalTools
        : role.startsWith('councillor-') ? scheme.council?.seats?.[role.slice('councillor-'.length)]?.externalTools
          : scheme.specialists?.[role]?.externalTools
      const serviceAllowed = (service, role) => {
        if (!writeGroup && !trusted.has(service)) return false
        const externalTools = externalToolsOf(role)
        return !Array.isArray(externalTools) || externalTools.includes(service)
      }
      const inheritedRoles = tool => {
        if (tool.required.includes(group)) return roles
        if (!tool.defaults.includes(group)) return []
        if (tool.kind === 'mcp') return roles.filter(role => serviceAllowed(tool.service, role))
        return roles
      }
      const isStored = tool => storedSet.has(tool.id) || (typeof tool.grantId === 'string' && storedSet.has(tool.grantId))
      const allowedTool = tool => {
        if (isForcedDeniedMemberTool(tool.id)) return false
        try { validateMemberPermissions({ [group]: [tool.id] }); return true } catch { return false }
      }
      const update = ids => editScheme([], now => setMemberPermissions(now, group, ids))
      function toolState(tool) {
        const blocked = !allowedTool(tool)
        const required = !blocked && tool.required.includes(group)
        const granted = inheritedRoles(tool).length
        const mixed = !blocked && !custom && !required && granted > 0 && granted < roles.length
        const checked = blocked ? false : required ? true : custom ? isStored(tool) : granted === roles.length
        return { required, mixed, checked, disabled: blocked || locked || required }
      }
      function groupSelection(items) {
        const selectable = items.filter(allowedTool)
        const toggleable = selectable.filter(tool => !tool.required.includes(group))
        const states = selectable.map(toolState)
        const count = states.filter(state => state.checked).length
        const partial = states.some(state => state.mixed)
        const checked = toggleable.length > 0 && count === selectable.length
        return { toggleable, checked, indeterminate: toggleable.length > 0 && !checked && (count > 0 || partial) }
      }
      function applySelection(tools, checked) {
        const allowed = tools.filter(allowedTool)
        if (locked || !allowed.length) return false
        const selected = new Set(stored)
        if (!custom) {
          for (const item of list) {
            if (item.required.includes(group) || !allowedTool(item)) continue
            if (inheritedRoles(item).length === roles.length) selected.add(item.id)
          }
        }
        for (const tool of allowed) {
          if (checked) selected.add(tool.id); else selected.delete(tool.id)
          if (typeof tool.grantId === 'string') selected.delete(tool.grantId)
        }
        update([...selected])
        return true
      }
      function toggle(tool, checked) {
        if (!allowedTool(tool) || locked || tool.required.includes(group)) return false
        applySelection([tool], checked)
        return true
      }
      const status = memberTools.status
      const hidden = custom && loaded ? stored.filter(id => !list.some(tool => tool.id === id || id === tool.grantId)).length : 0
      const groupOf = tool => {
        if (tool.kind === 'mcp' && tool.service) return { key: `mcp:${tool.service}`, label: fill(t('memberSourceMcp'), tool.service) }
        const rule = MEMBER_PLUGIN_GROUPS.find(item => item.match(tool.id))
        if (rule) return { key: rule.key, label: rule.label }
        if (MEMBER_BUILTIN_TOOLS.has(tool.id)) return { key: 'builtin', label: t('memberSourceBuiltin') }
        const prefix = tool.id.split('_')[0] || tool.id
        return { key: `plugin:${prefix}`, label: prefix }
      }
      const groupsMap = new Map()
      for (const tool of list) {
        const { key, label } = groupOf(tool)
        if (!groupsMap.has(key)) groupsMap.set(key, { key, label, items: [] })
        groupsMap.get(key).items.push(tool)
      }
      const groups = [...groupsMap.values()].sort((a, b) =>
        (a.key === 'builtin' ? 0 : 1) - (b.key === 'builtin' ? 0 : 1) || a.label.localeCompare(b.label))
      const toolCell = tool => {
        const { required, mixed, checked, disabled } = toolState(tool)
        return h('label', {
          key: tool.id,
          className: `member-tool${required ? ' is-required' : ''}${disabled ? ' is-disabled' : ''}${mixed ? ' is-mixed' : ''}`,
        },
          h('input', {
            type: 'checkbox', 'aria-label': tool.id, checked,
            ...(mixed ? { 'aria-checked': 'mixed' } : {}),
            disabled,
            ref: node => { if (node) node.indeterminate = mixed },
            onChange: disabled ? undefined : event => {
              if (toggle(tool, event.target.checked) === false) {
                event.target.checked = checked
                event.target.indeterminate = mixed
              }
            },
          }),
          h('span', { className: 'member-tool-id' }, tool.id))
      }
      return h('div', { className: 'panel stack member-permissions' },
        h('div', { className: 'row member-toolbar' },
          select(t('member'), group, memberGroups.map(key => [key, memberGroupLabel(t, key)]), value => setGroup(value), locked,
            { labelClass: 'member-group', ...describe(t('helpMember')) }),
          h('span', { className: 'grow' }),
          button(t('restoreGroupDefaults'), () => update(undefined), {
            disabled: locked || !custom, ...describe(t('helpRestoreGroup')),
          }),
          button(t('refreshTools'), actions.refreshMemberTools, {
            disabled: status === 'loading', ...describe(t('helpRefreshTools')),
          })),
        h('p', { className: 'note' }, t('memberRequiredTools')),
        status === 'idle' && h('p', { className: 'note', role: 'status' }, t('memberToolsIdle')),
        status === 'loading' && h('p', { className: 'note', role: 'status' }, t('memberToolsLoading')),
        status === 'noSession' && h('p', { className: 'error', role: 'alert' }, t('memberToolsNoSession')),
        status === 'error' && h('p', { className: 'error', role: 'alert' },
          t(loaded ? 'memberToolsRefreshError' : 'memberToolsError')),
        status === 'ready' && !list.length && h('p', { className: 'note' }, t('memberToolsEmpty')),
        hidden > 0 && h('p', { className: 'note member-hidden', role: 'status' }, fill(t('memberHidden'), hidden)),
        groups.length > 0 && h('table', { className: 'member-tool-table' },
          groups.map(group => {
            const rows = []
            for (let index = 0; index < group.items.length; index += 2) rows.push(group.items.slice(index, index + 2))
            const selection = group.key === 'builtin' ? null : groupSelection(group.items)
            const groupDisabled = selection && (locked || !selection.toggleable.length)
            return h('tbody', { key: group.key }, rows.map((row, index) => h('tr', { key: `${group.key}:${index}` },
              index === 0 && h('th', { scope: 'rowgroup', rowSpan: rows.length },
                selection
                  ? h('label', { className: `member-tool${groupDisabled ? ' is-disabled' : ''}` },
                    h('input', {
                      type: 'checkbox', 'aria-label': fill(t('memberSelectGroup'), group.label),
                      checked: selection.checked,
                      ...(selection.indeterminate ? { 'aria-checked': 'mixed' } : {}),
                      disabled: groupDisabled,
                      ref: node => { if (node) node.indeterminate = selection.indeterminate },
                      onChange: groupDisabled ? undefined : event => {
                        if (!applySelection(selection.toggleable, event.target.checked)) {
                          event.target.checked = selection.checked
                          event.target.indeterminate = selection.indeterminate
                        }
                      },
                    }),
                    h('span', null, group.label))
                  : group.label),
              row.map((tool, column) => h('td', { key: `${group.key}:${index * 2 + column}:${tool.id}` }, toolCell(tool))))))
          })))
    }
    const tabs = ['general', 'specialists', 'council', 'memberPermissions', 'other']
    function Delegation({ t, page, actions, hint }) {
      const [tab, setTab] = React.useState('general')
      const [open, setOpen] = React.useState(null)
      const [target, setTarget] = React.useState(null)
      const bar = React.useRef(null)
      React.useEffect(actions.mount, [actions])
      const { config, writable, catalog, dirty, conflict, notice, saving } = page
      const issues = page.issues.filter(item => item.reason !== 'catalogLoading')
      const checking = issues.length !== page.issues.length
      const scheme = schemeOf(config)
      const { auto, mainEffort, council } = scheme
      const enabledCount = roles.filter(id => scheme.specialists[id].enabled).length
      const counts = { specialists: `${enabledCount}/${roles.length}`, council: `${enabledSeats(council).length}/${seats.length}` }
      const entryHint = !config.enabled ? 'masterOff' : !enabledCount ? 'noRole' : scheme.specialistsFirst ? 'firstOn' : 'firstOff'
      const editMany = changesFor => actions.edit(page, changesFor)
      const edit = (path, value) => editMany(() => [[path, value]])
      const editSchemeMany = changesFor => editMany(current => {
        const index = current.schemes.findIndex(s => s.id === scheme.id)
        return changesFor(current.schemes[index]).map(([path, value]) => [['schemes', index, ...path], value])
      })
      const editScheme = (path, value) => editSchemeMany(() => [[path, value]])
      const needsCatalog = tab !== 'general' || open || !mainModes.includes(mainEffort) || (auto.mode === 'model' && typeof judgeRoute(auto.judgeModel) !== 'string') ||
        (council.enabled && (enabledSeats(council).some(id => needsLevels(council.seats[id])) ||
          (!council.useMain && needsLevels(council.synthesizer)))) || roles.some(role => {
        const a = scheme.specialists[role]
        return a.enabled && (needsLevels(a) || a.fallbacks.length)
      })
      React.useEffect(() => {
        if (needsCatalog) actions.ensureCatalog()
      }, [needsCatalog, catalog.status, actions])
      const issue = issues[0]
      const error = conflict ? t('conflict') : notice === 'failed' ? t(notice) : issue &&
        [issue.scheme && title(issue.scheme, t), t(issue.tab), issue.role && t(issue.role), issue.seat, issue.i ? `${t('fallback')} ${issue.i}` : '', t(issue.reason)].filter(Boolean).join(' · ')
      const status = saving ? 'saving' : !writable ? 'readonly' : dirty ? (notice === 'restored' ? notice : 'dirty') : notice
      const saveHint = saving ? 'saving' : !writable ? 'readonly' : conflict ? 'conflict' : issue ? 'helpSaveInvalid' : checking ? 'catalogLoading' : dirty ? 'helpSave' : 'helpSaveClean'
      const mainLabel = mainEffort === 'follow' ? t('unchanged') : mainEffort === 'default' ? t('default') : mainEffort === 'dynamic' ? t('dynamic') : effortLabel(t, mainEffort, catalog.levels.find(level => level.id === mainEffort)?.name)
      const overview = config.enabled
        ? `${t(scheme.delegationStrategy)} · ${mainLabel}${mainEffort === 'dynamic' ? ` · Auto: ${t(auto.mode === 'local' ? 'local' : 'judge')}` : ''}`
        : t('off')
      const locked = !writable || saving || conflict
      const switchPreset = issue?.schemeId && issue.schemeId !== scheme.id
      function locate() {
        if (switchPreset) edit(['activeScheme'], issue.schemeId)
        setTab(issue.tab)
        if (issue.tab === 'specialists') setOpen(issue.role)
        setTarget(issue)
      }
      React.useEffect(() => {
        if (!target || (target.schemeId && target.schemeId !== scheme.id)) return
        const section = bar.current?.closest('.das.settings')
        const panel = section?.querySelector(`#das-panel-${tab}`)
        if (!panel) return
        let field = panel.querySelector(`[data-setting="${target.path}"]`)
        if (target.path === 'scheme') field = panel.querySelector('.preset-select select')
        if (target.path === 'externalToolPolicies') field = panel.querySelector('.advanced-settings textarea')
        if (target.tab === 'council' && (!field || field.matches(':disabled'))) {
          field = panel.querySelector(council.enabled ? `.council-seat-row${target.seat ? `[data-seat="${target.seat}"]` : ''} .switch` : '.switch')
        }
        if (target.path.startsWith('auto.') && auto.mode === 'local') field = panel.querySelector('[data-setting="auto.mode"]')
        if (!field || field.matches(':disabled')) field = panel.querySelector('.switch, select:not(:disabled)')
        for (let parent = field?.parentElement; parent && parent !== panel; parent = parent.parentElement) {
          if (parent.tagName === 'DETAILS') parent.open = true
        }
        field?.focus()
        field?.scrollIntoView({ block: 'center' })
        setTarget(null)
      }, [target, tab, scheme.id])
      function navigate(event, index) {
        const next = { Home: 0, End: tabs.length - 1, ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - 1, ArrowDown: index + 1 }[event.key]
        if (next === undefined) return
        event.preventDefault()
        const position = (next + tabs.length) % tabs.length
        setTab(tabs[position])
        event.currentTarget.parentElement.children[position].focus()
      }
      const panel = (key, ...children) => h('fieldset', { id: `das-panel-${key}`, role: 'tabpanel', 'aria-labelledby': `das-tab-${key}`,
        className: 'stack', hidden: tab !== key, disabled: locked }, ...children)
      const editing = fill(t('editing'), title(scheme, t))
      return h(React.Fragment, null,
        h('div', { className: 'overview-head' },
          h('div', null, h('h2', null, t('nav')), h('small', { className: 'overview-summary' }, overview)),
          h('div', null, page.active.id !== scheme.id && `${fill(t('active'), title(page.active, t))} → `,
            tab === 'general' ? editing : button(editing, () => { setTab('general'); setTarget({ path: 'scheme' }) },
              { className: 'quiet preset-link', ...describe(t('helpScheme')) }), dirty && ` · ${t('dirty')}`)),
        h('div', { ref: bar, role: 'tablist', 'aria-label': t('nav') }, tabs.map((key, i) => {
          const total = issues.filter(item => item.tab === key).length
          return button(h(React.Fragment, null, t(key), counts[key] && h('span', { className: 'tab-count' }, ` ${counts[key]}`),
            !!total && h('span', { className: 'error' }, ` !${total}`)), () => setTab(key), {
            key, id: `das-tab-${key}`, role: 'tab', 'aria-controls': `das-panel-${key}`, 'aria-selected': tab === key,
            tabIndex: tab === key ? 0 : -1, onKeyDown: event => navigate(event, i), ...describe(t('helpTabs')),
          })
        })),
        tab !== 'general' && page.modelCheck?.state === 'running' && h('small', { role: 'status' }, t('modelCheckRunning')),
        panel('general',
          h('div', { className: 'panel stack overview-panel' },
            row(toggle(t('enabled'), config.enabled, () => edit(['enabled'], enabled => !enabled), true, t('helpEnabled')), note(t('shared'))),
            !config.enabled && note(t('masterOff')),
            h(Schemes, { key: scheme.id, t, scheme, config, edit, editScheme, editMany, locked,
              add: clone => actions.addScheme(page, clone, clone ? title(scheme, t) : t('scheme')) })),
          h(ModelCheck, { t, page, actions }),
          h(Advanced, { t, page, edit, actions })),
        panel('specialists',
          h('div', { className: 'panel stack roles' },
            h('div', { className: 'row delegation-controls' },
              toggle(t('first'), scheme.specialistsFirst, () => editScheme(['specialistsFirst'], enabled => !enabled), true, t('helpFirst')),
              select(t('strategy'), scheme.delegationStrategy, strategies.map(k => [k, t(k), helpFor(t, k)]),
                value => editScheme(['delegationStrategy'], value), false, { labelClass: 'delegation-strategy', ...describe(t('helpStrategy')) }),
              h('details', { className: 'inline-help' }, h('summary', describe(t('helpSettingsGuide')), t('settingsGuide')),
                h('div', { className: 'guide' }, note(t(entryHint)), note(t('timing')), note(t('dispatch')), note(t('manualHint')),
                  config.enabled && enabledCount > 0 && note(helpFor(t, scheme.delegationStrategy)), note(t('modelPriority'))))),
            (!config.enabled || !enabledCount) && note(t(entryHint)),
            roleOrder.map(role => h(Role, { key: `${scheme.id}:${role}`, t, catalog, role, assignment: scheme.specialists[role], editScheme,
              issue: issues.find(item => item.scheme === scheme && item.role === role), expanded: open === role, expand: () => setOpen(open === role ? null : role) })))),
        panel('council', h(Council, { key: scheme.id, t, catalog, council, edit: editScheme, editMany: editSchemeMany,
          issues: issues.filter(item => item.scheme === scheme) })),
        panel('memberPermissions', tab === 'memberPermissions' && h(MemberPermissions, { t, page, actions, scheme, config, editScheme, locked })),
        panel('other', h(SlimRead, { t, enabled: config.enabled, config: scheme, edit: editScheme, locked }),
          h(EffortSettings, { key: scheme.id, t, catalog, config: scheme, edit: editScheme, load: actions.ensureCatalog })),
        h('footer', { className: 'stack', ref: measureFooter },
          row(h('div', { className: 'row catalog-status' },
              h('p', { role: catalog.status === 'error' ? 'alert' : undefined, className: catalog.status === 'error' ? 'error' : 'note' },
                catalog.status === 'error' ? t('catalogError') : catalog.status === 'loading' ? t('catalogLoading') : catalog.partial ? t('partial') : catalog.status === 'ready' && !catalog.groups.length && t('empty')),
              button(t('refresh'), actions.load, { className: 'quiet', disabled: locked, ...describe(t('helpRefresh')) })),
            h('details', { className: 'settings-help-access' }, h('summary', describe(t('helpIdle')), t('settingsHelp')), note(t('helpIdle'))),
            h('div', { className: 'grow', role: error ? 'alert' : 'status' }, error ? h('p', { className: 'error' }, error) : status && note(t(status))),
            issue?.path && !locked && button(switchPreset ? fill(t('locatePreset'), title(issue.scheme, t)) : t('locate'), locate, describe(t('helpLocate'))),
            dirty && button(t('discard'), () => actions.discard(page, t('helpDiscard')), { disabled: saving, ...describe(t(saving ? 'saving' : 'helpDiscard')) }),
            button(t('save'), actions.save, { className: 'primary', disabled: !dirty || saving || !writable || conflict || !!issue || checking, ...describe(t(saveHint)) })),
          h('aside', { className: 'help', 'data-auto-slim-help': '', 'data-active': !!hint, 'aria-hidden': true }, hint || t('helpIdle'))))
    }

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

    const sessionRequestDeadlineMs = 15_000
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
        let timer, expired = false
        try {
          const incoming = fetch(`api/dsh-auto-slim/session?sessionId=${encodeURIComponent(id)}`, {
            signal: pending.signal, mode: 'same-origin', cache: 'no-store',
            ...patch ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) } : { method: 'GET' },
          }).then(async response => ({ response, result: await response.json() }))
          const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => { expired = true; pending.abort(); reject(new Error()) }, sessionRequestDeadlineMs)
          })
          const { response, result } = await Promise.race([incoming, deadline])
          if (!response.ok) {
            if (patch?.mainEffort && result?.error === 'unsupported_effort') error = 'effortRejected'
            if (patch?.mainEffort && result?.error === 'effort_unavailable') error = 'effortUnavailable'
            throw new Error()
          }
          const { enabled, mainEffort, effortStatus, schemes, schemeId, schemeInvalid } = result
          if (typeof enabled !== 'boolean' || typeof mainEffort !== 'string' || !mainEffort ||
            (patch?.enabled !== undefined && enabled !== patch.enabled) || (patch?.mainEffort && mainEffort !== patch.mainEffort) ||
            (patch?.schemeId !== undefined && schemeId !== patch.schemeId)) throw new Error()
          const value = { enabled, mainEffort, effortStatus }
          if (schemes !== undefined) {
            if (!Array.isArray(schemes) || schemeId === undefined ||
              (schemeId !== null && (typeof schemeId !== 'string' || schemeId === '')) ||
              (schemeInvalid !== undefined && typeof schemeInvalid !== 'boolean')) throw new Error()
            const list = [], seen = new Set()
            for (const scheme of schemes) {
              if (!scheme || typeof scheme !== 'object' || Array.isArray(scheme) ||
                typeof scheme.id !== 'string' || scheme.id === '' || seen.has(scheme.id) ||
                (scheme.name !== undefined && scheme.name !== null && typeof scheme.name !== 'string')) throw new Error()
              seen.add(scheme.id)
              list.push({ id: scheme.id, name: typeof scheme.name === 'string' ? scheme.name : '' })
            }
            if (enabled !== (schemeId !== null) || (schemeId !== null && !seen.has(schemeId)) ||
              (schemeInvalid === true && schemeId !== null)) throw new Error()
            value.schemes = list
            value.schemeId = schemeId
            if (schemeInvalid === true) value.schemeInvalid = true
          }
          if (!pending.signal.aborted) publish({ epoch, value })
        } catch {
          if (active !== pending || (pending.signal.aborted && !expired)) return
          if (expired && patch) {
            error = 'sessionWriteUnconfirmed'
            publish({ epoch, error })
          } else {
            publish({ epoch, value: previous, error })
          }
          if (mounts) return error
        } finally {
          clearTimeout(timer)
          unsubscribe()
          if (active === pending) active = null
        }
      }
      return {
        source: { getSnapshot: () => state, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } },
        mount(epoch) {
          mounts++
          void request(epoch)
          return () => {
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
    function SessionControls({ usePage, useSlimOptions, useSlimDirectory, sessionOptions: api, t, locked, reportFailure }) {
      const epoch = usePage(state => state.epoch)
      const view = useSlimOptions(state => state)
      const directory = useSlimDirectory(state => state)
      React.useEffect(() => api.mount(epoch), [api, epoch])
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
      const retained = level || effortLabel(t, value.mainEffort)
      const catalogIssue = !model && (directory.routable === null ? catalogError(directory) : 'missing')
      const application = value.effortStatus === 'failed' ? 'effortFailed' : value.effortStatus === 'pending' && 'effortPending'
      const unavailable = !level && (catalogIssue || 'unsupported')
      const schemeMode = Array.isArray(value.schemes)
      const issue = error || (value.schemeInvalid && 'schemeInvalid') || (value.enabled && (application || unavailable))
      const feedback = issue && (issue === 'catalogLoading' || issue === 'effortPending'
        ? h('small', { role: 'status' }, t(issue))
        : h('p', { className: 'error', role: 'alert' }, t(issue)))
      const effortControl = disabled => select(t('thinking'), value.mainEffort, choices, mainEffort => {
        if (choices.some(([id]) => id === mainEffort)) return save({ mainEffort })
      }, disabled, { labelClass: 'scheme-control', retained })
      if (schemeMode) {
        const schemes = [['', t('schemeOff')], ...value.schemes.map(s => [s.id, s.name.trim() ? s.name : s.id])]
        return h('div', { className: 'das menu' },
          select('Auto Slim', value.schemeId ?? '', schemes, schemeId => {
            const next = schemeId === '' ? null : schemeId
            if (next === value.schemeId) return
            return save({ schemeId: next })
          }, blocked, { labelClass: 'scheme-control', allowEmpty: true }),
          effortControl(blocked || !value.enabled),
          feedback)
      }
      return h('div', { className: 'das menu' },
        button(h(React.Fragment, null,
          h('span', null, 'Auto Slim', h('small', null, t('scope'))), h('i', { 'aria-hidden': true })),
        () => save({ enabled: !value.enabled }),
        { className: 'switch', role: 'switch', 'aria-checked': value.enabled, disabled: blocked }),
        value.enabled && effortControl(blocked || !value.enabled),
        feedback)
    }
    function ModelMenu(props) {
      return props.sessionOptions?.id && props.sessionOptions.id === props.sessionId ? h(SessionControls, props) : null
    }

    const councilRoles = ['council', ...seats.map(id => `councillor-${id}`)]
    function roleTitle(role, t) {
      if (roles.includes(role)) return t(role)
      return role === 'council' ? t('synthesis') : `${t('seatName')} ${role.slice('councillor-'.length)}`
    }

    const breakdowns = ['byModel', 'byAgent', 'byEffort']
    const usageTimeoutMs = 13000
    const formatters = new Map()
    const finiteNumber = value => typeof value === 'number' && Number.isFinite(value)
    const callsOf = bucket => Number.isSafeInteger(bucket?.calls) && bucket.calls > 0 ? bucket.calls : 0
    const reportedCount = (bucket, key) => {
      const count = bucket?.[key]
      return Number.isSafeInteger(count) && count >= 0 && count <= callsOf(bucket) ? count : 0
    }
    const fill = (template, ...values) => values.reduce((text, value, index) => text.replace(`{${index}}`, value), template)
    function formatsFor(t) {
      let tag = 'en-US'
      try {
        if (typeof t === 'function' && typeof t('localeTag') === 'string') tag = t('localeTag')
      } catch {  }
      let entry = formatters.get(tag)
      if (!entry) {
        const options = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
        const shortOptions = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
        const zonedOptions = { ...options, timeZoneName: 'short' }
        try {
          entry = {
            number: new Intl.NumberFormat(tag),
            duration: new Intl.NumberFormat(tag, { maximumFractionDigits: 1 }),
            percent: new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits: 1 }),
            date: new Intl.DateTimeFormat(tag, options),
            shortDate: new Intl.DateTimeFormat(tag, shortOptions),
            zonedDate: new Intl.DateTimeFormat(tag, zonedOptions),
          }
        } catch {
          entry = {
            number: new Intl.NumberFormat('en-US'),
            duration: new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }),
            percent: new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }),
            date: new Intl.DateTimeFormat('en-US', options),
            shortDate: new Intl.DateTimeFormat('en-US', shortOptions),
            zonedDate: new Intl.DateTimeFormat('en-US', zonedOptions),
          }
        }
        formatters.set(tag, entry)
      }
      return entry
    }
    const validTime = ms => finiteNumber(ms) && ms > 0 && ms <= 8640000000000000
    const formatTime = (ms, t) => validTime(ms) ? formatsFor(t).date.format(new Date(ms)) : '—'
    const formatShortTime = (ms, t) => validTime(ms) ? formatsFor(t).shortDate.format(new Date(ms)) : '—'
    const formatZonedTime = (ms, t) => validTime(ms) ? formatsFor(t).zonedDate.format(new Date(ms)) : ''

    function promptInfo(bucket) {
      const keys = ['inputTokens', 'cacheRead', 'cacheWrite']
      const present = keys.filter(key => finiteNumber(bucket?.[key]))
      if (!present.length) return { value: finiteNumber(bucket?.promptTokens) ? bucket.promptTokens : null, complete: false }
      return {
        value: present.reduce((sum, key) => sum + bucket[key], 0),
        complete: present.length === keys.length,
      }
    }
    function inputInfo(bucket) {
      const prompt = promptInfo(bucket)
      const calls = callsOf(bucket)
      return {
        value: prompt.value,
        complete: prompt.complete && reportedCount(bucket, 'cacheReadReportedCalls') === calls &&
          reportedCount(bucket, 'cacheWriteReportedCalls') === calls,
      }
    }
    function cacheInfo(bucket, field) {
      const calls = callsOf(bucket)
      const count = reportedCount(bucket, `${field}ReportedCalls`)
      const value = bucket?.[field]
      if (!finiteNumber(value)) return { state: 'missing', count }
      if (count === 0) return { state: 'unreported', count }
      return { state: count < calls ? 'partial' : 'full', count, value }
    }
    function hitRateInfo(bucket) {
      const calls = callsOf(bucket)
      const read = reportedCount(bucket, 'cacheReadReportedCalls')
      const write = reportedCount(bucket, 'cacheWriteReportedCalls')
      const prompt = promptInfo(bucket)
      const promptTokens = finiteNumber(bucket?.promptTokens) ? bucket.promptTokens : prompt.value
      const flag = bucket?.cacheHitRateComplete
      const complete = flag === true ? true
        : flag === false ? false
          : read === calls && write === calls && prompt.complete
      const promptZero = finiteNumber(promptTokens) && promptTokens <= 0
      const cacheCovered = read === calls && write === calls
      const sample = Object.hasOwn(bucket ?? {}, 'cacheHitRateReportedCalls') ? reportedCount(bucket, 'cacheHitRateReportedCalls') : null
      const raw = bucket?.cacheHitRate
      const validRate = finiteNumber(raw) && raw >= 0 && raw <= 1
      const hasPrompt = finiteNumber(promptTokens) && promptTokens > 0
      if (complete && hasPrompt && validRate && (sample === null || sample === calls)) {
        return { state: 'full', value: raw, read, write, calls, sample, noPrompt: false }
      }
      if (hasPrompt && validRate && (sample !== null ? sample > 0 : read > 0 && finiteNumber(bucket?.cacheRead))) {
        return { state: 'partial', value: raw, read, write, calls, sample, noPrompt: false }
      }
      const noPrompt = promptZero && (sample === null ? cacheCovered || flag === true : sample === calls && write === calls) &&
        (prompt.complete || finiteNumber(bucket?.promptTokens))
      return { state: noPrompt ? 'noPrompt' : 'missing', value: null, read, write, calls, sample, noPrompt }
    }
    function reasoningInfo(bucket) {
      const calls = callsOf(bucket)
      const raw = bucket?.reasoningReportedCalls
      const valid = Number.isSafeInteger(raw) && raw >= 0 && raw <= calls
      let count = valid ? raw : null
      if (count === null && bucket?.reasoningComplete === true) count = calls
      if (count === null || count === 0) return { state: 'unreported', count: 0, reported: count }
      const full = count === calls && bucket?.reasoningComplete !== false
      const value = finiteNumber(bucket?.reasoningTokens) ? bucket.reasoningTokens : null
      if (value === null) return { state: 'missing', count, full, reported: count }
      return { state: full ? 'full' : 'partial', count, value, reported: count }
    }
    function bucketView(bucket, t) {
      const f = formatsFor(t)
      const calls = callsOf(bucket)
      if (!calls) return { empty: true, calls: 0 }
      const num = value => finiteNumber(value) ? f.number.format(value) : '—'
      const coverage = count => fill(t('coverageValue'), f.number.format(count), f.number.format(calls))
      const input = inputInfo(bucket)
      const cacheRead = cacheInfo(bucket, 'cacheRead')
      const cacheWrite = cacheInfo(bucket, 'cacheWrite')
      const rate = hitRateInfo(bucket)
      const reasoning = reasoningInfo(bucket)
      const marked = (cell, title) => ({ ...cell, mark: t('partialShort'), markTitle: title })
      const cacheCell = (info, coverageKey) => {
        if (info.state === 'unreported') return { text: t('unreported'), tone: 'muted' }
        const partial = info.count > 0 && info.count < calls
        const cell = info.state === 'missing'
          ? { text: '—', tone: 'muted', hint: partial ? coverage(info.count) : null }
          : { text: num(info.value), hint: info.state === 'partial' ? coverage(info.count) : null }
        return partial ? marked(cell, fill(t(coverageKey), f.number.format(info.count), f.number.format(calls))) : cell
      }
      const readCoverage = fill(t('cacheReadCoverage'), f.number.format(rate.read), f.number.format(calls))
      const writeCoverage = fill(t('cacheWriteCoverage'), f.number.format(rate.write), f.number.format(calls))
      const rateText = rate.value === null ? '—' : `${rate.state === 'partial' ? '≈' : ''}${f.percent.format(rate.value)}`
      const rateCell = {
        text: rateText,
        tone: rate.value === null ? 'muted' : undefined,
        hint: rate.state === 'full' ? null
          : rate.state === 'partial'
            ? fill(t('ratePartialHint'), f.number.format(rate.read), f.number.format(calls), f.number.format(rate.write), f.number.format(calls))
            : rate.state === 'noPrompt' ? t('noPrompt') : `${readCoverage} · ${writeCoverage}`,
        rate,
      }
      let reasoningCell
      if (reasoning.state === 'unreported') reasoningCell = { text: t('unreported'), tone: 'muted' }
      else if (reasoning.state === 'missing') {
        reasoningCell = { text: '—', tone: 'muted', hint: reasoning.full ? null : coverage(reasoning.count) }
        if (!reasoning.full) reasoningCell = marked(reasoningCell, fill(t('reasoningCoverageTitle'), f.number.format(reasoning.count), f.number.format(calls)))
      } else {
        reasoningCell = { text: num(reasoning.value), hint: reasoning.state === 'partial' ? coverage(reasoning.count) : null }
        if (reasoning.state === 'partial') reasoningCell = marked(reasoningCell, fill(t('reasoningCoverageTitle'), f.number.format(reasoning.count), f.number.format(calls)))
      }
      return {
        empty: false, calls, input, cacheRead, cacheWrite, rate, reasoning,
        inputTotal: {
          text: input.value === null ? '—' : num(input.value),
          tone: input.value === null ? 'muted' : undefined,
          hint: input.complete ? null : t('inputPartial'),
          ...(input.complete ? {} : marked({}, t('inputPartialTitle'))),
        },
        cacheHit: cacheCell(cacheRead, 'cacheReadCoverageTitle'),
        cacheHitRate: rateCell,
        outputTokens: { text: num(bucket?.outputTokens), tone: finiteNumber(bucket?.outputTokens) ? undefined : 'muted' },
        reasoningTokens: reasoningCell,
      }
    }
    function RateMeter({ t, rate }) {
      const f = formatsFor(t)
      const label = t('cacheHitRate')
      const read = f.number.format(rate.read)
      const write = f.number.format(rate.write)
      const calls = f.number.format(rate.calls)
      const hasValue = rate.value !== null
      const percent = hasValue ? f.percent.format(rate.value) : null
      const description = rate.state === 'full'
        ? fill(t('rateValueFull'), percent, read, calls, write, calls)
        : rate.state === 'partial'
          ? fill(t('rateValuePartial'), percent, read, calls, write, calls)
          : rate.state === 'noPrompt'
            ? fill(t('rateValueNoPrompt'), read, calls, write, calls)
            : fill(t('rateValueMissing'), read, calls, write, calls)
      const valueText = hasValue ? `${rate.state === 'partial' ? '≈' : ''}${percent}` : '—'
      const fraction = hasValue ? Math.max(0, Math.min(1, rate.value)) : 0
      const sample = rate.sample === null ? '' : ` · ${fill(t('cacheRateSample'), f.number.format(rate.sample), calls)}`
      const meterTitle = `${label} · ${description}${sample}`
      const accessibleDescription = rate.sample === null ? description : `${description} ${t('cacheRateMethod')}${sample}`
      return h('span', { className: 'rate-meter', 'data-state': rate.state, title: meterTitle },
        h('span', {
          className: 'rate-track', role: hasValue ? 'meter' : 'img',
          'aria-label': hasValue ? label : meterTitle, title: meterTitle,
          ...(hasValue ? {
            'aria-valuemin': 0, 'aria-valuemax': 100,
            'aria-valuenow': Math.round(fraction * 1000) / 10,
            'aria-valuetext': accessibleDescription,
          } : {}),
        }, hasValue && h('span', { className: 'rate-fill', style: { width: `${fraction * 100}%` } })),
        h('span', { className: hasValue ? 'rate-value' : 'rate-value cell-muted', 'aria-hidden': true }, valueText))
    }

    function Metrics({ t, bucket }) {
      const view = bucketView(bucket, t)
      if (view.empty) return h('p', { className: 'stats-empty' }, t('noCalls'))
      const f = formatsFor(t)
      const num = value => finiteNumber(value) ? f.number.format(value) : '—'
      const cacheDetail = info => {
        if (info.state === 'unreported') return t('unreported')
        const partial = info.count > 0 && info.count < view.calls
          ? h('small', null, ` · ${t('cachePartial')}${f.number.format(info.count)} / ${f.number.format(view.calls)}`) : null
        return [info.state === 'missing' ? '—' : num(info.value), partial]
      }
      const reasoningDetail = view.reasoning.state === 'unreported' ? t('unreported') : [
        view.reasoning.state === 'missing' ? '—' : num(view.reasoning.value),
        view.reasoning.state === 'partial'
          ? h('small', null, ` · ${fill(t('coverageValue'), f.number.format(view.reasoning.count), f.number.format(view.calls))}`) : null,
      ]
      const rows = [
        ['inputTokens', num(bucket?.inputTokens)],
        ['outputTokens', view.outputTokens.text],
        ['cacheRead', cacheDetail(view.cacheRead)],
        ['cacheWrite', cacheDetail(view.cacheWrite)],
        ['cacheHitRate', view.cacheHitRate.hint ? [view.cacheHitRate.text, h('small', null, ` · ${view.cacheHitRate.hint}`)] : view.cacheHitRate.text],
        ['calls', f.number.format(view.calls)],
        ['reasoningTokens', reasoningDetail],
        ['reasoningReportedCalls', view.reasoning.reported !== null
          ? `${f.number.format(view.reasoning.reported)} / ${f.number.format(view.calls)}` : '—'],
      ]
      return h('dl', { className: 'metrics' }, rows.map(([key, value]) =>
        h('div', { key, 'data-metric': key }, h('dt', null, t(key)), h('dd', null, value))))
    }
    function KeyStats({ t, bucket }) {
      const view = bucketView(bucket, t)
      if (view.empty) return h('p', { className: 'stats-empty', 'data-empty-bucket': '' }, t('noCalls'))
      const stats = [
        ['inputTotal', view.inputTotal], ['cacheHit', view.cacheHit], ['cacheHitRate', view.cacheHitRate],
        ['outputTokens', view.outputTokens], ['reasoningTokens', view.reasoningTokens],
      ]
      return h('dl', { className: 'stats' }, stats.map(([key, cell]) => h('div', { key, className: 'stat', 'data-stat': key },
        h('dt', null, t(key)),
        h('dd', null,
          key === 'cacheHitRate'
            ? h(RateMeter, { t, rate: view.rate })
            : [
                h('span', { key: 'value', className: cell.tone === 'muted' ? 'cell-value cell-muted' : 'cell-value' }, cell.text),
                cell.hint && h('small', { key: 'hint', className: 'cell-hint' }, cell.hint),
              ]))))
    }
    const isKnownAgentType = label => label === 'main' || roles.includes(label) || label === 'council' ||
      (label.startsWith('councillor-') && label.length > 'councillor-'.length)
    function agentTypeTitle(label, t) {
      if (label === 'main') return t('agentMain')
      return isKnownAgentType(label) ? roleTitle(label, t) : t('otherAgent')
    }
    const effortName = (label, t) => label === 'default' ? t('effortUnknown') : label
    function rowTitle(source, label, t) {
      if (source === 'byAgentType') return agentTypeTitle(label, t)
      if (source === 'council') return councilRoles.includes(label) ? roleTitle(label, t) : t('otherAgent')
      if (source === 'byEffort') return effortName(label, t)
      return label
    }
    const roleSourceKey = source => source === 'registered' ? 'roleRegistered' : source === 'derived' ? 'roleDerived' : 'roleSourceUnknown'
    function compareRows(a, b) {
      const left = finiteNumber(a.row.totalTokens) ? a.row.totalTokens : -Infinity
      const right = finiteNumber(b.row.totalTokens) ? b.row.totalTokens : -Infinity
      if (left !== right) return left < right ? 1 : -1
      if (a.row.label !== b.row.label) return a.row.label < b.row.label ? -1 : 1
      return a.index - b.index
    }
    const sortRows = rows => rows.map((row, index) => ({ row, index })).sort(compareRows).map(entry => entry.row)
    function prepareModels(rows, { source, group, t, query, withEfforts }) {
      return rows.map((row, index) => {
        const title = rowTitle(source, row.label, t)
        const efforts = (withEfforts && group !== 'byEffort' && Array.isArray(row.efforts) ? sortRows(row.efforts) : [])
          .map(effort => ({ row: effort, title: effortName(effort.label, t) }))
        const aliases = [row.label]
        if (source === 'byAgentType' && !isKnownAgentType(row.label)) aliases.push('other', 'unknown', t('otherAgent'))
        const selfMatch = !query || aliases.some(alias => alias.toLowerCase().includes(query)) || title.toLowerCase().includes(query)
        const effortMatches = query
          ? efforts.filter(effort => effort.row.label.toLowerCase().includes(query) || effort.title.toLowerCase().includes(query)) : []
        return {
          row, index, title, key: `${source}:${row.label}`, efforts, effortMatches, selfMatch,
          visible: selfMatch || effortMatches.length > 0,
          gap: Number.isSafeInteger(row.unreported) && row.unreported > 0 ? row.unreported : 0,
          roleSource: source === 'byAgentType' && typeof row.roleSource === 'string' ? row.roleSource : null,
          view: bucketView(row, t),
        }
      }).filter(model => model.visible).sort(compareRows)
    }
    function MetricCells({ t, bucket, view }) {
      const f = formatsFor(t)
      const cells = [
        ['calls', { text: f.number.format(view.calls) }],
        ['totalTokens', finiteNumber(bucket.totalTokens) ? { text: f.number.format(bucket.totalTokens) } : { text: '—', tone: 'muted' }],
        ['inputTotal', view.inputTotal],
        ['cacheHit', view.cacheHit],
        ['cacheHitRate', view.cacheHitRate],
        ['outputTokens', view.outputTokens],
        ['reasoningTokens', view.reasoningTokens],
      ]
      return cells.map(([metric, cell]) => h('td', { key: metric, className: 'num', 'data-metric': metric },
        metric === 'cacheHitRate'
          ? h(RateMeter, { t, rate: view.rate })
          : h('span', { className: cell.tone === 'muted' ? 'cell-value cell-muted' : 'cell-value' }, cell.text),
        metric !== 'cacheHitRate' && cell.mark && h('small', {
          className: 'cell-mark', role: 'note', title: cell.markTitle, 'aria-label': cell.markTitle,
        }, cell.mark)))
    }
    function DimensionTable({ t, group, source, label, models, topKey, query, toggled, onToggle }) {
      const f = formatsFor(t)
      const columns = ['calls', 'totalTokens', 'inputTotal', 'cacheHit', 'cacheHitRate', 'outputTokens', 'reasoningTokens']
      return h('div', { className: 'table-scroll', tabIndex: 0, role: 'region', 'aria-label': fill(t('usageTable'), label) },
        h('table', { className: 'dim-table', 'data-dimension': group, 'data-source': source, 'aria-label': label },
          h('thead', null, h('tr', null,
            h('th', { scope: 'col', className: 'group-col' }, t('dimension')),
            columns.map(metric => h('th', {
              key: metric, scope: 'col', className: 'num', 'data-column': metric,
              title: metric === 'cacheHitRate' ? t('cacheHitRateNote') : undefined,
            },
              h('span', null, t(metric === 'calls' ? 'callsShort' : metric)),
              metric === 'reasoningTokens' && h('small', null, t('reasoningIncluded')))))),
          models.map((model, index) => {
            const open = !model.view.empty && model.efforts.length > 0 &&
              (toggled[model.key] ?? (query ? model.effortMatches.length > 0 : model.key === topKey))
            const childId = `usage-efforts-${source}-${index}`
            const meta = []
            if (model.gap > 0) meta.push(`${t('unreported')} × ${f.number.format(model.gap)}`)
            if (model.roleSource !== null) meta.push(fill(t('roleSourceFormat'), t('roleSourceLabel'), t(roleSourceKey(model.roleSource))))
            const head = model.efforts.length > 0 && !model.view.empty
              ? h('button', {
                  type: 'button', className: 'row-toggle', 'aria-expanded': open, 'aria-controls': open ? childId : undefined,
                  onClick: () => onToggle(model.key, open),
                }, h('span', { className: 'row-chevron', 'aria-hidden': true }), h('span', { className: 'row-title' }, model.title))
              : h('span', { className: 'row-title' }, model.title)
            return h(React.Fragment, { key: model.key },
              h('tbody', { className: 'group-row' },
                h('tr', { 'data-label': model.row.label, 'data-kind': 'group' },
                  h('th', { scope: 'row', className: 'group-col' },
                    h('div', { className: 'row-heading' }, head,
                      meta.map((text, index) => h('small', { key: index, className: 'row-meta' }, text)))),
                  model.view.empty
                    ? h('td', { className: 'row-empty-cell', colSpan: columns.length }, t('noCalls'))
                    : h(MetricCells, { t, bucket: model.row, view: model.view }))),
              open && h('tbody', { key: `${model.key}:efforts`, id: childId, className: 'effort-rows' },
                model.efforts.map((effort, effortIndex) => {
                  const view = bucketView(effort.row, t)
                  return h('tr', {
                    key: `${model.key}:${effort.row.label}:${effortIndex}`, className: 'effort-row', 'data-kind': 'effort',
                    'data-parent': model.row.label, 'data-effort': effort.row.label,
                  },
                    h('th', { scope: 'row', className: 'group-col' }, h('div', { className: 'row-heading' }, h('span', { className: 'row-title' }, effort.title))),
                    view.empty
                      ? h('td', { className: 'row-empty-cell', colSpan: columns.length }, t('noCalls'))
                      : h(MetricCells, { t, bucket: effort.row, view }))
                })))
          })))
    }
    function Coverage({ data, t }) {
      const range = data.range
      const unavailable = data.unavailable
      const count = key => Number.isSafeInteger(range?.[key]) && range[key] >= 0 ? formatsFor(t).number.format(range[key]) : '—'
      const cell = (key, value) => h('div', { key }, h('dt', null, t(key)), h('dd', null, value))
      return h('section', { className: 'coverage subsection', 'aria-label': t('coverage'), 'data-auto-slim-coverage': '' },
        !range ? note(t('noRange')) : h('details', null,
          h('summary', null, h('strong', null, t('coverage')),
            h('small', null, `${t('sessionCount')} · ${count('sessionCount')}`),
            range.assistantWithoutUsage > 0 && h('small', null, `${t('unreported')} × ${count('assistantWithoutUsage')}`),
            range.unattributedUsageCalls > 0 && h('small', null, `${t('unattributedUsageCalls')} · ${count('unattributedUsageCalls')}`),
            range.invalidUsageCalls > 0 && h('small', null, `${t('invalidUsageCalls')} · ${count('invalidUsageCalls')}`),
            list(unavailable).length > 0 && h('small', null, `${t('unavailableLogs')} × ${unavailable.length}`)),
          h('div', { className: 'stack' }, note(t('rangeNote')),
            h('dl', null, ['sessionCount', 'subagentCount', 'activeSessionCount', 'idleSessionCount'].map(key => cell(key, count(key)))),
            h('div', { className: 'gap' }, t('assistantWithoutUsage'), h('strong', null, count('assistantWithoutUsage'))),
            h('dl', null, cell('excludedNonSubagentCount', count('excludedNonSubagentCount')),
              cell('unattributedUsageCalls', count('unattributedUsageCalls')),
              cell('invalidUsageCalls', count('invalidUsageCalls')),
              ['unreadable', 'external', 'missing-log'].map(key => cell(key, Array.isArray(unavailable) ?
                formatsFor(t).number.format(unavailable.filter(record => record?.reason === key).length) : '—'))))))
    }
    function Overview({ data, t }) {
      const f = formatsFor(t)
      const hero = (bucket, key) => {
        const calls = callsOf(bucket)
        const text = calls > 0 ? (finiteNumber(bucket.totalTokens) ? f.number.format(bucket.totalTokens) : '—') : t('noCalls')
        return h('div', null, h('small', null, t(key)), h('strong', { className: calls > 0 ? undefined : 'muted' }, text))
      }
      const rootTokens = callsOf(data.rootTotals) > 0 && finiteNumber(data.rootTotals.totalTokens) ? Math.max(0, data.rootTotals.totalTokens) : 0
      const subTokens = callsOf(data.subagentTotals) > 0 && finiteNumber(data.subagentTotals.totalTokens) ? Math.max(0, data.subagentTotals.totalTokens) : 0
      return h('section', { className: 'panel stack lead overview', 'aria-label': t('overview') },
        h('div', { className: 'hero' }, hero(data.totals, 'totals'), hero(data.rootTotals, 'rootTotals'), hero(data.subagentTotals, 'subagentTotals')),
        h('p', { className: 'note execution-note', 'data-execution-note': '' }, t('executionNote')),
        rootTokens + subTokens > 0 && h('div', { className: 'meter', 'aria-hidden': true },
          rootTokens > 0 && h('span', { style: { flex: rootTokens } }), subTokens > 0 && h('span', { style: { flex: subTokens } })),
        h(KeyStats, { t, bucket: data.totals }),
        note(t('usageHint')),
        h('details', { className: 'dim-more overview-more' },
          h('summary', null, t('overviewDetails')),
          h(Metrics, { t, bucket: data.totals }),
          h('div', { className: 'split-grid' },
            h('div', null, h('h4', null, t('rootTotals')), h(Metrics, { t, bucket: data.rootTotals })),
            h('div', null, h('h4', null, t('subagentTotals')), h(Metrics, { t, bucket: data.subagentTotals })))),
        h(Coverage, { data, t }))
    }
    function Breakdown({ data, t }) {
      const [group, setGroup] = React.useState('byModel')
      const [query, setQuery] = React.useState('')
      const [onlyCouncil, setOnlyCouncil] = React.useState(false)
      const [toggled, setToggled] = React.useState({})
      const text = query.trim().toLowerCase()
      const hasAgentTypes = Array.isArray(data.byAgentType)
      const legacyAgent = group === 'byAgentType' && !hasAgentTypes
      const councils = group === 'byAgentType' ? list(data.council).filter(item => councilRoles.includes(item?.label)) : []
      const drillDown = group === 'byAgentType' && onlyCouncil
      const source = drillDown ? 'council' : group === 'byAgentType' ? (hasAgentTypes ? 'byAgentType' : 'byAgent') : group
      const selected = drillDown ? councils : list(data[source])
      const models = prepareModels(selected, { source, group, t, query: text, withEfforts: true })
      const topKey = models[0]?.key
      const heading = drillDown ? t('councilDetails') : legacyAgent ? t('agentLegacyTitle')
        : t(group === 'byModel' ? 'byModelView' : group === 'byAgentType' ? 'byAgentTypeView' : 'byEffortView')
      const options = [
        ['byModel', 'byModelView'],
        ['byAgentType', hasAgentTypes ? 'byAgentTypeView' : 'agentLegacyTitle'],
        ['byEffort', 'byEffortView'],
      ]
      return h('section', { className: 'panel dimension-panel stack', 'data-auto-slim-dimensions': '', 'aria-label': t('dimension') },
        h('div', { className: 'dimension-toolbar' },
          h('div', { className: 'segment', role: 'group', 'aria-label': t('groupBy') },
            options.map(([name, key]) => button(t(key), () => { setGroup(name); setQuery(''); setOnlyCouncil(false) },
              { key: name, 'aria-pressed': group === name }))),
          h('input', {
            className: 'dimension-search', type: 'search', placeholder: t('filterPlaceholder'), 'aria-label': t('filter'),
            value: query, onChange: e => setQuery(e.target.value),
          })),
        (councils.length > 0 || drillDown) && h('div', { className: 'council-filter' },
          h('label', { className: 'check', 'data-auto-slim-council': '' },
            h('input', { type: 'checkbox', checked: onlyCouncil, onChange: e => setOnlyCouncil(e.target.checked) }), t('councilOnly')),
          h('p', { className: 'note' }, t('councilNote'))),
        h('div', { className: 'view-head' }, h('h3', null, heading), !drillDown && h('small', null, t('reasoningNote'))),
        legacyAgent && !drillDown && h('p', { className: 'legacy-note', 'data-legacy-agent': '' }, t('legacyAgentNote')),
        models.length === 0
          ? h('p', { className: 'empty-note', role: 'status' }, t(text || drillDown ? 'noMatches' : 'usageEmpty'))
          : h(DimensionTable, {
              t, group, source, label: heading, models, topKey, query: text, toggled,
              onToggle: (key, open) => setToggled({ ...toggled, [key]: !open }),
            }))
    }
    function JudgeTable({ t, judges }) {
      const models = prepareModels(judges, { source: 'judges', group: 'judges', t, query: '', withEfforts: false })
      return h('section', { className: 'panel judges-panel stack', 'aria-label': t('judges') },
        h('div', { className: 'view-head' }, h('h3', null, t('judges')), h('small', null, t('judgeNote'))),
        h(DimensionTable, { t, group: 'judges', source: 'judges', label: t('judges'), models, topKey: null, query: '', toggled: {}, onToggle: () => {} }))
    }
    const usageCount = count => Number.isSafeInteger(count) && count >= 0 ? count : null
    const autoSummaryTimeLimit = 8640000000000000
    const autoSummarySources = [['local', 'autoSummaryLocal'], ['model', 'autoSummaryModel']]
    const autoKindLabels = [['auto-judge', 'autoJudge'], ['task-card', 'autoTaskCard']]
    const usageBucketFields = ['calls', 'inputTokens', 'cacheRead', 'cacheWrite', 'outputTokens', 'totalTokens',
      'promptTokens', 'reasoningTokens', 'cacheReadReportedCalls', 'cacheWriteReportedCalls',
      'cacheHitRateReportedCalls', 'reasoningReportedCalls', 'cacheHitRate', 'cacheHitRateComplete', 'reasoningComplete']
    const usageRangeFields = ['sessionCount', 'subagentCount', 'activeSessionCount', 'idleSessionCount',
      'excludedNonSubagentCount', 'assistantWithoutUsage', 'unattributedUsageCalls', 'invalidUsageCalls']
    function projectDecisionSummary(value) {
      if (!Array.isArray(value)) return { known: false, rows: [], invalid: 0 }
      const rows = []
      let invalid = 0
      for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) { invalid += 1; continue }
        const { source, level, count, lastAt } = item
        if ((source !== 'local' && source !== 'model')
          || !(level === null || (typeof level === 'string' && level.length > 0))
          || !Number.isSafeInteger(count) || count <= 0
          || !Number.isSafeInteger(lastAt) || lastAt <= 0 || lastAt > autoSummaryTimeLimit) {
          invalid += 1
          continue
        }
        rows.push({ source, level, count, lastAt })
      }
      rows.sort((left, right) => right.lastAt - left.lastAt)
      return { known: true, rows, invalid }
    }
    function projectUsageAuto(value) {
      if (value === null || value === undefined) return value
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      return {
        summary: projectDecisionSummary(value.decisionSummary),
        storage: typeof value.storage === 'string' ? value.storage : undefined,
        history: typeof value.history === 'string' ? value.history : undefined,
        incomplete: value.incomplete === true,
        truncated: value.truncated === true,
        legacyCounts: value.legacyCounts === true,
      }
    }
    function projectAuxiliaryRow(row) {
      const projected = { kind: row.kind }
      if (typeof row.label === 'string') projected.label = row.label
      for (const key of usageBucketFields) {
        const value = row[key]
        if (typeof value === 'number' || typeof value === 'boolean' || value === null) projected[key] = value
      }
      for (const key of ['unreported', 'pending', 'totalDurationMs', 'timedCalls']) {
        if (row[key] !== undefined) projected[key] = row[key]
      }
      return projected
    }
    function projectUsageAuxiliary(value) {
      const projected = {
        byKind: value.byKind.map(projectAuxiliaryRow),
        history: typeof value.history === 'string' ? value.history : undefined,
        storage: typeof value.storage === 'string' ? value.storage : undefined,
      }
      if (Array.isArray(value.rootByKind)) projected.rootByKind = value.rootByKind.map(projectAuxiliaryRow)
      const unreconciled = usageCount(value.unreconciled)
      if (unreconciled !== null) projected.unreconciled = unreconciled
      projected.incomplete = value.incomplete === true
      projected.truncated = value.truncated === true
      return projected
    }
    function projectUsageReport(value) {
      if (!validUsageReport(value)) return null
      const report = {
        totals: value.totals, rootTotals: value.rootTotals, subagentTotals: value.subagentTotals,
        byModel: value.byModel, byEffort: value.byEffort, byAgent: value.byAgent, judges: value.judges,
        unavailable: list(value.unavailable).map(item => ({ reason: typeof item?.reason === 'string' ? item.reason : '' })).filter(item => item.reason),
        warnings: list(value.warnings).map(() => true),
      }
      if (typeof value.schemaVersion === 'number') report.schemaVersion = value.schemaVersion
      if (typeof value.sessionId === 'string') report.sessionId = value.sessionId
      if (finiteNumber(value.generatedAt)) report.generatedAt = value.generatedAt
      if (typeof value.dataVersion === 'string' && value.dataVersion) report.dataVersion = value.dataVersion
      if (Array.isArray(value.byAgentType)) report.byAgentType = value.byAgentType
      if (Array.isArray(value.council)) report.council = value.council
      if (typeof value.immediateDeletionSupported === 'boolean') report.immediateDeletionSupported = value.immediateDeletionSupported
      if (value.range && typeof value.range === 'object' && !Array.isArray(value.range)) {
        report.range = {}
        for (const key of usageRangeFields) if (usageCount(value.range[key]) !== null) report.range[key] = value.range[key]
      }
      if (value.auto !== undefined) report.auto = projectUsageAuto(value.auto)
      if (value.auxiliaryCalls !== undefined) report.auxiliaryCalls = projectUsageAuxiliary(value.auxiliaryCalls)
      return report
    }
    function AutoDecisionSummary({ auto, t, legacy }) {
      const f = formatsFor(t).number
      const { known, rows, invalid } = auto.summary
      const incomplete = auto.incomplete === true
      const truncated = auto.truncated === true
      const legacyCounts = legacy === true || auto.legacyCounts === true
      const saved = auto.storage !== 'memory' && auto.storage !== 'unavailable' && auto.history !== 'live-only'
      const limited = !saved || incomplete || truncated
      const partial = invalid > 0 || limited
      const verifiedEmpty = known && invalid === 0 && !limited && rows.length === 0
      const totalOf = source => {
        if (!known) return null
        if (rows.length === 0) return verifiedEmpty ? 0 : null
        const matched = rows.filter(item => item.source === source)
        if (matched.length > 0) return matched.reduce((sum, item) => sum + item.count, 0)
        return partial ? null : 0
      }
      const totalCount = rows.length > 0 ? rows.reduce((sum, item) => sum + item.count, 0) : verifiedEmpty ? 0 : null
      const show = value => value === null ? '—' : f.format(value)
      const rowView = item => h('tr', {
        key: `${item.source}:${item.level === null ? 'default' : item.level}`,
        'data-decision-source': item.source,
        'data-decision-level': item.level === null ? '' : item.level,
        ...(item.level === null ? { 'data-decision-default': '' } : {}),
      },
        h('td', null, t(item.source === 'local' ? 'autoSummaryLocal' : 'autoSummaryModel')),
        h('td', null, item.level === null ? t('autoModelDefault') : item.level),
        h('td', { className: 'num', 'data-summary-count': '' }, f.format(item.count)),
        h('td', { 'data-summary-last': '' }, h('time', {
          dateTime: new Date(item.lastAt).toISOString(),
          title: formatZonedTime(item.lastAt, t),
          'aria-label': formatZonedTime(item.lastAt, t),
        }, formatShortTime(item.lastAt, t))))
      return h('section', { 'aria-label': t('autoSummaryTitle'), 'data-auto-decision-summary': '', ...(legacy === true ? { 'data-legacy-report': '' } : {}) },
        h('div', { className: 'view-head' },
          h('h3', null, t('autoSummaryTitle')),
          h('small', null, t(legacy === true ? 'autoSummaryScopeLegacy' : 'autoSummaryScope'),
            legacyCounts && h('span', { className: 'auto-badge', 'data-legacy-counts': '' }, t('autoSummaryLegacyBadge')))),
        h('div', { className: 'auto-summary-totals', 'data-summary-total': '' },
          h('span', { className: 'auto-total' }, h('small', null, t('autoSummaryTotal')), h('strong', null, show(totalCount))),
          autoSummarySources.map(([source, key]) => h('span', { key: source, className: 'auto-total', 'data-summary-source': source },
            h('small', null, t(key)), h('strong', null, show(totalOf(source))))),
          partial && known && h('span', { className: 'auto-badge', 'data-summary-partial': '' }, t('autoSummaryPartialBadge'))),
        rows.length > 0 && h('div', { className: 'table-scroll', tabIndex: 0, role: 'region', 'aria-label': t('autoSummaryTitle') },
          h('table', { className: 'auto-table', 'data-auto-summary-table': '' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, t('autoSummarySource')),
              h('th', { scope: 'col' }, t('autoSummaryLevel')),
              h('th', { scope: 'col', className: 'num' }, t('autoSummaryCount')),
              h('th', { scope: 'col' }, t('autoSummaryLastAt')))),
            h('tbody', null, rows.map(rowView)))),
        incomplete && note(t('autoIncomplete')),
        auto.storage === 'memory' ? note(t('autoReportMemory')) : auto.storage === 'unavailable' ? note(t('autoReportUnavailable')) : null,
        auto.history === 'live-only' && note(t('autoBounded')),
        truncated && note(t('autoTruncated')),
        legacyCounts && note(t('autoSummaryLegacyCounts')),
        invalid > 0 && note(t('autoSummaryInvalid')),
        limited && rows.length > 0 && note(t('autoSummaryPartial')),
        !known && note(t('autoSummaryUnknown')),
        known && rows.length === 0 && invalid === 0 && (verifiedEmpty
          ? h('p', { className: 'note', 'data-summary-empty': '' }, t('autoSummaryEmpty'))
          : note(t('autoSummaryLimited'))),
        h('p', { className: 'note' }, t('autoSummaryNote')))
    }
    function auxTiming(row) {
      if (!row) return { state: 'absent' }
      if (row.totalDurationMs === undefined && row.timedCalls === undefined) return { state: 'legacy' }
      const calls = usageCount(row.calls)
      const unreported = usageCount(row.unreported)
      const pending = usageCount(row.pending)
      const timed = row.timedCalls
      const total = row.totalDurationMs
      if (calls === null || unreported === null || pending === null || !Number.isSafeInteger(timed) || timed < 0
        || !finiteNumber(total) || total < 0 || timed > calls + unreported) return { state: 'invalid' }
      const settled = calls + unreported
      const recorded = settled + pending
      return {
        state: timed === 0 ? 'none' : timed < recorded ? 'partial' : 'full',
        timed, settled, recorded, total, average: timed > 0 ? total / timed : null,
      }
    }
    function timingView(timing, t) {
      const f = formatsFor(t)
      const ms = value => fill(t('autoMs'), f.duration.format(value))
      if (timing.state === 'full' || timing.state === 'partial') {
        return {
          state: timing.state,
          average: ms(timing.average),
          samples: `${f.number.format(timing.timed)} / ${f.number.format(timing.recorded)}`,
          root: timing.state === 'full'
            ? fill(t('autoTimingFull'), ms(timing.average), f.number.format(timing.timed))
            : fill(t('autoTimingPartial'), ms(timing.average), f.number.format(timing.timed), f.number.format(timing.recorded)),
          hint: null,
        }
      }
      if (timing.state === 'none') {
        return {
          state: 'none', average: '—',
          samples: `${f.number.format(timing.timed)} / ${f.number.format(timing.recorded)}`,
          root: '—', hint: t('autoTimingNone'),
        }
      }
      return {
        state: timing.state, average: '—', samples: '—', root: '—',
        hint: t(timing.state === 'legacy' ? 'autoTimingUnknown' : timing.state === 'invalid' ? 'autoTimingInvalid' : 'autoAuxNotRecorded'),
      }
    }
    function AutoAuxiliary({ data, t, hasSubagents }) {
      const f = formatsFor(t).number
      const count = value => usageCount(value) === null ? '—' : f.format(value)
      const rootRows = Array.isArray(data.rootByKind) ? data.rootByKind : null
      const treeRows = list(data.byKind)
      const rowOf = (rows, kind) => rows.find(item => item?.kind === kind) || null
      const differs = rootRows !== null && autoKindLabels.some(([kind]) =>
        JSON.stringify(rowOf(rootRows, kind)) !== JSON.stringify(rowOf(treeRows, kind)))
      const hasTree = rootRows !== null && (hasSubagents || differs)
      const shownRows = hasTree ? treeRows : (rootRows ?? treeRows)
      const rootView = timingView(auxTiming(rowOf(rootRows ?? [], 'auto-judge')), t)
      const unreconciled = usageCount(data.unreconciled) ?? 0
      const tableTitle = t(rootRows === null ? 'autoLegacyTreeTitle' : hasTree ? 'autoTreeTitle' : 'autoMergedTitle')
      const rows = autoKindLabels.map(([kind, key]) => {
        const row = rowOf(shownRows, kind)
        const timing = timingView(auxTiming(row), t)
        const reported = usageCount(row?.calls)
        const unreported = usageCount(row?.unreported)
        const pending = usageCount(row?.pending)
        const recorded = reported === null || unreported === null || pending === null ? null : reported + unreported + pending
        const hasTokens = !!row && finiteNumber(row.totalTokens)
        const showTokens = hasTokens && (reported > 0 || (reported === 0 && unreported === 0 && pending === 0))
        const partialTokens = showTokens && (unreported > 0 || pending > 0)
        const meta = [
          unreported > 0 && `${t('unreported')} ${f.format(unreported)}`,
          pending > 0 && `${t('autoAuxPending')} ${f.format(pending)}`,
        ].filter(Boolean)
        return h('tr', { key: kind, 'data-aux-kind': kind, 'data-timing-state': timing.state },
          h('th', { scope: 'row' }, t(key)),
          h('td', { 'data-aux-calls': '', title: t('autoAuxCallsHint') }, count(recorded),
            meta.length > 0 && h('small', { className: 'cell-hint' }, meta.join(' · '))),
          h('td', { 'data-aux-tokens': '' }, showTokens ? f.format(row.totalTokens) : '—',
            partialTokens && h('small', { className: 'cell-hint', 'data-aux-tokens-partial': '' }, t('autoAuxPartial'))),
          h('td', { 'data-aux-average': '' }, timing.average,
            timing.hint && h('small', { className: 'cell-hint' }, timing.hint)),
          h('td', { 'data-aux-timing': '', title: t('autoAuxTimingHint') }, timing.samples))
      })
      const invalidTiming = autoKindLabels.some(([kind]) => auxTiming(rowOf(shownRows, kind)).state === 'invalid')
      return h('section', { 'aria-label': t('autoAuxiliary'), 'data-auto-auxiliary': '' },
        h('div', { className: 'view-head' }, h('h3', null, t('autoAuxiliary')), h('small', null, t('autoAuxExcluded'))),
        hasTree && h('div', { className: 'auto-root-metric', 'data-aux-root': '', 'data-timing-state': rootView.state },
          h('span', { className: 'auto-root-label' }, t('autoRootAverage'), h('small', null, t('autoRootScope'))),
          h('strong', { 'data-aux-root-average': '' }, rootView.root),
          rootView.hint && h('small', { className: 'auto-timing-hint' }, rootView.hint)),
        h('div', { className: 'auto-subhead' }, h('h4', null, tableTitle)),
        h('div', { className: 'table-scroll', tabIndex: 0, role: 'region', 'aria-label': tableTitle },
          h('table', { className: 'auto-table', 'data-auto-aux-table': '' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, t('autoAuxCategory')),
              h('th', { scope: 'col', className: 'num', title: t('autoAuxCallsHint') }, t('autoAuxCalls')),
              h('th', { scope: 'col', className: 'num' }, t('autoAuxTokens')),
              h('th', { scope: 'col', className: 'num' }, t('autoAuxAverage')),
              h('th', { scope: 'col', className: 'num', title: t('autoAuxTimingHint') }, t('autoAuxTiming')))),
            h('tbody', null, rows))),
        rootRows === null && h('p', { className: 'note', 'data-aux-legacy-root': '' }, t('autoAuxLegacyRoot')),
        data.incomplete === true && note(t('autoAuxIncomplete')),
        data.truncated === true && note(t('autoAuxTruncated')),
        data.history === 'untraceable' && note(t('autoHistory')),
        data.storage === 'memory' && note(t('autoMemory')),
        data.storage === 'unavailable' && note(t('autoUnavailable')),
        unreconciled > 0 && note(fill(t('autoUnreconciled'), f.format(unreconciled))),
        invalidTiming && note(t('autoTimingInvalid')),
        h('details', { className: 'dim-more' }, h('summary', null, t('autoDetail')),
          h('div', { className: 'split-grid' }, autoKindLabels.map(([kind, key]) => {
            const row = rowOf(treeRows, kind)
            return h('div', { key }, h('strong', null, t(key)),
              row ? h(Metrics, { t, bucket: row }) : note(t('autoAuxNotRecorded')))
          }))))
    }
    function ReportView({ data, t }) {
      const legacy = data.schemaVersion !== 3
      return h(React.Fragment, null,
        list(data.warnings).length > 0 && h('p', { className: 'info', role: 'status' }, t('usageWarnings')),
        data.immediateDeletionSupported === false && h('p', { className: 'note', 'data-no-immediate-delete': '' }, t('usageNoImmediateDelete')),
        h(Overview, { data, t }),
        h(Breakdown, { data, t }),
        (data.auto !== undefined || data.auxiliaryCalls) && h('div', { className: 'panel auto-report' },
          data.auto === null && note(t('autoNoStats')),
          data.auto && h(AutoDecisionSummary, { auto: data.auto, t, legacy }),
          data.auxiliaryCalls && h(AutoAuxiliary, { data: data.auxiliaryCalls, t,
            hasSubagents: usageCount(data.range?.subagentCount) > 0 })),
        data.judges.length > 0 && h(JudgeTable, { t, judges: data.judges }))
    }
    const StableReport = typeof React.memo === 'function'
      ? React.memo(ReportView, (previous, next) => previous.data === next.data && previous.t === next.t && previous.locale === next.locale)
      : ReportView
    const validUsageRow = row => !!row && typeof row === 'object' && !Array.isArray(row) && typeof row.label === 'string' &&
      (row.efforts === undefined || (Array.isArray(row.efforts) && row.efforts.every(effort =>
        !!effort && typeof effort === 'object' && !Array.isArray(effort) && typeof effort.label === 'string')))
    const validAuxRow = row => !!row && typeof row === 'object' && !Array.isArray(row) && typeof row.kind === 'string' && row.kind.length > 0
    function validUsageReport(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      if (value.schemaVersion !== undefined && value.schemaVersion !== 2 && value.schemaVersion !== 3) return false
      if (!['totals', 'rootTotals', 'subagentTotals'].every(key => finiteNumber(value[key]?.totalTokens))) return false
      if (![...breakdowns, 'judges'].every(key => Array.isArray(value[key]) && value[key].every(validUsageRow))) return false
      if (value.byAgentType !== undefined && (!Array.isArray(value.byAgentType) || !value.byAgentType.every(validUsageRow))) return false
      if (value.council !== undefined && (!Array.isArray(value.council) || !value.council.every(validUsageRow))) return false
      if (value.auxiliaryCalls !== undefined && (!value.auxiliaryCalls || typeof value.auxiliaryCalls !== 'object' || Array.isArray(value.auxiliaryCalls)
        || !Array.isArray(value.auxiliaryCalls.byKind) || !value.auxiliaryCalls.byKind.every(validAuxRow)
        || (value.auxiliaryCalls.rootByKind !== undefined && (!Array.isArray(value.auxiliaryCalls.rootByKind) || !value.auxiliaryCalls.rootByKind.every(validAuxRow))))) return false
      return value.sessionId === undefined || typeof value.sessionId === 'string'
    }
    function UsageView({ sessionId, usePage, t }) {
      const epoch = usePage(state => state.epoch)
      return h(Usage, { key: `${epoch}:${sessionId}`, sessionId, epoch, t })
    }
    function Usage({ sessionId, epoch, t }) {
      const [state, setState] = React.useState({})
      const stateRef = React.useRef(state)
      const active = React.useRef(null)
      const sequence = React.useRef(0)
      const sessionRef = React.useRef(sessionId)
      const epochRef = React.useRef(epoch)
      const mounted = React.useRef(false)
      sessionRef.current = sessionId
      epochRef.current = epoch
      const commit = next => { stateRef.current = next; setState(next) }
      const isCurrent = entry => mounted.current && active.current === entry && entry.token === sequence.current &&
        entry.sessionId === sessionRef.current && entry.epoch === epochRef.current
      function finishFailure(entry, timer) {
        if (!isCurrent(entry)) return
        active.current = null
        if (timer !== null) clearTimeout(timer)
        entry.timer = null
        entry.controller.abort()
        const base = stateRef.current
        if (base.id !== entry.sessionId || base.epoch !== entry.epoch) return
        commit({ ...base, pending: false, failed: true, outcome: null })
      }
      async function load(refresh) {
        const running = active.current
        if (running && refresh) return
        if (running) {
          active.current = null
          if (running.timer !== null) clearTimeout(running.timer)
          running.controller.abort()
        }
        const controller = new AbortController()
        const entry = { token: ++sequence.current, controller, sessionId, epoch, timer: null }
        active.current = entry
        const previous = stateRef.current
        const same = previous.id === sessionId && previous.epoch === epoch
        const keep = refresh && same && previous.data ? previous.data : null
        commit({
          id: sessionId, epoch, data: keep, pending: true, failed: false, outcome: null, cleared: null,
          generatedAt: keep ? previous.generatedAt : undefined,
          receivedAt: keep ? previous.receivedAt : undefined,
          dataVersion: keep ? previous.dataVersion : undefined,
        })
        let timer = null
        try {
          if (!sessionId || typeof sessionId !== 'string') throw new Error('invalid-session')
          const url = `api/dsh-auto-slim/usage?sessionId=${encodeURIComponent(sessionId)}${refresh ? '&refresh=1' : ''}`
          timer = setTimeout(() => finishFailure(entry, timer), usageTimeoutMs)
          entry.timer = timer
          const response = await fetch(url, { method: 'GET', signal: controller.signal, mode: 'same-origin', cache: 'no-store' })
          if (!isCurrent(entry)) return
          if (response.status === 410) {
            let payload = null
            try { payload = await response.json() } catch { }
            if (!isCurrent(entry)) return
            const cleared = payload && (payload.error === 'session_deleted' || payload.error === 'usage_cleared') ? payload.error : null
            if (cleared) {
              if (timer !== null) clearTimeout(timer)
              entry.timer = null
              active.current = null
              sequence.current += 1
              const base = stateRef.current
              if (base.id !== sessionId || base.epoch !== epoch) return
              commit({
                id: sessionId, epoch, data: null, pending: false, failed: false, outcome: null, cleared,
                generatedAt: undefined, receivedAt: undefined, dataVersion: undefined,
              })
              return
            }
            throw new Error('http')
          }
          if (!response.ok) throw new Error('http')
          const value = await response.json()
          if (!isCurrent(entry)) return
          const report = projectUsageReport(value)
          if (!report) throw new Error('invalid')
          if (typeof report.sessionId === 'string' && report.sessionId !== sessionId) throw new Error('wrong-session')
          const base = stateRef.current
          if (base.id !== sessionId || base.epoch !== epoch) return
          const version = typeof report.dataVersion === 'string' && report.dataVersion ? report.dataVersion : null
          const generatedAt = finiteNumber(report.generatedAt) && report.generatedAt > 0 ? report.generatedAt : Date.now()
          const receivedAt = Date.now()
          const sameVersion = version !== null && !!base.data && base.dataVersion === version &&
            typeof report.sessionId === 'string' && report.sessionId === base.id
          active.current = null
          if (timer !== null) clearTimeout(timer)
          entry.timer = null
          if (sameVersion) {
            commit({
              ...base, pending: false, failed: false, cleared: null, generatedAt, receivedAt,
              outcome: refresh ? 'unchanged' : base.outcome ?? null,
            })
          } else {
            commit({
              ...base, data: report, pending: false, failed: false, cleared: null, generatedAt, receivedAt,
              dataVersion: version, outcome: refresh ? 'updated' : null,
            })
          }
        } catch {
          if (timer !== null) clearTimeout(timer)
          finishFailure(entry, timer)
        }
      }
      React.useEffect(() => {
        mounted.current = true
        void load(false)
        return () => {
          mounted.current = false
          sequence.current += 1
          const entry = active.current
          active.current = null
          if (entry) {
            if (entry.timer !== null) clearTimeout(entry.timer)
            entry.controller.abort()
          }
        }
      }, [sessionId, epoch])
      const current = state.id === sessionId && state.epoch === epoch
      const cleared = current ? state.cleared : null
      const data = current && !cleared ? state.data : null
      const pending = !current || !!state.pending
      const failed = current && !!state.failed
      const time = data ? formatTime(state.generatedAt, t) : null
      const outcome = current && data && !pending && !failed ? state.outcome : null
      return h('section', { className: 'das usage stack', 'aria-label': t('usageTitle'), 'aria-busy': pending, 'data-auto-slim-usage': '' },
        h('div', { className: 'row usage-head' },
          h('div', { className: 'usage-heading' },
            h('span', { className: 'meta' }, 'AUTO SLIM'), h('h2', null, t('usageTitle')),
            h('p', { className: 'note usage-note' }, t('usageOnDemand')),
            h('div', { className: 'usage-meta' },
              time && h('span', { className: 'usage-time', 'data-generated-at': state.generatedAt }, fill(t('lastGenerated'), time)),
              pending && h('span', { className: 'usage-state', role: 'status' }, t('usageLoading')),
              outcome && h('span', { className: 'usage-state', role: 'status', 'data-tone': 'ok', 'data-outcome': outcome },
                t(outcome === 'unchanged' ? 'usageUnchanged' : 'usageUpdated')))),
          button(t('usageRefresh'), () => load(true), {
            disabled: pending, className: 'primary usage-refresh', 'aria-label': t('usageRefresh'), 'aria-busy': pending,
          })),
        failed && h('p', { role: 'alert', className: 'error usage-alert' },
          data ? fill(t('staleAt'), time ?? '—') : t('usageFailed')),
        cleared && h('p', { role: 'status', className: 'info usage-cleared', 'data-cleared': cleared },
          t(cleared === 'session_deleted' ? 'usageDeleted' : 'usageCleared')),
        data && h(StableReport, { data, t, locale: t('localeTag') }))
    }

    function hasSilenceReminder(inbox) {
      const silence = message => {
        const source = message?.source
        return source?.kind === 'agent-message' && source.form === 'relay' && source.reportKind === 'silence'
      }
      return ['next-step', 'next-turn'].some(queue => Array.isArray(inbox?.[queue]) && inbox[queue].some(silence))
    }
    function SilenceStatus({ useProjection, t }) {
      return hasSilenceReminder(useProjection('inbox'))
        ? h('p', { className: 'das-silence', role: 'status', 'data-auto-slim-silence': '' }, t('silenceReminder'))
        : null
    }
    function SilenceDock({ useProjection, t }) {
      return typeof useProjection === 'function' ? h(SilenceStatus, { useProjection, t }) : null
    }
    return {
      inject: ['slots', 'locale', 'remote', 'configForms', 'modelDirectories'],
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
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'auto-slim-usage', label: () => t('usage'), order: 45, locale: ns, inject: editor.inject,
        }, UsageView))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: ns, order: 2, locale: ns,
        }, SilenceDock))
      },
    }
  },
})
