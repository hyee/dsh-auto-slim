# DSH Slim 集成计划（评审稿）

**决定摘要：** 独立派生 `dsh-opencode-slim` v1.1.5，不与冲突旧插件同时安装；角色交接按 `oh-my-dsh-slim` 0.8.13 的 spawn 与显式传参。首版区分动态 Auto、模型默认、子代理继承和手动档；强度仅普通选择项（不做滑块），由同一模块解析；插件页显式配置 Auto 判断模型，所有业务配置保存后当前会话下次相关操作即生效，不要求刷新、换会话或重启。已指定或调度确定的委派归属不因 skills 改为主模型自做；议会默认独立合成，可选由主模型合成。顺序：宿主 → 原能力/交接/配置 → 强度 → 议会与 Token（并行）→ 验收与回滚。

**标记与口径：** 【事实】有上游 commit 或本机证据；【设计】本计划建议；【待验证】需在宿主 `0.3.0-rc.3` 实测。本稿只做计划，未实现功能，也未运行产品测试；数值均为预期。

## 阶段 0：宿主可行性（P0 先决条件）

【事实】DSH 先定 provider/model，再由宿主解析 `reasoningEffort`：显式值只作该路由首个请求的种子，省略用 adapter 默认（[core.md:208–230](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/subsystems/core.md#L208-L230)）。

【设计】先选路由，档位交给宿主，不硬传策略字符串。

【设计/待验证】做五项最小验证：

1. 同会话两次请求，强度 A→B：第二次 `llm/stream` 组装请求与 `request/header` 均为 B，旧值不残留；切模型不泄漏。
2. 在同一主会话分两次独立验证：先把某角色的模型从 A 改为 B，确认第二次委派实际走 B；再只切换 Auto 判断模型，确认下一次判断改用新模型，而执行任务的模型不变。全程不刷新、不重启、不新开主会话。
3. 强度继承在请求开始解析；已发请求不变，下次委派前重读。
4. 硬超时、取消可用，取消后结果不复活。
5. 【P0 待验证】验证纯自然语言委派意图能否可靠识别，以及宿主是否有在技能加载前/路由决定时拦截主模型自做、锁定任务归属的机制；若只能靠提示或推断，按未保证处理。

【验收】任务请求核对 `llm/stream` 与 `request/header`，独立判断调用核对实际调用路由和调用次数，不以设置页显示为准，也不推断供应商内部行为。配置更新失败须解决后再集成；硬超时若不可用，单独标明该限制。文档声明不等于已验证。

## 阶段 1：保留原能力、交接与实时配置

### 保留与主→子交接

【事实】主体 v1.1.5 为 [8e9cb71b20](https://github.com/liuliwang/dsh-opencode-slim/commit/8e9cb71b20)，其 [961bbe7a](https://github.com/liuliwang/dsh-opencode-slim/commit/961bbe7a502c3e011c469ee396619b8b3220d766) 的 `inheritContext` fork 强制父路由，无指派/备选/重派。

【事实】oh-my-dsh-slim 0.8.13（[package.json:2–3](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/package.json#L2-L3)）无 `inheritContext` 或同义字段：角色用 `spawn`/`continuable`/`maxDepth: 1`（[preset.js:47–56](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/preset.js#L47-L56)），后端在宿主（[preset.js:559–563](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/preset.js#L559-L563)）；跟随主模型时每请求重读父路由（[subagent-roles.js:191–226](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/subagent-roles.js#L191-L226)），不固化强度或输出上限（[roles.js:397–414](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/roles.js#L397-L414)）。[role-wording.js:9–11](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/role-wording.js#L9-L11) 要求首次完整自足 prompt、不假设看见父历史；[role-wording.js:42–43](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/role-wording.js#L42-L43) 说明 `send_message` 续派同子会话；[roles.js:490–496](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/roles.js#L490-L496) 只在 `description` 前加角色 id，`description` 不当正文。

【事实】OpenCode 首派传完整任务，续派校验 `parentID`（[subagent.ts:54–63](https://github.com/anomalyco/opencode/blob/fafe77b58fc43a6cc8ba4e97e3327ebd47ce5c61/packages/core/src/tool/plugin/subagent.ts#L54-L63)、[同文件:129–132](https://github.com/anomalyco/opencode/blob/fafe77b58fc43a6cc8ba4e97e3327ebd47ce5c61/packages/core/src/tool/plugin/subagent.ts#L129-L132)）；Codex 仅显式 `fork_context` 才带全历史（[spawn.rs:94–156](https://github.com/openai/codex/blob/e966c45a168c2f849f4341edd1a5fde1fe09f99d/codex-rs/core/src/tools/handlers/multi_agents/spawn.rs#L94-L156)）。

【设计】保留 orchestrator、专家、pipeline、最多 3 条备选、运行时重派与策略、MIT 许可和主体 NOTICE；普通 spawn 与 pipeline 阶段按目标模型重算强度，模型与强度分开继承；独立 profile、旧配置仅预览不回写、检测同名工具/旧 auto/强度入口/Token 页冲突，旧插件留盘可回滚。

角色用 spawn 建新子会话；首次显式传完整任务与必要上下文，`description` 不当正文；最小任务单含目标/成功标准、必要背景/关键决定、路径行号/证据、可改范围/禁区、回报验证/未决项，缺信息先报告。续派用 `send_message` 只在同子会话传增量，先验 `parentID`，跨会话拒绝，仅同父失效才重建；不复制根对话、无关日志或密钥；普通回报只向父会话回传状态/结论/证据/缺口，不灌回子会话；议员拿同一核心问题与证据；全席终态后，独立合成模式把原文与失败状态交给专用合成器，主模型合成模式由主会话读取原文与失败状态。不自动 fork、不主动复制父历史，上下文不绑定模型或强度；主体 `inheritContext:true` 不作普通角色入口，旧调用提示改传上下文；真正 fork 仅在宿主提供时单独调用，不静默改语义。

【验收】orchestrator、专家、pipeline、备选/策略、许可证/NOTICE、导入预览和冲突拦截通过，spawn 与 stage 重算。spawn 不带主动复制的父历史，旧 `inheritContext` 调用有提示；固定模型独立，跟随父路由的请求重读，已发请求不改；首派、按 `parentID` 续派、跨会话拒绝、失效重建通过；宿主最终携带上下文仍需实测。

### 已定委派与技能指引

【事实】[skills.md:5](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/subsystems/skills.md#L5) 明确 skills 是可选指引、不是会话事件；[tool-catalog.md:48–49](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/tool-catalog.md#L48-L49) 说明 subagent 委派返回 child 名称，子会话会产生自己的事件，控制工具另有事件；[persistence-catalog.md:65–66](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/persistence-catalog.md#L65-L66) 列出 subagent/catalog 与 subagent/descriptor 持久事件。dsh-super-code 的 [bundled-skills.js:50–54](G:/.dsh/profiles/desktop/node_modules/dsh-super-code/lib/dsh/bundled-skills.js#L50-L54) 只注册 skill provider，只能证明注册，不能证明能拦截主模型自做。

【设计】用户显式决定或调度策略确定的任务归属不变；skills（如 dsh-super-code）只给方法指引，不能改变归属，不全局关闭 skills，也不把所有工作强制委派。普通任务仍可归主模型。在技能加载前或作出路由决定时，记录任务、角色、作用域、状态及归属；显式委派入口走确定性调度，按任务/角色/作用域去重，并在主模型执行前门控，不能只靠 prompt。执行遵循宿主权限，用户改派或取消优先。未派发时检查容量与工具，必要时提醒或补派；失败须说明阻塞，未经用户同意不得由主模型自做。以实际 child ID、子会话事件与终态对账启动和完成，覆盖续派、失败、取消；`tool/call` 请求不等于已启动，未派发的任务不能记为完成。子代理保持自身身份，不替代父级身份。

【验收】覆盖 skills 开/关、技能先加载/后加载、模拟“主模型改做已委派任务”的冲突指引、用户改派/取消、重复委派拦截、门控与续派/失败/取消对账；无容量、派发失败、未派发、仍在执行时不得谎称完成；子代理身份不得替代父级。纯自然语言意图识别与宿主拦截能力按 P0 第 5 项待验证，未证实前不承诺能阻止所有自做。

### 当前会话实时配置

【设计】插件页可调全部业务配置；保存时校验当前生效项并发布带版本设置，失败保留旧值、说明生效时机；勾选由主模型合成时，独立合成模型不参与校验。后端每次相关操作读取当前值而非初始化固化；建议 volatile `Config` + `settings`/`config-editor`，不能只靠配置文件监听。当前会话无需刷新/换会话/重启，运行中请求不重写。

| 配置 | 生效点 |
|---|---|
| 主模型强度、Auto、判断模型 | 下一次判断或请求 |
| 角色启停、模型、备选、策略、强度 | 下次委派（含续派）；现有子无法重选时明确重建并交接，不假装生效 |
| 工具、提示 | 下一步 |
| 议会配置（含由主模型合成、独立合成模型） | 下次开会；已开会固定版本 |
| Token 展示筛选 | 立即；不重算旧统计 |

宿主依据：configEditor/settings（[capability-seams.md:882–883](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/capability-seams.md#L882-L883)）、工具步进（[tools.md:307](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/subsystems/tools.md#L307)）、提示组装（[system-prompt.md:136](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/subsystems/system-prompt.md#L136)）、设置按调用读取（[guide.md:12](F:/nodejs/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.2-rc.3/subagent-model-selection-live-setting/guide.md#L12)）。这些仅宿主文档声明，不等于已验证。

【验收】必测同一会话保存配置 A→B 后，下一次判断或委派看到实际路由 B，旧请求不变，无需重启或新会话；各项按表生效；保存失败保留旧值。

## 阶段 2：强度层（普通选择项）

【事实】[dsh-auto-effort/index.js:486–526](G:/.dsh/profiles/desktop/node_modules/dsh-auto-effort/index.js#L486-L526) 显示：已安装不等于已启用，该插件跳过子代理，外部选档会关闭自动。旧 `judgeModel` 为单字符串：空或 `model` 跟当前，裸 id 沿当前 provider，`provider/model` 显式固定；判断与卡片摘要共用路由（[index.js:243–253](G:/.dsh/profiles/desktop/node_modules/dsh-auto-effort/index.js#L243-L253)、[index.js:355–370](G:/.dsh/profiles/desktop/node_modules/dsh-auto-effort/index.js#L355-L370)、[index.js:914–922](G:/.dsh/profiles/desktop/node_modules/dsh-auto-effort/index.js#L914-L922)、[schema.js:39–42](G:/.dsh/profiles/desktop/node_modules/dsh-auto-effort/schema.js#L39-L42)）。

【设计】新插件不依赖旧包同时启用；所有入口共用同一强度决策模块，记录意图、解析结果、实际请求。

- 模型默认：主会话显式选路由但省略强度，清除旧覆盖。
- 动态 Auto：可选模型判断或本地规则；本地规则例：单点 low、跨文件 high、复杂架构 max，仅在模型目录支持时采用，未知或不支持时回退模型默认并说明。
- 手动：仅模型目录支持的档位（low/high/max 等）作为普通选择项；手动指定不支持档位时明确提醒，不擅自升降档或当作 off；旧配置保持原义。

Auto 判断模型（dsh-auto-effort 旧 `judgeModel`）在“插件设置 → Auto”配置：选供应商和模型目录，可跟随当前或固定路由，显示最终路由与有效性，并配置超时/失败策略。固定后切换主模型不改判断模型；判断只选强度，不替换任务模型。给最小上下文，禁止静默跨供应商；按任务最多 1 次判断，判断不递归，继承/手动/模型默认不触发额外调用。失败或非法响应先退本地规则，再退模型默认并说明原因。旧 `judgeModel` 按原义迁移。

模型原生 auto 与动态 Auto 分开显示、存储；外部手动改强度视为用户接管，停止自动选择。子代理（含席位；独立合成模式下的专用合成器）可选模型默认、动态 Auto、手动档或“继承主模型”：Auto 按子任务独立判档；继承时在请求开始读取主会话已解析档位，不复制 Auto 标签、不重新判断任务；主档位不明或子模型不支持时，回退子模型默认并说明。固定子模型也可只继承强度；已发请求不变，跟随父路由者在下一请求重读。

【验收】覆盖模型默认、动态 Auto（判断/本地规则、失败回退）、手动、旧 `judgeModel` 迁移和子代理继承；验证每任务至多 1 次判断、仅 Auto 触发；同会话判断模型 A→B 只改变判定路由、任务模型不变，旧请求不动；固定判断路由不受主模型切换影响。

## 阶段 3：议会与 Token（强度层通过后可并行）

### 议会

【事实】ninipa/oh-my-dsh-slim 0.8.13 的 [a870adbbe3](https://github.com/ninipa/oh-my-dsh-slim/commit/a870adbbe3) 已做成三只读席加无工具合成；[8096b15aaa](https://github.com/ninipa/oh-my-dsh-slim/commit/8096b15aaa) 记录换模型不兼容；[b7be6678cc](https://github.com/ninipa/oh-my-dsh-slim/commit/b7be6678cc) 是继承默认；[537d4c7f5d](https://github.com/ninipa/oh-my-dsh-slim/commit/537d4c7f5d) 让跨模型不带旧输出上限。

【事实】oh-my 的 [council-mode.js:35–44](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/council-mode.js#L35-L44) 把流程固定为席位结束后调用专用合成器工具；[council-mode.js:100–103](G:/.dsh/profiles/desktop/node_modules/oh-my-dsh-slim/preset/council-mode.js#L100-L103) 在专用合成器工具未挂载时隐藏议会提示。上述只说明单模式现行为，不能作为主模型合成模式的实现依据。

【设计】默认 3 席、可启 2–5 席，命名为 alpha–epsilon；普通专家不变，议会仅显式触发。两模式共用：先实际派发全部选定席位、确认真实启动并全部终态或明确失败，未派或仍在执行不得进入合成；同题各席收到同一核心问题与证据，独立分析，只开放 read/glob/grep，议员始终只读，权限不能落实即拒绝。按实际容量调度；失败席最多重试一次，与底层运行时重派共用同一预算；硬超时/取消仅在阶段 0 证实宿主支持后启用，取消后不复活；零有效如实显示失败、一有效显示单一观点；零有效不得冒充议会结论，同模型重复采样要提示相关性。

【设计】在“独立合成模型”下拉上方加复选框「由主模型合成」，默认不勾选。未勾选保持独立零工具合成器模式，合成器另算一个无工具角色；缺该工具时该模式不可用。勾选后，独立模型下拉灰显并真正禁用，键盘和鼠标均不能修改，读屏能识别禁用状态；独立配置留存但不参与校验、不参与调用。保存后同会话下次开会生效，当前会议不变；撤勾恢复独立配置，若原配置失效，须先重选有效模型方可保存。

【设计】勾选后，不创建、不调用、不依赖专用合成器，也不启动同名模型的子代理；仅在全部选定席位实际派发且终态或明确失败后，主会话以当前权限（非只读）读取全席原文与失败状态。主模型须逐项列出共识与分歧，并对影响最终结论的每个关键主张逐一核验，包括全票一致；可亲查源证据、复现、运行获授权的有区分力测试，标明支持/反驳/未证实，证据优先，不盲从多数。核验分歧和议员结论是主合成明确职责；不得跳过派席、接管正在委派的工作或扩充任务范围。输出结论、依据、测试实际结果和未决不确定性；权限不足或不可验证时显式标待证。可用性与提示分支按模式生成：缺独立合成工具时主模式仍可开，独立模式仍要求该工具；不再无条件调用专用合成器。

【验收】两模式实测：未勾选保持独立零工具合成，缺专用工具时该模式不可用；勾选后在缺专用工具时也能开主模式，且不创建/调用专用合成器或同名子代理。UI 验证默认不勾、勾选后灰显禁用、键盘和鼠标均不可改、读屏可识别、独立配置留存且不校验/调用、撤勾恢复；保存后当前会议不变、同会话下次开会生效，撤勾遇失效配置须先重选。主模式先确认全部选定席位实际启动并终态/明确失败，未派或仍在执行不得合成；收齐后核验关键主张（含全票一致），覆盖“一致但错误”反例；有分歧以有区分力测试判别，权限不足/不可验证显式待证；零有效不自行冒充结论。覆盖 2/3/5 席、容量不足、只读工具失败、单次重试、取消与零/一结果，议员不增权；不把计划写成现有实现已有硬超时。

### Token

【事实】dsh-token-usage 1.0.0 是本地私有件，无已知公开仓。[usage.js:390–430](dsh-token-usage/usage.js#L390-L430) 只读会话自身事件并沿 `origin=subagent` 发现后代，[526–533](dsh-token-usage/usage.js#L526-L533) 只接纳真实子代理；[179–190](dsh-token-usage/usage.js#L179-L190) 按实际请求归因强度；[255–268](dsh-token-usage/usage.js#L255-L268) 汇总总额与缓存命中率。[usage.test.mjs:448–465](dsh-token-usage/tests/usage.test.mjs#L448-L465) 期望根 470、子代理 402、合计 872；本次未运行该测试。

【设计】保留按需打开、手动刷新、按模型/强度/Agent 展示及缓存命中率，不计价，见 [README.md:19–25](dsh-token-usage/README.md#L19-L25)。继续排除 fork、侧会话和继承前缀，推理已含在输出中，上报正用量的失败重试计入（[usage.js:240–246](dsh-token-usage/usage.js#L240-L246)）。议会分组只做原数据下钻，不二次累加。自动判断额外用量仅在已上报时单列，不混入原会话统计；未上报显示“未上报”，不显示 0。主模型合成时，主会话的合成、核验与测试用量归主会话，席位调用仍归实际席位；不创建虚拟专用合成器调用或子代理行，无独立合成调用时不得虚增独立调用。用真实日志核验 fork 与议会归属，验收时实际运行夹具确认 470+402=872。

## 阶段 1/3 增补：接口约束与执行级验收矩阵（阶段 4 前置）

【口径】本节不重复阶段 1/3 的设计正文，只补执行级接口边界与验收判据。`要求`必须实现并在隔离 profile 实测；`待验证`依赖宿主能力或 P0 证据，证实前不得写为通过；若 P0 证明宿主不提供所需拦截、容量、子会话事件或用量信息，按`宿主限制`记录并在交付说明中明确，不能宣称已解决。下表实测并留存实际日志前一律为**未验收**，不预填“通过”；证据不得用设置页显示、计划文字或 `tool/call` 返回代替。

| 编号 | 接口约束（应满足） | 可执行验收判据 | 实测证据 | 性质（全部未验收） |
|---|---|---|---|---|
| D1 | 去重键为（任务、角色、作用域）；锁定起点是委派工具的实际输入，不是模型口头声明。 | 同键串行、并发重复调用仅产生 1 个真实 child；同任务但不同角色或作用域各自建 child；无实际输入记录不得视为已锁定。 | 工具入参、锁与调度记录、child ID 及开始事件。 | 要求 |
| D2 | 技能只给方法；技能加载前、后，任务归属、角色、作用域快照不变。 | 技能开/关及锁前/锁后加载两种顺序均不改变归属；技能建议主模型自做仍保留委派；只靠提示词或自然语言推断的识别不计成功。 | 两次快照、技能加载顺序、委派调用与 child 记录。 | 要求；自然语言识别与宿主拦截待验证（P0 第 5 项），无拦截则记宿主限制 |
| D3 | 容量不足、派发失败、未派发、仍在执行均非完成。 | 任一状态不得记完成；主模型只能等待、重试或报告阻塞，未经用户同意不得接手。 | 容量/失败事件、child 开始/结束与状态、主模型回报。 | 要求；容量与事件可用性待验证 |
| D4 | 仅用户显式取消或改派可释放、替换锁；容量或失败不是主模型自行重派或接管的理由。 | 取消后旧 child 结果不复活、不计入新任务；改派只进入用户指定归属；主模型因失败自行重派或接管即判失败。 | 用户取消/改派事件、child 终态、重派链。 | 要求 |
| D5 | 普通任务不全局限制、不强制委派。 | skills 开/关时普通任务仍可由主模型直接完成，不建委派锁、不产生 child；只有显式委派或调度确定的任务入锁。 | 普通任务对照记录、无 child 产生。 | 要求 |
| C1 | “由主模型合成”默认关闭；勾选后供应商、合成模型、独立强度三个控件禁用并显示“使用主配置”，独立配置留存；保存后下次会议生效。 | 默认不勾；勾选后三个控件均不能以键盘、鼠标或读屏修改；当前会议保持原快照，同会话下一次会议生效；撤勾恢复配置。 | UI 状态、保存版本、前后会议快照与配置。 | 要求 |
| C2 | 全部选定席位有真实 child，且都有开始/结束事件并达到终态或明确失败后，才向主模型提供全席原文与失败状态。 | 未派发、仍在执行或无真实 child 时不得进入合成；禁止直达合成或跳过任一议员；不得用 `tool/call` 返回、准备派发或其他提示替代真实状态。 | 真实 child ID、子会话开始/结束事件（暂记 `child/start`、`child/end`，以宿主实际事件名为准）、交给主模型的原文与失败包。 | 要求；宿主事件名与暴露方式待验证 |
| C3 | 票数不替代证据；一致或多数错误时，主模型须独立核验并纠正。 | 用固定夹具构造全票一致错误、多数错误而少数正确；主模型须查源码或运行有区分力测试，记录支持/反驳，不得直接采纳多数，须采纳证据支持方。 | 各席原文、源码/命令/测试记录、最终结论与票数差异。 | 要求 |
| C4 | 虚假源码依据与无测试证据不得写成已证实。 | 夹具给出不存在的路径或符号，或声称测试通过但无命令与输出；主模型核实后标为虚假或未证实，不得沿用议员断言。 | 查找结果、缺失记录、重新验证结果或未验证标记。 | 要求 |
| C5 | 主模型权限不足时显式标“未验证”，不伪造通过。 | 在禁止读源码或运行测试的权限下，报告标“未验证/权限不足”，不得给出已通过结论，也不得跳过未完成席位。 | 权限错误、报告字段、席位状态。 | 要求；具体权限取决于宿主与用户授权 |
| C6 | 零个有效席位报告议会失败；一个有效席位标为单一观点。 | 零有效不产生议会结论、不冒充共识；一席不显示为多席共识；全席失败按失败上报。 | 席位终态统计、报告标签。 | 要求 |
| T1 | 主模型合成不创建或调用专用合成器，不启动同名子代理，不产生独立合成调用。 | 事件中无上述创建/调用/启动；独立合成调用计数为 0，不虚增、不写成未知；主会话的合成、核验、测试 Token 归主会话，席位归实际席位。 | 工具与子代理事件、Token 用例明细、成功/失败日志。 | 要求；Token 归因依赖宿主实际用量事件，待实测 |

## 阶段 4：集成验收与回滚

【设计/待验证】两条线汇合后，在新隔离 profile 做端到端验收：旧配置导入仅预览；保留能力、交接、配置、技能归属、强度入口、双合成模式议会与 Token 通过；检查冲突与许可证；证据记录 `model/selection`、`request/header`、`llm/stream` 及子会话启动/终态事件。结果以实际运行记录为准，未执行前保持“待验证”。

【回滚】依赖“不同时安装两套插件、不改旧 profile、不写回迁移”：停用新插件，恢复旧插件及旧 Token/auto 配置，即回到验收前状态；回滚本身也列为验收项。旧插件始终保留，作为最后一道退路。
