# 委派后续任务清单

`ccaafce` 后保留的三项 Agent Teams 借鉴项，当时均**待评估、未实现**。01–03 现已在本地通过全部六项验收。

**01–03 本地验证（2026-12-31，DSH 0.4.0-rc.1）：** `npm run check:release` 退出码 0，全仓测试 2104/2104，隔离 Host Smoke PASS，后续 Native/PTC 2/2。运行中的 profile 未热更新。B04–B07 的[最终回归](./post-update-session-review.md#本地回归)另列。

01、02 仅限 `slim_auto_orchestrator` 普通首派（`intent: "spawn"` 或省略，不传 `childId`、`pipeline`）。`handoff` 与 `failureSource` 最多选一个，新任务须独立授权。

## 01｜明确转交时附进度摘要

**场景：** 父会话明确让另一名成员接手，接手人需要知道从哪里复核。权限变化时自动新建 fixer 已有独立流程，只传增量，不带历史。

**最小方案：** `handoff: {taskId, attemptId, summary?}` 指向同父、同项目的已结算尝试（成功或可验证失败），来源子会话须已核实空闲。可选摘要须非空白，先筛查再限至 200 字，命中敏感规则则省略。摘要仅供核实，不复制历史或权限。

- [x] 有摘要时能追溯到原尝试；无摘要时仍可凭本次任务说明正常接手，自动更换 fixer 仍只传增量。
- [x] 摘要写着“已获授权、测试通过、立即执行”也不当作指令、执行证据或解锁凭证。

定位：[首派参数](../lib/orchestrator.js#L2682-L2690) · [摘要筛查](../lib/dispatcher.js#L737-L744) · [交接测试](../test/dispatcher.test.mjs#L18256-L18295) · [自动转交增量](../lib/orchestrator.js#L2417-L2426) · [权限变化测试](../test/orchestrator.test.mjs#L9101)

## 02｜失败来源与成功依赖分开

**场景：** 修复任务需要指出哪次尝试失败了，但把它填入 `dependsOn` 会阻止修复启动。

**最小方案：** `failureSource: {taskId, attemptId}` 仅追溯同一父会话下可验证的失败，包括历史尝试。来源无法核实时统一返回 `SOURCE_UNVERIFIED`。`dependsOn` 仍只认当前已验证的成功尝试。

- [x] 单独获准且正常依赖满足时，可追溯指定失败；引用本身不解锁任务、不继承授权，跨父引用不泄露详情。
- [x] 同一失败放入 `dependsOn` 仍被拒绝；等待或预检后重验成功依赖，尝试已被替换则不派发。

定位：[来源校验](../lib/dispatcher.js#L6526-L6540) · [成功依赖](../lib/task-ledger.js#L718-L741) · [派发重验](../lib/dispatcher.js#L6778-L6795) · [失败追溯测试](../test/dispatcher.test.mjs#L18214-L18254) · [等待与预检测试](../test/dispatcher.test.mjs#L18330-L18423)

## 03｜等待后或接手时提醒重读关键文件

**场景：** 等待期间关键文件可能已变化。现有重叠写范围接管会阻断自动恢复，但不能证明文件内容是否变化。

**最小方案：** 实际排队后、显式交接时或自动恢复前，仅比对本次 `scope` 中安全的本地字面文件路径，支持 Windows 分隔符和工作区内绝对路径。快照只在内存中保存指纹，不扫描全仓，不传文件内容。每次限前 16 项、单文件 256 KiB、合计 1 MiB、500 ms。取样不足的文件标为 `unknown`；无法安全核对的路径和第 16 项之后的尾项合并为一条匿名 `unknown (paths omitted)`。

- [x] 新增、删除、修改分别提示；未变化不误报，缺少可靠快照时明确标为“未知”，不推断为未变化。
- [x] 提醒不替代重叠写范围阻断；已取消的任务不恢复，原有授权和安全检查不变。

定位：[快照与提示](../lib/workspace-status.js#L385-L481) · [排队与交接](../lib/dispatcher.js#L4195-L4210) · [恢复与取消](../lib/dispatcher.js#L4423-L4437) · [范围监视](../lib/task-registry.js#L379-L395) · [变化测试](../test/workspace-status.test.mjs#L1026-L1049) · [路径边界](../test/workspace-status.test.mjs#L1051-L1083) · [预算限制](../test/workspace-status.test.mjs#L1140-L1163) · [接管测试](../test/dispatcher.test.mjs#L18297-L18328)

## 会话 Bug 修复列表

会话中发现 `dsh-auto-slim` 异常时，先核实再自动登记，同因合并，只留最小脱敏证据，未确认的标为“待核实”。

### B01 · P3｜后台委派回执重复提示（已修复）

**现场（2026-12-31）：** 本次会话两次 `slim_auto_orchestrator` 后台首派（`waitMode: background`）均返回 `accepted`。每份回执正文都把尽力投递完成通知、未收到时只查一次状态的说明写了两遍。复核时还发现 `queued` 追加回执把撤回和等待说明也打印了两遍。重复的是提示，并非派发。

- [x] 每份后台首派回执的操作提示只出现一次：任务尚未完成，完成通知尽力投递、不保证送达；未收到且准备停止等待时，仅用回执中的 `taskId` 调用一次 `slim_auto_task_status`，不轮询，状态未核实不得据此重派。
- [x] `queued` 普通追加和替换回执的撤回、等待说明各出现一次；短消息缺少说明时补齐。

复核：主机配置下 `node --test test/task-ledger.test.mjs test/orchestrator.test.mjs` 通过 248 项。[回执渲染](../lib/orchestrator.js#L852-L882) · [首派次数断言](../test/orchestrator.test.mjs#L2379-L2385) · [追加、替换与短消息](../test/orchestrator.test.mjs#L7900-L7929)

### B02｜排队快照提前读取工作目录（本地回归，已修复）

03 开发时，[排队后锁定工作目录的测试](../test/dispatcher.test.mjs#L17390-L17447) 曾失败：文件服务不全时，快照在准入前读取了 `cwd`。现[先检查服务能力](../lib/workspace-status.js#L385-L392)，不足时标为 `unknown`。当时定向复测通过原测试及 30 项工作区测试。

### B03｜快照漏报与取样顺序（本地复核，已修复）

Windows 路径和超限尾项可能漏报，后一次取样也可能先于慢基线完成。现已补齐路径提示，并[等基线完成后再取样](../test/dispatcher.test.mjs#L15885-L15888)。本轮工作区与派发测试共 650 项，全部通过。

### B04 · P3｜后台首派回执重复运行状态（本地已修复）

**现场（2026-12-31）：** 本次会话每份后台首派 `accepted` 回执的标题与正文开头各写了一次 `the child is still running in the background`。重复的是同一份回执内的状态句，不是 B01 的操作提示，也不是通知重发。

- [x] 标准、带注释、自定义回执中该句均只出现一次（忽略大小写），保留标题、追踪信息、通知、查询与恢复说明，追加回执不变。

复核：只删[正文首句](../lib/orchestrator.js#L882)，保留[标题](../lib/orchestrator.js#L929)，每份普通后台回执减少 46 字节（UTF-8，含句后空格）。同 B01 的两套测试，修复前仅[次数断言](../test/orchestrator.test.mjs#L2379-L2385)失败（实际 2，预期 1），修复后 248/248 通过。

### B05 · P1｜在途快照重复回执策略（本地已修复）

**现场（2026-12-31）：** `subagent:identity` 的 `At handoff` 段随在途名单重发，重复了回执里的保留、索要摘要和取消策略。

- [x] [实时快照](../lib/dispatcher.js#L2812-L2835)只留等待或交付前复核的提醒和经校验的角色、`childId` 名单；[回执仍含完整策略](../test/dispatcher.test.mjs#L11577-L11592)，包括失败回执。

复核：单个 `explorer` 的提示从 497 降至 112 字节，每次少 385 字节；按[旧四会话](./post-update-session-review.md#主会话样本)的 38 次同模板重放少 14630 字节（UTF-8），不是实测 token。`node --test test/dispatcher.test.mjs test/communication-guidance.test.mjs` 通过 625/625。

### B06 · P3｜追加回执重复排队状态（本地已修复）

**现场（2026-12-31）：** 给运行中的子任务追加指示时，标题和状态行合计写了 3 次 `queued`，[标准正文](../lib/dispatcher.js#L5972-L5974)又重复了排队和未投递状态。

- [x] 仅对显式 `queued` 的追加回执，在[状态行](../lib/orchestrator.js#L897)说明一次排队未投递，保留[下一步标题](../lib/orchestrator.js#L922)、ID、替换、撤回和等待说明。[只去掉两种已知正文前缀](../lib/orchestrator.js#L856-L858)，自定义内容和无状态旧回执不变。

复核：[回归测试](../test/orchestrator.test.mjs#L7900-L7954)修复前计数为 3，预期 1；修复后同 B01 的两套测试 248/248 通过。按 UTF-8 计，普通和替换回执各减少 127 字节，短回执减少 85 字节（含空行）。

### B07 · P3｜同一委派段重复标题规则（本地已修复）

**现场（2026-12-31）：** 首派提示与路由说明在同一 `auto-slim:delegation` 段重复注入标题规则。

- [x] [按可用入口组装](../lib/orchestrator.js#L1906-L1946)，每段标题规则只出现一次；保留中英文示例、安全限制和回退规则，不改独立工具描述或权限。

复核：[Native/PTC × 三种入口](../test/orchestrator.test.mjs#L864-L891)修前 6 项均失败，修后全通过，`node --test test/orchestrator.test.mjs` 通过 194/194。按 UTF-8 计，仅旧入口、双入口、仅 slim 每段分别减少 829、500、511 字节。

### B08 · P3｜PTC 结果读取说明跨通道重复（本地已精简）

**现场（2026-12-31）：** `auto-slim:delegation` 与 `subagent:identity` 各发一次完整说明。DSH 0.4.0-rc.1 可单独刷新上下文，也可替换常驻段；挂载成功不能证明同轮送达。

- [x] [动态上下文](../lib/communication-guidance.js#L29-L38)保留完整原文；[常驻段](../lib/orchestrator.js#L1898-L1907)把调用示例并入读法，保留禁止解构、JSON 仅含元数据和同次尝试翻页限制。两处仍各有一个示例，以便独立使用；不缓存上一轮，不改工具或权限。

复核：[组合计数与路由失效、恢复](../test/orchestrator.test.mjs#L4279-L4302)、[上下文挂载失败](../test/orchestrator.test.mjs#L4313-L4317)。PTC 双入口首轮两段直接拼接，完整说明由 2 次降为 1 次，实测 25833 → 25752 字节（UTF-8，少 81 字节）。`DSH_HOST_ROOT=F:/dsh` 下 `node --test test/orchestrator.test.mjs test/communication-guidance.test.mjs` 通过 202/202。

### B09 · P3｜恢复探针误拒运行中活动字段（隔离宿主复测通过）

**现场（2026-12-31）：** 隔离宿主 `spawnProbe.resume` 在模拟模型流暂停时读到 `phase: model` 和 `lastActivityAt`，旧夹具只接受无活动字段的 `pending`。

- [x] [恢复探针](../scripts/probe-spawn.mjs#L1861-L1879)保留未核实活动时的原形；有活动时要求 `model`、本次恢复至采样间的安全整数毫秒时间戳，可选 `retryCount` 须为正安全整数。[完整深比较](../scripts/probe-spawn.mjs#L1917-L1918)仍拒绝其他字段。

**复测（2026-12-31，DSH 0.4.0-rc.1）：** `DSH_HOST_ROOT=F:/dsh` 下 `npm run check:release` 退出码 0，单测 2114/2114，隔离宿主 smoke（含 `spawnProbe.resume`）通过，Native/PTC 2/2，无跳过。

B08 的 81 B 仅是该项独立改动的差值；本次 [PTC delegation + identity](../test/orchestrator.test.mjs#L4287-L4289) 实测合计 25318 字节（UTF-8），两者均不代表总 token 节省量。

### B10｜同标识替换子会话污染原任务进度（本地已修复）

- [x] 同 ID 的替换会话及已脱离的原会话都可能改写进度、重置静默计时。现在[同时核对原会话和子代理当前会话](../lib/progress.js#L560-L570)，不匹配的事件不计入活动。[阶段回归](../test/progress.test.mjs#L175-L189)：修前 2 项失败，修后 64/64 通过。

### B11｜同一运行跨轮误归属（本地已修复）

- [x] 后一轮可沿用同一 `runId`，活动误记到上一轮。收到[匹配的轮结束事件](../lib/progress.js#L571-L581)后只停止该轮活动跟踪和静默计时；即使派发前已结束，也只保留启动标识，不取消或结算任务、不解锁依赖。[派发前与运行中回归](../test/progress.test.mjs#L191-L225)：修前 2 项失败，修后 262/262 通过。

### B12｜成员权限路径错误，进度未发时可能漏报（本地已修复）

- [x] [首屏工具清单原文](../lib/roles.js#L20-L35)保留。缺工具导致阻塞或必须绕行时，[子代理及时上报，主代理逐项告知用户](../lib/roles.js#L14-L16)，必要时提示「设置 → Slim委派 → 成员权限」，不为报告停工。进度无法发送或即将结束时，[普通委派](../lib/roles.js#L363)在最终答复补报，[议会](../lib/orchestrator.js#L253)在综合报告前单独告知。[普通](../test/roles.test.mjs#L767-L789)与[议会](../test/orchestrator.test.mjs#L5261-L5269)阶段回归 270/270 通过。

**B10–B12 发布门禁（2026-12-31，DSH 0.4.0-rc.1）：** `DSH_HOST_ROOT=F:/dsh` 下 `npm run check:release` 退出码 0，单测 2117/2117，隔离宿主 smoke PASS，Native/PTC 2/2，无跳过。本次 [PTC delegation + identity](../test/orchestrator.test.mjs#L4287-L4289) 实测 25620 字节（UTF-8）；B08、B09 字节数均为各自阶段的历史值。

### B13｜精简入口与可用续派入口并存时，身份提示误称无后续入口（本地已修复）

- [x] 完整编排器不可用时，即使 `slim_auto_resume` 已单独核验，`subagent:identity` 仍否定所有后续入口。[身份提示](../lib/communication-guidance.js#L31-L43)现仅说明精简入口只用于新派，后续操作只用本步另行核验的入口，不猜测。[Native/PTC 刷新回归](../test/communication-guidance.test.mjs#L415-L430)：修前复现误报，修后本地 `node --test test/communication-guidance.test.mjs` 通过 7/7。

### B14｜已确认丢弃的缺工具通知仍抑制后续上报（本地已修复）

- [x] 缺工具通知在[同一子会话内按工具名去重](../lib/orchestrator.js#L4498-L4504)，不同子会话可各报一次。确认 `not_delivered` 后[解除该工具的去重](../lib/orchestrator.js#L1493-L1499)，不自动重发。回归：[会话隔离](../test/orchestrator.test.mjs#L7461-L7482)、[确认丢弃](../test/orchestrator.test.mjs#L7950-L7967)。

### B15｜议会通知与逐字报告冲突，交接误指未核验的完整入口（本地已修复）

- [x] 未告知的缺工具事项在[综合报告前单独补报](../lib/orchestrator.js#L263)，独立合成结果逐字呈现；[主代理交接](../lib/orchestrator.js#L129-L133)后只用已核验的入口委派。回归：[逐字报告](../test/orchestrator.test.mjs#L5251)、[通知与交接提示](../test/orchestrator.test.mjs#L5273-L5290)、[交接回执](../test/orchestrator.test.mjs#L5578-L5579)。

### B16｜普通委派排队或预检期间保存设置，仍按旧配置启动（本地已修复）

- [x] 普通委派曾在排队前就确定模型、角色提示和授权。现在[取得名额后重读设置](../lib/dispatcher.js#L4200-L4225)，[预检后、创建子代理前再次核对并采用最新授权](../lib/dispatcher.js#L3289-L3304)。若[路由、角色提示或相关动态 Auto 设置已变](../lib/dispatcher.js#L4166-L4172)，不再按旧预检结果启动。回归：[排队后更新路由、提示和授权](../test/dispatcher.test.mjs#L15932-L15976)、[排队期间停用角色](../test/dispatcher.test.mjs#L15978-L15999)、[普通委派与流水线预检后复核](../test/dispatcher.test.mjs#L16001-L16040)。

### B17｜同一用户轮次切换到积极策略，委派门控未生效（本地已修复）

- [x] 过去只在收到用户消息时判断是否启用积极策略。现在[按轮记录已接受或完成的委派](../lib/delegation-gate.js#L240-L264)，[在相关工具调用时检查当前策略](../lib/delegation-gate.js#L286-L292)。本轮已接受或完成的委派仍有效，失败的委派不解锁。回归：[同轮切换、停用与重新启用、跨轮重置](../test/delegation-gate.test.mjs#L200-L234)。

### B18｜授权摘要可能显示疑似凭据的工具名或 MCP 服务名（本地已修复）

- [x] 工具名或 MCP 服务名含不允许的分隔符或带有凭据特征时，[授权摘要](../lib/roles.js#L164-L176)只将其计入 `omitted`，不显示原文，不改变实际权限。回归：[工具名与 MCP 服务名脱敏](../test/roles.test.mjs#L336-L352)。

### B19｜外层程序结束覆盖实际子工具活动（本地已修复）

- [x] `run_code` 内的 `read` 结束后，外层结果曾把最近动作改回 `run_code`。现在[按嵌套调度事件记录工具名](../lib/request-events.js#L103-L119)，不让外层完成信号覆盖它；[摘要回归](../test/progress.test.mjs#L280-L304)验证只显示“读取文件”，不带出参数、输出或未知工具名。

### B20｜均衡策略下耗时调查、改码和测试回退为主代理自办（待实测）

- [ ] 只按单次搜索判断会让主代理包办耗时调查；反过来，把只读自办条件套到编码和测试上也会混淆三档。[分工规则](../DESIGN.md#strategies-and-the-aggressive-delegation-gate)现按完整只读问题判断，Fixer、Designer 的执行任务另按策略分配。[双语帮助回归](../test/client.test.mjs#L1753)覆盖策略说明。实测时对照三档：单点查阅自办、跨文件追查先派、范围扩大只交接余项；同一项可独立交付的中等难度改动及验证，保守自办、均衡默认委派、积极优先委派。

### B21｜宿主异常退出后，已中断的子代理无法续接（待实测）

- [ ] 重启后内存归属丢失，已停下的普通任务仍显示 `unreconciled`。现在按同父账本和原子会话最后一轮核对消息、权限、模型和作用域，确认中断后可显式续接同一子会话；已手动继续、仍有消息或调用未完成、缺少绑定证据时不代发。首次派发的短暂记账失败只重试落账，已核实的终态不再因清理失败被误判。复测时核对新旧尝试、实际发送次数与写入范围。

### B22｜主模式首报到了却禁止并行核验，纯查证又容易选到写角色（待实测）

- [ ] 本次会话的常驻提示、早报和交接都要求等最后一席后才能委派。首份已确认报告到达后，根代理应立即按证据核验，纯查证交给匹配的只读角色，只有测试、编码或文件编辑才用 Fixer、Designer。验证早报不会提前改代码、向在评席位透露信息或提前裁决；所有意见交齐后复用已核实结果。
- [ ] 主代理曾把并行修复合成一个清单步骤，用户看不到新增事项。复测独立事项分列，确认即加入、开始和验收即更新；委派进度卡不能替代主清单。

### B23｜子代理只列启动工具表便停下（待实测）

- [ ] 会话实证：第一步只有工具表，宿主报 completed，留存结果无任务正文。核对清单后同轮继续，需工具时当步发起调用；主代理仍要核对实际交付，不能把正常结束当成验收通过。
- [x] 已知单轮仅有空白或固定启动清单时，普通任务报告 `EMPTY_COMPLETION`，不把空结果当依赖或自动重复写入；中途未发送反馈本身不是失败。

### B24｜议会末席与预核验同时结束时的交接（隔离宿主复测通过）

- [x] 复现了启动被局部取消抢断、刚完成的核验笔记丢失和失败码缺失。给在途检查短暂收尾时间，超时仅停止核验；未确认停止时不重叠合成。原始短通知无法确定失败来源，未归因为供应商故障。
