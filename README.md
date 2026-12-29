# dsh-auto-slim

[English](README_en.md) · **设计文档：[DESIGN.md](DESIGN.md)**

`dsh-auto-slim 0.1.0` 是面向 **DeepSeek Harness（DSH）`0.3.0` 预发布版本至 `<0.7.0`** 的专家委派（Slim）、议会评审、Auto Level（自动推理强度）与 Token 用量插件。当前为本地研究构建（`private: true`，不在公网 npm 发布），MIT 许可。

## 用途与来源

- **Slim（专家委派）**：以 [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) 的角色分工理念为蓝本、直接派生自 [dsh-opencode-slim 1.1.5](https://github.com/liuliwang/dsh-opencode-slim)（上游谱系还包含 [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode)）的 DSH 版本。它让主模型（Orchestrator）专注规划、权衡、整合与决策，把边界清楚的自包含子任务交给不同专长的子代理，减少主会话上下文膨胀。Slim 不是模型压缩。
- **Auto Level**：为既定目标模型选择推理强度（`reasoningEffort`），只调档位、不换模型；主会话支持每轮、每步或智能动态判断。判断来源可为无额外调用的本地规则或可选判断模型。
- **Token 用量**：按需汇总当前会话及真实子代理会话树的已上报 Token、缓存命中率和模型/角色/强度分布，单独展示 Auto 建议汇总与选档判断/任务便签的 Token 开销和平均耗时；不计算价格。
- **议会评审**：只在用户明确要求时召开，由多个只读席位独立作答，再由独立合成器或主模型核验汇总。

上游与派生说明见 [NOTICE](NOTICE)（本项目未获上游作者背书），许可见 [LICENSE](LICENSE)。完整设计、状态机与精确边界见 **[DESIGN.md](DESIGN.md)**。

## 安装与界面入口

### 安装与隔离

- 声明兼容 **DSH `>=0.3.0-0 <0.7.0-0`**（`0.3.0` 预发布版本起至 `<0.7.0`，不含 0.7 预发布）。请用**独立 profile** 安装试用并备份配置。不要与 `dsh-opencode-slim`、`oh-my-dsh-slim`、`dsh-auto-effort`、`dsh-token-usage` 同时启用，或与其他占用 `slim_auto_orchestrator`、`slim_auto_council`、`pipeline`、`council`/`councillor` 工具名的插件并存；检测到冲突时插件会拒绝挂载相应入口。其他插件单独占用通用 `orchestrator` 名不再使本插件入口关闭；上述新名冲突及已有包/语义冲突照旧。
- Web/自建 profile 使用官方 `dsh plugin`（内部调用 pnpm）。桌面版 `desktop` profile 由桌面应用管理，npm CLI 会拒绝，请用桌面应用内插件管理。执行前确认 `DSH_HOME` 指向目标环境；无全局 `dsh` 时可用 `node <DSH安装目录>/node_modules/@deepseek-ai/dsh/lib/bin.js` 代替。

```sh
# 本地目录 link 安装（开发用，pnpm link 到源码目录）
dsh plugin --profile <profile> add /绝对路径/dsh-auto-slim

# 或离线打包安装（安装的是包副本）
npm pack --offline --ignore-scripts
dsh plugin --profile <profile> add ./dsh-auto-slim-0.1.0.tgz
```

安装器会识别 `dsh.bundle` 并加入组合包列表。安装/更新后优先走 HMR；若提示需重启或未生效，重启目标实例并**刷新浏览器**。仅改源码或打包不会自动更新正在运行的 profile——尤其当它的依赖链接到另一个快照目录时。无启动令牌访问宿主时，HTTP 401 是正常保护。

### 测试配置的模型

在 **设置 → Slim委派 → 通用 → 模型可用性测试** 点击 **测试模型**。测试使用当前草稿：主模型、已启用的专家、已填完整的备选（含停用专家的备选）、已启用议会的启用席位，以及独立合成模式下的合成器。继承项用 DSH 默认模型，不读取当前会话。切换标签不打断测试；编辑草稿或切换方案后不沿用旧结果。

结果表有四列：测试项、模型、响应、平均延迟。测试只验证模型响应与延迟，不再显示或探测 Auto Level 选档，也不调用判断模型。平均延迟为同一配置最多两次成功的模型响应耗时，仅平均成功样本；单次成功时显示单次值及样本数。测试可能产生供应商用量，但不发送会话内容、不保存配置，也不计入会话统计；可取消。

固定模型可单独设置 **温度（0–2）**；留空用供应商默认。专家及备选、议会席位、独立合成器和固定的 Auto Level 判断模型均支持该选项。测试会按所测路由所填的温度发送请求。**代理跟随宿主**：设置页只显示网络由宿主管理，不指定出口，也不强制直连。成员归属、温度和模型测试成功都不能证明代理生效。尚未确认同一模型的并发请求能按成员隔离，或指定代理失败时不会改为直连，因此未开放成员代理。

### 界面入口

| 位置 | 作用 |
| --- | --- |
| **设置 → Slim委派 / Slim Delegation** | **通用**：总开关、当前方案、模型测试，高级工具保留可信只读 MCP 和旧配置本地预览。**专家**：专家优先、委派策略与六个角色。**议会**：席位、合成方式和等待时间。**其他**：`slim_auto_read` 和 Auto-Level。四页共用底栏，保存时如有版本冲突不会覆盖。 |
| **模型菜单 → Auto Slim** | 仅当前会话的开关 `enabled` 与思考等级 `mainEffort`，不写全局配置。开启开关即设为动态 Auto；有 `storageDomain` 时持久化，否则仅进程内存。 |
| **会话历史** | 在宿主会话历史中查看代理间消息、委派工具结果和后台任务结算通知。 |
| **会话 `Token 用量` / `Tokens` 标签页** | Token 总览与分组、议会下钻、Auto-Level 建议汇总、Auto 辅助开销。打开/切会话读一次，之后仅手动刷新。 |

![Slim委派配置界面](docs/slim_auto_delegation.png)

## 插件提供的工具

以下工具由 dsh-auto-slim 自身注册，不包含 `read`/`glob`/`grep`/`web_search` 等宿主工具或 MCP 工具。所有专家子会话、议席和独立合成器均可通过 `slim_auto_feedback` 向本任务经核实的父会话反馈。`slim_auto_read` 是插件自有的本地 Native 包装器，仅经宿主 `tools.execute` 调用 `read`/`grep`；其角色授权与 `read` 相同：根会话、写角色、`explorer`/`oracle`/`observer`、`librarian`、议会席位和独立合成器在 Native 与 PTC 策略面上均获授权，未知角色仍拒绝；普通只读专家、`librarian` 与议席调用它时只接受插件自有定义（含 origin 派生副本），议会独立合成器将其固定为 `owned` 锚点，外来同名全局工具被拒绝且不作锚点。其余工具面向主会话（根会话），不提供给插件子会话。原生调用使用裸工具名，PTC 在 `run_code` 内以 `tools.<name>` 调用；工具可用性可能取决于宿主支持与插件设置。

**在 `run_code` 中批量读取（DSH 0.4.0-rc.1）。** 根会话和保留 PTC 的 `designer`、`fixer` 可在一个程序中顺序调用本步授权的 `tools.read`、`tools.grep`。以下是本仓库根目录可用的 `code`，另填非空 `description`。缺少绑定就不开始，调用被拒就停止，不重试或绕行。

```ts
if (typeof tools.read !== 'function' || typeof tools.grep !== 'function') throw new Error('Missing read or grep')
const files = ['README.md', 'README_en.md']
for (const file_path of files) await tools.read({ file_path, offset: 1, limit: 3 })
await tools.grep({ path: 'lib/slim-auto-read.js', pattern: '^export function createSlimAutoReadTool' })
inspect({ completedCalls: files.length + 1 })
```

程序只报告成功完成的调用数 `3`，不是文件行数、匹配数或结果完整性。内容以宿主允许展示的工具记录为准。`post-execute` 脱敏后，SDK 返回值仍可能保留原始正文、路径或行号。不要打印这些字段，也不要根据未公开的命中补读。只有宿主明确保证最终结果全为文本时，才能将每个未修改的结果单独交给 `inspect` 展示；不能把结果装进数组、复制或挑选字段后再展示。

这不是 `tools.slim_auto_read`：程序直接用宿主工具及其预算，不提供包装器的 `text`、`summary` 或自动补读。正式入口在仅有 `run_code` 的根会话和写子会话中，不向新步骤的 SDK 提供本插件的 `slim_auto_read`。即使经独立注册进入嵌套调用，包装器也无法核验本步的 `read`/`grep` 授权，会在读取前报 `TOOL_CONTEXT_UNAVAILABLE`。本地 Native 直调和非写子会话的过滤合成 Native 根仍可用，不支持远程执行。

`slim_auto_orchestrator`、`slim_auto_council`、`slim_auto_feedback` 使用本插件专属前缀以避免与其他插件撞名；不保留旧名别名，已有脚本、提示词或自定义集成请按新名调用。`/council` 文本前缀保留，仍不是注册的 slash 命令。

| 工具 | 用途 | 关键边界 |
| --- | --- | --- |
| `slim_auto_orchestrator` | 完整/旧版委派入口：追加、续跑、定向取消、串行 `pipeline`、后台等待模式、只读结果取回、反馈确认及旧式调用。 | 新普通任务优先使用 `slim_auto_delegate`。 |
| `slim_auto_delegate` | 新建一个普通专家任务。 | 仅接受 `role`、`prompt` 和可选的 `scope`；写角色必须提供非空范围。 |
| `slim_auto_resume` | 向同一父会话下已核实的空闲子代理发送增量。 | 保留原角色和原范围；运行中的子代理经 `slim_auto_orchestrator` 配合 `childId` 转向（steer）。 |
| `slim_auto_task_status` | 只读查询单个任务或子代理。 | 使用回执的精确 `id` 与可选 `attemptId`；不启动、不重试、不轮询。 |
| `slim_auto_workspace_status` | 只读预检已核实的本地工作区路径、状态与任务占用。 | 可选 `paths`；不接受命令或 `cwd`；不解除 `aggressive` 门控。 |
| `slim_auto_read` | 本地 Native 有界批量搜索与定点读取：请求数、单次读取行数与输出预算可配置；`read` 默认读取 `min(40, slimAutoReadMaxReadLines)` 行，显式 `limit` 上限为 `slimAutoReadMaxReadLines`；`search` 可附带 `context_lines` 0–8（最多 4 个补读窗口，每个最多 40 行）。 | 默认开启，可设 `slimAutoRead: false` 或用设置页开关关闭；角色授权与 `read` 相同：根会话、写角色、`explorer`/`oracle`/`observer`、`librarian`、议席与独立合成器在 Native 与 PTC 策略面上均获授权，未知角色拒绝。只读专家、`librarian` 与议席仅接受插件自有定义（含 origin 派生副本），议会独立合成器仅固定 `owned` 锚点，外来同名全局工具被拒绝/不作锚点。实际调用仅支持本地 Native 直调与过滤后的合成 Native 子根；不接受 `run_code` 内的调用或非本地 `exec.host`。外层结果为 UTF-8 字节受限文本（默认 8 KiB，见下文），内层原生 `read` 仍受宿主 `readLimit` 校验；保留原生 `read`/`grep` 回查，不替代它们。 |
| `slim_auto_council` | 召开议会评审。 | 仅在用户明确要求时召开；原生和 PTC 均返回后台任务 ID。 |
| `slim_auto_feedback` | 所有专家（含只读专家）、议席和独立合成器均可在运行中向本任务经核实的父会话反馈。 | 上报用 `blocker`、`decision_needed` 或 `evidence`；普通专家也可确认收到的 steer。根会话不可用；反馈不能联系其他子代理或替代最终答复。 |

`slim_auto_read` 默认随 auto-slim 开启（`enabled !== false && slimAutoRead !== false`），在活动方案中设 `slimAutoRead: false` 或用「其他」页的开关可撤下；总开关关闭时工具偏好显示为关闭/禁用但保留已存偏好，`slimAutoRead` 关闭时三项预算输入、对齐与 spill 复选框禁用且偏好同样保留；结构化结果在 `text` 外提供 `summary`（`requestCount`、`errorCount`、`unverifiedCount`、`partial`、`complete`），只向模型渲染 `text`，未核实（含过短或改写的短输出）会明确告警并计数，`complete` 仅在无主结果错误、无未核实主结果且无部分/截断告警时为 `true`。

`slim_auto_read` 在每套方案中的默认值与范围：`slimAutoReadMaxRequests` 默认 `4`（整数 1–8，每次调用最多请求数）；`slimAutoReadMaxReadLines` 默认 `80`（整数 1–500，单次 `read` 的 `limit` 上限，省略 `limit` 时默认 `min(40, 该值)`）；`slimAutoReadMaxOutputBytes` 默认 `8192`（整数 1024–65536，外层结果的 UTF-8 字节上限，默认预算下部分结果标题仍写 8 KiB）。`slimAutoReadAlignReadLimit` 默认 `true`：尽力从宿主 `read` 工具可见的 `limit` 参数说明解析 `Defaults to <N>`，找到时把主读取与补读上下文收紧到 `min(请求值, 宿主 readLimit)`（只收紧不放宽）；发现失败或缺少该描述时不改写请求、交由宿主校验；关闭时按配置值原样发送；不依据运行时错误文本重试。`slimAutoReadSpill` 默认 `false`：仅当开启、宿主 `spillStore` 可用、会话/调用 ID 有效且内联输出确因输出预算被截断时，经宿主 `spillStore.saveText` 以工具来源 `slim_auto_read` 保存完整可见报告（仅可见原始结果与补读上下文，绝不含隐藏 canonical 尾部），随后在内联文本追加有界定位/取回提示，总字节数仍不超过 `slimAutoReadMaxOutputBytes`；未开启、输出未超预算或服务不可用时不会保存，存储、会话 ID 或调用 ID 缺失或保存失败静默退回普通内联部分结果，绝不使工具失败。不新增 spill 后端。

## Slim：专家委派指南

### 默认行为与快速开始

默认总开关开、`specialistsFirst` 开、策略 `balanced`；六名专家全启用且都是 **`model: 'inherit'` + `effort: 'default'`**（用主模型、子模型默认强度）；主模型 `mainEffort: 'dynamic'` 且 `auto.mode: 'local'`；议会开启独立合成，启用 `alpha`/`beta`/`gamma` 三席，席位和合成器均为 `inherit`/`inherit`。

**因此默认没有选档判断或任务便签的额外模型调用**：主模型用本地规则调档，专家默认仍用默认强度，议会不请不开。

1. 在设置页按需给角色固定模型或改强度并保存。
2. 对话中说明分工，例如：“用 `explorer` 只读定位登录刷新的调用链”、“让 `fixer` 在 `src/auth/` 内修空值并补测试，报告命令和退出码”、“让 `designer` 修移动端按钮重叠”、“用 `librarian` 查该 API 的引入版本并引用官方文档”。
3. 在会话历史中查看代理间消息和委派结果；需要用量数据时打开 Token 页点“刷新用量”。

### 角色、权限与选模型建议

模型优先级是**选角色和配模型的建议**，插件不会自动按排行榜替你换模型；实际模型由方案的模型来源和备选决定。

| 角色 | 适合任务 | 权限与实际工具 | 模型建议 |
| --- | --- | --- | --- |
| **`explorer`**（探索） | 快速检索、调用链、代码库摸底、长上下文阅读 | **只读**：与普通议员（`councillor-*`）的工具权限相同，见下文“席位与工具” | 速度与成本优先 |
| **`oracle`**（顾问） | 架构取舍、深层根因、风险评审、反复失败的分析（非例行检查） | **只读**：`read`/`glob`/`grep`、`slim_auto_read`（仅插件自有定义）、`slim_auto_feedback`、获准只读 MCP | 能力优先 |
| **`designer`**（设计） | 前端实现、布局/视觉/动效/响应式与交互打磨 | 可写文件、可在宿主授权下运行命令/检查 | 前端/视觉能力优先 |
| **`fixer`**（实现） | 按明确规格做有界修改，**编写/补充并运行测试**，报告精确命令、退出码与跳过项 | 同 `designer`（可写、可跑测试） | 性价比优先，失败再升级 |
| **`observer`**（观察） | 定位面向截图/图表/PDF/OCR | **只读**：同 `oracle`；无 Shell 或附件转发 | 视觉能力优先 |
| **`librarian`**（文献检索） | 官方文档、版本差异、一手示例与可追溯引用 | **只读禁执行**：与普通议员（`councillor-*`）相比，仅多五项检索工具：`web_search`/`web_fetch`/`exa_search`/`exa_fetch`、`platform_search`（由另一插件提供，沿用其授权）。均须宿主提供且允许使用 | 性价比优先 |

- **权限基准**：`explorer`、`oracle`、`observer`、五个议席和独立合成器 `council` 共用同一份静态只读清单，`librarian` 仅多上表五项检索工具。所有只读角色均可使用获准的只读 MCP 和 `slim_auto_feedback`，均无 `git`、写入、Shell、独立 `run_code`、普通消息、横向通信或委派权限。实际可用工具仍须通过宿主授权和来源校验，独立合成器仅可核对已引用的来源。
- **所有只读角色**（含五个议席和独立合成器）均可按需加载宿主提供的任意技能，只信任宿主已核实的 `skill` 工具定义。宿主校验名称、判断可用性并处理加载失败。加载技能不改变宿主、模型或角色权限，不自动放行附带工具、其他 `read_*` 工具、写入、Shell、执行、联网、MCP、消息或委派。读取 Office 文档或 PDF 仍须先加载 `office`。
- **所有普通角色按宿主能力读取媒体与文档**：宿主提供对应工具时可用 `read_image`/`read_audio`（`read_video` 仅在宿主提供时可用）；Office 文档和 PDF 先加载 `skill({name:'office'})`，再用 `document_render`/`document_convert`/`document_recalculate`。只读角色不得覆盖源文件或持久保存临时输出；`designer`/`fixer` 现有写权限不变。

共通规则：

- 子代理**看不到父会话历史**（`inheritContext: true` 拒绝），`prompt` 必须自包含，最终结果以普通答复交付。所有托管子角色均隐藏并禁止定时任务（`schedule_*`）、长期目标、`todo_write`、代理编排与原生消息、`ask_user_question` 和 `present`。插件市场三项与 `plugin_manager` 沿用原权限，不向只读角色开放。
- 所有专家、议席和独立合成器均可通过 `slim_auto_feedback({ kind, message })` 向本任务经核实的父会话中途上报（消息上限 65,536 个 UTF-16 码元）。`blocker`/`decision_needed` 可唤醒父会话；`evidence` 静默入队，不改走唤醒通道。`accepted`/`queued` 只确认发送请求；`delivered` 要有与原接收方和原消息匹配的真实 `user/message` 进入输入，不代表已读、已做或已结算。发送失败或投递不明时不要换路盲目重发。反馈不能发给其他子代理，也不替代最终答复。根会话给普通子代理发消息走 `slim_auto_orchestrator` + `childId`，不用 `send_message`。
- **显式确认收件**：原接收根会话用 `slim_auto_orchestrator({ intent: "ack", messageId })` 确认当前已投递的反馈；收到带确认提示的当前 steer 的普通子代理用 `slim_auto_feedback({ kind: "ack", message: messageId })`。仅传所列字段，`messageId` 用收到的精确值（PTC 用已核实的 `tools` 绑定）。`acknowledged` 只确认收件，不唤醒、不派工、不解除门控，也不证明任务结算。旧尝试、过期、未进入输入或原任务已离线的回执不可用于确认或执行；收到拒绝也不要重发。
- 每角色/席位/合成器可填最多 **8,000 字符**附加提示词，附加在内置规则后，**只给建议、不改权限**；留空用默认，勿写密钥。
- **所有只读角色均可使用获准的只读 MCP**：宿主必须允许，且全局 `externalToolPolicies` 必须明确将服务标为 `read-only`。只读专家还须满足各自的 `externalTools` 限定；议席和独立合成器没有单独选择器，按全局信任与宿主授权核验。保留现有配置和允许列表。服务未受信任、归属不明或授权已撤销时拒绝访问；只读授权不允许写入，也不改变网页检索或写角色权限。**满足上述条件后，本插件放行该服务的全部可无歧义归属的 `mcp__<service>__<tool>` 工具：`mcp__` 后的 bare 部分须恰有一个 `__` 分隔符（重叠位置也计入）、左右两侧均非空，且该服务在 `externalToolPolicies` 中为自有 `'read-only'` 键；缺分隔符、多分隔符、重叠分隔符或空服务名/工具名一律拒绝**，不看 `get_`/`delete_` 前缀——只把整套工具确实只读的服务加入全局可信列表（列表为空则只读角色无 MCP）。

### 模型、强度、备选与方案

- **模型**：`inherit`（派发瞬间的主模型）或固定 `{ provider, model }`。
- **强度独立设置**（模型 `inherit` 时也能改）：`default`（模型默认）、`inherit`（读父会话已解析请求头的有效档位，父当前模型须与请求头一致且子模型支持，否则回子模型默认）、`dynamic`（动态 Auto）、原生 `auto`（仅模型提供时）或目录手动档位。手动档严格复核、不支持即报错不偷降。注意普通角色默认 `default`，议会默认 `inherit`。
- **备选**：最多 3 条（连主选最多 4 个候选），每条有独立 `effort`，可配在 `inherit` 主模型上；完全相同的供应商/模型/强度去重，同模型不同强度算不同备选，空白项解析时跳过。
- **全局方案**：在「通用」新建、复制或切换方案，`default` 不可删除。新建使用出厂值，复制包含当前未保存的修改。切换会保留各方案的草稿；「保存更改」一次提交所有方案及当前选择，「放弃草稿」撤销全部未保存修改。
- **共享与生效范围**：总开关、可信只读 MCP 清单由所有方案共享。专家与委派策略、议会、读取预算、主模型强度和 Auto 随方案切换；已发请求和进行中的会议不改派，也不会重置会话覆盖或手动接管。
- **兼容旧配置**：升级前请备份配置。旧专家方案缺少的字段先继承旧顶层值，再用出厂值。仅打开页面不写入；首次保存实际变更时补齐所有方案，之后只写方案内的工作配置。回退插件时同时恢复备份，旧版本不会读取新增的方案字段。
- **Auto-Level**：`auto.mode` 决定谁判断（默认 `local`），`auto.trigger` 决定主会话何时判断（默认 `adaptive`）。`turn` 沿用入口档位；`step` 每步为下一步评估，使用判断模型会增加等待时间和费用；`adaptive` 每步看本地信号，有变化才重判。首步沿用入口档位，同一步重试不重判，新档位下一步生效。隔离探针在 AgentLoop `0.4.0-rc.1` 主会话验证：宿主在 `agent/pre-step` 前锁定本步档位，`agent.model.select` 只影响下一步及其重试。其他执行者未核实；更换宿主需重验。

**备选安全条件**：预检失败或证明未启动且释放认领的启动拒绝可切换。启动后还须是当前尝试的已核实非取消失败且有 `transient-provider` 证据；分类本身不是重派许可。`fixer`/`designer` 启动后失败还须真实 `start`+`end` 证据且只调用过 `read`/`glob`/`grep`（有写、Shell、MCP 或未知工具即不重派）。取消/`aborted`、投递不明、拒绝访问、状态未核实、台账拒绝/写盘失败、后台模式已确认运行之后都不切换。此外，若已核实的当前子轮由适配器报告 **`AMBIGUOUS_DELIVERY`**（供应商是否已收到请求不确定），**只读和写角色都禁止自动换备选或重放**，返回 `CHILD_ERROR` + `causeCode: 'AMBIGUOUS_DELIVERY'` 与固定核对指引（不回传供应商原始错误，后台结算通知同样只带固定原因与指引）。容量满或失败不转移归属，只有用户明确取消或改派才释放。

### 策略、范围与调用方式

- **多步骤修复的可见清单**：清单只由主会话维护，不下发给子代理。宿主 `todo_write` 可用时，在首次修改或派发修改任务前创建，每核实完成一项就更新；任务账本、目标和委派进度不替代清单。明确要求议会时仍须先召开；后续获准修复前再建清单。

- `specialistsFirst`（默认开）在主会话隐藏原生 `subagent`/`subagent_fork`/`workflow`；若宿主不支持隐藏，插件拒绝注册委派入口 以免混用，设为 `false` 可并存。策略 `conservative` 只派低难度自包含任务、`balanced` 默认委派自包含子任务并并行独立任务，二者都是提示引导；`aggressive` 额外启用每用户轮次门控：本轮首次拿到真实委派的 `completed` 或 `accepted` 前，主会话不能自调写入/补丁别名、Shell、代码执行或原生委派工具（只读查询允许）。`accepted` 当轮即解锁（哪怕子任务后失败），且仍拦不住纯文本直答。
- **派工前只读检查**：主会话可调用 `slim_auto_workspace_status({ paths: ["src/example.js"] })`（PTC 在 `run_code` 内用 `tools.slim_auto_workspace_status`）。它只查询当前经验证的本地工作区，不接收命令或工作目录，不解除 `aggressive` 门控。文件状态与 Auto Slim 在当前进程中可见的任务占用分开报告；空占用不代表没有其他进程或 Shell 在写，未核实或截断也不表示工作树干净。Git 部分仅报告可安全读取的已暂存和未跟踪条目，不运行可能触发 Git 过滤器的未暂存比较；宿主无法完整隔离此读取时（例如 Windows ACL 后端），仍返回可用的路径元数据和任务占用。
- **PTC 与只读角色边界**：积极策略与议会先行是工作流门控，只约束原生工具和经 SDK 调用的工具；确认的 PTC-only 根保留外层 `run_code`，其宿主运行时能力仍由宿主约束。插件自有的 `slim_auto_read` 在所有角色的 Native 与 PTC 策略面上与 `read` 同一角色范围；只读专家、`librarian` 和议会调用它时只接受插件自有定义（含 origin 派生副本），议会独立合成器仅将其固定为 `owned` 锚点，外来同名全局工具不受信任。角色授权不等于 `run_code` 内可调用，实际限制见上文「插件提供的工具」。
- **新任务**：Native 用 `slim_auto_delegate({ role, prompt, scope? })`；PTC 在 `run_code` 里用 `tools.slim_auto_delegate`。仅接受这三个字段，`role` 忽略大小写和两端空白，`prompt` 必须自包含。`scope` 可为单个路径或路径数组，`fixer`/`designer` 必须给出非空范围。默认派发（包括只接受三字段的极简入口）在 `prompt` 的**首个非空行**写一条显式标题元数据：`任务标题：简短动宾标题` 或 `Title: Short task action`（大小写不敏感，接受半角/全角冒号及 `Task title`），完整任务紧随其后；流水线为每个阶段 `prompt` 各写一条。标题只写简短动宾动作，**不要写密钥、凭据、文件路径、URL、日志或任务正文**。插件只解析这一条显式标注行，经清理、明显不安全内容拒绝及按码点限长后作为子代理显示标签（例如 `fixer: 修复结算锁`），不额外调用模型；未标注、空白或明显不安全的标题只回退为角色名，不会摘取任务正文。子代理收到的原始 `prompt` 逐字不变，子代理/会话标识、角色、范围、匹配和账本语义均不变。旧入口的非空显式 `description` 仍优先于标题行（原有清理和角色前缀去重保持）；兼容只影响之后的新派发标题，**不会重命名当前或历史子会话**。追加、流水线或旧版调用仍走 `slim_auto_orchestrator`（PTC 用 `tools.slim_auto_orchestrator`）。只有旧入口显式 `intent: "spawn"` 才会忽略空 `childId`、空 `replaceMessageId` 和 `pipeline: []`；传真实子会话或流程仍报错。重复的参数错误按字段和形态归并：改写 `prompt` 不算修复，按 `field`/`nextAction` 改正后可立即再试。
- **续跑与查状态**：若本轮提供 `slim_auto_resume({ childId, prompt })`，用它增量续跑同一父会话的已核实子代理，沿用角色和原范围，不新建子代理。前次明确失败时先检查已经修改的文件和其他副作用；运行中、已取消、投递或停止未核实的尝试均不续跑。只有原运行可核实，且必须持久化时其终态记录已写入，才返回 `settled`（已结算也可能是核实过的失败或取消，不是成功保证）。只有带窄核实证据的取消（ledger reason `aborted-verified`）才算已核实；仅有 `cancelled` 状态、旧记录（如 reason `aborted`/`cancelled`）或其它原因不报告 `settled`/`verified`，而是 `unreconciled`、`availability: blocked`，并保留 `ledger: cancelled`；这不授权重派、重试或续跑。**续跑尝试的已核实失败算已结算/已核实，但不可再续跑**；只有已核实失败的首派（且锁已释放、父子与角色匹配）才可续跑——失败核验与可续跑资格是两个独立事实。续跑中启动或终态记账遇瞬时写失败时，只对**同一次尝试**作有界补写（最多三轮启动事实修复，再试终态写入），**不重发消息、不新建尝试**；仍写不进则保持未核对并保留锁，不报告已结算。已核实的宿主终态不因调用方之后 abort 被改写为取消或触发回退；调用方 abort 只在能证明尚未发送时记为取消并回滚，消息一旦实际提交，其抛出的 `AbortError` 也不证明未投递。`pending`/`unreconciled` 只是待核对，不等于失败或已停止，不授权重派，也不自动解除锁，可按精确 id 查看只读进度中的当前阶段。已结算不证明结算通知已送达，也不代表工作区副作用已经验收。
- **精确查状态**：缺结算通知且准备结束等待时，按回执原值调用一次 `slim_auto_task_status({ id, attemptId? })`。`id` 是完整的 `taskId` 或 `childId`（最多 512 字符，不加类型前缀、不裁剪、不传占位符或其他参数）；不传 `attemptId` 时，逻辑任务 ID 查最新尝试，子会话 ID 查该子自己的尝试。传入回执中精确的 `aN` 可查对应尝试；历史尝试不可续跑，不证明当前锁已释放。旧的 `taskId`/`childId` 参数会被 `INVALID_ARGUMENT` 拒绝，`nextAction` 给出 `{"id":"..."}` 形态。同一字符串若同时是已登记子会话和逻辑任务 ID，按已登记子会话解释（不查询另一身份）；已登记归属为其他父会话、缺失、异常或无法核实，以及台账只有非本父会话证据时，统一返回未核实的 `unknown`，不泄露其他父会话信息。PTC 只走已核实的 `tools` 绑定。状态查询只读，不启动任务或代理，不轮询，也不解除积极策略或议会先行约束。 当前尝试核实为已结算失败且有故障证据时，可返回 `failureClass`（`transient-provider`、`delivery-unknown`、`denied` 或 `unknown`）；它只描述证据，不授权恢复。仅在原授权下核实锁已释放、人工核对文件和其他副作用并排除重复执行后，才考虑已获准的续跑或重试。
- **`scope` 与写入协调**：非空声明范围解析为物理路径后与其他活跃声明范围重叠，会在派发前报 `SCOPE_CONFLICT`；`scope` 本身不是沙箱，不在运行时硬拦所有写或 Shell。另有一层租约只拦截活跃本地 `fixer`/`designer` 的原生 `edit`/`write` `file_path`（碰到其他活跃声明范围或目标租约则写前拒绝；放行即记临时租约，不扩大权限），**不覆盖** `apply_patch`、写别名、Shell、MCP、父会话或远程路径。拒绝不自动重试/合并/回滚，父会话会收到去重的纯元数据 `file_conflict` 通知，须释放后重读再写。`scopeAudit` 仅在写角色首派/已完成流水线段有非空范围且 `completed` 时按工具调用给出事后提醒。
- **按 `childId` 操作**：

| 子会话状态 / `intent` | 行为与边界 |
| --- | --- |
| 正在运行（省略 `intent` 或 `'append'`） | **Steer** 排入 `next-step`，不新建 child/attempt/锁、不改模型强度；拒绝非空 `scope`；可用 `replaceMessageId` 替换同任务未投递旧 steer。显式 `append` 状态不符报 `CHILD_RUN_STATE_CHANGED`，不自动转为其他意图 |
| 运行中，已确认无需结果（`'cancel'`） | 原主代理调用 `slim_auto_orchestrator({ intent: "cancel", childId, role })`（PTC 用本步已核实的 `tools.slim_auto_orchestrator`）。仅这三项，角色须匹配，不传 `prompt`、`scope` 等额外字段，空占位也拒绝。只针对一个普通子代理，不按角色批量取消，不适用于议会。 |
| 已结束且确认空闲（省略或 `'continue'`） | **续派**只发增量并新建执行锁；须原父会话、同角色、同供应商/模型（换模型请新开），宿主支持改档 API 时强度可改；默认继承原 cwd 与范围（原范围非空时只能收窄） |
| `'spawn'` | 强制新开普通首派，不得与 `childId`/`replaceMessageId`/`pipeline` 同用 |

  `slim_auto_orchestrator` 可选 `expectedAttemptId` 仅用于显式 `append`/`continue`：传回执中当前精确的 `aN`；过时或不能核实时返回 `CHILD_RUN_STATE_CHANGED`，不发送也不变更意图。仅普通直接首派（显式 `spawn` 或省略意图）可传 `dependsOn: [{taskId, attemptId}]`，列出 1–8 个相异任务的精确回执对。各项都须是同一父会话、同一项目、当前已核实结算成功且子会话空闲的尝试；否则 `DEPENDENCY_NOT_READY`，不启动工作、不等待或自动排程。

  续派和 `append` 返回 `accepted` 仅表示已排队/受理。普通续跑不承诺插件一定发结算通知；未收到通知且准备结束等待时，按回执里的精确 `taskId` 调用一次 `slim_auto_task_status` 只读核对（不轮询；`unreconciled` 不授权重派或续跑）。续跑必须把宿主回执的消息 ID 对上该子会话本轮已提交的输入、本轮结束和同一次宿主运行结束；终态落账后才释放本实例的锁。证据不足不会授权重派。发送前已证实的 abort 会取消本次尝试并回滚，不发消息；`sendMessage` 一旦调用，abort（含其抛出的 `AbortError`）不证明未投递，也不会把之后核实的宿主终态改写成取消。启动/终态事实写盘瞬时失败时只对同一尝试有界补写，不重发消息；补写仍失败则保持未核对、保留锁，不报告已结算。Steer 回执为 `queued` → `delivered`（只有真实匹配的 `user/message` 入输入才记，不代表已读/已做）/`not_delivered`（确认入队前移除）/`unconfirmed`（撤回或状态不明，非终态）；空闲/卸载时尽力撤回，不保证宿主移除；回执只更新后台诊断快照，不唤醒父模型。
- **流水线 `pipeline`**：串行执行 `{ role, prompt }` 阶段，各段重读配置并使用各自模型/备选/强度；后段拿到前段文本（上限 8,000 字符）而非父对话，顶层 `scope` 用于各段。任一段非 `completed` 或取消即停，`stages` 保留结果；与 `childId` 互斥，不用后台等待。
- **等待与容量**：普通直接首派确认真实运行后最多再等 **10 秒**，内完成则直接返回终态且无额外通知；超时仍在运行返回 `accepted`，插件在终态核实、写台账并释放锁后**尝试**补一次 `subagent-settled` 结算通知（best effort，不保证送达）。旧入口 `waitMode: 'background'`（仅直接首派）确认运行即返回 `accepted`，同样只尝试补一次。未收到通知且准备结束等待时，按回执里的精确 `taskId` 调用一次 `slim_auto_task_status` 只读核对（不是轮询依据；`unreconciled` 不授权重派）。预检/判断/启动不计入 10 秒；返回 `accepted` 后原工具 signal 中止不再杀后台子任务。**`accepted` 不是完成**；已结算也不等于通知已送达或工作区副作用已验收。普通首派容量已知满时先短暂排队，可取消，超时不启动；容量未知立即拒绝，不消耗判断预算。排队不是已启动。宿主重放同一调用时返回既有 `taskId` 和可核实状态，不派第二个子代理，也不按提示词相似性合并任务。没有硬执行超时保证。
- **后台结果取回**：普通后台首派的完成通知最多内联 **65,536 个 UTF-16 码元**的最终正文，超限有明确截断标记。通知截断不代表模型输出耗尽；`max-tokens` 才是模型达到输出上限时的真实结束原因，取回不会改变它。原父会话可用回执中的精确 `taskId` 调用 `slim_auto_orchestrator({ intent: "result", taskId, offset? })` 只读分页，默认 `offset` 为 `0`，每页最多 **8,192 个 UTF-16 码元**；仅当返回 `nextOffset` 时将它原样用作下一页的 `offset`。PTC 用 `inspect(await tools.slim_auto_orchestrator({ intent: "result", taskId }))` 直接展示未修改的返回对象；程序可解构的 JSON 只有元数据，不含正文。取回不重跑任务，也不解除委派门控。缓存有界且不持久化；仅限同一次插件挂载内的原父会话读取，且原登记归属（claim）仍须可核实。缓存失效或正文未捕获时，到原来的子会话核对，不要盲目重派。
- **定向取消与回收**：同一 `childId` 在一个 `runId` 下可能执行多轮。插件按当前任务、尝试、回执 `messageId` 对应的已提交输入和宿主仍开放的 `turn/start` 序号复核；已换轮、证据不足或重放则不发中断。`pending` 只表示已请求，不是终态或新委派，不解除门控。匹配真实结束事件并写入终态后，自动释放锁、写范围和容量一次；保留竞态中实际完成或失败的结果，不回滚已写文件，不重派已取消的工作。
- **静默提醒**：本地普通子代理经核实运行后，连续 **10 分钟**未观测到活动，只尝试提醒原父会话一次。模型、工具或重试活动恢复后重新计时。有 inbox 投影时，当前会话输入框只提示尚在待阅队列中的静默提醒，不轮询；被宿主消费或确认撤回后提示消失。主模型仍在工具内（例如前台 `pipeline`）就不能及时被唤醒，要到下一个模型步才可能读到；只读进度快照仍可独立查看。静默不等于失败，不强杀、不自动放锁。
- **模型连接或访问中断**：主代理仅在核实失败、确认锁已释放、检查残留写入及其他副作用并排除重复执行后，在原授权内自行重试，无需再次征询。这是主代理指引，不是后台自动重派。仅有传输报错、缺通知、投递不明或状态未核实均不能重试；不得绕过权限拒绝。
- **热重载**：根会话重新挂载工具；宿主保留的旧子会话仍受原角色限制，旧 `slim_auto_feedback` 会撤下。同一宿主根内，卸载时仍活跃的受管写任务会使新实例保守阻断受管写入（`WRITES_UNRECONCILED`，不限于与旧范围重叠）。这不是跨进程保护，不接管旧归属，不重建旧范围锁或自动放行。卸载不证明旧运行已停；按原 `taskId` 核实，仍待核对时不要续跑或派发重叠工作。
- **后台进度诊断**：通过 `/api/dsh-auto-slim/progress` 查看会话的只读进度快照，或用 `slim_auto_task_status({ id })` 查询单个任务或子会话。`running` 需台账运行写入与真实 `subagent/start` 对应。台账事实写失败会立即把对应进度降级（尚无子会话/启动证据记失败，否则记未核对并带固定原因）；只有之后收到**同一次尝试**（已有 `childId` 时还须同一 child）的持久终态事实、且降级原因是可恢复的持久化失败时，才恢复并显示终态；宿主启动事件、`admitted`、其它/旧尝试或硬存储故障都不恢复。`pending`/`unreconciled` 不是失败或已停止的结论；插件不会为待核对的首派发送 `subagent-settled` 或唤醒父模型。进度快照不结算任务、不解除锁，也不授权接管或重派。

## 议会评审（Council）

- **触发**：说“请用议会评审这个方案”或写 `/council 评审…`（`/council` 只是文本前缀，**不是注册的 slash 命令**；疑问句不触发）。插件与议会开启且工具已注册时，明确请求把根会话首个工具锁定为 `slim_auto_council`（PTC-only 根可在 `run_code` 内调 `tools.slim_auto_council`），进入工具体即解锁；不要求普通专家启用。
- **后台评审（原生与 PTC）**：两种入口都返回所属会话的 `jobId`，**不是评审结果**。可继续已授权且不依赖评审的工作，否则等待完成通知；必要时用 `job_output` 取结果，不轮询、不重复开会。等待超时或中途引导（steer）只会结束本次等待，不会取消议会；要取消请用 `job_kill`。销毁所属会话或停止宿主也会取消任务。
- **整场超时**：「最大等待（分钟）」即 `council.maxWaitMinutes`，默认 **99999 分钟**，可设为 1–99999 的整数，已保存的值不变。它不受外层 `run_code` 或 `job_output` 的等待期限限制；到期只停止议会，不中止主会话或其他工作。
- **席位与工具**：五席 `alpha`–`epsilon`，默认开前三席；每次须选 **2–5 个已启用席位**（优先省略 `seats`；传 `[]` 也会选中所有已启用席位）。各席只看到 `question`、共享 `evidence` 和自己的提示词，互不看答案；各席可通过宿主核实的 `skill` 按需加载技能，按上述规则使用只读 MCP，并通过 `slim_auto_feedback` 仅向本任务经核实的父会话反馈。**其余只读工具限于宿主提供的 `read`/`glob`/`grep`/`read_image`/`read_audio`（仅宿主存在时可用 `read_video`）、经 `skill({name:'office'})` 解锁的 `document_render`/`document_convert`/`document_recalculate`，以及插件自有的只读批量包装器 `slim_auto_read`**（仅接受插件自有定义，含 origin 派生副本）。无 `git`、Shell、写入、独立 `run_code`、普通消息、横向通信或委派权限。
- **模型**：每套方案单独配置议会，席位和独立合成器没有 `fallbacks`，默认全 `inherit`（很可能都是同一模型，会有 `sameModel` 提醒）。建议给各席配不同供应商/模型；模型多样性优先只是建议。
- **入场与重试**：`admissionWaitMs` 默认 **30,000 ms**（1–2,147,483,647），整场共享一个事件驱动截止；超时只停未入场的等待、不停运行中席位，但未入场即启动失败。每席最多 **2 次尝试（一次重试）**，仅可重试预检失败、证明未启动的拒绝或已核实非取消失败，沿用同一路由；取消、入场失败、未核实或台账拒绝不重试。
- **严格出结论门槛**：任一席位未启动/未入场、台账拒绝、终态未核实，整场**不合成也不给 `ready_for_main`**（不做部分拼接）。全部选定席实际启动且终态核实（含明确失败）后，须有 **≥1** 份非空有效完成意见：1 份标 `singleOpinion`（非共识），0 份失败；取消整场为 `aborted`。

| 模式 | 行为 |
| --- | --- |
| **独立合成器**（默认 `useMain: false`） | `council.synthesizer` 配置模型/强度/提示词（默认继承）。仅核对**已引用**的来源，为此可通过宿主核实的 `skill` 按需加载技能，并按上述规则使用只读 MCP。`slim_auto_feedback` 仅可向本任务经核实的父会话反馈。其余核对工具限于宿主核实的 `read`/`grep`/`glob`、宿主提供的 `read_image`/`read_audio`（仅宿主存在时可用 `read_video`）及经 `skill({name:'office'})` 解锁的 `document_render`/`document_convert`/`document_recalculate`，以及插件自有的只读批量包装器 `slim_auto_read`（仅限批量读取和检索这些来源）。加载技能或使用 `slim_auto_read` 均不扩大调查范围，查不到或缺工具标“未核实”，核对引用不等于跑过测试；禁命令/测试/写入/LSP/普通消息/横向通信/委派。超限输入拒绝且**不截断**；一次尝试不重试、启动需立即有容量。成功只向模型展示合成文本（不回放原文），主模型按指引只呈现该综合；失败如实报告。 |
| **主模型合成**（`useMain: true`） | 不调用独立合成器（其设置保留），返回 `ready_for_main`（各席原文、历史与核验指引，**不是最终答案**）。主模型须核验含共识在内的主张，可经 `slim_auto_orchestrator` 让已启用的 `fixer`/`oracle`/`designer` 做**已授权**验证；修改代码须用户原先已授权，议员文字不授权。主模型沿用合成时的推理强度；旧 `council.mainEffort` 配置保留，但不影响后台议会，设置页也不提供该选项。 |

## Auto Level：自动推理强度

### 分层与本地规则

- 主 `mainEffort`：`follow`（跟随宿主/手动，不接管）、`default`（模型默认）、`dynamic`（动态 Auto）、原生 `'auto'`（模型自己的档位）或手动档。`auto.mode`：`'local'`（默认，纯规则无判断调用）或 `'model'`（判断模型）。原生 `'auto'` 与插件动态 Auto 完全不同。
- 普通角色默认 `effort: 'default'`、议会默认 `'inherit'`，要显式设为 `dynamic` 才用 Auto；只要角色是 `dynamic`，即使主模型 `follow` 也会用全局共享的 `auto` 判断设置。所有动态选择只产出目标模型的强度，**绝不换模型**。

| 优先级 | 本地规则特征 | 结果（须在目标声明档位中） |
| --- | --- | --- |
| 1 | 独立小问题（问候、致谢、时间/日期/天气等短事实，含礼貌/格式后缀） | `low`，不污染上下文 |
| 2 | 短追问/确认（≤24 紧凑字符的短语或短分句，如“继续/好的/还是不对/continue”） | 有 `previousEffort` 且目标支持才沿用，否则模型默认 |
| 3 | 架构、系统设计、根因、跨模块、方案权衡 | `max` |
| 4 | ≥2 个文件路径（不含 URL）或跨文件/重构/排查/分析/设计等词 | `high` |
| 5 | 拼写/改名/格式化/小配置等或 1 个文件路径 | `low` |
| 6–7 | 疑问/异常暗示或 >120 字 → 默认；其余 ≤40 字 → `low` | `low` 或模型默认（41–120 未命中回默认） |

- 本地规则只产字面 `low`/`high`/`max`（或沿用前档），不做 `medium`→`high` 等映射；模型没声明对应字面档位或没声明任何档位时回模型默认。
- **跨轮上下文只在主会话内存维护**：`previousEffort` 是上次已提交的非小问题动态显式档位（选模型默认会清空；小问题的 `low` 不覆盖它）；`previousSummary` 是当前任务脱敏摘要（≤200 字，追问不覆盖）。**子代理和议会不带这些上下文**，本地模式给子任务孤立一句“继续”会回默认，提示词要自包含。

### 判断模型、回退与预算

- **判断模型**：`judgeModel: 'model'`（默认）跟随**当前目标任务候选**（主任务用主模型，专家候选用它自己的模型）；固定 `{ provider, model }` 将尽力脱敏的摘要发送到所选供应商，即使它不同于任务供应商；不替换执行模型。**脱敏不是保密保证**，敏感任务请使用本地规则并关闭模型便签。
- **输入与调用**：剔除代码、URL、日志、堆栈、常见密钥/令牌后取最多 3 句、**≤200 字**摘要，附非文本计数与重新脱敏上下文；无安全正文则跳过判断，绝不发截断原文。请求无工具、`maxTokens: 256`、不带 `sessionId`，优先 `reasoningEffort: 'off'`（`UNSUPPORTED_REASONING_EFFORT` 时省略重试一次），超时 `auto.timeoutMs`（默认 **5000 ms**，100–60,000）。输出须精确或唯一大小写匹配声明档位且正常结束，否则失败。
- **回退**：判断跳过/超时/请求或输出失败按 `auto.failure`——`'local'`（默认）走本地兼容回退，`'default'` 直接用模型默认。例外：判断给出目标未声明档位、或宿主最终拒绝所选动态档位时，即使 `'default'` 也先做一次本地兼容备选再回默认。短追问误选 `'off'` 且存在受支持的非 `'off'` 前档时保留前档。
- **每逻辑任务一次判断预算**：按 `taskId` 去重（`revision` 仅作元数据），并发共享一次调用，结果（含失败）复用并对各候选目标复核支持性。主任务补充/重试、纠错续派共用任务 ID；议会各席和独立合成各有任务 ID；后台议会不单独为主模型合成判断档位。
- **持久账本不重发**：调用前先写 `pending`，重启后仍为 `pending` 的返回 `judge-pending` 并走回退，永不自动补判（无 TTL）。默认最多保留 2,048 条无 pending 完成记录，清理最旧项（非无限去重）；短时故障重试耗尽后，每分钟恢复探测一次。只有完全没有 `storageDomain` 才用内存账本；存储存在但故障/损坏/待迁移时拒绝判断和调度（fail closed）。

### 主会话手动优先与任务便签

- 主 Auto 在进收件箱前包装 `followup`/`steer`（不改已发请求），只判断真实用户文本并按序恰好投递一次；忙碌 `followup` 等空闲，忙碌 `steer` 同步直通不延迟。超时/失败仍原样投递消息一次（显式手动档失败标记会话 `failed`）；动态外层超时为规范化 `timeoutMs + 1s`。
- **手动改档立即接管**为“跟随手动”（记录 `manual`），此后改判断参数/角色/议会/全局默认都不恢复；要恢复动态 Auto，在该会话菜单重新选择 **Auto** 或关闭再开启会话开关。插件自身选档不算手动。会话菜单写入会让未提交判断按最新选择重判一次；已提交/已发不改。关闭或卸载时暂存消息按序原样交给宿主（`whenIdle()` 未包装，可能提前为真）。
- **任务便签 `taskCard`**（默认关）：需主 `dynamic` + `auto.mode: 'model'` + `taskCard: true`，在非中止轮末异步更新；短追问/小问题跳过不覆盖。用户/助手脱敏摘要各 ≤200 字，无工具、`maxTokens: 160`、超时 `clamp(timeoutMs, 2000, 10000)` ms、同样 `'off'` 优先可省略重试，输出一行 **≤120 字**。仅存内存、失败留旧卡、晚到旧结果不覆盖新状态。

## Token 用量与 Auto 统计

### 刷新、范围与归属

- 打开 **Token 用量**、切会话或连接 epoch 变化时读一次，之后**只点“刷新用量”重算，不轮询**。走 owner 认证接口（`no-store`）；刷新单飞，`dataVersion` 不变就不重绘统计区、保留搜索/展开/焦点；刷新不触发判断。仅在同一会话和连接内，刷新失败（如 HTTP 500、离线）保留上次成功结果并提示过期。只有 HTTP 410 且 `error` 为 `session_deleted` 或 `usage_cleared` 才清空页面缓存并拒收迟到结果。
- **范围**：根会话 + 持久头核实 `origin: 'subagent'` 且 `parentSession` 匹配的子代理。排除 fork/side/rewind 及其后代和 `inheritedEventCount` 之前的继承前缀。无可靠头部的候选标 `unreadable` 且不打开日志；外部执行/缺日志/不可读在 `unavailable` 单列，不当 0。被拒绝的非子代理目录链接计入 `excludedNonSubagentCount`（不声称枚举了未发现的 fork）。
- **归属**：`totals = rootTotals + subagentTotals`。按模型（`provider/model`）、Agent 类型或思考强度分组，都是同一批调用的划分（模型和类型行可展开强度子行；搜索只改显示）。`main` 是根会话；父匹配的可信角色登记（`registered`）或规范子名称 `role`/`role-*`（`derived`）才归对应角色/席位/`council`，其余统一归 **`other`（其他）**，不猜显示名。角色缓存淘汰后旧行可能退回 `derived`/`other`。
- **议会下钻非累加**：Agent 类型视图里的 **Council only** 只列确认角色的议会数据，已包含在总量中，**不能再加**。主模型合成 Token 归 `main`，独立合成器归 `council`，席位归各席。

### 指标与缓存命中率

- 路由看 `request/header.config`（`model/selection` 不改归因）。`assistant/message` 用直接 `usage` 或内嵌流最后一个有效 usage（不累加流块；直接值非法不顶替）；`assistant/attempt` 只计正用量（失败正用量计入、全零忽略）；`compaction/summary` 用自己的路由与用量；其他带用量事件强度只取自身记录。
- `inputTokens` 是未缓存输入；有效用量需非负有限的 `inputTokens`/`outputTokens`。缓存字段省略时总和按 0 但记未上报（显式 0 算已上报；非法值整条无效），提供方 `totalTokens` 忽略：

```text
输入合计 = 未缓存输入 + 缓存读 + 缓存写
总 Token = 输入合计 + 输出（推理已含在输出内，不重复相加）
```

- **显式 0 ≠ 缺报**：全 0 是真实调用；缺助手用量记 `assistantWithoutUsage`、无路由有效用量记 `unattributedUsageCalls`、非法用量记 `invalidUsageCalls`（均见 `range`）。部分缓存/推理覆盖用 `*` 和悬停覆盖次数提示，推理未报不估算。
- **命中率样本**：采用已上报缓存读的调用：`命中率 = 样本缓存读之和 ÷ 样本已知输入之和`。缓存写缺报时不补数，结果标 `≈`；缓存读缺报的调用不纳入分子或分母。完整覆盖且分母 >0 显示普通百分比（含 `0%`）；覆盖不全但分母 >0 显示 **`≈` + 斜纹条 + 样本数**，未报调用不进两侧；无样本/分母为 0 显示 `—`。
  - 例：一笔输入 `50`/缓存读 `50`/缓存写 `0`，另一笔输入 `900`/缓存未报，样本 `1/2` 显示 **`≈50%`**（`50/100`），而不是 `50/1050 ≈ 5%`。

### Auto 建议与辅助开销

**建议次数不是执行请求数、实际调档次数或判断模型调用数。** 动态选档（`dynamic`）每次独立判断得出有效建议计一次，档位相同也计。共享等待、缓存或短追问沿用、重试复用、手动选档、取消及无有效建议不计。派发前为专家、议席或独立合成器作的判断归发起的父会话，不在子会话重复计。

- **建议表**：`auto.decisionSummary` 对当前会话及已核实的子代理去重，按最终来源 `source`（`local` / `model`）和建议档位 `level` 合并次数 `count`，显示总计和来源小计，分组按最近建议时间 `lastAt`（毫秒时间戳）降序排列。只有明确建议模型默认才用 `level: null`。不保存逐任务、逐轮、逐步或逐请求统计明细，也不推算执行用量。
- **覆盖范围**：`auto` 可为 `null`。缺失、不可用或无效的汇总不当作 0；覆盖可靠的 `[]` 才表示没有记录。结合 `storage`、`history`、`incomplete`、`truncated` 判断是否仅内存、历史不可用或部分保留。`legacyCounts: true` 表示混有旧口径，可能含沿用或缓存复用。
- **辅助开销**：只计实际启动的选档判断（`auto-judge`）和任务便签（`task-card`）流，按 `kind` 分开。`auxiliaryCalls.byKind` 是会话树（含根），`auxiliaryCalls.rootByKind` 只看当前会话，**不能相加**。辅助 Token 只累计有效上报，缺报或未决时只代表部分用量。辅助开销不再按模型拆分，不进执行总量或议会分组；顶层 `byModel` 和 `byEffort` 仍按执行用量分组。旧未分类 `judges` 另列。
- **调用与计时**：记录数 = 已上报 `calls` + 缺报或无效 `unreported` + 未结算 `pending`。只有已结算的调用可有计时（`timedCalls ≤ calls + unreported`）。页面显示计时覆盖 `timedCalls / (calls + unreported + pending)`，平均耗时 = `totalDurationMs ÷ timedCalls`。`pending` 只计入覆盖分母，不贡献耗时或计时样本。从启动模型流计到结束、报错、超时或取消，不含预检或本地判断。缺 Token 也可有计时；无有效计时显示 `—`，实测零显示 `0 ms`。

例如，判断模型超时后本地给出 `high`，建议只记 `local × high`，已启动的调用仍算选档开销。本会话选档累计 1,200 ms、2 次计时，均值 600 ms；子会话另有 900 ms、1 次计时，树均值为 2,100 ÷ 3 = 700 ms。便签另算。若判断和便签分别上报 240 和 80 Token，辅助开销是 320 Token，执行总量 18,400 Token 不变。

## 持久化、迁移、回滚与验证

### 存储速查

| 数据 | 位置与异常策略 |
| --- | --- |
| 全局设置 | 宿主设置存储 + 深冻结快照；读取失败保留上次已提交快照与修订号 |
| 会话覆盖 `dsh_auto_slim_sessions` | 存储缺失/打不开可退回进程内存 |
| 任务与判断账本 `dsh_auto_slim_tasks`（`per-record`） | 只存状态/哈希范围摘要/判断槽；完全无存储服务才内存模式，存储故障则 fail closed |
| 辅助开销 `dsh_auto_slim_aux_aggregates/owners`（v2 `per-record`） | 每会话至多两类，累计调用状态、Token 与覆盖、耗时与计时次数；留意 `unreconciled` 和不可追溯的历史，不存单次调用或模型明细 |
| 锁、租约、进度、回执、跨轮上下文/便签 | **仅进程内存**，不是持久队列 |
| Auto 建议 `dsh_auto_slim_auto_aggregates/owners`（v2 `per-record`） | 每会话最多 64 组来源 × 档位，仅存次数和最近时间；兼容读取 v1 计数，旧 `totalMs` 不作模型耗时 |

两域各按会话哈希最多保留 1,024 个会话，超限优先淘汰最后活动最早且可安全回收的记录，查看不续期。无存储服务时仅用有界内存；异常退出可能丢失未落盘的增量。**90 天无活动清理默认关闭**，需单独授权。当前没有可靠的永久删除信号（`immediateDeletionSupported: false`）；`session/disposed`、归档或查不到会话都不触发联动删除。

**用量升级**：客户端与宿主插件须同步升级并刷新页面。新客户端兼读 v2 汇总，旧客户端不能直接接 `schemaVersion: 3`。辅助迁移只读旧 `dsh_auto_slim_aux_usage/calls` v1，按会话和类别写入新域全量快照，回读核对后才标记完成。中断可重开，完成后不再回灌；旧未决不补发，不补造耗时。旧 `dsh_auto_slim_auto_decisions` 不打开、不迁移。两个旧域都不自动清理。回退前停止写入，恢复对应版本的客户端、宿主插件、配置和统计存储备份；不要并行运行新旧写入者。

### 旧 JSON 单文件账本迁移（源码仓库内、停机执行）

若旧 `dsh_auto_slim_tasks.json` 存在且无新 `tasks/` 目录，账本拒绝打开并提示 `ledger-migration-required`，不自动迁移。脚本只在源码仓库（不在精简运行时包），仅支持该 JSON v1 `single` 格式。

1. **停止所有使用该存储的 DSH 实例和其他写入者**，备份存储与配置，确认绝对存储根（常为 `<DSH_HOME>/storages`，以 profile 存储配置为准）。
2. 先只读预检，确认后停机执行：

```sh
node scripts/migrate-task-ledger.mjs --storage-root "<绝对存储根路径>"
node scripts/migrate-task-ledger.mjs --storage-root "<绝对存储根路径>" --apply --offline
```

原文件不改，保留备份/锁/日志并在同卷暂存校验后原子发布；已有目标或锁拒绝，绝不自动合并；不规范键哈希化但保留原 `taskId`。出错后保留现场先核对，**不要盲目重跑**；`pending` 迁移后仍不释放。非 JSON 后端勿用。

升级与回滚同样先备份旧包、profile 配置和存储并先在独立 profile 验证。回滚：停目标实例 → 恢复已知可用旧包/配置（或停用本包）→ 若迁移过账本格式，从原备份把旧单文件恢复到**独立恢复存储根**核对记录数后再切给旧版（新树后续写入不自动合并回旧文件）→ 重启并刷新浏览器核对。

### 验证

```sh
node scripts/build-client.mjs --check
npm test                                  # 未设 DSH_HOST_ROOT 时，需宿主安装的探针会跳过
export DSH_HOST_ROOT='/path/to/isolated-dsh'  # PowerShell: $env:DSH_HOST_ROOT = '/path/to/isolated-dsh'
npm test
npm run test:regression
npm run test:perf                         # 配置读取/失效语义，不是延迟基准
npm run test:host -- --require-host --host "$DSH_HOST_ROOT"
npm run test:host:migration -- --host '/path/to/dsh-0.3.0-rc.4-install-root'
npm run check
npm run check:release
```

- **正式验收/CI 运行 `npm run check:release`**（自带 `--require-host`）：不加时若无宿主，`test:host` 打印 `SKIP` 且退出 0，`npm run check` 也会带 SKIP 通过。`--host` 优先于 `DSH_HOST_ROOT`；`--keep` 保留隔离临时 profile 供排查（勿上传发布）。
- **烟测预检**：`run-host-test` 调用的 `smoke-host` 接受 `@deepseek-ai/dsh` CLI 包目录，或包含 `node_modules/@deepseek-ai/dsh` 的安装根目录；仅接受 `0.3.0-rc.4` 和 `0.4.0-rc.1`。本轮 `0.4.0-rc.1` 的隔离烟测通过两次，未在 `0.3.0-rc.4` 上跑烟测；这不代表运行中的 `4080` 已加载本工作区版本。独立的迁移探针仍要求 `0.3.0-rc.4` 安装根目录及同版本存储包。
- `test:host` 依次运行宿主烟测与已安装宿主的 `slim_auto_read` 探针；烟测使用临时 profile 和本地内存模型，不调外部模型、不碰运行中的 `4080`；覆盖真实加载、PTC 工具面、原生/PTC 入口诊断、文件冲突拒写、路由和跨重启账本。迁移探针独立验证旧格式拒绝、离线迁移、重启零补判和回滚恢复。浏览器探针仅手动授权运行。
- **历史实测记录（基线 `638686c`，当时另含文档与打包清单改动；宿主 `0.3.0-rc.4`）**：`--check` 通过；`npm test` 未设宿主根为 **999 过 / 1 跳过 / 0 败**，设 `DSH_HOST_ROOT` 为 **1000/1000 通过、0 跳过**；严格 `test:host` 与 `test:host:migration` 均 **PASS（退出 0）**。该记录不覆盖之后集成中的修复，也未在本次文档更新中重跑，不代表运行中的 `4080` 已加载本工作区版本。

## 已知边界

- **P0-05 / S-01 未满足**：没有确定性的自然语言任务归属门控；普通委派靠模型显式调用 `slim_auto_orchestrator`，纯文本直答无法可靠前置拦截；`aggressive` 也有当轮解锁边界。
- **Observer 仍无 Shell 与附件转发**：媒体与文档读取依赖宿主提供对应工具，读取 Office 文档或 PDF 还须先加载 `office`；不可用时，图像须能经允许的只读/MCP 工具读取。
- **无硬超时保证**；跨轮 Auto 上下文只覆盖主会话；锁/进度/回执/便签为内存态。建议和辅助开销仅保留有限汇总，不能用来恢复执行状态或重置判断预算；`scope` 与租约不是 OS 沙箱。
- **P2 待办，不是现有功能**：跨实例热重载的显式归属交接，以及区分“整场评审的终态结果”与“收尾回复”，均尚待实现；重载后仍须用精确 ID 核对，插件不会自动接管旧任务。
- **统计只基于上报**且总览不含 Auto 开销；声明兼容 **DSH `0.3.0` 预发布版本至 `<0.7.0`** 且按**单进程**协调，宿主权限与沙箱是最终边界。
