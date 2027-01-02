# 三、其他值得借鉴的设计（不以节省 Token 为目的）

> 供今后工程决策复查的独立设计说明。本文不是任务清单、操作手册或 Token 报告；只记录静态源码事实、对照判断、设计建议与可复核的验收用例。**第六节明确标为“本会话暂缓实现，仅作设计参考”**，不表示已实现，也不表示计划立即实施。

## 核查基线、记号与结论

| 对象 | 版本 | 本文读取的范围 |
| --- | --- | --- |
| dsh-auto-slim | [0.3.0](package.json#L1-L4) | 当前工作区的 `lib/`、`package.json`、`DESIGN.md`；不把包版本等同于已发布制品 |
| `@deepseek-ai/dsh-tool-subagent` | 0.4.0-rc.1 | 包清单、`src/index.ts` |
| `@deepseek-ai/dsh-subagent`（共同的宿主服务） | 0.4.0-rc.1 | 包清单、`src/index.ts`、`src/manager.ts`、`src/continuation-messages.ts`、`src/types.ts` |
| `@deepseek-ai/dsh-subagent-codex` | 0.4.0-rc.1 | 包清单、`src/index.ts`、`src/run.ts`、`src/wire.ts` |
| `@deepseek-ai/dsh-subagent-claude-code` | 0.4.0-rc.1 | 包清单、`lib/index.js` |

- 包的安装存在与版本由包清单和源码读取确认；**安装不等于启用**。本文没有读取真实会话、配置或启用状态，因此不判断这些插件是否正在某个 Profile 中加载。
- 静态读取，未运行项目代码、测试、外部模型或 Git 操作；没有读取 SDK/CLI 的内部实现。除本文所写外，运行态时序与跨版本行为均未验证。
- 外部包引用采用“`包名@版本`，`相对路径:行号`，函数/类名”的形式；项目源码采用相对链接。行号对应当前核查快照，后续改动可能移动。
- 记号：**源码事实**指所读文件直接显示的行为；**建议**和**未验证**均在文中显式标出。本文没有把推测写成事实。

**两条前提。** 第一，`dsh-tool-subagent` 是通用入口，会按所绑定 provider 的标志改变说明；Codex 与 Claude Code 两个已核查适配器则明确是 one-shot，`inheritsParentContext = false`，且不声明 `continuable`（`@deepseek-ai/dsh-subagent-codex@0.4.0-rc.1`，`src/index.ts:63-65`，`CodexProvider`；`@deepseek-ai/dsh-subagent-claude-code@0.4.0-rc.1`，`lib/index.js:502-507`，`ClaudeCodeProvider`）。第二，dsh-auto-slim 普通专家只走本地 `spawn`：它传入保留的 `childId`、`delivery: 'caller'`、`maxDepth: 1`（[lib/dispatcher.js:2359–2371](lib/dispatcher.js#L2359-L2371)）。**不能把一次性外部后端的收尾规则套到本地可续派任务上。**

### 简要结论

| 设计项 | 最值得保留的设计 | dsh-auto-slim 已有对照 | 决策 |
| --- | --- | --- | --- |
| ① 启动受理与完成分开 | 返回 activation 不等于返回结果；完成由独立通知或结果通道给出 | 以前台等待为主，后台有显式 `accepted` 回执、独立的终态通知和任务状态 | 已有且更适合本项目的任务账本与锁；**不移植“总是立即返回”** |
| ② 非空交付与成功条件 | 成功是严格合取：协议成功、无错误、结果非空、流正常结束 | 生命周期与首轮归属已核验，确认 `empty` 会使尝试失败；但 `unknown` 仍可能记 `succeeded/completed`，仅部分通知和下游出口限定 `present` | 已有前言感知判空与归属；**不能称为统一的非空成功门槛**。保留 `empty/unknown` 区分，不删除启动简报 |
| ③ 按阶段区分失败 | “哪里失败”与“能否重试”分开；阶段字段仅供诊断 | 重试分类与副作用约束较细，但阶段主要隐含在控制流和 reason 码中 | **部分借鉴**：可考虑将阶段作为独立的可选诊断字段；不改变恢复门槛 |
| ④ 取消与资源释放 | 取消是请求；清理失败可合并报告；结果可能早于资源释放 | 有精确中断资格检查、有界等待、未确认即保留锁和容量、取消中阻止继续注入 | 已有更严格契约；**不把“收到取消/结果”改成“已经停止”** |
| ⑤ 精确线程与轮次归属 | 线程、轮次、消息都核对真实身份；不属于当前请求的输出不能采用 | 以宿主 `runId`、轮次、消息回执、持久化事件提交顺序做归属证明 | 已有；**不把 app-server 协议搬进插件层**，仅固化身份映射与反例测试 |
| ⑥ 按真实后端能力生成操作说明 | 工具说明与可用选项来自声明能力，而非对后端的假设 | 已有“经核验的路由”文案与角色权限文案，但不等同于后端能力驱动 | **本会话暂缓实现，仅作设计参考**；与不改 schema 的静态文案精简严格区分 |

第①、④、⑤项的主要价值是提供独立对照，而不是再添加一套并行机制。第②项显示了空交付判空上的重合与主成功口径的差异，不能据此声称项目已实现 Claude 式严格非空条件。第三项有范围有限的诊断改进空间；第六项有学习价值，但当前不进入实现范围。所有建议均未在本轮实施。

## 职责边界：工具、适配器、宿主与插件

| 层 | 负责什么 | 不应从这一层推断什么 |
| --- | --- | --- |
| 原生委派工具 | 模型可见的参数与说明；调用 `startActivation()`；把已受理的 activation 名称返回给模型 | 启动返回不是最终结果；工具说明不是权限授予 |
| Codex 适配器 | 启动或监督一次性 app-server 子进程；维护私有 thread/turn 身份；校验该轮终态并选最终答案；报告阶段/类别；释放自己的句柄 | 不拥有父任务账本、角色权限、写入锁、重试许可或父会话后续消息 |
| Claude Code 适配器 | 通过官方 SDK 执行一次性子进程；严格判定 `result`；区分启动、结果、进程、清理阶段；在撤销和释放时等待受管子进程退出 | SDK 返回一段文本，不代表其语义正确或工作已验收；一次性运行不能续派 |
| 宿主 `dsh-subagent` | 管理 activation、名称/身份、容量、初始受理、终态观察、父通知、句柄清理和本地续派 | 宿主的 `accepted`、生命周期通知或 `output` 本身不替代任务层的业务验收 |
| dsh-auto-slim | 逻辑任务/尝试账本、角色与路由、声明写域、执行锁、写入目标租约、恢复资格、完成归属、自己的后台通知与结果缓存 | 插件不重新实现外部协议；也不把宿主通知无条件复制成第二条结果 |

一个容易忽略的边界是：宿主 `SubagentRun.result` 可能在资源释放之前就已经可用；接口文档明确要求管理器还必须等待自己的清理（`@deepseek-ai/dsh-subagent@0.4.0-rc.1`，`src/types.ts:248-271`，`SubagentRun`）。因此“拿到结果”和“已经可以释放锁”是两件事。

## 不可突破的共同边界

这些约束先于任何借鉴动作。它们不是可由工具说明替换的软建议，其中多数已有运行时实现。

| 约束 | 当前事实 | 借鉴时不能变成什么 |
| --- | --- | --- |
| 子会话启动简报与完整工具表 | 新会话要求先输出“任务简报：”开头的一句及“分组 \| 工具”表；文案在 [lib/roles.js:24–44](lib/roles.js#L24-L44)（`CHILD_PERMISSION_TABLE_GUIDANCE`、`withChildPermissionTableGuidance`），在新子任务装配时附加（[lib/dispatcher.js:3229–3231](lib/dispatcher.js#L3229-L3231)；[lib/council.js:1889](lib/council.js#L1889)） | 不删减、不缩成“仅内部工具”、不以“少输出”为由省略；能力驱动文案也不得让清单与实际可调用工具不一致。判空可以识别这段前言，但不能改写其契约 |
| 角色权限 | 读/写工具边界、只读角色和成员限制由策略执行（[lib/tool-policy.js:45–81](lib/tool-policy.js#L45-L81)）；自定义提示只是建议，不能覆盖宿主权限、固定角色规则、写域或用户决定（[lib/roles.js:46](lib/roles.js#L46)，`roleGuidance`） | 不把“后端能做到”写成“这个角色获准做”；动态说明不新增工具、审批绕过或只读例外 |
| 恢复 | 只在精确终态事实、失败类别和副作用证据允许时自动回退或同子恢复；不确定投递、权限拒绝、未归属工具调用、多轮输出等都有阻断（[lib/recovery-eligibility.js:44–80](lib/recovery-eligibility.js#L44-L80)；[lib/failure-evidence.js:1–21](lib/failure-evidence.js#L1-L21)） | 不把失败阶段、非空正文、后台通知或某个 `accepted` 当成可重试、可重新派发的证据；阶段不是重试开关 |
| 锁与写入归属 | 任务登记、完成时释放预留；只读角色不占写锁；未确认停止时保留 claim、任务/作用域锁并转为 `unreconciled`（[lib/child-lifecycle.js:332–363](lib/child-lifecycle.js#L332-L363)；[lib/task-registry.js:694–705](lib/task-registry.js#L694-L705)） | 不以请求取消、宿主结果、单条通知、超时或分类标签提前解锁；不把取消解释成允许回滚他人写入 |
| 交付 | 宿主交付子代理最终回复；dsh-auto-slim 自己发起的普通子任务以 `delivery: 'caller'` 启动，后台通知“尽力一次”并持久化回执（[lib/dispatch-protocol.js:5](lib/dispatch-protocol.js#L5)；[lib/task-notifications.js:115–143](lib/task-notifications.js#L115-L143)）；`sendMessage` 的续派由宿主通知，插件只保留匹配答案（[lib/dispatcher.js:4028–4035](lib/dispatcher.js#L4028-L4035)） | 不复制双份完成通知；不把截断通知当作完整结果，不在截断后静默重新派发；不替代宿主对原始答案的交付 |

---

## 1. 启动受理与任务完成严格分开（原生委派工具、宿主）

### 1.1 源码事实

**原生工具的返回值就是“启动凭据”，不是输出。** `mount()` 中的工具定义要求 `kind` 为常量 `activation`，渲染结果只有 `started subagent ${name}`（`@deepseek-ai/dsh-tool-subagent@0.4.0-rc.1`，`src/index.ts:205-277`，`mount()` 的 `defineTool` 输出 schema 与 `render`）。执行体在受理成功后只返回 `{ kind: 'activation', name }`（同文件 `src/index.ts:334-350`，`execute()`）。工具描述明确说它启动独立管理的子代理后立即返回；如仍在线，运行时稍后自动交付完成通知，通知通常包含最终回答，但若子代理最后一步刚给父代理发过消息，通知会省略结束文本。

**宿主把“已受理”和“已完成”建成不同对象与路径。** 本地启动解析于“初始消息已被 inbox 受理”，此前任何失败都会清理句柄、回滚 activation 和容量预留，且不会返回子 ID（`@deepseek-ai/dsh-subagent@0.4.0-rc.1`，`src/manager.ts:343-475`，`startLocal()`；`src/index.ts:229-272`，`startActivation()`）。`accept()` 才设置 `accepted = true` 并启动结算观察（`src/manager.ts:1163-1172`）；只有已受理的、交给父代理的激活才发送完成通知（`src/manager.ts:1345-1361`，`notifySettlement()`）。

**完成通知在来源上就是另一种消息。** 运行时结算消息使用 `source.kind = 'subagent-settled'`、`form = 'notice'`，与子代理自己写的 `agent-message` 区分（`@deepseek-ai/dsh-subagent@0.4.0-rc.1`，`src/continuation-messages.ts:13-39,131-173`，`createSettlementMessage()`）。通知先说明子代理如何结束，再附结束文本；无结束文本、结束文本因最后一步消息父代理而被省略，都会给出明确提示。这些是正常分支，不等于子代理没有产出。

**清理、通知、生命周期和结果解析有各自的顺序。** `finishDisposal()` 结束并清理后才删除 resident、释放容量，再发通知与 `subagent/end`，解析结果（`src/manager.ts:1327-1343`）。源码还显示：父通知由 `result` 构造，而 `subagent/end` 使用经过 teardown 归一化的 `terminal`（同段 `1329-1338`）。这里不据此断言缺陷，只说明**通知正文、生命周期事件和结果字段应分别核验**；项目侧确实另外检查生命周期（见 §1.3）。

### 1.2 真实场景与反例

- **把启动回执当结果。** 模型收到 `started subagent agent-1` 后直接向用户宣布任务完成，既没有结果，也没有终态证据。正确行为是等待运行时唤醒或结束本轮等待；需要收集的结果未到，不应给最终答复。工具的自有 guidance 也要求并行启动独立任务、只等待时结束本轮、完成所需结果后再向用户收尾（`@deepseek-ai/dsh-tool-subagent@0.4.0-rc.1`，`src/index.ts:213-218,334-350`）。
- **用通知缺文判空。** 子代理最后动作是向父代理发送结果消息时，host 会省略完成通知里的结束文本，防止重复（`src/continuation-messages.ts:137-162`）。此时“通知没有最终文本”是去重后的正常形态，不能据此判定失败，也不能要求子代理重发正文。
- **把一次后台受理当任务成功。** 后台回执只能证明当前时点已经交给执行/等待流程。后续可能取消、失败、空交付或需要核对副作用；它不授权重派，更不能释放任务锁。

### 1.3 dsh-auto-slim 的现有等价设计与缺口

**结论：等价设计已经存在，而且与本项目的持久账本、锁和副作用边界结合得更紧；没有需要借入的新机制。**

- **前台与后台是显式选择。** 普通同步委派最终返回终态结果；只有请求了后台模式，才可在得到启动信息后返回 `accepted`。回执常量明确写明“子代理仍在后台运行；这个已受理回执不是结果”，完成通知是尽力一次，未收到通知时可按精确 `taskId` 查询一次，不确定结果不授权重派（[lib/dispatch-protocol.js:5](lib/dispatch-protocol.js#L5)，`BACKGROUND_ACCEPTED_MESSAGE`；[lib/dispatcher.js:3543–3617](lib/dispatcher.js#L3543-L3617)，`runSpawnStage()` 后台分支）。这比把原生工具默认的“立即返回”直接套过来更符合本项目的锁和副作用模型。
- **真实启动才进入受理快照。** 后台返回依赖实际 `onStarted` 信息；如果作业先完成，则直接返回终态。`onStarted` 在激活句柄有效、回执可用并写入运行事实后触发；更严格的调用可要求观察到的生命周期启动（[lib/dispatcher.js:2501–2547](lib/dispatcher.js#L2501-L2547)、[lib/dispatcher.js:2613–2666](lib/dispatcher.js#L2613-L2666)）。返回的回执类型是带 `background: true` 的受理回执，不同于结算结果。
- **完成走另一条证据路径。** 同步路径先验证配对生命周期与可用的 `stopReason`，再用 `targetOutput()` 只取可归属到初始请求的输出；在有效的 `completed` 路径上，只有确认 `empty` 才记失败并返回 `EMPTY_COMPLETION`，`unknown` 仍可能进入成功记录（[lib/dispatcher.js:2867–2948](lib/dispatcher.js#L2867-L2948)，`attemptSpawn()` 的终态分支；详见 §2）。空交付的错误文案要求检查已有产物、只恢复未完成部分、不要重复写入（[lib/dispatcher.js:86](lib/dispatcher.js#L86)，`EMPTY_COMPLETION_MESSAGE`）。
- **通知来源与去重和宿主对齐。** 项目自己发起的普通子任务使用 `delivery: 'caller'`，因此宿主不会同时再发一份父通知（宿主 `notifySettlement()` 明确跳过 `caller`，`src/manager.ts:1347`）。插件的后台通知同样构造 `kind: 'subagent-settled'` 的来源，并在真正终态后尝试发送（[lib/dispatcher.js:517–585](lib/dispatcher.js#L517-L585)，`backgroundSettlementMessage()`；[lib/dispatcher.js:3585–3617](lib/dispatcher.js#L3585-L3617)）。续派通过宿主的 `sendMessage` 进行，宿主本身会通知，插件只保存匹配答案、不重发第二条完成通知（[lib/dispatcher.js:4028–4035](lib/dispatcher.js#L4028-L4035)）。
- **缺口。** 没有概念性缺口。需要注意的只是两处不对称：原生工具没有“同步返回终态”的默认模式，而项目有；原生的完成通知省略规则针对父消息去重，而项目的 `isEmptyCompletion` 针对启动前言去重。两者不可混用。

### 1.4 借鉴判断与最小改进

**不新增实现。** 可借鉴的是其清晰的对象分工：启动阶段只证明身份与受理；输出证据、终态证据、通知交付分别建模。项目已经用更细的 `taskId` / `attemptId` / `childId` / 锁和持久回执实现，并没有必须改的最小缺口。若未来改动触及返回路径，应保持“后台 `accepted` 不写成功、通知不命中即未知、同步返回必须经过终态判定”这三个断言，而不要为了与原生工具形式一致把普通同步委派改成立即返回。

### 1.5 不可破坏的不变量

1. `accepted` 只是可追踪的受理点，不是成功；终态类别只由经核验的结束事实决定。
2. 一个用户的启动简报与完整工具表只属于子会话进度前言，不触发或替代完成。
3. 子代理向父代理发送结果后，不得因通知去重而重复交付正文；也不得因正文被省略而判空。
4. 启动或投递结果不确定时保留归属；不能以超时、缺通知或工具返回文字作为重新派发的许可。
5. 插件自己发起的后台普通子任务由插件负责一次终态通知；宿主负责的续派不重复通知。通知尽力送达，但结果状态不以通知是否送达为转移。

### 1.6 可复核验收用例

以下均为静态设计用例，本轮未执行。

| 编号 | 场景或输入 | 应观察到的行为 |
| --- | --- | --- |
| 1-A | 调用原生工具成功启动一个仍在运行的子代理 | 结果只到 activation/name 或“已启动”文本；没有最终答案、没有成功任务记录；完成来自后续通知或结果 |
| 1-B | 子代理最后一步先给父代理发送了结果，再正常结束 | 完成通知可省略结束文本并说明原因；接收者不将省略判为空，也不重发；按消息来源区分运行时通知与代理消息 |
| 1-C | 项目后台委派在子代理完成后才获调度 | 作业先完成则直接返回终态结果；只有运行中的快照才返回 `accepted`，其 `message` 明确不是结果 |
| 1-D | 通知发送失败、未送达或被截断 | 任务结果不由通知投递状态决定；截断标记不宣告完整；按已验证路由读取原答案或核对任务状态，不自动重派 |

依据：`@deepseek-ai/dsh-tool-subagent@0.4.0-rc.1` `src/index.ts:210-277,334-350`；`@deepseek-ai/dsh-subagent@0.4.0-rc.1` `src/manager.ts:343-475,1163-1172,1327-1367`、`src/continuation-messages.ts:83-96,106-173`；[lib/dispatch-protocol.js:5](lib/dispatch-protocol.js#L5)、[lib/dispatcher.js:2909–2948](lib/dispatcher.js#L2909-L2948)、[lib/dispatcher.js:3543–3617](lib/dispatcher.js#L3543-L3617)、[lib/background-results.js:13–50](lib/background-results.js#L13-L50)。

---

## 2. 最终结果非空和成功条件（Claude Code）

### 2.1 源码事实

Claude Code 适配器用两步把“协议说成功”收紧为“可以返回的一段结果”。

1. `successfulResult(message)` 仅在 `message.subtype === 'success'` 时继续；否则按 SDK 子类型映射为 `limit`、`product-error` 或 `unknown`，抛出带固定事实的 `ClaudeCodeFailure`。即便是 `success`，只要 `message.is_error` 为真，或 `message.result.trim().length === 0`，也以 `query-run` / `invalid-result` 失败（`@deepseek-ai/dsh-subagent-claude-code@0.4.0-rc.1`，`lib/index.js:160-168,206-225`，`sdkFailureCategory()`、`successfulResult()`）。
2. `consumeClaudeQuery(query, …)` 消费完整 SDK 流，处理原生 `permission_denied` 诊断，对 `type === 'result'` 的消息调用严格判定；遍历结束后仍没有结果消息，同样报 `query-run` / `invalid-result`。只有拿到答案并正常结束迭代，才返回唯一文本输出与 `stopReason: 'completed'`（同文件 `lib/index.js:226-256`，`consumeClaudeQuery()`）。

发布后的运行还与进程失败竞态：正常结果只有在竞态没有先被进程失败打断时才能成立（同文件 `lib/index.js:426-465`，`startClaudeCodeRun()` 的 `settleRunResult({ attempt, ... })`）。所以“成功”至少是**协议成功、无错误标志、文本非空、流正常完成且未先被进程失败接管**的合取。它不检查文本是否真实描述成果，也不检查工作区产物。

### 2.2 真实场景与反例

- `subtype: 'success'` 但 `is_error: true`，或结果字符串只有空白：不得交付为完成。适配器以 `invalid-result` 拒绝，而不是猜测任务是否实际完成。
- `subtype: 'success'` 但流从未给出 `result` 消息：仍不得完成；找到“看起来像答案”的中间消息不够。
- 子代理只修改了文件，最终文字为空：Claude Code 一次性提供方拒绝把它报成成功结果。这不证明文件未写入；只证明不能从该运行取得合格的非空交付。调用方应检查产物，而不是把失败解释成没有副作用后立即重试。
- 反向反例：本地可续派子代理可能经历多个轮次、最后刚给父代理发消息而被宿主省略结束文本（§1）；它也可能确实只留下工作区变更。前一种不能用“必须非空 `result`”判失败；后一种若输出被确认为空（例如数组中没有文本块）会按空交付失败，若只是缺少可归属文本证据则为 `unknown`，当前主路径仍可能记成功（§2.3）。两种情况都不能用 Claude 的单轮 `result` 规则替代宿主终态和归属。

### 2.3 dsh-auto-slim 的现有等价设计与缺口

**结论：项目已有空交付判空、启动前言剔除和输出归属校验，但主成功路径并不是 Claude Code 式“必须非空”的统一合取。** 现状是：在适用的已完成路径上，确认 `empty` 才转失败；`unknown` 不等同于 `empty`，未能确认正文时仍可能记 `succeeded/completed`。后续出口对 `present` 的限制是保护性收窄，不等于任务终态本身失败。

- **文本提取和判空分开。** `extractText(output)` 只接受数组中的文本块，并按块连接；看不到数组就返回 `undefined`，`classifyDelivery(output)` 因而把它归为 `unknown`。数组存在但没有任何文本块时得到空字符串，会被判为 `empty`，不是 `unknown`；有文本时再按启动前言后的内容决定 `empty` 或 `present`（[lib/completion.js:1–37](lib/completion.js#L1-L37)，`extractText()`、`classifyDelivery()`）。
- **启动简报不是交付。** `isEmptyCompletion(text)` 在本地副本中先去掉了强制启动前言：以“任务简报：”开始的首行，以及紧接着符合“分组 / 工具”结构、至少有“内置工具”行且每格可解析的表格。只剩前言或空白才是空；不符合该前言结构、仍含其他文本时不算空（[lib/completion.js:20–31](lib/completion.js#L20-L31)，`isEmptyCompletion()`）。它不会修改真实输出，`classifyDelivery()` 返回的 `text` 仍是原文。这条逻辑保护了“必须打印简报和完整工具表”和“不能只打印简报就称完成”两个要求。
- **执行终态先行，只有确认的 `empty` 才反转已完成尝试。** 首派同步路径在生命周期与 `stopReason` 检查通过后，对 `stopReason === 'completed'` 分类 `targetOutput()`；当 `!settled.aborted && kind === 'empty'` 时才写失败、返回 `EMPTY_COMPLETION`，否则（包括 `unknown`、`present`）写 `succeeded` 并返回 `completed`，同时保留 `deliveryKind: kind`（[lib/dispatcher.js:2909–2948](lib/dispatcher.js#L2909-L2948)，`attemptSpawn()`）。续派在满足条件的 `completed` 路径上也只在 `delivery.kind === 'empty'` 时把 `stopReason` 改为 `error`；`unknown` 仍是 `completed`，随后映射为 `succeeded`（[lib/dispatcher.js:3984–4025](lib/dispatcher.js#L3984-L4025)，`finalizeContinuation()`）。在多轮场景下，`targetOutput()` 仅取通过验证的首轮答案；没有这个答案时，分类为 `unknown` 而非 `empty`（[lib/observation-evidence.js:29–40](lib/observation-evidence.js#L29-L40)）。因此，**“无法确认正文”的已完成任务在当前实现中仍可能保留成功状态**。
- **插件首派后台通知与宿主续派通知是两条路径。** 对插件自己发起的普通后台派发，`runSpawnStage()` 的跟踪分支把结果与 `deliveryKind` 传给 `backgroundSettlementMessage()`（[lib/dispatcher.js:3605–3608](lib/dispatcher.js#L3605-L3608)）；该函数在 `deliveryKind === 'unknown'` 时明示“Final text unavailable”，正常成功分支在 `deliveryKind === 'present'` 时才附完整文本（[lib/dispatcher.js:517–585](lib/dispatcher.js#L517-L585)）。完整答案缓存另要求 `normalCompletion && deliveryKind === 'present'` 及身份匹配（[lib/dispatcher.js:3599–3603](lib/dispatcher.js#L3599-L3603)）。续派由宿主的 `sendMessage` 发送自己的完成通知；插件不重建第二条通知，只在已验证条件且 `delivery?.kind === 'present'` 时保存本地可读答案（[lib/dispatcher.js:4028–4035](lib/dispatcher.js#L4028-L4035)）。所以“通知没有完整文本”与“主任务状态不是成功”也不是互推关系。
- **下游与旁路出口按可用性收窄。** 流水线只把前段 `deliveryKind === 'present'` 的文本交给下一阶段，空或不可归属都不传递（[lib/dispatcher.js:3629–3635](lib/dispatcher.js#L3629-L3635)）；委员会出口则在终态完成后调用 `isEmptyCompletion()`，空文本记 `EMPTY_COMPLETION`（[lib/council.js:1096–1115](lib/council.js#L1096-L1115)）。委员会更严格的处理不能反推主派发出口也拒绝 `unknown`。
- **缺口。** 当前缺口是成功口径而非生命周期归属：主派发的 `completed`/任务 `succeeded` 不要求 `present`，而流水线、完整答案缓存及插件首派后台通知对完整正文限定 `present`；宿主续派通知由宿主决定，插件只控制本地缓存。可观察后果是任务可能显示为执行成功，但没有可交付正文，插件首派后台通知会标明正文不可用。应在文档和契约中保留这层区分，不能写成“所有成功路径都已保证非空”。Claude 的 `is_error` 是产品 SDK 字段，项目仍应以宿主归一化终态为准，无需复制其类型映射。

### 2.4 借鉴判断与最小改进

**借鉴判断：Claude 的“合格结果才可作为交付”值得借鉴，但项目当前只在部分出口实现了这一约束，不能把它描述成主任务状态的既成事实。** 已实现且应保留的是：启动前言感知判空、确认 `empty` 转失败并把尝试写成失败、`unknown` 不冒充 `empty`、只有 `present` 才进入流水线或完整答案缓存。未实现、也不应冒充已实现的是：所有 `completed` 路径都要求 `present`。

**最小改进（建议，未实施），先固定口径而不是直接收紧状态：**

1. 将“任务执行完成”和“存在可交付正文”作为两个维度陈述：前者仍以生命周期、归属和账本成功为准；后者只接受已验证的 `present`。
2. 如果以后要在某个对外出口或任务状态上要求“必须可交付”，应单独定义该门槛并列出适用范围，尤其要处理多轮、宿主省略结束文本和空交付；不能把 `unknown` 简单并入 `empty`，也不能只改一条主路径而遗漏续派、通知或缓存。
3. 任何时候都不要为了收紧交付条件而删除启动简报、删除前言剔除逻辑，或复制 Claude 一次性适配器对 SDK 结果的判定来替代本地终态规则。

### 2.5 不可破坏的不变量与建议边界

1. **现状判据：** 在适用的已完成路径上，只有确认 `empty`（且首派路径未被取消）才把已完成尝试转为失败；`unknown` 不等于 `empty`，不能把无法确认正文写成“确认空交付”。当前这类未知任务仍可能保留 `succeeded/completed`。
2. **归属与生命周期：** 完成记录仍须有已验证的本地终态；交付正文只从可归属于本次请求的已验证输出中取。启动前言/工具表本身不算任务正文；前言与真实答案并存时，判空前剔除不得改写或删除真实输出。
3. **保护性出口（项目控制，正常完成路径）：** 分类为 `unknown` 时，本项目流水线不会把它当作阶段结果，完整答案缓存不会接收它，插件自己的首派后台通知也不会把它作为完整正文展示；这些出口只接受适用条件全部满足的 `present`。宿主自行发送的续派通知由其自身规则处理，插件不改写它，只控制本地缓存。这是出口约束，不等于主任务状态已经失败。
4. **空交付与通知：** 确认为空后的失败不自动回滚既有写入、不自动重复执行；通知建议检查产物并只恢复未完成部分。通知送达与否不改变任务状态；“通知未带完整正文”也不等于“确认空交付”。
5. **建议的统一口径（未实施）：** 任何对外声称“已产出可交付正文”的结果都应以验证过的 `present` 为前提；任务执行成功与正文可交付可以同时展示，但不得互相替代。是否把该要求提升为所有任务成功的前置条件，是独立的契约设计，不是本文声称的现状。

### 2.6 可复核验收用例

以下均为静态设计用例，本轮未执行。

| 编号 | 场景或输入 | 应观察到的行为 |
| --- | --- | --- |
| 2-A | Claude SDK 返回 `subtype: 'success'`、`is_error: true` 或仅空白 `result` | 产生 `ClaudeCodeFailure`，阶段 `query-run`、类别 `invalid-result`；不产生 `completed` 文本 |
| 2-B | SDK 流正常结束但从未出现 `result`，或存在中间文本 | 不把中间文本当结果；以 `query-run` / `invalid-result` 失败 |
| 2-C | 项目子会话输出只有“任务简报：…”、空行和完整权限表 | `classifyDelivery()` 为 `empty`；终态 `completed` 且适用该失败分支时记 `EMPTY_COMPLETION`、尝试写失败，不是成功 |
| 2-D | 同一启动前言之后还有实际任务结果；只有不构成该前言的普通文本；或数组存在但没有任何文本块 | 第一种为 `present` 且 `text` 保留原文；第二种不为空；第三种为 `empty` 而不是成功或 `unknown`。不能通过删除前言来“净化”用户可见输出 |
| 2-E | 多轮激活的最终 `result.output` 有文本，但初始请求的已验证答案不可用；或输出根本不是数组（没有可归属文本结构） | `classifyDelivery()` 为 `unknown`，不是 `empty`。当前适用 `completed` 的主派发/续派路径仍可能记 `succeeded/completed`（`deliveryKind: unknown`），不产生 `EMPTY_COMPLETION`；流水线与完整结果缓存不采用它，插件首派后台通知标明正文不可用。不能据此宣称“已交付非空正文” |

2-E 记录的是现状，不是建议中的严格成功口径。若将来提出“没有 `present` 就不得记成功”或更窄的对外交付门槛，应另立设计与验收，并同步覆盖主派发、续派、通知、流水线与缓存；不能把将来的保证回写成当前行为。

依据：`@deepseek-ai/dsh-subagent-claude-code@0.4.0-rc.1` `lib/index.js:206-256,426-465`；[lib/completion.js:1–37](lib/completion.js#L1-L37)、[lib/dispatcher.js:2909–2948](lib/dispatcher.js#L2909-L2948)、[lib/dispatcher.js:3599–3608](lib/dispatcher.js#L3599-L3608)、[lib/dispatcher.js:3629–3635](lib/dispatcher.js#L3629-L3635)、[lib/dispatcher.js:3984–4035](lib/dispatcher.js#L3984-L4035)、[lib/dispatcher.js:517–585](lib/dispatcher.js#L517-L585)、[lib/council.js:1096–1115](lib/council.js#L1096-L1115)、[lib/observation-evidence.js:29–40](lib/observation-evidence.js#L29-L40)。

---

## 3. 按阶段区分失败原因（Codex、Claude Code）

### 3.1 源码事实

**Codex：阶段、类别、可选 HTTP 状态组成固定诊断事实。** `CodexWireFailureFacts.stage` 是 `turn-start` 或 `turn`；`category` 包括 `limit`、`access-policy`、`service`、`transport`、`product-error`、`invalid-result`、`unknown`（`@deepseek-ai/dsh-subagent-codex@0.4.0-rc.1`，`src/wire.ts:20-31`）。协议适配器从终端错误对象映射类别，不认识的结构一律 `unknown`，不从错误消息猜原因（同文件 `src/wire.ts:86-149`，`objectFailureInfo()`、`failureInfo()`）。`runTurn()` 在发送 `turn/start` 的失败处记 `stage: 'turn-start'`；等待完成通知阶段失败记 `stage: 'turn'`；终端非 `completed` 时记解析出的类别和 HTTP 状态；上下文超限返回 `max-tokens`，但仍记录 `limit` 事实；状态 `completed` 却无输出则记 `turn` / `invalid-result`（同文件 `src/wire.ts:312-375`）。`interrupt()` 是明确的远端尽力请求，不是本地停机证明（同文件 `src/wire.ts:378-388`）。

更外层的 `startCodexRun()` 把阶段扩展为 `initialize`、`thread-start`、协议 `turn-start` / `turn`、`process`、`teardown`，并在固定诊断中写入产品、阶段、类别，以及可用的 HTTP 状态、退出码或信号（`@deepseek-ai/dsh-subagent-codex@0.4.0-rc.1`，`src/run.ts:71-104,190-217,284-304,315-354,380-426`，`failureDiagnostic()`、`disposeCodexChild()`、`startCodexRun()`）。对于已发布运行，它把具体事实放进有界的 `diagnostic`；宿主对结果的契约把诊断与助手输出分开（`@deepseek-ai/dsh-subagent@0.4.0-rc.1`，`src/types.ts:228-246`）。

**Claude Code：把失败归在查询启动、查询运行、进程或清理。** SDK 子类型只映射为 `limit`、`product-error` 或 `unknown`（`@deepseek-ai/dsh-subagent-claude-code@0.4.0-rc.1`，`lib/index.js:160-168`）。启动失败固定为 `query-start` / `unknown`；严格结果判定抛出的错误为 `query-run`，带具体类别或 `invalid-result`；已发布任务中，若进程结果先到且尚未收到结果消息，则归为 `process` / `process`，否则归为 `query-run` / `unknown`；清理函数失败抛 `teardown` / `unknown`。固定的 `failureDiagnostic()` 只输出产品、阶段、类别及退出码/信号（同文件 `lib/index.js:140-150,174-179,211-225,264-288,433-456`）。这些是静态阶段事实，不是对“是否可重试”的自动判定。

### 3.2 真实场景与反例

- **失败发生在哪一步，决定能否把输出当作模型结果。** Codex 在 `thread/start` 就失败，与模型有完整轮次后报限额，不是同一事件；Claude 进程在没有任何结果消息时退出，应与查询已正常给出 `result` 后的异常分开。把前者记成“模型拒绝/上下文不足”，或把后者一律当查询错误，都会误导排查。
- **终端 `completed` 之后清理失败不能算成功。** Claude 的 `disposeClaudeCodeChild()` 在等待退出失败时抛 `teardown`；Codex 的 `disposeCodexChild()` 同样有 teardown 失败事实（Codex `src/run.ts:190-217`；Claude `lib/index.js:264-288`）。产出了合格文本和资源已释放是两个条件。
- **阶段、类别、宿主 `stopReason`、重试资格不是同一张表。** 例如 Codex 的上下文超限可返回 `stopReason: 'max-tokens'`，同时保留阶段 `turn`、类别 `limit`；Claude 的 `sdkFailureCategory()` 把 `error_max_turns` 等归为 `limit`，这只是产品失败类别，不应在插件里直接解释成某个宿主停止原因或自动重试许可。`unknown` 也不应被写成服务故障。

### 3.3 dsh-auto-slim 的现有等价设计与缺口

**已有：失败类别与恢复资格分得很清，且以副作用安全为门槛。**

- `turnFailureFacts()` 只从真实 `turn/end` 的错误对象取 `code`、HTTP `status` 和有限的 provider 等待信息（[lib/observation-evidence.js:42–49](lib/observation-evidence.js#L42-L49)）。`classifyFailure()` 把这些事实归为 `delivery-unknown`、`denied`、`provider-transport`、`transient-provider` 或 `unknown`（[lib/failure-evidence.js:1–21](lib/failure-evidence.js#L1-L21)）。
- 恢复不是看到“服务错误”就执行：路由回退仅允许特定的 `transient-provider` 情形（[lib/recovery-eligibility.js:44–48](lib/recovery-eligibility.js#L44-L48)，`allowsRouteFallback()`）；同子恢复还要没有多轮、teardown 失败、取消或不确定投递，且已核验的调用证据只含读、声明写域或受控读取，副作用未被观察（同文件 `50–80`，`allowsSameChildRecovery()`、`writeRetrySafety()`）。确定性权限拒绝和投递未知在派发层直接阻断继续尝试（[lib/dispatcher.js:2972–2988](lib/dispatcher.js#L2972-L2988)）。
- 生命周期和账本已经区分不同失败事实：开始未发布的特定拒绝可与“可能已启动”的未知分离（[lib/child-lifecycle.js:138–209](lib/child-lifecycle.js#L138-L209)）；完成阶段若宿主结果说 `completed` 但配对生命周期证明是 `error`，会被视为 teardown 失败并阻止继续（[lib/dispatcher.js:2867–2872](lib/dispatcher.js#L2867-L2872)）；持久账本只接受有限且受控的失败类别（[lib/task-ledger.js:123–140](lib/task-ledger.js#L123-L140)）。

**缺口在诊断层，不在现有的恢复判断。** 项目已有执行里程碑和细分 reason 码，例如装配/预飞/受理/派发/继续等事件（[lib/dispatcher.js:3196](lib/dispatcher.js#L3196)、[lib/dispatcher.js:4048–4092](lib/dispatcher.js#L4048-L4092)），也有 `CHILD_ERROR`、`COMPLETION_UNVERIFIED`、`CHILD_ATTACH_FAILED` 等不同结果。但在本文所读的派发/续派主路径中，失败类别只回答“哪种原因”，未看到统一、稳定、可直接读取的“失败阶段”字段贯穿结果与账本；维护者需要从不同控制流分支和 reason 码推断阶段。委员会对 `result.diagnostic` 也只以严格正则展示一种原生本地失败摘要，不解析 Codex 或 Claude Code 的 `Product subagent failure (...)` 文本（[lib/council.js:1117–1149](lib/council.js#L1117-L1149)）。这不影响当前 `spawn` 的归属与重试安全，但降低故障分类与回顾的可读性。

### 3.4 借鉴判断与最小改进

**部分借鉴；不采用产品协议错误文本，不把阶段并入重试资格。** 可考虑的最小改进是：在现有失败结果/任务诊断中增加一个**可选、受控、仅描述性的阶段字段**，例如从既有控制流生成 `admission`、`start`、`turn`、`teardown`（具体词表需在实现前统一），用于诊断展示与回顾。阶段来源必须是项目已掌握的事件或明确分支，而不是解析 `result.diagnostic`、异常消息、工具返回字符串或产品协议。缺省或未知时保持缺省，不能猜。

这是一条**未实施的设计建议**。若将来采用，至少满足：

- 字段是附加的：旧账本记录没有它仍可读取；未知阶段不阻断当前行为，不需要据此回填历史。
- 它不参与 `classifyFailure()`、`allowsRouteFallback()`、`allowsSameChildRecovery()`、锁释放或任务状态转换；阶段的变化不得改变同一个失败的可重试结论。
- 不保存原始提供方错误、协议帧、工具参数或输出，只保存固定枚举对应的阶段；诊断文本仍遵守现有有界展示与来源约束。
- 不对没有经过宿主核验的“阶段”作业务事实展示；未观察到的阶段保持未知。

### 3.5 不可破坏的不变量

1. 终态 `stopReason`、失败类别、执行阶段、重试许可是四个维度；任何一个都不能从另一个自动推出。
2. 启动失败、轮次失败和清理失败必须可区分，清理失败不能被已生成的完成文本掩盖。
3. 只允许经证明安全的临时提供方故障触发自动回退/同子恢复；拒绝、投递未知、未归属输出、多轮和不确定副作用继续 fail-closed。
4. 诊断信息不包含凭据、原始协议载荷、工具输出转储或未净化异常文本。
5. 阶段字段即使未来出现也只是描述性证据，不是结束证明，不是权限，也不是重试开关。

### 3.6 可复核验收用例

以下均为静态设计用例，本轮未执行。

| 编号 | 场景或输入 | 应观察到的行为 |
| --- | --- | --- |
| 3-A | Codex 在 `turn/start` 请求阶段遇传输异常，或终端状态为有上下文的失败 | 前者阶段为 `turn-start`；后者阶段为 `turn`，类别从错误对象映射；未知结构记 `unknown`，不根据错误文案猜 |
| 3-B | Codex 状态 `completed` 却无输出，或 Claude 的 `success` 结果带 `is_error` | 都归为结果无效，而不是成功或模型拒绝；Claude 保持 `query-run` / `invalid-result` |
| 3-C | 已产出文本但清理等待退出失败；或项目结果说 `completed` 而配对的宿主终态证明为 `error` | 清理/终态不一致被报告为失败；项目不释放为成功，也不自动继续回退 |
| 3-D | 同一个 `transient-provider` 类别出现在开始阶段与清理阶段 | 现有项目门控对清理失败保持阻断；未来若加阶段字段，两个情形的可重试结论仍与当前一致，不因阶段标签改变 |
| 3-E | 只读角色遇到被鉴定的 `denied`，或普通失败归为 `unknown` | 不启动路由回退或同子恢复；不把阶段或类别文本当作用户授权变更依据 |

依据：`@deepseek-ai/dsh-subagent-codex@0.4.0-rc.1` `src/wire.ts:20-31,86-149,312-388`、`src/run.ts:71-104,190-217,284-426`；`@deepseek-ai/dsh-subagent-claude-code@0.4.0-rc.1` `lib/index.js:140-179,206-288,433-456`；[lib/failure-evidence.js:1–21](lib/failure-evidence.js#L1-L21)、[lib/recovery-eligibility.js:44–80](lib/recovery-eligibility.js#L44-L80)、[lib/council.js:1117–1149](lib/council.js#L1117-L1149)。

---

## 4. 请求取消、等待清理与资源释放（Claude Code、宿主）

### 4.1 源码事实

**Claude Code 把取消、退出等待和错误汇总放在一起。**

- `startClaudeCodeRun()` 先检查请求是否已中止，再建立本次运行的 controller；信号触发只撤销该 controller。启动失败且已创建真实子进程时，先请求取消并调用 `disposeClaudeCodeChild()`：关闭 SDK query（其错误记入清理失败列表后仍继续后续步骤）、调用 `child.terminate()`、等待 `waitForExit()` 并收集错误。**只要关闭或退出等待有错误，就先抛 `stage: 'teardown'` 的 `ClaudeCodeFailure`**（多个清理错误包在该错误的 `AggregateError` cause 中），不会执行最后的 `await child.done`；只有没有这些清理错误，才最终等待 `child.done` 并忽略其拒绝。启动 catch 中，如果清理抛错，则把启动失败与清理失败再包成 `AggregateError` 抛出，**先于取消判断**；只有清理成功且仍处于取消状态，才报告启动前取消。未创建 child 但已有 query 时，关闭失败也按清理失败汇总（`@deepseek-ai/dsh-subagent-claude-code@0.4.0-rc.1`，`lib/index.js:264-288,339-425`）。
- 已发布的一侧在 `settleRunResult()` 中把撤销状态、请求信号、取消回调交给统一结算；返回的句柄以 `teardown` 调用同一清理函数（同文件 `lib/index.js:426-481`，`startClaudeCodeRun()`）。`ManagedClaudeCodeProcess.kill()` 不自行选信号，而是把终止请求转交共享子进程所有者：若已请求过或已取得进程结果则返回 `false`，否则置 `killRequested = true` 并调用 `child.terminate()`（同文件 `lib/index.js:94-104`）。**`killed` 读取的是 `killRequested`，只表示 SDK 已请求终止，不是进程已退出，也不是清理成功**；`exitCode`、`signalCode`、`outcome` 才来自子进程 `done` 后的 `outcomeValue`（同文件 `lib/index.js:78-93`）。SDK query 的关闭仍只是其中一步，资源释放须以退出等待和进程结果为证，不能以 `killed` 为证。

**宿主把终止、等待、句柄释放和容量归还串成一个共享关闭事务。**

- `dispose()` 与自然结算共用幂等的 `close()`；第一次调用固定返回同一个关闭 Promise，后续调用不会重复清理（`@deepseek-ai/dsh-subagent@0.4.0-rc.1`，`src/manager.ts:954-970`，`dispose()`、`close()`）。
- `finishDisposal(activation, stop)` 中，外部运行被停止时先中止 controller，再开始清理并等待结果；本地运行则调用 cancel、等待 `whenIdle()`、尝试最后刷新状态。随后分别捕获“取得结果”和“释放句柄”两个边界的错误并汇总。只有之后才删除 resident、释放容量，通知、发结束事件并解析结果（同文件 `src/manager.ts:1263-1343`）。在特定完成结果仍有待处理 inbox 输入且 teardown 失败时，结果会被归一化为 `error`（同段 `1323-1326`）。
- 对外接口明确：`result` 可以在资源释放前可用；`dispose()` 才要求取消剩余工作、达到静止并释放资源（`src/types.ts:248-271`）。因此不能把 `await activation.result` 当作清理完成。

**请求与确认分别表达。** Claude 的 controller 被撤销后进入取消流程，但外部消费者仍须等待运行句柄和资源归位的证明。Codex 亦提供同样有意义的对照：`turn/interrupt` 是尽力远端取消，本地结算和子进程最终释放仍是权威（`@deepseek-ai/dsh-subagent-codex@0.4.0-rc.1`，`src/wire.ts:378-388`；`src/run.ts:190-217`）。

### 4.2 真实场景与反例

- **取消请求即解锁。** 父代理调用取消后立刻认为写域已经安全，开始另一个同路径写任务；原进程可能仍在处理工具调用或进行收尾写入。正确条件是终态确认、清理/停止证明和当前任务的锁释放条件都满足。取消请求不撤回已经产生的副作用，也不允许擅自回滚。
- **进程退出等于清理成功。** 子进程即使已经退出，句柄释放或退出等待仍可能失败。宿主汇集多个清理边界错误，而不是只报告第一个；项目也把未确认的停止保留为 `unreconciled`。把“没有再次收到取消错误”当作静止证明不充分。
- **收到结果就释放。** 宿主的完成结果可能早于资源释放；若消费者在 `result` 到达后删除 residency 并释放容量，后续清理可能面对过期身份。项目用配对生命周期与 dispose 结果作为门控，而不是单看结果 Promise。
- **把有界等待做成无限等待。** 用户/插件卸载时如果无限等一个不再回应的子进程，会永久占住请求和资源。合理设计是限时等待；超时仍没有证明就保留保守状态，等待后续一致的生命周期事实或卸载边界，而不是把超时本身当作停止。

### 4.3 dsh-auto-slim 的现有等价设计与缺口

**结论：现有实现覆盖了取消、确认、保留与释放，且对本地续派更严格；没有需要照搬的新流程。**

- **取消资格检查比“按名称中止”严格。** `cancelChild()` 必须核对当前父代理、角色、claim、身份、当前 run、当前打开轮次、实际消息及登记账本处于运行状态，还要确认它是当前容量观察中的那一 activation；检查失败就不发送中断。真正的中断调用返回后，其结果仍是 `status: 'pending'`，明确写着“已请求中断，未确认；等待经核验的结算；不自动重派”（[lib/dispatcher.js:1052–1131](lib/dispatcher.js#L1052-L1131)）。取消中又禁止继续 steer，直到锁释放（[lib/dispatcher.js:2704–2705](lib/dispatcher.js#L2704-L2705)）。
- **有界等待不代替确认。** `awaitActivation()` 在信号中止时调用 dispose，等待结果与 dispose 至宽限期；超时、结果拒绝、dispose 拒绝或没有可用终态都为 `unconfirmed`，它还会返回一个以后可核验的 `lateProof`，但本身不由此授权释放（[lib/child-lifecycle.js:507–603](lib/child-lifecycle.js#L507-L603)）。`stopActivation()` 只将 dispose 成功且未超时认作 confirmed（同文件 `605–621`）。
- **配对生命周期与持久写入后才解锁。** `holdUnconfirmedChild()` 等待同 `runId`、同父会话、有终态的配对结束；只有账本写入成功才按明确状态解锁，写入失败时仍保留任务锁，预算容量可另按事实释放（[lib/child-lifecycle.js:332–363](lib/child-lifecycle.js#L332-L363)）。启动之后尚未确认、取消未确认、结果拒绝且无法停止等分支都转 `unreconciled` 或保留暂停状态，不开启新的路由尝试（[lib/dispatcher.js:2719–2736,2792–2810,2875–2889](lib/dispatcher.js#L2719-L2889)）。
- **卸载与续派也按同一逻辑收敛。** 派发器 dispose 会中止活动请求、等待在途作业完成、对有精确回执的续派做受控静止、再处理待保留项和 reload 交接，而不是同步清空映射后立即返回（[lib/dispatcher.js:6101–6144](lib/dispatcher.js#L6101-L6144)）。续派在发送回执不明时也保留任务与作用域锁，不尝试回滚或重启（[lib/dispatcher.js:4251–4294](lib/dispatcher.js#L4251-L4294)）。
- **缺口。** 没有可靠性缺口需要由这两款适配器补齐。项目的等待有一个适配器没有的难点：宿主公开给调用方的是异步 `dispose()`，其结果与迟到证明都可能不可用；项目因此显式建模“未知/迟到证明”，而不是依赖某个后端总能及时释放。

### 4.4 借鉴判断与最小改进

**不新增取消或清理流程。** 可借鉴的工程手法是：幂等关闭共享同一个 Promise；逐个收集清理边界错误而不是提前吞掉；把“请求取消”“结果到达”“句柄释放”“可以解锁”分成四个判断。这些已经在宿主与项目中存在。项目需要保持的是自己的更保守做法：限时等待并保留锁，而不是照搬后端的内部超时、进程终止细节或假设 `result` 等于停机。最小改进仅是回归断言（尤其取消后无确认、清理失败但结果已产生、清理期间仍可能有写入三类），不是添加新机制。

### 4.5 不可破坏的不变量

1. 取消是请求；未得到匹配终态与停止证据前，任务仍占用其 claim、写作用域/目标租约与相应容量，不能解锁或重派。
2. 结果到达不证明资源释放；句柄清理可能失败，失败可导致完成结果不能被报成成功。
3. 清理函数必须幂等；多次取消或自然结算与取消并发时共享同一个释放过程，不重复释放同一预留。
4. 超时、插件卸载、用户取消、提供方不确定投递是不同原因；不得将插件卸载误记为普通用户取消（项目已有 `PLUGIN_RELOAD` 处理，[lib/dispatcher.js:3989–4023](lib/dispatcher.js#L3989-L4023)）。
5. 只读角色不占用写锁；写角色在取消后也不自动回滚既有写入；新的重叠写任务必须等真实解锁或用户裁定的新协调结果。
6. `killRequested` / `killed === true` 是“请求过终止”的标志，不是已退出或已清理的证明；进程退出状态与清理完成各有证据，不能提前释放任务归属。

### 4.6 可复核验收用例

以下均为静态设计用例，本轮未执行。

| 编号 | 场景或输入 | 应观察到的行为 |
| --- | --- | --- |
| 4-A | 子进程已启动并正在改文件，父代理发出取消 | 调用只报告中断/取消处于待确认；有匹配终态和停止证明后进入取消终态，不自动重新派发；带重叠写域的新任务此前被拒绝 |
| 4-B | 子进程退出但 `waitForExit()`/清理失败，或取消宽限期耗尽 | 不报告为正常停止；项目保留 `CANCEL_CONFIRMATION_FAILED` / `unreconciled` 及锁，等待核对迟到证明或卸载边界 |
| 4-C | Claude 启动尚未发布时取消，且启动失败后清理也失败（query 关闭或 `waitForExit` 出错） | 清理先收集错误并以 `teardown` 失败抛出；启动 catch 再把启动失败与清理失败汇总为 `AggregateError` 抛出，**先于取消判断**。只有清理无错且仍为取消请求时才报告启动前取消；两者都不产生已发布运行 |
| 4-D | 完成结果文本合格，但清理阶段出现错误 | 不能以文本合格覆盖清理失败；项目若观察到 completed 结果与 host error 终态不一致，按 `COMPLETION_UNVERIFIED` 阻止继续回退 |
| 4-E | 取消已请求、结果已到但配对 `subagent/end` 尚未到，模型试图对同一子代理继续注入 | 不接受新的 steer/继续；直到配对结束和账本证明后，才按允许的状态决定可续派或终止 |
| 4-F | SDK 已调用 `kill()`，`killed` 变为 `true`，但 `child.done` 尚未完成、退出结果仍为空 | 不能把 `killed` 当作已退出或清理完成；项目不得据此释放锁或开始重叠写入，仍须等待终止/退出与清理证据 |

依据：`@deepseek-ai/dsh-subagent-claude-code@0.4.0-rc.1` `lib/index.js:51-117,264-288,339-481`；`@deepseek-ai/dsh-subagent@0.4.0-rc.1` `src/manager.ts:954-970,1263-1343`、`src/types.ts:248-271`；[lib/dispatcher.js:2867–2988](lib/dispatcher.js#L2867-L2988)、[lib/child-lifecycle.js:262–447,507–621](lib/child-lifecycle.js#L507-L621)。

---

## 5. 用精确线程/轮次身份接收结果（Codex）

### 5.1 源码事实

Codex 适配器不把“连接上来的下一条通知”当作当前任务结果；它把身份绑定写到协议处理层。

**线程身份。** `startThread(cwd, signal)` 请求创建临时 thread，要求响应的 `thread.id` 是有效非空字符串，并明确拒绝非 `ephemeral: true` 的结果；之后只保存这个实例的 `threadId`。`runTurn()` 用该线程 ID 调用 `turn/start`，从响应读取并提交 `turn.id`。wire 对象不暴露通用请求入口，避免绕过身份约束去调用其他产品方法（`@deepseek-ai/dsh-subagent-codex@0.4.0-rc.1`，`src/wire.ts:187-193,285-328,460-483`）。

**轮次身份。** `handleNotification()` 对 `item/completed`、`turn/completed` 先核对 `threadId` 等于本次线程；再核对 `turnId` 等于已提交的轮次。若 `turn/start` 响应还没回来而通知先到，只有在存在进行中的完成等待时，才把该 ID 作为待确认并暂存早期通知；提交时必须一致，否则报冲突。属于其他 thread/turn 的通知直接忽略，不当作本次输出；在尚未开始 turn 时到达的无关通知也不会被拿来使用。完成通知只接受 `completed`、`interrupted`、`failed` 三种终态状态，并仅在该轮身份匹配时兑现完成 Promise（同文件 `src/wire.ts:636-710`，`handleNotification()`）。

**输出和交互请求也受同一身份约束。** `item/completed` 只有通过 thread/turn 过滤后才更新 `lastFinalAnswer`、`lastPartialAnswer` 或 `lastUnphasedAnswer`；`collectOutput()` 只按 `final_answer` 优先于 `partial_answer`、再优先于无 phase 的顺序选最后一项，空白不算输出，不考虑 commentary；身份核对发生在写入这些槽位时，而非拿到文本后再猜来源（同文件 `src/wire.ts:390-401,650-684`）。服务端发来的审批、权限或用户输入请求也校验 thread/turn；`MCP elicitation` 可用 null turn 是明确列出的协议例外，其他不匹配会被拒绝，未知方法不会被承诺支持（同文件 `src/wire.ts:485-507,575-628`）。

### 5.2 真实场景与反例

- **旧线程或旧轮的迟到通知。** 同一 transport 出现其他 thread/turn 的输出时，适配器不会将它纳入当前答案。用“连接上最后一条 agentMessage”作为完成内容是最直接的反例。
- **响应与通知竞态。** `item/completed` 可能早于 `turn/start` 响应到达。适配器不是直接采用或丢弃，而是先记录待确认 ID、等待响应提交并核对一致；之后才回放早期通知。不一致时使本次 wire 失败，而不是把两条身份“按最新值”合并。
- **完成通知先于发起它的客户端拿到响应。** 必须排队并验证，不能因为 Promise 尚未建立就丢掉或误投给下一次运行。
- **只有线程匹配、轮次不匹配。** 仍然不能接受。线程生命周期比轮次长，仅检查线程会混入另一个轮次的答案。

### 5.3 dsh-auto-slim 的现有等价设计与缺口

**结论：插件层已有以宿主事实为锚点的严格归属；不要直接把 app-server 的 thread/turn 校验器复制进来。**

- **生命周期身份。** `verifyChildTerminalEvidence()` 要求子代理恰好一次 `subagent/start` 和一次 `subagent/end`，两者的父会话和 `runId` 一致，顺序正确、终止原因合法，并在需要时与 activation 结果一致（[lib/child-lifecycle.js:476–505](lib/child-lifecycle.js#L476-L505)，`verifyChildTerminalEvidence()`）。`child-observation.js` 还把首轮绑定到确切的 child session 对象、父会话、`origin: 'subagent'`、唯一 start 的 `runId`；会话或运行身份改变会使 `run.changed` 成立，后续结果不能冒充首轮（[lib/child-observation.js:69–79,93–137](lib/child-observation.js#L69-L137)）。
- **轮次与答案身份。** 首轮只有 `assistant/message` 中同为该轮号的事件才会更新答案；`observeAnswer()` 校验事件序号、安全和持久化提交。单轮时 `taskOutcome(reason)` 直接返回 `reason`；多轮时，若 `reason !== 'completed'` 而后轮完成证明不匹配（`laterEnd.verified`、`laterEnd.start.verified`、`laterEnd.stopReason === reason` 未全成立），它直接保留 `reason`，不进入首轮答案判断。**其他所有多轮情形**（`reason === 'completed'`，或非 `completed` 且后轮证明匹配）都会取得 `verifiedEnd()` 的首轮 `end`（可能为 `undefined`）：若 `end` 存在且首轮答案不存在或序号不满足 `message.seq < first.answer.seq < end.seq`，就清除 `first.answer`；最后返回 `end?.stopReason`。因此返回值只能来自经验证的首轮结束或为 `undefined`，**`laterEnd` 仅是非 `completed` 分支的进入门槛，绝不返回其 `stopReason`**。另一种必须分开的情形是：答案存在且序号在输入与首轮结束之间，但 `answer.verified` 尚未为真——`taskOutcome()` 不会清除它，而是由 `targetOutput()` 的 `answer?.verified` 拒绝采用。对多轮场景，`targetOutput()` 只接受通过验证的首轮答案；未通过时输出不可用，进入 §2 的 `unknown` 路径（[lib/child-observation.js:74–79,212–220](lib/child-observation.js#L74-L220)；[lib/observation-evidence.js:29–40](lib/observation-evidence.js#L29-L40)）。
- **续派观测：候选记录与结算证据分层。** `createContinuationObservation()` 同时跟踪 activation 的 `runId` 和每个轮次。`onClaimed` 会核对打开轮次、同一 Agent/Session、`fromParent`（`role === 'user'`、来源 `agent-message`/`relay`、父 `senderSessionId`）、消息 ID、`returned.ids` 限制和已绑定回执后才收集 claim（[lib/continuation-observation.js:165–179](lib/continuation-observation.js#L165-L179)）。而 `onSessionEvent` 对 `user/message` 的候选记录只要求存在打开轮次、若携带轮次号则与打开轮次相同、消息 ID 非空且不与回执冲突、且不是重复记录；来源、会话/序号匹配、提交证明并不是候选入口的统一过滤条件。`matched` 不成立时只标记 changed，`committed` 仅在匹配且有轮次提交证明时生成，`parentReceipt = fromParent(data)` 也只记录为字段，留到后续结算；完成原因在结算时还要求 `record.parentReceipt`（[lib/continuation-observation.js:180–324](lib/continuation-observation.js#L180-L324)，其中结算条件见 `267–286`，`parentReceipt` 检查见 `274`）。`bindReceipt()` 会按确定的 `messageId` 过滤提交候选，`isCommittedSessionEvent()` 会按事件序号实际读取持久日志并比对同一对象。**候选被记录不等于已经归属；只有通过后续来源、运行/轮次、提交与顺序检查的记录才能参与结算。**（[lib/observation-evidence.js:12–23](lib/observation-evidence.js#L12-L23)）
- **投递回执也绑定身份。** 消息回执身份包含接收 Agent、确切 Session、消息 ID、队列序号、来源和文本摘要；确认投递要求同一消息、同一接收者和持久化提交（[lib/message-receipts.js:8–42](lib/message-receipts.js#L8-L42)）。`targetOutput()` 对无验证首轮答案的多轮完成不给出可缓存文本（§2）。
- **缺口。** 对当前仅使用本地 `spawn` 的路径没有归属缺口。若未来引入外部一次性适配器，不能给它保留本地可续派 `childId`：宿主明确拒绝非 continuable 提供方使用保留子 ID（`@deepseek-ai/dsh-subagent@0.4.0-rc.1`，`src/index.ts:249-252`），而当前派发器固定 `SPAWN_PROVIDER` 并绑定宿主本地生命周期。这是兼容边界，不是本轮待补功能。

### 5.4 借鉴判断与最小改进

**不增加身份系统，不复制 Codex wire 的状态机。** 借鉴点是其“只从当前确切身份产生输出”的严格性；项目已用宿主提供的更强证据链实现。下面是概念对应，**不是字段等价，也不是要求把 app-server 字段存进任务账本**：

| 要证明的事 | Codex 协议适配器的做法 | 本项目依赖的本地事实 |
| --- | --- | --- |
| 哪个持久子对象 | 实例私有 `threadId`，创建时校验临时线程 | 子会话 `childId`、父会话、宿主 `runId` 和注册身份 |
| 哪个执行轮次 | `turnId` 与当前已提交轮次 | 宿主轮次号、事件序号、activation/轮次结束顺序 |
| 哪条输入触发了它 | 本实例只有 `runTurn()` 启动的那一轮 | 回执 `messageId`、父来源、轮次号与持久化提交 |
| 哪段文本可交付 | 已通过 thread/turn 过滤的最终答案槽位 | 首轮已提交 `assistant/message` 或宿主归属明确的输出，经交付判空 |

没有生产代码方面的最小改进；最有用的是将“另一线程/另一轮迟到结果不采用”“早期通知只有在 ID 提交一致后才回放”“多个轮次不能把末轮当首轮交付”固化为回归场景。本轮未新增任何代码或测试。

### 5.5 不可破坏的不变量

1. 结果归属以确切执行身份和已提交事件为准；名称、角色、最后一条会话消息、同一连接或时间接近都不是身份。
2. 不属于当前 activation、子会话、轮次或回执的输出不能作为结算或交付依据，不能按“最新”覆盖；观测层可以先把待核验消息记为候选，但未满足来源、运行/轮次、提交和顺序条件前不得据此结算成功。
3. 早期通知可为竞态暂存，但只能在身份提交一致后生效；冲突 ID 不能取其一或重试到另一轮。
4. 多轮输出没有已验证的初始请求答案时，不可把任意终轮文本当原任务交付。`taskOutcome()` 只在 `end` 存在且首轮答案序号不在输入与首轮结束之间时清除 `first.answer`；答案序号在范围内但未验证时不会被它清除，而由 `targetOutput()` 的 `answer?.verified` 拒绝。两种情况下该答案都不能进入流水线或缓存，但不自动把父任务成功状态改为失败（§2）。
5. 一次性外部适配器不能伪装成本地可续派任务；当前项目不因读取这些插件而扩大派发后端范围。

### 5.6 可复核验收用例

以下均为静态设计用例，本轮未执行。

| 编号 | 场景或输入 | 应观察到的行为 |
| --- | --- | --- |
| 5-A | Codex 的 `item/completed` 或 `turn/completed` 来自另一 `threadId` 或另一 `turnId` | 不会更新答案、不会兑现当前轮完成；当前轮等待自己的终态。若待确认 ID 与提交 ID 冲突，则失败而非合并 |
| 5-B | 同一轮早期 `item/completed` 先于 `turn/start` 响应到达，之后响应给出的 ID 一致/不一致 | 一致则回放并正常结算；不一致则不采用早期答案，按协议身份冲突失败 |
| 5-C | 项目的一次 activation 含多个轮次、`reason === 'completed'` 且首轮结束已验证（`end` 存在）；首轮答案满足以下之一：A. 序号不在首条输入到首轮结束之间；B. 序号在范围内但 `answer.verified` 尚未为真 | 两种情形最终都不会交付首轮答案：A 由 `taskOutcome()` 清除 `first.answer`；B 不由 `taskOutcome()` 清除，但被 `targetOutput()` 的 `answer?.verified` 拒绝。此时分类为 `unknown` 而非 `empty`，后续不会采用末轮文本；当前主派发仍可能记 `succeeded/completed`（`deliveryKind: unknown`），流水线/完整结果缓存不采用，后台通知标明正文不可用 |
| 5-D | 旧 `runId` 的结束/答案迟到，或续派结果来自未绑定 `messageId` 的轮次 | 不完成当前尝试、不释放其锁；不将旧结果写入当前结果缓存 |
| 5-E | 尝试给 Codex/Claude 一次性提供方传保留的本地续派子 ID | 宿主在启动前以能力拒绝；管理员应另起完整任务，而不是依赖不存在的续派身份 |
| 5-F | 续派期间出现打开轮次内、ID 非空且轮次号匹配的 `user/message`，但其来源不是父代理 `relay`，或会话/序号/提交未验证 | 可能形成候选提交记录，但 `parentReceipt` 为假或 `committed` 未生成，并可能把 run 标为 changed；不能仅凭该候选结算为 `completed`。完成结算还要求父来源、已验证提交及正确顺序，未绑定到确定回执的候选会被过滤 |
| 5-G | 多轮 activation 的 `reason` 不是 `completed`：A. 后段完成证明缺失、未验证或 `stopReason` 不一致；B. 后段证明全部匹配 | A 直接保留原 `reason`。B 只是通过门槛，随后 `taskOutcome()` 仍取 `verifiedEnd()` 的首轮 `end` 并返回 `end?.stopReason`（可能为 `undefined`），不会返回 `laterEnd.stopReason`；仅在 `end` 存在且首轮答案越界时清除它 |

依据：`@deepseek-ai/dsh-subagent-codex@0.4.0-rc.1` `src/wire.ts:187-193,285-328,390-401,460-483,485-507,575-628,636-710`；`@deepseek-ai/dsh-subagent@0.4.0-rc.1` `src/index.ts:229-272`、`src/manager.ts:1327-1361`；[lib/child-lifecycle.js:476–505](lib/child-lifecycle.js#L476-L505)、[lib/child-observation.js:69–143,212–221](lib/child-observation.js#L69-L221)、[lib/continuation-observation.js:165–179](lib/continuation-observation.js#L165-L179)、[lib/continuation-observation.js:180–324](lib/continuation-observation.js#L180-L324)。

---

## 6. 按真实后端能力生成操作说明（原生委派工具）

> **本会话暂缓实现，仅作设计参考。** 本项不进入本轮实现：不新增或修改由后端能力驱动的工具说明，不改 schema，也不表示计划立即实施。以下只保留复杂性、兼容边界与今后评估条件。

### 6.1 源码事实：原生工具确实按绑定后端的声明改变模型所见内容

`dsh-tool-subagent` 不只是把固定文案绑到一个工具名上：

- `providerWording(inheritsParentContext)` 在挂载时按 provider 是否继承父会话历史生成不同的工具描述与 `prompt` 参数说明：继承时强调可延续之前的上下文，不继承时必须提供完整自包含任务（`@deepseek-ai/dsh-tool-subagent@0.4.0-rc.1`，`src/index.ts:107-136`）。
- 工具描述再按 `continuable === true` 分支：可续派时提示运行中可用 `send_message` 引导、结束后可继续会话；否则明确说该后端不接受后续消息（同文件 `src/index.ts:219-226`）。这一段会在模型看到的工具定义中直接出现。
- 参数 schema 也不是固定全集：模型选择字段在启用相应配置时加入，预设选择字段在存在选项时加入；`modelSelection` 支持还要求 provider 声明相应能力（同文件 `src/index.ts:159-178,244-265`，`mount()` 的 `parameters`）。
- 能力不满足时在挂载或 `subagent/provider-added` 时直接报错，不“降级成看起来支持”；provider 被移除时工具被销毁，加入时再挂载（同文件 `src/index.ts:161-189,358-373`）。工具共享 guidance 还按当时实际可用的委派工具名称列出启动选项（同文件 `src/index.ts:45,210-218`）。深度上限提示也按当前 agent 深度与配置动态给出（同文件 `src/index.ts:374-385`）。
- 宿主接口将这些标志定义为**信息性声明**：`inheritsParentContext` 告知工具描述而不授予工具、服务或权限；`continuable` 让管理器接管本地续派，否则 provider 只执行一次性启动，不接受后续消息（`@deepseek-ai/dsh-subagent@0.4.0-rc.1`，`src/types.ts:281-319`）。原生工具读取这些声明，是它能在同一个入口下正确对待本地续派与一次性 Codex/Claude 的原因。

### 6.2 为什么复杂：不是改一段提示词

**（一）声明兼容性。** 上述行为依赖 provider 对象上的多个可选或必需标志、`capabilities` 对象、工具配置和宿主服务版本；声明可以随新增 provider、HMR 或配置变化出现、消失或被替换。原生工具已经为此做了“未注册时等待、加入时挂载、移除时销毁、挂载/加入时验证能力”。如果插件还自己维护一套由这些声明推导的说明或选项，就要同时处理：未知/缺省值、被替换的 provider、父/子工具可见面的差异，以及项目声明的宿主版本范围与各版本字段语义是否一致。本文只核查了宿主 0.4.0-rc.1；**跨版本不兼容是待验证的风险，不是已观察到的故障**：一旦生成逻辑依赖某版本的内部字段或默认值，它就可能把可支持范围内的其他宿主版本变成错误说明或挂载失败。声明能力也不等于已经服务端验证：例如能力标志表示某类选项可用，具体请求仍要在启动时由宿主检查当前设置、路由和权限。

**（二）路由、权限与能力是不同判断。** “后端能做某操作”不说明“当前 Agent 获准做、当前入口可到达该操作”。项目已经存在多条独立约束：原生还是 PTC 入口由经核验的注册证据决定（[lib/orchestrator.js:2740–2775](lib/orchestrator.js#L2740-L2775)，`communicationRouteFor()`）；根/子身份和父关系由运行时核验（[lib/communication-guidance.js:147–155](lib/communication-guidance.js#L147-L155)）；角色工具最低集合、读/写边界和成员限制由策略决定（[lib/tool-policy.js:45–81](lib/tool-policy.js#L45-L81)）；dsh-auto-slim 自有子代理禁止通过宿主 `send_message` 绕过编排入口（[lib/task-registry.js:969–1005](lib/task-registry.js#L969-L1005)，`guardMessageTool()`）。因此不能把“provider 支持续派”直接改写成“模型可以发 `send_message` 给这个子代理”，也不能把 Claude/Codex 支持编辑文件直接改写成只读角色获得写权限。原生工具把信息说明与授权分开，正是这项设计最需要注意的部分。

**（三）按步变化可能迫使整份工具/SDK 输入重新发送。** 模型的工具定义、参数 schema 和系统提示都是请求输入的一部分。若说明、选项或工具可见面按步骤、provider 即时状态或路由变化，原本可复用的请求前缀就可能失效，提供方可能无法复用缓存而需要重新发送整份工具 schema/系统输入。即便变化只是说明文字，较短的文案也可能因触发重发而抵消节省。**这是架构层面的风险判断，本文没有对它做基准测量，也没有从所读源码证明具体提供方一定会如何缓存。** 因此不能把“能力驱动文案”当作纯展示层优化，更不能在未测量调用面、缓存行为和变化频率前假定它降低总成本。原生工具有意把一部分变化放在挂载边界（provider 添加/删除、配置变化），并对说明来源作集中管理；这本身也说明该处的动态程度需要宿主级测试和兼容维护，不适合作为顺手改动。

### 6.3 与不改 schema 的静态文案精简的区别

固定文案精简与按后端能力生成说明是两类变更：前者只改确定的文本，后者读取运行时声明并可能改变模型可见的工具面。本节只界定这个区别。

| 比较项 | 不改 schema 的静态文案精简 | 按真实后端能力生成说明 |
| --- | --- | --- |
| 输入来源 | 固定的指导文案在编写时确定 | 运行时 provider 声明、工具挂载、路由/能力/配置和步骤状态 |
| 改什么 | 只改固定文本的措辞和长度 | 可能改说明、参数提示、选项 schema、选项枚举或工具可见性 |
| 何时变化 | 随插件版本/挂载内容固定，不由后端或步骤临时决定 | 可在同一运行中随 provider、配置、入口或步骤改变 |
| 失败形态 | 语义丢失、规则与实现不一致，主要由审阅和固定断言发现 | 还可能有声明缺失/漂移、错误承诺不支持的操作、未知入口、动态 schema 与宿主校验不一致 |
| 请求影响 | 固定的新文本；无需引入运行时能力判定或按步生成 | 可能改变工具输入前缀，带来整份输入重发的风险；也可能造成说明与当前可见面不一致 |
| 验证方式 | 固定文案的契约/回归断言，不改选项与工具集合 | 需要宿主与 provider 版本矩阵、能力组合、挂载变更和步骤稳定性/传输成本验证 |

尤其不要用“只是把说明写短一点”来为后者立项：静态精简不需要知道哪个后端正在运行，而能力驱动要回答谁在运行、能做什么、当前是否允许、这一步的模型到底会看到什么。两者若混在一次改动中，文案好坏将无法与动态声明和重发的风险分开评估。

### 6.4 项目现状与兼容边界

项目并非完全没有能力/可用性相关文案：`communication-guidance.js` 只接受已验证的通信路由集合，未知路由输出“不猜入口、报告限制”；各模式有固定说明；`registerCommunicationContext()` 在身份/入口核验不成立时返回未挂载而不伪造。但这解决的是**已核验入口与所有权**，且当前实现以固定的文案分支表达，不是本节讨论的“按后端声明动态生成工具 schema 与操作说明”。原生工具的 `continuable` / `inheritsParentContext` 分支只是设计参照，不是要求把相同标志引入 dsh-auto-slim 的 schema 或开始调用外部 Claude/Codex 适配器。项目当前普通专家仍限定本地 `spawn`（[lib/dispatcher.js:2359–2371](lib/dispatcher.js#L2359-L2371)），`memberToolSelection()` 的选择是上限，子代理守卫仍负责最终限制（[lib/tool-policy.js:67–81](lib/tool-policy.js#L67-L81)）。

若以后重新评估，以下边界先于实现存在：

- 未来独立设计不得以顺手修改 schema、增加动态枚举、配置项或依赖内部宿主能力字段的方式实施；必须与静态文案调整分开，先完成兼容性、权限和成本论证。
- 能力声明只用于选择真实措辞，不授予工具、权限、审批或写域；权限和路由仍由现有宿主守卫、角色策略、注册验证和编排入口决定。一次性的 Codex/Claude 不能获得续派说明；可续派的本地 provider 也不能被说明成支持宿主原生 `send_message` 绕过插件所有权。
- 能力缺失、未知或查询失败时用中性、真实且不承诺操作的静态说明，不猜，不将“未声明”当作“不支持全部”，也不将候选能力当作当前已授权。
- 不破坏子会话首次启动简报与完整工具表，不为了缩短内容删除它们，不以能力动态化改变其工具清单真实性。
- 不将“长说明更精确”或“动态说明更先进”当作质量结论；当前保持静态文案是对复杂度、稳定性和兼容性的合理选择。

### 6.5 以后再评估的条件（不是计划）

1. **有可观察的实际需求。** 只有出现可复现的操作性错误，例如当前可达后端的能力差异确实导致模型选择了不支持的操作，且固定、真实的中性文案不足以解决，才值得考虑动态说明。仅为措辞统一或潜在节省则不触发。
2. **声明契约稳定可测。** 宿主对能力声明、默认值、能力变更事件和兼容策略有可依赖的契约，且能在项目支持的各宿主版本上验证；否则无法安全区分“没能力”“没启用”“没权限”和“版本未知”。
3. **路由、权限先隔离。** 说明由哪个已核验入口产生、哪些角色可见、当前执行是否获准，都必须先由现有机制定案；动态生成不得成为第二套授权判断。无法覆盖的组合宁可保持中性文案。
4. **变化范围与传输成本被证明可接受。** 优先只考虑挂载/配置变化时生成，并评估步骤内变化的成本；需要针对实际提供方的提示缓存和输入重发行为做测量，确认净收益和稳定性后才可能进入独立设计。若代价高于收益，应停在固定兼容文案。
5. **有版本矩阵与回滚边界。** 能列出支持的宿主/provider 版本、每种组合的期望说明与工具面，未知组合保持原静态行为；出现漂移时能回到静态基线，不需要改变任务锁、恢复或交付规则。

### 6.6 验证边界与未来验收用例

以下用例只用于以后若重新评估时验证，现在不执行，也不代表当前已实现的能力。

| 编号 | 未来评估时的场景 | 应满足的结果 |
| --- | --- | --- |
| 6-A | 一次性 Codex/Claude（`continuable !== true`）与本地可续派 provider 分别挂载 | 前者的说明不承诺后续消息；后者才在宿主实际允许时出现续派入口。两者都不因说明获得工具或权限 |
| 6-B | 当前角色只读、或对象是 dsh-auto-slim 自有的专家子代理 | 即使后端本身支持写入或续派，也不出现绕过角色和所有权的可执行承诺；原生 `send_message` 仍被守卫拒绝，正确入口仍是已核验的插件续派/反馈路径 |
| 6-C | provider 缺省/能力未知、在运行中被替换或暂时未注册，或请求的选项不受当前宿主支持 | 用真实、保守的说明或不显示相应选项，不猜测支持；启动仍由宿主按实际能力拒绝；不残留旧 provider 的说明和 schema |
| 6-D | 宿主/provider 组合在支持的版本范围内，包含能力字段缺省或新增 | 每个受测组合的工具说明与实际允许的操作一致，不因新增/缺失可选字段崩溃；未测试组合保持静态基线，不被宣传为支持 |
| 6-E | 动态说明或选项在步间保持不变，或仅随挂载变化；再与步骤内变化对照 | 对提供方请求前缀、缓存命中及整份工具/系统输入是否重发做可复核测量；未经测量和收益判断，不把步骤内变化带入默认路径 |
| 6-F | 不改 schema 的固定文案精简（比较基线）与能力驱动说明分别审查 | 静态改动只改变固定文案，不改变 schema、工具集合、能力分支或按步生成；两者不能混为同一项验收 |
| 6-G | 任一轮改动触碰子会话提示、工具定义或可见面 | 新子会话仍输出“任务简报：”与“分组 \| 工具”的完整真实清单；不删简报、不缩工具名、不将能力声明误做权限；角色、恢复、锁与交付契约不变 |

依据：`@deepseek-ai/dsh-tool-subagent@0.4.0-rc.1` `src/index.ts:45,107-136,159-189,205-277,334-385`；`@deepseek-ai/dsh-subagent@0.4.0-rc.1` `src/types.ts:133-144,281-319`；[lib/communication-guidance.js:10–46,76–95,147–165](lib/communication-guidance.js#L10-L165)、[lib/orchestrator.js:2740–2775](lib/orchestrator.js#L2740-L2775)、[lib/task-registry.js:969–1005](lib/task-registry.js#L969-L1005)、[lib/tool-policy.js:45–81](lib/tool-policy.js#L45-L81)。

---

## 未验证项与证据边界

- **没有运行态结论。** 未启动或观察任何实际子代理、模型、SDK、CLI、子进程或 Profile，也未核查任何插件的启用状态；不声称某项能力正在某个会话生效。仓库里的包版本也不等于某个已发布制品。
- **没有执行验证。** 文中验收表均为静态设计用例，不是测试结果。没有运行项目测试或证明实现满足全部用例；这正是今后需要单独授权实施/验证时的输入，而不是本文已完成的事项。
- **产品内部行为未核查。** 读完的是三个目标插件及宿主关键源码；未读 Claude Agent SDK、开源 Codex CLI/app-server 实现本身或共享子进程服务内部。诸如实际清理延迟、真实网络缓存行为、SDK 进程是否一定按预期退出，只能按适配器的调用与等待逻辑描述，不能外推为端到端保证。
- **宿主版本矩阵未验证。** 仅核查安装树中的 0.4.0-rc.1；项目声明支持更宽的宿主范围，但本文没有验证其他版本的声明字段、事件语义或兼容性。
- **SDK 输入重发是待验证风险。** 第六节关于整份工具/SDK 输入重发的讨论属于架构风险判断，不是已测量的收益/成本结论；不得据此宣称已实现、已优化 Token 或已形成立即实施计划。
- **无凭据与隐私内容。** 本文不引用真实会话、配置、凭据或工具输出转储；插件诊断的源码事实仅以阶段、固定类别和字段名记录，没有复制错误载荷或私有文本。
