# dsh-auto-slim 剩余工作优先级

- **当前执行基线**：`d5cac98` 加本轮工作区改动。更早的 `13ec4b1` **785/785**、`c0f227a` 742/742 与下文的 **825/825** 都是旧时点记录，未在移除 ProgressDock（`d5cac98`）后重新验证；无宿主 SKIP 不是当前证据。
- **范围**：前两张工具拒绝属于预期的委派先行和任务归属，不改门控。实现及验收只在工作区和隔离宿主中进行，未部署到 4080，也未操作真实用户账本。
- **使用方式**：以下先看执行状态；后面的详细清单保留原始背景和验收口径，其中旧时点的“现状”不是当前结论。待验证不得当作通过。

## 当前执行证据

| 项目 | 进度与证据 |
|---|---|
| P0-1 | [严格宿主门禁](../scripts/run-host-test.mjs) 已支持 `--require-host`，缺宿主时非零，默认仍显式跳过。最终隔离 rc.4 烟测退出 0：真实子代理同一 run 启停并取消、无额外备选模型调用；真 PTC 根外层可达，议会门控拒绝内层普通工具。 |
| P0-2 | [离线迁移](../scripts/migrate-task-ledger.mjs) 校验、规范化并发布 JSON 逐记录树，保留原旧文件。最终 [隔离迁移探针](../scripts/probe-ledger-migration.mjs) 用 rc.4 实际存储组件验证 6 条旧记录、两次新进程重开、0 次重复判断及原样备份回滚。测试宿主仅有 JSON 后端，不以其结果替代其它路由。 |
| P0-3 | [生命周期核验](../lib/child-lifecycle.js) 不以等待一轮或没有事件证明未启动；未知结果等待同 child／parent／run 的有序终态。无法与原运行绑定的不匹配句柄，在停止未确认时仍保持锁到销毁；跨多 tick、错误/孤立终态和关闭用例在四套定向 **210/210** 中通过。极端错误时序用合成事件，真宿主实测覆盖正常启动后的取消。 |
| P1-4 | 全局禁用期间显式选档过程有失败对照；修后两个相关套件 **104/104**。禁用期间不选档，重开只恢复显式选过的会话。 |
| P1-5 | [用量报告](../lib/usage.js) 的实际宿主 I/O 上限为 8；取消可退出排队，仍等待真实 I/O 释放锁和槽位。rc.4 用可取消的 observation，旧 `readSession(id)` 只丢弃取消后的结果。保留已有 fallback 父索引和冷 revision 复用，相关套件 **45/45**。 |
| P1-6 | [账本清理](../lib/task-ledger.js) 单一工人，失败后最多三次退避重试；耗尽可诊断，不阻断成功的主操作，不删除仍受保护的记录。关闭取消计时器并等待启动的删除。账本定向 **42/42**。 |
| P2-7 | [公共运行时契约](../lib/runtime-contract.js) 集中等价的 guard、错误/取消工具和公开原因码。格式合法不等于可公开；未列入白名单的值不进入进度。公共契约与相关套件 **125/125**，编排接线 **41/41**；保留纯配置模块的零导入约束。 |
| P2-8 | 普通委派与议会共用不确定激活的监听、持久事实顺序和释放过程；保留各自的重试与调度策略，没有整包重写。 |
| P2-9 | 重启遇旧 `pending` 不自动重判，不设 TTL；账本提供未确认判断计数。历史终态超过容量后被正常驱逐时，不承诺无限期去重。 |
| P2-10 | **已在 `d5cac98` 移除（历史）**：客户端 `ProgressDock`、`conversation.input.dock` 注册及进度轮询已删除，相关假时钟轮询测试同时删除；[浏览器可观测性探针](../scripts/probe-observability-browser.mjs) 已改为断言无 dock、无自动轮询并保留一次手动只读 progress 接口检查（本轮未启动浏览器）。只读 `/api/dsh-auto-slim/progress` 后端诊断接口仍在；Token 用量页仍按需读取、手动刷新。 |
| P2-11 | [草稿模块](../client-src/settings-draft.js) 与 [Classic 生成器](../scripts/build-client.mjs) 分离。64 方案、200 次真实编辑的合成测试中，全草稿序列化 600→0、全草稿深拷贝 200→0；旧配置、回退脏字段与 payload 行为保留。两套客户端测试 **74/74**。 |
| P3-12 | [README](../README.md#验证) 和包说明更新；旧评审／设计稿保留为本地历史，不随本次提交；本地缓存与诊断已忽略，未删除来源不明的内容。PTC 探针是正式烟测依赖。 |

**最终验收（旧时点记录，不是当前证据）**：当时 `node scripts/build-client.mjs --check` 通过，`npm test` **825/825**、无失败或跳过；`npm run test:host -- --require-host --host F:/dsh --keep` 和 `npm run test:host:migration -- --host F:/dsh` 均退出 0。该记录早于 `d5cac98` 的 ProgressDock 移除，未重新验证；宿主与迁移命令、停机要求和回滚边界见 [README](../README.md#验证)。

### 用量性能对照（合成，不是宿主实测）

[bench-usage.mjs](../scripts/bench-usage.mjs)，Node 26.15.0，144 个冷后代与 1 个活跃根，每模式 2 次预热、20 个样本。设定 mock stat/read 为 2/3 ms；Windows 定时器粒度会放大串行成本。数值为毫秒 `P50 / P95`。

| 场景 | 原实现 | 新实现 |
|---|---:|---:|
| 受控延时，首个冷报告 | 4484.39 / 4498.73 | 777.23 / 782.52 |
| 受控延时，TTL 后未变化 | 2241.58 / 2244.88 | 389.64 / 392.03 |
| 受控延时，手动刷新 | 4482.13 / 4498.49 | 779.05 / 782.36 |

无附加延时的场景没有稳定收益（约 1–5 ms）。三种模式的 `stat` 都为 144 次，读冷日志分别 144／0／144 次，均无全库枚举；语义报告摘要保持一致。基准使用旧式 mock 接口，不计 rc.4 observation 内部的 stat，也不外推磁盘或线上延迟。

## 优先级定义

| 级别 | 定义 | 处理原则 |
|---|---|---|
| **P0** | 发布阻断：真实宿主或真实数据上的安全、正确性、可回滚性尚未成立。 | 未验证或未通过前不得宣称可发布；先补证据，再改行为。 |
| **P1** | 下一迭代高收益：已定位的正确性边界、性能瓶颈或可靠性缺口。 | 写入迭代；先回归测试/量化，再做最小修复。 |
| **P2** | 质量与扩展性：语义重复、状态机分叉、恢复策略、客户端性能。 | 以行为契约为护栏小步推进，可与 P1 交错但不能压过 P0。 |
| **P3** | 卫生清理：仓库杂项、过时说明、CI 操作文档。 | 确认来源后处理；避免与功能修复混成大改动。 |

**工作量是相对粗估，不是工期承诺**：`S` 为单点修复并补测试；`M` 涉及跨文件协调或宿主验证；`L` 需要设计、实验、迁移与回归矩阵。下表用于排序，不用于承诺日期。

## 一页式优先级总表

| ID | 优先级 | 事项 | 类型 | 影响 | 工作量 | 依赖 |
|---|---|---|---|---|---|---|
| P0-1 | P0 | 真实宿主验收门禁与强制模式 | 验证 | 无宿主时假绿；PTC-only `run_code`、保留锁/取消、per-record 账本均无真实验收 | M | 可用 DSH 0.3.0-rc.4 宿主；P0-3 的宿主协议结论 |
| P0-2 | P0 | 账本 single→per-record 真实迁移与回滚 | 验证 | 可能丢账、重复判断、无法回滚；非 JSON 后端写放大未知 | L | P0-1；真实旧格式样本与宿主存储能力 |
| P0-3 | P0 | 生命周期残余边界与未启动确认 | 缺陷 | 晚到启动或 child-id mismatch 可长期占锁，缺少可操作的诊断 | M | P0-1；宿主明确的停止/未启动语义 |
| P1-4 | P1 | 全局 disabled 时显式会话选档未清除 `manualStopped` | 缺陷 | disabled→select→re-enable 后自动选档不恢复 | S | 无 |
| P1-5 | P1 | 用量报告性能、并发读取与取消传播 | 性能 | 大子树延迟高；锁排队不能及时取消；兼容回退 O(会话数×头记录数) | L | 无；须保留 872、增量、归属等语义 |
| P1-6 | P1 | 终态账本清理可靠重试与可观测性 | 缺陷 | 删除瞬时失败后残留，只等下一次账本操作再试 | M | P0-2（真实布局下的清理验证） |
| P2-7 | P2 | 公共 guards/errors/abort 去重与 reason 码单一来源 | 重构 | 语义漂移、诊断码不一致，同类缺陷反复修 | M | 先锁定语义差异的契约测试 |
| P2-8 | P2 | 完整子代理执行状态机小步抽取 | 重构 | dispatcher/council 双轨演化，修复容易只覆盖一侧 | L | P0-3、P1-4、P2-7；契约测试先行 |
| P2-9 | P2 | pending judgement 恢复策略 | 缺陷 | 永久占用与重复模型花费之间的两难 | M | 产品决定；P0-2 的重启/迁移证据 |
| P2-10 | P2（已移除） | ProgressDock 空 items 轮询（历史，`d5cac98` 已移除） | 性能 | 移除前主会话 running 且列表为空时仍每 1.8 秒请求；当前客户端不挂载 dock、不轮询进度接口，此条仅作历史记录 | — | 无（不再适用） |
| P2-11 | P2 | `client.js` 拆分与字段级编辑 | 重构 | 单文件高耦合；每次编辑全量深拷贝与 stringify | L | 客户端行为契约测试（P2-10 的 dock 已在 `d5cac98` 移除） |
| P3-12 | P3 | 仓库/文档卫生与 `test:host` 强制模式 CI 文档 | 运维 | 杂项误提交，过时入口/交接误导接手，CI 仍可能假绿 | M | P0-1、P0-3 与门禁参数定稿 |

## P0：发布/真实使用前

### P0-1 真实宿主验收门禁与 `--require-host`

**现状与证据**

- [scripts/run-host-test.mjs](../scripts/run-host-test.mjs) 只在显式 `--host` 或非空 `DSH_HOST_ROOT` 时调用 [scripts/smoke-host.mjs](../scripts/smoke-host.mjs)；二者都缺失时打印 SKIP 并返回 0。当前没有 `--require-host` 或等价 CI 强制开关，[package.json](../package.json) 的 `test:host` 与 `check` 都会接受这个 0 退出，因而未配置宿主的流水线是假绿。
- 基线提交时因此没有真实宿主结果。`smoke-host.mjs` 已串接隔离 rc.4 profile 的入口、配置、spawn、Auto、议会、PTC、路由和账本探针，但其中生命周期证据明确是模拟广播，PTC 探针使用本地模型 adapter；这些不能替代真实宿主上的异步取消/锁与持久化验收。
- 两个会削弱门禁可信度的静态问题：其一，[scripts/probe-ledger.mjs](../scripts/probe-ledger.mjs) 的磁盘证据仍按 `storages/${DOMAIN}.json` 的 `document.tables.tasks[taskId]` 读取，而 [lib/task-ledger.js](../lib/task-ledger.js) 已使用 `layout: 'per-record'`；其二，基线中的 `smoke-host.mjs` 导入 [scripts/probe-ptc.mjs](../scripts/probe-ptc.mjs)，但该文件在当前工作树未跟踪。二者都必须先实测/确认，不能凭探针名称宣称通过。

**不做的后果**：发布门禁在无宿主环境下显示绿色；PTC-only 根是否只放行 `run_code`、拒绝路径是否保留作用域锁、取消/销毁是否安全、真实账本是否落在预期记录上，全部无证据，回归会直接进入真实使用。

**具体行动清单**

- [ ] 在可用且匹配的 rc.4 宿主上显式运行一次全量宿主烟测，保存命令、宿主版本、退出码、报告和日期；不得用模拟事件或另一版本的宿主替代。
- [ ] 为 `run-host-test.mjs` 增加 `--require-host`（或等价 CI 模式），语义清楚：没有 `--host`/`DSH_HOST_ROOT` 且启用强制模式时，以非零退出并给出“必须配置宿主”的错误，而不是 SKIP；保留默认非强制模式的 SKIP 0 兼容性。参数错误和无效/失败宿主仍须非零。
- [ ] 把验收断言落到宿主探针报告中：PTC-only 根的 `run_code` 放行与其他工具拒绝；只读子代理只得到策略允许的工具；`startActivation` 拒绝/取消后未确认时锁与预留 claim 保留，只有匹配的终态或显式 dispose 才释放，且绝不自动 fallback；账本实际落在 per-record 文件/键并能重启读回。
- [ ] 修正或重做账本探针对旧整文件路径的假设，确保读取的是真实 per-record 产物；确认未跟踪的 PTC 探针来源，决定其是否应成为受版本控制的正式探针，不能保留“烟测引用未跟踪文件”的状态。
- [ ] 在 [README.md](../README.md) 写明普通模式、强制模式、CI 调用方法和真实宿主未验证时的限制。

**验收标准 / 测试命令**

- [ ] 有宿主：`npm run test:host -- --host "$DSH_ROOT"` 退出 0，报告 `pass: true`，并包含上面三类新增验收的逐项结果及宿主版本；报告和证据保存在仓库外。
- [ ] 无宿主且强制：不预设 `DSH_HOST_ROOT` 时，`npm run test:host -- --require-host` 退出非零，且错误明确是缺少宿主，而不是未知选项或静默 SKIP。
- [ ] 有宿主且强制：`npm run test:host -- --require-host --host "$DSH_ROOT"` 与普通显式宿主模式一致地运行并给出真实结论。
- [ ] [test/task-ledger.test.mjs](../test/task-ledger.test.mjs) 和现有宿主探针回归通过；不再出现以旧单文件读取结果代替 per-record 证据的断言。

```sh
npm run test:host -- --host "$DSH_ROOT"
env -u DSH_HOST_ROOT npm run test:host -- --require-host   # 加开关后应为非零
npm run test:host -- --require-host --host "$DSH_ROOT"     # 加开关后应实际运行
```

### P0-2 账本 single→per-record 真实迁移与回滚

**现状与证据**

- [lib/task-ledger.js](../lib/task-ledger.js) 继续使用同名、同版本的 `per-record` 布局，并依赖宿主在后端树仍不存在时把旧的单文件 `<domain>.json` 引导到新树。短的安全 `taskId` 继续用原键；含 `/`、`:`、Unicode 或过长的 id 走确定性的 `t_<sha256>` 键，记录内保留原 `taskId`。文件开头已注明：旧单文件里以不安全原始 id 保存的行，仅靠新哈希键无法找到，需要宿主侧迁移或兼容读取；安全 id 若恰与另一任务的 `t_<sha256>` 冲突则失败关闭。
- [test/task-ledger.test.mjs](../test/task-ledger.test.mjs) 的存储 fixture 自述只模拟记录 map，不模拟宿主单文件 bootstrap 或真实磁盘文件命名；因此现有迁移、重启和清理单测不能证明这次布局切换。
- 当前没有可复查的旧数据备份/计数校验/回滚演练记录，也没有真实 profile 路由到非 JSON 后端时的写放大测量。上面 P0-1 已指出账本探针仍按旧整文件路径读盘，这一点必须先消解。

**不做的后果**：旧任务计数、pending 判断或完成结果在迁移中丢失，可能重复判断/重复派发；哈希键与安全原始键冲突可能报错；一旦新布局异常，没有经验证的旧文件回滚路径；per-record 是否真的降低写放大也仍是假设。

**具体行动清单**

- [ ] 准备脱敏且可重复的旧格式样本：至少覆盖普通安全 id、含 `/`、`:`、Unicode、超过 200 字符的 id；状态覆盖 pending judgement、done/failed judgement、活跃 attempt、unreconciled 与终态；记录总数、每题尝试数和关键字段。不要将用户真实数据提交为 fixture。
- [ ] 在隔离真实 profile 中先备份旧单文件并核对行/记录计数，再用当前版本启动宿主。核对新树出现、安全 id 保持旧键、非安全 id 被迁移到哈希键或得到明确的兼容读取、每条记录的原始 `taskId`/judgement/attemptSeq/最新状态均保留；重复打开不重复迁移。为冲突键保留失败关闭与诊断，不静默覆盖。
- [ ] 若宿主不迁移不安全旧键，补兼容读取或导出/迁移路径；明确处理旧行不可发现的情况，禁止把“找不到”当成“没有任务”再判断/派发。
- [ ] 编写并演练回滚：停止宿主，保留迁移后目录作为取证，恢复旧备份，让旧版本读回并核对计数/结果，再次升级确认幂等。把操作步骤、不可逆点和备份位置规范写入运行文档。
- [ ] 用宿主可用的真实非 JSON 后端 profile 测量：同一批记录的 judge/begin/observe/清理各产生多少次写、多少文件/字节、是否随账本全量大小增长。若宿主无此能力，记录版本、错误与阻塞，明确标未验证，不得拿 JSON 后端结果替代。
- [ ] 把上述场景纳入现有 [scripts/probe-ledger.mjs](../scripts/probe-ledger.mjs) 的隔离真实宿主路径及账本回归测试，报告包含迁移前后计数和具体失败类别。

**验收标准 / 测试命令**

- [ ] `node --test test/task-ledger.test.mjs` 通过；新增的迁移/回滚/冲突用例有可复现的失败基线或宿主证据说明。
- [ ] 真实宿主探针报告：迁移前后任务总数一致；所有指定状态与关键字段一致；不存在静默丢行；重复启动无重复写入或二次判断；回滚后旧版本可读且计数一致。
- [ ] 非 JSON 后端有实际写入次数/字节数记录，或标为有据可查的阻塞；不得用假设充当结果。
- [ ] `npm run test:host -- --host "$DSH_ROOT"` 连同 P0-1 的强制门禁通过。

### P0-3 生命周期残余保守边界、未启动确认与精确 run 测试

**现状与证据**

- [lib/child-lifecycle.js](../lib/child-lifecycle.js) 的 `startObservationAfterRejection()` 只等待一次 `setTimeout(…, 0)` + `setImmediate` 的轮次；源码注释明确说明它只能捕捉已排队的近同步晚到 `subagent/start`，**不是未来不会启动的证明**。因此未确认 dispose 时保留锁是保守的，但不能把“等一轮后没看到”当成安全释放依据。
- [lib/dispatcher.js](../lib/dispatcher.js) 与 [lib/council.js](../lib/council.js) 在 child-id mismatch 且停止未确认时，记录实际 `childId` 的 unreconciled，同时用**预留的** `childId` 建 `createRetainedChildWatch`/保留 claim 与任务、作用域锁。若宿主实际启动的是另一个 `actualChildId`，它的 end 事件不匹配 watcher 的预留 id，锁可能一直保留到 dispatcher/council `dispose()`。
- [test/child-lifecycle.test.mjs](../test/child-lifecycle.test.mjs) 与 [test/dispatcher.test.mjs](../test/dispatcher.test.mjs) 已覆盖一轮后的晚到 start、未确认 mismatch 保留预留 claim/锁到 dispose；[test/council-execution.test.mjs](../test/council-execution.test.mjs) 也覆盖拒绝后的晚到 start 的保留。仍需跨多个 timer tick/真实异步 seam，以及 mismatch 后精确 `runId` 的隔离测试，防止测试仅证明某个同步分支。

**不做的后果**：把一轮事件循环误当强确认会导致过早释放并重复派发；反向过保守则 scope/任务长期不可用。缺少 mismatch 的精确 run 测试可能让错误的 end 误释放，也可能让真实停止永远得不到确认，用户无从判断如何恢复。

**具体行动清单**

- [ ] 保持默认保守：没有宿主明确的“未启动/已停止”确认时，不按单轮事件循环、超时或猜测释放锁、finish claim 或启动 fallback。
- [ ] 与宿主确认可用的未启动确认/停止确认契约（含错误、取消和 dispose 的异步完成语义），并将其映射为可释放证据。若宿主不能提供，再评估显式启用、可配置的对账/租约协议；租约到期本身不得授权再次派发，至少要能确认原调用绝不会再启动/结束，且默认仍失败关闭。
- [ ] 完善失败诊断与操作文档：结果/日志区分预留 id、宿主实际 child id、相关 runId、`causeCode`、`reason`、锁与 claim 的保留原因、唯一可释放条件、建议的只读核查步骤和禁止的重复派发操作；不得泄漏 prompt、路径或原始错误文本。
- [ ] 先写失败或缺口测试：三种以上调度/微任务/计时器延迟的迟到 start；真实 Promise/异步 dispose seam；确认 mismatch 后，错误 runId、错误 parent、只有预留 id 的孤立 end、只看到实际 id 的 end 都不能释放；只有预留 child+parent+已观察 start 的同一 runId 的 end 或显式 dispose 才释放；全程不得 fallback。覆盖 dispatcher 与 council 必要的对照路径。
- [ ] 在契约测试保护下再评估 watcher 是否需要精确跟踪宿主返回的实际 child id；若不改，明确写出“预留 id 保留到 dispose”的限制，不得默默扩大释放条件。

**验收标准 / 测试命令**

- [ ] 新增的多 tick、异步 seam、mismatch 精确 run 用例在旧行为下能证明缺口，修后通过；不存在的匹配事件绝不释放，匹配事件或 dispose 后锁/claim 确实清除。
- [ ] 诊断能定位“保留的是哪个 id、等什么、如何人工释放”；操作文档步骤经过演练。
- [ ] 真实宿主 P0-1 中的取消/未确认路径有实际结果；无宿主时保持“未验证”，不能以本地模拟代替。

```sh
node --test test/child-lifecycle.test.mjs test/dispatcher.test.mjs test/council-execution.test.mjs test/council.test.mjs
```

## P1：下一迭代高收益

### P1-4 全局 disabled 时显式会话选档的 `manualStopped` 顺序边界

**现状与证据**

- [lib/main-effort.js](../lib/main-effort.js) 的 `handleSessionSettings()` 在 `next.enabled === false` 时先 `drainHeldForDisable()` 并返回；清除 `manualStopped` 与 `stoppedKey` 的代码在其后。会话存储的发布值是合并全局后的 `{ enabled, mainEffort }`（见 [lib/session-settings.js](../lib/session-settings.js)），所以全局关闭时显式会话选档会先命中禁用分支，人工接管标记可能保留。
- 结果是用户执行“全局 disabled → 显式会话选档 → 重新 enable”后，仍沿用旧的 `manualStopped`，自动选档不恢复；这不是用户最后一次选档优先的预期语义。现有 [test/main-effort.test.mjs](../test/main-effort.test.mjs) 的恢复/会话选档测试没有锁定这个顺序。

**不做的后果**：用户以为已重新选择会话档位并恢复自动模式，实际主会话仍永久被手动接管，Auto 不再工作且很难排查。

**具体行动清单**

- [ ] 先在 [test/main-effort.test.mjs](../test/main-effort.test.mjs) 写失败回归：模拟手动接管导致 stopped → 全局 `enabled: false` → 对该会话显式选择 `mainEffort` → 全局 `enabled: true`，收到的下一条可处理消息应重新进入自动判断并选中最新配置；同时断言禁用期间不立即选档、挂起消息不丢。
- [ ] 修复顺序与意图判定：显式会话选档表达用户重新选择，应在禁用分支提前返回前（或通过可区分的写入意图）清除该会话的 `manualStopped`/`stoppedKey`；同时保留禁用路径的 drain，不能因全局关闭丢掉选档意图。全局配置或参数变化本身不得清除接管；不要只靠合并后的 enabled 字段猜意图。
- [ ] 补保护：全局 `enabled=false` 本身不应意外清掉接管；会话选档与显式 enable 只影响该会话，且显式 enable 仍按既有语义清除接管并恢复 dynamic；已挂起消息在恢复后只决定一次，旧结果不能回写。

**验收标准 / 测试命令**

- [ ] 先红后绿的回归覆盖 disabled→select→re-enable；加入保留既有 takeover 与 held-message 的对照用例。
- [ ] `node --test test/main-effort.test.mjs test/session-settings.test.mjs` 通过；相关既有 client API 测试不回归。

### P1-5 用量报告性能与取消传播

**现状与证据**

- [lib/usage.js](../lib/usage.js) 的逐后代遍历是串行队列：每个候选 `await peekHeader(item.id)` 再 `await loadMember(item.id)`，100+ 后代无法利用有界并发。
- `withLock()` 在已有锁尾上 `await previous` 后才 `throwIfAborted(signal)`，排队者不监听 abort；根报告与单会话的串行锁被占时，取消不能及时生效。冷读取的 `queryService.readSession(id)` 没有传 signal，之后才检查 abort；`observeSession` 路径已传。
- 无 `stat` 服务的兼容回退里，`buildHeaderMap()` 列出全部 header，`enqueueHeaderChildren(parentId)` 每加入一个父会话都遍历全部 header，最坏 O(会话数×头记录数)。正常 rc.4 `stat` 路径也仍受串行和锁等待问题影响。
- [test/usage.test.mjs](../test/usage.test.mjs) 有 470+402=872、`listDescendants` 避免全库枚举等语义测试；[test/usage-incremental.test.mjs](../test/usage-incremental.test.mjs) 有读取中 abort 不前进光标。缺少 100+ 后代的 P50/P95 与调用数基线，也缺少排队等待时取消、`readSession` 信号传递的覆盖。

**必须保持的语义**：增量 `nextSeq` 与 `refresh`、确认冷会话 15 秒缓存、只读且受信任 header 的 `origin === 'subagent'`/`parentSession` 校验、附属于该根的真实后代归属、议会席位、判断与模型/Agent 分组不重复计数、872 总额、failed/aborted 读取不推进游标或污染 totals、缓存上限、敏感文本不进入报告。

**不做的后果**：大量子代理时页面用量加载慢且串行 I/O 压满；切换页面/取消后锁仍被排队请求占用，旧读取晚到还可能干扰后续刷新；回退路径随会话和头记录数乘方变慢。

**具体行动清单**

- [ ] 先建立可复现基准：100+ 后代的真实 tracker 调用序列，记录调用次数（`stat`、`listSessions`、`readSession`、`readEvents`）及分位数 P50/P95（固定迭代、预热、记录环境与样本数）；保留当前语义的黄金对照。不要把 `test:perf` 当前仅测配置读取当成用量性能结果。
- [ ] 对独立 header 检查/读取引入有界并发（或宿主批量 stat），限制同时在飞数量；汇总顺序确定，仍按单会话锁串行读写与 commit，不提前提交未验证会话。
- [ ] 让锁排队可取消：等待 `previous` 与 abort 竞速并移除监听、清理 gate，取消后不得留在锁尾阻塞后续请求；回归下一个正常报告能立刻成功。
- [ ] 对支持选项的宿主把 `signal` 传入 `readSession`；对不响应的宿主调用，取消后不再等待并丢弃迟到结果，绝不提交其状态。检查 `stat`/列表/ live read 所有等待点的同一约束。
- [ ] 把回退 header 按父会话建索引，让 `enqueueHeaderChildren()` 只访问该父的孩子，去掉每个父的整表扫描；仅在原有兼容条件下构建。争取使用宿主批量接口，保留 `listDescendants` 快路径，不额外全库枚举。
- [ ] 增加回归：100+ 后代及更深嵌套、冷/热与回退路径、排队取消、读取中取消、迟到响应、并发刷新、部分失败不污染游标，并断言调用数随后代线性而非二次增长。

**验收标准 / 测试命令**

- [ ] `node --test test/usage.test.mjs test/usage-incremental.test.mjs test/usage-council.test.mjs test/usage-api.test.mjs` 全过，872、归属、增量、缓存语义无变化。
- [ ] 基准记录 100+ 后代的前后 P50/P95 和所有相关调用次数；并发有上限，兼容回退的 header/stat 调用不呈会话数×头记录数增长，P95 相对记录基线改善（数值与机器写入交付记录，不在这里虚构）。
- [ ] 排队中 abort 的 Promise 在锁前持有者未释放时也能结束，且无未处理拒绝、无锁泄漏；`readSession` 传入 signal；迟到的成功结果不改变 totals/nextSeq。

### P1-6 终态账本清理的可靠重试与可观测性

**现状与证据**

- [lib/task-ledger.js](../lib/task-ledger.js) 的 `runRetention()` 只在 `maxRetainedTasks` 溢出后按串行队列删除最老终态记录；删除前在同 task 串行链中重新读取并检查资格与 begin guard。瞬时 `delete` 失败只保留队列项且该轮停止，[test/task-ledger.test.mjs](../test/task-ledger.test.mjs) 已验证下一次账本操作到来时会重试，且不破坏主结果。
- `retainCompleted()` 只在打开、以及成功的 judge/begin/observe 等账本操作路径触发；没有后台重试/显式唤醒机制，也没有已排队、已重试、删除失败数等可观测计数。流量停下来的话，磁盘上的已终态旧记录会继续超过上限。
- 不能为清理而破坏安全性：活跃、unreconciled、pending judgement、同进程可重试失败、持有 begin guard 或读取失败的记录都不能删；普通瞬时删除失败也不能把成功的 judge/observe 变成失败或把整个账本误标不可用。

**不做的后果**：瞬时文件锁/IO 错误后账本长期膨胀，且无法从指标知道积压；用户停止使用后也不会自愈，下一次修复写入可能仍然先撞上清理失败。

**具体行动清单**

- [ ] 评估并选定一种有界的重试触发：带退避的后台清理（随 ledger.close 清理定时器），或可显式唤醒的维护队列；使失败项无需新的主业务写入也能达到上限内。若最终决定只做下次账本操作重试，必须写明产品/实现决定，并至少提供可观测的积压计数与人工唤醒途径。
- [ ] 增加不含敏感文本的计数/诊断（候选、等待重试、近次失败类别、成功删除），不得记录原路径、taskId 原文、prompt 或异常原文。避免每次失败都重复刷日志。
- [ ] 保持删除前的 fresh read、同 task 串行、begin guard 与资格复核；对 unknown-state/closed 保持保守终止，不把普通瞬态失败升级为永久清空队列；遵守关闭/注销生命周期，停掉定时器并忽略迟到结果。
- [ ] 用 fake timer/延迟 delete 测：失败→不打断主结果→按退避成功；清理等待期间同 task 启动新 attempt 必须受保护；pending/unreconciled/可重试失败不被删；close 取消重试且无悬挂句柄/未处理拒绝；计数准确。

**验收标准 / 测试命令**

- [ ] `node --test test/task-ledger.test.mjs` 通过；新增失败重试、并发开始新 attempt、关闭、计数用例。
- [ ] 在选定的触发方式下，无需新的 judge/observe/begin 也能在有限重试内删除符合条件的旧终态记录；主结果在所有失败路径上保持不变。
- [ ] 至少一种可读的积压/失败计数可在测试中稳定断言；不会误删任何受保护记录。

## P2：质量与扩展性

### P2-7 公共 guards/errors/abort 去重与 reason 码单一来源

**现状与证据**

- 同一概念在多处各写一份：`isPlainObject` 散布于 [lib/dispatcher.js](../lib/dispatcher.js)、[lib/council.js](../lib/council.js)、[lib/task-registry.js](../lib/task-registry.js)、[lib/roles.js](../lib/roles.js)、[lib/session-settings.js](../lib/session-settings.js)、[lib/auto.js](../lib/auto.js)、[lib/normalize-config.js](../lib/normalize-config.js) 等；`isNonEmptyString`、`errorCode`、`errorMessage`、`failedResult`、`linkSignal`、`abortInfo` 在 dispatcher 与 council 等文件各有副本。
- 这些副本并非语义一致，不能直接合并：session-settings 的 `isPlainObject` 拒绝非普通原型，其他副本只看 object/非数组；role/registry 的 `isNonEmptyString` 会 trim，dispatcher/council 不会；[lib/effort.js](../lib/effort.js) 的 `errorMessage` 会加错误码前缀，dispatcher/council 不会；两处 `linkSignal` 的默认 abort code 分别为 `DISPATCH_ABORTED` 与 `COUNCIL_ABORTED`。
- reason/码表多源： [lib/progress.js](../lib/progress.js) 的 `SAFE_REASON_CODES` 是一份手工允许表；dispatcher 另有 `GATE_FAILURES`、`ROUTE_FAILURE_REASONS` 与大量字面量，council 也直接写短 reason；账本另有自己的 reason 正则/验证。新增或改码容易只更新一侧。

**不做的后果**：修一个 guard 会悄悄改变另一条调用链的安全边界；错误信息和 abort 分类漂移；进度快照丢弃新 reason 或放行不该出现的码，诊断不一致。

**具体行动清单**

- [ ] 先给每个有差异的 helper 写语义契约测试：null/数组/类实例、对象/函数、空串与纯空白、抛出的非 Error 值、空 message、缺失或异常 `signal.reason`、默认 abort code、监听器只注册/移除一次。测试加入各自现有归属测试文件。
- [ ] 只抽取语义确实相同的实现到单一内部共享模块；公共导出与返回对象形状不变。对故意不同的语义用明确命名或显式选项保留（普通对象校验、trim 规则、errorMessage 前缀、DISPATCH/COUNCIL 默认码），不得为了去重统一成较弱检查。
- [ ] 为短 reason 与操作码建单一来源，供产生者、进度快照允许表、分派/议会结果和账本校验共同使用；保留对外已有码与大小写，不改文案。
- [ ] 增加码表对账测试：枚举现有生成表/返回码，确认全部被允许表接纳，拒绝表外原始文本；每新增码必须先改单一来源。

**验收标准 / 测试命令**

- [ ] 去重前后语义契约与结果完全一致；新增测试能证明每个故意差异仍被保留。
- [ ] 每个概念只有一个实现来源（或一个显式参数化来源）；reason 允许表与生成者的对账测试通过，不再靠拷表维护。
- [ ] `npm test` 全过；无公共 API、错误码或输出形状变化。

### P2-8 完整子代理执行状态机抽取（小步，禁止整包重写）

**现状与证据**

- 目前只在 [lib/child-lifecycle.js](../lib/child-lifecycle.js) 共享了部分内容：`startObservationAfterRejection`、`createRetainedChildWatch`、`inspectActivationHandle`、`verifyChildTerminalEvidence`、`awaitActivation`、`stopActivation`/`discardActivation` 等。
- 完整执行流程仍分别在 [lib/dispatcher.js](../lib/dispatcher.js) 与 [lib/council.js](../lib/council.js) 各自实现：预检/选档与错误分类、claim/ledger observe 顺序、invalid activation、child-id mismatch、取消确认、拒绝/异常/完成分支、保留 watcher 的释放条件与结果组装。两边已经出现需要对照的同构分支。
- P0-3 与 P1-4 仍在改变边界语义，[test/council-execution.test.mjs](../test/council-execution.test.mjs)、[test/council-main-counterexamples.test.mjs](../test/council-main-counterexamples.test.mjs) 等虽有丰富场景，但缺少以同一输入比较两条路径的显式行为契约。

**不做的后果**：同一生命周期漏洞要在两套代码和两组测试里各修一次；顺序或释放条件逐渐分叉，议会路径可能绕过已修好的 dispatcher 保护。一次性重写则会同时引入正确性与可审阅性风险。

**具体行动清单**

- [ ] 先补双边契约测试：对拒绝后晚到 start、无效 handle、确认/未确认 mismatch、确认/未确认取消、result 拒绝、缺 stopReason、ledger 拒绝、claim 清理等场景列期望矩阵；标明 dispatcher 与 council 哪些结果差异是合理产品差异。
- [ ] 映射重复决策点及副作用顺序（claim、ledger 写入、start/stop、释放），据此选一个最小同构分支；不要先设计一个大而全框架。
- [ ] 每次只抽一个决策/小段，保持 dispatcher/council 的公开参数、返回形状、code/reason、事件与日志语义不变；同时跑两边测试后再抽下一段。无法共享的边界用显式适配器隔离，不强行统一文案。
- [ ] 在 P0-3 宿主协议与 P1-4 行为稳定前不冻结共享状态机；P2-7 的 guard/错误分类先稳定，避免迁移中混入语义变更。

**验收标准 / 测试命令**

- [ ] 双边契约矩阵通过；抽取不改变任何对外结果、副作用顺序或持久化状态。
- [ ] 被抽取的路径在两份实现中只有一个决策来源；保留的差异有测试或注释说明。
- [ ] `node --test test/child-lifecycle.test.mjs test/dispatcher.test.mjs test/council.test.mjs test/council-execution.test.mjs test/council-main-counterexamples.test.mjs` 与 `npm test` 全过，且变更可按小提交审阅。

### P2-9 pending judgement 的恢复策略

**现状与证据**

- [lib/task-ledger.js](../lib/task-ledger.js) 在调用判断回调前先持久化 `judgement: { status: 'pending', ... }`；重启后读到 pending 只返回 `{ ok: false, reason: 'judge-pending' }`，不会再次调用回调。它也不能成为终态清理候选。
- [test/task-ledger.test.mjs](../test/task-ledger.test.mjs) 明确验证“上一进程遗留的 pending 永不重新判断”及结果写入瞬时失败时保持 pending。也就是说当前是故意的永久保守占用：安全优先，代价是异常中断后该 taskId 的预算永远无法恢复。

**不做的后果**：不少崩溃/关闭留下 pending 后，人工没有诊断或复位路径，任务持续无法自动选档并积累记录；若没有约束地加 TTL/租约，又可能在模型调用实际已发生后再次调用，造成重复花费或两次结论不一致。

**具体行动清单**

- [ ] 先做产品/安全决定并写入文档：默认是否永久保守占用。若保持现状，在 README/运维说明清楚写出影响、`judge-pending` 含义、计数/诊断和人工处置边界，不能偷偷自动清理。
- [ ] 评估 lease/TTL/代际标签时必须保留最坏情况保证：回调已经开始但持久化完成未知时，到期不得直接换来第二次模型调用；只有宿主可证明未启动/未执行，或存在明确的幂等边界时才允许重试。任何更新用 generation/CAS 防止旧回调覆盖新 Claim。
- [ ] 若引入恢复，先加崩溃点测试：回调前、回调中、回调已返回但结果写入前、旧 lease 回调迟到；断言最多一次实际模型调用、过期代际不能提交、重启可解释且无重复花费。若保持现状，则补观测/诊断与文档测试，明确 `judge-pending` 不会自动恢复。

**验收标准 / 测试命令**

- [ ] 有明确决定记录：保持策略的文档与诊断，或恢复协议的失败模型/代际测试。
- [ ] 任何路径都不得仅因经过时间而在不确定前次调用结果时再次调用模型；重启后可观察 pending 的占用及原因。
- [ ] `node --test test/task-ledger.test.mjs` 通过，既有的至多一次保证不回归。

### P2-10 ProgressDock 空 items 轮询（已移除，历史）

> **已移除，仅历史记录**：`d5cac98` 移除了客户端 `ProgressDock`、`conversation.input.dock` 注册及进度轮询，相应假时钟轮询测试一并删除。以下保留的是移除前的问题与方案，不再是当前实现、待办或测试证据。当前客户端不挂载进度 dock、不轮询进度接口，也不再显示 `queued`/`delivered` 等回执 UI；只读后端诊断接口 `/api/dsh-auto-slim/progress` 仍保留，委派消息和结算通知在宿主会话历史中查看，Token 用量页仍按需读取并手动刷新。

**历史现状与证据（移除前）**

- 当时的 [client.js](../client.js) 中，`ProgressDock` 以 `interval = 1800` 轮询进度接口。成功响应后，只要父会话 `running` 或任一项仍是 live，就再次定时读取，即使 `items` 为空。因此主会话长轮次且当前没有委派时，也会每 1.8 秒发一次无收益请求。
- 同时有隐藏页停止、`focus`/`visibilitychange` 唤醒、请求超时/退避、卸载清理与旧响应丢弃；当时的 [test/client.test.mjs](../test/client.test.mjs) 明确要求父会话开始时即使没有当前 item 也要刷新，以保证后来出现的真实委派能被显示。这是当时不能简单删掉轮询的原因。

**历史不做的后果（移除前评估）**：长时间运行时持续制造无意义请求和界面调度；若只是删定时器，又会漏掉在空列表之后才开始的真实委派，进度与未核对状态不再出现。实际处理为整体移除 dock，改由宿主会话历史呈现委派和结算，未继续实施下面的轮询方案。

**历史行动清单（未实施，不再执行）**

- 设计“首次确认空后停止常规 1.8 秒轮询”的唤醒来源：评估宿主是否提供父会话级的委派/进度失效事件，或复用已有会话状态变化；没有事件时必须保留有界兜底或要求 focus/visibility，不能假定下一次一定有人操作。
- 方案需要区分：首次请求中、确认空结果、已有 live/未决项、仅父 running、隐藏页、卸载。确认空后停止快轮询，但委派出现/恢复可见/获得焦点/宿主失效信号能立即唤醒；旧 epoch/旧请求响应不能污染新状态。
- 更新 [test/client.test.mjs](../test/client.test.mjs) 的假时钟测试：running+空 items 首次响应后不再每 1.8 秒请求；隐藏页与卸载归零；唤醒后能拉到随后真实委派的 item；非空 live 状态仍继续更新；错误/超时不留下陈旧 Running。

**历史验收标准 / 测试命令（不再适用）**

- `node --test test/client.test.mjs` 通过；新增测试能证明静止空轮次在确认后没有周期请求，且模拟晚到委派能被显示。
- 没有用“永不轮询”换掉漏报；所有唤醒/取消/卸载路径都释放 timer 和 AbortController。

### P2-11 `client.js` 拆分与字段级编辑性能

**现状与证据**

- [client.js](../client.js) 单文件混合中英文文案、内联 CSS、设置控制器、HTTP 请求和多组 React 组件，职责与变更频率耦合。
- `copy = JSON.parse(JSON.stringify(value))` 用于整份草稿；每次 `edit()` 都全量深拷贝 `draft ?? base`，随后对整份配置做 `JSON.stringify(base) === JSON.stringify(next)`；`operations()` 又对每个顶层字段和 schemes 中每个角色做 stringify 比较并复制变化字段。字段越多、输入越频繁，编辑成本越高。
- 这条路径还带着必须保留的细节：旧配置的默认值投影、旧 `auto.taskCard` 省略语义、`externalToolPolicies` 清理、预设复制、未知字段保留、冲突/saving 时禁止编辑、保存成功/失败通知。[test/client.test.mjs](../test/client.test.mjs) 已有这些行为的广泛覆盖。

**不做的后果**：配置/方案增多时每次按键都复制和序列化整份状态，界面卡顿；单文件继续膨胀，任何小改动都难以独立测试或审阅，当时也与 P2-10 的轮询逻辑互相牵连（该 dock 已在 `d5cac98` 移除）。

**具体行动清单**

- [ ] 先运行并扩充客户端行为契约（现有客户端测试夹具）：编辑发出的 operations、未知字段、旧默认字段/省略规则、冲突、保存/丢弃、预设复制、非普通值拒绝。先锁行为，再做结构迁移。
- [ ] 按职责渐进拆出文案、样式、HTTP、React 视图与控制器；每一步保持 `client.js` 的公开注入/入口和宿主加载方式不变，确认当前宿主构建/加载链后只移动一个边界，避免一次性大搬迁。
- [ ] 用基础快照 + 字段级 dirty 路径（或等价结构共享）替代整份草稿深拷贝：编辑只更新被改叶子与必要父路径；只序列化/复制 dirty 字段用于 operations，比较不再 stringify 全量配置。保留默认值投影和未知字段，不要过早把任意未改字段物化。
- [ ] 加合成大配置的性能回归（多个 schemes、全部 specialist、快速连续编辑），记录编辑 P50/P95、深拷贝/stringify 调用次数和 operations 大小；正确性测试优先，性能数字前后都要实测，不设无依据的绝对毫秒门槛。

**验收标准 / 测试命令**

- [ ] `node --test test/client.test.mjs` 与 `npm test` 通过；所有保存 payload 与既有语义一致。
- [ ] 拆出的模块各自有清晰职责，入口契约不变；一次编辑的复制/序列化成本随被改字段而不是整份配置增长，并有基线对比记录。
- [ ] P2-10 的 ProgressDock 及其唤醒/停止测试已随 `d5cac98` 移除，不再要求这些行为；拆分后不重新引入进度 dock 轮询，保留 Token 用量、设置与模型测试等现有客户端行为。

## P3：卫生清理

### P3-12 仓库/文档卫生与 `test:host` 强制模式 CI 文档

**现状与证据**

- 当前工作树有未跟踪杂项：`%SystemDrive%/`（包含被误复制/生成的系统缓存文件）、`undefined/temp/` 诊断脚本、`scripts/probe-ptc.mjs`，以及 `alpha.3-review-handoff.md`、`dsh-slim-design.md`、`oh-my-dsh-slim-and-auto-local-analysis.md` 草稿/旧研究。它们都不应随本次修复直接提交。注意 `scripts/probe-ptc.mjs` 被 `scripts/smoke-host.mjs` 导入，必须结合 P0-1 确认用途，不能静默删掉后让宿主路径断裂。
- [package.json](../package.json) 的 `description` 仍以 “P0.5 observation, config snapshot, and route protection” 描述当前已远超该范围的插件；[index.js](../index.js) 顶部注释仍称 observation-only、不注册工具、不接管路由，与当前实现不符。
- [alpha.3-review-handoff.md](../alpha.3-review-handoff.md) 顶部是“状态：待处理”，快照仍是 alpha.2/alpha.3 时期；`dsh-slim-design.md` 的目标宿主仍是 rc.3 且声明不代表已实现；`oh-my-dsh-slim-and-auto-local-analysis.md` 基于 alpha.4。它们有历史价值，但不是当前状态来源。
- [README.md](../README.md) 的验证小节已有宿主命令与 SKIP 说明，但还没有强制模式/CI 示例，也尚未把 P0 的真实宿主、迁移回滚与未确认生命周期限制写清；[scripts/run-host-test.mjs](../scripts/run-host-test.mjs) 头部同样只描述了旧的默认 SKIP 行为。

**不做的后果**：磁盘杂项或临时探针被无意提交；接手者从过时说明误判当前能力；CI 仍把无宿主 SKIP 当通过；回滚、未确认锁与迁移风险没有可执行说明。

**具体行动清单**

- [ ] 先逐项确认来源和保留价值：`%SystemDrive%/` 与 `undefined/` 是误生成的诊断产物时不提交，用可恢复方式归档/移入回收站并查清生成原因；临时探针与草稿同样不提交，经确认后归档清理。不要对来源不明路径做宽泛删除。
- [ ] 将 P0 的 `--require-host` 行为写进 [README.md](../README.md) 与脚本头部，并给出 CI 示例：CI 必须传宿主或配置 `DSH_HOST_ROOT` 并启用强制模式；无宿主、空值或无效宿主必须失败，输出里不打印凭据或绝对敏感路径。同步写明无宿主 PR/外部环境不运行真实宿主门禁、也不视为通过，以及真实宿主签收记录应保存哪里。
- [ ] 修订 `package.json` 的 description 与 [index.js](../index.js) 的入口注释，准确描述现状，使用词与已验证的能力一致，不把待验收项写成已有保证。
- [ ] 给旧 handoff 顶部标注“已被 2026-12-24 基线/本文取代，仅历史参考”，注明当前基线 `c0f227a` 与未验证项；旧设计/研究若保留，标明历史日期与不再代表当前实现。若决定归档，保留可检索来源。
- [ ] 将 P0 的已知限制与已得结论回填 README 的宿主验收/回滚小节；若某项仍缺证据，明确写未验证而不是删除限制。补 CI 后跑一次强制模式失败/成功路径。

**验收标准 / 测试命令**

- [ ] `git status --short` 不再出现 `%SystemDrive%/`、`undefined/`、未确认的临时 probe 或草稿；保留的历史文档有明确状态与去向，且不冒充当前规范。
- [ ] `git diff --check` 通过；README 的 CI 示例能按字面执行：无宿主强制模式非零，有宿主强制模式真实运行；`node --test test/package.test.mjs` 与 `npm test` 不回归。
- [ ] package description、入口注释、README 与当前已验收能力一致；P0 未验证项没有被卫生清理变成“已通过”。

## 建议执行顺序与里程碑

| 里程碑 | 包含项 | 退出条件 |
|---|---|---|
| **A：真实宿主与迁移** | P0-1 → P0-2，并与 P0-3 并行确认宿主语义 | 有可复查的真实 rc.4 宿主通过报告；强制模式无宿主必失败；账本迁移/回滚前后计数一致，不安全 id 有处理；账本探针路径正确；非 JSON 写放大有实测或明确阻塞；P0-3 诊断与精确 run 用例落地。未满足则不进入发布候选。 |
| **B：下一迭代正确性与性能** | P1-4 → P1-6（P1-5 先立基线再优化） | disabled→select→re-enable 回归先红后绿；用量 100+ 后代 P50/P95/调用记录与取消测试通过；账本清理自愈/计数按选定方案通过且不误删。 |
| **C：重构与客户端** | P2-7 → P2-8；P2-9 决策并行；P2-11 在行为测试保护下推进（P2-10 的 ProgressDock 已在 `d5cac98` 移除，仅保留历史） | guards/码表去重语义不变；双边状态机契约通过且只共享同构分支；pending 决定与诊断明确；客户端编辑不全量复制/序列化；不重新引入已移除的进度 dock 轮询。 |
| **D：清理与收尾** | P3-12 | 杂项与旧稿去向明确；入口/README/CI 文档准确；最终 `npm test`、强制宿主门禁和文档检查有实际记录。 |

**推荐起步顺序**：先做 P0-1 的强制失败语义与一次真实宿主取证，同时清理探针路径的不一致；接着 P0-2 迁移/回滚和 P0-3 的宿主确认并行。P1-4 是独立正确性小修，可尽早先写红测；P1-5 必须先有 100+ 后代基线；P1-6 在真实账本布局清楚后做。P2 阶段先 P2-7 再 P2-8，P2-9 先做决策，P2-11 在行为测试保护下改（P2-10 的 dock 已在 `d5cac98` 移除，不再实施），最后做 P3。任何一步若发现真实宿主契约不支持假设，记录为未验证/阻塞，不降低门槛。

## 明确不做 / 暂缓

- **不把 scope 当 OS 沙箱**：scope/冲突检查只是插件层的调度与工具策略控制，不宣称文件系统、进程或网络级强制隔离；不能把路径审计当成安全沙箱。
- **不在无用户授权时自动派发修复或升级模型**：议会/子代理的文字不是用户授权；不因提示或分析结果自动改代码、启动修复、切换/升级模型或调用付费模型。
- **本轮不整包重写**：不重写 dispatcher/council/完整状态机、不整包改写 client；只做有测试护栏的小步抽取与修复。
- **暂缓无证据的自动恢复**：没有宿主明确未启动/停止证明时，不自动释放未确认锁、不自动重试 pending judgement、不因租约/TTL 到期重复模型调用。
- **不做来源不明的清理或提交**：`%SystemDrive%/`、`undefined/`、临时 probe、旧草稿先确认来源并归档/回收；不把文件清理与功能修复混成一个未经审阅的大提交。
