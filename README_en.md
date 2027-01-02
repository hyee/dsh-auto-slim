# dsh-auto-slim

[简体中文](README.md) · **Design document: [DESIGN.md](DESIGN.md)**

`dsh-auto-slim` is a **DeepSeek Harness (DSH) `0.3.0` prerelease through `<0.7.0`** plugin for specialist delegation (**Slim**), council review, **Auto Level** (adaptive reasoning effort), and **Token usage**. It is a private local research build (`private: true`, not published on public npm) under the MIT license.

> **Documentation scope**: This README is for users and integrators and covers installation, UI entry points, configuration, tool usage, and acceptance/rollback; implementation architecture, state machines, and invariants are in [DESIGN.md](DESIGN.md).

**Contents**: [Purpose and lineage](#purpose-and-lineage) · [Installation and UI entry points](#installation-and-ui-entry-points) · [Tools provided by this plugin](#tools-provided-by-this-plugin) · [Slim: specialist delegation guide](#slim-specialist-delegation-guide) · [Council review](#council-review) · [Auto Level: adaptive reasoning effort](#auto-level-adaptive-reasoning-effort) · [Token usage and Auto statistics](#token-usage-and-auto-statistics) · [Persistence, migration, rollback, and verification](#persistence-migration-rollback-and-verification) · [Known limitations](#known-limitations)

## Purpose and lineage

The plugin takes full advantage of the unique strengths and pricing of the user's existing models, delegating tasks through a clear division of labor to reduce context, save tokens, and cut costs.

The plugin adds an "Auto Slim" option to the session's model list; when enabled, the plugin's features will take effect.

See [LICENSE](LICENSE) for licensing. Full design, state machines, and precise boundaries are in **[DESIGN.md](DESIGN.md)**.

Features include:
- **Slim (specialist delegation)**: modeled on the role-division philosophy of [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim), it integrates roles for exploration, advice, design, implementation, observation, and document retrieval.
  - It keeps the main model (`Orchestrator`) focused on planning, trade-offs, integration, and decisions, handing well-bounded, self-contained subtasks to subagents with different specialties.
  - This not only helps reduce context bloat in the main session, but can also, depending on configuration, delegate mid- and low-difficulty tasks to cheaper models to save cost.
  - Able to configure the list of tools available to each member to adapt to various third-party plugins, or reduce tools to save tokens.
- ![Slim delegation settings](docs/slim_auto_delegation_en.png)
- **Council review**: runs only when you explicitly ask. Read-only seats answer independently. An independent synthesizer or the main model can check citations as reports arrive, then give one final verdict. Choosing different models can help uncover issues a single model might miss.
- ![Slim Council](docs/council_en.png)
- **Member Permissions**: Keep each role’s tool list lean to save tokens on tool descriptions. The main agent’s summary may omit tools. Check the member’s startup list for what is available.
- ![Slim Tools](docs/tools_en.png)
- **Auto Level**: chooses reasoning effort (`reasoningEffort`) for a given target model, changing only the tier and never the model; supports per-turn, per-step, or adaptive selection. Decisions come from local rules with no extra calls or from an optional judge model.
- **slim_auto_read**：Combines multiple searches and targeted reads into a single operation, replacing read and grep in certain scenarios to reduce token consumption. Can be disabled individually.
- **Token usage**: adds a dedicated tab to each session that on demand summarizes reported tokens, cache hit rate, and model/role/effort distribution for the current session and its real subagent session tree, and separately shows Auto suggestion summaries plus the token overhead and average duration of judge and task card calls; prices are not computed.

## Installation and UI entry points

### Install in an isolated profile

- Declares compatibility with **DSH `>=0.3.0-0 <0.7.0-0`** (`0.3.0` prerelease through `<0.7.0`, excluding 0.7 prereleases). Install and try it in a **dedicated profile** and back up configuration. Do not enable it together with `dsh-opencode-slim`, `oh-my-dsh-slim`, `dsh-auto-effort`, or `dsh-token-usage`, or with other plugins occupying the `slim_auto_orchestrator`, `slim_auto_council`, `pipeline`, or `council`/`councillor` tool names; when a conflict is detected, the plugin refuses to mount the affected entry points. Another plugin occupying only the generic `orchestrator` name no longer disables this plugin's entry; the new-name conflicts above and existing package/semantic conflicts still apply.
- Web/custom profiles use the official `dsh plugin` (which calls pnpm internally). Desktop `desktop` profiles are managed by the desktop app; npm CLI refuses them, so use plugin management inside the desktop app. Before running, confirm `DSH_HOME` points to the target environment; when `dsh` is not installed globally, use `node <DSH-install-dir>/node_modules/@deepseek-ai/dsh/lib/bin.js` instead.

```sh
# Link a local directory (for development; pnpm link to the source checkout)
dsh plugin --profile <profile> add /absolute/path/to/dsh-auto-slim

# Or install from an offline tarball (installs a copy of the package)
npm pack --offline --ignore-scripts
# Replace <version> below with the version number in the filename printed by npm pack.
dsh plugin --profile <profile> add ./dsh-auto-slim-<version>.tgz
```

The installer recognizes `dsh.bundle` and adds it to the bundle list. After install/update, prefer HMR; if prompted that a restart is needed or it did not take effect, restart the target instance and **refresh the browser**. Editing source or packing alone does not update a running profile—especially when its dependency links to another snapshot directory. HTTP 401 is normal protection when accessing the host without a launch token.

### Test configured models

In **Settings → Slim Delegation → General → Model availability check**, click **Test models**. The test uses the current draft: the main model, enabled specialists, complete fallbacks (including fallbacks of disabled specialists), enabled seats of an enabled council, and the synthesizer in independent-synthesis mode. Inherited entries use the DSH default model and do not read the current session. Switching tabs does not interrupt the test; editing the draft or switching schemes does not reuse old results.

The results table has four columns: Check, Model, Response, and Average latency. The test verifies only model responses and latency; it no longer displays or probes Auto Level tier selection, and it does not call a judge model. Average latency is the latency of up to two successful model responses for the same configuration, averaged over successful samples only; with a single success it shows that single value and the sample count. Tests may incur provider usage, but they send no session content, save no configuration, and do not count toward session statistics; they can be cancelled.

Fixed models can set **temperature (0–2)** individually; leave it blank for the provider default. This option is supported for specialists and fallbacks, council seats, the independent synthesizer, and a fixed Auto Level judge model. The test sends requests with the temperature filled in for the route being tested. **Proxy follows the host**: the settings page only shows that networking is managed by the host; it selects no egress and forces no direct connection. Member attribution, temperature, and a successful model test do not prove that a proxy is in effect. It has not been confirmed that concurrent requests to the same model can be isolated per member, or that a failed designated proxy will not fall back to a direct connection, so per-member proxies are not exposed.

### UI locations

| Location | What it does |
| --- | --- |
| **Settings → Slim Delegation** | **General**: master switch, active preset, and model test. **Advanced tools** lets you manage trusted read-only MCP services and back up or restore settings. **Specialists**: specialists-first, delegation strategy, and the six roles. **Council**: seats, synthesis mode, and wait time. **Member permissions**: choose tools by group. **Other**: `slim_auto_read` and Auto-Level. All tabs share a footer; saving never overwrites on a version conflict. |
| **Model menu → Auto Slim** | Only the current session's `enabled` switch and effort level `mainEffort`; never writes global configuration. Turning the switch on sets Dynamic Auto; persists when `storageDomain` is present, otherwise process memory only. Turning it off hides all visible plugin tools and guidance for that session on the next new model step; turning it back on restores them under the active scheme without a manual refresh, and captured steps or retries are not rewritten. |
| **Conversation history** | View agent-to-agent messages, delegation tool results, and background task settlement notices in the host conversation history. |
| **Session `Token 用量` / `Tokens` tab** | Token overview and groups, council drill-down, Auto-Level suggestion summary, and Auto overhead. Loads once on open or session switch, then manual refresh only. |

## Tools provided by this plugin

- **Registration scope**: The following tools are registered by dsh-auto-slim itself and do not include host tools such as `read`/`glob`/`grep`/`web_search` or MCP tools.
- **Session switch and visibility**: after Auto Slim is turned off for a main session, all visible plugin `slim_auto_*` tools and related guidance are hidden from its next new model step; turning it on restores them under the active scheme without a manual refresh. Tools disabled or unauthorized by the host are never force-added, and already captured steps and their retries are not promised to be rewritten.
- **Feedback**: The rule that each role reports to the verified parent session of its task through `slim_auto_feedback` is described in “Shared rules” below.
- `slim_auto_read` is the plugin's own local Native wrapper; it calls host `read`/`grep` only through `tools.execute`.
  - Its role authorization matches `read`: the root session, write roles, `explorer`/`oracle`/`observer`, `librarian`, council seats, and the independent synthesizer are authorized on both Native and PTC policy surfaces; unknown roles remain denied.
  - Ordinary read-only specialists, `librarian`, and seats accept only the plugin-owned definition when calling it (including origin-derived copies); council's independent synthesizer pins it as the `owned` anchor, and foreign same-name global tools are denied and never anchored.
- The remaining tools target the main session (the root session) and are not exposed to plugin child sessions.
- **Invocation**: native calls use the bare tool name; PTC calls them as `tools.<name>` inside `run_code`. Tool availability may depend on host support and plugin settings.

- **Batch reads in `run_code` (DSH 0.4.0-rc.2).**
  - The root session and `designer`/`fixer` children that retain PTC can sequentially call the step's authorized `tools.read` and `tools.grep` in one program.
  - The following `code` works from this repository's root; also pass a non-empty `description`.
  - Do not start without a binding; stop when a call is denied; do not retry or work around it.

```ts
if (typeof tools.read !== 'function' || typeof tools.grep !== 'function') throw new Error('Missing read or grep')
const files = ['README.md', 'README_en.md']
for (const file_path of files) await tools.read({ file_path, offset: 1, limit: 3 })
await tools.grep({ path: 'lib/slim-auto-read.js', pattern: '^export function createSlimAutoReadTool' })
inspect({ completedCalls: files.length + 1 })
```

- **Results and display**: The program reports only the number of successfully completed calls, `3`, not file line counts, match counts, or result completeness.
  - Content is limited to tool records the host permits displaying.
  - After `post-execute` redaction, SDK return values may still retain original text, paths, or line numbers.
  - Do not print those fields, and do not perform follow-up reads based on unpublished matches.
  - Only when the host explicitly guarantees that the final result is entirely text may each unmodified result be passed separately to `inspect` for display; do not put results in an array, copy them, or select fields before displaying.

- **Entry limits**: This is not `tools.slim_auto_read`: the program uses host tools and their budgets directly, without the wrapper's `text`, `summary`, or automatic supplemental reads.
  - The production entry applies in roots and write children that have only `run_code`; the plugin does not provide its own `slim_auto_read` to the new step's SDK.
  - Even if reached through nested calls via a separate registration, the wrapper cannot verify the step's `read`/`grep` authorization and reports `TOOL_CONTEXT_UNAVAILABLE` before reading.
  - Direct local Native calls and filtered synthetic Native roots for non-write children still work; remote execution is unsupported.

- **Naming and compatibility**: `slim_auto_orchestrator`, `slim_auto_council`, and `slim_auto_feedback` use this plugin's dedicated prefix to avoid name collisions with other plugins; no legacy aliases are kept, so existing scripts, prompts, or custom integrations must call the new names.
  - The `/council` text prefix is still not a registered slash command; only when it begins a message and the council entry is verified available does it require calling the council first. Natural-language requests are handled by the model per its prompt and never auto-start a council.

| Tool | Purpose | Key boundary |
| --- | --- | --- |
| `slim_auto_orchestrator` | Full/legacy delegation entry: append, continue, targeted cancel, serial `pipeline`, background wait mode, read-only result retrieval, feedback acknowledgement, and legacy calls. | Prefer `slim_auto_delegate` for new ordinary tasks. A new writable-role dispatch or a pipeline containing a writable role requires a non-empty, explicit literal path array; pure read-only work, append and resume add no such requirement; scope coordinates writers only. |
| `slim_auto_delegate` | Start one new ordinary specialist task. | Accepts only `role`, `prompt`, and optional `scope`; a new writable-role dispatch requires a non-empty, explicit literal path (one path or an array); read-only scopes do not lock paths. |
| `slim_auto_resume` | Continue a verified idle subagent's task under the same parent session. | Keeps the original role and scope; for every role, continuing the same child is never interrupted, re-dispatched or blocked by a tool-permission configuration change or unavailable old permission information; actual calls obey only current host and role permissions. Steer a running subagent through `slim_auto_orchestrator` with `childId`. |
| `slim_auto_task_status` | Read-only query of a single task or subagent. | Uses the receipt's exact `id` and optional `attemptId`; does not start, retry, or poll. |
| `slim_auto_workspace_status` | Read-only preflight of verified local workspace paths, status, and task occupancy. | Optional `paths`; accepts no commands or `cwd`; does not unlock the `aggressive` gate. |
| `slim_auto_read` | Bounded local Native batch search and targeted reads: request count, per-read line count, and output budget are configurable; `read` defaults to `min(40, slimAutoReadMaxReadLines)` lines, and an explicit `limit` is capped at `slimAutoReadMaxReadLines`; `search` may add `context_lines` 0–8 (at most 4 supplemental windows, 40 lines each). | Enabled by default; can be turned off via `slimAutoRead: false` or the settings-page toggle; role authorization and definition trust are described above. Actual calls support only direct local Native calls and filtered synthetic Native child roots; calls inside `run_code` or with a non-local `exec.host` are rejected. The outer result is UTF-8 byte-bounded text (default 8 KiB; see below), while inner native `read` is still validated by host `readLimit`; native `read`/`grep` remain available for fallback and are not replaced. |
| `slim_auto_council` | Convene a council review. | Only on explicit user request; a message beginning with `/council` requires calling it first when the entry is verified available, while natural-language requests are handled by the model per its prompt and never auto-start it; a current same-name conflict denies only this council tool call. Both Native and PTC return a background job ID. |
| `slim_auto_feedback` | All specialists (including read-only specialists), seats, and the independent synthesizer can report mid-run to the verified parent session of their task. | Report with `blocker`, `decision_needed`, or `evidence`; ordinary specialists may also acknowledge a received steer. Unavailable to the root session; feedback cannot contact other subagents or replace the final answer. |

- **Toggle and preferences**: `slim_auto_read` is enabled by default with auto-slim (`enabled !== false && slimAutoRead !== false`) and can be removed by setting `slimAutoRead: false` in the active scheme or using the toggle on the Other page; when the master switch is off, the tool preference displays as off/disabled while stored preferences are retained, and when `slimAutoRead` is off, the three budget inputs plus the alignment and spill checkboxes are disabled and their preferences are likewise retained.
- Structured results provide `summary` (`requestCount`, `errorCount`, `unverifiedCount`, `partial`, `complete`) alongside `text`; only `text` is rendered to the model. Unverified results (including short or rewritten short outputs) are explicitly warned and counted, and `complete` is `true` only when there are no primary-result errors, no unverified primary results, and no partial/truncation warnings.

- `slim_auto_read` defaults and ranges in each scheme: `slimAutoReadMaxRequests` defaults to `4` (integer 1–8, maximum requests per call); `slimAutoReadMaxReadLines` defaults to `80` (integer 1–500, the `limit` cap for a single `read`, where an omitted `limit` defaults to `min(40, that value)`); `slimAutoReadMaxOutputBytes` defaults to `8192` (integer 1024–65536, the UTF-8 byte cap for the outer result). The partial-result header shows the cap (8 KiB by default) only when this batch's output is truncated to fit the budget. It can flag unverified native output, incomplete native output, or gaps in supplemental reads separately or together.
  - `slimAutoReadAlignReadLimit` defaults to `true`: it best-effort parses `Defaults to <N>` from the `limit` parameter description visible on the host `read` tool, and when found tightens primary reads and supplemental read context to `min(requested, host readLimit)` (only tightens, never loosens); if discovery fails or the description is missing, requests are left unchanged for host validation; when disabled, configured values are sent as-is; it never retries based on runtime error text.
  - `slimAutoReadSpill` defaults to `false`: only when enabled, host `spillStore` is available, session/call IDs are valid, and inline output was actually truncated by the output budget does it save the full visible report through host `spillStore.saveText` with tool source `slim_auto_read` (visible raw results and supplemental context only, never hidden canonical tails), then append a bounded locator/retrieval hint to the inline text while the total byte count still stays within `slimAutoReadMaxOutputBytes`; when disabled, output did not exceed the budget, or the service is unavailable, it does not save; a missing store, session ID, or call ID, or a save failure, silently falls back to the normal inline partial result and never fails the tool. No new spill backend is added.

## Slim: specialist delegation guide

### Defaults and quick start

Fresh defaults: master switch on, `specialistsFirst` on, strategy `balanced`; all six specialists enabled and all use **`model: 'inherit'` + `effort: 'default'`** (the main model with the child model's default effort); main model `mainEffort: 'dynamic'` with `auto.mode: 'local'`; council enabled with independent synthesis, seats `alpha`/`beta`/`gamma` enabled, and both seats and synthesizer `inherit`/`inherit`.

**So by default there are no extra model calls for effort judgement or task cards**: the main model selects effort with local rules, specialists still use the default effort, and council never starts unless asked.

1. In the settings page, fix models or change effort for roles as needed and save.
2. In conversation, describe the division of labor, e.g.: “use `explorer` to locate the login-refresh call chain read-only”, “have `fixer` fix nulls in `src/auth/` and add tests, reporting commands and exit codes”, “have `designer` fix overlapping mobile buttons or update the README and check its links”, “use `librarian` to find which version introduced that API and cite official documentation”.
3. View agent-to-agent messages and delegation results in conversation history; when usage data is needed, open the Tokens tab and click “Refresh usage”.

### Roles, permissions, and model suggestions

Model priority is a **suggestion for choosing roles and configuring models**; the plugin never switches models for you based on a leaderboard; actual models come from the scheme's model sources and fallbacks.

| Role | Best for | Permissions and actual tools | Model suggestion |
| --- | --- | --- | --- |
| **`explorer`** (exploration) | Fast search, call chains, codebase recon, long-context reading | **Read-only**: same tool permissions as an ordinary councillor (`councillor-*`); see “Seats and tools” below | Speed and cost first |
| **`oracle`** (advisor) | Architecture trade-offs, deep root causes, risk review, analysis of repeated failures (not routine checks) | **Read-only**: same as `explorer` | Capability first |
| **`designer`** (design) | Frontend/UI implementation and UI tests (layout, visual, motion, responsiveness, and interaction); independent documentation authoring, editing and maintenance; the project's own release version number and workspace version control (both explicitly authorized by the user for each action). When asked only to run tests, reproduce, or execute verification, changes no files; reports results and stops even on failure, without fixing on its own | Can edit files, and can run commands/checks under host authorization | Capability first |
| **`fixer`** (implementation) | Makes scoped changes to **code and non-document engineering files**, including dependency versions, lockfiles, and comments and type annotations maintained with code; reproduces problems, **writes and runs non-UI tests**, and reports commands, exit codes and skips. Does not take independent documentation, the project's own release version number, or workspace version control. When asked only to run tests, reproduce, or execute verification, changes no files; reports results and stops even on failure, without fixing on its own | Same as `designer` (can write and run tests) | Cost-performance first; escalate on failure |
| **`observer`** (observation) | Screenshot/chart/PDF/OCR-oriented analysis | **Read-only**: same as `oracle`; no attachment forwarding | Visual capability first |
| **`librarian`** (literature retrieval) | Official documentation, version differences, primary-source examples, and traceable citations | **Read-only**: compared with an ordinary councillor (`councillor-*`), only five additional research tools: `web_search`/`web_fetch`/`exa_search`/`exa_fetch`, and `platform_search` (provided by another plugin, under that plugin's authorization). All must be provided and allowed by the host | Cost-performance first |

- **Read-only routing**: The main agent or `explorer` handles local code, history, logs, and existing project documentation according to workload; visual review of UI screenshots goes to `observer`; third-party official API documentation goes to `librarian`; `explorer` handles read-only code review such as frontend state logic; for complex diagnosis, go directly to `oracle` when evidence is sufficient; otherwise `explorer` fills only the missing evidence.
- **Missing tools**: Subagents list their available tools in their first reply. If a missing tool blocks a step or forces an authorized workaround, the main agent names the tool, the affected step and the impact or workaround. Each child session reports the same missing tool only once, even across steps, retries and follow-up tasks. Other child sessions can each report it once. Only unsent reports are included later. If a progress update is not possible in time, the notice goes in the final reply for ordinary tasks or in a separate message before a council synthesis. You can check **Settings → Slim Delegation → Member permissions** to see if you can enable the tool. Host and read-only restrictions still apply. Other work continues without waiting for permission changes.
- **Shell**: All members keep `bash`, `cmd`, and `pwsh` when the host provides and authorizes them. You cannot deselect them in member permissions. Read-only roles may use a shell for read-only analysis (for example, `git diff` to review changes), but must not write or run tests. The independent synthesizer may only check already-cited sources.
- **Read-only tools**: `explorer`, `oracle`, `observer`, the five seats, and the independent synthesizer `council` share the same default tools; `librarian` adds only the five research tools in the table above.
  - All read-only roles may use approved read-only MCP and `slim_auto_feedback`. They cannot use standalone `run_code`, send ordinary messages, contact peers, or delegate.
 - **All read-only roles** (including the five seats and the independent synthesizer) may load any skill provided by the host on demand.
  - Loading a skill does not change role permissions or grant additional tools.
  - Reading Office documents or PDFs still requires loading `office` first.
- **All ordinary roles read media and documents according to host capabilities**: when the host provides the tools, `read_image`/`read_audio` are available (`read_video` only when the host provides it); for Office documents and PDFs, load `skill({name:'office'})` first, then use `document_render`/`document_convert`/`document_recalculate`. Read-only roles must not overwrite source files or persist temporary output; the existing write permissions of `designer`/`fixer` are unchanged.

Shared rules:

- **Task handoff**: A new child session cannot see the main conversation, so the main agent provides the goal, background, existing evidence, constraints and acceptance criteria. When resuming the same child session, only describe what changed. Results arrive as ordinary replies.
  - All managed child roles hide and forbid scheduled tasks (`schedule_*`), long-term goals, `todo_write`, agent orchestration and native messaging, `ask_user_question`, and `present`.
  - The three marketplace items and `plugin_manager` keep their existing permissions and are not opened to read-only roles.
- **Mid-run feedback**: all specialists, seats, and the independent synthesizer can report mid-run through `slim_auto_feedback({ kind, message })` to the verified parent session of their task. The body is limited to 65,536 characters; the truncation marker counts within that budget.
  - `blocker`/`decision_needed` may wake the parent session; `evidence` queues quietly and never switches to the wake channel.
  - `accepted`/`queued` confirm only the send request; `delivered` requires a real `user/message` matching the original recipient and original message to enter input, and does not mean read, acted on, or settled.
  - Do not switch routes and blindly resend after a failed send or uncertain delivery.
  - Feedback cannot be sent to other subagents and does not replace the final answer.
  - The root sends messages to ordinary subagents via `slim_auto_orchestrator` + `childId`, not `send_message`.
- **Explicit receipt acknowledgement**: the original receiving root session acknowledges currently delivered feedback with `slim_auto_orchestrator({ intent: "ack", messageId })`; an ordinary subagent that receives a current steer with an acknowledgement hint uses `slim_auto_feedback({ kind: "ack", message: messageId })`.
  - Pass only the listed fields, with `messageId` exactly the received value (in PTC, use the verified `tools` bindings).
  - `acknowledged` confirms receipt only; it neither wakes, dispatches work, unlocks a gate, nor proves task settlement.
  - Receipts from old attempts, expired receipts, messages that never entered input, or a task that has gone offline cannot be used to acknowledge or execute; do not resend after receiving a refusal.
- Each role/seat/synthesizer may carry up to **8,000 characters** of additional prompt guidance, appended after the built-in rules; it is **advisory only and grants no permissions**. Excess guidance is shortened; only the appended guidance is clipped, never the task text. Leave blank for defaults; do not write secrets.
- **External tools (MCP)**: expand a role under **Specialists** or open the model settings for a seat or the independent synthesizer under **Council**. Use the dropdown next to **External tools**. Each of the six specialists, five seats, and the independent synthesizer has its own setting. The synthesizer settings are hidden when the main model handles synthesis.
  - The default is **All**. To choose specific services, enter one MCP service ID per line. Leave the custom list empty to load no MCP tools. Narrowing the scope saves tokens without changing built-in tools or granting access. Even tools selected under **Member permissions** must be in scope. Default read-only access also requires the service to be listed as trusted under **General → Advanced tools**.
- **On-demand MCP**: under **Member permissions**, select just `mcp__<service>__load_tools` to let the child request tools by name in its own session. If you select specific tools for a service, only those tools can load and the loader is provided automatically. Explicit denials take precedence. Host authorization still applies.

### Models, effort, fallbacks, and schemes

- **Model**: `inherit` (the main model at the moment of dispatch) or a fixed `{ provider, model }`.
- **Effort is set independently** (can also be changed when the model is `inherit`): `default` (model default), `inherit` (reads the effective tier from the parent session's resolved request header; the parent's current model must match the request header and the child model must support it, otherwise it falls back to the child model default), `dynamic` (Dynamic Auto), native `auto` (only when the model provides it), or a catalog manual tier. Manual tiers are strictly revalidated and report an error when unsupported, never silently downgrading. Note that ordinary roles default to `default` and council defaults to `inherit`.
- **Fallbacks**: the primary comes first, then up to three fallbacks in the order you chose, never in parallel. An inherited primary can also have fallbacks. Each can use its own effort level, and exact duplicates are tried only once.
- **Global schemes**: use the **Active preset** row under **General** to switch, create, or duplicate a scheme. New schemes use factory defaults; copies include unsaved edits. For a non-default scheme, choose **Rename**, enter a name and confirm, or choose **Delete** and confirm deletion. Deleting switches back to the default scheme, which cannot be deleted or renamed.
  - Switching preserves each scheme's draft. **Save changes** saves all schemes and the current selection at once. **Discard** undoes all unsaved edits.
- **Backup and restore**: under **General → Advanced tools**, back up all schemes and shared settings, including valid unsaved edits. Both backup and restore have a 4 MiB file limit. **Restore** replaces the current draft. Click **Save changes** to apply it. A failed restore leaves drafts and saved settings unchanged.
- **Sharing and effective scope**: All schemes share the master switch and the trusted read-only MCP list. Council settings, read budgets, main-model effort, and Auto follow the active scheme. Explicit session overrides and manual takeover still take precedence.
  - After you save, the main session automatically picks up the active scheme’s specialists, delegation strategy, and configured tool permissions at the next model step. You don’t need to ask or reopen the session.
  - New delegations use the latest effective settings. Requests already sent and tasks in progress aren’t rerouted. Resuming a task doesn’t expand the existing child’s permissions. A council keeps the settings it started with.
  - In **Settings → Slim Delegation → Member permissions**, the tool list updates only when you click **Refresh tools**. If no session is open, the page explains why and stops the refresh.
- **Legacy configuration compatibility**: back up configuration before upgrading. Fields missing from legacy specialist schemes first inherit legacy top-level values, then factory values. Opening the page alone writes nothing; the first save with actual changes fills in all schemes, and afterwards only the working configuration inside the scheme is written. When rolling back the plugin, restore the backup as well—older versions do not read the new scheme fields.
- **Auto-Level**: `auto.mode` decides who judges (default `local`), and `auto.trigger` decides when the main session judges (default `adaptive`).
  - The first real step keeps its entry tier. The task-level first decision uses the main task budget once and takes effect from the next real step; `turn` and fixed modes add no further decisions, `step` adds one for each later real step, and `adaptive` adds one only when local phase or task signals change. Using a judge model adds wait time and cost.
  - Retries of the same step are not re-decided. On stop, an unconsumed first decision (including a single-step task) restores the entry tier, while a task tier already consumed by the host is retained; later temporary tiers restore to the effective task tier without overriding manual takeover or an external new choice.
  - An isolated probe was verified on an AgentLoop `0.4.0-rc.2` main session: the host locks the current step's tier before `agent/pre-step`, and `agent.model.select` affects only the next step and its retries.
  - Other executors are unverified; revalidate when changing hosts.

**When does a direct dispatch use a fallback?** It tries the next candidate only if model or effort preflight fails, or if a provider or model rejects startup and the plugin confirms the child never started and its reservation was released. **Once startup is confirmed, the model stays the same.** Even a 429 during the default 10-second wait can only lead to a continuation in the same session.

**Foreground work, such as a pipeline stage, is an exception.** After startup, switching requires a verified single-turn failure caused by a transient provider error (`transient-provider`). For `fixer` and `designer`, the plugin must also verify that any tools used were read-only. Cancellation, access denial, uncertain delivery, unverified state or a failed ledger update prevents switching.

In addition, if the verified current child turn is reported by the adapter as **`AMBIGUOUS_DELIVERY`** (whether the provider has received the request is uncertain), **both read-only and write roles are forbidden from automatically switching fallbacks or replaying**; it returns `CHILD_ERROR` + `causeCode: 'AMBIGUOUS_DELIVERY'` with fixed verification guidance (never returning the provider's raw error; a background settlement notice likewise carries only the fixed cause and guidance). Capacity-full or failure does not transfer ownership; it is released only by explicit user cancellation or reassignment.

### Strategy, scopes, and invocation

- **Visible checklist for multi-step fixes**: only the main session maintains it, and it is never sent to subagents.
  - When the host's `todo_write` is available, create it before the first edit or before dispatching a modification task, and update it each time an item is verified complete; task ledgers, goals, and delegation progress do not replace the checklist.
  - When a council is explicitly requested, it still must run first; create the checklist only before subsequent authorized fixes.

- **Delegation strategy**: “Prefer specialists” is on by default and hides native delegation tools in the main session. If the host cannot hide those tools, specialist delegation stays off. Turn off “Prefer specialists” to use both.
  - **Read-only lookups, analysis and diagnosis (identical in Conservative, Balanced and Aggressive)**: Only single-point lookups needing fewer than 4 individual tool calls, with no cross-file tracing and no synthesis or judgment, are handled directly by the main agent; all other inquiries go up front to a matching enabled read-only specialist. Missing read-only roles are not replaced by writable ones; report when no matching role is available. For difficult analysis and diagnosis, route to an enabled Oracle: go directly to Oracle when evidence is sufficient; otherwise have Explorer fill only the missing evidence. If a check grows into cross-file work, pass on existing evidence and hand off only the remaining work.
  - **Execution (varies by mode)**: Follow the table, do not recommend disabled roles, and do not self-handle or invent unrelated tasks just to unlock tools. When no enabled role matches, first keep the existing explicit UI fallback: if `designer` is unavailable, only explicit UI implementation and tests may fall back to an enabled `fixer`; other responsibilities do not transfer. If the user explicitly requested delegation or named a role, the task already has an owner, the work belongs exclusively to `designer`, or the Aggressive gate still requires a delegation this turn, the main agent must not handle the work itself and must report the specific blocker or missing role; other necessary independent subtasks may still be dispatched normally. Otherwise, the main agent may handle only unassigned, non-exclusive execution work that is authorized and permitted by host permissions and policy. Changes to the project's own release version number and workspace version control require explicit per-action authorization. Complete mixed tasks in dependency order; only `designer` may perform the final commit after the task's related implementation, tests, documentation and final verification, under explicit authorization, and it may contain only approved changes; other workspace version-control actions need not come last. The main agent plans, reviews and makes final decisions.
    - **Conservative**: Delegate only low-difficulty tasks that a specialist can complete without the parent conversation.
    - **Balanced** (default): Delegate self-contained tasks by default. Assign each change and its checks together and run independent tasks in parallel.
    - **Aggressive**: Clear low- and medium-difficulty execution tasks are still delegated first, and well-specified high-difficulty execution tasks that can be delivered independently are delegated first as well; independent tasks run in parallel. The main agent owns planning, key trade-offs and acceptance, and does not invent tasks for high-difficulty work that cannot be delivered independently. When specialist delegation is available, each turn requires at least one accepted or completed delegation before the main agent can edit files, run commands or code, or use native delegation. An accepted task still counts if it later fails. Dedicated read-only tools and read-only delegation remain available; running commands or code remains restricted, and that restriction does not change read-only routing under any strategy.
- **Read-only preflight before delegation**: the main session may call `slim_auto_workspace_status({ paths: ["src/example.js"] })` (in PTC, use `tools.slim_auto_workspace_status` inside `run_code`).
  - It queries only the current verified local workspace, accepts no commands or working directory, and does not unlock the `aggressive` gate.
  - File status and task occupancy visible to Auto Slim in the current process are reported separately; empty occupancy does not mean no other process or Shell is writing, and unverified or truncated does not mean the worktree is clean.
  - The Git portion reports only safely readable staged and untracked entries and does not run unstaged comparisons that could trigger Git filters; when the host cannot fully isolate this read (for example, the Windows ACL backend), usable path metadata and task occupancy are still returned.
- **PTC and read-only role boundary**: the aggressive strategy always applies independently. Council-first is a hard requirement only when the message begins with `/council` and the council entry is verified available; natural-language requests are left to the model per its prompt and never impose a hard lock. Unknown entry state (including stale) is left to the host under ordinary rules, and a current explicit same-name conflict denies only the council tool call. The gates constrain only native tools and tools called through the SDK; a confirmed PTC-only root keeps outer `run_code`, and its host runtime capabilities are still constrained by the host.
  - The plugin-owned `slim_auto_read` has the same role scope as `read` on both Native and PTC policy surfaces for all roles; role authorization does not mean it can be called inside `run_code`, and actual limits are described in “Tools provided by this plugin” above.
- **New task**: natively use `slim_auto_delegate({ role, prompt, scope? })`; in PTC, use `tools.slim_auto_delegate` inside `run_code`.
  - Only these three fields are accepted; `role` ignores case and surrounding whitespace, and `prompt` must be self-contained.
  - Both ordinary delegation entries (`slim_auto_delegate` and `slim_auto_orchestrator`) require a non-empty, explicit literal file/directory scope for a new `fixer`/`designer` dispatch or a pipeline containing a writable role: the former accepts one path or an array, while the latter uses a top-level path array. The scope coordinates writers' work and overlap checks and is not a sandbox; read-only tasks may declare or inherit scope without locking paths, so files may change during review. Pure read-only work, append and resume add no such requirement.
  - Default dispatch (including the minimal entry accepting only three fields) writes one explicit title metadata line on the **first non-blank line** of `prompt`: `任务标题：简短动宾标题` or `Title: Short task action` (case-insensitive; half-width/full-width colons and `Task title` are accepted), followed by the complete task; pipelines write one for each stage's `prompt`.
  - The title should contain only a short action phrase; **never write secrets, credentials, file paths, URLs, logs, or the task body**.
  - The plugin parses only this explicitly labelled line, and after cleanup, rejection of obviously unsafe content, and code-point length limiting uses it as the child display label (for example `fixer: 修复结算锁`), with no extra model call; an unlabelled, blank, or obviously unsafe title falls back to the role name only and never extracts the task body.
  - The raw `prompt` received by the subagent stays verbatim; subagent/session identifiers, role, scope, matching, and ledger semantics are unchanged.
  - A non-empty explicit `description` on the legacy entry still takes precedence over the title line (existing cleanup and role-prefix deduplication preserved); compatibility affects only subsequent new dispatch titles and **never renames current or historical child sessions**.
  - Append, pipeline, or legacy calls still go through `slim_auto_orchestrator` (PTC: `tools.slim_auto_orchestrator`).
  - Only an explicit legacy `intent: "spawn"` ignores an empty `childId`, empty `replaceMessageId`, and `pipeline: []`; passing a real child session or pipeline still errors.
  - Duplicate parameter errors are grouped by field and shape: rewriting `prompt` does not count as a fix; correct them per `field`/`nextAction` and retry immediately.
- **Resume and status lookup**: if this turn offers `slim_auto_resume({ childId, prompt })`, send only the increment. Normally it reuses the same parent's verified child, role, original scope and context.
  - **Permission or tool-configuration changes**: this applies uniformly to all subagents, with no role-specific exception. When the same parent continues the same task under current authorization, it keeps the original idle subagent; it neither compares old and new tool permissions nor interrupts, re-dispatches or blocks continuation because permissions changed or old permission information is unavailable. Original task identity, parent/child ownership, workspace/model route, duplicate-execution prevention and writer locks are still checked as before; actual tool calls always obey only current host permissions and role limits and never automatically gain new permissions or restore old ones. To request a new task, new permissions or a wider scope, explicitly start a new dispatch with a complete self-contained brief.
  - After an explicit prior failure, check already-modified files and other side effects first; do not resume attempts that are running, cancelled by the user, or whose delivery or stop is unverified. A verified run interrupted by a plugin reload is the exception described under **Hot reload** below.
  - `settled` is returned only when the original run can be verified and, where persistence is required, its terminal record has been written (settled can still be a verified failure or cancellation; it is not a success guarantee).
  - A cancellation counts as settled/verified only when its source can be verified as `aborted-verified` (caller cancellation) or `plugin-reload` (interrupted by a plugin hot reload). The former is never resumed automatically; after the old instance fully drains and releases its write fence, the latter may be continued automatically in the same child by the new instance, or resumed explicitly with `slim_auto_resume`. A bare `cancelled` state, old records (such as reason `aborted`/`cancelled`), or other reasons do not report `settled`/`verified`, but instead return `unreconciled`, `availability: blocked`, while keeping `ledger: cancelled`; this does not authorize re-dispatch, retry, or resume.
  - **A verified failure of a resume attempt is settled/verified but cannot be resumed again**; only a verified failed first dispatch (with the lock released and parent/child/role matching) can be resumed—failure verification and resume eligibility are two independent facts.
  - When startup or terminal accounting hits a transient write failure during a resume, only **the same attempt** is repaired with bounded retries (at most three startup-fact repair rounds, then retry the terminal write), **never resending the message or creating a new attempt**; if it still cannot be written, keep it unreconciled with the lock retained and do not report settled.
  - A verified host terminal state is not rewritten to cancelled or made to trigger fallback because the caller aborts later; a caller abort is recorded as cancellation and rolled back only when non-delivery can be proven, and once the message has actually been committed, an `AbortError` it throws does not prove non-delivery either.
  - `pending`/`unreconciled` only means awaiting verification, not failure or stopped; it does not authorize re-dispatch or automatically release the lock; the current stage in read-only progress can be inspected by exact ID.
  - Settled does not prove that the settlement notice was delivered, nor that workspace side effects have been accepted.
- **Exact status lookup**: when a settlement notice is missing and you are ready to end the wait, call `slim_auto_task_status({ id, attemptId? })` once with the original receipt values.
  - `id` is the full `taskId` or `childId` (at most 512 characters; no type prefix, no trimming, no placeholders, and no other arguments); without `attemptId`, a logical task ID looks up its latest attempt, and a child session ID looks up that child's own attempt.
  - Passing the exact `aN` from the receipt looks up that attempt; historical attempts cannot be resumed and do not prove the current lock is released.
  - Old `taskId`/`childId` arguments are rejected with `INVALID_ARGUMENT`, and `nextAction` gives the `{"id":"..."}` shape.
  - If one string is both a registered child session and a logical task ID, it is interpreted as the registered child session (the other identity is not queried); when the registered ownership belongs to another parent session, is missing, abnormal, or unverifiable, or when the ledger has only evidence from another parent session, it uniformly returns the unverified `unknown` without leaking other parent sessions' information.
  - In PTC use only verified `tools` bindings.
  - Read-only lookup starts no tasks or agents, does not poll, and preserves aggressive and council-first constraints. `settled` only confirms a past run reached a terminal state. `available` is a snapshot of successful identity, route and other checks at lookup time, not authorization to run. Lookup does not activate a cold child.
  - **After a restart**, `interrupted: true` confirms an interruption, not success. A child whose first run failed because of a connection or service error may also be resumable. Its original record still shows a failure. If `availability: available`, check what already ran, then use `slim_auto_resume` with only the remaining work. The plugin never resends the original task automatically.
  - If the interruption cannot be verified and the latest attempt is pending, persisted, not created by this instance and not locked locally, lookup returns `status: unreconciled`, `ledger: pending`. This does not prove the task stopped or trigger automatic recovery or redispatch.
  - When the current attempt is verified as a settled failure with failure evidence, it may return `failureClass` (`transient-provider`, `provider-transport`, `delivery-unknown`, `denied`, or `unknown`). `provider-transport` means the model connection dropped. It does not trigger automatic failover; the original task may resume under the conditions below. `delivery-unknown` means delivery is uncertain; do not replay the request. The classification itself does not authorize recovery.
  - Before a manual resume or retry, confirm the lock is released, check files and other side effects, and rule out duplicate execution; actual tool calls obey current host permissions and role limits.
- **`scope` and write coordination**: `scope` itself is not a sandbox and does not hard-block all writes or Shell at runtime. Overlap checks and locks apply only to writers: a new writer or writer continuation whose scope overlaps another active `fixer`/`designer` declaration or recorded write target reports `SCOPE_CONFLICT` before dispatch. Read-only tasks may still declare or inherit scope for context and checking, but do not hold write locks, block writers or get locked by writers; files may change during review.
  - Runtime target leases guard only native `edit`/`write` `file_path` from active local `fixer`/`designer`: a write that falls in another active writer's declared scope or target lease is denied before writing; an allowed write takes a provisional lease without expanding permissions. This layer does not check compliance with the task's own declared scope and **does not cover** `apply_patch`, write aliases, Shell, MCP, parent sessions, or remote paths.
  - Denials are not auto-retried/merged/rolled back; the parent session receives a deduplicated, metadata-only `file_conflict` notice and must re-read before writing after release.
  - Only a `completed` first dispatch or pipeline stage for a write-capable role with a non-empty scope may include `scopeAudit`. It reports observed calls, which may be denied, not whether a tool ran or wrote files.
- **Operating by `childId`**:

| Child session state / `intent` | Behavior and limits |
| --- | --- |
| Running (omit `intent` or `'append'`) | **Steer** queued as `next-step`; no new child/attempt/lock is created and no model effort is changed; non-empty `scope` is rejected; `replaceMessageId` may replace an undelivered old steer for the same task. Explicit `append` with a mismatched state reports `CHILD_RUN_STATE_CHANGED` and never converts to another intent |
| Running or awaiting automatic continuation, result no longer needed (`'cancel'`) | The original main agent calls `slim_auto_orchestrator({ intent: "cancel", childId, role })` (PTC uses this step's verified `tools.slim_auto_orchestrator`). Only these three fields, the role must match; do not pass `prompt`, `scope`, or other extra fields, and empty placeholders are rejected too. Targets one ordinary subagent only, never batch-cancels by role, and does not apply to council. |
| Finished and confirmed idle (omit or `'continue'`) | **Continuation** sends only an increment and creates a new execution lock; requires the original parent session, same role, same provider/model (start a new task to change models); effort may change when the host supports an effort-change API; inherits the original cwd and scope by default (can only narrow when the original scope is non-empty) |
| `'spawn'` | Forces a new ordinary first dispatch; must not be combined with `childId`/`replaceMessageId`/`pipeline` |

  Optional `expectedAttemptId` on `slim_auto_orchestrator` is only for explicit `append`/`continue`: pass the exact current `aN` from the receipt; if stale or unverifiable, it returns `CHILD_RUN_STATE_CHANGED` without sending or changing intent. Only an ordinary direct first dispatch (explicit `spawn` or omitted intent) may pass `dependsOn: [{taskId, attemptId}]`, listing 1–8 exact receipt pairs for distinct tasks. Every entry must be a same-parent, same-project, currently verified settled-success attempt whose child is idle; otherwise `DEPENDENCY_NOT_READY`, starting no work, not waiting, and not scheduling automatically.

  Continuation and `append` returning `accepted` only means queued/accepted. Ordinary continuation is not promised a plugin settlement notice; if no notice arrives and you are ready to end the wait, call `slim_auto_task_status` once read-only with the exact `taskId` from the receipt (no polling; `unreconciled` does not authorize re-dispatch or resume). Success requires verified input and a result for the target turn, not just a claim. Even without an input record, a failure or abort verified for this continuation can settle. The lock is released only after the terminal state is recorded. Insufficient evidence never authorizes re-dispatch. An abort proven before sending cancels this attempt and rolls it back without sending a message; once `sendMessage` is called, abort (including its thrown `AbortError`) does not prove non-delivery and does not rewrite a later verified host terminal state as cancelled. When startup/terminal facts fail to write transiently, only the same attempt is repaired with bounded retries, without resending; if repair still fails, it remains unreconciled with the lock retained and is not reported settled. Steer receipts are `queued` → `delivered` (recorded only when a real matching `user/message` enters input, not meaning read/acted on) / `not_delivered` (removed before confirmed enqueue) / `unconfirmed` (withdrawn or unknown state, non-terminal); withdrawal on idle/unload is best-effort and the host is not guaranteed to remove it; receipts only update the background diagnostic snapshot and do not wake the parent model.
- **Pipeline `pipeline`**: `{ role, prompt }` stages run in sequence. Each re-reads configuration and uses its own model, fallbacks and effort. Top-level `scope` applies to all stages. Each handoff passes only the previous stage's verified, nonempty text, not the parent conversation. Text over its independent 65,536-character limit is truncated and marked. For longer deliverables, pass the path to a file the next stage has permission to read. The pipeline stops if a stage's status is not `completed`, the pipeline is cancelled or the handoff text cannot be verified. `stages` retains the actual results of all stages that ran. `pipeline` excludes `childId` and does not use background waiting.
- **Waiting and capacity**: an ordinary direct first dispatch waits at most **10 more seconds** after real running is confirmed. If it settles in that window, the terminal state returns directly with no extra notice. If still running or waiting for automatic continuation at timeout, it returns `accepted`. After terminal verification, ledger write, and lock release the plugin **attempts** one `subagent-settled` settlement notice (best effort, delivery not guaranteed).
  - Legacy entry `waitMode: 'background'` (direct first dispatch only) returns `accepted` as soon as running is confirmed, with the same single attempt.
  - If no notice arrives and you are ready to end the wait, call `slim_auto_task_status` once read-only with the exact `taskId` from the receipt (not a basis for polling; `unreconciled` does not authorize re-dispatch).
  - An ordinary task that explicitly returns blank text or just the startup tool list reports `EMPTY_COMPLETION`. It does not automatically rerun or pass empty results to the next stage. Check prior work and task status before continuing only what remains. Missing progress reports alone are not a failure.
  - Preflight/judging/startup do not count toward the 10 seconds; after `accepted` is returned, aborting the original tool signal no longer kills the background subtask.
  - **`accepted` is not completion**; settled also does not mean the notice was delivered or workspace side effects have been accepted.
  - When ordinary first-dispatch capacity is known full, it briefly queues first (cancellable) and starts nothing on timeout; when capacity is unknown it rejects immediately without consuming judge budget.
  - Queued is not started.
  - When the host replays the same call, it returns the existing `taskId` and verifiable state, without dispatching a second subagent or merging tasks by prompt similarity.
  - There is no hard execution-timeout guarantee.
- **Background result retrieval**: an ordinary background first dispatch's completion notice inlines a final-answer body of at most **65,536 characters**. If text is omitted, the omission marker and retrieval hint are appended outside that body budget. This limit does not constrain direct tool returns or task text sent by the parent. After a verified single-turn ordinary continuation succeeds, `{ intent: "result", taskId }` can also retrieve the latest answer while it remains cached. The plugin does not duplicate the host's completion notice.
  - Notice truncation does not mean the model output was exhausted; `max-tokens` is the real stop reason when the model reaches its output limit, and retrieval does not change it.
  - The original parent session may call `slim_auto_orchestrator({ intent: "result", taskId, offset? })` with the exact `taskId` from the receipt for read-only pagination. `offset` defaults to `0`; each page contains at most **8,192 characters**. If returned, the integer `nextOffset` belongs to this attempt. Pass it unchanged as the next `offset`; do not add to it. A newer result invalidates the old cursor. If rejected, restart at `0` rather than combining results from different attempts.
  - In PTC, use `inspect(await tools.slim_auto_orchestrator({ intent: "result", taskId }))` to directly display the unmodified returned object; the JSON the program can destructure contains only metadata, not the text.
  - Retrieval does not rerun the task and does not unlock the delegation gate.
  - The cache is bounded and non-persistent; readable only by the original parent session within the same plugin mount, and the original registered ownership (claim) must still be verifiable.
  - When the cache is invalidated or the text was not captured, check the original child session; do not blindly re-dispatch.
- **Targeted cancellation and reclamation**: the same `childId` may execute several turns under one `runId`.
  - The plugin rechecks the current task, attempt, committed input matching the receipt `messageId`, and the host's still-open `turn/start` sequence number; if the turn changed, evidence is insufficient, or it is a replay, no interrupt is sent.
  - `pending` only means requested, not terminal or a new delegation, and does not unlock the gate.
  - After matching real end events and writing the terminal state, it automatically releases the lock, write scope, and capacity once; results that actually completed or failed in a race are preserved, already-written files are not rolled back, and cancelled work is not re-dispatched.
- **Delegation progress**: the next existing parent request can include each running ordinary task’s role, safe short title when available, latest action and time since activity.
  - Only a change in the running tasks or their status adds a snapshot. Routine action changes for the same tasks are grouped for five seconds. Retries and changes to the task list are not delayed. Snapshots exclude conversations, reasoning, command arguments and tool output.
  - After **10 minutes** without activity, the next request can note the silence. This does not wake the parent or imply failure. Blockers, decisions and task completion still use their usual notifications.
- **Automatic background continuation**: only the first actual run of a direct dispatch qualifies, even if it uses a fallback after the primary fails preflight. If its single turn fails because of a disconnect or transient provider error (including HTTP **408, 429, 499–504 and 512–599**, or `RATE_LIMIT` without an HTTP status), the plugin verifies the outcome and checks for side effects to avoid duplicate work. It resumes unfinished work in the same child session **at most once**, keeping the model, reasoning effort, role, context and scope without replaying the first dispatch; it likewise does not compare tool permissions or interrupt/switch children because permissions changed, and actual calls remain constrained by current host and role permissions.
  - A valid provider delay takes priority. If it exceeds **2 minutes**, the plugin skips automatic continuation. Without a valid hint, it waits a random **3–18 seconds** depending on the failure type. It releases the task lock and capacity before waiting so other tasks can run. Cancellation, manual takeover or a change of task, child session or attempt during the wait stops automatic continuation.
  - Temporary rate limits can qualify; exhausted quota, invalid requests, cancellation, access denial, context overflow, uncertain delivery (including a local `TIMEOUT`) or unverified safety conditions prevent automatic continuation. Error text or a missing notice alone never justifies a retry.
- **Hot reload**: the root session remounts tools; old child sessions retained by the host still obey their original role limits, and the old `slim_auto_feedback` is withdrawn.
  - The old instance first blocks new write admission and aborts its active runs. Only after its asynchronous teardown completes successfully and those runs are confirmed drained does it release its own generation's write fences and hand off eligible background work to the new instance. If any teardown step fails or writes remain unconfirmed, managed write roles stay conservatively blocked (`WRITES_UNRECONCILED`).
  - The new instance tries to continue the same child and unfinished work interrupted by the reload, reusing the role, task identity, scope and context. It does not compare old and new tool permissions and does not refuse because permissions changed or old permission information is unavailable; actual calls obey only current host and role permissions. It neither creates a new child nor replays the original task. If automatic continuation cannot start, the parent is notified explicitly. User cancellations, ordinary unverified cancellations and incomplete records are never resumed automatically.
  - This is an in-process handoff, not cross-process protection. Legacy records, host restarts and abnormal teardown still require verification by exact `taskId`; a still-blocked write fence requires a clean Host restart.
- **Background progress diagnostics**: view a session's read-only progress snapshot at `/api/dsh-auto-slim/progress`, or query a single task or child session with `slim_auto_task_status({ id })`.
  - `running` requires the ledger's running write to correspond to a real `subagent/start`.
  - A ledger-fact write failure immediately degrades the corresponding progress (recorded as failed when there is no child session/start evidence yet, otherwise unreconciled with a fixed reason); it recovers and shows the terminal state only when a later durable terminal fact for **the same attempt** (and the same child when a `childId` already exists) arrives and the degradation cause was a recoverable persistence failure; host start events, `admitted`, other/older attempts, or hard storage failures do not recover it.
  - `pending`/`unreconciled` is not a conclusion that it failed or stopped; the plugin does not send `subagent-settled` or wake the parent model for a first dispatch awaiting verification.
  - The progress snapshot does not settle tasks, release locks, or authorize takeover or re-dispatch.

## Council review

1. Turn on the plugin and **Council**. Ordinary specialists are optional. All enabled seats participate by default (the first three of five), or you can select **2–5 enabled seats**. Seats use the main model by default. Choose different models or providers for more varied perspectives.
2. In the main session, say “Please have a council review this plan” and include any material the seats should see. Natural-language requests are handled by the model per its prompt and never auto-start a council. If a message begins with `/council review this plan` and the council entry is verified available, the plugin requires calling the council first; it is still not a registered slash command. Seats work independently with read-only access. They cannot see one another’s answers, edit files, run tests or delegate.
3. The review runs in the background. **A job ID is not a result.** Continue authorized work that does not depend on the review, or yield for notifications without polling or restarting the council. Use `job_output` if you need to retrieve the result and `job_kill` to cancel. Interrupting a wait does not cancel the review; disposing of the session or stopping the host does.

**When do checks start?** Checks start as soon as the first valid report is confirmed complete, while other seats are still working. If notifications or resources are unavailable, finish outstanding checks at final synthesis.

In main-model synthesis mode, council early reports relayed to the parent use the same body limit: 65,536 characters, with the truncation marker counted within that budget. An early report is a notification, not the council's final result.

| Mode | Who checks the evidence and decides |
| --- | --- |
| **Independent synthesizer** (default) | Early checks use the same synthesizer settings as final synthesis and may add model calls. The synthesizer checks only cited sources, without expanding the investigation, running tests or delegating. The main model presents the result without synthesizing it again. |
| **Synthesize with the main model** | The main model can ask enabled specialists to verify early reports as they arrive. Use read-only roles for investigation and Fixer or Designer only for authorized tests. Once all reports and failures arrive, the main model reuses the evidence and decides. The independent synthesizer stays off and keeps its settings. |

**What if seats raise the same issue?** Within this review, checks are reused by claim and evidence. Rephrasing a claim does not trigger another check of the same citation. Only new claims, new or conflicting evidence and unverified items need checking. Anything still unverifiable is marked “unverified”. Each original report keeps its seat attribution.

**When is there a verdict?** A single final synthesis requires every selected seat to have started, every outcome to be confirmed (including explicit failures) and at least one valid opinion. Until then, do not share findings with active seats, edit the work under review or claim consensus. A single opinion is not consensus. A cancelled or expired review produces no verdict.

**Wait limits:** The default seat wait is 30 seconds. Expiry does not interrupt active seats, but a seat that never starts prevents a verdict. The overall “Maximum wait (min)” defaults to 99999 minutes. Expiry stops only the council, not the main session or other work.

## Auto Level: adaptive reasoning effort

### Layers and local rules

- Main `mainEffort`: `follow` (follow host/manual, no takeover), `default` (model default), `dynamic` (Dynamic Auto), native `'auto'` (the model's own tier), or a manual tier. `auto.mode`: `'local'` (default, pure rules with no judge call) or `'model'` (judge model). Native `'auto'` is completely different from the plugin's Dynamic Auto.
- Ordinary roles default to `effort: 'default'` and council defaults to `'inherit'`; they use Auto only when explicitly set to `dynamic`. Whenever a role is `dynamic`, it uses the globally shared `auto` judging settings even if the main model is `follow`. Every dynamic choice only produces an effort for the target model (see the intro for the no-model-switch rule).

| Priority | Local rule signal | Result (must be in the target's declared tiers) |
| --- | --- | --- |
| 1 | Standalone small question (greetings, thanks, time/date/weather and similar short facts, including polite/format suffixes) | `low`, does not pollute context |
| 2 | Short follow-up/confirmation (phrases or short clauses of ≤24 compact characters, e.g. “continue”, “ok”, “still not right”) | Reuse `previousEffort` only when present and supported by the target; otherwise model default |
| 3 | Architecture, system design, root cause, cross-module, scheme trade-offs | `max` |
| 4 | ≥2 file paths (URLs excluded) or words such as cross-file/refactor/investigate/analyze/design | `high` |
| 5 | Spelling/rename/formatting/small config, etc., or 1 file path | `low` |
| 6–7 | Question/anomaly hints or >120 characters → default; remaining ≤40 characters → `low` | `low` or model default (41–120 unmatched falls back to default) |

- Local rules emit only literal `low`/`high`/`max` (or reuse the previous tier) and make no `medium`→`high` mappings; if the model declares no corresponding literal tier or declares no tiers at all, fall back to the model default.
- **Cross-turn context is maintained only in main-session memory**: `previousEffort` is the last committed dynamic explicit tier for a non-small question (selecting the model default clears it; a small question's `low` does not overwrite it); `previousSummary` is the current task's redacted summary (≤200 characters, not overwritten by follow-ups).
  - **Subagents and council do not carry this context**; in local mode, an isolated “continue” for a subtask falls back to the default, so prompts must be self-contained.

### Judge model, fallback, and budget

- **Judge model**: `judgeModel: 'model'` (default) follows the **current task candidates** (the main task uses the main model; specialist candidates use their own model); a fixed `{ provider, model }` sends the best-effort-redacted summary to the selected provider even if it differs from the task provider, and does not replace the execution model.
  - **Redaction is not a confidentiality guarantee**; for sensitive tasks use local rules and turn off model task cards.
- **Input and calls**: strips code, URLs, logs, stacks, and common secret/token patterns, then takes at most 3 sentences and **≤200 characters**, along with non-text counts and re-redacted context; with no safe prose it skips judging and never sends truncated raw text.
  - Requests have no tools, `maxTokens: 256`, and no `sessionId`; prefer `reasoningEffort: 'off'` (omit and retry once on `UNSUPPORTED_REASONING_EFFORT`), timeout `auto.timeoutMs` (default **5000 ms**, 100–60,000).
  - Output must exactly or uniquely match a declared tier case-insensitively and finish normally, otherwise it fails.
- **Fallback**: skipped/timed-out/request-failed/output-failed judges follow `auto.failure`—`'local'` (default) runs the local compatibility fallback, `'default'` uses the model default directly. Exception: when the judge gives a tier the target does not declare, or the host finally rejects the chosen dynamic tier, even `'default'` first tries one local compatibility fallback before using the default. When a short follow-up is mistakenly judged `'off'` and a supported non-`'off'` previous tier exists, the previous tier is kept.
- **Judging-budget deduplication**: concurrent judgments for the same task share one call, and the result (including failure) is reused with support revalidated for each candidate target. The main task's first decision happens once; only later real steps under `step`/`adaptive` add judgments, and retries of the same step do not. Main-task supplements/retries and correction continuations share a task; each council seat and the independent synthesis has its own task; a background council does not separately judge effort for main-model synthesis.
- **Persistent ledger never resends**: write `pending` before calling; after restart, a record still `pending` returns `judge-pending` and falls back, never auto-rejudging (no TTL).
  - By default at most 2,048 completed non-pending records are retained, evicting the oldest (not unbounded deduplication); after transient-failure retries are exhausted, recovery probing runs once per minute.
  - Only total absence of `storageDomain` uses the in-memory ledger; if storage exists but fails/is corrupted/needs migration, judging and scheduling are refused (fail closed).

### Main-session manual priority and task cards

- Main Auto does not intercept, hold or rewrite user messages; the host owns inbox admission, queueing and immediate steers. After the host has admitted the step and captured its effort, the plugin selects effort for later steps; timeout, failure or stopping never holds, resends or replaces messages.
- **Manual effort changes take over immediately** as “follow manual” (recorded as `manual`); after that, changing judge parameters/roles/council/global defaults never restores it. To restore Dynamic Auto, reselect **Auto** in that session's menu or turn the session switch off and on again.
  - The plugin's own effort selection is not manual; neither is a session-menu change to plugin preferences.
  - Uncommitted judgments follow the latest choice; committed or already-sent requests are not changed. If a menu choice becomes a fixed tier while the first step is waiting for a judge, the old judgment is cancelled; the first step and its retries still use the entry tier, and the second real step uses the new tier immediately without another judge-model call. If the choice is stopped before a later host step consumes it, the host tier returns to the entry tier, but the menu preference is never rolled back.
- **Task card `taskCard`** (default off): requires main `dynamic` + `auto.mode: 'model'` + `taskCard: true`, and updates asynchronously at the end of a non-cancelled turn; short follow-ups/small questions are skipped without overwriting.
  - Redacted user/assistant summaries of ≤200 characters each, no tools, `maxTokens: 160`, timeout `clamp(timeoutMs, 2000, 10000)` ms, the same `'off'` preference with omit retry, output one line of **≤120 characters**.
  - Memory only; failures keep the old card; late stale results do not overwrite newer state.

## Token usage and Auto statistics

### Refresh, scope, and attribution

- Loads once on opening **Token 用量** / **Tokens**, switching sessions, or when the connection epoch changes; afterwards **only clicking “Refresh usage” recalculates, with no polling**.
  - Uses owner-authenticated routes (`no-store`); refresh is single-flight; when `dataVersion` is unchanged, the statistics area is not re-rendered, preserving search/expansion/focus; refresh never triggers judging.
  - Only within the same session and connection does a refresh failure (such as HTTP 500 or offline) keep the last successful result and show a stale hint.
  - Only HTTP 410 with `error` equal to `session_deleted` or `usage_cleared` clears the page cache and rejects late results.
- **Scope**: the root session plus subagents whose durable header verifies `origin: 'subagent'` and a matching `parentSession`.
  - Excludes fork/side/rewind branches and their descendants, and the inherited prefix before `inheritedEventCount`.
  - Candidates without a reliable header are marked `unreadable` and their logs are not opened; external execution/missing logs/unreadable logs are listed separately under `unavailable`, not treated as 0.
  - Rejected non-subagent catalog links are counted in `excludedNonSubagentCount` (without claiming to enumerate undiscovered forks).
- **Attribution**: `totals = rootTotals + subagentTotals`.
  - Grouped by model (`provider/model`), Agent type, or effort—all are partitions of the same batch of calls (model and type rows can expand into effort subrows; search only changes display).
  - `main` is the root session; trusted role registrations of the matched parent (`registered`) or canonical child names `role`/`role-*` (`derived`) are attributed to the corresponding role/seat/`council`, and everything else is grouped under **`other`** without guessing from display names.
  - After a role cache eviction, old rows may fall back to `derived`/`other`.
- **Council drill-down is non-additive**: **Council only** in the Agent type view lists only confirmed-role council data, which is already included in the total and **must not be added again**. Main-model synthesis tokens belong to `main`, the independent synthesizer to `council`, and seats to their own seats.

### Metrics and cache hit rate

- Routes come from `request/header.config` (`model/selection` does not change attribution). `assistant/message` uses direct `usage` or the last valid usage embedded in the stream (stream chunks are not summed; an invalid direct value is not substituted); `assistant/attempt` counts only positive usage (positive usage from failures counts, all-zero is ignored); `compaction/summary` uses its own route and usage; other usage-bearing events take effort only from their own record.
- `inputTokens` is uncached input; valid usage requires finite, non-negative `inputTokens`/`outputTokens`. When cache fields are omitted, the sum treats them as 0 but records them as unreported (explicit 0 counts as reported; an invalid value invalidates the whole record); provider `totalTokens` is ignored:

```text
Input total = uncached input + cache read + cache write
Total tokens = input total + output (reasoning is already included in output and is not added again)
```

- **Explicit 0 ≠ unreported**: all-zero is a real call; missing assistant usage is recorded as `assistantWithoutUsage`, valid usage with no route as `unattributedUsageCalls`, and invalid usage as `invalidUsageCalls` (all in `range`). Partial cache/reasoning coverage is indicated with `*` and hover coverage counts; unreported reasoning is not estimated.
- **Hit-rate sample**: uses calls that reported cache reads: `hit rate = sum of reported cache reads in sample ÷ sum of known input in sample`.
  - Missing cache writes are not imputed, and the result is flagged `≈`; calls without reported cache reads enter neither the numerator nor the denominator.
  - Full coverage with a positive denominator shows a plain percentage (including `0%`); incomplete coverage with a positive denominator shows **`≈` + striped bar + sample count**, with unreported calls excluded from both sides; no sample or a zero denominator shows `—`.
  - Example: one call with input `50`/cache read `50`/cache write `0`, and another with input `900`/cache unreported, gives sample `1/2` and displays **`≈50%`** (`50/100`), not `50/1050 ≈ 5%`.

### Auto suggestions and auxiliary overhead

**The suggestion count is not the number of execution requests, applied effort changes, or judge-model calls.** Each independent `dynamic` selection that produces a valid suggestion counts once, even if the tier is the same. Shared waits, cache or short-follow-up reuse, retry reuse, manual selection, cancellation, and no valid suggestion do not count. Judgments made before dispatch for a specialist, seat, or independent synthesizer belong to the initiating parent session and are not counted again in the child session.

- **Suggestion table**: `auto.decisionSummary` deduplicates the current session and verified subagents, merges `count` by final source `source` (`local` / `model`) and suggested tier `level`, displays the total and source subtotals, and orders groups by latest suggestion time `lastAt` (epoch milliseconds) descending.
  - Only an explicit suggestion of the model default uses `level: null`.
  - No per-task, per-turn, per-step, or per-request statistics details are stored, and execution usage is not inferred.
- **Coverage**: `auto` may be `null`.
  - Missing, unavailable, or invalid summaries are not treated as 0; only a reliable `[]` means there are no records.
  - Use `storage`, `history`, `incomplete`, and `truncated` to determine whether it is memory-only, history is unavailable, or retention is partial.
  - `legacyCounts: true` means older accounting is mixed in and may include reused or cached suggestions.
- **Auxiliary overhead**: counts only actually started effort-judging (`auto-judge`) and task-card (`task-card`) streams, separately by `kind`.
  - `auxiliaryCalls.byKind` is the session tree (including the root), while `auxiliaryCalls.rootByKind` is the current session only; **they cannot be added together**.
  - Auxiliary tokens accumulate only valid reports; missing or pending reports mean partial usage only.
  - Auxiliary overhead is no longer broken down by model and does not enter execution totals or council groups; top-level `byModel` and `byEffort` still group execution usage.
  - Legacy unclassified `judges` are listed separately.
- **Calls and timing**: record count = reported `calls` + missing or invalid `unreported` + unsettled `pending`.
  - Only settled calls can have timing (`timedCalls ≤ calls + unreported`).
  - The page shows timing coverage `timedCalls / (calls + unreported + pending)`, and average duration = `totalDurationMs ÷ timedCalls`.
  - `pending` only enters the coverage denominator and contributes no duration or timing samples.
  - Timing runs from model-stream start to end, error, timeout, or cancellation, excluding preflight or local judging.
  - Missing tokens can still have timing; no valid timing shows `—`, and a measured zero shows `0 ms`.

For example, if the judge model times out and local rules give `high`, the suggestion records only `local × high`, while the started call still counts as effort-judging overhead. This session accumulates 1,200 ms across 2 timed calls, mean 600 ms; a child session has another 900 ms across 1 timed call, giving a tree mean of 2,100 ÷ 3 = 700 ms. Task cards are counted separately. If judging and task cards report 240 and 80 tokens respectively, auxiliary overhead is 320 tokens, and the execution total stays at 18,400 tokens.

## Persistence, migration, rollback, and verification

### Storage at a glance

| Data | Location and failure policy |
| --- | --- |
| Global settings | Host settings store + deeply frozen snapshot; a read failure keeps the last committed snapshot and revision |
| Session overrides `dsh_auto_slim_sessions` | Falls back to process memory if storage is missing/unopenable |
| Task and judge ledger `dsh_auto_slim_tasks` (`per-record`) | Stores only state / hashed scope digest / judge slot; memory mode only when the storage service is entirely absent, storage failure fails closed |
| Auxiliary overhead `dsh_auto_slim_aux_aggregates/owners` (v2 `per-record`) | At most two kinds per session, accumulating call states, tokens and coverage, duration and timed count; note `unreconciled` and untraceable history; stores no individual calls or model breakdown |
| Locks, leases, progress, receipts, cross-turn context/cards | **Process memory only**, not a durable queue |
| Auto suggestions `dsh_auto_slim_auto_aggregates/owners` (v2 `per-record`) | At most 64 source × tier groups per session, storing only counts and latest time; reads v1 counts compatibly, and old `totalMs` is not used as model duration |

Both domains keep at most 1,024 sessions by session hash; over the limit, records with the earliest last activity that can be safely reclaimed are evicted first; viewing does not renew retention. Without a storage service, only bounded memory is used; an abnormal exit may lose unflushed increments. **Cleanup after 90 days without activity is off by default** and requires separate authorization. There is currently no reliable permanent-deletion signal (`immediateDeletionSupported: false`); `session/disposed`, archiving, or failing to find a session do not trigger linked deletion.
