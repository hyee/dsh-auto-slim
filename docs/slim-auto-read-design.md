# `slim_auto_read`：有界搜索与批量定点读取

> 当前实现是默认开启、可在配置或插件设置页关闭的本地 Native 包装工具，角色授权与 `read` 相同（Native 与 PTC 策略面）；实际派发受下述宿主限制。以下是实现契约与验收范围，不代表已测得模型 Token 收益。

## 目标与取舍

把「搜索定位 → 读取命中附近」合为一次模型工具调用，也允许合并同一阶段的多项定点读取。省的是**模型往返和后续反复重放的输入**，不是保证减少底层文件调用。历史保持只追加，工具 schema 不随请求改动；新增 schema 有成本，缓存命中率百分比不保证上升。

不替换或隐藏原生 `read` / `grep`，不改变 `glob`、宿主权限或既有角色读写边界：`slim_auto_read` 的角色授权与 `read` 相同。不新增依赖、正文缓存、AST 大纲、全文自动翻页或自有 spill 后端；默认不落盘副本，仅当显式开启 `slimAutoReadSpill` 且结果因输出预算被截断时，才可选复用宿主 `spillStore` 保存仅含可见内容的完整报告（见“可选宿主 spill”）。超过边界就明确给出原生回查方向。

## 接口

在隔离 profile 的 `auto-slim` 配置行合并下列字段（保留原有配置）。`slimAutoRead` 默认 `true`；插件设置页 **设置 → Slim委派 / Settings → Slim Delegation** 中有常显的专用区块，开关明确标为 **启用 slim_auto_read / Enable slim_auto_read**（不再只标“紧凑批量读取 / Compact batch reads”而难以发现），并列出三项数值输入与两个复选框。以下为包含五项新选项的默认配置示例，均可省略：

```yaml
- id: auto-slim
  config:
    slimAutoRead: true                 # 默认开启；false 显式关闭
    slimAutoReadMaxRequests: 4         # 每次调用最多请求数，整数 1–8
    slimAutoReadMaxReadLines: 80       # 单次 read 的行数上限，整数 1–500
    slimAutoReadMaxOutputBytes: 8192   # 外层结果 UTF-8 字节上限，整数 1024–65536
    slimAutoReadAlignReadLimit: true   # 尽力把读取对齐宿主 readLimit；false 原样发送
    slimAutoReadSpill: false           # 截断时可选保存完整可见报告到宿主 spillStore
```

五项新顶层选项均为 volatile，默认值与范围如下：

| 字段 | 默认 | 范围与作用 |
| --- | --- | --- |
| `slimAutoReadMaxRequests` | `4` | 整数 `1–8`；每次调用最多合并的主请求数（`read` 与 `search` 合计）。 |
| `slimAutoReadMaxReadLines` | `80` | 整数 `1–500`；单次 `read` 请求的 `limit` 上限；省略 `limit` 时默认 `min(40, slimAutoReadMaxReadLines)`。 |
| `slimAutoReadMaxOutputBytes` | `8192` | 整数 `1024–65536`；整个外层结果的 UTF-8 字节上限；默认预算下部分结果标题仍为 `8 KiB UTF-8 cap`。 |
| `slimAutoReadAlignReadLimit` | `true` | 布尔；是否尽力把主读取与补读上下文对齐到宿主 `readLimit`（见下文）。 |
| `slimAutoReadSpill` | `false` | 布尔；是否在因输出预算截断时把完整可见报告保存到宿主 `spillStore`（见“可选宿主 spill”）。 |

开关直接读取全局配置中 `enabled` 与 `slimAutoRead` 各自的当前值（解包 volatile，缺省视为 `true`）；插件装配时初始同步，保存后宿主发出 `loader/volatile-update`，仅当变更路径命中这两个字段时重新读取并注册或撤下工具，不主动提交完整配置快照，无需重启或重装。工具有效的条件是 `enabled !== false && slimAutoRead !== false`：关闭 auto-slim 总开关时，即使子偏好仍是 `true` 也不会注册，重新开启后恢复；插件不清除已保存的子偏好，也不扩展会话 API。设置页的专用区块始终可见：总开关关闭时，工具开关显示为禁用且关闭，但持久化的偏好保留，重新开启总开关后恢复显示；`slimAutoRead` 关闭时三项预算输入与两个复选框禁用，其偏好同样保留。

工具的角色授权与 `read` 相同：根会话、写角色、`explorer`/`oracle`/`observer`、`librarian`、议会席位和独立合成器在 Native 与 PTC 策略面上均获授权，未知角色仍拒绝。`slim_auto_read` 是 dsh-auto-slim 自有的本地 Native 包装器，只经 `ctx.tools.execute()` 调宿主 `read`/`grep`；普通只读专家、`librarian` 与议席调用只接受本插件注册的定义（含 origin 派生副本），议会（独立合成器）将其固定为 `mode: 'owned'` 锚点，外来同名全局工具被拒绝、也不作为锚点。

本地 Native 直调和非写子会话的过滤合成 Native 根可用。DSH 0.4.0-rc.1 上，[正式入口](../lib/host-entry.js) 在编排器装好合成根后识别仅有 `run_code` 的 Agent，通过 `tools.include` 对它们隐藏本插件的包装器。既有和新建的根、`designer`、`fixer` 若保留真实 PTC，新步骤的 SDK 和绑定列表都不提供本插件的 `tools.slim_auto_read`。工具面变化时重新判断，不改已固定的步骤，也不按名称屏蔽其他所有者。

即使单独注册使包装器出现在 SDK 中，嵌套调用（`exec.parent`）仍在读取前以 `TOOL_CONTEXT_UNAVAILABLE` 拒绝；非本地 `exec.host` 同样拒绝。

`ToolStep.declares` 只认根入口；`ctx.tools.execute` 只派发模型直调。`PtcToolRegistry.declaredBy(step)` 和 `bindings(agent, step)` 需要持有实际根实例，但宿主没有向绑定公开该实例。`getRegistration(name, agent)` 只查当前注册，不证明本步授权；父 token 也只关联执行树。安全开放需要宿主提供当前程序绑定的派发入口，核对当步和当前的精确定义，并保留原执行树、策略、取消、结果处理和预算。

程序层批读见 [中文示例](../README.md#插件提供的工具) 和 [English example](../README_en.md#tools-provided-by-this-plugin)。同一步直接顺序调用授权 SDK，预先指定路径与范围，只输出已完成调用数；不转发原始值、不按隐藏命中补读，也不套用 Native 包装器的预算。官方 SDK 由本步绑定生成，运行时初始化器只在环境创建时运行，不能安全替换同名绑定。

`post-execute` 可以只改 `content`，保留含原文的 `value`。官方 Node PTC 只在最终内容全是文本且原样单独 `inspect` 结果对象时使用宿主展示文本；字段、复制品与嵌套对象走普通格式化，非纯文本结果也不保证有展示投影。程序拿不到证明该条件的公开标记，所以默认示例不输出工具结果。

工具入口固定为 `slim_auto_read({ requests: [...] })`，可混合 `read` 与 `search`；主请求数为 1 至当前 `slimAutoReadMaxRequests`（默认 4，最大 8）：

| `mode` | 字段 | 默认与约束 |
| --- | --- | --- |
| `read` | `path`, `offset?`, `limit?` | `offset=1`，正安全整数；`limit` 省略时默认 `min(40, slimAutoReadMaxReadLines)`，显式值须为整数 1–`slimAutoReadMaxReadLines`（上限 500 行）。`path` 传给原生 `read.file_path`。 |
| `search` | `pattern`, `path?`, `include?`, `context_lines?` | 正则和筛选原样交给宿主 `grep`；`context_lines=0`，0–8 行，指命中前后补读的行数，不是原生 `grep` 参数。 |

所有项先校验再执行；拒绝无效模式、未知字段、空必填项、危险控制字符和溢出的行号运算。不开自己的正则引擎，不自行展开路径或 glob。路径服从当前宿主的 cwd 和权限。

`limit` 的默认值/上限由 `slimAutoReadMaxReadLines` 决定（默认 80，可配置 1–500）：显式 `limit` 必须是 1–该值的整数，省略时为 `min(40, slimAutoReadMaxReadLines)`。包装器不跳过宿主校验：内层原生 `read` 仍按宿主 `readLimit`（例如默认 2000）校验，请求超过宿主上限时会被原生 `read` 拒绝。

### 宿主 `readLimit` 对齐（默认开启，best-effort）

`slimAutoReadAlignReadLimit` 默认 `true`。包装器**尽力**从宿主 `read` 工具对当前 Agent 可见的 `limit` 参数说明中解析宿主配置的读取上限：匹配 `Defaults to <N>`（`N` 为正整数）。它只解析这段可见参数描述，不访问宿主内部配置或实现。

- 找到时，主 `read` 请求与搜索补读上下文都收紧到 `min(请求值, 宿主 readLimit)`，只收紧不放宽；补读窗口按 `min(窗口行数, 宿主 readLimit)` 发送原生 `read`。 若上限比合并后的窗口短，尽量以窗口首个命中为中心，靠近文件头时从第 1 行起。例如 100±8、上限 5 时只读 98–102，提示从 92 复查；不拆小窗规避上限。经验证的 EOF 之外不算漏行。
- 发现失败、描述缺失或格式不匹配时，不改写请求，原样交给宿主 `read` 校验。宿主可能因超过 `readLimit` 拒绝；此时应显式传入不超过宿主上限的 `limit`，或改用原生 `read`。
- 将 `slimAutoReadAlignReadLimit` 设为 `false` 时，配置的请求值原样发送，不做上述发现或收紧。
- 对齐不基于运行时错误文本重试，也不会在宿主拒绝后自动改小参数或重发；回退方式是原生 `read` / `grep` 或显式缩小请求。

在一次搜索里查看命中与附近行：

```json
{"requests":[{"mode":"search","pattern":"resolveTarget","path":"lib","include":"*.js","context_lines":2}]}
```

把独立定位和读取批在同一次调用中：

```json
{"requests":[{"mode":"search","pattern":"slimAutoRead","path":"lib","include":"*.js"},{"mode":"read","path":"lib/host-entry.js","offset":140,"limit":28}]}
```

若可靠结果提示应从第 41 行继续，可明确指定下一页：

```json
{"requests":[{"mode":"read","path":"lib/auto.js","offset":41,"limit":40}]}
```

## 执行与预算

1. **原生执行。** 只经 `ctx.tools.execute()` 调宿主 `read` / `grep`，携带外层真实 `Agent`、`ToolStep` 与 `AbortSignal`（本地 Native 直调与合成 Native 子根均如此）。不调用工具实现、不直接读磁盘、不用 shell 重跑；定义失效、拒绝审批、guard 拒绝或取消都不得绕过。沿用宿主的作用域和 `fs/observed` 语义。
2. **先核验，再拼接。** 只从已证明完整、未改写的 `grep` 最终文本提取分组、行号和命中。补读和主读共用 `proveNativeRead`，核对实际发送的 `offset`、`limit`、行号、正文和页脚，再比对窗口内的可见命中。请求和返回均为绝对路径时按仓库的路径规则核对身份（Windows 盘符、分隔符和大小写）；拒绝明确冲突的路径。相对请求由宿主解析。仅在补读或复用主读时，要求返回的规范绝对路径按完整路径段匹配相对路径后缀；无法确认的别名不拼接，不猜测工作目录或访问磁盘。原生 ` (line truncated)` 预览仅核对已公开的前缀，输出保留预览，不用读到的长行展开命中。补读无证明、正文改写、命中消失或漂移时，丢弃该窗正文，保留主命中并提示复查。权限拒绝、结果缺失保留宿主错误；补读失败只影响 `partial`/`complete`，不增加主请求的 `errorCount`/`unverifiedCount`。命中一致不能证明两次调用之间整份文件没有变化。
3. **只在这一批复用。** 主请求按输入顺序一项一个调用，不合并。按可见路径和行号建立命中索引；同一搜索项内，同文件相邻、相交范围合并，超过 40 行时切成各含命中的不重叠段（如 10/20/30/40±8 覆盖 2–48 各一次）。完整、非字节截断的主读若请求路径或已核验的可见路径与命中文件完全相等，覆盖所需范围（含真实 EOF）、命中一致且能完整展示，则不另派发。不同搜索项的实际 `file_path`、`offset`、`limit` 全同也只补读一次，标明共享归属或错误。不做路径推断、直接文件访问或跨批缓存。
4. **先留主结果，再选补读。** 主请求默认最多 4 项，硬上限 8 项。先在每项内按文件轮转，再在搜索项间轮转。全批最多 4 个实际补读窗，每窗不超过 40 行；主结果和必要诊断放不下时不补读。若主结果能完整展示、但放不下补读省略提示，则保留主结果，仅用部分结果页眉和 `partial=true` 标记省略。按 UTF-8 计算省略提示和逐窗最坏错误开销，在轮转选出的前四个独立候选中优先保留最多能放下的窗口，同数时优先靠前的窗口。成功后再按实际体积选取能完整展示的窗口；超长窗口不阻挡后面的短窗口。
5. **按源码行序展示。** 可验证的连续窗口用 `> Line n: …` 标记命中，邻行保留原始 `n: …`；共享窗口中只合并相同的公开命中正文。其他搜索独有的命中用 `n: [see search k]` 指向该项；同一行有多个公开版本时，复用主读优先保留最短的相关预览，其他版本留在各自的搜索项。零上下文预览不改写与补读窗口无关的独立主读。窗口、归属和引用一起展示或一起退回原始命中，省略时标明部分结果和首个缺行的 `offset`。宿主 spill 也只保存经过上述可见性检查的报告；内联定位和取回提示计入预算，必要时缩短说明。不自动翻页、重试或再搜索。
6. **整个外层结果的 UTF-8 预算由 `slimAutoReadMaxOutputBytes` 决定（默认 8192 字节即 8 KiB，可配置 1024–65536，硬上限 65536）。** 标题、正文、诊断、继续提示以及可选 spill 的定位／取回提示都计入；按请求留空间，不让长结果盖掉本批的其他失败或进度。保留完整行号和可安全保留的路径／宿主取回提示，先保命中，后给上下文；装不下时明示省略。遇超长行或未知格式，不伪造路径、行号或 EOF。仅在能确认连续输出的情况下给下一 `offset`，不得越过首个未显示的行。中文、emoji、带空格的 Windows 路径计实际 UTF-8 字节，不切坏 Unicode 字符或路径定位。

**内容边界：** 只采用宿主最终的 `result.content`；结构化 `value` 中可用于一致性证明的信息最多证明已显示的原生结果，不能用于重构被隐藏的正文、命中或路径，包括原生长行预览隐藏的 canonical 尾部；`summary` 只报告计数与状态，不提供隐藏正文。可选宿主 spill 保存的“完整可见报告”同样只含可见的原始结果与补读上下文，绝不保存隐藏的 canonical 尾部或仅存在于 `value` 的内容。下游原生结果疑似改写、原生 spill／部分结果、未知格式、证明失败或不可确认定位时，只显示可见文本，明确告警并在 `summary` 中体现，提示用原生工具窄范围核对，不自动派生新读。宿主提供的 locator 指向已保存的报告或宿主结果，不是本工具的文件快照副本；重查当前文件不等于恢复旧快照。

**会话边界：** 内层执行省略 `log`，只让外层结果进入会话模型上下文；宿主执行、审核和文件观测事件仍走原流程。不能用“无内层工具结果日志”换取放宽权限。`run_code` 的程序值及内层日志不属本工具优化范围。

### 可选宿主 spill（默认关闭）

`slimAutoReadSpill` 默认 `false`，不新增 spill 后端；仅复用宿主通过 `ctx.get('spillStore')` 提供的服务。仅当以下条件**全部**满足时才保存：

- `slimAutoReadSpill` 为 `true`；
- 宿主 `spillStore` 可用且提供 `saveText`；
- 当前会话 ID 与调用 ID 有效；
- 内联输出确实因 `slimAutoReadMaxOutputBytes` 预算被截断。

满足时，通过宿主 `spillStore.saveText` 保存完整的可见报告：只包含可见原始结果与补读上下文，绝不含隐藏的 canonical 尾部；工具来源为 `slim_auto_read`。保存成功后，只在内联文本末尾追加有界的 locator／取回提示，提示也计入字节预算，整个结果仍不超过 `slimAutoReadMaxOutputBytes`。只缩短说明，不截断定位或源码行；必要时重新按整行计算首个缺行。完整定位与必需诊断无法同时容纳时保留普通部分结果和回查提示。原生检索的取回提示同样整条保留或省略。

未开启 spill、输出未超预算或服务不可用时不保存；`spillStore`／会话 ID／调用 ID 缺失或保存失败时，静默退回普通的内联部分结果，**绝不使工具失败**。这里不清理或迁移宿主保存的结果，也不新增取回工具。

## 结构化结果与告警

外层结果除供模型阅读的 `text` 外，还返回结构化输出值 `summary`，字段为 `requestCount`、`errorCount`、`unverifiedCount`、`partial`、`complete`；模型上下文只渲染 `text`，不渲染 `summary`。

未核实的主结果必须明确告警并计入 `unverifiedCount`，包括过短或疑似改写后的短输出；证明失败同样告警，不是只在截断时提示。`complete` 仅在主结果零错误、未核实主结果为零且无部分/截断告警时为 `true`。`partial` 标记存在部分或截断告警。

## 宿主与审批证据

- [Native 宿主探针](../test/slim-auto-read-host.test.mjs) 已用安装的 DSH **0.4.0-rc.1** 注册表、执行管线及原生 `read` / `grep` 验证底层接缝：同 Agent/步骤、审批与 guard 路径、文件观测、取消、旧定义被撤回时拒绝，以及内层原文不重复写入工具结果。工具声明 `isConcurrencySafe`，探针另以真实的两调用批次和屏障验证两者实际重叠执行，而不只检查静态标志。也验证了 `post-execute` 改写 `content` 后，旧 `value` 仍可能含原文，不能把它送回模型。审批 answerer 和非本地 host 解析在此用桩，不是已验证真实远程或 Web 审批 UI。
- 同一[宿主探针](../test/slim-auto-read-host.test.mjs) 使用内存会话、真实 Agent、官方 Node 运行时和 PTC 注册表。根、`designer` 和 `fixer` 均通过一个 `run_code` 完成两次 `read` 和一次 `grep`，共用真实 Agent、步骤与根 token。缺少任一绑定不会启动读取；guard 拒绝、取消、撤下或同名替换均不执行被拒工具。恢复权限不改变旧步的绑定。只改写 `content` 时，文本和非纯文本两例均只报告完成调用数。
- [正式入口测试](../test/host-ptc-registration.test.mjs) 加载包入口，在安装版注册表核对 PTC 的 SDK 与绑定列表、同名外来定义、Native/PTC 切换与卸载，并实际执行根 Native 和 `explorer` 合成 Native 批读。
- 对照：[独立注册探针](../test/slim-auto-read-host.test.mjs) 显式注册包装器，嵌套直读、搜索补读均拒绝，PTC 根直接经 `ctx.tools.execute` 调 `read` 得到 `UNKNOWN_TOOL`。探针单独调用的 `restrictPtcSlimAutoRead` 只验证可见性，不是正式接线或嵌套派发。`explorer` 在过滤后的 Native 根实际完成直读和搜索补读，返回 `text` 与 `summary`；脱敏后的搜索不补读。
- rc.4 的 Auto Review 要求在日志找到当前根 `tool/call`。无内层日志、独立身份的子调用在该权限模式下可能被宿主拒绝；保留它的拒绝，不关闭审核、不伪造调用日志或身份。真实交互审批与审计关联未验证，不默认启用。
- 可用时保留原生 `read` / `grep` 兜底。要回滚，在设置页常显区块关闭标为“启用 slim_auto_read”的工具开关，或显式保存 `slimAutoRead: false`（会即时撤下工具）；关闭 auto-slim 总开关也会撤下工具但保留子偏好。删除该字段会回到默认开启，不能用来关闭工具；关闭 `slimAutoReadSpill` 只停止后续保存，不清理宿主已保存的结果。无需清理历史或迁移状态。试点或切换前后使用新会话对照，避免工具 schema 切换污染旧会话的缓存样本。

## 验收与度量

- **回归**：默认注册、显式关闭与总开关关闭（即使子偏好为 `true`）、保存后的动态注册/撤下、重复事件不重复注册与卸载清理；所有角色（根、写角色、`explorer`/`oracle`/`observer`、`librarian`、议席与独立合成器）在 Native 与 PTC 策略面获得与 `read` 相同的 `slim_auto_read` 授权，未知角色拒绝；普通只读专家、`librarian` 与议席只接受插件自有定义（含 origin 派生副本），外来同名全局工具被拒绝且不作为议会锚点，议会只固定 `mode: 'owned'` 锚点，`platform_search` 仍仅随 `librarian` 策略列出并沿用另一插件的自身授权；本地 Native 直调与合成 Native 根（无 `exec.parent`）可执行，正式入口在真实 PTC-only 面不提供自有 SDK 绑定，单独注册下的嵌套调用与非本地 `exec.host` 以 `TOOL_CONTEXT_UNAVAILABLE` 拒绝；设置页专用区块常显且开关标为“启用 slim_auto_read”/“Enable slim_auto_read”，含三项数值输入（请求数、读取行数、输出字节）与两个复选框（对齐宿主 `readLimit`、spill）；总开关关闭时工具偏好显示关闭/禁用但保留已存值，`slimAutoRead` 关闭时预算、对齐与 spill 控件禁用而偏好保留；混合请求与顺序；`slimAutoReadMaxRequests` 默认 4、范围 1–8，`slimAutoReadMaxReadLines` 默认 80、范围 1–500（省略 `limit` 时取 `min(40, 该值)`），`slimAutoReadMaxOutputBytes` 默认 8192、范围 1024–65536，以及硬上限 8/500/65536，预算覆盖所有文本、诊断、补读提示、继续提示、窗口合并及上限；`summary` 的 `requestCount`/`errorCount`/`unverifiedCount`/`partial`/`complete` 与仅向模型渲染 `text`，`complete` 仅在无主结果错误、无未核实主结果且无部分/截断告警时成立；未核实、过短或疑似改写后的短输出与证明失败均明确告警并计数，不只在截断时告警；成功且无部分失败的 `grep` 预览（含以 ` (line truncated)` 结尾的长行）可用可见内容完成证明并规划上下文，不依赖隐藏 canonical 尾部；无命中、宿主错误、取消、权限拒绝、部分结果、旧定义、中文/emoji/Windows 路径、下游改写不再取回原文；宿主 `readLimit` 对齐默认开启且为 best-effort：能从宿主 `read` 工具可见的 `limit` 参数说明解析 `Defaults to <N>` 时，主读取与补读上下文收紧到 `min(请求值, 宿主 readLimit)`（只收紧不放宽）；描述缺失或发现失败时请求原样交给宿主校验并可能被拒绝；关闭对齐时按配置值原样发送；不依据运行时错误文本重试。`slimAutoReadSpill` 默认关闭：仅在开启、宿主 `spillStore` 可用、会话/调用 ID 有效且输出确因输出预算截断时，通过宿主 `spillStore.saveText` 保存完整可见报告，来源为 `slim_auto_read`，只含可见原始结果与补读上下文、不含隐藏 canonical 尾部，并追加仍受 `slimAutoReadMaxOutputBytes` 限制的有界定位/取回提示；关闭、未超预算或服务不可用时不保存，store／会话／调用 ID 缺失或保存失败静默退回普通内联部分结果且不使工具失败，不新增 spill 后端；声明 `isConcurrencySafe`，以真实两调用批次/屏障验证重叠执行。用真实 Native 管线比较一次可验证的「原生搜索 + 定点读取」与新工具：关键命中/行号相同，统计外层工具往返和内层工作，不拿离线调用数冒充模型请求数。
- **实测后再推广**：A = 当前；B = 原生预算 + `grep` 后定点 `read`；C = 启用新工具但原生入口仍在。相同任务、文件快照、宿主、provider/model、采样、工具权限及缓存条件，交错运行，记录完成率及证据准确性。按根和相关子会话合计**实际累计输入、未缓存输入、缓存读/写及上报覆盖率、模型请求、原生调用、重读/取回和失败**；C 的 schema 与回退成本都计入。缺失缓存字段不当零。达到同等完成质量、累计输入低于 B、未缓存输入不增加，才值得扩大试点。没有真实 usage 时只报告离线指标。

## 参考方案

| 来源 | 借鉴 / 不移植 |
| --- | --- |
| [dsh-tool-token-optimizer：执行后处理](https://github.com/bigfatdsh/dsh-tool-token-optimizer/blob/221fd573c20dc191287c08478d1c0eb173ca7639/lib/index.js#L399-L462) | 新结果只处理一次，预算内保真；不加全工具后处理，也不新增自有 spill store（仅可选复用宿主 `spillStore`）。 |
| [dsh-token-saver：grep 折叠](https://github.com/LoveDoLove/dsh-token-saver/blob/b9563085a361a44800d8015238bcc161bc6ab832/src/lib/fold-grep.ts#L23-L119) | 先保匹配与定位；不对已经分组的原生结果重跑正则或引入通用过滤器。 |
| [dsh-compressor：历史替换](https://github.com/lifeodyssey/dsh-compressor/blob/76b39ab7ff2f5c4c847ef93f793e3d2e7bb0a3ce/plugins/dsh-compressor/src/session-rewrite.ts#L146-L219) | 取回/回查要明确；不做历史替换、不加取回工具。 |
| [Awesome Optimizer：v5 迁移](https://github.com/Jaylor-Wang/dsh-awesome-optimizer/blob/v5.1.0/README.md#L13-L26) | 旧 `find_and_read` 作为合并调用的对照思路，v5 已移除；大纲导航仅在数据显示频繁无效翻页时单独评估。 |
