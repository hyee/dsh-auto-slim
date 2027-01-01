# Auto Slim 低优先级交接

复核基线：`2a95ea5`。范围：从 `265382e3`（含）到 `93fac8e`，并复核其后的修复提交 `2a95ea5`。L11 早于此范围。

下列低优先级事项可选。标为已处理的条目附回归或核实结果，其余“验收”为后续验证方法。

本次 `npm run check:release` 通过：2176 项测试、DSH 0.4.0-rc.1 隔离宿主冒烟和 2 项宿主探针。未部署，未重放原会话。

## 本会话修复列表（独立于下方低优先级项）

### S01 已结算的临时服务失败在重载后无法续派（已修复）

两次首派返回 `provider-transport`；环境重新初始化后，按任务 ID 查到 `settled / failed / free / blocked`，按成员 ID 却得到 `unknown`。冷恢复索引未收录已结算的可恢复失败。传输错误本身不归因于插件。

[恢复验证](../lib/dispatcher.js#L2670) 只在原首派、消息、错误尾、工具结果、权限、模型、项目、范围与空闲状态均可核实时允许手动续派。[回归](../test/orchestrator.test.mjs#L10061) 覆盖两种 ID、只发一次增量、原失败不变与缺证拒绝。

### S02 进度摘要丢弃含连接号的合法标题（已修复）

[进度摘要](../lib/progress.js#L70-L78) 现在能显示 `处理 L06–L08 设置页，L06 仅可复现才改`。[回归](../test/progress.test.mjs#L308) 同时覆盖短横线、连接号、长度及敏感信息过滤。

### S03 冷续派重领身份后无法绑定定向取消（已修复）

此前[重新认领](../lib/task-registry.js#L614) 后缺少取消历史，导致启动绑定失败。现为新身份[初始化取消历史](../lib/dispatcher.js#L1789)，不重置已有防重记录。[回归](../test/orchestrator.test.mjs#L10061) 证明新轮可定向取消，重复调用不会再次中断。

### S04 来源交接拒绝提示未区分原因（已修复）

[交接提示](../lib/dispatcher.js#L6997-L7011) 区分“无法核实来源”与“已核实来源，但无法确认原成员在同一项目空闲”。[回归](../test/dispatcher.test.mjs#L18507) 保留原拒绝条件，外部会话不披露细节，拒绝时不派发。

### S05 宿主注入的项目指令被当作第二条用户输入（已修复）

[输入筛选](../lib/dispatcher.js#L2712) 排除宿主注入的 `agent-instructions/instructions`，仍要求唯一匹配的委派消息。[回归](../test/orchestrator.test.mjs#L10061) 覆盖真实格式、错误来源形态和第二条输入；未检查原成员私有历史。

### S06 已消费的项目指令或轮后元数据误阻续派（已修复）

[恢复检查](../lib/dispatcher.js#L2712-L2759) 不再把已消费的宿主指令、模型和计划通知、待办提醒或轮后标题更新视为新任务。[回归](../test/orchestrator.test.mjs#L10237) 保留未处理输入、额外执行及未知消息的拦截。

### S07 预检失败导致实际首派无法恢复（已修复）

[账本](../lib/task-ledger.js#L750) 按首次实际运行判断，不再固定取 `a1`。[预检回归](../test/task-ledger.test.mjs#L1196) 覆盖同请求的备用路由首次启动、未投递拒绝与多次运行；[续派测试](../test/orchestrator.test.mjs#L10331) 确认只给原成员发送一次剩余要求。

### S08 工具已返回错误但没有可选错误码时误拒续派（已修复）

[配对检查](../lib/dispatcher.js#L2740-L2758) 接受已返回且没有可选错误码的工具失败。[回归](../test/orchestrator.test.mjs#L10232) 仍拒绝 `TOOL_OUTCOME_UNKNOWN` 和未结束的调用。

## 委派、恢复与权限

### L01 中断核验全读父子历史（待量化）

[`inspectInterrupted`](../lib/dispatcher.js#L2670-L2697) 一次读取子会话全部非继承事件；需还原写入范围时，[`interruptedScope`](../lib/dispatcher.js#L2651-L2668) 也全读父会话非继承事件。父读取未传入 3 秒超时信号，[返回后才检查](../lib/dispatcher.js#L2759-L2760)，长历史或慢存储可能拖延状态查询。

- 建议：先分开计时；若开销明显，让父读取受同一预算约束，证据不足时不续派。
- 验收：用长历史和慢父读取验证超时能按预算返回、不变更归属；预算内完整证据仍能识别中断。

### L02 排队与结算分别采样文件（待量化）

带 `scope` 的任务在[排队 `acquireSpawnCapacity`](../lib/dispatcher.js#L2197) 和[结算 `rememberScope`](../lib/dispatcher.js#L1698-L1709) 时分别调用 [`snapshotScopeFiles`](../lib/workspace-status.js#L445-L465)。并发任务范围重叠时可能重复读文件，尚未压测。

- 建议：先测调用次数、读取字节和耗时；保留排队与交接两个独立基线，不跨时点复用快照。
- 验收：记录并发采样数据；排队期间改文件、结算后再改，分别核对 [`Since queuing` 和 `Since handoff`](../lib/dispatcher.js#L4374-L4378) 提示。

### L03 MCP 公共名无法唯一确定服务（已知限制）

上轮在 DSH `0.4.0-rc.1` 实测：`docs/get__issue` 与 `docs__get/issue`（服务/工具）均公开为 `mcp__docs__get__issue`。[`mcpServiceOf`](../lib/tool-policy.js#L86-L98) 对多处分隔符返回 `undefined`，按服务选择时可能排除合法工具。

- 建议：维持保守判定，等宿主提供可信的结构化服务归属，不猜前缀。
- 验收：仅凭公共名不能把歧义工具授权给任一服务；宿主提供归属后，分别只允许一个服务时均不串权。

### L04 中断已核实不等于任务成功（已处理）

[`taskStatusTool`](../lib/orchestrator.js#L3190) 保留原字段，明确 `settled / verified / interrupted` 只核实中断，不代表成功。[回归](../test/orchestrator.test.mjs#L10061) 覆盖 `pending`、`unreconciled` 和可续派、不可续派两种情况。

### L05 续派省略范围后交接提示退化（已修复）

省略 `scope` 时[核实原始路径](../lib/task-registry.js#L620)，在[结算时重新采样](../lib/dispatcher.js#L1698)，不改变授权。[交接回归](../test/dispatcher.test.mjs#L18632) 覆盖文件 `1 → 2 → 1` 仍提示 `modified`，无基线时保留 `unknown`；[链接改指](../test/task-registry.test.mjs#L2605) 后不再采样。

## 设置界面与文档

### L06 重命名中途锁定可能丢输入（静态复核，未改）

确认按钮位于原生禁用的 `fieldset` 内，未发现正常点击路径；未做真实浏览器时序复现。

输入新方案名后若进入保存或冲突状态，[外层 `fieldset`](../client.js#L2343-L2344) 已禁用，尚未实测锁定后仍可点击。若确认回调仍触发，[`edit`](../client.js#L1461-L1465) 可能拒绝编辑，但 [`Schemes`](../client.js#L1683-L1688) 会清空输入。

- 建议：先验证锁定与确认的时序；若可触发，仅在编辑被接受后关闭重命名。
- 验收：输入后切换为锁定再尝试确认，原名不变、输入仍在；解锁后可正常确认。

### L07 取消恢复备份会清除上次错误（已修复）

[`restoreFile`](../client.js#L2029) 仅在恢复被接受时清错。[回归](../test/client.test.mjs#L2789) 覆盖无效备份、取消覆盖保留错误和未保存草稿、再确认后清错并载入。

### L08 角色集合与展示顺序分开维护（已补测试）

对 [`roles` 与 `roleOrder`](../client.js#L8-L9) 分别[检查重复项和成员一致性](../test/client.test.mjs#L6134)，并对照[服务端角色集合](../lib/normalize-config.js#L5)，不改变展示顺序。

### L09 中英文权限截图底行被裁剪（未处理）

已目视核对[中文图](./tools.png)和[英文图](./tools_en.png)：[`MemberPermissions`](../client.js#L2108) 的 AgentTeams 末行在底栏上方只露出一部分，工具名和复选框难以辨认。

- 建议：下次更新截图时调整视口或裁到完整行，沿用原文件名。
- 验收：从[中文说明](../README.md#L28)和[英文说明](../README_en.md#L28)打开原图，末行文字、复选框完整可见。

## 本地环境与关停

### L10 本地 Git 文件监视配置告警（已确认环境提示）

独立运行下述命令，弃用提示来自标准错误，状态输出正常，退出码 0；未改配置。

本机执行 `git --no-optional-locks status --short` 时，Git 提示 `core.useBuiltinFSMonitor=true` 已弃用，退出码为 0。它会干扰日志判读，不是插件故障；[`runGitInspection`](../lib/workspace-status.js#L1005) 仅是仓库内调用 Git 的参考入口。

- 建议：按环境提示记录，不改插件或 Git 配置。
- 验收：在插件外运行同一命令，区分标准错误中的弃用提示、正常状态输出和退出码，不因提示单独判失败。

### L11 存储永久挂起可能拖住关停（已知限制）

此行为早于 `265382e3`。[议会 `dispose`](../lib/council.js#L2488-L2510) 等待 `retainedWrites`，[账本 `close`](../lib/task-ledger.js#L1748-L1771) 等在途写入和串行队列排空。若存储操作始终不返回，关停可能一直等待。

- 建议：如需诊断，先增加超时告警；不能为了限时返回而丢写、提前释放锁或宣告关闭。
- 验收：模拟悬挂写入，超过告警阈值后仍持锁且不报关闭；恢复存储后写入完整落盘，再释放锁并完成关停。
