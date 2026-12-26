# dsh-auto-slim

[简体中文](README.md) · **Design document: [DESIGN.md](DESIGN.md)**

`dsh-auto-slim 0.1.0-alpha.6` is a **DeepSeek Harness (DSH) `0.3.0-rc.3` to `<0.5.0`** plugin for specialist delegation (**Slim**), explicit council review, **Auto Level** (adaptive reasoning effort), and **Token usage**. It is a private local research build (`private: true`, not published on public npm) under MIT license.

## Purpose and lineage

- **Slim** brings the role-delegation philosophy of [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) to DSH, directly derived from [dsh-opencode-slim 1.1.5](https://github.com/liuliwang/dsh-opencode-slim) (whose lineage also includes [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode)). It keeps the main session (Orchestrator) focused on planning, trade-offs, integration, and decisions by handing bounded, self-contained subtasks to specialists, reducing main-context bloat. Slim does **not** mean model compression.
- **Auto Level** chooses reasoning effort (`reasoningEffort`) per task for an already chosen target model—never changing the model. It offers zero-call local rules and an optional judge model, deduplicated by logical task budget.
- **Token usage** reports on-demand token usage across the main session and verified subagent descendants, grouped by model, agent type, and effort, with cache hit rate, Auto Level statistics, and separate Auto judge/task-card overhead. It never prices tokens.
- **Council review** runs only on explicit user request, using independent read-only seats plus an independent synthesizer or main-model synthesis.

See [NOTICE](NOTICE) for upstream/derivative attribution (upstream authors do not endorse this package) and [LICENSE](LICENSE) for MIT terms. Full architecture, state machines, and precise boundaries are in **[DESIGN.md](DESIGN.md)**.

## Installation and UI entry points

### Install in an isolated profile

- Declared compatible with **DSH `^0.3.0-rc.3 || ^0.4.0-alpha.1`** (`0.3.0-rc.3` through `<0.5.0`). Use a dedicated profile and back up configuration. Do not enable alongside `dsh-opencode-slim`, `oh-my-dsh-slim`, `dsh-auto-effort`, or `dsh-token-usage`, or plugins exposing colliding `orchestrator`, `pipeline`, or `council`/`councillor` tool names; conflicts cause affected entry points to be refused rather than mixed.
- Web/custom profiles use `dsh plugin` (which forwards to pnpm). Desktop-managed `desktop` profiles reject npm CLI plugin commands—use the desktop UI or bundled desktop command. Set `DSH_HOME` to the target environment; if `dsh` is not on `PATH`, use `node <DSH-install>/node_modules/@deepseek-ai/dsh/lib/bin.js`.

```sh
# Link this checkout (for development; pnpm link)
dsh plugin --profile <profile> add /absolute/path/to/dsh-auto-slim

# Or pack offline and install a tarball (installs a copy)
npm pack --offline --ignore-scripts
dsh plugin --profile <profile> add ./dsh-auto-slim-0.1.0-alpha.6.tgz
```

The installer recognizes `dsh.bundle` and adds the bundle layer. After install/upgrade, prefer HMR; if restart is required or behavior is unchanged, restart the target instance and **refresh the browser**. Editing source or packing alone never updates a running profile whose dependency points to another snapshot directory (as the local `F:\dsh` profile currently does). An unauthenticated request to `http://127.0.0.1:4080/` returning HTTP 401 is normal token protection.

### Test configured models

In **Settings → Delegation → Advanced tools → Model availability check**, click **Test models**. It tests the configuration shown on the page, including unsaved edits, and reports results for the main model, enabled specialists and configured fallbacks in the active preset, and enabled council routes. Inherited routes use the DSH default model, not the current conversation.

The results table has four columns: Check, Model, Response, and Avg. latency. The test verifies model responses and latency only; it no longer displays or probes Auto Level tier selection, and it does not call a judge model. Average latency uses up to two successful model responses for the same configuration and averages successful samples only; with a single successful sample it shows that value and the sample count. Tests may incur provider usage, but send no conversation content, save no settings, and do not count toward session usage. You can cancel the test.

Fixed models can set **temperature (0–2)** or leave it blank for the provider default. This applies to specialists and fallbacks, council seats, the independent synthesizer, and a fixed Auto Level judge. The test sends each tested route with its selected temperature. **Proxy routing is managed by the host**: this DSH version supports host-wide HTTP/HTTPS proxies, not per-role or per-model proxies or SOCKS5.

### UI locations

| Location | What it does |
| --- | --- |
| **Settings → Delegation (专家委派)** | Global defaults: master switch, specialists-first, strategy, main effort & Auto, role schemes and council; trusted read-only MCP, model checks and the legacy preview live in **Advanced tools**. Click **Save changes** to apply to the next relevant operation; sent requests and active meetings are untouched, and revision conflicts refuse to overwrite. Sticky footer offers bilingual hover/focus help. |
| **Model menu → Auto Slim** | Current session's `enabled` switch and `mainEffort` only; never writes global settings. Enabling sets Dynamic Auto. Persists through `storageDomain` when available, otherwise in process memory. |
| **Conversation history** | View agent-to-agent messages, delegation tool results, and background settlement notices in the host conversation history. |
| **Conversation `Tokens` / `Token 用量` tab** | Token overview/groups, council drill-down, Auto Level stats, Auto Token overhead. Loads on open/session change, then manual **Refresh usage** only. |

## Slim: specialist delegation guide

### Defaults and quick start

Fresh defaults: master switch on, `specialistsFirst` on, strategy `balanced`; all six specialists enabled with **`model: 'inherit'` + `effort: 'default'`** (parent's model at dispatch, child model's default effort); main `mainEffort: 'dynamic'` with `auto.mode: 'local'`; council enabled in independent-synthesizer mode with `alpha`/`beta`/`gamma` enabled (`delta`/`epsilon` off), all seats and synthesizer `inherit`/`inherit`.

**So a fresh install makes zero Auto judge or task-card calls:** main uses local effort rules, ordinary specialists use model-default effort, and council never starts uninvited.

1. Adjust role models or effort modes in Settings → Delegation and save.
2. Ask naturally, e.g.: “Use `explorer` read-only to trace the session-refresh call chain,” “Have `fixer` handle null tokens in `src/auth/` and add regression tests with exact commands and exit codes,” “Let `designer` fix overlapping mobile buttons,” or “Use `librarian` to find which release added this API and cite official docs.”
3. Follow agent messages and delegation results in conversation history. To inspect consumption, open the Tokens tab and click **Refresh usage**.

### Roles, permissions, and model priorities

Model priorities are **advice for configuring models and choosing roles**—the plugin does not automatically pick models from a leaderboard. Actual routes come from the active scheme.

| Role | Best for | Tools and permissions | Model priority |
| --- | --- | --- | --- |
| **`explorer`** | Fast search, call chains, codebase recon, long-context reading | **Read-only:** `read`/`glob`/`grep`, `report_to_parent`, approved read-only MCP | Speed and cost first |
| **`oracle`** | Architecture, root causes, risk review, repeated-failure analysis (not routine checks) | **Read-only:** same as `explorer` | Capability first |
| **`designer`** | Frontend implementation, layout, visual/motion design, responsive and UX polish | May edit files and run assigned commands/checks with host permission | Frontend/visual capability first |
| **`fixer`** | Bounded edits from a clear spec; **writes/extends and runs tests**, reporting exact commands, exit codes and skips | Same write-capable surface as `designer` | Cost-performance first; escalate on failure |
| **`observer`** | Role concept is visual/PDF interpretation and OCR | **Read-only:** same as `explorer`; currently **no `read_image`**, Shell, or attachment forwarding | Visual capability first |
| **`librarian`** | Official docs, version differences, primary-source examples with citations | **Read-only, no execution:** `read`/`glob`/`grep`, host-provided `web_search`/`web_fetch`/`exa_search`/`exa_fetch`, `report_to_parent`, approved read-only MCP | Cost-performance first |

Shared rules:

- Children never receive parent chat history (`inheritContext: true` is rejected); write self-contained `prompt`s. Every plugin child is barred from re-delegation (`subagent`/`subagent_fork`/`workflow`/`orchestrator`/`slim_council`) and `ask_user_question`. Final results come back as ordinary final answers.
- Mid-run feedback uses `report_to_parent` (ordinary specialists only; `kind` + `message` ≤4,000 chars): `blocker` and `decision_needed` use urgent delivery and may wake the parent; `evidence` queues quietly with no wake (failing honestly if quiet send is unavailable, never switching to waking delivery). `accepted` only means delivery was requested—never read or complete. Direct root `send_message` to plugin children is blocked by the ownership guard in favor of `orchestrator` with `childId`.
- **Custom prompts** (up to **8,000 chars** per role/seat/synthesizer) append advisory guidance to built-in rules and grant no permissions. Leave blank for defaults; omit secrets.
- **Read-only MCP requires dual opt-in plus host permission:** role `externalTools` and global `externalToolPolicies[service] = 'read-only'` must both allow it (these fields govern read-only MCP only, not web tools or write roles). **Once a service is marked read-only, this plugin allows all of its unambiguously attributable `mcp__<service>__<tool>` tools: the bare part after `mcp__` must contain exactly one `__` separator (overlapping occurrences count) with non-empty text on both sides, and that service must be an own `'read-only'` key in `externalToolPolicies`; missing separators, multiple separators, overlapping separators, or empty sides are rejected**, regardless of `get_`/`delete_` naming—so trust only services whose entire toolset is genuinely read-only. An empty global trust list blocks all read-only MCP.

### Models, effort, fallbacks, and schemes

- **Model:** `inherit` (parent's provider/model at dispatch) or fixed `{ provider, model }`.
- **Effort is independent of model source:** `default` (model default), `inherit` (parent's resolved request-header effort when parent's current route matches and target supports it; else child default with a reason), `dynamic` (Dynamic Auto), native `auto` (only if provided by the model), or a catalog manual tier. Manual tiers are strictly validated—unsupported fails rather than silently downgrading. Ordinary roles default to `default`; council seats/synthesizer default to `inherit`.
- **Fallbacks:** up to 3 entries (4 candidates including primary), each with its own `effort`, allowed with an inherited primary. Exact provider/model/effort duplicates are skipped; same model at a different effort is distinct; blank entries are skipped at resolution.
- **Schemes** bundle all six ordinary role assignments. Create, duplicate, rename, switch, or delete non-factory schemes (`default` is permanent). Switching affects new ordinary delegations only, not council or running tasks.

**Fallback safety:** allowed after preflight failure, proven-unstarted startup rejection with released claim, or verified non-abort failure of a started read-only role. A started `fixer`/`designer` may fall back only with verified `start`+`end` evidence and **only `read`/`glob`/`grep` tool calls** (any write, Shell, MCP, or unknown tool blocks it). Never after cancellation/`aborted`, unverified start/terminal state, ledger refusal/write failure, or once a background child is confirmed running. Also, if the adapter ends the verified current child turn with **`AMBIGUOUS_DELIVERY`** (provider receipt is uncertain), fallback is disabled for **both read-only and write roles**: result is `CHILD_ERROR` with `causeCode: 'AMBIGUOUS_DELIVERY'` and fixed verify-before-retry guidance (never raw provider error text; background settlement notice likewise carries only the fixed cause and next action). Failure does not transfer task ownership; only explicit user cancellation or reassignment does.

### Strategy, scopes, and orchestrator calls

- **Visible checklist for multi-step fixes:** use host `todo_write` before the first edit or write delegation and update it after verifying each step. Internal ledgers, goals and delegate progress are separate. An explicit council request still goes first; create the checklist before any authorized follow-up edits.

- `specialistsFirst` (default on) hides native `subagent`/`subagent_fork`/`workflow` on roots; if the host cannot mask them, the plugin does not register its delegation tools (turn it off to coexist). `conservative` and `balanced` (default: delegate self-contained subtasks and parallelize independent ones) are prompt guidance only. `aggressive` also gates each user turn: until a real delegation result is `completed` or `accepted`, root write/patch aliases, Shell, code execution, and native spawn tools are blocked (read-only tools allowed). `accepted` unlocks the turn even if the child later fails; plain-text answers still bypass it.
- **Read-only preflight:** the root can call `slim_auto_workspace_status({ paths: ["src/example.js"] })` (PTC: `tools.slim_auto_workspace_status` inside `run_code`). It checks only the verified local session workspace, accepts neither commands nor a working directory, and does not unlock the aggressive gate. File status and occupancy visible to this Auto Slim process are reported separately. No visible lock does not rule out external or Shell activity, and incomplete status does not mean a clean worktree. The Git portion reports only staged and untracked entries that can be inspected safely, and does not run unstaged comparisons that could invoke Git filters. When full process confinement is unavailable, such as with the Windows ACL backend, available path metadata and task occupancy are still reported.
- **PTC and read-only role boundary:** aggressive and council-first mode are workflow gates for native tools and SDK tool bindings. A confirmed PTC-only root keeps outer `run_code`; capabilities supplied directly by the runtime stay under host policy. Ordinary read-only roles and seats use a tool-name policy and trust the host’s configured implementations; the independent synthesizer separately verifies definitions.
- **New task:** use `slim_auto_delegate({ role, prompt, scope? })` natively, or `tools.slim_auto_delegate` inside PTC `run_code`. These are the only three fields. Role IDs are case-insensitive and trimmed; the prompt must be self-contained. Scope may be a single path or an array of paths, and is required for `fixer`/`designer`. For a default dispatch (including the three-field minimal entry), make the **first nonblank line** of `prompt` one explicit title metadata line: `任务标题：简短动宾标题` or `Title: Short task action` (case-insensitive; ASCII or fullwidth colon and `Task title` accepted), followed by the complete task; each pipeline stage `prompt` gets its own title line. Use only a short action phrase—**never secrets, credentials, file paths, URLs, logs, or the task body**. Only that explicitly labelled single line is parsed, sanitized, checked for obvious unsafe content, and bounded by code points as the child display label (for example `fixer: 修复结算锁`), with no extra model call; unlabelled, blank, or unsafe titles fall back to role-only and never copy task body text. The raw `prompt` delivered to the child is preserved verbatim, and child/session identities, role, scope, matching, and ledger semantics do not change. A nonblank explicit legacy `description` still takes precedence over the title line (with its existing sanitization and role-prefix deduplication); this compatibility affects only subsequent new dispatches and **never renames current or historical child sessions**. Use `orchestrator` (PTC: `tools.orchestrator`) for append, pipelines, or legacy calls. Only an explicit legacy `intent: "spawn"` ignores blank `childId`/`replaceMessageId` strings and `pipeline: []`; real targets or stages are still refused. Rewriting the prompt does not reset an otherwise unchanged field/shape error; correcting the arguments allows an immediate retry.
- **Resume and status:** when offered, `slim_auto_resume({ childId, prompt })` sends an increment to the same parent's verified child with its original role and scope. After a verified failure, review partial edits and other side effects first. It never steers a running child, reopens a cancellation or an unconfirmed delivery or stop, or creates a new child. `settled` is reported only when the original run can be verified to its terminal state and, where persistence is required, the terminal record has been written; it may still be a verified failure or cancellation, not a success guarantee. **A verified failure of a continuation attempt is settled and verified but is not eligible for another resume**; only a verified failed ordinary first dispatch (with a free lock and matching parent/role) is resumable—failure verification and resume eligibility are separate facts. If a startup or terminal fact write fails transiently during a continuation, only **that same attempt** is repaired within a bounded budget (at most three startup-fact repair rounds before retrying the terminal write); the message is **never resent** and no new attempt is created. If the fact still cannot be persisted, the attempt stays unreconciled with its lock held and is not reported settled. A verified host terminal outcome is not rewritten as cancelled and triggers no fallback because the caller aborted later; conversely, caller abort is recorded as cancellation only when non-delivery is proven, and once `sendMessage` has actually been invoked, an `AbortError` is not proof of non-delivery. `pending` and `unreconciled` mean verification is incomplete—not failure or a stop—and authorize neither re-dispatch nor automatic lock release; use the read-only progress view by exact id for a non-settled stage. A lookup by `taskId` reports the latest logical attempt, while a lookup by `childId` reports that child session's own attempt; an earlier fallback child can report its own attempt but is not eligible for resume. Settlement does not prove that a settlement notice was delivered or that workspace side effects were verified or accepted. If a settlement notice is missing, call `slim_auto_task_status({ id })` once, where `id` is required and must be the exact `taskId` or `childId` string from a delegation receipt (at most 512 characters; no kind prefix, trimming, placeholders, or extra keys). The former `taskId`/`childId` arguments are refused with `INVALID_ARGUMENT`, and `nextAction` shows the required `{"id":"..."}` shape. When one string is both a registered child and a logical task id, the registered child takes precedence and the other interpretation is not consulted; a foreign, malformed, missing, or otherwise unverifiable identity returns the same unverified `unknown` result without disclosing another owner. In PTC use only the verified `tools` bindings. A status read is read-only, starts no task or agent, is not polling, and does not lift the aggressive or council-first constraints.
- **Scope and write coordination:** overlapping non-empty declared scopes fail before dispatch with `SCOPE_CONFLICT` (physical paths, resolving case and links). `scope` is not a sandbox and does not block all writes or Shell. Runtime lease coordination covers **only** exact native `edit`/`write` `file_path` by active local `fixer`/`designer` children: targets overlapping other active declared scopes or leases are denied before writing; allowed writes take provisional leases without expanding permission. Shell, `apply_patch`, write aliases, MCP, parent writes, and remote hosts are outside it. Denials never auto-retry/merge/revert; parents get deduplicated metadata-only `file_conflict` notices, and permitted callers must re-read after release. `scopeAudit` is an advisory post-run call summary only for completed write-role first dispatches (or completed pipeline stages) with non-empty scope.
- **Same `childId`:**

| State / `intent` | Behavior and limits |
| --- | --- |
| Running (omitted or `'append'`) | **Steer** queued as `next-step`; no new child, attempt, lock, model, or effort change. Non-empty `scope` refused (`SCOPE_ESCALATION`). Optional `replaceMessageId` replaces a still-pending steer of the same child/task/parent. State mismatch on explicit `append` returns `CHILD_RUN_STATE_CHANGED` without side effects |
| Verified idle (omitted or `'continue'`) | **Continuation** with increment prompt and a new execution lock: same verified parent, role, provider and model (start a new task to change model); effort may change on the child. Inherits cwd and original scope (narrow-only when original scope is non-empty) |
| `'spawn'` | New ordinary first dispatch only; no `childId`, `replaceMessageId`, or `pipeline` |

  Continuations and `append` return `accepted` (queued/accepted, not done). A continuation must match the host receipt's message ID to the child's committed input, its turn end, and the end of the same host run. The terminal write precedes release of this instance's lock. Missing evidence is not authorization to re-dispatch. Steer receipts track `queued` → `delivered` (only on a matching admitted `user/message`—input admission, not reading/acting) / `not_delivered` (confirmed pre-admission removal) / `unconfirmed` (non-terminal ambiguity). Withdrawal on idle/dispose is best-effort. Receipts update only the diagnostic snapshot and never wake the parent. An abort proven before send cancels that attempt and rolls it back without sending; once `sendMessage` is invoked, an abort (including its `AbortError`) does not prove non-delivery and does not rewrite a later verified host outcome as cancelled. A transient failure to persist startup/terminal facts is repaired only for the same attempt without resending the message; if repair still fails, the attempt remains unreconciled, the lock is kept, and settlement is not reported.
- **`pipeline`:** serial `{ role, prompt }` stages, each re-reading config and using its own model/fallbacks/effort/locks. Later stages get previous stage text (up to 8,000 chars) as input, not parent history; top-level `scope` applies to stages. Stops on the first non-`completed` stage or abort and returns `stages`. Incompatible with `childId` and background waits.
- **Waiting and capacity:** a direct first spawn waits up to **10 s after verified running**: finishing inside it returns the real terminal result inline with no extra notice; still running returns `accepted` and gets **one** plugin `subagent-settled` notice after verified settlement, ledger terminal write, and lock release. Legacy `waitMode: 'background'` (direct spawns only) returns `accepted` as soon as running is confirmed, with the same single notice. Preflight/judging/startup are outside the 10 s window. After `accepted`, aborting the original tool signal does not cancel the background child. **`accepted` is never completion**, and settlement is independent of notice delivery and of workspace side-effect acceptance. An ordinary first dispatch briefly waits in a cancellable queue when capacity is known full; timing out starts nothing. Unknown capacity fails closed before judging. Waiting is not started. A replay of the same host call reports the existing `taskId` and its verifiable state, without starting another child or matching requests by prompt similarity. There is no hard execution timeout.
- **Hot reload:** tools are reattached on live roots. A surviving child keeps its role restrictions, but the plugin removes its old `report_to_parent` tool. The new instance does not assume old ownership or rebuild the previous instance's scope locks; **explicit cross-instance ownership handoff is P2 pending, not a current feature**. Unloading is not proof that the old run stopped. After reload, check the original `taskId`; do not resume or start overlapping work while its outcome is unverified.
- **Progress diagnostics:** use `/api/dsh-auto-slim/progress` for a read-only session snapshot, or `slim_auto_task_status({ id })` for one exact task or child. `running` requires matching ledger state and a host `subagent/start` event. A failed ledger-fact write immediately degrades the item (`failed` when no child/start/dispatch evidence exists, otherwise `unreconciled` with a fixed reason). It recovers only when a later durable terminal fact arrives for the exact same attempt (and the same child when one is already recorded) and the degradation cause was a recoverable persistence failure; host start events, `admitted`, other or older attempts, another child, and hard storage failures never revive it. `pending`/`unreconciled` are not conclusions that the child failed or stopped; the plugin does not send `subagent-settled` or wake the parent for a first dispatch awaiting verification. The snapshot does not settle a task, release a lock, or authorize takeover or re-dispatch.

## Council review

- **Explicit requests only:** e.g. “Please run a council review of this plan” or `/council review …`. `/council` is a recognized text prefix, **not a registered slash command**; questions do not trigger it. When plugin and council are enabled and `slim_council` is registered, an explicit request locks the root's first tool call to `slim_council` (PTC-only roots may call `tools.slim_council` inside `run_code`) until the tool body is entered. Ordinary specialists need not be enabled.
- **PTC background reviews:** `run_code` returns a background job ID without capping the meeting at the enclosing PTC deadline. The council has its own Maximum wait setting in minutes (default: 99999). Collect the terminal result with `job_output` or cancel explicitly with `job_kill`. Closing the owning session or stopping the host cancels the job. Background main-model synthesis uses its current effort rather than temporarily changing a later turn.
- **Seats and tools:** five seats `alpha`–`epsilon` (first three enabled by default); choose **2–5 enabled seats** (omit `seats` or pass `[]` to use all enabled seats). Each seat gets `question`, shared optional `evidence`, and its own prompt, and sees no other seat's answer. Built-in tools are **only `read`/`glob`/`grep`**—no MCP, Shell, writes, messaging, delegation, or `report_to_parent`.
- **Models:** configured under `council` (independent of schemes, no `fallbacks`), default `inherit` model and effort—so default seats likely use the same model and raise a `sameModel` warning. Configure distinct providers/models for diversity (recommended priority, not automatic).
- **Admission and retry:** `admissionWaitMs` defaults to **30,000 ms** (1–2,147,483,647) on one event-driven meeting deadline. Timeout stops only waiting (running seats continue), but an unadmitted seat fails admission for the meeting. Each seat gets at most **2 attempts (one retry)** on retryable preflight failures, proven-unstarted rejections, or verified non-abort failures with the same resolved route; cancellation, admission failure, unverified state, or ledger refusal never retries.
- **Strict synthesis gate:** any unstarted/unadmitted seat, ledger refusal, or unverified terminal state blocks **all synthesis and `ready_for_main`**—no partial stitching. Once every selected seat started and reached verified terminal (including explicit failure), at least **1** non-empty verified completed opinion is required: one is flagged `singleOpinion` (not consensus), zero fails. Cancellation returns `aborted`.

| Mode | Behavior |
| --- | --- |
| **Independent synthesizer** (default `useMain: false`) | Configured by `council.synthesizer` (default inherit). Only host-verified `read`/`grep`/`glob` to locate and check **already-cited** sources; missing sources/tools or weak evidence stay **unverified**, and citation checks never imply tests ran. No commands, tests, writes, MCP/LSP, messaging, or delegation. Oversized input is refused without truncation; one attempt (no retry) and immediate capacity required. On success the model-facing result contains only synthesized text (no raw seat replay) and root is instructed to present it as-is; failures are reported honestly. |
| **Main-model synthesis** (`useMain: true`) | Skips the independent synthesizer (settings retained) and returns `ready_for_main` with seat originals, attempt history, failures, and instructions (**not a final answer**). Main verifies even unanimous claims and may delegate authorized checks via `orchestrator` to enabled `fixer`/`oracle`/`designer`. **Code fixes require prior user authorization**, never councillor text. `council.mainEffort` (default `inherit`) temporarily adjusts main effort and restores it afterward unless the user changes selection (user wins); `dynamic` reuses the main task's judge budget. |

## Auto Level: adaptive reasoning effort

### Layers and local rules

- Main `mainEffort`: `follow` (host/manual, no override), `default` (model default), `dynamic` (Dynamic Auto), native `'auto'` (the model adapter's own tier, **not** plugin Auto), or a manual tier. `auto.mode`: `'local'` (default, pure rules, zero judge calls) or `'model'` (judge model).
- Ordinary roles default `effort: 'default'` and council `'inherit'`, so only actors explicitly set to `dynamic` use Auto. Role/council `dynamic` still uses shared `auto` settings even when main `mainEffort` is `follow`. Every dynamic choice only changes effort on the target model, **never the model**.

| Priority | Local pattern | Choice (must be in target's declared tiers) |
| --- | --- | --- |
| 1 | Standalone small question (greetings, thanks, time/date/weather facts, polite/format modifiers) | `low` (does not pollute prior context) |
| 2 | Short follow-up/acknowledgement (≤24 compact chars, e.g. “continue”, “ok”, “still failing”) | Reuse `previousEffort` only if present and supported; else model default |
| 3 | Architecture, system design, root cause, cross-module, trade-offs | `max` |
| 4 | ≥2 distinct file targets (URLs excluded) or multi-file/refactor/debug/analysis keywords | `high` |
| 5 | Typo/rename/format/lint/small config or one file target | `low` |
| 6–7 | Question/failure hints or >120 chars → default; other ≤40 chars → `low` | `low` or model default (41–120 unmatched → default) |

- Local rules emit literal `low`/`high`/`max` (or a prior literal tier) with **no synonym mapping**; models without those exact declared ids (or with no declared tiers) fall back to model default.
- **Cross-turn context lives only in main-session memory:** `previousEffort` is the last committed non-small dynamic explicit tier (model-default selection clears it; small questions never overwrite it); `previousSummary` is the standing task's redacted summary (≤200 chars, kept across follow-ups). **Specialists and council do not receive this context**—an isolated “continue” delegated locally falls back to default. Keep delegated prompts self-contained.

### Judge model, fallback, and budget

- **Judge route:** `judgeModel: 'model'` (default) follows the **current task candidate** (main task uses main model; a role candidate uses its own model). Fixed `{ provider, model }` receives best-effort-redacted summaries, even when configured at a different provider, and does not replace the task model. **Redaction is not a confidentiality guarantee**; use local rules and turn off model task cards for sensitive work.
- **Input and call:** strips code, URLs, logs, stacks, and common secret/token patterns, then takes at most 3 sentences and **≤200 chars**, plus non-text counts and re-sanitized context. No safe prose means judge is skipped (never send truncated raw text). Tool-free, `maxTokens: 256`, no `sessionId`, preferred `reasoningEffort: 'off'` (one omit retry on `UNSUPPORTED_REASONING_EFFORT`), timeout `auto.timeoutMs` (default **5,000 ms**, 100–60,000). Answer must match a declared id exactly or uniquely case-insensitively with normal finish, else it fails.
- **Fallback:** skipped/failed judges obey `auto.failure`: `'local'` (default) runs local compatibility fallback, `'default'` uses model default. Exceptions that always try local compatibility once even with `'default'`: a judge verdict naming an undeclared target tier, or final host rejection of the chosen dynamic tier. A short follow-up judged `'off'` keeps a supported non-`'off'` previous tier when available.
- **One budget per logical task:** deduplicated by `taskId` (`revision` is metadata only), concurrent callers share one in-flight call, and cached outcomes (including failures) are reused and revalidated per candidate target. Main supplements/retries and correction continuations share task identity; each council seat and independent synthesis has its own task id; main synthesis reuses the main task budget.
- **Persistent budget never re-judges after uncertainty:** writes `pending` before calling; a `pending` record found after restart yields `judge-pending` and fallback **forever for that task id** (no TTL). Retention keeps at most 2,048 completed non-pending task records by default (bounded dedup). Only total absence of `storageDomain` selects memory mode; existing storage failure/corruption/migration requirement fails closed (refuses judge and scheduling).

### Main message flow and manual priority

- Main Auto wraps `followup`/`steer` before host inbox enqueue (never touches prepared/sent requests), judges only genuine user text, and delivers in order at most once. Busy `followup` waits for idle; busy `steer` passes through synchronously unchanged. Timeout or failure still delivers the original message once (explicit manual-tier failure marks session `failed`). Dynamic outer timeout is normalized `timeoutMs + 1s` grace.
- **Manual selection takes over immediately** (“Follow manual selection”, stored `manual`): tuning judge, roles, council, or global defaults never resumes Auto. To resume Dynamic Auto, reselect **Auto** in that session's menu or toggle Auto Slim off/on. Plugin's own selections and council temporary changes do not count as manual. Session-menu writes re-decide unprepared held work once under the newest intent. Disable/close hands accepted held messages to the host unchanged in order (`whenIdle()` is not wrapped and may return early).
- **Task card `taskCard`** (default off): needs main `dynamic` + `auto.mode: 'model'` + `taskCard: true`; updates once asynchronously after an uncancelled turn end (skips and keeps old card on short follow-ups/small questions). Uses redacted user/assistant summaries (≤200 chars each), no tools, `maxTokens: 160`, timeout `clamp(timeoutMs, 2000, 10000)` ms, `'off'` preferred with omit retry, output one line **≤120 chars**. Memory-only; failure keeps old card; late stale results cannot overwrite newer state.

## Token usage and Auto statistics

### On-demand refresh, scope, and attribution

- Loads on entering **Tokens**, switching session, or connection epoch change; afterwards **only Refresh usage** recounts it (**no polling**). Uses owner-authenticated `no-store` routes. Refresh is single-flight; unchanged `dataVersion` keeps search, expanded rows, and focus without re-rendering stats; failures keep the last good report and timestamp with a stale warning.
- **Scope:** root plus durable `origin: 'subagent'` descendants with matching `parentSession`. Excludes forks, side, and rewind branches and inherited events before `inheritedEventCount`. Candidates lacking trusted headers are marked `unreadable` without opening their logs; external/missing/unreadable logs are listed in `unavailable`, never counted as zero. Rejected non-subagent catalog links appear in `excludedNonSubagentCount` (undiscovered forks are not claimed enumerated).
- **Attribution:** `totals = rootTotals + subagentTotals`. Group by model (`provider/model`), Agent type, or effort—each partitions the same calls (model and type rows expand into effort subrows; search only filters display). `main` is root; matching-parent trusted registration (`registered`) or canonical child name `role`/`role-*` (`derived`) maps to roles/seats/`council`; everything else goes to **`other`** without guessing from display names. Cache eviction can degrade old rows to `derived`/`other`.
- **Non-additive council drill-down:** **Council only** under Agent type shows confirmed council roles' usage **already included** in totals—never add it again. Main synthesis tokens belong to `main`; independent synthesizer to `council`; seats to their own roles.

### Metrics and cache hit rate

- Route follows `request/header.config` (`model/selection` never changes it). `assistant/message` uses direct `usage` or the last valid embedded stream usage chunk (never sums chunks; invalid direct values are not replaced); `assistant/attempt` counts positive usage only (positive failed retries count, all-zero ignored); `compaction/summary` uses its own route and usage; other usage events take effort only from their own recorded field.
- `inputTokens` is **uncached input**; valid usage needs finite non-negative `inputTokens`/`outputTokens`. Omitted cache fields sum as 0 but count as unreported for coverage (explicit 0 is reported; invalid values invalidate the record). Provider `totalTokens` is ignored:

```text
Input total = uncached input + cache read + cache write
Total tokens = input total + output (reasoning is already in output—never add twice)
```

- **Explicit 0 ≠ missing:** missing assistant usage increments `assistantWithoutUsage`, unattributed valid usage `unattributedUsageCalls`, and invalid usage `invalidUsageCalls` (shown in `range` with session/call counts). Partial cache/reasoning coverage uses `*` and hover counts; unreported reasoning is not estimated.
- **Cache hit rate sample:** `hit rate = sum of reported cache reads ÷ sum of known input for those same calls`. Missing writes are not inferred, and the result is flagged as an estimate. Calls without cache reads are excluded from both sides. Full coverage with positive denominator shows a plain percentage (including `0%`); partial coverage with positive denominator shows **`≈` plus striped bar and sample count** (unsampled calls excluded from both sides); no sample or zero denominator shows `—`.
  - Example: one call with input `50`, cache read `50`, cache write `0`, plus another with input `900` and cache omitted gives sample `1/2` and **`≈50%`** (`50/100`), not `50/1050 ≈ 5%`.

### Auto Level and Auto Token overhead panels

**By Auto decision level** and **By synthesis decision level** both count logical tasks, with model default listed separately. Main-synthesis decisions are listed separately, not mixed into regular decision rows. They show levels returned by Auto, not levels observed on requests, and only cover records the report says are covered—missing parts are never backfilled with zeros.

- **Auto Level stats** cover dynamic selections in the `main`, `delegation`, and `council` scopes (main-model synthesis reuses the main task; its decisions are listed under `bySynthesisEffort`, and recent rows carry `phase: 'synthesis'`); native `auto`, manual tiers, model defaults, and history from before tracking are outside coverage and are not reconstructed from old logs or inference. They count requests from real `assistant-stream` starts (reused headers are not requests) and record metadata only: **no additional model calls, no change to stream chunks, and no extra billing**. This is a live observation of the current plugin mount: task/request detail exists only in bounded process memory for live statistics and is not the persisted history.
  - The live report describes coverage with `storage` (`persistent` / `memory` / `unavailable`), `history` (`retained` / `live-only`), optional `coverageSince`, and `incomplete`. The panel warns separately about memory-only records (not persisted), unavailable persistent history (completeness cannot be confirmed), incomplete observations (recorded data only), and live-only runs (older history is not reconstructed). Live detail that exceeds memory bounds is marked `truncated`, never backfilled with zeros; `coverageSince` marks the start of the covered window.
  - **Saved Auto decision summary (`auto.decisionSummary`)** is additive and separate from live detail: persisted history lives in its own domain `dsh_auto_slim_auto_aggregates` (v1 `per-record`), at most **1,024** session-hash rows. Each session record holds only aggregate entries keyed by source (`local` rules / `model` judgement) and returned level (literal tier id, or `null` for model default); each entry has only a count, an integer accumulated latency in milliseconds, and `lastAt` (epoch milliseconds). Average latency is computed at render as accumulated latency ÷ count and is never persisted. Latency is measured monotonically in wall-clock terms from the start of classification through the verified final decision, including fallback wait when applicable. Above 1,024 sessions, the session whose **last actual decision** is oldest is evicted (not the last read; reads never refresh eviction order); later decisions for an evicted session start a fresh aggregate without restoring evicted history. Aggregates store no prompts, callers, task/request/turn/attempt detail, scope, tokens, or reason codes; judge/task-card token overhead remains in its own store and is never mixed in. Persisted updates are not crash-guaranteed: an abrupt exit may lose the unflushed tail. Cross-mount write/eviction coverage markers are implementation details with no fixed names or shapes promised here; missing or unknown markers are never treated as complete history or zero. The old detailed domain `dsh_auto_slim_auto_decisions` is left untouched and is not migrated, cleared, or rewritten, and is never converted or inferred into per-source counts or latency; old reports and legacy field shapes remain supported, and missing fields are not zero.
  - Missing or unreadable detail collections are treated as unknown, not empty: when `byEffort`, `byFallback`, or `recentRequests` is not an array, its card is omitted and no “No observed request or fallback details yet” empty state is shown; the empty state appears only when all three are known arrays and all are empty. Likewise, a missing or unreadable `byDecisionEffort` hides the whole decision-level block, and the “No Auto decisions recorded yet” note requires an explicit empty array. Missing fields are never rendered as zero or as an empty list. When `auto.decisionSummary` is missing or not an array, the whole saved-summary block is omitted (no empty state, no zero); malformed entries are ignored with a notice; an entry missing its latency sum shows `—` for average latency, never zero.

| Metric | Meaning |
| --- | --- |
| Auto triggers | Dynamic logical tasks (reused judgements for one task count once) |
| Host config observed | Tasks with at least one stream start carrying a readable request config; **this does not show that request tiers strictly matched Auto's choice** |
| Unconfirmed | Tasks without a readable host config (Auto triggers − Host config observed) |
| Fallbacks | Tasks seeing at least one fallback reason (**can overlap with Host config observed**) |
| Observed requests | Real stream starts deduplicated by (request session, turn, step, attemptId, observation epoch)—can exceed task count |
| Matched / Mismatched / Unverified | Each observed request compared with Auto's choice: consistent / inconsistent (`selection-mismatch`) / unverifiable; the three sum to Observed requests. Reports without these fields show only Observed requests, never a fabricated zero |
| Judge calls (overhead) | Total recorded `auto-judge` calls (reported + unreported + pending), **separate overhead**, not task or request counts; see Auto Token overhead below |

  Final efforts come from actual request status (explicit tier or `model-default` shown as Model default without guessing adapter internals, or unconfirmed; mismatches record `selection-mismatch`). Fallback reasons count tasks; recent requests show the last 12 without prompts or IDs, and synthesis requests carry a Synthesis tag; overflow warns of truncation.
- **Auto Token overhead** has two cards—**Effort judgement** (`auto-judge`) and **Task card** (`task-card`)—recording **only started streams** (preflight skips excluded), deduplicated by stable `callId` in `dsh_auto_slim_aux_usage` per-record storage (hashed keys, no card text), with monotonic status and conflict-safe replay.
  - Card tokens sum reported usage only; **Recorded calls** = reported + unreported (including invalid) + pending. Overhead is **excluded from session totals and all session/council groups**—check session totals plus Auto overhead together and mind gaps. Legacy untyped callbacks appear only in a separate compatibility table, also outside totals.
  - Without `storageDomain`, a bounded memory store (4,096 calls) is labeled as memory-only. Unopenable persistent domains, unrecoverable state, or failed snapshot reads are marked `unavailable`; ordinary write failures and conflicting replays are reported as `unreconciled` warnings. Neither case falls back to partial memory or overwrites prior durable totals. History before tracking existed is marked `untraceable`—never treated as zero or guessed.

## Persistence, migration, rollback, and verification

### State storage at a glance

| Data | Where and failure policy |
| --- | --- |
| Global settings | Host settings store + frozen snapshots; read failure keeps last committed snapshot/revision |
| Session overrides (`dsh_auto_slim_sessions`) | Falls back to process memory if domain missing/unopenable |
| Task/judge ledger (`dsh_auto_slim_tasks`, `per-record`) | Stores state, hashed scope digest, judge slot only; memory only if storage service absent; existing storage failure is fail-closed |
| Auto overhead (`dsh_auto_slim_aux_usage`, per-record) | Counters and attribution only; bounded memory without facility; `unavailable` on persistent open/read failure, `unreconciled` on write/replay conflicts |
| Locks, leases, progress, receipts, cross-turn context/cards | **Process memory only**, not durable queues |
| Auto decision aggregates (`dsh_auto_slim_auto_aggregates`, v1 `per-record`) | At most 1,024 session-hash rows; each session keeps only per-source (`local`/`model`) × returned-level (literal or `null` model default) counts, integer latency sums, and `lastAt`; overflow evicts the oldest last actual decision; averages are computed at render; no prompts, callers, or per-call detail; an abrupt exit may lose the unflushed tail |
| Live Auto detail and legacy detailed domain (`dsh_auto_slim_auto_decisions`) | Live task/request/fallback detail stays only in bounded process memory; the legacy detailed domain is left untouched and never converted into per-source counts or latency; missing or unavailable fields are shown as unknown, not zero |

An exhausted transient cleanup budget is retried once a minute while overflow persists. Auxiliary usage totals cover the most recent 4,096 tracked call records, not lifetime history.

### Offline legacy JSON ledger migration (source checkout only)

When a legacy `dsh_auto_slim_tasks.json` exists without a `tasks/` directory, the ledger refuses to open (`ledger-migration-required`) rather than auto-migrating. The script is **only in the source checkout** (excluded from the runtime package) and handles only that JSON v1 `single` layout.

1. **Stop all DSH instances and writers** using that storage, back up storage and configuration, and confirm the absolute JSON storage root (often `<DSH_HOME>/storages`, verify profile routing).
2. Run read-only preflight, then offline apply while still stopped:

```sh
node scripts/migrate-task-ledger.mjs --storage-root "<absolute-storage-root>"
node scripts/migrate-task-ledger.mjs --storage-root "<absolute-storage-root>" --apply --offline
```

Original file stays untouched; backup, lock, journal, and verified staging on the same volume are retained and published by rename. Existing target or lock refuses any merge. Unsafe keys become deterministic hashes while preserving original `taskId`. After an error, keep all artifacts and inspect—**do not blindly rerun**. `pending` judgements remain occupied. Non-JSON backends are unsupported.

Back up old package, profile metadata, and storage before upgrades and test in a separate profile first. Rollback: stop target instance → restore known-good package/configuration (or disable/remove this package) → if the ledger was migrated, restore the original single-file backup into a **separate recovery storage root**, verify record counts, and switch the old version to it (post-migration writes in the new tree do not merge backward) → restart and refresh browser.

### Verification

```sh
node scripts/build-client.mjs --check
npm test                                  # without DSH_HOST_ROOT, one host-JSON storage probe skips
DSH_HOST_ROOT=F:/dsh npm test             # PowerShell: $env:DSH_HOST_ROOT = 'F:/dsh'
npm run test:regression
npm run test:perf                         # config read/invalidation semantics, not a latency benchmark
npm run test:host -- --require-host --host F:/dsh
npm run test:host:migration -- --host F:/dsh
npm run check
DSH_HOST_ROOT=F:/dsh npm run check:release
```

- **Use `npm run check:release` in CI and release checks** (it includes `--require-host`). Without it, an unconfigured host makes `test:host` print `SKIP` and exit 0 (and `npm run check` can pass with `SKIP`). `--host` overrides `DSH_HOST_ROOT`; `--keep` preserves isolated temp profiles for inspection (do not publish them).
- Host smoke uses a temporary profile and local in-memory models—no external models and no touching the running `4080` GUI—covering real loading, PTC tool surfaces, native/PTC entry diagnostics, file-conflict denial, routing, and restart-persistent judge ledger behavior. Migration probe separately checks legacy refusal, offline conversion, restart without new judge calls, and rollback. Browser probes are manual-only.
- **Historical measurement (baseline commit `638686c` plus documentation/package-list changes at that time; host `F:/dsh` at `0.3.0-rc.4`)**: `--check` passed; `npm test` without host root was **999 passed / 1 skipped / 0 failed**, and with `DSH_HOST_ROOT=F:/dsh` was **1000/1000 passed, 0 skipped**; strict `test:host` and `test:host:migration` both **PASS (exit 0)**. That record does not cover the later integration fixes and was not re-run for this documentation update; it does **not** mean the running `4080` instance has loaded this checkout.

## Known limitations

- **P0-05 / S-01 unmet:** no deterministic natural-language task-attribution gate before execution; ordinary delegation relies on explicit `orchestrator` calls and plain-text answers cannot be reliably intercepted. Aggressive mode also unlocks once per turn.
- **Observer's tools are narrower than its label:** no `read_image` or attachment forwarding; visual inputs must be reachable through allowed read-only/MCP tools.
- **No hard task timeout**, **cross-turn Auto context only in main sessions**, in-memory locks/progress/receipts/cards. Live Auto detail is memory-only; persisted history keeps only per-source/level decision aggregates for at most 1,024 sessions (count, integer latency sum, last decision time), evicting the oldest last actual decision and never converting the old detailed domain; an abrupt exit may lose the unflushed tail, and missing or unknown coverage markers are not complete history or zero. Scope/lease coordination is not an OS sandbox.
- **P2 pending, not current features:** explicit cross-instance HMR ownership handoff, and distinguishing a terminal whole-review result from a closing reply. After reload, check by exact ID; the plugin does not take over old tasks automatically.
- **Usage reflects reported data only**, and headline totals exclude Auto overhead. Exact **DSH `0.3.0-rc.4`** target with **single-process** coordination; host permissions and sandboxes are the final boundary.
