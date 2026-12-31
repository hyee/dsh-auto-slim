# 设置界面调整方案

本轮只出方案，不改代码。目标是最小改动：去掉旧预览、整理方案栏、把“外部工具范围”做成每行内联控件，并让它在专家和议会成员上都真实生效。

## 默认口径（如无异议按此实现）

1. “外部工具范围”仍指外部 **MCP 服务** 的粗粒度范围，控制哪些服务定义会暴露/加载给成员以节省 token；不改内置工具、Shell、技能和网页检索。
2. 专家六个角色（含 designer / fixer）都显示该控件；议会五个席位和独立合成器都显示。
3. 默认“全部”；缺失或非法的旧值按“全部”处理；列表里不存在的服务 ID 不报错、忽略；空列表是用户明确选择“不用外部服务”。
4. 它只是节省上下文的可见性/加载过滤器，不新增一套权限系统；宿主授权、只读角色现有安全底线、成员权限标签的细粒度授权继续生效。
5. 默认方案不可删除/重命名（沿用现有“默认方案”不可改名的规则）；重命名不改变方案 id。
6. 备份/恢复走 JSON 文件；恢复只载入草稿，仍需点“保存更改”落盘。

## 1. 通用标签 · 高级工具：备份 / 恢复

现状：`client.js` 的 `Advanced` 内有 `Preview`（旧配置导入预览），本地统计 JSON，不读写设置；`preview()` 与 `preview/paste/inspect/invalid/count/fixedCount/fallbackCount` 等文案只服务它。

改动：
- 删除旧预览组件、本地 `preview()` 和对应文案；`Advanced` 摘要不再显示“· 旧配置导入预览”。只删 UI 和本地预览逻辑，`lib/compatibility.js` 的宿主兼容逻辑保留。
- 在同一高级工具区域放一组“备份 / 恢复”操作，不再套折叠层。
- **备份**：把当前页面可见的完整配置（有草稿则含未保存改动，否则为当前主机配置）下载为 JSON 文件。只包含插件设置，不含会话覆盖、用量、模型密钥。建议格式：`{ "format": "dsh-auto-slim-settings", "version": 1, "config": { ... } }`。
- **恢复**：选择 JSON 文件后先整体解析和校验；合法则替换为草稿、清空模型测试状态，并提示“点击保存更改后生效”；非法则在操作区报错，**不修改**当前草稿或设置，不做部分恢复。只读、保存中、冲突时禁用这两个操作。
- 校验至少覆盖：JSON 可解析、格式标记与版本、配置对象、`schemes` 为数组且 id 唯一、`activeScheme` 存在、各已知字段类型/范围合法、`externalTools` 与 `memberPermissions` 合法、禁止原型键/可执行表达式。缺失的可选字段按默认值处理；旧字段按现有草稿规则保留。可设一个宽松的文件大小上限（如 4 MiB）防止误选大文件。
- 若当前有未保存草稿，恢复前确认覆盖；备份不应触发保存请求。

涉及：`client.js`（`Advanced`/删除 `Preview`、新组件）、`client.js` 语言表、`test/client.test.mjs`。

## 2. 通用标签 · 方案栏

现状：`Schemes` 的方案选择/新建/复制在“启用专家委派”同一 flex 区域；非默认方案另有“方案名称”输入行和删除/确认/取消按钮。

改动：
- 删除“方案名称”整行（输入框及原先挂在这一行的删除确认控件）。
- 第一行保留总开关；第二行单独放：`当前方案` 下拉框 + `新建` + `复制` + `删除` + `重命名`。修正 `.preset-fields{display:contents}` 等布局，确保方案栏独占下一行。
- **删除**：仅非默认方案可用，默认方案的按钮禁用并保留说明；保留现有两步确认（删除 → 确认删除/取消）、提示语和“从草稿删除并切回默认方案，保存前可放弃草稿”的行为。
- **重命名**：仅非默认方案可用；点击后显示一个预填当前名称的行内输入框，确认/取消后才改动草稿的 `name`（不改 id、不改内容）；空名称沿用现有回退显示为方案 id 的规则。切换方案时清掉未提交的重命名状态。
- 两个操作在只读、保存中、配置冲突时保持禁用。

涉及：`client.js`（`Schemes`、样式、文案 `helpName/helpRemove/helpConfirm/deleteWarning` 及新 key）、`test/client.test.mjs`。

## 3. 专家标签 · 外部工具范围内联

现状：只有非写角色（explorer/oracle/observer/librarian）在展开后的 `<details>` 里显示“外部工具范围”选择器和 ID 文本框；`designer/fixer` 完全没有控件。

改动：
- 六个专家角色展开后的配置区都显示：同一行 `外部工具范围` + 紧邻的下拉框（`width: 5rem`），不要单独的折叠 `<details>`。角色本身的展开/收起保持不变。
- 下拉只放短选项（如“全部”“自选”）；完整说明放 `aria-description`/提示文本。选“自选”时在下一行显示服务 ID 文本框（按需出现，但选择器本身始终可见）。
- 替换现有 `.role-advanced` 内的工具范围区，复用同一组件，避免专家和议会各写一套。

## 4. 议会标签 · 所有模型配置补范围

现状：议会只有席位模型、独立合成器模型（用主模型合成时不显示）；二者都没有 `externalTools` 字段/控件，运行时常量按“全部”处理。

改动：
- 为五个席位（`council.seats.<id>`）和独立合成器（`council.synthesizer`）增加同款内联控件，放在各自模型配置旁；共用上面的内联组件和 5rem 样式。
- 不按 fallback 单独配（席位/合成器没有 fallback 范围）；主模型合成没有独立模型，不显示合成器范围；Auto 判断模型不在议会标签，不处理。
- 控件禁用/显示跟随现有模型配置（议会关闭、席位关闭、改用主模型合成等）。

## 5. 让“外部工具范围”真实可用（重点/易漏）

数据与默认值：
- 专家已有 `specialists.<role>.externalTools`（默认 `'all'`）；为席位、合成器补同一字段，默认 `'all'`，缺失/非法值归一为 `'all'`。
- 同时更新：`lib/settings-schema.js`（`councilSchema` 的成员 schema）、`lib/normalize-config.js`（`SEAT_DEFAULTS` 及席位/合成器归一化）、`client-src/settings-draft.js`（`seatDefaults`、`completeScheme`、`projectionIssue`、保存前清理 ID）并运行 `node scripts/build-client.mjs` 重新生成 `client.js` 内嵌块。
- `lib/settings-schema.js` 的配置仍走 `Config`；`DESIGN.md` 的配置表同步补字段。

运行时链路：
- 现在 `lib/orchestrator.js` 的 `externalToolsOf()` 对 `council`/`councillor` 直接返回 `'all'`；`lib/tool-policy.js` 的 `readOnlyServices()` 同样跳过席位/合成器。改为统一解析：专家取 `specialists[role]`，席位取 `council.seats[id]`（角色名 `councillor-<id>`），合成器取 `council.synthesizer`。
- 结果为 MCP 服务列表时，只暴露/保留这些服务对应的 MCP 工具；在 Native、PTC 绑定、按需 `load_tools` 路径都不能把范围外的服务加载进来。仅存在字段或只改 UI 不算完成。
- 写角色（designer/fixer）也要过滤其 MCP 工具，但**不要**引入“可信只读服务”清单等额外只读要求，也不能影响其原有写/Shell 工具；只做范围过滤。
- 范围变化必须进入 `memberPermissionKey`，让新子会话/新议会场次重新计算工具面；已开始的任务/会议仍按固定时的配置，不热改。
- 与成员权限标签的关系：成员权限继续按成员组控制具体工具；同时配置时外部工具范围仍生效（交集）。即使用自定义权限名单显式选中了 MCP 工具，也要受该模型的外部工具范围限制。
- 保留只读成员现有底线：不能借这个开关让只读角色拿到写能力或放宽现有可信校验；除此之外不新增硬拒绝。

风险点（实现时必须验证）：
- 写角色默认保留宿主继承工具，PTC 下可能保留 `run_code` 外层；要确认范围外的 MCP 绑定和按需加载同样被过滤，否则只对 Native 生效。
- 席位/合成器的权限键、注册表 claim、根上下文刷新都依赖 `memberPermissionKey`；别只改 UI 或只改 `externalToolsOf`。

## 6. 测试与文档

测试：
- `test/client.test.mjs`：旧预览断言改备份/恢复；非法 JSON、错误格式/版本、非法 schemes、失败不改变当前草稿、恢复后需保存；方案栏新顺序、删除确认/取消、默认方案禁用、重命名确认/取消与保存；六个专家、五个席位、合成器都有内联选择器；写入 5rem；不再有工具范围的折叠 summary。
- `test/client-draft.test.mjs`：席位/合成器默认 `externalTools`、缺失/非法旧值归一、列表清理、保存保留未知字段。
- `test/normalize-config.test.mjs` / `test/config-store.test.mjs` / 必要时 `test/package.test.mjs`：schema、旧配置兼容、默认 `'all'`、非法值回退。
- `test/tool-policy.test.mjs`：席位/合成器范围、写角色范围、与成员权限交集、权限键随范围变化。
- `test/orchestrator.test.mjs`（以及 `test/council.test.mjs` / `test/council-execution.test.mjs` / 相关 PTC 测试）：角色到配置的映射、Native/PTC/按需 loader 的范围过滤、范围外不可见/不可加载。
- 收尾：`node scripts/build-client.mjs --check`，再跑现有 `npm test`（或仓库约定的 `npm run check`）。

文档：
- `DESIGN.md`：配置表（席位/合成器 `externalTools`）、删除旧预览段、补备份/恢复与范围生效说明、MCP 信任/成员权限段落同步。
- `README.md` / `README_en.md`：只更新用户手册层内容（如何备份恢复、方案删除/重命名、外部工具范围在哪/默认全部），不写配置格式和内部校验细节。

## 明确不做

- 不改成员权限标签的交互/分组，不把两层合并成一个复杂的权限矩阵。
- 不为外部工具范围增加逐工具复选框、策略表达式或新的后端接口（备份恢复走现有 config form）。
- 不保留“旧配置导入预览”；不额外兼容其他历史导入格式。
- 不改主模型、Auto 判断模型、会话菜单、Token 统计等无关区域。

## 需在实现前确认的 3 个默认决定

1. 备份/恢复用文件下载/选择，恢复只进草稿并需保存（不是点一下立即写入主机）。
2. “外部工具范围”只过滤 MCP 外部服务；若还想覆盖内置工具/网页检索，请明确说，范围会明显扩大（当前成员权限标签已承担那部分）。
3. 六位专家（含 designer/fixer）全部加该控件，而不是只给原来有控件的只读角色加样式。
