# 2026-12-30 复盘剩余工作

章节号对应本地 `session-review-2026-12-30.md`。§1.2 旧项已解决；§2.1–2.4 四项由本次调度修复跟进，不重复立项。

## 待开发

- [ ] **§3.1 区分批读不完整的原因。** 在 [slim-auto-read.js](../lib/slim-auto-read.js) 中按实际原因生成 `partialHeader`：原生输出未核验、本批预算省略、补读未完成；原因可并存，仅 `budgetTruncated` 时突出上限。
  - 扩展 [短文本用例](../test/slim-auto-read.test.mjs)：模拟首尾投影但合并未超预算，断言 `unverifiedCount=1`、`partial=true`、`complete=false`，不报预算省略、不从隐藏值还原正文。
  - 分别触发预算超限和 `context_lines` 补读未完成，核对提示与实际缺失一致。未见正文时按位置缩窗核对，不推断无匹配、不放宽校验。

- [ ] **§4.1 修正双语设置与无障碍帮助。** 同步 [client.js](../client.js) 的 `helpFirst`、`firstOn`、`firstOff`、`helpStrategy`、三档帮助、设置指南及键盘焦点说明。
  - 专家优先只控制是否隐藏原生入口（`subagent`、`subagent_fork`、`workflow`）；保守建议委派低难度、可独立描述的工作，均衡默认并行委派独立任务。两档均为提示，积极才检查本轮首次交接。
  - 在 [client.test.mjs](../test/client.test.mjs) 替换笼统的“不强制”断言，覆盖中英文 × 开关 × 三档；插件关闭或无启用角色时不宣称正在门控。

- [ ] **§4.1 修订 [DESIGN.md](../DESIGN.md) 的策略表及 P0-05 / S-01，不改门控。** 对照 [aggressiveActive、noteDelegationResult](../lib/delegation-gate.js) 与 [setMask](../lib/orchestrator.js) 核对以下行为：
  - 根会话启用插件和积极策略、角色路由非空且已注册编排器或窄委派入口时，检查首次交接。`slim_auto_orchestrator`、`slim_auto_delegate`、`slim_auto_resume` 的有效 `accepted` 或 `completed` 均可解除本轮限制。
  - 复核 [门控](../test/delegation-gate.test.mjs) 与 [编排器](../test/orchestrator.test.mjs) 用例：关闭专家优先并选积极时，入口可见但交接前拦受管写入、命令和原生委派，允许只读查询；失败、中止、取消待定和状态查询不解锁。
  - 只读委派或运行中追加获受理也算交接，不代表完成、授权或逐项委派。新用户轮重置，子任务通知不重置；开启专家优先时解锁后原生入口仍隐藏。
  - 按工具名判断，不解析命令意图。已核实的 PTC-only 根保留外层 `run_code`，内层按实际工具名检查；入口不可核验时自执行可放行，原生委派仍可能被拒。

- [ ] **§4.2④ 澄清选角色与模型成本。** 按 [roles.js](../lib/roles.js) 的 `roleRoutes` 修正设置中的模型优先级说明：调用方按职责选已启用角色，模型与强度由方案、继承和备选解析；双语帮助均不暗示可逐次指定模型或保证最低成本。

## 工作区已有，需单独合入或复核

以下提示、实现和相关测试已在工作区，需单独复核合入，不与调度修复混提，也不视为已上线。

- [ ] **§4.2① 职责边界。** 用 [角色测试](../test/roles.test.mjs) 复核 `roleSelectionGuidance`：explorer 定位证据；fixer 复现、修改并跑测试；oracle 根据证据诊断与权衡；designer 负责视觉交互；observer 做图像/OCR；librarian 查外部文档。混合任务同一路径只留一个写者。
- [ ] **§4.2② 只读能力。** 对照 [tool-policy.js](../lib/tool-policy.js) 和 `rolePrompt`，核对 explorer 的外部规范提示只引用本地可查资料，联网研究交给 librarian。只读角色不得写文件、跑命令或测试；保留可用媒体、技能及经授权的可信只读服务，不写死工具数量。
- [ ] **§4.2③ 并行入口。** 复核 `slimRoutingPrompt` 和编排器测试：独立普通首派可用已核实的编排器加 `waitMode: "background"`；仅有窄入口时并发调用，不传 `waitMode`。默认最多等待 10 秒，从确认启动后起算，不含预检与启动。
- [ ] **§4.2⑤ 流水线交接。** 核对 [共享常量](../lib/runtime-contract.js) `PIPELINE_PREVIOUS_RESULT_LIMIT`、[truncatePrevious](../lib/dispatcher.js)、父提示和工具描述一致；同步 [中文说明](../README.md)、[英文说明](../README_en.md)、设计文档中仍为 8,000 的流水线段落。
  - 在 [流水线测试](../test/dispatcher.test.mjs) 验证前段正文恰好 65,536 个 UTF-16 单元时完整，超出时保留此前缀并追加截断标记。
  - 修正 `routingPrompt` 无条件要求长结果写文件的提示及对应断言：结论和路径在前，长材料引用已有且获准读取的文件，不要求只读角色落盘。
- [ ] **§4.2⑥ 复核交接成本。** 对照 `rolePrompt`、`councilGuidance` 和角色测试，保留可定位证据、结论、变更、实际命令及退出码或未跑说明、未验证项和风险，不另加模板。
  - 评估是否精简普通委派中的议会说明，保留显式请求规则；对照单图速览与单图专业识别，后者仍按专业需求选角，不因只有一张图而豁免。

## 发布后验证

- [ ] **§1.3、§5 空闲窗口更新。** 经授权后先核实跨会话无活跃任务；未空闲则延期，不跳过保护。核对升级脚本回执 `applied=true`、热更新结果及实际加载版本与目标一致，不能凭目录名判定。
- [ ] **§3.2、§5 用新会话工具快照验收。** 对照 [入口注册](../lib/host-entry.js) 和 [宿主注册测试](../test/host-ptc-registration.test.mjs)，PTC-only 根及其写子代理不声明插件自有 `slim_auto_read`；Native 根和合成 Native 只读子代理能完整读取小窗口。
  - 保留 [嵌套保护](../test/slim-auto-read-host.test.mjs)：`checkExecutionContext` 拒绝真实 `exec.parent` 嵌套。用超长输入触发上游投影，确认标出未核验，区分批内省略与外层预览。

## 仅条件性观察

- [ ] **§2.5 空权限参数。** 遇到 `invalid justification` 先查 `run_code` 调用：无需额外权限时省略 `sandbox_permissions` 和 `justification`，需要时按授权填写非空理由。以不再因空值被拒为准，不放宽宿主校验。
- [ ] **§2.4 末尾的 64 条候选。** 仅在有证据表明正常宿主可触发此顺序时，围绕 `MAX_CONTINUATION_COMMITS` 补隔离对照：目标消息先到，再来 64 条其他候选，最后绑定回执；与先绑定用例比较目标能否正确结算。未证实前不认定缺陷、不扩容。
