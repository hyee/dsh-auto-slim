# dsh-auto-slim 健壮性与 Token 统计升级计划

日期：2026-12-24
状态：已进入实施（2026-12-24）。用户明确纠正：Token 页面不做实时轮询，仅在进入/切换页面时加载一次，之后由用户手动刷新。另新增要求：子代理标题带角色前缀（如 `fixer: 修复xxx`）；无法归类的子代理统一归入 `other`（页面显示“其他”）。

### 本轮实施状态（2026-12-24）

- **已实现并单测通过**：`byAgentType` 与 `other` 汇总、可信 `onRole` 归因（派发/议会创建时）、模型/Agent 行内强度细分、`council.efforts`、`promptTokens`/完整性布尔/推理列、`dataVersion`/`schemaVersion`/`generatedAt`/`sessionId`、`range` 的无法归因/非法用量计数、冷 revision 复用、fallback 子级索引；Token 页面三维度五指标、仅手动刷新、单飞/超时/旧响应隔离/相同版本不重绘、`unattributedUsageCalls`/`invalidUsageCalls` 展示；普通专家标题 `<role>: <description>`。
- **已实现（best-effort，仍有限制）**：直接首派启动并记录 running 后有界等待，超预算返回 `accepted`，后台 job 在终态证据校验、ledger、释放锁之后由插件通过父 Agent 投递**一次** `subagent-settled` UserMessage（含结果/失败/scopeAudit 概要）。不依赖 host `delivery:'parent'`，`delivery:'caller'` 对无 sessionPersistence 宿主保持兼容。启动/preflight 本身不在 budget 内；通知只在父 Agent 仍可投递时有效，未实现持久 outbox/离线父会话重放。
- **运行中 steer 已实现**：对活跃且 live Agent 为 `running` 的 child，`orchestrator childId` 的增量消息经父会话对 `child.send(..., 'next-step', false)` 入队，不新建 attempt/锁、不改模型/强度、非空 scope 拒绝；`agent/status === idle` 时按唯一 messageId 调 `inbox.remove` 撤回尚未消费的消息（兼容 claim 后回退至 nextTurn 的消息），dispose 时先尽力撤回再清监听；若宿主 inbox 拒绝移除或消息已被消费则保留/清理语义按 best-effort 说明。真实宿主无慢速 steer 自动探针，覆盖为 fake live Agent 单测 + 宿主 API 源码核对。
- **部分实现/后续项**：从持久 task ledger 恢复历史 child→role（当前有界内存登记 + 规范 name 派生，历史未知归 `other`）；报告级缓存/单飞合并/有界并发/条件响应；真实 rc.4 的“慢子代理→父 inbox→自动续跑”时延探针与真实浏览器五指标/暗色布局自动化；性能基线与 p95 门槛。上述未完成项不得在交付说明中称为已验收。
- **已完成验证**：`npm test` 770/770；`DSH_HOST_ROOT=F:\dsh npm run test:host` 实际运行并通过（含 ledgerProbe 的 per-record 读取修正）；未执行真实浏览器自动化或真实外部模型测试。

原始计划如下（保留作验收口径）：

## 1. 目标与范围

本计划合并两项工作：

1. 修复本会话暴露的子代理中断后父会话无法及时唤醒，以及前序审查中尚未闭合的委派生命周期、账本故障和范围审计问题；吸收 oh-my-dsh-slim 经真实事故验证的健壮性原则。
2. 重做 Token 统计的数据归因、展示和刷新体验：按模型、Agent 类型、思考强度三个维度统计输入、缓存命中、命中率、输出和推理 Token，并按强度细分；进入页面加载一次，之后只由用户点击刷新，不做轮询或自动推送；同时保证报告生成与页面渲染性能。

不在本期范围：

- 计价、费用估算或账单；
- 按时间序列画走势、用量预测；
- 用宿主 `tokenUsage` 投影替换本插件口径；
- 自动轮询、可见性/焦点唤醒、SSE、WebSocket 或任何后台定时刷新 Token 统计。

工作原则：先冻结统计口径和兼容字段，再动 UI；任何性能优化都不能改变计量结果，只允许减少读取、计算和重绘。

## 2. 已确认的现状与差距

### 2.1 Token 统计

| 项目 | 现状 | 本期处理 |
|---|---|---|
| 三维度数据 | `byModel`、`byAgent`、`byEffort` 已存在；模型/Agent 行内已有 `efforts` 子桶 | 保留并扩为稳定契约；UI 必须把三维度与强度子表展示完整 |
| 每个桶的指标 | 已有未缓存输入、cacheRead/cacheWrite、输出、推理、总 Token、调用数、上报调用计数 | 新增易用的 `promptTokens` 与完整性标记；把推理提升到主指标和每个强度子行 |
| Agent 类型 | `byAgent` 优先取 catalog 的 `name`/`label`；真实派发名是 `role-<suffix>`，且生产接线中只有 council 调用 `onRole` | 新增可信的 `byAgentType`；所有派发写入角色归因；旧 `byAgent` 保留兼容 |
| 页面主指标 | 只展示输入、命中缓存、命中率、输出；推理藏在折叠详情 | 主指标、模型/Agent 汇总行、每个强度子行都显示推理 |
| 刷新 | 仅首次挂载、切会话/epoch 或点刷新；源码/README/设计稿明确“不轮询” | 保持手动刷新；完善单飞、超时、abort、保留旧数据与“相同数据不重绘” |
| 数据新鲜度 | 响应无 sessionId、生成时间、数据版本 | 增加非计量元数据，支持来源核对、刷新时间和相同数据不重绘 |
| 缺失口径 | 缓存/推理已有上报调用数，但主视图与部分维度没有行级缺口；空桶可能被当成“未上报” | 统一区分无调用、未上报、部分上报、显式 0、不可读 |
| 性能基础 | 活跃会话按 `nextSeq` 增量；冷会话 15 秒 TTL；每次 report 仍重新发现+合并；冷会话重读全量；无最终报告缓存；fallback 头映射有 O(parents×headers) | 保留增量；补 revision 复用、索引、报告缓存与并发控制 |

### 2.2 健壮性

- 当前 `orchestrator` 首派同步等待子代理终态。父模型等待一个子代理时，另一个子代理的 `subagent-settled / aborted` 通知虽已写入 `next-step` inbox，只能在当前 tool call 结束后才被消费。oh-my-dsh-slim 0.8.13 和 dsh-opencode-slim 1.1.5 的普通派发均为后台优先；同步长等待是当前派生实现新增的问题。
- 已确认但尚未全部关闭的边界：拒绝后迟到 `start` 的宽限不足；有效句柄取消未确认/无效句柄/childId 不匹配时可能过早释放锁；瞬时账本写入失败后缺少任务级对账；PTC-only 根放行 `run_code` 仍可通过直接 Node API 绕过内层门控，scope 审计也看不到 `run_code` 内部写操作。
- 上游事故提供的硬约束：
  - 报告不等于完成：必须用权威事件和单调序号区分 running / reported / settled。
  - 可选依赖降级，必需能力与权限失败必须响亮失败；未知错误不能吞。
  - 模型、努力档位、输出上限属于目标路由；选择必须在宿主 step 准备前完成。
  - 启动探针、可选注册等待、外部工具等待必须有界；hook 时序是契约。
  - 模型不守提示时在工具边界做最小、可证明安全的确定性处理，不扩权。
  - 测试必须针对实际发布物与真实宿主，不能让宿主门禁静默 SKIP。

## 3. 冻结统计口径

实施前把这些规则写成常量/文档/契约测试。所有新增字段必须向后兼容，旧客户端仍可读取原字段。

### 3.1 指标定义

- `inputTokens`：保持现有含义，即**未缓存输入**；不重命名、不改义。
- `promptTokens`（新增）：`inputTokens + cacheRead + cacheWrite`，是 UI 的主“输入合计”口径。
- 缓存命中量：`cacheRead`。
- 缓存命中率：`cacheRead / promptTokens`；`promptTokens === 0` 时为 `null`。
- 输出：`outputTokens`。
- 推理：`reasoningTokens`，**已包含在输出中**，只单列，不重复加到 `totalTokens`。
- 总 Token：`promptTokens + outputTokens`；忽略供应商上报的 total，继续由分项重算。
- `calls`：成功归因且合法上报的调用数；全零 attempt 不计。失败重试有合法正用量时继续计入。
- 上报完整性：
  - `cacheReadReportedCalls`、`cacheWriteReportedCalls`、`reasoningReportedCalls` 保持；
  - 新增 `cacheHitRateComplete = cacheReadReportedCalls === calls && cacheWriteReportedCalls === calls && promptTokens > 0`；
  - 新增 `reasoningComplete = calls > 0 && reasoningReportedCalls === calls`；
  - 原有数值型 `cacheHitRate` 为兼容保留，但 UI 和导出必须先用完整性标记门控。

### 3.2 展示语义

| 情况 | 展示 |
|---|---|
| `calls === 0` 且无缺口 | “暂无已上报调用”，不要写成“未上报” |
| `calls > 0`，某字段上报计数为 0 | 该字段“未上报” |
| `0 < 上报计数 < calls` | 显示已上报汇总，并标“覆盖 x/y 次” |
| 显式 0 且覆盖完整 | 显示 `0` |
| 命中率分母为 0 | `—` |
| 命中率覆盖不完整 | `—`，并显示“缓存覆盖 x/y 次” |
| 不可读/外部执行/缺日志 | “缺失”而非 0；保留原有 `unavailable` 原因分类与计数 |
| `default` 强度哨兵 | UI 文案“默认/未记录”，不要显示成“模型默认”这种过强断言 |

新增全局覆盖计数：`range.unattributedUsageCalls`、`range.invalidUsageCalls`、可选 `range.attemptsWithoutUsage`。保留 `assistantWithoutUsage` 原义，并把“有上报但无法归因/非法”单列，避免缺失被隐藏。

### 3.3 维度与键

- **按模型**：键为 `provider/model` 复合键，不同 provider 的同名 model 不合并。行内 `efforts` 按实际强度归类。
- **按 Agent 类型**：新增 `byAgentType`，键为规范化角色 ID：`main`、`explorer`、`oracle`、`designer`、`fixer`、`observer`、`librarian`、`councillor-alpha`…`councillor-epsilon`、`council`（独立合成器）、`other`。凡是无法可靠归类的子代理——包括未开启 Auto Slim 时创建或由其它机制创建的子代理——全部合并到 `other`（UI 显示“其他/Other”）。自由文本的 `label`/`description` 绝不作为角色分类依据。
- **按思考强度**：继续使用实际 `reasoningEffort` 字符串作为键；未记录/不可用统一为 `default`。模型专有档位如 `xhigh` 原样保留，不做跨模型映射，不预先把列写死成 low/medium/high。
- **按实例**：保留现有 `byAgent` 作为兼容字段与实例下钻来源；不要悄悄改变其 label 语义。新 UI 的“Agent 类型”只读 `byAgentType`。
- **加性约束**：
  - `sum(byModel)`、`sum(byAgentType)`、`sum(byEffort)` 的每个桶都等于 `totals`；
  - 每个模型/Agent 行的 `sum(efforts)` 等于该父行的每个计量字段；
  - 测试逐字段断言，不只比 totalTokens。
- **特殊分组**：
  - `council` 维持非加性下钻，同一批席位用量不重复加到 totals；增加 `efforts` 时从同一批 included 状态派生。
  - 独立合成器归 `council` 角色；主模型合成与核验归 `main`；主模型再委派的专家归各自子会话。不创建虚拟专用合成调用行。
  - `judges` 继续单列且不计入总量。若产品希望 judge 也按强度展示，先扩展 judge 回调的真实 effort 字段；未上报的强度保持“未记录”，不猜。

### 3.4 行级缺口

- `byAgentType` 行增加 `unreported` 摘要（assistant 无/非法 usage 的调用数等），即使 `calls === 0` 但有缺口也保留该行。
- `byModel`、`byEffort` 不伪造缺失归因；显示全局 `range` 缺口并说明这些调用没有可归因的模型/强度。
- `roleSource` 枚举：`registered`（真正创建时登记）、`derived`（仅已知角色名模式）、`unknown`（进入 `other`）。持久账本恢复 childId→role 可作为后续增强，不能把无法确认的历史数据猜成某专家。
- **子代理标题前缀**：普通专家子代理在宿主 catalog/UI 的标题统一为 `<role>: <description>`，例如 `fixer: 修复xxx`。空描述仅显示角色；已有同角色前缀不重复；清理控制字符，但不影响 childId/name/授权/去重。议会席位现有 `council-*` 标签已带角色标识，本期保持。

## 4. 实施阶段

### Phase 0：口径冻结、基线与数据修复计划（阻塞项）

**产出**

- 一份指标契约 + 测试夹具：覆盖嵌套 effort、缓存读/写缺失、显式 0、推理缺失与 0、空会话、非法/无法归因用量、council、judges、未读/缺日志。
- 记录当前性能基线：小会话、约 100 会话、约 500 会话/深子树，分别测冷读、热轮询、手动 `refresh=1`、客户端渲染时间与响应字节数。
- 在真实 rc.4 会话上确认两件推断：真实派发 `byAgent` 当前是什么 label；`session/event` 全局监听在实际插件作用域是否生效。

**退出条件**：以上口径经确认写入契约测试；没有未决的“输入/推理/cache 分母”歧义；性能基线留档。

### Phase 1：先修唤醒与派发生命周期（P0）

与 Token 工作可并行，但角色归因接口先与 Token 后端对齐。

1. **orchestrator 后台优先 / 有界等待**
   - 首派在启动、路由、ledger 进入 `running` 后，只等可配置的短预算；超时返回明确的 `running/accepted` 回执（含 childId、taskId、logical taskId），绝不误报 `completed`。
   - 后台 watcher 继续持有 observation、锁、账本和最终结果收尾，不取消或丢弃子代理。
   - 由于 `delivery: 'caller'` 不会产生宿主 settle 通知，后台化时必须改用 `delivery: 'parent'` 或由插件在真实 `subagent/end` 后投递一次幂等唤醒。
   - 注意插件无法抢占父会话正在执行的第三方长工具；修复目标是插件自己的 orchestrator 不再堵住父 step。`wait_agent` 不能解决该问题。
2. **持久 attention / wake 队列**
   - 记录 `(parentSessionId, childId, logicalTaskId, runId, noticeId, state)`；仅内存 watcher 不能覆盖重启/HMR。
   - 以 runId/noticeId 去重，重放不重复投递；父不在线时保留待投递状态；重启后与子会话最新 turn/end、ledger 对账。
   - 默认只唤醒父模型，不自动重发原 prompt。明确识别的用户中止（`reason.kind=user`）严禁自动续跑；可重试错误/超时只有在显式配置下才复用原 childId 续派。
3. **生命周期和账本缺口收尾**
   - 拒绝后迟到 start 使用有界观察窗；结束后仍不确定必须 `unreconciled` + 保留锁/watch，而不是释放锁并 fallback。
   - 有效句柄取消未确认、无效句柄、childId 不匹配后可能稍后收到 start/end 的分支，都不能立即释放 claim/scope。
   - 瞬时账本 put 失败要有任务级对账/补写终态路径；不能仅给 ledger 单测“重试 API”就判定完成。
   - PTC-only 根在本期按 fail-closed 设计；除非宿主提供受限 PTC 能力。`run_code` 至少应被纳入“代码执行/写能力”审计或显式提示当前不可审计，不能当普通只读 transport。
4. **模型可见真实状态**
   - 给主模型提供动态只读投影：哪些 child 仍在 running、哪些只 reported、哪些已 settled、终态是什么。
   - 使用 ledger/registry/真实事件作为权威源，Progress UI 仅作投影，不新建第二套账本。迟到的 report 不能重开已 settled child。
   - 借鉴 oh-my 的 `reported ≠ settled`，但 tombstone/缓存必须有容量/TTL，不能无限增长。

**退出条件**

- 新增集成测试：父在等待 A 子代理时 B 被中止/完成，B 的 notice 最迟在父当前 step 放弃等待后的下一步被消费；A 不被打断；B 只唤醒一次；不新建 B；用户手动中止不触发自动重发。
- 延迟 start、无 start 的有效句柄取消、childId 不匹配、ledger 瞬时失败注入全部有确定性测试并通过。
- 真宿主机验证上述场景；不能用 fake host 结果替代。

### Phase 2：Token 数据层与 API（先于 UI）

1. **可信角色归因**
   - dispatcher/council 真正创建 child 时通过统一回调登记 `{childId, parentId, role, taskId, attemptId}`；不要只靠 catalog 的 `name`/`label`。
   - 同时维护 `roleSource`；冷会话/重启优先从持久 ledger 的 childId→role 恢复，不依赖进程内 Map。
   - 已有 council `onRole` 迁到同一登记路径；`onJudge` 若需展示强度，补真实字段。
2. **聚合与契约**
   - 实现第 3 节的 `byAgentType`、`promptTokens`、完整性标记、行级缺口、`range` 额外计数。
   - 为 `byAgentType`/`byModel` 生成 `efforts`；`council` 也按同一批状态派生 `efforts`。
   - 所有输出排序确定：默认按 `totalTokens` 降序、同值按 key；不在不稳定顺序上做测试快照。
3. **新元数据**
   - 响应顶层加 `schemaVersion`、`sessionId`、`generatedAt`、`dataVersion`。
   - `dataVersion` 对规范化后的语义报告做稳定哈希（排除 `generatedAt`/耗时等非计量字段）。无变化时值必须不变；成员、role、judge、range、unavailable、warnings 任一变化必须变。
   - `sessionId` 用于客户端核对响应归属；旧客户端可忽略新增字段。
4. **行为不变性**
   - API 路由、严格 sessionId 校验、`refresh=1` 语义、`Cache-Control: no-store` 保持。
   - `refresh=1` 只绕冷会话 TTL；活跃会话仍读 tail；不引入外部缓存/代理缓存。

**退出条件**

- 契约测试覆盖 3.1–3.4 全部指标、缺失、显式 0、特殊分组和加性约束。
- 真实派发（非测试中直接命名 `fixer`）的 `byAgentType` 全部落入正确角色；`byAgent` 旧字段兼容。
- 同一数据两次生成的 `dataVersion` 相同；任何一类相关变更都能使其改变。

### Phase 3：Token 页面重构

目标：高信息密度、低视觉噪音，不需要用户猜口径。

**页面结构**

1. 顶部状态栏：标题、数据生成时间、“仅手动刷新”说明、刷新中/失败状态与 `刷新用量` 按钮。
2. 总量区：总 Token、主会话/子代理占比，加“统计口径/覆盖与缺失”展开区。
3. 主指标带（五个核心指标，每项带覆盖提示）：
   - 输入合计（未缓存输入 + 缓存读 + 缓存写）
   - 缓存命中（cacheRead）
   - 缓存命中率
   - 输出（含推理）
   - 推理（已含于输出）
4. 维度切换：`按模型` / `按 Agent 类型` / `按思考强度`。
5. 分组账本：父行显示该维度全部指标；模型/Agent 视角下展开思考强度子行，子行列与父行对齐。
6. `judges`、`council`、`unavailable` 保持独立/折叠边界；不把它们混进加性总量。

可参考的结构：

```text
会话 Token 用量        上次生成 15:04:12 · 仅手动刷新          [刷新用量]
总 Token 123,456     主会话 80,000 · 子代理 43,456
输入合计 100,000    缓存命中 62,000    命中率 62.0%    输出 23,456    推理 3,200
[按模型] [按 Agent 类型] [按思考强度]     搜索 模型/角色/强度   □ 仅议会
▾ p/model-a           调用 4   输入 1,000   缓存 400   40.0%   输出 200   推理 120
   ├ default          1       100           0         0%      40           0/未上报
   └ high             3       900         400       44.4%    160           120
```

**交互与视觉规范**

- 列：维度、调用数、输入合计、缓存命中、命中率、输出、推理。展开详情只补充未缓存输入、缓存写、完整度/缺口、实例下钻，不重复主行已经显示的指标。
- 思考强度列是动态行，不写死 low/medium/high 列。模型/Agent 父行可折叠；默认展开总 Token 最大的前几个分组，记住用户显式展开/折叠/搜索/维度选择。
- 默认按总 Token 降序，之后可按输入、输出、推理、调用数排序（稳定、可键盘操作）。
- 搜索匹配维度标签、provider/model、角色本地化名称和强度 token（如 `high`）；筛选后占比条标明“占全部用量”或改为过滤范围比例，不能静默换分母。
- 只用宿主 `--dsw-*` 语义颜色；取消每张卡片的重复渐变/重阴影，以中性表面、细分隔、字号字重建立层级；accent 只给选中态、焦点和少量占比条。
- 数值 `tabular-nums`、右对齐、按 locale 分隔；数字不做自动滚动动画。模型名和未知强度原样显示。
- Light/Dark 两套都检查对比度；动效 120–160ms 且尊重 `prefers-reduced-motion`。
- 响应式：宽屏多列对齐表；≤640 总览 2×2、切换/搜索整行；更窄时每行转“名称+主指标”网格，所有列仍可访问。必须横向滚动时首列 sticky，滚动区有 `role=region`、`tabIndex=0`、可读名称。
- 可访问性：折叠用原生按钮 + `aria-expanded/aria-controls`；分段控件用 `aria-pressed`（若改 tablist，实现方向键和 tabpanel）；表格 `scope`；状态仅由一个 `role=status` 报有意义的变化，不对整个 KPI 区循环 live；触屏目标 ≥40–44px。
- 数据状态：首次加载显示骨架/状态文本；刷新时保留上次数据，按钮只反映手动刷新的 in-flight；失败保留旧数据并显示“刷新失败，仍显示 14:32 的数据”；无数据时明确“暂无已上报用量”。

**兼容**

- 若响应没有 `byAgentType` / `efforts` / `dataVersion`，新 UI 回退旧结构与旧手动刷新；不崩溃。
- 不把 `byAgent` 的 label 直接当 `byAgentType`；`other`/`unknown` 及未知角色统一显示“其他”，不能归入某专家或主模型。

**退出条件**

- 任一维度的任意一行和任一强度子行，都能直接读到输入、缓存命中、命中率、输出、推理，且缺失/显式 0 区分正确。
- 全量测试通过；新增 DOM 测试覆盖新表、三维切换、推理与缺失语义。
- 真宿主 Light/Dark、中英文、320/375/640/960 宽度和键盘冒烟通过。

### Phase 4：手动刷新、单飞与加载状态

**明确约束**

- 不做轮询、`setInterval`、`visibilitychange`/`focus` 自动刷新、SSE、WebSocket 或后台定时统计。
- 进入 Token 页面或切换 sessionId/epoch 时加载一次（不带 `refresh=1`）；此后只有用户点击 `刷新用量` 才重新统计并发送 `refresh=1`。页面隐藏/切走不额外触发请求。
- 同一视图同时只允许一个请求：刷新按钮在 in-flight 时禁用，按钮事件不能叠加重复请求；切会话/epoch/卸载时 abort 旧请求，晚到响应或失败按请求序号与 sessionId 丢弃，不能展示到新会话。
- 每个请求有 12–15 秒客户端超时，按失败处理并解除 in-flight。请求失败保留上次成功数据并标记“刷新失败，仍显示 HH:mm 的数据”；无历史数据时显示完整错误。用户再次点击刷新是唯一恢复方式。
- 响应 `sessionId` 与当前不符则丢弃并按失败处理。相同 sessionId 且 `dataVersion` 相同时，不替换统计 state、不重绘表格/不丢展开/搜索/焦点，只更新生成/刷新时间；`generatedAt` 每次可变，不参与“数据变了没”。不同版本才替换。
- 手动刷新始终带 `refresh=1`，按现有语义绕过冷会话 TTL、活跃会话仍读增量；页面首次进入的普通请求可走 15 秒冷缓存。
- UI 不得显示“自动更新中/已暂停”等与真实行为不符的状态；不得有 token 用量相关轮询 timer、visibility/focus 监听或流式连接。

**服务端**

- 保持按会话 event 增量折叠、同一根 report 串行和受控取消；不做后台常驻扫描或主动推送。
- 人工点刷新频率低，性能重点是一次报告生成的冷 revision 复用、消除 O(N²) 扫描、角色归因 O(1) 以及相同版本不重绘。

**退出条件**

- 组件中不存在 token 用量相关的轮询/自动触发/SSE；只有挂载/切换会话的普通加载和刷新按钮的 `refresh=1`。
- 单飞、超时、失败保留旧数据、晚到响应隔离、相同 dataVersion 不重绘、展开/搜索/焦点保持均有假时钟/假网络测试与真宿主冒烟。
- README、UI、设计规格一致写明“手动刷新、不轮询”。

### Phase 5：报告生成性能与缓存

**P0：低风险，先上**

1. **冷会话 revision 复用**：`peekHeader` 已调用 `stat()` 时保留 revision；TTL 过期后先比较 revision，未变直接复用折叠状态并只更新 checkedAt，变了才全量读。`refresh=1` 仍强制重读。
2. **fallback 头映射建反向索引**：一次 `buildHeaderMap` 建 `parentId -> children[]`，`enqueueHeaderChildren` O(1)；正常 rc.4 的 walker 路径不回退成全库枚举。
3. **角色归因 O(1)**：childId→role 的登记表避免每行再扫 catalog/ledger；查账本恢复只在冷启动/未知 child 时做。
4. **行级与报告级数据版本**：每个会话 state 保持自身 version（identity key、cut、nextSeq、冷 revision、TTL 状态）；tracker 维护 role/judge/discovery 代数。最终报告从这些版本计算 `dataVersion`，并缓存按 root 生成的报告。
5. **客户端相同 dataVersion 不重绘**（Phase 4），避免用户重复刷新时抖动和丢失视图状态。

**P1：需要并发/一致性测试**

6. **报告缓存失效**：cache key 含 tracker 实例/代次与 rootId；失效源包括成员集合变化、identity/cut 变化、nextSeq 增长、冷 revision、role 登记/淘汰、judge 回调、dispose。任何异步回写都要检查代次，不能把旧 generator 的缓存放回新生命周期。
7. **单飞与请求合并**：相同 root/dataVersion 的并发报告共享同一 in-flight；一个调用者 abort 不能取消其他等待者（引用计数或独立工作 signal），返回前再按各自 signal 检查。手动 `refresh=1` 不与普通请求共享旧缓存，要单独强制刷新。
8. **有界并发读**：对独立会话的尾部读取/冷读使用小 worker pool（先测 4 live / 2 cold，再调参），按 includedOrder 合并。不能阻塞每会话锁、破坏 abort、重复读同一会话或让单个失败拖垮整份报告；未测收益前不要上线无界 `Promise.all`。
9. **可选条件响应**：`GET usage?sessionId&knownVersion=...` 在版本相同的时候只返回 `{sessionId, dataVersion, generatedAt, unchanged:true}`，减少大报告序列化/传输；仍保持 `no-store` 与严格参数验证。只有报告缓存稳定后再做。

**禁止的“优化”**

- 不把缓存字段缺失默认成完整覆盖，或把推理加进 total；
- 不用 `model/selection` 推断强度，不让扩展事件继承路由强度；
- 不把不含 `unavailable`/`warnings`/judge 变化的版本当作可复用；
- 不以减少报告字段为代价隐藏缺失，不静默截断或合并不同 provider 的同名模型；
- 不使用宿主 `tokenUsage` 总量替换本插件口径（缺推理/模型/强度/Agent，attempt 口径也不同）。

**目标验收**

- 构造约 100+ 会话、5,000+ 事件、多级子树的夹具。
- 无新事件时连续调用普通 report（refresh=false）不触发任何冷会话全量读；无 event 的 live 会话只读 tail，`dataVersion` 相同；无新事件时手动 `refresh=1` 仍按契约强制刷新，客户端只有版本变化才替换数据 state。
- 冻结当前基线后设本地门槛（候选：热报告 p95 ≤300ms、冷报告 p95 ≤2s，超时/错误率受控；以基线测量校准，不把门槛写成先验事实）。
- 逐字段断言所有优化前后 totals/byModel/byAgentType/byEffort/efforts 完全一致。

### Phase 6：文档、测试与验收

1. 同步修改 `README.md`、`dsh-slim-design.md`（继续明确手动刷新、不轮询）、UI 文案和测试；新增 `success criteria`：
   - 三条维度路径及思考强度分类可在一页内切换；
   - 主行/强度子行全量指标一致；
   - 手动刷新、单飞、超时、错误恢复、相同版本不重绘；
   - 作为可复现指标，记录 `dataVersion` 测试与性能基线。
2. 测试分层：
   - **账本/统计契约**：新增 `byAgentType`、efforts 汇总、缓存/推理缺失、显式 0、非法/无法归因、council/judges 非重复。
   - **客户端**：fake clock + fake fetch；覆盖单飞、超时、切会话/卸载中止、晚到响应、相同版本不重绘、保留旧数据、持久 UI 状态和空/错/旧数据；显式断言无用量轮询 timer/监听器。
   - **真实 rc.4 宿主**：在隔离 profile 安装构建物，启动真实会话，验证 tool 事件/role 归因、刷新、页面可见性、窄屏/Dark/Light、键盘/读屏、无控制台错误。测试脚本必须在 `test:host` 不是 SKIP 的情况下运行；`npm test` 的 fake host 全绿不等于验收。
3. 兼容与回滚：
   - API 新字段只增不改；旧响应可降级渲染；始终保持手动刷新，不引入自动刷新开关或后台任务。
   - 数据版本/attention 字段不放入 prompt、路径、异常正文或凭据。

## 5. 任务顺序与依赖

| 顺序 | 工作 | 依赖 | 优先级 |
|---|---|---|---|
| 0 | 口径冻结、契约夹具、性能基线 | 无 | P0，阻塞 UI/聚合修改 |
| 1 | orchestrator 后台化 + attention/wake + 生命周期锁修复 | 0 的基线 | P0 |
| 2 | `onAgentRole` 角色归因 + `byAgentType`/完整性字段 | 1 的派发接线，可与 1 并行接口设计 | P0 |
| 3 | UI 重构（三维度 + 推理 + 可访问性） | 2 的数据契约 | P0 |
| 4 | 手动刷新加固 + 单飞/超时/stale/版本门控 | 3 的组件结构、2 的 dataVersion | P0/P1 |
| 5 | revision/报告缓存、单飞合并、有界并发、条件响应 | 4 的请求模型、性能基线 | P1 |
| 6 | 真实宿主、打包物、文档、回滚与验收 | 1–5 | P0（发布前） |

## 6. 风险与待确认项

1. **“输入”的口径**：计划推荐主列显示 `promptTokens`（未缓存+缓存读+缓存写），同时展开区保留未缓存输入。如果用户期望主列只看未缓存输入，需要先改口径，否则会和命中率分母不一致。
2. **真实 Agent 命名**：`dispatcher` 生成 `role-<suffix>` 是源码推断，需用真实会话记录验证；上线前不要用该模式做权威归因，必须优先 registered/ledger。
3. **性能目标**：当前无 usage benchmark；先量再设阈值，避免为了一个拍脑袋 p95 引入过度缓存一致性风险。
4. **宿主能力**：`session/event` 的全局作用域、网页 slot 卸载、`tokenUsage` 投影变更是本地文档/源码推断；本期不依赖 SSE 或事件推送，手动刷新只依赖现有 fetch API。
5. **上游开放问题**：`agent/request` 后改 effort 仍会被新宿主拒绝；fork 后继承的通知归属也仍可能模糊。保持“送 inbox/step 前决策”的架构，遇到 fork/运行中后台子任务应显示“属于原父会话/不可在本会话等待”，不要盲目自动重派。
6. **并行改动冲突**：目标会话或其他代理可能正在改同一批 `lib/usage.js`、`client.js`、`dispatcher.js`；实施前重新检查工作树和未提交差异，不覆盖已有用户改动。

## 7. 最终完成定义

同时满足以下条件，才可称为“已完成”：

- 三个维度（模型、Agent 类型、实际思考强度）在 UI 中都可切换；每个父行与强度子行均显示输入合计、缓存命中、命中率、输出、推理，并正确区分缺失、部分上报、显式 0、无调用。
- Agent 类型是真正创建时登记的角色（main 单列，fixer 等各成一类），不是自由文本 label；所有无法可靠归类的子代理统一进入 `other`（UI 显示“其他”）；旧 `byAgent` 保持兼容。
- 所有普通专家子代理标题显示为 `<role>: <description>`（如 `fixer: 修复xxx`），但身份仍以 childId/name 为准。
- Token 页面只在进入/切换会话时加载一次，之后完全由用户点击刷新触发（不做轮询/自动推送）；相同数据版本不重绘、不丢搜索/展开/焦点；无请求叠加，失败保留旧数据并明确刷新时间。
- 无新事件时普通报告不重读已确认冷会话；增量、缓存、并发和版本失效边界有测试与基准；刷新快且数值不变。
- 子代理中断/完成通知能够在父当前 step 的有界等待结束后及时被消费，用户中止不被自动重发，重启后不会丢待处理通知。
- 单元/契约/客户端/性能测试通过，真实 rc.4 宿主安装产物验收通过，文档和既有测试规格已同步更新，回滚路径可用。
