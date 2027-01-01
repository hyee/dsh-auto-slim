# DSH Auto Slim 核心重构交接

**当前基线：`master @ 8b9ed0e` + 工作树（含未跟踪的新模块及测试）。** 本轮接续 P0/P1，范围为 P2–P7，不限单批。下方原 §1–§7 保留作历史对照，**原 §7 不是当前下一步**。保留原有四份文档的删除及本地未跟踪计划，不据仓库结果推断已发布或已热更。

## 本轮进度

- **P2–P5 已接线**：复用协议、参数、渲染与 UTF-16 边界；后台结果独立保存，只隔离观察者故障；六个根工具各管注册句柄，子通信与主代理纠错分开；首派和续派分别采证，普通容量队列统一管理等待票和许可，议会独立准入。见[设计 §2](../DESIGN.md#architectural-overview) 和 [§6](../DESIGN.md#identity-model-and-lifecycle-verification)。
- **P6a–e 普通侧已落地**：[失败事实](../lib/observation-evidence.js)与[换路、同子续派资格](../lib/recovery-eligibility.js)分开；[恢复计划](../lib/dispatch-recovery.js)从原 `turn/end` 绑定，接纳时重绑同一计划的 claim，回收计时器和监听；[冷恢复](../lib/interrupted-recovery.js)核对历史与绑定。实际发送和释放仍归 Dispatcher，增量 Fixer 规划仍归 Orchestrator。
- **持久化与装配**：[普通任务](../lib/dispatch-ledger.js)有限重写同一事实、精确回读物理末次终态，续派只修补同一 attempt 的启动记录；[议会](../lib/council-ledger.js)只认明确写入回执。保留入口、工具名、配置及账本 schema；账本 `aN` 是标签，消息进度和任务状态另验安全整数。P7 已修卸载重入。角色分工增量之前的 P2–P7 快照已在 0.4.0-rc.2 物理临时宿主通过 `npm run check:release`（退出码 0）：主测 2305/2305，失败、跳过、取消均为 0；smoke 为 ACTIVE，Native、PTC、重启均通过，独立探针另计 2/2；`npm pack --dry-run --ignore-scripts --json` 退出码 0，新增 18 个运行模块全部入包，test/docs 均 0 项。包含文档角色分工与共用字符计数增量的快照已通过最终验证：193/193 文件复制逐字节一致，18 个新增模块、18 个新增测试文件；临时隔离 DSH 0.4.0-rc.2 上 `npm run check:release` 退出 0，主测 2320/2320，失败、跳过、取消均为 0，smoke 为 ACTIVE，Native 与 PTC 委派、重启通过，独立宿主探针另计 2/2；`npm pack --dry-run --ignore-scripts --json` 退出 0，78 文件，新增模块 18/18 入包，test 和 docs 均未入包。不是运行 profile 的热更新，未提交发布。

- **消息字符口径（本轮）**：[dispatch-protocol.js](../lib/dispatch-protocol.js) 的 `boundAgentReport` 统一约束反馈、议会早报和普通后台通知正文，按 Unicode 码点计（不按字节或 UTF-16 码元），上限 65,536。反馈与早报的截断标记计入额度，普通通知的省略标记和取回提示额外附上。流水线保留独立 65,536 字符上限；直接返回与父发任务正文不受该上限。缓存每页 8,192 字符，`offset`/`nextOffset`/`totalLength` 仍是 UTF-16 索引坐标，调用方原样使用 `nextOffset`。身份/配置限制、`slim_auto_read` 独立字节预算及模型 token 限制不变。角色附加指导超过 8,000 个 UTF-16 码元时只截附加指导，不截任务正文。

| 任务 | 状态与核查点 |
|---|---|
| B-DIAG / B-UTF16 | 已修。[流水线](../test/dispatcher.test.mjs)交接拒绝仅在诊断中沿用末个完成阶段的标识；传给下游的 65,536 个字符前缀不改原文。诊断 30/32 → 32/32，截断 3/5 → 5/5。 |
| T-RETRY | 已补[议会反例](../test/council.test.mjs)：重试未发布子会话时保留本次失败码，`childId` 与 `stopReason` 同取最近实际子会话；从未启动则均不造。 |
| P7 同步重入重复释放 | 已修。[宿主入口](../lib/host-entry.js)在冻结、撤挂前保存同一卸载 Promise；重入只释放一次。5/6 → 6/6。 |
| 恢复校验原地写 proof | 旧实现写入冻结证据的 `nested` 会抛错；改为每次校验独立记账，[复判测试](../test/recovery-eligibility.test.mjs)已通过。 |
| 超长反馈、状态、占用、冲突截断 | 已复用 [UTF-16 边界](../lib/text-boundary.js)，保留各自预算和标记；任务与工作区共用[状态渲染](../lib/status-render.js)。任务状态 6/7 → 7/7，Registry 与共享状态 80/80。 |
| R-STEER | 已用[延迟 `readEvents` 测试桩](../test/dispatcher.test.mjs)复现并修复，非实机复现。入站时核对身份、轮次和来源；精确对象迟到只补仍有效的原 pending 记录一次。ACK 仍需原运行有效，不改新轮、锁、账本、通知或发送次数。迟到证明、同步替换与 ACK 23/26 → 26/26。 |
| 宿主投影 `isError` 偶发失败 | rc.1 原联跑失败，单跑、联跑复验通过；rc.1 / rc.2 对照各 17/17。[宿主探针](../test/host-ptc-registration.test.mjs)只增强断言诊断，未放宽断言，根因未确认。 |
| 角色分工（用户反馈） | 原因：原角色职责不清，文档撰写被交给 `fixer`。现明确 UI、UI 测试、文档及版本管理归 `designer`；版本操作须按动作逐项获用户授权，提交不包含推送、打标签、改版本号或发布。只读查历史、看差异、研究版本仍属只读。`fixer` 负责代码与非文档工程文件、复现和测试，不承接文档或版本管理。混合任务拆分互不重叠的交付物；未启用 `designer` 时只保留既有 UI 回退（仅启用 `fixer` 时），文档或版本管理不转交 `fixer`，按原策略处理。三档规则、工具与权限、prompt 覆盖与首轮工具表均不变，不新增配置或拦截。 |

**分批验证，不合计。** 上表红例退出 1；各项最后通过时退出 0、无跳过。以下为已核实的定向结果，不代替完整门禁：

- 队列与观察器拆分前、各步后分别为 792/792、155/155；P5 观察器单测 5/5、容量单测 4/4。P3 直接注入与入口组合 953/953，补充 21/21。
- P6e 前后均 46/46；含新模块的普通账本等 167/167；议会最终 123/123。rc.1 四套核心联跑 1023/1023；匹配 rc.2 的五套标识相关测试 130/130。
- P2/4 校验：无宿主根的协议等 269 过、3 跳过；注册/通信等 253 过、8 跳过；feedback/gate/dispatcher 753/753；三项 Unicode 0/3 → 3/3。最终以 rc.2 集成结果为准。
- 本次文档校对仅改 [README.md](../README.md)、[README_en.md](../README_en.md)、[DESIGN.md](../DESIGN.md) 与 [本交接](core-refactor-handoff.md)；已核对文字、角色表、示例与相对链接（未发现断链），`git diff --check` 退出码 0。验证边界：不做 UI/视觉检查，不运行代码测试，不代替完整门禁；代码与测试由对应写者验证。

**待产品决定：** D-ADMIT：`admissionWaitMs` 目前限制排队等待，空队有空位可在截止后立即获准；是否连快速路径也禁止？这不是席位执行超时。D-BLOCKER：是否在 `empty` 时按原 claim 已送达的 blocker 给出只读提示？现保留通用提示，不改变结算、依赖或恢复资格。

---

## 历史记录：P0/P1 之后（原 §1–§7）

**接手点：P0 契约测试、P1 交付判定和议会复查后的修正。** Dispatcher、Council 只改了局部；Orchestrator 尚未拆分，P2–P7 没有实施。下一会话先核实末次验证与工作树，再选一批做。优先补齐两个低风险缺口的特征测试，或按授权直接做 P2 等价提取；两者不要混在一个变更里。

本文可独立使用。原方案出处：用户指定的 `session-f3270cdb-6e4a-4295-b683-fdcbfbe9007d`，`seq=1445`，《DSH Auto Slim 核心重构方案》。本文结合其交接结论、[设计契约](../DESIGN.md)、下列源码和测试。`docs/core-refactor-plan.md` 是接手前就存在的本地未跟踪稿，可选参考，可能不随提交出现；其中“未实施”、旧行号与旧基线不是当前进度。**P0–P7 是顺序，不是严重程度。** 以下“已核实”区分源码路径、历史试验和实机验证，不把建议的 API 当现成导出。

## 1. 先确定自己拿到的是哪一版

在仓库根目录依次运行，遇到异常先解释，不要初始化、重置或清理工作区：

```sh
git status --short --branch
git rev-parse --short HEAD
git log -3 --oneline
git diff
git diff --cached
git ls-files --others --exclude-standard
```

1. 接手时是 `master @ c07b02f`。后来外部提交 `7b4f324` 更新了 DSH `0.4.0-rc.2` 验证基线。之后，外部提交 `02a6f3d` 单独把清单版本从 `0.1.0` 更新为 `0.2.0`；它是本轮最终候选树的父提交。**提交后以 `git log` 和 `git status` 核实**；若已提交，检查相应提交的 `git show --stat <commit>` 与 `git show <commit> -- <path>`，不要把空的 `git diff` 当作尚未实施。不同基线按下表的函数名重查调用方、导出和测试。
2. `git diff` 不含未跟踪文件。本次提交中的 [completion.js](../lib/completion.js)、[completion.test.mjs](../test/completion.test.mjs) 都是新增文件；**两者都要在交付树中**。如缺失，先确认分支或取得对应变更；不要仅据文档重造或把缺模块误当业务回归。
3. 保留先前删除的 `docs/delegation-followups.md`、`docs/delegation-review-fa545c5.md`、`docs/post-update-session-review.md`、`docs/settings-ui-adjustments.md`。这些删除与本地计划不进入本次提交；若仍有差异，保持原状。不要回退 [package.json](../package.json) 的外部版本提交或据此认定已经发布。[中文手册](../README.md) 和 [英文手册](../README_en.md) 用 `dsh-auto-slim-<version>.tgz` 表示 `npm pack` 实际产物，不写死本地版本。
4. 本轮没有安装、发布或热更新。工作树、提交、打包副本、运行中的插件是四个不同状态。若要判断线上行为，先加载 `dsh-doc`，按运行安装位置核实宿主及实际加载的插件，不能把仓库绿测直接推论为运行实例已更新。

| 要查什么 | 首选入口与搜索符号 | 同时核查 |
|---|---|---|
| 哪一轮交付，空与缺失有何分别 | [纯分类](../lib/completion.js) `extractText`、`isEmptyCompletion`、`classifyDelivery`；[角色提示](../lib/roles.js) `CHILD_PERMISSION_TABLE_GUIDANCE` | [分类单测](../test/completion.test.mjs)、[角色单测](../test/roles.test.mjs)；角色模块的兼容重导出不要误删 |
| 派发、流水线、续派、后台、追加 | [Dispatcher](../lib/dispatcher.js) `createDispatcher`、`executeInner`、`runSpawnStage`、`runPipeline`、`continueChild`、`steerActiveChild` | [Dispatcher 集成测试](../test/dispatcher.test.mjs)；看实际启动/发送次数，不只看返回码 |
| 议会席位、重试、合成 | [Council](../lib/council.js) `createCouncil`、`runSeat`、`runAttempt`、`runSynthesizer` | [席位与取消](../test/council.test.mjs)、[执行与准入](../test/council-execution.test.mjs)、[主代理合成反例](../test/council-main-counterexamples.test.mjs) |
| 反馈、送达、工具面 | [Orchestrator](../lib/orchestrator.js) `mountOrchestrator`、`activeFeedbackClaim`、`syncSurface`；[回执](../lib/feedback-receipts.js) `createFeedbackReceipts` | [旧回执隔离](../test/feedback-receipts.test.mjs)、[工具集成](../test/orchestrator.test.mjs)；Orchestrator 是依赖与后续起点，不是本轮改写成果 |
| 所有权与持久证据 | [注册表](../lib/task-registry.js) `claim`、`resume`；[账本](../lib/task-ledger.js) `logicalTaskAttempt`、`dependenciesReady`、`verifiedFailure`、`resumableFailure` | [注册表测试](../test/task-registry.test.mjs)、[账本测试](../test/task-ledger.test.mjs)、[状态视图](../lib/task-status.js) |
| 装配与释放 | [Host Entry](../lib/host-entry.js) `apply`、`containProgressObserver`、`runTeardown` | [入口测试](../test/entry.test.mjs)、[包与设置测试](../test/package.test.mjs)；分清插件生命周期和会话生命周期 |

## 2. 本轮证据及验证上限

### 2.1 按发生顺序看结果，不合并不同版本的数字

| 快照 | 当时观察 | 能证明什么 / 不能证明什么 |
|---|---|---|
| P0 基线 | Dispatcher、Council、feedback-receipts 三套原有 **707/707** 通过 | 原来没覆盖下面这条交接路径，不是没有问题 |
| P0 最小反例 | 扩到 **709 项，1 失败**。第一阶段单轮返回 `{ stopReason: 'completed' }`，没有 `output`，实际启动 **2 次**，整条流水线误报成功 | 不是只从源码猜测；应阻断的是第二次启动，不是重写第一阶段的真实终态 |
| P1 等价迁移 | **712 项，1 失败**，仍是前述红例 | 先提取，再改变行为；不要通过放宽断言消掉红例 |
| P1 修正 | **714/714** 通过 | 当时的核心子集已通过，不代表完整回归 |
| 议会前 | `npm run check:release` **2183/2183**；独立 DSH `0.4.0-rc.1` smoke 及两项真实宿主探针通过 | 仅对应当时工作树和宿主，不覆盖后续复查改动、其他宿主版本或运行中实例 |
| 议会与分段复查 | 四席均完成；部分仅抽样，另做分段复查。期间曾取得 Dispatcher **664/664**、completion **6/6**、议会相关 **111/111** | 都是分项中间快照，不相加、不视为最终门禁。不按票数下结论，更不能把“席位结束”等同于逐文件全逻辑复核完毕 |
| 同步替换与运行任务提醒的定向阶段 | **676 项通过**。随后独立复核又发现仅旧消息正在核实、替换消息仍排队时的竞态，见 §3.3 | 不能用这次通过证明后补的旧消息反例已闭环；后续两条专门回归与最终验证见下 |
| `7b4f324` 基线上独立索引快照，DSH `0.4.0-rc.1` | 未带入用户的包清单改动，插件实际为 `0.1.0`。`npm run check:release` 测试 **2213/2214**，退出 **1** | rc.1 虽在 [smoke 白名单](../scripts/host-versions.mjs)，[重载写锁探针](../test/reload-write-fences.test.mjs) 却明确断言宿主为 `0.4.0-rc.2`。失败在测试阶段，不是空交付回归 |
| 同一索引快照，改用 DSH `0.4.0-rc.2` | 测试 **2214/2214，0 跳过**；随后独立 smoke 失败，`npm run check:release` 仍退出 **1** | 临时导出目录没有 `node_modules`，无法解析 `@deepseek-ai/dsh-tools`。测试层通过不等于宿主加载通过；这两次独立快照都只是中间状态 |
| 补齐旧消息单独核验的反例 | 原子替换和兼容移除各 1 例：先 0/2、退出 1；修复后 2/2、退出 0；`node --test test/dispatcher.test.mjs` **678/678** | 已核对 `finishReplacement` 共用裁决分支，原消息回执、重放和 ACK 都有断言。模拟同步接纳，不代表默认宿主必然同步调用 |
| 第二轮修复后，`7b4f324` + 额外依赖联接 | 单测 **2216/2216**、插件已激活，但 `check:release` 退出 1。Native/PTC 非法参数均被拒绝，独立探针却未读到 `INVALID_ARGS` | 不要删掉错误码断言。该布局与后续成功布局不同；未做单变量实验，不能断定唯一根因 |
| **最终代码快照 `02a6f3d` + 本批 12 个文件** | 插件 `0.2.0`，DSH `0.4.0-rc.2`，`npm run check:release` **退出 0**。构建一致性通过，**2216 通过、0 失败、0 取消、0 跳过** | 隔离 smoke：插件 `ACTIVE`，Native 与 PTC 委派均通过；独立宿主探针 **2/2** 通过，不重复计入 2216。未在线验证模型一定会遵循提醒 |

验证指纹：`git write-tree` 得到 `ad2fac69dfa3f07f44df81fd57d77cc8ec79934f`，不含最后补入的本手册（不是 commit ID）。当时用 `git checkout-index --all --prefix=…/` 导出到已核实的临时 rc.2 宿主物理目录下的唯一子目录，未额外建联接；宿主与插件解析到同一 `dsh-tools` ESM URL 和物理路径。仅在该导出目录运行，原工作区和运行中的 Web profile 不作为测试环境。复验时把下面的路径改成自己机器上的对应安装根目录：

```powershell
$env:DSH_HOST_ROOT="<已核实的 DSH 0.4.0-rc.2 物理安装根目录>"
npm run check:release
```

四席均一次完成。Alpha 报告逐文件读完，Gamma、Delta 明示部分抽样，另有分段交叉核实；没有把四票通过当作证明。Beta 指出的工具表变体、续派范围和测试锚点，Delta 指出的多轮空交付，以及补查发现的异常结算等待、替换时序均有修正和回归。Alpha 的缓存与账本测试建议已纳入；Gamma 的旧导出、取消后不缓存按兼容契约保留。详见 §3；未核实和低优先级项见 §4。

建议记录格式：`基线 + 工作树范围 ｜ 命令 ｜ 退出码 ｜ pass/fail/skip ｜ 宿主/探针 ｜ 仍未验证`。复核每个改动文件的完整逻辑和调用方；对中、高风险发现逐项复现、修复、重新核实，保留未闭环项及理由。改变测试前写明原断言与哪条契约冲突；**所有涉及重构的套件**都适用，不以减少覆盖、吞掉异常、放宽次数、扩大跳过或延长超时换绿测。

### 2.2 复验入口与环境差异

以下均为下一会话命令，不表示已在最终树运行。优先在仓库根目录运行：

```sh
node --test test/completion.test.mjs test/roles.test.mjs test/dispatcher.test.mjs test/feedback-receipts.test.mjs
node --test test/council.test.mjs test/council-execution.test.mjs test/council-main-counterexamples.test.mjs
node --test test/package.test.mjs
```

- 查看 [scripts 定义](../package.json)。`npm test` 跑测试文件；`npm run test:regression` 仅是子集；`npm run check` 依次检查客户端产物、全部测试和宿主脚本，缺宿主可能 `SKIP` 且退出 0。`npm run check:release` 在最后要求宿主，仍要逐项检查测试框架自身的 skip。独立排查可用 `npm run test:host -- --host "<实际 DSH 安装根目录>"`，不要把占位符原样执行。
- 本次查到运行安装锚点的 `@deepseek-ai/dsh` 为 **0.4.0-rc.1**；[宿主白名单](../scripts/host-versions.mjs) 含 `0.3.0-rc.4`、`0.4.0-rc.1`、`0.4.0-rc.2`，并非都实测。`7b4f324` 改验证基线不等于本机升级。[宿主脚本](../scripts/run-host-test.mjs) 从 `--host` 或 `DSH_HOST_ROOT` 取路径，再运行 [独立 smoke](../scripts/smoke-host.mjs) 和 [真实宿主探针](../test/slim-auto-read-host.test.mjs)。只给最后一段传路径，不能补跑前面已跳过的测试。
- 需完整宿主验证时，在同一进程环境让 `DSH_HOST_ROOT` 指向核过版本和依赖的实际安装根目录，再跑 `npm run check:release`；涉及真实 schema 还要确认 `findLocalSchemastery` 找到的是目标包。不能取得宿主时只报告已通过的离线层及具体 skip；不安装依赖、不改白名单来消除提示。

## 3. 已落地的行为契约

### 3.1 不要把四种事实压成一个布尔值

| 事实 | 证据 | 不能推出 |
|---|---|---|
| 执行结束 | 原父/子、真实 `runId`、目标轮次、开始和结束证据一致；中断竞争另行判定 | 有正文、写入正确、通知已送达 |
| 正式交付 | 可归属于目标轮的最终可见文本；分类是结构判断 | 结论正确、写过文件、做完所有检查 |
| 中途反馈 | 原父收件箱中匹配该消息的 `user/message`，可为 `blocker`、`decision_needed`、`evidence` | 最终报告、成功、重试许可；没有反馈也不构成失败 |
| 消息/结算通知送达 | 对应接收方接纳了该条消息；显式 ACK 另计 | 接收方理解、已处理、任务已结算或锁可释放 |

先核实生命周期，再判定目标输出，按路径写账本和结算，最后做缓存、通知和展示。不能等父端阅读或 ACK 才结算；`accepted` 是受理，`settled` 可以是失败或取消，`pending/unreconciled` 不授权接管。以下“失败”特指有证据证明没有正式正文，不把缺少字段编造成空数组。

| 执行与目标文本 | 中途消息 | 应如何处理 |
|---|---|---|
| 正常结束，`present` | 没发过反馈，甚至没有工具调用 | 正常处理；需要正文的下游可使用原文，语义质量另审 |
| 正常结束，`present` | 曾收到 blocker，随后已解决并正常交付 | 不能因旧 blocker 自动判失败，也不能因收到消息自动认可内容 |
| 正常结束，明确 `empty`：`[]`、仅空白、仅启动表、没有可见 `text` 块 | 无反馈，或只排队 | 首派失败 `EMPTY_COMPLETION`；不能满足依赖，不自动重放写入 |
| 正常结束，**只有中途 blocker，没有正式输出（明确 `empty`）** | 原父已 `delivered`，甚至 ACK | **仍失败**；主代理应先核实阻塞和已有副作用（插件尚无按 blocker 定制的提示，见 §4.2），只补未完成部分。ACK 不是最终报告 |
| 正常结束，字段缺失或原答案不能及时归属，`unknown` | 任意，包括已收到 blocker | 不是已证实的空。普通任务保留已验证成功的兼容语义；非末阶段不能交接，议会没有可用报告不能采纳。不能用反馈填补正文 |
| 拒绝、崩溃、超限、取消、中断竞争、结束证据不全 | 任意 | 保留原停止原因、原错误与锁；不要一律覆盖为 `EMPTY_COMPLETION` 或触发 fallback |

如果将来允许中途正式交付，须另订包含可消费正文或引用的协议，不能仅设 `feedbackReceived=true`。**当前没有这样的消费者，不新增全局 Map、持久字段或反馈必达条件。**

### 3.2 入口、输出来源和失败路径

```text
apply → createTaskRegistry / ledger → createDispatcher、createCouncil → mountOrchestrator
  普通工具 → dispatcher.execute → executeInner
    首派 → runSpawnStage → attemptSpawn → createChildObservation → targetOutput → classifyDelivery
    流水线 → runPipeline → [上一阶段交接校验 → stageTaskText → runSpawnStage] × 每阶段
    续派 → continueChild → attemptContinue → createContinuationObservation → finalizeContinuation
    运行中追加 → steerActiveChild → registerSteerRecord → onSteerSessionEvent
  议会 → council.execute → executeInner → scheduleSeats → runSeat → runAttempt
    → validReport 筛选 → ready_for_main 或 runSynthesizer → runAttempt
```

| 路径 | 现有约束、审后修正 | 不能在后续迁移中丢掉 |
|---|---|---|
| [正文分类](../lib/completion.js) | 数组仅取 `type === 'text'` 且 `text` 为字符串的块，以换行连接；保留空行、前后空白和原始表格文本。非数组是 `unknown`，不是 `''` | 不拼接 thinking、工具参数或结果。`isEmptyCompletion` 只识别独立的“分组 / 工具”启动表：两列、分隔行、含“内置工具”、行内工具列表；兼容外竖线省略、对齐、CRLF、中英文分隔及各自反引号包裹的空格分隔名称。正常报告表格、附正文不能误杀 |
| [单轮首派](../lib/dispatcher.js) | 已核实正常完成时读 `result.output`。`empty` 写失败，返回 `EMPTY_COMPLETION`，单轮失败原因仍按 `VERIFIED_CHILD_FAILURE`；后台失败通知以 `error` 表意 | 先检查已写文件和工具结果。即便具备显式续接资格也不是自动重试；账本写入失败不得返回成功 |
| 单轮续派 | 匹配本地 `subagent/end.lastAssistantMessage`；明确空时发一次 `dispatch.phase`：`stage=continue, state=delivery-failed, reason=EMPTY_COMPLETION`，内部转失败 | 账本仍用 `VERIFIED_CONTINUATION_FAILURE`，不重复宿主对父端的完成通知；缺字段不生成假诊断。显式续派用 `declaredScopeGuidance` → `continuationTaskText` 传递声明的 scope；省略时注册表沿用已有授权，不能扩权；运行中追加不能设非空 scope |
| 首派 / 续派多轮 | `observeAnswer` 按目标轮、顺序与 `isCommittedSessionEvent` 验证，`targetOutput` 只认原轮已证答案。原轮明确空照样失败，不能借后续轮的成功或文本；首派多轮失败用 `VERIFIED_MULTITURN_FAILURE`，不获得单轮 `resumableFailure` | `assistant/message` 的 `content: []` 是可能的记账占位，不能覆盖先前非空候选；与最终 `output: []` 不同。可选答案回读挂起、拒绝、来源错误时不无限等、不事后翻案；这不允许忽略必需的生命周期证据 |
| 中断/取消 | `retainUnconfirmedChild`、`retainCurrentTask` 与续派的 `run.changed`、`run.requested` 等分支单独处理。中断后核准原结果不等于正常完成路径 | 不因中断后空串另造空交付，不允许后到取消推翻先前结算。停止未证实保持跟踪；不以“等完了”释放可能写文件的任务 |
| 流水线 | 只允许 `completed` 且 `deliveryKind === 'present'` 作为下一阶段输入。明确空按 `EMPTY_COMPLETION`；缺失/归属不明为 `RESULT_UNVERIFIED`，保留 `stages`，不启动下游；单轮诊断不说“多轮” | 最末阶段不再增加交接要求，但明确空仍按普通失败处理。每段重读配置、路由与 scope，传的是前段正文而非上级会话。`verifiedTerminalResults` 是以结果对象作键的 `WeakMap`；消费前 `{ ...result }` 会丢掉关联 |
| `dependsOn` 与后台 | [账本](../lib/task-ledger.js) `dependenciesReady` 核对同父、当前有效的精确成功 attempt 和执行身份，不读正文。后台 `markVerifiedTerminal` → `saveBackgroundResult` / `backgroundSettlementMessage` → `deliverBackgroundNotice`；只有正常且 `present` 并仍属原 claim 的结果能缓存 | 不把流水线要求套给普通 `unknown`。已核实但缺正文的通知应引导查看原会话；迟到终态可通知但不得虚构正文。通知失败不改账本，不因读不到缓存而重派 |
| [议会](../lib/council.js) | 复用 `extractText` 和 `isEmptyCompletion`，不是普通任务整套策略。单轮无可用报告（含缺字段、纯表）为 `EMPTY_COMPLETION`；席位在允许时最多再试一次（`MAX_SEAT_ATTEMPTS=2`），合成器空为 `COUNCIL_SYNTHESIS_EMPTY` | 多轮结果不归属议会请求，`COMPLETION_UNVERIFIED`，不借前次 `stopReason`。`runSeat` 从同一有 child 的历史项取 `childId` 与 `stopReason`。`validReport` 还要求 started、verifiedTerminal、completed、账本未拒绝及有效文本；不能因有反馈纳入合成 |

**最小断言示例**（利用 [Dispatcher 测试](../test/dispatcher.test.mjs) 的 `environment`、`completedWithoutOutput`，不是公开 API）：

```js
// 两阶段，首段正常但没有 output。
assert.equal(env.host.starts.length, 1)
assert.equal(result.code, 'RESULT_UNVERIFIED')
assert.deepEqual(result.stages.map(s => s.status), ['completed'])
// 对照：仅末段缺 output，可完成；原轮只有启动表则是 EMPTY_COMPLETION。
```

宿主依据：本机 rc.1 的 `@deepseek-ai/dsh-subagent` 中，`src/manager.ts` 在 `terminal.output.length === 0` 时省略 `lastAssistantMessage`，`src/types.ts` 把它定义为可选；`src/assistant-output.ts` 的 `AssistantOutputFold` 选最后非空消息，允许空内容仅记用量。插件不可据“字段缺失”反推宿主一定交了空数组。升级后先按 `dsh-doc` 重新核实目标安装源。

### 3.3 反馈、steer、ACK 和重置的边界

| 方向 | 当前实现 | 成功回执的边界 |
|---|---|---|
| 子 → 原父 `slim_auto_feedback` | [Orchestrator](../lib/orchestrator.js) 校验调用者、活动 claim、持久父身份和现场父会话；[回执模块](../lib/feedback-receipts.js) `reserve → settleSend / observe → acknowledge`，并处理 `claim`、`discard`、`revoke` | `blocker/decision_needed` 可唤醒；`evidence` 静默且不降级唤醒。原父用 `intent: 'ack'` 加准确 `messageId`。发送异常/不确定不授权换通道重发 |
| 父 → 正在执行的普通子 `append/steer` | [Dispatcher](../lib/dispatcher.js) `registerSteerRecord → publishQueuedSteer → onSteerSessionEvent → updateSteerState`，接收方用 `kind: 'ack'`、`message` 仅含原 ID | 对绑定 run 的消息，核对会话对象、发信父、消息 ID、来源、目标轮和已提交事件；`acknowledgeSteer` 还要求原接收 Agent、仍为当前执行、未过期，且已发布 queued、已验证 delivered |
| 结算通知 | 后台首派独立尽力通知，续派不重复宿主通知 | 不作为中途反馈、正文或 ACK，不更改已验证状态 |

`queued` 仅为提出送达请求；`unconfirmed` 是未知而非失败重试许可，`not_delivered` 是明确未送达；`delivered` 要求原接收方实际接纳；`acknowledged` 只说明显式确认。即使承诺提交先于 send 返回，也只能按消息历史发布一次有序状态，不能把同一消息 ACK 两次推进成两项工作。

**重置规则（若以后确实有只读诊断消费者）：**

1. 每次新建、续接或换 attempt，以新的冻结 `claim`/活动运行记录为隔离单元。`registry.resume` 先换所有权，发送前可证失败才 `rollback` 恢复旧所有权；不要在冻结 claim 上挂字段，不用裸 `childId`、跨轮复用的 identity 或 UI 快照作键。
2. 同一运行的 `append` 不等于新 attempt。若产品要“本次指令之后是否收到反馈”，仅在**每条实际提交送达的 steer** 处切换相应批次；提交前捕获批次引用或子会话事件序号，不能比较两个会话的时钟。排队、拒绝、尝试替换、撤回、查询、取消、通知和 ACK 均不重置；替换成功后只以实际送达的新输入为准。
3. 只有匹配原父、原消息、原 claim 的反馈 `delivered` 才能提供诊断事实；迟到回执只补原历史，不污染新 attempt，不恢复过期 ACK、不反改任务、不延长写锁。缺记录只代表没有观察到。
4. 同步替换：`send`、`inbox.replace` 或撤下旧消息的 `remove` 返回前可能已触发入站事件。对照 `admissionChecks`、`admissionObserved`、`finishReplacement`；收件箱已空不能证明撤回，观察到入站也不能提前 ACK。独立复核发现 **仅旧消息正在核实** 的竞态，不能只检查新消息。以下是 [Dispatcher 测试](../test/dispatcher.test.mjs) 中 `synchronous replacement` 的验收断言，**已通过原子与兼容路径回归，见 §2**；区别于 §4.2 的原 run 结束后迟到回读。

| 替换返回时的现场 | 此时的回执 | 核实后必须成立 |
|---|---|---|
| 仅新消息已入站待证，旧消息确已撤下 | `accepted`，新消息 `queued`，旧消息 `not_delivered` | 只对原接收方开放新消息的 `delivered → acknowledged` |
| 新旧消息都在核实 | `CHILD_STEER_REPLACE_PARTIAL`，新旧均为 `unconfirmed` | 分别按原 ID 核实，不能宣称已撤回旧消息或重发新消息 |
| 仅旧消息入站待证，新消息仍在队列（`replace` 或 `remove`） | `CHILD_STEER_REPLACE_PARTIAL`，旧 `unconfirmed`、新 `queued`，返回新 `queuedMessageId` | 旧 `queued → unconfirmed → delivered`；同请求重放只返回 `TASK_DUPLICATE` 和原新消息 ID，队列仍只有一份。新消息须另经实际入站才能送达和 ACK |

### 3.4 两个不同问题：子代理没有交付，主代理没有及时停止冗余调查

**A. 子代理只输出启动表就结束：检查交付判定。** 正常结束但只有启动表，按 §3.2 判 `empty`；没有中途反馈却有完整报告，不能因此判失败。[角色提示](../lib/roles.js) 要求新会话把表当作前言，同轮继续，必要时同一步调用工具。`runSpawnStage` 只向新派发/新流水线子会话注入，续派和追加不重复；议会席位和合成器分别经 `buildChildPermissionTableGuidance`、`withChildPermissionTableGuidance`。表后只有“现在开始”仍可能是 `present`，不能靠字数、调用次数、耗时或额外模型调用猜测质量。

**B. 本次用户关心的是主代理已经得到答案，却继续给 Oracle 等角色追加调查，或等其自然结束。** 这发生在子代理仍运行时，与有没有输出启动表无关。历史提交 `9239b54` 精简主提示时丢掉了明确的“还需要它独立回答什么问题”这一问；原动态名单只提醒等待、交付前查看。已定位的是提示退化，而非 `cancel` 接口失效；不能据此推断所有历史案例的原因。

[Dispatcher](../lib/dispatcher.js) 的 `runningTaskReview` 现在同时改进两处提醒：交接时传入 `excludeChildId`，提醒复核其他任务；[Orchestrator](../lib/orchestrator.js) 的 `syncSurfaceCommunication` 通过 `runningTaskReview(parent)` 获取动态名单。两处都只列同父、当前仍可核实的运行任务。**一有新证据，立即问：还缺哪项独立产出？** 这条提示本身不会自动发起取消。

| 事实 | 主代理下一步 |
|---|---|
| 自己或另一任务已解决问题，确无独立工作 | 立即通过已核实的 `slim_auto_orchestrator` 提交 `{ intent: 'cancel', role, childId }`，使用名单中当前精确的角色和子会话标识。不要扩大范围、再发问题、索要摘要或等自然结束 |
| 仅怀疑重复，还没有新证据 | 只有这种情况才先要摘要，判断是否仍有独立产出；不把摘要变成新一轮调查 |
| 仍有必要工作、是否解决尚不确定，或明确要求独立复核 | 保留。不能仅因是 Oracle、只读任务、耗时长或另一个任务启动就取消 |
| 取消返回 `pending` | 不等于终止。不要重复取消或轮询；继续独立工作或结束当前轮，按真实终态核实账本与锁释放，不能因名单中已消失就接管 |

复验 [Dispatcher 测试](../test/dispatcher.test.mjs) 的 `on new evidence`、`what independent output`：同父交接消息和动态名单都给出决策提示，其他父看不到该任务；独立问题可正常完成。取消例中 `pending` 时账本仍为 `running`、锁仍在，仅一次中断；匹配的中止终态确认后才是 `cancelled` 并释放锁。**这些断言证明提醒和取消链路的行为，不保证模型遵守提醒，也不证明所有空转已经消除。**

## 4. 剩余问题，按证据和优先级处理

### 4.1 已核实的低优先级缺口（不是未修的整链误成功）

| 标识 / 优先级 | 触发、入口和影响 | 最小建议 | 可验证断言 |
|---|---|---|---|
| **B-DIAG / 低** | [Dispatcher](../lib/dispatcher.js) `runPipeline` 的交接拒绝只传 `{ stages: results }`，顶层缺 `taskId`；`execute → emitReturnedPhase` 发现无 ID 即返回。行为已正确阻断，但缺一条可归属的 `returned` 诊断 | 从最后真实阶段取已存在的标识用于诊断。若要补顶层返回字段，先确认公开契约；也可只在诊断投影回取。不要捏造下一阶段、另开 task 或倒写已成功阶段 | 扩展 `a single-turn pipeline stage without output`，捕获 `dispatchPhaseEvents`：仅启动一次、`stages` 不变，能关联时仅一条 `stage=pipeline, state=returned, reason=RESULT_UNVERIFIED` 对应原阶段；无可信 ID 时不伪造；非交接失败不重复 |
| **B-UTF16 / 低** | `stageTaskText → truncatePrevious` 在 `PIPELINE_PREVIOUS_RESULT_LIMIT=65536` 直接 `slice`；`'a'.repeat(65535) + '😀'` 会留下孤立高代理项，下游收到破损文本 | 复用同文件 `textBoundary(text, limit)`，不改变前缀、截断标记、下游 prompt 或上游完整原文；若与 P3 共用再提取轻量纯函数 | 断言正文在该例止于 65535，无孤立代理项、标记一次；`65534 + emoji` 刚好完整且无标记，纯 ASCII 恰好上限和超限均保持旧语义。看真实第二次启动的 prompt，不只测 helper |

两项应先用 [Dispatcher 集成测试](../test/dispatcher.test.mjs) 补红例，再独立修复。失败时仅撤本项逻辑变更，保留反例和原因；不要回退 P1 的交接闸门。下面项目不是已证实的中、高缺陷。

### 4.2 待证风险、产品决策与覆盖空缺

| 标识 / 优先级 | 触发与影响 | 最小建议 / 需要谁先决定 | 要固定的断言 |
|---|---|---|---|
| **R-STEER / 优先验证，影响限回执历史** | 绑定执行的 `onSteerSessionEvent` 已收到匹配事件，`readEvents` 回读晚于原 run 结束；回调仍需 `record.pending && steerRunIsCurrent(record)`，原历史可能停在未确认。rc.1 的 `@deepseek-ai/dsh-session-data/src/data-array.ts:91–96` 直接返回 `Promise.resolve(this.snapshotEvents(fromSeq, toSeqExclusive))`，调用时即取内存快照；延迟实现的风险不能当作默认宿主稳定复现 | 先用可控延迟桩重现，核对是否仍保存原记录。若支持迟到证明，只补原 `messageId` 的历史，不放宽 `acknowledgeSteer`、不让过期或已撤销记录复活；明确区分未验证与明确未送达 | 先排队并观察入站，结束旧 run/换 claim，再放回读；原历史最多更新一次，新 attempt 零更新，旧、新接收方对旧消息均不能 ACK；失败/异源/已释放无影响，无新增等待和重发 |
| **D-ADMIT / 先裁决策略** | [Council](../lib/council.js) `createAdmissionGate` 共用 `deadline`；`pump` 拒绝过期等待，`acquire` 在空队且有空位时先给 permit 再考虑截止。首试慢、重试恰逢空闲时可迟到准入 | 先决定 `admissionWaitMs` 是“只限制容量等待”还是“过期禁止一切新准入”。前者保留快速路径并澄清文档；后者把同一截止检查移到给许可前。**不是已启动任务的执行超时**，不要混用 `maxWaitMinutes` 或取消宽限 | 用可控时钟比较截止前后、空闲/占满、首派/重试，断言已启动席位不会被这个等待预算杀掉，等待超时报 `ADMISSION_TIMEOUT`，不进入错误的合成或 `ready_for_main` |
| **T-RETRY / 低，测试缺口** | 首个席位空报告，第二次因准入、路由或启动前失败根本没有新 child。`runSeat` 的 `history.findLast(attempt => attempt.childId !== undefined)` 要回退到最近实际 child；与“有新 child 却借旧 stopReason”是两个场景 | 在 [议会测试](../test/council.test.mjs) 现有空重试与多轮反例旁加“第二次无 child”；不要仅为通过测试把 `findLast` 改为末项 | 有旧 child 时标识和停止原因取自同一历史项，失败码描述本次准入/启动结局，不把旧正文当新成功；若无 child 则均不造，启动次数、历史和许可释放一致 |
| **T-SCHEMA / 低，环境盲区** | [包测试](../test/package.test.mjs) `findLocalSchemastery` 找不到目标包时，两条真实 settings schema 测试按条件 skip：稀疏权限投影、角色提示/既有路由；部分 Native/PTC 探针也依赖 `DSH_HOST_ROOT` | 对照本机解析路径和目标宿主；缺宿主按未验证登记，保留纯逻辑测试，在具备匹配安装的环境补跑 | 无包是明确 skip 而非通过；有包时两项实际执行且通过，权限、提示和旧路由不丢，宿主 smoke 与工具探针分别有结果 |
| **D-BLOCKER / 低，可选提示** | 确有原 claim 的已送达 blocker 且最终 `empty` 时可提示先核实阻塞；[回执模块](../lib/feedback-receipts.js) 目前没有对应只读查询。仅凭子 ID、旧消息、队列或 UI 提示会误导 | 无明确消费者就保留通用检查产物提示。如获授权，先定义只读、按原 claim 隔离的诊断接口；拿不到可靠证据就不显示条件文案 | 仅原 claim 的真实 blocker 触发，queued、旧轮、普通 evidence、猜测都不触发；有无提示的 `EMPTY_COMPLETION`、锁、通知次数和恢复资格相同 |
| **R-PROMPT / 低，模型行为待观察** | 新会话只输出表或表后一句空泛承诺；提示正确也可能不执行 | 先核对实际提示拼接和加载版本，保留 [角色](../test/roles.test.mjs)、[分类](../test/completion.test.mjs) 与真实入口断言；内容质量由调用方核验 | 新会话有且仅有一次前言要求，续派/追加无重复；纯表失败、正常报告表和表后有效正文通过；不按角色名或工具次数特殊放行 |

**不是缺陷：** [roles.js](../lib/roles.js) 继续重导出 `isEmptyCompletion`、旧 Dispatcher 导出仍被调用、普通 `unknown` 与流水线要求不同、续派通知由宿主发送。这些是兼容或明确的策略。在有调用方迁移证据前，不以“重复”名义删除；若要更改普通任务依赖资格须单列行为变更。

### 4.3 独立旁支：HTTP 400，不在本轮修复范围

曾观察到真实工具已执行成功，**后续重复请求**携带历史工具调用的 `arguments`，长度 **1,660,375** 字符，超过 **1,048,576**；其中 **1,658,479** 为字符串外的空白。只在内存做无损紧化对照后为 **1,896** 字符。它不是“工具未执行”的证据，也不是本轮空交付的统一根因。

请求和消息已冻结，未改宿主。尚未定位实际最终序列化层，未在线复测；不能宣称修复。另获授权才检查发送前的实际边界，用合成样本验证不改变字符串内容与 JSON 语义；**不得改原记录、就地解冻、重放补丁或重复已成功的写操作**。不要把紧化逻辑塞进正文判空或恢复策略。

## 5. P2–P7 的工程约束与验收尺度

| 目标 | 每批可检查的衡量方式 |
|---|---|
| 低耦合 | 从新增一种结果格式倒查改动；只改格式/适配与其测试，不改容量队列、账本或恢复。纯模块不反向导入协调器 |
| 高容错 | 分别注入观察者同步抛错、异步拒绝、账本拒写、迟到事件。前两者不改业务结果；后两者不误报成功、不越权、不重复释放或重派 |
| 模块化 | 每个可变状态有一个写入者、一个释放路径。能以小桩单测模块；若仍需交出整个闭包或十几个共享 Map，先不拆 |
| 灵活性 | 同一参数矩阵跑 Native/PTC、启用/停用、真实/缺省可选宿主能力，变化只由适配层决定，不复制业务条件 |
| 可扩展性 | 模拟增加一种工具、回执类型或失败类别，能列出唯一注册/分类入口和独立资格规则；新类别不会自动获得执行或重试权限 |
| 可维护性 | 从错误码能追到产生函数、持久事实与正反测试；单批可独立复验/回退。Dispatcher 约 1500–2500 行、Orchestrator 约 1000–1800 行、常规函数约 100–200 行只是原方案参考，**不是硬阈值** |

**共同规则：**

- 外部输入、权限和宿主适配在边界校验一次；内部使用已建立的不变量。`await` 后只复核可能变更的父子会话、Agent、claim、attempt、配置、scope、许可和取消信号。不要层层探测、无差别 `try/catch`、预防式兜底或静默吞关键错误。
- Registry 拥有活动锁与授权，Ledger 拥有持久 attempt，消息模块拥有回执，结果模块拥有易失文本，进度/用量只是投影。先保留旧入口并逐次切换调用者；不同时维护两份活状态。不造全局 Context、Base、EventBus、泛型状态机，不加依赖、额外模型调用、轮询、全历史扫描或正常路径磁盘写入。
- 每批先固定当前可观察行为，再做等价迁移；行为变更单列。保留工具名、配置格式、账本 schema、错误码、执行身份、锁和订阅释放顺序。回退只撤本批自己的接线/变化，保留特征测试与他人改动，不清账本、不强解锁、不重跑真实委派验证回退。

## 6. 后续批次施工单

下述模块名和接口凡标“建议”均为设计草图。命令只引用当前已有套件；新单测建好后与对应集成套件一起运行。每一批结束都要记录范围、通过/失败/跳过、退出码和未验证边界。

### P2｜先拆纯协议和渲染

1. 从 [Orchestrator](../lib/orchestrator.js) `formatSelection`、`renderScopeAudit`、`renderBody`、`renderResult`、`renderReportReceipt`、`renderCouncilSeat`、`renderCouncilResult`、`renderWorkspaceStatus` 开始，先比较同输入的输出块，再迁 `normalizeSlimDelegateArguments`、`normalizeSlimResumeArguments`、`invalidResultArguments`。渲染只接收值；规范化返回既有参数或失败，不接触 Agent、ledger、tools 或调度器。
2. 把 Orchestrator 当前从 [Dispatcher](../lib/dispatcher.js) 直接导入的 `BACKGROUND_ACCEPTED_MESSAGE`、`BACKGROUND_FINAL_TEXT_LIMIT`、`invalidCancelArguments` 放入中立协议层（可复用 [runtime-contract](../lib/runtime-contract.js) 的纯能力，先排查导入环）。旧路径保留必要重导出，不能让中立模块反向拉起运行时。`invalidCancelArguments` 仍依赖角色白名单和原错误构造，先核对依赖方向。
3. **不动** `mountOrchestrator` 的调用权限与根会话核验、工具定义和副作用、`projectContent`、注册生命周期、[PTC 表面](../lib/ptc-surface.js) 的来源校验、原 `toolStep`。保留 ACK/`messageId`、result、cancel 和普通调用的分支优先级，不能把非法续派降级成首派。

| 正例 | 反例 / 风险 | 回退 |
|---|---|---|
| delegate 角色 trim 和小写、prompt 原样；resume 精确 `childId`；取消只含 `intent,childId,role`；Native/PTC 同一语义、同样脱敏和提示 | resume 带额外 key/首尾空白、cancel 带空扩展字段、错误业务分支、重复 `callId` 跨步骤；比较 `field/code/nextAction`、文本顺序，且不得调用 dispatcher | 先切回原调用点和导入，保留快照、兼容导出和反例；不要改权限逻辑迁就渲染 |

```sh
node --test test/runtime-contract.test.mjs test/orchestrator.test.mjs test/task-status.test.mjs test/workspace-status.test.mjs
node --test test/dispatcher.test.mjs test/ptc-surface.test.mjs test/host-ptc-registration.test.mjs
```

### P3｜后台结果与观察者分两步提取

**P3a 结果。** 从 `ownsBackgroundResult`、`saveBackgroundResult`、`readBackgroundResult`、`textBoundary` 和 Dispatcher `dispose` 的缓存失效一起迁。建议内部接口如下，现有公开读取入口继续转发，不能泄露 claim：

```js
// 建议接口，不是现有导出；实例只依赖归属检查与分页常量。
results.save(parent, taskId, claim, attemptId, text)
results.read(parent, taskId, offset)
results.dispose()
```

- 原父**对象**作弱键，复核 `parent.session.id`、当前 `registry.lookup(childId) === claim` 和 `identityOf(childId).taskId`。同一父最多 16 份，重存刷新顺序；新 claim、淘汰或卸载让旧读取失效，不删除持久事实。`verifiedTerminalResults` 不是正文存储；保留结算对象身份。
- 每页 8192 个 UTF-16 码元，后台通知上限 65536；零游标打开当前结果，非零游标按 `(attempt 序号 - 1) * 2 ** 32 + 页尾位置` 隔离（无 attempt 时基址 0）。原样使用 `nextOffset`，校验安全整数、范围及代理对；不要用代码点数代换，也不要把通知截断当缓存截断。
- [Orchestrator](../lib/orchestrator.js) 的 `readResult → resultPages → projectContent` 只在匹配原 `exec`、值一致、未取消且无错误时一次性投影正文。JSON 只有元数据；保持 Native/PTC 宿主脱敏，不把正文、内部 claim 放到 JSON，也不增加持久化。

**P3b 观察者。** 对照 [Host Entry](../lib/host-entry.js) `containProgressObserver` 和 Dispatcher `emitProgress`、`emitMessageProgress`、`emitPhase`，统一最外层同步/异步故障隔离。保留直接构造 Dispatcher 的测试路径；权限、锁、终态写入、关键卸载错误绝不归为“可忽略观察者”。

| 正例 | 反例 / 风险 | 回退 |
|---|---|---|
| 首派/续派正常正文可由原父拼回，emoji 跨页不破损；观察者抛错或 reject 时结果与无观察者相同 | 换父对象、换 claim、旧 attempt 游标、代理对中点、淘汰、卸载、`unknown/empty`、错误或被改写的投影均不可读取；拒写账本不能报成功 | 分别撤结果适配、观察者封装；恢复旧缓存所有者和投影路径，不双写、不迁移运行中缓存 |

```sh
node --test test/dispatcher.test.mjs test/orchestrator.test.mjs test/progress.test.mjs test/entry.test.mjs
node --test test/usage.test.mjs test/usage-council.test.mjs test/host-ptc-registration.test.mjs
```

### P4｜工具生命周期与消息回执，不混合两种反馈

1. [Orchestrator](../lib/orchestrator.js) `attachRoot → syncRoots/syncSurface` 的六组移除是首批接缝：`removeTool`、`removeSlimDelegateTool`、`removeWorkspaceStatusTool`、`removeResumeTool`、`removeTaskStatusTool`、`removeCouncilTool`，对应 orchestrator、delegate、workspace_status、resume、task_status、council。只复用句柄的登记与撤挂；启用配置、冲突、root/child 边界、工具所有者、同名遮蔽、PTC 绑定和各自权限仍由原政策决定。
2. 顺序是**先清注册状态，再执行 lift**：已撤挂直接返回；将 `registered` 置假、局部捕获旧 `lift` 并清空旧引用，最后调用旧句柄。`lift` 可同步触发 `tools/change` 再注册；不得回头清掉新句柄。逐个替换，保留 `attachChild` 与写角色 mask 更新，不改变其他插件定义。
3. 再拆 `registerChildCommunication`、`activeFeedbackClaim`、`liveFeedbackParent`、`acknowledgeFeedback` 和 `session/event`、`agent/inbox/discarded`、inbox claim 订阅。沿用 [feedback-receipts](../lib/feedback-receipts.js) 的去重、撤销、到期和 ACK；绑定与释放归同一实例，别重复维护队列。`session/event` 还服务用户消息门禁和 writer mask，不可整体搬走。
4. [delegation-feedback](../lib/delegation-feedback.js) 的 `createDelegationFeedback` 是**主代理误用工具的纠错/advisory**，不是子代理的 `slim_auto_feedback`。steer 仍由 Dispatcher 拥有；若再拆，先过 §3.3 的同步替换、旧回执和迟到证明矩阵。

| 正例 | 反例 / 风险 | 回退 |
|---|---|---|
| 分别启停六个工具；一次 lift、重入后只留新注册；两个方向按原 ID 送达并可幂等 ACK | 同名外部定义、权限切换、部分注册失败、发送先被接纳后才返回、丢弃后重入队、跨 claim/过期 ACK、静默 evidence 无通道；无重复消息、无跨父披露、无额外唤醒 | 工具句柄与通信订阅分开回退；先撤新监听再恢复原实现，不让两套监听同时消费，不补发消息 |

```sh
node --test test/orchestrator.test.mjs test/ptc-surface.test.mjs test/host-ptc-registration.test.mjs test/entry-evidence.test.mjs
node --test test/feedback-receipts.test.mjs test/delegation-feedback.test.mjs test/delegation-gate.test.mjs test/dispatcher.test.mjs
```

### P5｜先隔离宿主观察器，再整体移交容量

**P5a 观察器只采证，不决定业务。** [Dispatcher](../lib/dispatcher.js) `createChildObservation` 观察新 activation；`createContinuationObservation` 绑定既有 child 和发送回执，可能先收到开始/结束再拿到 `messageId`。只共用 `isCommittedSessionEvent`、`observeAnswer`、目标轮和身份的纯规则。保留 `session.readEvents(seq, seq + 1)` 对已提交对象的精确校验、来源、父子、run、turn、事件顺序和工具/作用域证据。观察器不写账本、不选路、不决定重试或放锁；`attemptSpawn`、`finalizeContinuation` 决策。禁止把两条宿主路径揉成一套带大量模式开关的执行器。

**P5b 容量是一组不可分的状态。** 按 `acquireSpawnCapacity → scheduleCapacityPump/pumpCapacity → grantCapacityPermit → bindCapacityPermitChild → onCapacityStart/onCapacityEnd → releaseCapacityPermit` 追踪。将 `capacityWaiters`、`capacityHolds`、`pendingCapacityPumps`、permit、泵调度、定时器、AbortSignal 和宿主监听一起交给单一所有者。`settleCapacityWaiter` 只结一次，移除本票及其监听。保留 `continuationCapacity`、按父队列和实际宿主容量约束；Council 有自己的 `createAdmissionGate`，不要顺手合并。

`retainCurrentTask` 把活动 task、scope 和 permit 的释放责任交给保留分支，`permitInRetention` 防止外层再次释放。`retainUnconfirmedChild` 等待可靠终态或按原卸载契约收尾。等待者超时可撤**票**，不能靠超时撤**正在写的任务**。`dispose → cancelAllCapacityWaiters → drainPending → clearCapacityResources` 顺序不可被通用 `finally` 抹掉。

| 正例 | 反例 / 风险 | 回退 |
|---|---|---|
| 原轮答案、同轮追加、回执前已到的事件均按精确身份结算；队列公平、许可一次归还 | 错 run/父、后续轮抢答、重复或倒序事件、可选证据挂起、队列满、等待取消、空位竞争、停止未证、卸载后迟到事件；验证无超发、无泄漏、不提前解锁 | 先撤观察适配或整体撤容量所有者，绝不拆开回退队列与 permit；保留未决所有权，不重新派发 |

```sh
node --test test/dispatcher.test.mjs test/child-lifecycle.test.mjs test/subagent-events.test.mjs test/task-registry.test.mjs
node --test test/council-execution.test.mjs test/council.test.mjs test/progress.test.mjs
```

### P6｜恢复资格、计划、执行和持久化分别审

这是风险最高的一批。**先写证据反例，再改变边界；不要把失败分类当作重试授权。**

| 子批 | 入口 / 接口边界 | 不可改变的失败语义与反例 |
|---|---|---|
| P6a 分类 | [failure-evidence](../lib/failure-evidence.js) `classifyFailure`、`recoveryDelayMs`，只收精确 `turn/end` 的失败事实；对照 Dispatcher `turnFailureFacts` | 供应商临时错误和传输错误仅是候选；拒绝、投递不明、超时证据不足、空完成不因此自动重发。保留 provider 等待上限和抖动，不根据错误文案猜测 |
| P6b 资格 | `attemptSpawn` 中的 `writeRetrySafety`、`verifiedRecoveryTools`、首轮与 scope 审计；[账本](../lib/task-ledger.js) `verifiedFailure` 与 `resumableFailure` 分开 | 换路 fallback、同子自动续接、用户显式恢复、另起 Fixer 是四种权限。只对现有规则允许的已核实单轮临时故障考虑一次同子恢复；多轮、中断、通知缺失、未经证实的写入或未知投递不放行 |
| P6c 计划与执行 | `watchRecovery → recoveryOwnerIsCurrent → pendingRecoveries → verifyResumeIdentity → continueChild → attemptContinue`。建议计划只带原身份、必要证据、延迟和取消权，实际发送仍由执行层负责 | 延迟前后、准入后及发信前重查 claim、父子、attempt、项目、权限、scope、配置和取消。接管、取消、scope 冲突或额度变化要废止旧计划；清计时器和监听。只继续未完成工作，不能重复写 |
| P6d 冷恢复 / 权限变化 | `inspectInterrupted → interruptedScope / storedRecoveryTail → reclaimInterrupted`；[Orchestrator](../lib/orchestrator.js) `fixerReplacementPlan` 配合 [Registry](../lib/task-registry.js) `fixerReplacementScope` | 冷恢复核对持久证据、消息与路由/权限、原项目、最近消费轮和未决输入。仅已成功、原 scope 有效且权限确实变化的 Fixer 能按现有授权把**增量**交给一个新 child；重新验证源 attempt、实际路径、当前工具守卫和锁。不复制私有历史、不复活旧 child、不把失败或自动恢复当交接依据 |
| P6e 普通账本 | `persistLedgerFact → ledgerObserve → ledger.inspectTask`；续派 `repairContinuationStartup → writeContinuationTerminal` 与 `finalizeContinuation` | 先测提交成功但确认丢失。按原 `taskId`、末次 `attemptId`、`childId`、state、非 `noSend` 匹配；失败或取消还需 `evidenceMatches` 和对应已验证标志。只有限修补同一 attempt 的事实，不另发输入。无法核实持久化时不报成功，未决分支保留锁 |
| P6f 取消与议会账本 | 普通 `cancelChild`、`attemptContinue` 的 `sendAttempted`；[Council](../lib/council.js) `beginLedgerAttempt`、`observeTerminal → observeLedger → writeLedgerObservation` 与 `context.cancelDeadline` | 发送前确定未发才能按契约回滚；调用后抛错/AbortError 不是未投递证明。议会截止只结束等待，迟到预留只可取消、不可启动；保留中的 child 仍须证明终态写入才解锁。先测丢回执，再考虑共享纯匹配规则，不照搬普通重试循环 |

**验收与回退：** 正例为已许可的临时故障只发送一次、同一事实回读成功只结算一次、合法权限交接只生成一个新 child。反例覆盖旧 attempt、不同 child、`noSend`、证据不匹配、持久拒写、取消与提交竞争、冷恢复缺凭据、路径漂移和迟到回执。断言实际 `starts/sends`、ledger、claim、锁、许可、通知次数同时正确。逐子批回退到原判定或原写入适配，不能清账本、重置恢复历史、补发旧输入或借迁移放宽取消标准。

```sh
node --test test/failure-evidence.test.mjs test/task-ledger.test.mjs test/task-registry.test.mjs test/task-status.test.mjs
node --test test/dispatcher.test.mjs test/orchestrator.test.mjs test/council.test.mjs test/council-execution.test.mjs
```

### P7｜装配、卸载、热重载和测试归位

1. 复核 [Host Entry](../lib/host-entry.js) `apply` 装配方向，保留协调入口；纯模块不导回 Dispatcher/Orchestrator。检查新模块依赖环、旧导出、包内包含路径、局部测试桩和可选服务缺失。按职责放模块单测，大型套件保留跨模块集成与竞态，不为行数拆内聚函数。
2. 跟踪 `dispose` 单次 `disposal`：`registry.freeze` → 卸挂 Orchestrator、读工具和入口证据 → Council、Dispatcher → 角色温度、Registry、主努力值与配置订阅 → `ledger.close` → 进度、用量、会话及基础资源。`runTeardown` 即使一步失败也跑余下步骤，最后报告首个错误。不要让卸载吞掉关键故障或把旧执行转交新实例。
3. 在测试桩或隔离宿主验证装载 → 活动/等待/保留 → 卸载两次 → 再装载。旧监听、计时器、pending pump、句柄和正文缓存不可影响新实例；重复卸载只释放一次。注入局部装配失败、同步重入、异步拒绝和旧事件迟到。真实 profile 热更新需另行明确授权，烟测不能代替实际热更验证。
4. 同步 [设计说明](../DESIGN.md) 与中英文手册，列出稳定导出、仍需产品确认的策略、最后验证与残余问题。回退只撤本批装配与文档接线，先卸新实例再恢复旧入口，保留已过的模块/集成测试。

```sh
node --test test/entry.test.mjs test/entry-evidence.test.mjs test/package.test.mjs test/compatibility.test.mjs test/host-gate.test.mjs
npm run check
# 具备已核实的匹配宿主时，用更严格的门禁；分别记录测试与宿主实际执行结果。
npm run check:release
```

## 7. 可复制给下一会话的起步指令

> 阅读 `docs/core-refactor-handoff.md` 和 `DESIGN.md`，加载 `dsh-doc`。先核对 `git status --short --branch`、`git rev-parse --short HEAD`、`git log -3 --oneline`、`git diff`、暂存差异及未跟踪模块和测试；按符号确认最后一次修正与验证，不覆盖已有删除、版本差异或本地稿。本批只做 P2 等价提取，先锁定参数、错误、渲染与 Native/PTC 正反用例；已证缺陷、策略分歧与后续阶段分开处理。不合理测试按契约纠正并说明依据。复核本批涉及文件的完整逻辑，报告差异、命令、退出码、跳过、风险和下一步。不要擅自推进 P3–P7、重放写入、发布或热更新。
