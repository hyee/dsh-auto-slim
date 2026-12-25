# dsh-auto-slim

[English](README_en.md) · **设计文档：[DESIGN.md](DESIGN.md)**

`dsh-auto-slim 0.1.0-alpha.6` 是面向 **DeepSeek Harness（DSH）`0.3.0-rc.4`** 的专家委派（Slim）、议会评审、Auto Level（自动推理强度）与 Token 用量插件。当前为本地研究构建（`private: true`，不在公网 npm 发布），MIT 许可。

## 用途与来源

- **Slim（专家委派）**：以 [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) 的角色分工理念为蓝本、直接派生自 [dsh-opencode-slim 1.1.5](https://github.com/liuliwang/dsh-opencode-slim)（上游谱系还包含 [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode)）的 DSH 版本。它让主模型（Orchestrator）专注规划、权衡、整合与决策，把边界清楚的自包含子任务交给不同专长的子代理，减少主会话上下文膨胀。Slim 不是模型压缩。
- **Auto Level**：按任务为既定目标模型选择推理强度（`reasoningEffort`），只调档位、不换模型；支持无额外调用的本地规则与可选判断模型，并以逻辑任务预算去重。
- **Token 用量**：按需汇总当前会话及真实子代理会话树的已上报 Token、缓存命中率和模型/角色/强度分布，单独展示 Auto Level 统计与选档判断/任务便签的 Token 开销；不计算价格。
- **议会评审**：只在用户明确要求时召开，由多个只读席位独立作答，再由独立合成器或主模型核验汇总。

上游与派生说明见 [NOTICE](NOTICE)（本项目未获上游作者背书），许可见 [LICENSE](LICENSE)。完整设计、状态机与精确边界见 **[DESIGN.md](DESIGN.md)**。

## 安装与界面入口

### 安装与隔离

- 仅声明兼容 **DSH `0.3.0-rc.4`**。请用**独立 profile** 安装试用并备份配置。不要与 `dsh-opencode-slim`、`oh-my-dsh-slim`、`dsh-auto-effort`、`dsh-token-usage` 同时启用，或与其他占用 `orchestrator`、`pipeline`、`council`/`councillor` 工具名的插件并存；检测到冲突时插件会拒绝挂载相应入口。
- Web/自建 profile 使用官方 `dsh plugin`（内部调用 pnpm）。桌面版 `desktop` profile 由桌面应用管理，npm CLI 会拒绝，请用桌面应用内插件管理。执行前确认 `DSH_HOME` 指向目标环境；无全局 `dsh` 时可用 `node <DSH安装目录>/node_modules/@deepseek-ai/dsh/lib/bin.js` 代替。

```sh
# 本地目录 link 安装（开发用，pnpm link 到源码目录）
dsh plugin --profile <profile> add /绝对路径/dsh-auto-slim

# 或离线打包安装（安装的是包副本）
npm pack --offline --ignore-scripts
dsh plugin --profile <profile> add ./dsh-auto-slim-0.1.0-alpha.6.tgz
```

安装器会识别 `dsh.bundle` 并加入组合包列表。安装/更新后优先走 HMR；若提示需重启或未生效，重启目标实例并**刷新浏览器**。仅改源码或打包不会自动更新正在运行的 profile——尤其当它的依赖链接到另一个快照目录时（本机 `F:\dsh` 当前即如此）。无启动令牌直接访问 `4080` 返回 HTTP 401 是正常保护。

### 测试配置的模型

在 **设置 → 专家委派 → 模型可用性测试** 点击 **测试模型**。它检查当前页面的配置（包括未保存改动），列出主模型、当前方案启用的专家及备选、启用的议会席位和合成模型各自的结果。继承项用 DSH 默认模型测试，不读取当前会话。

对使用动态 Auto 的配置，模型响应与 Auto Level 选档分开报告。判断模型必须为示例任务返回目标模型支持的档位；不会因本地规则兜底而显示通过。使用本地规则或目标没有声明档位时，不发判断请求。测试可能产生供应商用量，但不发送会话内容、不保存配置，也不计入会话统计；可取消。

固定模型可单独设置 **温度（0–2）**；留空用供应商默认。专家及备选、议会席位、独立合成器和固定的 Auto Level 判断模型均支持该选项。测试会用所填温度发送请求。**代理跟随宿主**：当前 DSH 版本只支持宿主级 HTTP/HTTPS 代理，不支持按角色、按模型单独指定代理，也不支持 SOCKS5。

### 界面入口

| 位置 | 作用 |
| --- | --- |
| **设置 → 专家委派 / Delegation** | 全局默认：总开关、专家优先、策略、主强度与 Auto、角色方案、议会、可信只读 MCP。点“保存更改”后下次相关操作生效，不改已发请求或进行中会议；并发修订冲突拒绝覆盖。底部固定栏提供中英双语悬停/聚焦帮助。 |
| **模型菜单 → Auto Slim** | 仅当前会话的开关 `enabled` 与思考等级 `mainEffort`，不写全局配置。开启开关即设为动态 Auto；有 `storageDomain` 时持久化，否则仅进程内存。 |
| **输入框上方委派进度** | 子任务阶段、尝试/备选与 steer 回执的只读近期快照。`running` 需真实启动证据；空白不代表未启动。 |
| **会话 `Token 用量` / `Tokens` 标签页** | Token 总览与分组、议会下钻、Auto Level 统计、Auto Token 开销。打开/切会话读一次，之后仅手动刷新。 |

## Slim：专家委派指南

### 默认行为与快速开始

默认总开关开、`specialistsFirst` 开、策略 `balanced`；六名专家全启用且都是 **`model: 'inherit'` + `effort: 'default'`**（用主模型、子模型默认强度）；主模型 `mainEffort: 'dynamic'` 且 `auto.mode: 'local'`；议会开启独立合成，启用 `alpha`/`beta`/`gamma` 三席，席位和合成器均为 `inherit`/`inherit`。

**因此默认没有选档判断或任务便签的额外模型调用**：主模型用本地规则调档，专家默认仍用默认强度，议会不请不开。

1. 在设置页按需给角色固定模型或改强度并保存。
2. 对话中说明分工，例如：“用 `explorer` 只读定位登录刷新的调用链”、“让 `fixer` 在 `src/auth/` 内修空值并补测试，报告命令和退出码”、“让 `designer` 修移动端按钮重叠”、“用 `librarian` 查该 API 的引入版本并引用官方文档”。
3. 在输入框上方看进度；需要用量数据时打开 Token 页点“刷新用量”。

### 角色、权限与选模型建议

模型优先级是**选角色和配模型的建议**，插件不会自动按排行榜替你换模型；实际模型由方案的模型来源和备选决定。

| 角色 | 适合任务 | 权限与实际工具 | 模型建议 |
| --- | --- | --- | --- |
| **`explorer`**（探索） | 快速检索、调用链、代码库摸底、长上下文阅读 | **只读**：`read`/`glob`/`grep`、`report_to_parent`、获准只读 MCP | 速度与成本优先 |
| **`oracle`**（顾问） | 架构取舍、深层根因、风险评审、反复失败的分析（非例行检查） | **只读**：同 `explorer` | 能力优先 |
| **`designer`**（设计） | 前端实现、布局/视觉/动效/响应式与交互打磨 | 可写文件、可在宿主授权下运行命令/检查 | 前端/视觉能力优先 |
| **`fixer`**（实现） | 按明确规格做有界修改，**编写/补充并运行测试**，报告精确命令、退出码与跳过项 | 同 `designer`（可写、可跑测试） | 性价比优先，失败再升级 |
| **`observer`**（观察） | 定位面向截图/图表/PDF/OCR | **只读**：同 `explorer`；当前**无 `read_image`**、Shell 或附件转发 | 视觉能力优先 |
| **`librarian`**（文献检索） | 官方文档、版本差异、一手示例与可追溯引用 | **只读禁执行**：`read`/`glob`/`grep`、宿主已有的 `web_search`/`web_fetch`/`exa_search`/`exa_fetch`、`report_to_parent`、获准只读 MCP | 性价比优先 |

共通规则：

- 子代理**看不到父会话历史**（`inheritContext: true` 拒绝），`prompt` 必须自包含。所有插件子代理都不能再委派（`subagent`/`subagent_fork`/`workflow`/`orchestrator`/`slim_council`）或调用 `ask_user_question` 直接问用户；最终结果以普通答复交付。
- 中途上报用普通专家专属的 `report_to_parent`（`kind` + `message` ≤4,000 字符）：`blocker`/`decision_needed` 走紧急通道、可唤醒父会话；`evidence` 静默排队、不唤醒（不支持静默发送则报错，不改走唤醒通道）。`accepted` 只表示请求投递，不表示父已读或任务完成。根会话直接给插件子代理发 `send_message` 会被守卫拦截，改走 `orchestrator` + `childId`。
- 每角色/席位/合成器可填最多 **8,000 字符**附加提示词，附加在内置规则后，**只给建议、不改权限**；留空用默认，勿写密钥。
- **只读 MCP 需双重许可 + 宿主允许**：角色 `externalTools` 允许服务且全局 `externalToolPolicies` 把该服务标为 `read-only`（它只限制只读角色的 MCP，不管网页检索或写角色）。**服务一旦标为只读，其全部 `mcp__*` 工具都会通过本插件过滤**，不看 `get_`/`delete_` 前缀——只把整套工具确实只读的服务加入全局可信列表（列表为空则只读角色无 MCP）。

### 模型、强度、备选与方案

- **模型**：`inherit`（派发瞬间的主模型）或固定 `{ provider, model }`。
- **强度独立设置**（模型 `inherit` 时也能改）：`default`（模型默认）、`inherit`（读父会话已解析请求头的有效档位，父当前模型须与请求头一致且子模型支持，否则回子模型默认）、`dynamic`（动态 Auto）、原生 `auto`（仅模型提供时）或目录手动档位。手动档严格复核、不支持即报错不偷降。注意普通角色默认 `default`，议会默认 `inherit`。
- **备选**：最多 3 条（连主选最多 4 个候选），每条有独立 `effort`，可配在 `inherit` 主模型上；完全相同的供应商/模型/强度去重，同模型不同强度算不同备选，空白项解析时跳过。
- **方案（Scheme）**：打包六名普通专家设置，可新建/复制/重命名/切换/删除非默认方案；默认方案 `default` 不可删。切换方案只影响之后的新委派，不改议会和运行中任务。

**备选安全条件**：预检失败、证明未启动且释放认领的启动拒绝、只读角色启动后的已核实非取消失败可切换。`fixer`/`designer` 启动后失败还须真实 `start`+`end` 证据且只调用过 `read`/`glob`/`grep`（有写、Shell、MCP 或未知工具即不重派）。取消/`aborted`、状态未核实、台账拒绝/写盘失败、后台模式已确认运行之后都不切换。此外，若已核实的当前子轮由适配器报告 **`AMBIGUOUS_DELIVERY`**（供应商是否已收到请求不确定），**只读和写角色都禁止自动换备选或重放**，返回 `CHILD_ERROR` + `causeCode: 'AMBIGUOUS_DELIVERY'` 与固定核对指引（不回传供应商原始错误，后台结算通知同样只带固定原因与指引），进度显示“请求送达不确定，请核对后再试”。容量满或失败不转移归属，只有用户明确取消或改派才释放。

### 策略、范围与调用方式

- `specialistsFirst`（默认开）在主会话隐藏原生 `subagent`/`subagent_fork`/`workflow`；若宿主不支持隐藏，插件拒绝注册 `orchestrator` 以免混用，设为 `false` 可并存。策略 `conservative` 只派低难度自包含任务、`balanced` 默认委派自包含子任务并并行独立任务，二者都是提示引导；`aggressive` 额外启用每用户轮次门控：本轮首次拿到 `orchestrator` 的 `completed` 或 `accepted` 前，主会话不能自调写入/补丁别名、Shell、代码执行或原生委派工具（只读查询允许）。`accepted` 当轮即解锁（哪怕子任务后失败），且仍拦不住纯文本直答。
- **新任务**：最少 `role` + 自包含 `prompt`，写任务建议给 `scope`；`description` 只是标签。未用可选参数省略，不传 `childId: ""`、`pipeline: []`，按返回的 `field`/`nextAction` 修正而非原样重发。
- **`scope` 与写入协调**：非空声明范围解析为物理路径后与其他活跃声明范围重叠，会在派发前报 `SCOPE_CONFLICT`；`scope` 本身不是沙箱，不在运行时硬拦所有写或 Shell。另有一层租约只拦截活跃本地 `fixer`/`designer` 的原生 `edit`/`write` `file_path`（碰到其他活跃声明范围或目标租约则写前拒绝；放行即记临时租约，不扩大权限），**不覆盖** `apply_patch`、写别名、Shell、MCP、父会话或远程路径。拒绝不自动重试/合并/回滚，父会话会收到去重的纯元数据 `file_conflict` 通知，须释放后重读再写。`scopeAudit` 仅在写角色首派/已完成流水线段有非空范围且 `completed` 时按工具调用给出事后提醒。
- **`childId` 继续工作**：

| 子会话状态 / `intent` | 行为与边界 |
| --- | --- |
| 正在运行（省略 `intent` 或 `'append'`） | **Steer** 排入 `next-step`，不新建 child/attempt/锁、不改模型强度；拒绝非空 `scope`；可用 `replaceMessageId` 替换同任务未投递旧 steer。显式 `append` 状态不符报 `CHILD_RUN_STATE_CHANGED`，不自动转为其他意图 |
| 已结束且确认空闲（省略或 `'continue'`） | **续派**只发增量并新建执行锁；须原父会话、同角色、同供应商/模型（换模型请新开），宿主支持改档 API 时强度可改；默认继承原 cwd 与范围（原范围非空时只能收窄） |
| `'spawn'` | 强制新开普通首派，不得与 `childId`/`replaceMessageId`/`pipeline` 同用 |

  续派和 `append` 返回 `accepted` 仅表示已排队/受理。Steer 回执为 `queued` → `delivered`（只有真实匹配的 `user/message` 入输入才记，不代表已读/已做）/`not_delivered`（确认入队前移除）/`unconfirmed`（撤回或状态不明，非终态）；空闲/卸载时尽力撤回，不保证宿主移除；回执只更新进度、不唤醒父模型。
- **流水线 `pipeline`**：串行执行 `{ role, prompt }` 阶段，各段重读配置并使用各自模型/备选/强度；后段拿到前段文本（上限 8,000 字符）而非父对话，顶层 `scope` 用于各段。任一段非 `completed` 或取消即停，`stages` 保留结果；与 `childId` 互斥，不用后台等待。
- **等待与容量**：普通直接首派确认真实运行后最多再等 **10 秒**，内完成则直接返回终态且无额外通知；超时仍在运行返回 `accepted`，插件在终态核实、写台账并释放锁后补**一次** `subagent-settled` 结算通知。`waitMode: 'background'`（仅直接首派）确认运行即返回 `accepted`，同样补一次。预检/判断/启动不计入 10 秒；返回 `accepted` 后原工具 signal 中止不再杀后台子任务。**`accepted` 不是完成**。普通首派容量满/未知分别报 `NO_CAPACITY`/`CAPACITY_UNAVAILABLE`，不排队、不先花判断预算。没有硬超时保证。
- **进度显示**：`running` 需台账运行写入与真实 `subagent/start` 对应；活跃项约 1.8 秒刷新，安静但父会话运行时约 12 秒慢发现，页面隐藏暂停清空，读取失败不留过期“执行中”。进度只供观测，不作接管依据。

## 议会评审（Council）

- **触发**：说“请用议会评审这个方案”或写 `/council 评审…`（`/council` 只是文本前缀，**不是注册的 slash 命令**；疑问句不触发）。插件与议会开启且工具已注册时，明确请求把根会话首个工具锁定为 `slim_council`（PTC-only 根可在 `run_code` 内调 `tools.slim_council`），进入工具体即解锁；不要求普通专家启用。
- **PTC 后台等待**：`run_code` 只负责启动议会并返回后台任务 ID，议会使用「最大等待（分钟）」设置，默认 99999 分钟，不受外层 `run_code` 的 10 分钟限制；待任务结束后用 `job_output` 读取结果，需要中止时用 `job_kill`。关闭所属会话或停止宿主会中止任务。若后台议会由主模型合成，使用合成时主模型的当前档位，不会跨轮临时改档。
- **席位与工具**：五席 `alpha`–`epsilon`，默认开前三席；每次须选 **2–5 个已启用席位**（省略则全选启用席）。各席只看到 `question`、共享 `evidence` 和自己的提示词，互不看答案；**只有 `read`/`glob`/`grep`**，无 MCP/Shell/写入/消息/委派/`report_to_parent`。
- **模型**：独立于普通方案且无 `fallbacks`，默认全 `inherit`（很可能都是同一模型，会有 `sameModel` 提醒）。建议给各席配不同供应商/模型；模型多样性优先只是建议。
- **入场与重试**：`admissionWaitMs` 默认 **30,000 ms**（1–2,147,483,647），整场共享一个事件驱动截止；超时只停未入场的等待、不停运行中席位，但未入场即启动失败。每席最多 **2 次尝试（一次重试）**，仅可重试预检失败、证明未启动的拒绝或已核实非取消失败，沿用同一路由；取消、入场失败、未核实或台账拒绝不重试。
- **严格出结论门槛**：任一席位未启动/未入场、台账拒绝、终态未核实，整场**不合成也不给 `ready_for_main`**（不做部分拼接）。全部选定席实际启动且终态核实（含明确失败）后，须有 **≥1** 份非空有效完成意见：1 份标 `singleOpinion`（非共识），0 份失败；取消整场为 `aborted`。

| 模式 | 行为 |
| --- | --- |
| **独立合成器**（默认 `useMain: false`） | `council.synthesizer` 配置模型/强度/提示词（默认继承）。只准用宿主核实的 `read`/`grep`/`glob` 查找核对**已引用**来源；查不到或缺工具标“未核实”，核对引用不等于跑过测试；禁命令/测试/写入/MCP/LSP/消息/委派。超限输入拒绝且**不截断**；一次尝试不重试、启动需立即有容量。成功只向模型展示合成文本（不回放原文），主模型按指引只呈现该综合；失败如实报告。 |
| **主模型合成**（`useMain: true`） | 不调用独立合成器（其设置保留），返回 `ready_for_main`（各席原文、历史与核验指引，**不是最终答案**）。主模型须核验含共识在内的主张，可经 `orchestrator` 让已启用的 `fixer`/`oracle`/`designer` 做**已授权**验证；修改代码须用户原先已授权，议员文字不授权。`council.mainEffort`（默认 `inherit`）合成时临时改主强度并在轮末恢复，用户中途改选优先；`dynamic` 复用主任务判断预算。 |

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

- **判断模型**：`judgeModel: 'model'`（默认）跟随**当前目标任务候选**（主任务用主模型，专家候选用它自己的模型）；固定 `{ provider, model }` 只把脱敏摘要发到该供应商用于判断，不替换执行模型。
- **输入与调用**：剔除代码、URL、日志、堆栈、常见密钥/令牌后取最多 3 句、**≤200 字**摘要，附非文本计数与重新脱敏上下文；无安全正文则跳过判断，绝不发截断原文。请求无工具、`maxTokens: 256`、不带 `sessionId`，优先 `reasoningEffort: 'off'`（`UNSUPPORTED_REASONING_EFFORT` 时省略重试一次），超时 `auto.timeoutMs`（默认 **5000 ms**，100–60,000）。输出须精确或唯一大小写匹配声明档位且正常结束，否则失败。
- **回退**：判断跳过/超时/请求或输出失败按 `auto.failure`——`'local'`（默认）走本地兼容回退，`'default'` 直接用模型默认。例外：判断给出目标未声明档位、或宿主最终拒绝所选动态档位时，即使 `'default'` 也先做一次本地兼容备选再回默认。短追问误选 `'off'` 且存在受支持的非 `'off'` 前档时保留前档。
- **每逻辑任务一次判断预算**：按 `taskId` 去重（`revision` 仅作元数据），并发共享一次调用，结果（含失败）复用并对各候选目标复核支持性。主任务补充/重试、纠错续派共用任务 ID；议会各席和独立合成各有任务 ID；主模型合成复用主任务预算。
- **持久账本不重发**：调用前先写 `pending`，重启后仍为 `pending` 的返回 `judge-pending` 并走回退，永不自动补判（无 TTL）。默认最多保留 2,048 条无 pending 完成记录，清理最旧项（非无限去重）。只有完全没有 `storageDomain` 才用内存账本；存储存在但故障/损坏/待迁移时拒绝判断和调度（fail closed）。

### 主会话手动优先与任务便签

- 主 Auto 在进收件箱前包装 `followup`/`steer`（不改已发请求），只判断真实用户文本并按序恰好投递一次；忙碌 `followup` 等空闲，忙碌 `steer` 同步直通不延迟。超时/失败仍原样投递消息一次（显式手动档失败标记会话 `failed`）；动态外层超时为规范化 `timeoutMs + 1s`。
- **手动改档立即接管**为“跟随手动”（记录 `manual`），此后改判断参数/角色/议会/全局默认都不恢复；要恢复动态 Auto，在该会话菜单重新选择 **Auto** 或关闭再开启会话开关。插件自身选档与议会临时改档不算手动。会话菜单写入会让未提交判断按最新选择重判一次；已提交/已发不改。关闭或卸载时暂存消息按序原样交给宿主（`whenIdle()` 未包装，可能提前为真）。
- **任务便签 `taskCard`**（默认关）：需主 `dynamic` + `auto.mode: 'model'` + `taskCard: true`，在非中止轮末异步更新；短追问/小问题跳过不覆盖。用户/助手脱敏摘要各 ≤200 字，无工具、`maxTokens: 160`、超时 `clamp(timeoutMs, 2000, 10000)` ms、同样 `'off'` 优先可省略重试，输出一行 **≤120 字**。仅存内存、失败留旧卡、晚到旧结果不覆盖新状态。

## Token 用量与 Auto 统计

### 刷新、范围与归属

- 打开 **Token 用量**、切会话或连接 epoch 变化时读一次，之后**只点“刷新用量”重算，不轮询**。走 owner 认证接口（`no-store`）；刷新单飞，`dataVersion` 不变就不重绘统计区、保留搜索/展开/焦点；失败保留上次数据和时间并提示过期。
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

### Auto Level 与 Auto Token 开销面板

**按 Auto 决策返回档位**按逻辑任务计数，将模型默认单列，不使用最终请求档位替代决策。只显示当前插件进程实际记录过的决策。

- **Auto Level 统计**只在当前插件进程内存有界保留，覆盖选 `dynamic` 的主会话/委派/议会动态任务（主模型合成不另建任务），不从旧日志补算。以真实 `assistant-stream` 开始作请求证据（请求头会被复用不算请求）。

| 指标 | 读法 |
| --- | --- |
| Auto 触发 / 实际应用 / 未确认 | 动态逻辑任务数 / 至少一次带有效请求配置的流开始的任务数 / 两者之差 |
| 回退 | 至少遇到一次回退原因的任务数（**可与实际应用重叠**） |
| 实际请求 | 按（请求会话、轮次、步骤、`attemptId`）去重的流开始数（一个任务可有多步，故可大于任务数） |
| 判断模型调用 | `auto-judge` 已记录调用总数（已上报+未上报+待确认），不是任务数 |

  “最终档位”只统计实际请求的显式档位或 `model-default`（统一显示模型默认，不猜适配器默认的具体值）/未确认；不一致记 `selection-mismatch`。回退原因按任务数计；最近请求显示最近 12 条（不含提示词与 ID），超容量上限会提示截断。
- **Auto Token 开销**：`选档判断`（`auto-judge`）与 `任务便签`（`task-card`）两卡，**只记真正开始的流**（预检跳过不计），按稳定 `callId` 在 `dsh_auto_slim_aux_usage` 逐记录去重（键哈希、不存便签文本），状态从 `pending` 单调升级，冲突重放不覆盖并告警。
  - 卡片 Token 只汇总已上报；`已记录调用` = 已上报 + 未上报（含非法）+ 待确认 `pending`。它们**不进会话总量或任何会话/议会分组**；算总消耗要把会话总量与 Auto 开销一起核对并留意缺口。旧未分型回调只在兼容表单列。
  - 无 `storageDomain` 用有界内存（4,096 条）并注明；持久域打不开、状态不可信或读取校验失败时标为不可用并警告，单次写入失败或冲突重放则计入未对账并告警，绝不拿部分内存冒充全量；启用记账前的历史标为不可追溯（不当零、不猜补）。

## 持久化、迁移、回滚与验证

### 存储速查

| 数据 | 位置与异常策略 |
| --- | --- |
| 全局设置 | 宿主设置存储 + 深冻结快照；读取失败保留上次已提交快照与修订号 |
| 会话覆盖 `dsh_auto_slim_sessions` | 存储缺失/打不开可退回进程内存 |
| 任务与判断账本 `dsh_auto_slim_tasks`（`per-record`） | 只存状态/哈希范围摘要/判断槽；完全无存储服务才内存模式，存储故障则 fail closed |
| Auto 开销 `dsh_auto_slim_aux_usage`（逐记录） | 只存计数与归属；无设施用有界内存，持久故障标不可用、写入/重放冲突记未对账 |
| 锁、租约、进度、回执、Auto 统计、跨轮上下文/便签 | **仅进程内存**，不是持久队列 |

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
npm test                                  # 未设 DSH_HOST_ROOT 时 1 项宿主存储探针跳过
DSH_HOST_ROOT=F:/dsh npm test             # PowerShell: $env:DSH_HOST_ROOT = 'F:/dsh'
npm run test:regression
npm run test:perf                         # 配置读取/失效语义，不是延迟基准
npm run test:host -- --require-host --host F:/dsh
npm run test:host:migration -- --host F:/dsh
npm run check
```

- **正式验收/CI 必须加 `--require-host`**：不加时若无宿主，`test:host` 打印 `SKIP` 且退出 0，`npm run check` 也会带 SKIP 通过。`--host` 优先于 `DSH_HOST_ROOT`；`--keep` 保留隔离临时 profile 供排查（勿上传发布）。
- 宿主烟测使用临时 profile 和本地内存模型，不调外部模型、不碰运行中的 `4080`；覆盖真实加载、PTC 工具面、原生/PTC 入口诊断、文件冲突拒写、路由和跨重启账本。迁移探针独立验证旧格式拒绝、离线迁移、重启零补判和回滚恢复。浏览器探针仅手动授权运行。
- **本次实测**（当前工作区基于 `638686c` 加文档与打包清单改动，宿主 `F:/dsh` 为 `0.3.0-rc.4`）：`--check` 通过；`npm test` 未设宿主根为 **999 过 / 1 跳过 / 0 败**，设 `DSH_HOST_ROOT=F:/dsh` 为 **1000/1000 通过、0 跳过**；严格 `test:host` 与 `test:host:migration` 均 **PASS（退出 0）**。这不代表运行中的 `4080` 已加载本工作区版本。

## 已知边界

- **P0-05 / S-01 未满足**：没有确定性的自然语言任务归属门控；普通委派靠模型显式调用 `orchestrator`，纯文本直答无法可靠前置拦截；`aggressive` 也有当轮解锁边界。
- **Observer 工具面窄于定位**：无 `read_image` 与附件转发，图像须能经允许的只读/MCP 工具读取。
- **无硬超时保证**；跨轮 Auto 上下文只覆盖主会话；锁/进度/回执/Auto 统计/便签多为内存态；`scope` 与租约不是 OS 沙箱。
- **统计只基于上报**且总览不含 Auto 开销；精确锁定 **DSH `0.3.0-rc.4`** 且按**单进程**协调，宿主权限与沙箱是最终边界。
