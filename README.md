# dsh-auto-slim

`dsh-auto-slim 0.1.0-alpha.6` 是面向 DeepSeek Harness（DSH）0.3.0-rc.4 的独立派生包；仅作本地研究构建，alpha.6 不在公网发布。设计与验收矩阵见 [dsh-slim-integration-plan.md](dsh-slim-integration-plan.md)。

## 已知未满足（P0-05 / S-01）

- **P0-05 / S-01 未满足**：本版是本地研究构建，不具备执行前确定性归属门控。DSH rc.4 有 `agent/pre-step` 拒绝点，但没有可靠的聊天归属判定；技能与工具守卫不会拦截模型直接回答已归属任务。
- 讨论中的替代方向是独立显式命令、可信归属登记和前置拒绝/补派；它们不是现有功能，本版不宣称已保障归属。

## 配置入口与角色选项

- 客户端设置页的“专家委派”提供默认配置；会话模型窗口的“Auto Slim”开关仅为当前会话覆盖，禁止写入全局配置，未覆盖的会话使用设置页默认。二者都是配置级入口，不等同于模型已切换、任务已委派或议会已启动；实际动作以显式工具调用和宿主事件为准。
- 显式开启 Auto Slim 后，主强度选为 Auto（按动态 Auto，不当作模型原生 auto）；模型窗口的思考等级下拉可选 Auto，rc4 原生目录没有扩展项时该下拉由插件菜单提供。会话覆盖通过宿主 `storageDomain` 的 `dsh_auto_slim_sessions` 域持久化：刷新页面、插件 HMR 重载或宿主重启后仍保留，未覆盖的会话继续使用设置页默认；宿主不提供 `storageDomain`（或无法打开）时才退回仅进程内保存。插件 HMR 重挂后会枚举现有 live 主会话并重新挂接主强度控制器，已有会话不会因热重载静默失去动态 Auto。
- 每个角色（含议会席位、独立合成模式下的专用合成器）可分别设置推理强度；即使模型跟随主模型，强度也可独立设置。每个角色可附加自定义指导，最长 8000 字符，只改提示文本，不改变工具、文件、命令、网络等权限。
- 手动选择优先：判断或校验尚未结束时改档，待发消息按最新选择投递一次；已准备或已发出的请求不回写。宿主手动选档后显示“跟随手动”，修改判断超时、失败策略或角色配置不会恢复 Auto。可在当前会话重选 Auto 或关闭再开启；也可直接选其他档位。
- 新配置的默认策略是动态 Auto（`dynamic`），升级保留已有显式配置。模型原生 `auto` 是独立档位，只有适配器支持时才可用。菜单会提示不支持、暂时无法验证或实际应用失败；不能仅凭菜单选中状态判断请求已经改档。
- 设置页底部 sticky 操作栏提供共用说明区：鼠标悬停、键盘聚焦或停留在禁用控件上时显示对应选项的中英双语说明；原生下拉选项也带悬停标题。
- 动态 Auto 支持跨轮上下文：本地规则下，短追问（如“继续”“还是不对”）沿用上一轮有效强度，独立小问题（如问候、致谢、单句事实提问及短格式/礼貌约束）保持 `low` 且不污染上一轮上下文，未命中词表的歧义消息回退模型默认。
- 判断模型与可选任务便签（`config.auto.taskCard`，默认关闭）优先请求 `reasoningEffort: 'off'`；遇 `UNSUPPORTED_REASONING_EFFORT` 自动回退省略重试。`taskCard` 仅在 `auto.mode === 'model'` 且显式开启时于非中断轮次后异步更新（短追问与独立小问题跳过模型调用；脱敏、最多 120 字、无工具、无 `sessionId`、仅存内存），Token 用量按实际调用记录，和选档判断分开显示，不计入主／子会话小计。
- 判断模型若在无小问题特征的短追问上误选 `off`，且存在高于 `off` 的 `previousEffort` 并受目标模型支持时，会保留上一轮强度作为护栏。
- `mimo-v2.6-flash` 仅在 4080 现有目录中没有公开的 `reasoning.efforts`，不能据此断言模型原生不支持推理强度；它只是目录示例，实际支持以当前目录和适配器解析为准。
- 角色模型选择优先级（配置页“专家委派”同步显示）：Orchestrator（主会话）综合推理、任务规划、指令遵循，能力优先；Oracle 深度推理、架构分析、复杂代码理解，能力优先；Explorer 快速阅读、代码检索、长上下文，速度与成本优先；Librarian 工具调用、联网研究、资料归纳，性价比优先；Designer 前端开发、视觉审美、交互设计，能力优先；Fixer 代码生成、准确执行、工具调用，性价比优先、失败再升级，并承担测试编写与执行；Observer 多模态视觉理解、OCR，视觉能力优先；Councillor 独立分析、不同模型的观点差异，模型多样性优先；Council 长文本理解、逻辑归纳、分歧分析，综合能力与成本平衡。
- 第六普通专家 `librarian`：只读检索官方资料与版本并给出可追溯引用；无网时明确说明检索受限，不编造来源。不能写入文件，也不能再委派子代理。
- 旧五角色方案保留，`librarian` 作为第六个普通专家追加；不改变其他角色或议会席位权限。其强度、提示词自定义与备选策略与其他角色同等可用。

## 委派边界

- 委派由显式 `orchestrator` 入口触发，不保证识别纯自然语言中的委派意图。`delegationStrategy: 'aggressive'` 在 orchestrator 工具与角色已注册时启用运行时门控：每个真实用户轮次中，主会话在第一次尝试自己执行 `edit`/`write`/`apply_patch`/`bash`/`pwsh`/`powershell`/`cua_run_code` 等自执行工具（或宿主原生 `subagent`/`subagent_fork`/`workflow`）时会被 ToolGuard 拒绝，并提示先调用 `orchestrator`；一次 `completed` 或 `accepted` 的 orchestrator 执行结果解除该轮门控，失败/中止不算。`read`/`glob`/`grep` 等只读查询仍允许用于框定任务与核验。PTC-only 根（表层只暴露一个 `run_code`）的 `run_code` 是外层传输，会被放行；程序内的 SDK 绑定（`tools.edit`/`tools.bash`/`tools.orchestrator` 等）以真实工具名逐个重新经过同一个 ToolGuard。`balanced`/`conservative` 仍只做提示；插件或会话关闭、orchestrator 未注册时门控不生效。
- 委派时声明的 `scope` 用于**并行派发防冲突与限定条件下的完成后提醒**：同一时间两个活跃写任务的 `scope` 重叠会被拒绝（`SCOPE_CONFLICT`）；同一父会话续派时沿用首派工作目录和声明范围，可显式收窄，扩大须重新授权。相同输入只在任务活跃时去重；账本另行拒绝已记录的同一请求回放。
- 运行期**不再**按声明的 `scope` 本身硬拦全部文件写入，也不封禁父子 Shell/终端工具，使 `fixer`/`designer` 可以在同一委派内完成改代码、写测试和跑检查，减少把低难度验证交回主模型；但显式原生 `write`/`edit` 的实测目标受下面的运行时租约协调约束。只有写能力角色在**首派**（或流水线中已完成阶段）声明了**非空** `scope`，且该次运行以 `completed` 结束时，结果才可能附带只读的 `scopeAudit`：它只基于该次运行观察到的工具调用，提示越界写入目标、目标不明的写工具或 Shell/终端调用，**不证明文件实际变更**（Shell 路径未检查），不适用于空 `scope`、只读角色、失败/中止的运行或 `accepted` 续派回执，也不是 `accepted` 续派的完成报告。它仅作事后提示，不是 OS 沙箱，最终权限由宿主控制。只读角色、议会席位禁写/禁命令、禁子代理再委派、禁绕过 `orchestrator` 直接发 `send_message` 以及 `parentSession` 一致性校验均保持不变。
- **运行期文件协调与声明 `scope` 不同**：`scope` 用于并行派发预检、续派范围约束和事后 `scopeAudit`；运行时租约只跟踪经校验的活跃普通 `fixer`/`designer` 子代理通过精确原生 `write`/`edit` 与原生 `file_path` 实际触及的目标。第一个被允许的显式写入会记入该活跃任务的进程内目标租约（包括无 `scope` 或落在声明范围之外的写入，但绝不扩张 `scope`、授权或权限）。只要持有任务仍活跃，另一活跃任务对同一目标或与该租约重叠的声明范围发起精确原生 `write`/`edit`，ToolGuard 会在工具体执行前拒绝，并返回含工具、目标路径、同父持有者标识及“不要重试／先重新读取最新状态／由主编排器协调”的拒绝说明；该次调用不会改动原文件。同一任务重复写自己的目标幂等，无关目标仍可写；新派发或续派声明的范围若与活跃租约重叠，同样以 `SCOPE_CONFLICT` 拒绝。租约是**临时的运行期预留，不是声明范围、文件锁或授权**：随任务 `finish`／`rollback`／`forget` 或调度器释放而释放，不持久化、不跨重启继承；若一次已记入租约的调用随后又被其他守卫或宿主拒绝，租约仍保守保留到该任务释放。路径按宿主物理身份新鲜解析（含 Windows 大小写与链接别名）；无法解析、有歧义或首尾带空白的 `file_path` 不做猜测归一化，按原边界放行且不记租约。
- 运行期协调**不覆盖** `apply_patch`、其他写别名、Shell/终端/代码执行、父会话、只读角色、议会席位、已结束或身份不一致的调用者、远程执行及并非本插件经校验子代理的会话；宿主权限与沙箱仍是最终边界。冲突被拒后**不会自动重试、合并、回滚、重放、转移所有权或扩张范围**，子代理也不得自行重试；须由主会话或编排器协调，释放后由获准的调用者手动重新读取最新文件状态，再显式发起新的写入。通知只发给经校验的相关父会话：父会话收到一条以 `agent-message` 中继、`reportKind: 'file_conflict'` 标识的元数据消息，包含被拒工具、目标路径、请求子代理／角色／任务，以及同父时可选的原持有者任务与子代理标识；不含文件内容、旧／新文本、提示词或任务正文。通知不是授权、重试、完成或释放信号，入队不保证父模型已读或已处理；同一请求任务、目标与阻塞持有者的重复拒绝仅通知一次，通知队列也不是持久 outbox。
- 六个普通专家（`explorer`/`oracle`/`observer`/`fixer`/`designer`/`librarian`，含只读角色）的子代理模型可见工具面额外提供受限子作用域工具 `report_to_parent`：参数为 `kind`（`blocker`、`decision_needed`、`evidence` 之一）与 `message`，只向已校验的直接父会话上报；根会话、议会席位与独立合成器不提供此工具，它也不授予写、命令、再委派或其他宿主权限。`accepted`/已排队（queued）只表示插件受理或排入待处理队列，不代表宿主已接纳投递、父模型已读、已处理或任务有结论；应区分已排队、宿主实际接纳投递、确认未投递和无法确认，不能把未知当成功或失败。该反馈队列不是持久 outbox：重启、加载器重载或进程退出不保证保留或补投。
- `childId` 为随机 ID。若子代理仍在运行（本插件有活跃任务且宿主 Agent 为 `running`），`orchestrator` 的 `childId` 请求会作为下一次 step 的 **steer** 写入该子代理的待处理队列：不抢占或中断当前 step，只可能在当前 step 结束后的下一次 step 被消费；不新建 child、attempt 或任务锁，也不修改当前模型/思考强度，非空 `scope` 会被拒绝。该请求可带可选顶层参数 `replaceMessageId`（同一 child 的同一任务仍活跃时，取先前某次 steer 回执的 `messageId`）：仅当旧条目仍在待处理队列且已确认可从宿主 inbox 移除时才替换它，避免堆积多个待处理更新；替换不保证原子回滚，移除失败或状态无法确认时旧消息可能仍在队列，不能假定已撤销。返回 `accepted`/`delivery:'steer'`/`messageId` 仅表示插件已请求排队，不表示宿主已实际接纳或投递、父模型已读或任务完成；结果须区分已排队（queued）、宿主实际接纳投递、确认未投递和无法确认，不能把未知当成功；这些送达状态只并入下方的进度快照，不另发父会话通知或唤醒父模型。若当前运行在消费前结束，插件会在子代理转 idle 或调度器 dispose 时尽力从宿主待处理队列（next-step，或已被 claim 后退回 next-turn 的同一消息）撤回，避免它在以后无关回合突然生效；宿主 inbox 拒绝移除时撤回可能失败，此时应等完成通知后再按需重发或续派。待处理的 steer 只在进程内，不是持久 outbox；重启、加载器重载或进程退出不保证保留或补投。子代理结束后，`childId` 恢复原有有账本/锁的续派语义；仅强度变化时可在同一空闲子会话改档续派，供应商或模型变化、子会话失效时须显式重建并取得新 ID，不能静默复用旧结果。
- `orchestrator` 还接受可选的顶层 `intent`，用于明确已有 `childId` 请求的动作：`spawn` 只创建一次新的普通首派，不得同时传 `childId`、`replaceMessageId` 或 `pipeline`；`append` 必须带 `childId`，只向同一已确认且仍在运行的子代理排入下一次 step 的更新（可带 `replaceMessageId`，不得带 `pipeline`）；`continue` 必须带 `childId`，只为已建立且经核验空闲的子代理开启新一次执行（不得带 `replaceMessageId` 或 `pipeline`）。省略 `intent` 保留旧调用按当前状态自动路由及使用 `pipeline` 的兼容语义。显式 `append` 发现没有活跃运行、运行状态无法核验或子代理已不处于 `running`，以及显式 `continue` 发现子代理仍在运行或无法核验为空闲时，返回 `CHILD_RUN_STATE_CHANGED`（含 `field: 'childId'` 与可执行 `nextAction`），不会隐式改成另一种意图或新建执行；显式 `append` 在状态核验后、实际入队前发生同类变化时也返回该拒绝，不自动转为 `continue` 或 `spawn`。`replaceMessageId` 只可与显式 `append` 或省略 `intent` 的活动运行 steer 兼容路径同用，不能把空闲子会话重新变成续派。无效 `intent`、缺少 `childId`、`pipeline` 与显式意图混用等参数错误会返回对应的 `field` 与 `nextAction`，按提示纠正，不要原样重试或猜测意图。
- 默认（省略 `waitMode`）的普通直接首派只在真实宿主确认子代理已启动（有账本时记录 `dispatched`/`running`）后开始约 10 秒的默认等待窗口；窗口内完成返回真实终态，超时返回明确的 `accepted`（带真实 `childId`/`taskId`，不冒充完成）。预检和宿主启动本身不计入这个窗口，可能耗时更久。子代理继续后台运行，插件在终态对账和释放任务锁后向父会话投递一次完成通知；快速完成只返回工具结果，不重复通知。流水线、续派与议会仍按原有等待/接收语义运行。普通专家子代理标题统一为 `<role>: <description>`（如 `fixer: 修复问题`），不改变 childId、name、授权或去重身份。
- `orchestrator` 接受可选顶层 `waitMode`；唯一显式值为 `'background'`，仅用于省略 `intent` 或 `intent: 'spawn'` 的直接普通首派（不得同时有 `childId` 或 `pipeline`）。只有真实宿主已确认子代理启动（`subagent/start`，有账本时还记录到 `dispatched`/`running`）后才可返回 `accepted`；该模式在确认后不再执行默认的约 10 秒后确认等待，可立即返回 `accepted`。预检/启动仍可更久，确认前不会返回 `accepted`。无效值或与 `append`/`continue`/`pipeline`/`childId` 混用返回 `INVALID_ARGUMENT`、`field: 'waitMode'` 和 `nextAction`，且不派发。默认或 `background` 的 `accepted` 都不是完成结果；后台子代理仍只在终态唤醒一次，不自动重发。
- 普通首派最少只传 `role` 和 `prompt`，省略未使用的可选字段，不填 `childId: ""` 或 `pipeline: []`。遇到确定性参数错误请根据结果修正一次；需要续派时必须使用真实的 `childId`，不要删掉 ID 重发成新任务。详见 [首派参数与错误反馈](docs/orchestrator-delegation-failure-review.md)。
- 容量已满时返回 `NO_CAPACITY`，无法确认容量时返回 `CAPACITY_UNAVAILABLE`；两者都带 `field: 'capacity'` 和 `nextAction`，且不会创建尝试或子代理、不会排队或自动重试。已知容量满时等已有子代理结束；容量未知时先核对宿主容量信号，且只有真实状态变化的证据才重试。
- 普通专家以最终答复交付，不直接向用户提问；需要用户决定时通过 `report_to_parent` 告知父会话。同步返回或异步通知无法证实启动或完成时，先对账；未知不算失败，也不原样重发。发现原样重提无效参数时，提示仅供纠错，不改变校验结果或触发派发。
- 同角色按既有备选策略自动故障转移不改变任务所有权；前次可能已写入或状态未知时不得盲目重派，须先对账或报告。
- 仅用户显式取消或改派可释放或替换任务归属；容量不足、派发失败、仍在执行均不算完成，主模型不得因这些情况自行跨角色接管。
- Auto 判断预算通过宿主 `storageDomain` 落盘，在同一进程内重开后复用；旧任务未对账时保守拒绝；宿主无此服务时仅在进程内生效。不承诺重启后自动续派或跨进程强一致。
- 主任务的排队补充和重试共用一次判断预算。子任务、各席和独立合成各有自己的预算，纠错续派沿用原子任务的预算。主模型合成复用主任务 ID；无法确认该 ID 时只走本地规则或模型默认，不另发判断请求。
- 拒绝 `inheritContext`；不自动复制父对话、父历史或无关上下文，需要时显式传入。
- 该版本不支持硬超时，不提供自动终止保证；失败或不可用须如实报告。

## 委派进度显示

- 原生 `conversation.input.dock` 在输入框上方展示当前会话的委派进度，按会话隔离。只有在宿主或账本确认任务已启动后，才显示为执行中；可显示等待容量、实际模型判断、重试与备选、失败原因、取消与未对账等状态。
- 进度由轻量 `GET /api/dsh-auto-slim/progress?sessionId=…` 读取当前进程的近期状态，不是历史记录；不依赖模型输出或 `tool/call` 事件推断。界面只在页面可见且有活动时受控刷新；瞬时事件或每一次判断不保证都会被记录或可见。
- 该显示不是任务归属门控，也不会自动重派任务；空白或滞后不能作为任务未启动、未完成或可接管的依据，归属与对账仍以委派边界和账本记录为准。
- 普通专家运行中 steer 的送达回执并入同一进度快照：有记录时才出现 `messages` 数组（空则省略），每项仅有 `messageId`、`itemId`（对应同一 `items[].id`）、`childId`、`state`（`queued`／`delivered`／`not_delivered`／`unconfirmed`）与 `at`（毫秒时间戳），不含指令正文或子代理输出。`queued` 只表示插件已请求排队，`delivered` 只表示宿主记录了同一子代理、同一 `messageId` 的已接纳输入，不代表已读、已处理或任务完成；任务阶段与消息状态分开记录，任务完成不会改写或清除已确认的送达证据。排队、送达、确认未投递或无法确认的普通回执只更新这份只读进度，不向父会话投递通知消息、不唤醒父模型；真实阻塞上报与终态结果通知仍按原有路径送达。该消息证据仅在当前进程内按会话有界保存，不是持久 outbox：重启、插件重载或进程退出后不保留，也不保证补投或自动重发。
- `auto-slim/evidence` 保留原有 `dispatch.requested`，并新增仅元数据的 `dispatch.phase`：阶段为 `preflight`、`start-confirmed`、`returned`，包含 `type`、`taskId`、`stage`、`state`、`at` 以及适用时的 `attemptId`、`childId`、`reason`。两类事件按宿主证据记录实际的 `sessionId`、`callId`、`rootCallId`；无对应证据的字段省略，不猜测。事件区分预检、宿主确认启动与公开返回，不记录提示词或子代理输出，也不改变调度结果或唤醒次数；时间戳只用于本地观测，不是时延或性能保证。

## 议会与 Token

- `/council` 是系统指引中的显式请求写法，不表示已注册 slash 指令。对于明确的议会请求（含 `/council` 请求，或以“启动/召开/使用…议会”“start/convene a council”等祈使句开头的消息；“为什么没启动议会？”这类提问不算），根会话在 `slim_council` 调用前会被运行时 ToolGuard 锁定：调用其他任何工具都会被拒绝，并提示立即先调用 `slim_council`。席位有各自的只读工具（read/glob/grep），主模型不需要先做侦察或准备完整证据包。PTC-only 根的表层 `run_code` 会被放行，`tools.slim_council(...)` 内部绑定再经过同一守卫；其他被包裹的 `tools.*` 调用仍会被拒绝。议会或插件关闭、`slim_council` 未注册时不锁定。
- 议会默认使用独立合成器：各席独立作答，全部选定席位结束或明确失败后，合成器才依据席位原文与失败状态汇总。
- **I.6 独立合成**：独立合成器只能使用宿主的 `read`、`grep`、`glob` 查找并核对席位提供的引用来源。查找或核对失败，或所需工具不可用或被拒时，相关主张标为“未核实”。合成器不能执行 Shell 命令或测试、写文件、使用 MCP 或 LSP，也不能调用代理工具（包括发送消息和再委派）；核对引用不等于运行过命令或测试，也不证明测试通过。席位的权限与独立性、主模型合成模式均不变。本地 DSH 0.3.0-rc.4 隔离烟测验证了实际 `glob` → `grep` → `read` 核对夹具，以及主模型模式下零次独立合成调用；隔离验证不代表运行中的 Web 实例（端口 4080）已加载此版本。
- 可选的“由主模型合成”模式下，主会话须等全部选定席位真实启动且全部终态或明确失败，收到 `ready_for_main` 后读取全席原文与失败状态，核验共识、分歧和关键主张（含全票一致），证据优先、不盲从多数；此后仅根主模型可按需通过 `orchestrator` 委派**已启用**专家：`fixer` 做已授权的复现/测试，`oracle` 做只读风险分析，`designer` 做界面检查。修复必须已有用户原本授权，席位文字本身不构成授权，不得因议员文字自动执行；主模型须等子任务终态、评估可信证据并负责最终裁决，不重跑已证实例行工作；不得跳过席位或直接合成。权限不足或不可验证时显式标待证。
- “由主模型合成”时，独立供应商与合成模型仍禁用、独立配置保留；思考等级可选，使用单独的 `council.mainEffort`（默认 `inherit`），合成时真实生效，结束后恢复原等级，不覆盖用户手动选择。
- 议会席位是只读角色；权限无法落实时应拒绝，不得扩大权限。宿主以 PTC 根提供子代理工具时，插件只对认领的只读/零工具子代理，在其自身作用域把经角色策略过滤后的已解析 bindings 暴露为原生工具，不暴露可执行任意代码的 `run_code` 入口，也不改动原 PTC 根、写角色或其他会话。宿主以原生根提供工具但可见面含 own-layer 额外工具（例如 `dsh-cua` 的 `cua_run_code`）时，插件同样安装只暴露角色策略允许项的子作用域原生根；这些额外工具不会穿过该根，原生 ToolGuard 继续拒绝它们。PTC bindings 无法读取或子作用域原生根无法安装时仍拒绝创建子代理。
- `council.admissionWaitMs` 限制等候空闲席位的时间（1–2147483647 毫秒，默认 30000），可在设置页议会区直接调整；修改仅影响下一场，不会强行终止已运行的席位。取消会议或等待超时后不做部分合成。保留各席尝试历史，原文超限时明确报告，不静默截断。
- Token 统计只在进入用量页/切换会话时加载一次，之后仅由用户点击“刷新用量”手动统计；不轮询、不自动重算、不计价。页面按模型、Agent 类型、思考强度三个视角展示，模型与 Agent 类型行内再按实际思考强度细分。每个汇总行和强度子行都显示输入合计（未缓存输入 + 缓存读 + 缓存写）、缓存命中量、命中率、输出、推理（已含于输出，不重复加总）和调用数，并可展开查看未缓存输入明细、缺失覆盖与原始口径。主模型归 `main`；通过派发器真实创建并登记（或仅从已知角色名前缀推导且标明来源）的专家分别归 `explorer`/`oracle`/`designer`/`fixer`/`observer`/`librarian`/`councillor-*`/`council`；无法可靠归类的子代理——包括未启用 Auto Slim 时或其他机制创建的子代理——统一归 `other`，页面显示“其他”。报告区分无调用、未上报、部分上报、显式 0 和不可读，缺报不等于 0。汇总和表格用温度计图展示命中率：缓存读写完整上报且有输入时为完整值；上报不完整（覆盖率不完整）但已有可用读数时，以 ≈ 与斜纹显示已上报部分的近似值，未上报部分不计入；没有输入或没有可估算的上报时显示 —，不按 0 计。表格的覆盖缺口只用短内联星号标记，完整说明在悬停标题和无障碍标签中；`range` 额外计数无法归因/非法的 usage。命中率的两侧只使用同时上报未缓存输入、缓存读和缓存写的调用，并显示联合样本数。Auto Level 面板分别展示动态任务触发、实际应用、回退和未确认，以及实际请求的最终档位分布；Auto Token 开销按选档判断／任务便签分别列出，不计入主／子会话总量。历史或存储缺口不会算作零。详见 [Auto Level 与 Token 用量评审](docs/auto-level-token-usage-review.md)。已确认的议会席位和独立合成器归入 `council` 分组下钻展示，不二次累加。主模型合成时不创建独立合成调用；主模型自行执行的合成、核验与测试的 Token 归主会话，席位调用归实际席位；若主模型再委派专家，专家调用归对应子会话。
- 活跃会话按事件游标增量读取；冷会话缓存 15 秒，TTL 到期后若宿主 `stat.revision` 和身份均未变可复用已折叠状态，`refresh=1` 始终强制重读冷会话。报告响应带 `schemaVersion`、`sessionId`、`generatedAt` 和语义数据哈希 `dataVersion`；手动刷新若版本相同则不重绘统计区、不丢搜索/展开/焦点，失败保留上次成功数据并标明时间。API 以 `unavailable` 标示不可读、外部执行和缺日志，以 `range` 标示缺失用量和已发现链路中的排除数；优先使用宿主子树接口，不为计算排除数额外遍历全库。

## 验证

在包目录运行（`DSH_ROOT` 为本地 DSH 安装目录，按所用 shell 设置环境变量）。客户端仍以 `client.js` 作为宿主 Classic 入口；修改草稿源模块后用 `npm run build:client` 更新其生成区。`node scripts/build-client.mjs --check` 只校验，不改文件。

```sh
node scripts/build-client.mjs --check
npm test
npm run test:regression
npm run test:perf
npm run test:host -- --require-host --host "$DSH_ROOT"
npm run test:host:migration -- --host "$DSH_ROOT"
npm run check
```

- `test:perf` 验证配置读取次数与失效／规范化语义，不是时延或费用基准。
- 本地可选门禁：`npm run test:host` 或 `npm run check` 在无 `--host` 且无 `DSH_HOST_ROOT` 时打印 `SKIP` 并返回 0，不能当宿主通过。发布 CI 先跑 `npm test`，再跑 `npm run test:host -- --require-host --host "$DSH_ROOT"`（也可设置 `DSH_HOST_ROOT` 后仅传 `--require-host`）与独立迁移探针；未配置宿主、版本不符或探针失败均返回非零。`--keep` 保留隔离临时 profile 供取证，不应上传成含用户数据的发布产物。
- 宿主烟测使用临时隔离 profile、本地内存模型 adapter 和真实子代理。`probe-ptc.mjs` 是烟测的必需源文件：它验证官方 PTC 根下只读普通专家只得到 `read`／`glob`／`grep` 与模型可见的 `report_to_parent` 反馈工具（不暴露 `run_code` 或其他越权工具），并实际执行 `read`。`probe-file-conflict.mjs` 也是烟测的必需源文件：它在隔离临时工作区经真实挂载的 `orchestrator` 与宿主工具管线启动两个活跃普通 `fixer` 子代理（由本地内存模型 fixture 驱动，无外部模型），第一个真实原生 `edit` 共享临时文件并保持任务活跃；第二个对同一文件的精确原生 `edit` 与 `write` 均在修改前被运行期文件协调拒绝，文件仍保持第一个写入的内容，无关文件仍可写，经校验父会话收到 `reportKind: 'file_conflict'` 的仅元数据通知，且父模型在后续请求中实际看到它。只有在第一个子代理被释放并已产生结算通知后，第二个才手动 `read` 最新内容并成功 `write`；探针只验证这一显式原生工具场景，不表示 Shell／`apply_patch` 等被覆盖。浏览器探针另行手动使用，不属于 CI，不会被烟测自动连接到运行中的 Web 实例。
- 不得使用未授权路由、账号或代理调用真实模型；真实调用必须有独立明确授权。本地探针不承诺外部模型行为、费用或线上时延。
- 主模型合成反例验证公开交接、权限、失败尝试与核验指引，不证明任意外部模型一定遵守。

### rc.4 委派入口与派发诊断（第二阶段）

隔离真实宿主烟测（临时 profile、本地内存模型，无外部供应商/网络，不接触当前 GUI 或部署）新增 `scripts/probe-delegation-entry.mjs`，由 `scripts/smoke-host.mjs` 执行。使用真实原生根与官方 `PtcToolRegistry` 根（真实 `run_code` 外层分发与内层调用，不以直接调用原生工具体冒充 PTC）：

- 正常显式首派：原生与 PTC 各恰好 1 条 `dispatch.requested`、1 次真实 `subagent/start`。原生按宿主实际 `tool/call` id 匹配；PTC 按宿主 `tool/ptc-dispatch` 的 `subCallId` 与其 outer `rootCallId` 匹配，并产生 `entry.observed`／`entry.result`（`native`／`ptc-inner`）与 `entry.observation`（`ptc-outer`）。外层 `run_code` 成功本身不算委派启动。
- 同一 P2 历史无效参数（显式 `spawn` 同时带 `childId`）：原生与 PTC 都实际进入 `orchestrator`，返回 `INVALID_ARGUMENT`、`field: childId` 与 `nextAction`，0 次 `dispatch.requested`／启动；按提示纠正后各 1 次请求／启动。PTC 单个程序中的 3 个内层调用各自绑定实际 `subCallId`；其中一个被宿主 guard 拒绝并抛错、再由程序捕获后，外层 `run_code` 仍成功，只有有效调用产生 1 次请求／启动。该 guard 拒绝在宿主侧是没有结构化审批码的 `isError` 工具结果，`entry.result` 保持 `unknown`，不伪标为 `blocked`／`returned`／`failed`。
- 不可用／冲突夹具：宿主没有公开的逐 binding 撤回或替换 API，因此仅在专用 fixture agent 上临时覆盖官方 PTC registry 的有效 binding 视图（随后恢复），不把两项说成自然触发的宿主状态。缺失 binding 时提示有效 binding 不含本插件 `orchestrator`，`entry.surface` 为 `missing`，程序实际看到 `tools.orchestrator` 为 undefined；外层 `run_code` 成功但无内层调用，`entry.observation` 为 `no-call`，0 次请求／启动。同名冲突时有效 binding 解析到外部 `orchestrator` 定义，`entry.surface` 为 `conflict`，实际内层调用只进入外部定义且不产生插件 `entry.observed`、请求或启动，提示不推荐调用该绑定。
- 持有模型步骤声明的旧工具快照，同时关闭该会话委派配置使注册被移除：旧步骤的 `orchestrator` 调用被宿主以 `UNKNOWN_TOOL` 拒绝，`entry.result` 为 `unavailable`，无正文进入、无重放、无新 `dispatch.requested`／启动；已有后台子代理仍为 running、进度快照项不变；`tools/change` 复核后收敛，没有循环。重新开启后新步骤重新看到同一插件定义及正常指引。
- 只对一次调用生效的包装延迟真实 `subagents.startActivation`：释放前只见 `entry.observed`、`dispatch.requested` 与 `phase: preflight`，没有 `start-confirmed`／`subagent/start`／`entry.result`；释放后出现真实 `subagent/start`、`start-confirmed` 与 `returned`，仍只有 1 次请求与 1 次启动。

### rc.4 JSON 旧任务账本迁移

只针对宿主的 JSON `single` 快照（`dsh_auto_slim_tasks.json`，版本 1），不是任意存储后端的迁移。**先停止使用该存储的全部 DSH 实例及其它写入者**，确认从当前 profile 的实际 JSON 配置找到存储根（默认是 `DSH_HOME/storages`），并另存完整存储与配置备份。不要在运行中的 profile 上执行写入。还没有任务目录的旧 JSON 账本会拒绝开启，产生 `ledger.open.failed`／`ledger-migration-required`；不会让 rc.4 把未验证的旧键直接展开。

```sh
node scripts/migrate-task-ledger.mjs --storage-root "$STORAGE_ROOT"
node scripts/migrate-task-ledger.mjs --storage-root "$STORAGE_ROOT" --apply --offline
```

- 第一条只读预检记录数、格式和目标键冲突。第二条先保留原版快照及日志，将经过校验的逐记录文件在同卷目录暂存并校验读回，再发布新目录；原单文件不改。使用规范键保存旧的非安全 taskId，记录仍保留原 ID。目标目录或迁移锁存在时拒绝，不自动合并既有树，也不自动清理现场。若工具报告异常，请保留锁、备份、日志和暂存目录先核对，不盲目重跑。
- 已有 `tasks/` 逐记录树以现有树为准。用过旧版自动迁移且怀疑不全时，**不要**覆盖或重新导入旧快照；应在独立副本比较记录并对账。自定义非 JSON 后端先按其布局/导出契约另外验证，不使用这个 JSON 工具。
- 回滚：停机，保全已经迁移的整树和迁移日志，使用隔离副本把原样备份恢复到旧版存储根，再用旧布局核对原记录数与历史。确认旧版可读才切回。此步骤回到**升级前**快照；升级期间写入新树的记录不会自动合并到旧数据。
- 遗留 `judge-pending` 代表前次判断是否实际调用仍未知。重启、等待超时或迁移不会自动腾出该预算，避免为同一任务重复发起调用；也不当作判定成功。

## 兼容、许可与回滚

- 本地安装包可用 `npm pack --offline --ignore-scripts` 生成。升级前保存旧包和当前配置；只有在宿主加载、菜单和实际请求验证通过后，才将新版设为回滚基线。
- 使用独立 profile；不要与旧插件同时安装或启用，也不要把 alpha.6 装入旧 profile。保留旧 profile 作为回滚路径。
- 本项目沿用 MIT 许可；部分实现来自上游 MIT 项目，来源与版权声明见 [LICENSE](LICENSE)、[NOTICE](NOTICE)；`upstream/` 仅作开发参考，不随发布包分发。
- 升级前备份当前 profile 配置，并记录当前已知可用版本。回滚步骤：停用或移除 alpha.6 包 → 恢复升级前的配置备份并安装已知可用版本 → 重新加载 DSH，核对角色强度、委派、议会与 Token 配置；旧 profile 仍可作为最后退路。
