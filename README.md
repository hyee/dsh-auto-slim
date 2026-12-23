# dsh-auto-slim

`dsh-auto-slim 0.1.0-alpha.0` 是 DeepSeek Harness（DSH）0.3.0-rc.4 的独立派生包，当前为 **P0.5**：观察子代理生命周期与模型请求路由，维护惰性配置快照，并提供显式路由校验与保护。尚未接入设置页或自动委派。

来源与 MIT 许可见 [LICENSE](LICENSE)、[NOTICE](NOTICE)。`lib/normalize-config.js` 是上游 `config.js` 的修改派生；仓库中的 `upstream/` 仅作开发参考，不在发布 `files` 内。

## 当前实现

- **宿主入口** [lib/host-entry.js](lib/host-entry.js)（package `main` / `exports`）：声明 6 个 volatile 配置字段（`enabled`、`specialistsFirst`、`delegationStrategy`、`activeScheme`、`schemes`、`externalToolPolicies`），依赖宿主提供的 peer `@deepseek-ai/schemastery`（Schemastery），并重导出 `index.js` 的 `name`、`apply`、`getConfigStore`、`selectRoute`。
- **核心 [index.js](index.js)**：不自发改选。它只订阅并向 `auto-slim/evidence` 转发脱敏记录，创建惰性配置 store 及其 `loader/volatile-update` 失效监听；不安装 `agent/request` 监听，不写设置或会话，不改写已准备的请求。选路只能由调用方显式调用 `selectRoute()`。
- **配置 store**（[lib/config-snapshot.js](lib/config-snapshot.js)）：`current()` 按需读取并规范化一次，返回深冻结快照；`revision()` 从 0 开始，每次成功提交加 1；读取、规范化或 JSON 校验失败保留上次快照与 revision，并保持可重试。`loader/volatile-update` 只标脏，下一次 `current()` 才刷新；订阅者在提交后收到 `(snapshot, revision)`，其异常被隔离。
- **观察边界**：请求与选路证据只保留事件身份、`provider`、`model` 及可选的 `reasoningEffort`；提示、工具、回复、诊断与密钥不进入记录。子代理观察区分**活跃 run 与已完成历史**：活跃 run 不淘汰；已完成 run 只保留有上限的历史（默认 `maxRuns` 1024，FIFO）用于去重和迟到结果过滤。

## 路由校验与限制

- `selectRoute()` 显式使用 `llm.isModelInCatalog()`、`resolveCallConfig()` 与当前 Agent：目录成员、返回路由及显式强度必须被原样保留，否则在 `agent.model.select()` 前拒绝并保留旧选择；省略的强度不会被固化，也不存在自动降档。
- **过期路由 / ABA**：验证期间外部更改 `agent.model.current()` 时以 `SELECTION_STALE` 拒绝；相同值的 ABA 变化由会话 `model/selection` 通知取消在途验证（自身提交触发的通知除外）。
- **目录合并限制**：仅同一 `llm` 实例、相同 `provider/model` 的在途目录成员查询会合并共享，完成即释放且不缓存；每次调用的能力解析单独执行。目录成员关系只作校验，不决定适配器路由；上游的 scheme CRUD、目录/vision 视图合并及 MCP 视图辅助未移植。
- 尚**没有**：UI / 设置页、角色委派或自动改选、技能门控、硬超时等上层机制、议会与 Token 统计。

## 验证

在包目录运行：

```sh
npm test                        # 自动单元测试
npm run test:regression         # 选路、配置快照/store、入口接线、子代理观察
npm run test:perf               # 配置读取次数、失效与规范化语义（非时延基准）
npm run test:host -- --host F:/dsh
DSH_HOST_ROOT=F:/dsh npm run test:host   # 按所用 shell 设置环境变量
npm run check                   # 自动单元测试 + 门控宿主测试
```

`test:host` 与 `check` 的宿主门控只接受 `--host` 或 `DSH_HOST_ROOT`；未配置时明确输出 SKIP 并以 0 退出，显式给出无效或失败的宿主则以非零退出，不会被当作跳过。`test:perf` 验证的是读取次数与失效语义，不代表性能基准。

`scripts/smoke-host.mjs` 在临时隔离 profile、临时 `DSH_HOME` / `DSH_AGENTS_HOME` / 工作目录 / 用户目录 / tmp 中启动真实 DSH 0.3.0-rc.4，经真实 Loader 挂载本包并运行真实 Session/Agent，用本地内存适配器完成模型路由与配置更新探针；全程无网络和模型费用，不启动 Web、不写现有 profile。其中的 `subagent/start`、`subagent/end` 是发给宿主 carrier 的**模拟**生命周期事件，不是真实派发子代理。

本说明只使用示例宿主 `F:/dsh`，不包含私有路径、token 或会话数据。
