# 委派后续任务清单

`ccaafce` 后保留的三项 Agent Teams 借鉴项，当时均**待评估、未实现**。01–03 现已在本地通过全部六项验收。

**本地验证（2026-12-31，DSH 0.4.0-rc.1）：** `npm run check:release` 退出码 0，全仓测试 2104/2104，隔离 Host Smoke PASS，后续 Native/PTC 2/2。运行中的 profile 未热更新。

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

复核：主机配置下 `node --test test/task-ledger.test.mjs test/orchestrator.test.mjs` 通过 248 项。[回执渲染](../lib/orchestrator.js#L852-L879) · [首派次数断言](../test/orchestrator.test.mjs#L2359-L2369) · [追加、替换与短消息](../test/orchestrator.test.mjs#L7884-L7905)

### B02｜排队快照提前读取工作目录（本地回归，已修复）

03 开发时，[排队后锁定工作目录的测试](../test/dispatcher.test.mjs#L17390-L17447) 曾失败：文件服务不全时，快照在准入前读取了 `cwd`。现[先检查服务能力](../lib/workspace-status.js#L385-L392)，不足时标为 `unknown`。当时定向复测通过原测试及 30 项工作区测试。

### B03｜快照漏报与取样顺序（本地复核，已修复）

Windows 路径和超限尾项可能漏报，后一次取样也可能先于慢基线完成。现已补齐路径提示，并[等基线完成后再取样](../test/dispatcher.test.mjs#L15885-L15888)。本轮工作区与派发测试共 650 项，全部通过。
