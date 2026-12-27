# dsh-auto-slim Design

> Design reference for `dsh-auto-slim` `0.1.0`, declaring compatibility with DeepSeek Harness (DSH) `>=0.3.0-0 <0.7.0-0` (`0.3.0` prerelease through `<0.7.0`, excluding 0.7 prereleases). It describes the implemented architecture and behavioral contracts, not a roadmap or a claim that any particular running Web instance has loaded this build.

Related documents: [Chinese User Guide](README.md) · [English User Guide](README_en.md)

### Contents

1. [Purpose, lineage, and design goals](#1-purpose-lineage-and-design-goals)
2. [Host integration and architecture](#2-host-integration-and-architecture)
3. [Configuration model and state precedence](#3-configuration-model-and-state-precedence)
4. [Specialist roles, schemes, and permissions](#4-specialist-roles-schemes-and-permissions)
5. [Model routes and effort preflight](#5-model-routes-and-effort-preflight)
6. [Delegation engine (`slim_auto_orchestrator`)](#6-delegation-engine-slim_auto_orchestrator)
7. [Durable task and judge ledger](#7-durable-task-and-judge-ledger)
8. [Entry evidence, adaptive feedback, and diagnostics](#8-entry-evidence-adaptive-feedback-and-diagnostics)
9. [Council review (`slim_auto_council`)](#9-council-review-slim_auto_council)
10. [Auto Level: adaptive reasoning effort](#10-auto-level-adaptive-reasoning-effort)
11. [Token usage and Auto telemetry](#11-token-usage-and-auto-telemetry)
12. [Delegation progress and Web surfaces](#12-delegation-progress-and-web-surfaces)
13. [Reliability, security posture, and known limits](#13-reliability-security-posture-and-known-limits)
14. [Build, packaging, deployment, verification, and rollback](#14-build-packaging-deployment-verification-and-rollback)
15. [Licensing and attribution summary](#15-licensing-and-attribution-summary)

## 1. Purpose, lineage, and design goals

`dsh-auto-slim` is a DeepSeek Harness plugin for role-based specialist delegation, explicit multi-model council review, adaptive reasoning effort (Auto Level), and session-tree Token accounting. It is distributed as a private local research build under the MIT license and declares a host engine range of `>=0.3.0-0 <0.7.0-0`.

Its specialist model follows **oh-my-opencode-slim** (`https://github.com/alvinunreal/oh-my-opencode-slim`), which itself builds on **oh-my-opencode** (`https://github.com/code-yeongyu/oh-my-opencode`). The direct implementation ancestor is the independent DSH adaptation **dsh-opencode-slim `1.1.5`** (`https://github.com/liuliwang/dsh-opencode-slim`). Role prompts and routing concepts were condensed or adapted under MIT; source and copyright attribution is preserved in `LICENSE` and `NOTICE`. The development-only `upstream/` snapshot is a reference and is excluded from the runtime package.

### What “Slim” means here

Slim is a **context and responsibility partitioning** strategy, not model compression or context summarization:

- Keep the main conversation (the **Orchestrator**) focused on problem framing, architecture, trade-offs, integration, and final judgment.
- Hand bounded, self-contained work to a matching specialist subagent with its own fresh context, configured model route, reasoning effort, and least-privilege tool policy.
- Keep the main conversation's prefix stable and pass context explicitly rather than forking the parent transcript into every child.
- Match models and reasoning strength to the work: deep reasoning for architecture and risk, speed and cost for search and routine edits, visual capability for visual analysis, and provider/model diversity for independent review.

On top of the five upstream specialist concepts (`explorer`, `oracle`, `designer`, `fixer`, `observer`), this project adds a sixth ordinary specialist (`librarian`) and four substantial subsystems: a lifecycle-verified delegation dispatcher, an explicit council (`slim_auto_council`), shared Dynamic Auto effort control, and on-demand Token/Auto observability.

### Non-goals

- **Not automatic model discovery by benchmark.** Role model priorities guide model assignment and role selection; runtime routes come from explicit configuration or inheritance, never from a hidden leaderboard.
- **Not an operating-system sandbox.** Host permissions, approvals, and filesystem sandboxes remain the final authority. Declared write scopes coordinate work and produce advisory audits.
- **Not a natural-language command interceptor for ordinary delegation.** Delegation happens when the model explicitly invokes `slim_auto_orchestrator`. Only aggressive self-work gating and explicit council requests have targeted runtime guards.
- **Not a billing or hard real-time system.** Token accounting never computes prices; judge, admission, and post-start wait budgets are not task execution deadlines and do not guarantee killing a running child.
- **Not a general DAG workflow engine.** `pipeline` is a serial chain with bounded text handoff; parallel fan-out is expressed by issuing independent `slim_auto_orchestrator` calls.

### Terminology

| Term | Meaning |
| --- | --- |
| **Slim** | The specialist delegation subsystem and its role/prompt/routing policies. |
| **Auto Slim** | The Web model-menu control for one session's plugin switch (`enabled`) and main effort (`mainEffort`); also used informally for the whole plugin family. |
| **Orchestrator / root** | A parentless main Agent session. Root status is verified from session metadata and live identity, not from model text. |
| **Dynamic Auto** | Plugin policy mode (`dynamic`) that chooses reasoning effort from the target model's declared tiers. Never a model name change. |
| **Native `auto`** | An adapter/model effort id literally equal to `'auto'`. Validated and forwarded like any other manual tier; unrelated to plugin Dynamic Auto. |
| **Council seat** | One of five configured read-only reviewers (`alpha`–`epsilon`), spawned under role `councillor-<seat>`. |
| **Independent synthesizer** | Dedicated role `council` in default council mode; checks cited sources and returns one synthesis. |
| **Logical task (`taskId`)** | Identity of one deliverable across route fallbacks, retries, and correction continuations. Owns the judge budget slot. |
| **Attempt (`attemptId`)** | One recorded execution attempt within a logical task. A route fallback or retry creates a new attempt. |
| **Execution lock** | In-process registry reservation for one active execution round on a child. Distinct from both logical task and child identity. |
| **`accepted`** | Non-terminal receipt meaning work was started or queued under a stated contract. Never proof of completion. |
| **`delivered`** | For a running-child steer, proof that the host admitted that exact message into child input. Still not proof that the model read or acted on it. |

## 2. Host integration and architecture

### Package and loader contract

The package is native Node ESM with no build step for host code. Its bundle manifest points to one Cordis patch that inserts loader entry `id: auto-slim`, `name: 'dsh-auto-slim'`; that id matches the exported plugin `name`. The package root exports the host facade (`Config`, `apply`, `name`, inspection helpers), and `./client` exports a Classic browser script.

`Config` is a Schemastery schema whose top-level business fields are marked volatile. `apply(ctx, config)` mounts runtime services synchronously where possible, performs an awaited initial session-override load before effort controllers read configuration, and returns an idempotent asynchronous disposer. If any factory fails during mounting, everything already created is torn down before the original registration error is rethrown. Teardown runs in reverse dependency order so tools and child surfaces detach before registries, ledgers, and configuration stores close.

### Host services and optionality

| Service | Requirement | Used for |
| --- | --- | --- |
| `llm`, `subagents`, `tools` | Mandatory injection | Model catalog/call resolution and streams, child activation/messaging/capacity, tool registration/restriction/guards. |
| `settings`, `clientModules` | Optional child injection | Disables host auto-generated settings UI for this plugin (`auto: false`) so the plugin's own settings section is the single presentation. |
| `connection` | Optional child injection | Registers owner-authenticated HTTP routes for usage, session overrides, and progress. Non-Web profiles still mount runtime features. |
| `storageDomain` | Optional, feature-detected | Durable session overrides, task/judge ledger, and typed auxiliary Token usage. Each subsystem has an explicit degradation policy. |
| `systemPrompt`, `agents`, `sessionPersistence` | Feature-detected | Prompt sections/dynamic contexts, live Agent lookup, verified session headers and cold revision checks. |

### Architectural overview

```mermaid
flowchart LR
  H[DSH host services and session events] --> CS[Lazy frozen config store]
  H --> SS[Per-session override store]
  CS --> SS
  SS --> ME[Main effort controller]
  SS --> DP[Specialist dispatcher]
  SS --> CC[Council coordinator]
  TL[Durable task and judge ledger] --> ME
  TL --> DP
  TL --> CC
  TR[In-memory task registry and ownership guard] --> DP
  TR --> CC
  ME --> ER[Shared effort preflight]
  DP --> ER
  CC --> ER
  ER --> H
  DP --> OR[Orchestrator tool surface]
  CC --> CT[Slim council tool surface]
  DP --> PG[Progress projection]
  CC --> PG
  H --> UT[On-demand usage tracker]
  AU[Auxiliary Auto usage store] --> UT
  AD[Live Auto decision tracker] --> UT
  UT --> WEB[Settings, model menu, Token view]
  PG --> DIAG[Read-only progress API]
  SS --> WEB
```

The base observation layer wraps configuration snapshots and forwards redacted subagent/request observations on the `auto-slim/evidence` event channel. It never registers an `agent/request` interceptor and never rewrites model streams. Model-selection notifications cancel non-committing in-flight route validations *before* evidence listeners run, so a slow or throwing observer cannot prevent manual selection from winning.

### Transport and ownership awareness

DSH profiles may expose tools natively or through a PTC root whose only outer tool is `run_code` and whose callable bindings are exposed as inner SDK calls. The plugin distinguishes three layers:

- **Outer transport:** `run_code` succeeding only proves the outer program ran. It never proves `slim_auto_orchestrator` was called, admitted, or started a child.
- **Inner binding:** inner calls are correlated by real `subCallId`/`callId` and outer `rootCallId` when the host provides them. Inner `ToolGuard` checks run under the binding's real tool name.
- **Definition ownership:** a visible name is insufficient. Where possible, the plugin compares the resolved definition (or its `origin` chain) against its own registered definition, and pins per-step declarations when a model step captured a snapshot.

Verified PTC-only roots get prompt guidance naming `tools.slim_auto_orchestrator(...)` or `tools.slim_auto_council(...)` inside `run_code`. For rc.4 wrappers that expose the real host program entry but hide `bindings()`, the official program entry's identity lookup proves a matching definition. Observations are tied to the exact captured step; a change in live binding identity invalidates them. Other opaque wrappers, missing/foreign bindings and stale steps do not get call guidance. An opaque or otherwise unverified entry does not justify an aggressive self-work lock. This does not authorize any tool or substitute a delegation entry.

For authorized multi-step fixes, root guidance asks for a visible `todo_write` checklist before file changes or write delegation, updated after each verified step. A goal, task ledger or progress snapshot is not a checklist. This is workflow guidance, not a new runtime write gate; explicit council-first and host permissions remain unchanged.

### Compatibility and conflict policy

Before exposing delegation or council tools on a root, the plugin inspects live root-scoped loader entries and other visible runtime tools. It refuses registration rather than competing with:

- Live instances of `dsh-opencode-slim`, `oh-my-dsh-slim`, `dsh-auto-effort`, or `dsh-token-usage` (by package name or well-known entry id). Disabled or non-loaded entries, nested plugin-owned include trees, and this plugin itself are ignored.
- Pre-existing `slim_auto_orchestrator` or `pipeline` tools, or tool names in the `council`/`councillor` family (optionally prefixed `subagent_` and suffixed with seat-like segments).
- A separate `slim_auto_council` name collision on a root blocks council registration only for that root. Package-level conflicts and `pipeline`/`council`-family collisions appear in the shared conflict list and disable both delegation entries and council registration.
- A foreign `slim_auto_orchestrator` tool blocks only the `slim_auto_orchestrator` entry on that root (`slim_auto_delegate` can remain registered); similarly, a foreign `slim_auto_delegate` blocks only that entry. Unaffected verified delegation entries remain available.
- A foreign tool named only `orchestrator` (the former generic name) is not a conflict by itself: the plugin neither adopts nor replaces it, and registers under `slim_auto_orchestrator` when that entry is usable. Real new-name collisions and the existing package and `pipeline`/`council`-family conflicts above still refuse registration as before.

The public tool names are `slim_auto_orchestrator`, `slim_auto_council`, and `slim_auto_feedback`. Legacy names are not retained as aliases; existing scripts and prompts must call the new names. The `/council` text prefix is unchanged and is still not a registered slash command.

Plugin surfaces also require a working global `ctx.tools.guard`. If `specialistsFirst` is enabled, root built-in spawn tools (`subagent`, `subagent_fork`, `workflow`) must be maskable; otherwise `slim_auto_orchestrator` is deliberately not registered alongside unmasked native spawn tools. Turning `specialistsFirst` off permits native delegation tools to coexist.

Disabling the master switch, disabling council, disabling all specialists in the active scheme, changing strategy, or resolving a conflict updates root surfaces reversibly on configuration updates. `slim_auto_council` requires only plugin and council enablement; it does not require any ordinary specialist to be enabled.

## 3. Configuration model and state precedence

### Two configuration layers

Effective configuration for a session is the current global snapshot overlaid with at most three session fields: `enabled`, `mainEffort`, and the `manual` takeover marker (which forces effective `mainEffort` to `'follow'`). Session menus **cannot** override role models, role efforts, fallback lists, judge settings, strategy, schemes, or council settings.

Global defaults are stored and saved through DSH's settings/configuration form service. Session overrides go through a separate owner-only endpoint and never submit the global settings draft. With `storageDomain`, session overrides survive page reload, HMR reattach, and host restart; without it (or if opening the session domain fails), they remain process-local without blocking plugin mount.

### Defaults and schema normalization

The effective defaults supplied by `Config` on normal host load are:

| Path | Default | Constraints and meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for new plugin delegation, council, and main Auto. Never cancels already running work. |
| `specialistsFirst` | `true` | Hide native spawn tools on roots while plugin delegation is available. |
| `delegationStrategy` | `'balanced'` | `'conservative'`, `'balanced'`, or `'aggressive'`. |
| `activeScheme` | `'default'` | Falls back to factory scheme when the named id is absent. |
| `schemes` | One factory scheme | Factory id `'default'` is always present and non-deletable. |
| `specialists.*.enabled` | `true` | All six canonical roles start enabled in each scheme. |
| `specialists.*.model` | `'inherit'` | Or `{ provider, model }`. Inherit snapshots the parent's model at dispatch. |
| `specialists.*.effort` | `'default'` | `'default'`, `'inherit'`, `'dynamic'`, native `'auto'`, or a manual tier string. |
| `specialists.*.fallbacks` | `[]` | Up to three `{ provider, model, effort }` entries. |
| `specialists.*.prompt` | `''` | Advisory instructions appended to role prompt; maximum 8,000 characters. |
| `specialists.*.externalTools` | `'all'` | MCP service scope for read-only roles: `'all'` or an array of service ids. |
| `externalToolPolicies` | `{}` | Only entries with value `'read-only'` survive normalization. |
| `mainEffort` | `'dynamic'` | Schema accepts string; UI offers `follow`, `default`, `dynamic`, native `auto`, and catalog manual tiers. |
| `auto.mode` | `'local'` | `'local'` or `'model'`. |
| `auto.judgeModel` | `'model'` | `'model'` (follow target task model), `{ provider, model }`, or schema-permitted string such as `'provider/model'`. |
| `auto.timeoutMs` | `5000` | Integer `100`–`60000` ms. Bounds judge wait, not task execution. |
| `auto.failure` | `'local'` | `'local'` (local-rule fallback) or `'default'` (omit effort). |
| `auto.taskCard` | `false` | Only literal `true` enables optional main-session task cards. |
| `council.enabled` | `true` | Allows future meetings; does not start one. |
| `council.admissionWaitMs` | `30000` | Positive integer `1`–`2147483647` ms on one meeting-wide admission deadline. |
| `council.maxWaitMinutes` | `99999` | Whole minutes `1`–`99999` for the council itself, not a caller's wait. Existing values are unchanged. |
| `council.useMain` | `false` | `false` uses independent synthesizer; `true` hands synthesis to the main model. |
| `council.mainEffort` | `'inherit'` | Legacy setting retained on save. Only direct, synchronous coordinator calls can use it; background reviews ignore it. |
| `council.seats` | `alpha`, `beta`, `gamma` enabled | `delta` and `epsilon` disabled. Every seat defaults `{ model: 'inherit', effort: 'inherit', prompt: '' }`. |
| `council.synthesizer` | `{ model: 'inherit', effort: 'inherit', prompt: '' }` | Stored value is preserved while `useMain` is true. |

Two normalization layers intentionally differ:

1. **Schema layer:** supplies defaults above, enforces field shapes/lengths/bounds, and allows stale independent-synthesizer data to remain stored without shape validation while `useMain` is explicitly `true`.
2. **Business normalization:** mutates an owned plain JSON copy in place to avoid repeated cloning, preserves unknown non-upstream fields and unknown specialist entries, fills missing canonical role assignments, removes duplicate/invalid scheme entries, migrates legacy `fallbackModel`/`fallbackEffort` once into `fallbacks`, removes legacy `promptAppend`, caps fallbacks at three, and validates a present `council.admissionWaitMs` strictly. Pure `normalizeConfig({})` intentionally leaves absent `council` and `mainEffort` absent for upstream compatibility; callers outside host schema parsing must not confuse pure normalization output with schema-materialized defaults.

Model-catalog membership, exact effort support, concrete fallback provider/model pairs, and the 2–5 active-seat rule belong to the business/UI validation layer, not the schema alone. Duplicate fallback detection compares the full `(provider, model, effort)` triple; the same model at a different effort is a valid distinct fallback. Malformed or blank fallback entries can occupy a configured slot but are skipped when building runtime route candidates.

### Lazy immutable snapshots

All runtime consumers share one store per plugin context:

- Creation registers only a `loader/volatile-update` invalidation listener. No configuration is read or committed during mount.
- On first read after invalidation, volatile `{ get() }` references are unwrapped into a detached plain JSON tree, normalized once, deep-frozen, and assigned the next monotonically increasing revision.
- A failed copy, normalization, or freeze keeps the last committed snapshot and revision and leaves the store dirty for retry.
- Subscribers are notified only after a new revision commits. Subscriber exceptions and rejected promises are contained. A real commit publishes `config.committed` with the revision.

Configuration changes apply to future work according to each subsystem's pinning boundary: an ordinary spawn/fallback chain captures its configuration for that attempt sequence, each pipeline stage reads a fresh snapshot, a council pins one snapshot and revision for the entire meeting, and a main-effort job captures configuration when it begins processing a held message.

### Global settings drafts and concurrency

The settings page maintains an immutable client draft and a set of dirty top-level paths. Edits use structural sharing and semantic comparison, so reverting a field removes it from the dirty set. Saving submits field-level `set` operations only for dirty fields, never a blind full-document overwrite, and relies on host revision checks to reject concurrent edits from another client. On conflict, the draft is retained and the user is asked to discard and reapply.

Scheme editing preserves untouched legacy role entries and unknown fields rather than materializing defaults everywhere on load. Switching schemes changes all six ordinary specialist assignments together and never alters council settings or running tasks. The factory scheme cannot be deleted; new schemes can be created from defaults, duplicated, renamed, and deleted with confirmation before save.

An optional legacy-preview box accepts pasted redacted JSON up to 128 KiB and computes a local summary of recognized switches, strategy, scheme counts, fixed routes, and fallback counts. It does not read legacy files, import settings, merge into the draft, or persist pasted input.

### Session override lifecycle and persistence

Session overrides are stored in `storageDomain` domain `dsh_auto_slim_sessions` (version 1, `layout: 'single'`, table `sessions`). Records carry `{ schema: 1, sessionId, enabled?, mainEffort?, manual? }` and are validated before load. Durable writes are serialized; writes carry per-session intent tokens so a newer menu write or host manual takeover invalidates an older validation/write in flight (HTTP `409 stale_selection` rather than last-writer-wins).

- Setting `enabled: true` also sets `mainEffort: 'dynamic'` and clears `manual`.
- Setting `enabled: false` changes only the switch, preserving remembered effort/manual fields for later re-enable (explicit enable writes `dynamic` again).
- Setting `mainEffort` records that choice and clears `manual`.
- A host manual selection records `manual: true` and forces effective `mainEffort: 'follow'` without emitting a session-change notification that would restart the main controller.
- Explicit manual effort writes are validated against the live Agent's target model before commit. Known unsupported levels return `400 unsupported_effort`; temporarily unverifiable levels return `503 effort_unavailable`; a cold/unloaded Agent can store `pending` and revalidates before its next request. Policy tokens (`dynamic`, `default`, `follow`) skip adapter-tier validation.

If the session domain cannot be opened, all of this logic still runs in process memory. Failure to persist a host manual takeover does not undo the in-memory takeover; it is reported through a bounded diagnostic event.

## 4. Specialist roles, schemes, and permissions

### Canonical roles

Model priorities below are **selection and configuration guidance**, not hidden automatic model routing. Every ordinary role starts with `model: 'inherit'` and `effort: 'default'`.

| Role (UI label) | Responsibility | Mutation | Runtime built-in tools | Model priority guidance |
| --- | --- | --- | --- | --- |
| `explorer` | Fast code search, call-chain lookup, long-context reading, repository recon. | Read-only | `read`, `glob`, `grep`, `slim_auto_read` (plugin-owned definition required), `slim_auto_feedback`, plus approved read-only MCP. | Speed and cost first. |
| `oracle` | Architecture, deep root-cause analysis, trade-offs, risk review, repeated-failure debugging. Not routine checks. | Read-only | Same strict read-only set as `explorer`. | Capability first. |
| `designer` | Frontend/UI implementation, layout, typography, motion, responsive behavior, UX polish. | May write and run assigned checks | Inherited host tools except re-delegation and user-question tools, plus plugin-owned `slim_auto_read`. | Capability (including frontend/visual ability) first. |
| `fixer` | Bounded edits from a clear specification; owns assigned test writing, execution, exact commands/results/exit codes, and in-scope fixes. | May write and run tests | Inherited host tools except re-delegation and user-question tools, plus plugin-owned `slim_auto_read`. | Cost-performance first; escalate after failure. |
| `observer` | Intended for visual inspection and OCR of screenshots, charts, and PDFs. | Read-only | Same strict read-only set as `explorer` (see limitation below). | Visual capability first. |
| `librarian` | Official documentation, release/version verification, primary-source examples with traceable citations. | Read-only; no code execution | `read`, `glob`, `grep`, `slim_auto_read` (plugin-owned definition required); host-provided `web_search`, `web_fetch`, `exa_search`, `exa_fetch`; `platform_search` (provided by another plugin, using that provider's own authorization); `slim_auto_feedback`; approved read-only MCP. | Cost-performance first. |

Important boundaries behind the table:

- **Observer's current tool surface is narrower than its role description.** `read_image`, `read_audio`, shell commands, code conversion tools, and parent message attachments are not exposed or forwarded; host web tools and LSP are not exposed to ordinary read-only specialists either. Observer can perform visual/OCR work only when needed content is reachable through its allowed tools (including the `slim_auto_read` batching wrapper) or already present in the task text. Otherwise the main model must inspect the image itself or provide an allowed research path.
- **Librarian's network access depends on the host.** Its four named web tools are kept only when the host already offers them, and `platform_search` belongs to another plugin and keeps that provider's own authorization. `externalTools` controls MCP only and never disables those built-in web tools. If network access is unavailable, its prompt requires reporting the limitation rather than inventing citations.
- **No child re-delegates or prompts the human directly.** All plugin children are denied `subagent`, `subagent_fork`, `workflow`, `slim_auto_orchestrator`, and `slim_auto_council`. All children are also denied `ask_user_question`. Ordinary specialists must report blockers or needed decisions to their parent; write roles and read-only roles alike deliver their final result as an ordinary final answer.
- **Custom prompts are advisory.** Built-in role rules and handoff rules are retained, and custom `prompt` text (trimmed, up to 8,000 characters) is appended under an explicit advisory heading. It cannot grant tools, override host approvals, remove read-only limits, authorize out-of-scope writes, or replace user decisions.

### Tool policy enforcement layers

Permissions are not trusted to prompt compliance. Plugin-owned children are claimed in an in-memory task registry before spawn and verified on `agent/created` (and again at tool execution and reporting time):

1. **Parentage verification:** a registry claim must agree with the child's durable `parentSession`. Disagreement refuses session creation or conservatively blocks mutating/shell/message tools. Unclaimed native children are left untouched.
2. **Scoped ToolGuard installation:** every claimed child installs an execution-time guard bound to the exact Agent object and session id. A host without `tools.guard` refuses child creation; guard evaluation errors deny the call.
3. **Visibility masking and filtered roots:** inherited tools are restricted with `allow` (read-only families) or `deny` (write roles), then the actual visible `getAll(agent)` surface is checked. Because host `restrict()` does not mask tools registered on a scope's own layer, disallowed leftover tools are removed by installing a read-only child-scoped native root containing only allowed resolved definitions where supported; otherwise child creation fails.
4. **PTC handling:** non-write children on a PTC-only root resolve the projected bindings and receive a child-scoped native root of allowed definitions—never an arbitrary-code `run_code` entry. Write roles keep host-granted inherited tools (including a PTC `run_code` outer surface where present) subject to the same inner tool guards. `slim_auto_read` is authorized for the root, write roles, ordinary read-only specialists, `librarian`, councillors, and the independent synthesizer on both Native and PTC policy surfaces (unknown roles are denied all tools); ordinary read-only specialists, `librarian`, and seats accept only the plugin-owned definition, origin-derived copies included. On DSH 0.3.0-rc.4 these non-write PTC children execute `slim_auto_read` through the synthetic Native root (no `exec.parent`), not through genuine PTC binding nesting.
5. **Council synthesizer anchors:** the independent synthesizer may receive only `read`, `grep`, `glob`, and the plugin-owned `slim_auto_read` definitions. The host tools keep their existing anchor rules: when an unscoped host global registration exists, it remains the sole anchor and any scoped same-name shadow, replacement, or withdrawal is rejected; when no global registration exists, the anchor is the registration resolved at the Agent's trusted parent scope (its preset scope, via `scopeParentOf(agent)`), falling back to the agent-scoped registration when that lookup is unavailable. `slim_auto_read` is pinned only as mode `'owned'` to this plugin's current registered definition (origin-derived copies accepted), never to a host global; a foreign same-name global or scoped registration is denied and is not an anchor. The same plugin-owned provenance requirement applies to ordinary read-only specialists, `librarian`, and councillors. The agent-scoped view must still resolve to each anchor (or an owned origin projection), so inherited same-name shadows and collisions are rejected live. Definitions are checked for origin, uniqueness, non-collision, and live registration status at call time; unverifiable or shadowed definitions are omitted, so the synthesizer degrades to fewer (or zero) verification tools rather than wider access.

### MCP trust model

For read-only roles (`explorer`, `oracle`, `observer`, `librarian`), an MCP tool is allowed only when three independent conditions hold:

- Its service id passes the role's `externalTools` (`'all'` or listed service id).
- The user explicitly set `externalToolPolicies[serviceId] = 'read-only'` in global trusted read-only services.
- The host's own permission/approval system permits the call.

The filter is **service-level**, not verb-level: once a service is marked `'read-only'`, *all* `mcp__<service>__<tool>` tools on that service that are unambiguously attributable—the bare part after `mcp__` has exactly one `__` separator (overlapping occurrences count), both sides are non-empty, and `externalToolPolicies` has an own `'read-only'` key for that service—pass this plugin's filter, including names that look like writes, subject to host permission; malformed or ambiguous names are rejected. `get_`, `list_`, or `search_` prefixes never make an untrusted service eligible. Only services whose entire exposed toolset is genuinely read-only should be entered in the trust list. For write roles, `externalTools` is stored but does not restrict their tools.

### Communication and parent feedback

DSH's global `subagent:identity` context tells models to use native messaging in ways that conflict with plugin ownership. For verified plugin roots and plugin-owned children, the plugin registers a scoped context with the same name to shadow only that Agent's global wording without changing the global prompt for other sessions. Guidance is evaluated dynamically against verified native/PTC/unavailable entry state.

- **Root to plugin-owned child:** native `send_message` and `session_send_message` to a registered plugin child are blocked. Direct parents are redirected to `slim_auto_orchestrator` with `childId` so continuation routing, locks, and model checks cannot be bypassed; siblings and cross-parent senders are also blocked.
- **Child to parent:** native upward delivery is not blanket-blocked by the registry guard, but role guidance directs ordinary final answers to the normal reply channel and mid-run issues to `slim_auto_feedback` to avoid duplicate deliveries.
- **Final answers:** ordinary specialist children never use `slim_auto_feedback` to resend their final summary.

`slim_auto_feedback` is installed only on verified ordinary specialist children (never roots, council seats, or the independent synthesizer) and binds its parent/role/child identity in closure—there is no target argument. Each call re-verifies live registry ownership, header parentage, and live root parent availability.

| `kind` | Delivery policy | Meaning of `accepted` |
| --- | --- | --- |
| `blocker` | Urgent: try host `steer`, then `followup` only if the method was absent before invocation or unavailable. | Queued for parent inbox; may wake parent. Not read, acknowledged, or resolved. |
| `decision_needed` | Same urgent policy as `blocker`; child states the choice needed. | Same as `blocker`. |
| `evidence` | Quiet: host low-level `send(message, target, false)`, where `target` is `next-step` for a running parent and `next-turn` otherwise. Never falls back to waking `steer`/`followup`. | Queued quietly; may wait until the parent is next active. |

Messages must be non-empty and are capped at 65,536 UTF-16 code units with an explicit truncation marker when capped. A synchronous throw or awaited rejection from a delivery method returns an error (not `accepted`) and attempts no alternate-channel replay, because partial queueing cannot be ruled out. Feedback is not a durable outbox and is not guaranteed across restart.

## 5. Model routes and effort preflight

### Route chains

Each ordinary role resolves an ordered chain of at most four candidates: primary route plus up to three valid configured fallbacks. Every candidate is `{ provider, model, effort }` where `effort` remains a policy string until preflight:

- Primary `model: 'inherit'` snapshots the parent Agent's current `{ provider, model }` at dispatch; fixed `{ provider, model }` ignores parent changes.
- Fallback entries must have non-blank `provider` and `model` and are always concrete routes. Configured fallbacks are available even when the primary model is inherited.
- Exact duplicate `(provider, model, effort)` triples are skipped without consuming candidate slots; the same provider/model with a different effort policy is retained.
- An assignment must be enabled in the active scheme and the plugin must be enabled; otherwise route resolution rejects before judge or child work.

### Shared effort resolver

Main manual/default/dynamic selection, ordinary candidate resolution, council seats, and the independent synthesizer all use the same read-only preflight resolver. It validates routes and returns a complete selection for callers; by itself it never mutates an Agent's selection, starts a model call, or writes configuration.

1. **Catalog and capability:** target `(provider, model)` must pass `llm.isModelInCatalog(...) === true`, then `llm.resolveCallConfig(...)` must preserve provider, model, and any explicit effort exactly. Error classes distinguish unknown model (`UNKNOWN_MODEL`), unknown capability (`MODEL_CAPABILITY_UNKNOWN`), unsupported effort (`UNSUPPORTED_REASONING_EFFORT`), and accepted-but-changed effort (`EFFORT_NOT_APPLIED`).
2. **`default` (or omitted/empty):** validates without `reasoningEffort` and returns a selection omitting it. An adapter's resolved default is never pinned into the selection.
3. **`inherit`:** reads `parent.session.requestHeader().config.reasoningEffort` *only* when that resolved header's provider/model matches the parent's current route intent. Pending intent labels and `maxTokens` are never copied. If parent/header effort is missing or the target rejects it, the child uses its model default with a reason. Missing-model or capability-resolution errors are not disguised as fallback-to-default.
4. **Explicit manual tier (including native `'auto'`):** validated exactly through `resolveCallConfig`. Unsupported tiers reject with no silent downgrade.
5. **`dynamic`:** reads declared ids from `llm.resolveModelInfo(provider, model).reasoning.efforts`, deduplicated without inventing names, runs Dynamic Auto, then validates the selected tier. If final host validation rejects that chosen tier with `UNSUPPORTED_REASONING_EFFORT` or `EFFORT_NOT_APPLIED`, the resolver tries **one** local-rule alternative that differs from the rejected tier and is declared by the target; failing that, it omits effort (model default) with reason code `target-rejected`. An empty declared tier list always leads to model default.

Applying a validated selection to a live main Agent is separate from resolution. Selection commit snapshots the current route before asynchronous validation, shares only in-flight catalog membership queries (never completed catalog or capability results), supersedes older in-flight validations for the same Agent, aborts on external `model/selection` events including A→B→A changes, and re-checks staleness immediately before synchronous `agent.model.select()`. Committed or already-sent requests are never rewritten.

## 6. Delegation engine (`slim_auto_orchestrator`)

### Surface registration and root-only access

`slim_auto_orchestrator` is registered only on verified root sessions while plugin configuration is readable and enabled and at least one specialist in the active scheme is enabled. Calling it from a child or a session registered as a plugin child is rejected. Registration also requires a working global guard, no blocking conflicts, and—while `specialistsFirst` is true—a working native spawn mask. Unmount and reconfiguration remove both the tool and its prompt section cleanly; HMR reattach enumerates live parentless sessions and reattaches surfaces and main-effort controllers. Reattachment does not prove that old children stopped or transfer their ownership to the new instance.

Prompt sections carry routing policy and role descriptions for enabled roles only. Static sections omit volatile timestamps, exception messages, and raw paths so their bytes stay stable when configuration is unchanged; operational status belongs in dynamic contexts or read-only UI projections.

### Tool contract and explicit intents

Model-facing parameters:

| Parameter | Contract |
| --- | --- |
| `role` | Required for a new spawn, `childId` steer/continuation, and continuation/steer calls; must be a currently enabled role. Ignored when `pipeline` is supplied. |
| `prompt` | Required unless `pipeline` is given. Self-contained task brief for a new task, increment for continuation, or update for running steer. |
| `description` | Optional short human label; child session titles use `<role>: <description>` when provided. Not used as task identity or permission. |
| `scope` | Optional non-empty string array of file/directory paths intended for edits. Normalized to physical paths; ambiguous scope entries reject reservation. |
| `pipeline` | Optional non-empty array of `{ role, prompt }` stages. Omit rather than passing `[]`. Mutually exclusive with `childId`; top-level `role`/`prompt` ignored. |
| `childId` | Omit for a new child (never pass `''`). Must belong to the calling parent session. |
| `intent` | Optional `'spawn'`, `'append'`, or `'continue'`. Omission keeps legacy state-based routing. |
| `waitMode` | Only explicit value `'background'`; only direct ordinary first spawn (`intent` omitted or `'spawn'`, no `childId` or `pipeline`). |
| `replaceMessageId` | Optional `messageId` of a still-pending steer from the same active child, execution task, and parent. Only with `childId` and running steer/`append`. |
| `inheritContext` | Compatibility-only flag. `true` is always rejected; parent history is never copied. |

Explicit intents do not fall through to another action when state changes:

| Intent | Required state and arguments | Forbidden combinations | State mismatch behavior |
| --- | --- | --- | --- |
| Omitted | Legacy automatic selection among pipeline, running-child steer, idle continuation, and new spawn. | `childId` + `pipeline`; invalid `waitMode`; `replaceMessageId` without running target. | Uses documented legacy branches and `CHILD_TASK_ACTIVE` when an active child cannot be steered. |
| `'spawn'` | Fresh ordinary first dispatch; `role` and non-empty `prompt` (non-empty strings; unknown/disabled role fails validation). | `childId`, `replaceMessageId`, `pipeline`. | Returns deterministic `INVALID_ARGUMENT` without dispatch. |
| `'append'` | `childId` naming a verified live `running` child holding the exact active execution lock. | `replaceMessageId` allowed; `pipeline` forbidden; non-empty `scope` on steer refused. | `CHILD_RUN_STATE_CHANGED` with `field: 'childId'` and `nextAction`; never silently starts a new run. Re-checked synchronously immediately before queue/replace. |
| `'continue'` | `childId` naming an established registered child with no active execution lock. A live Agent returned by `agents.get()` must be the exact direct-parent child and `idle`; only an actual `undefined` lookup may instead verify the cold stored header (exact id, direct parent, `origin: 'subagent'`, non-migrating readable persistence). | `replaceMessageId`, `pipeline`, non-empty steer scope semantics (ordinary resume rules apply). | `CHILD_RUN_STATE_CHANGED`; never steers and never spawns a replacement child. The live state and any cold-verified child are rechecked immediately before send; a lookup error or abnormal non-`undefined` result is never treated as cold. |

At the shared native/PTC `slim_auto_orchestrator` execute boundary, only explicit `spawn` strips blank `childId`, blank `replaceMessageId`, and `pipeline: []` before validation. Explicit `append`/`continue` with a nonblank `childId` treat `pipeline: []` and blank `replaceMessageId` as omitted while preserving `intent` and the exact `childId` bytes; when both placeholders were present, `waitMode: 'background'` is also dropped. Standalone `waitMode`, invalid values, non-empty pipelines, real replacement IDs, non-empty scope, implicit calls, and append/continue with a missing or blank `childId` keep their existing validation; `slim_auto_delegate` and `slim_auto_resume` schemas remain strict.

Deterministic argument failures return `status: 'failed'`, a stable `code` (usually `INVALID_ARGUMENT`), and actionable `field` and `nextAction` where applicable, with zero dispatch side effects. Capacity failures return `NO_CAPACITY` or `CAPACITY_UNAVAILABLE` with `field: 'capacity'` and `nextAction` and are never queued by ordinary first dispatch.

### Identity model and lifecycle verification

Five identities are deliberately separate:

- **`childId`:** durable subagent session id. Survives completed runs for later continuation.
- **Logical `taskId`:** stable across fallbacks, retries, and correction continuations for one deliverable. Used as the persistent judge budget key and ledger task key.
- **`attemptId`:** fresh per route candidate, retry, or continuation attempt in the persistent ledger.
- **Registry execution lock (`task-N`):** one active reservation in the in-memory registry per execution round; serializes overlapping work and releases declared scopes and target leases on finish.
- **Host run / lifecycle pair:** real `subagent/start` and `subagent/end` observations for the same child, parent, and `runId`.

Listeners for lifecycle evidence are installed **before** calling host activation so fast runs cannot settle unobserved. A tool handle or activation return alone is not proof of start or completion. `completed` is returned only when activation reports `stopReason: 'completed'`, the matching real start/end pair and stop reason cross-check, terminal disposal is confirmed, and (when present) the persistent ledger accepts the `succeeded` transition. Abort maps to `aborted`/`cancelled`; non-completed errors map to `failed`; missing, contradictory, or unreconciled lifecycle evidence never becomes `completed`. A cancellation record is marked verified only with the narrow ledger reason `aborted-verified`: direct dispatch writes it only when the matching real lifecycle evidence passes, a continuation only after its full committed-message/turn/run evidence, and the shared retained-child watcher only from a matched real lifecycle end or trusted paired activation proof when it records a verified outcome. Caller-abort-forced cancellation records keep their existing unverified `aborted` reason even after a later end/proof; caller abort alone, unmatched ends, teardown lock release, and legacy `aborted`/`cancelled` reasons remain unverified.

Verification is independent of a later caller abort. Once the host has proved a terminal outcome for the current attempt, a subsequent abort of the caller's tool signal neither rewrites that outcome (`completed` stays `completed`, a verified host error stays failed) nor unlocks a route fallback or cancellation record. Caller abort only skips work that can still be proven unsent. Symmetrically, a retained unconfirmed cancellation does not release its lock on the caller's abort claim or on a bare activation-handle resolution: it settles only from a matched host lifecycle end (same parent and recorded run, ordered after that run's start) or the trusted original activation result/disposal pair when both succeeded and no recorded lifecycle end contradicts it, then records that verified outcome once. An unmatched end, unrelated child/run, or resolved handle alone leaves the task `unreconciled` with its lock held.

```mermaid
stateDiagram-v2
  [*] --> Preflight
  Preflight --> Failed: invalid config route capacity or argument
  Preflight --> Admitted: scope lock and ledger admission
  Admitted --> Judging: dynamic effort resolution if needed
  Judging --> Admitted: validated selection
  Admitted --> Dispatched: child claim and start requested
  Dispatched --> Running: verified start plus ledger running
  Running --> Succeeded: verified start end and completed result
  Running --> Failed: verified non-completed failure
  Running --> Cancelled: confirmed abort
  Dispatched --> Unreconciled: stop or terminal evidence uncertain
  Running --> Unreconciled: stop or ledger write uncertain
  Succeeded --> [*]
  Failed --> [*]
  Cancelled --> [*]
  Unreconciled --> Reconciled: later matching lifecycle proof
```

An `unreconciled` or non-terminal attempt loaded from a prior process does not authorize automatic retry. Locks and claims are retained until matching lifecycle evidence or dispatcher teardown reconciles them. Stopping an unconfirmed child conservatively beats releasing a lock while work may still be running.

### Dispatch pipeline and capacity gates

Capacity, active-lock, and duplicate checks precede paid judge calls and child creation. Ordinary first dispatch reads `subagents.capacityOf(parent)` before preflight and rechecks it after asynchronous effort/route resolution because capacity can change while judging. An absent, throwing, or malformed capacity probe is treated as unknown capacity (`CAPACITY_UNAVAILABLE`), never as assumed room. Ordinary first dispatch does not queue for capacity.

Request identity for durable replay fencing is derived from real host tool `callId`/`rootCallId` plus parent session, main-task anchor, and stage when supplied; internal calls without host call ids use a per-call UUID rather than inventing a host call id. A logical task supports bounded attempt history (hard cap 256 attempts per task record). Replays of an already-recorded request id are refused rather than launched again. Identical active work (same parent, role, prompt digest, working directory, and normalized scope) is deduplicated in the registry and returns `accepted` with `TASK_IN_PROGRESS` instead of spawning a twin.

### Route fallback matrix

At most four valid unique route candidates are considered in order. A fallback may go to a different provider or model; users must configure fallbacks accordingly if cross-provider failover is undesirable.

| Situation | Automatic next candidate allowed? | Condition / result |
| --- | --- | --- |
| Route or effort preflight failure before start | Yes, if another candidate exists and attempt can be recorded | Ledger refusal or persistence failure stops instead of falling back. |
| Clean host startup rejection | Yes for provider/model startup causes, only when child is proven never started and claim/lock release succeeds | Working-directory setup failures and verified-child attach failures are non-model causes: the attempt is recorded failed and its reservation is released without rerouting to another model. If start may have happened, the claim is retained and fallback is refused. |
| Read-only child fails after verified start | Yes, on verified non-aborted failure | Cancellation and unverified terminal evidence never fall back. |
| Write-capable child (`fixer`/`designer`) fails after start | Only under strict read-only history | Requires verified lifecycle terminal evidence and only `read`, `glob`, `grep` among observed tool calls. Any write, shell, MCP, unknown, or unnamed tool blocks retry (`SIDE_EFFECTS_OBSERVED` or `SIDE_EFFECTS_UNVERIFIED`). |
| User/turn cancellation or `aborted` | Never | Returns `aborted` or cancellation result without switching routes. |
| Caller abort arrives after a terminal host outcome is verified | Never; verified outcome is preserved | A verified `completed` returns completed and a verified host error stays failed with no cancellation rewrite and no fallback start. Abort still applies only to work proven unsent. |
| Provider reports ambiguous delivery (`AMBIGUOUS_DELIVERY`) on the latest verified matching child turn | **Never, for any role (including read-only)** | The provider may already have received the request. Forces `hasNext = false` before read-only/write fallback branches, records ledger failure reason `ambiguous-delivery`, and returns `status: 'failed'`, `code: 'CHILD_ERROR'`, `causeCode: 'AMBIGUOUS_DELIVERY'`, plus fixed `nextAction` to inspect child actions and verify provider receipt before any new attempt (never provider error text). Progress maps `ambiguous-delivery` to “Request delivery uncertain; verify before retrying”. A later turn or other turn/child/code does not trigger this suppression. |
| Background mode after real child start | Never | Once background start is confirmed/running, no further route is started. Fallbacks before confirmed start still work. |
| Completion unverified, ledger refusal, or failed persistence | Never | Returns explicit unverified/unreconciled failure and keeps conservative locks as needed. |

Route fallback never changes ownership of the logical task and never proves prior side effects are harmless. Prompt guidance forbids the main model from treating capacity shortage, dispatch failure, or a still-running child as permission to take over the task itself; only explicit user cancellation or reassignment releases task ownership.

### Waiting, background receipts, and notices

The model-facing wait policy applies only to direct ordinary first spawns. Internally, background tracking starts before activation but `accepted` cannot be returned until real running/start confirmation is established:

- **Default (omit `waitMode`):** after confirmed running, wait up to 10,000 ms for settlement. A child that finishes inside this window returns its real terminal result inline and sends no extra notice. A child still running at expiry returns `accepted` with `background: true` and real `childId`/`taskId`/`attemptId` (and resolved selection where available), then continues running.
- **`waitMode: 'background'`:** forwards zero post-start wait budget while still requiring confirmed start. It returns `accepted` as soon as the child is verified running, without waiting the 10 seconds.
- **Startup is outside the post-confirmation clock:** slow preflight, route judging, or slow host start can make the call take longer than 10 seconds before any `accepted` receipt is possible.
- **Completion notice:** for a direct first spawn that actually returned `accepted`, after terminal evidence checks, ledger terminal write, task lock release, and observation cleanup, the plugin attempts to post one message with `source.kind: 'subagent-settled'`, `form: 'notice'`, bounded summary, final text on success or bounded code/message on failure, and concise scope-audit summary when present (delivered via parent `steer`, with `followup` fallback). Notice delivery is best effort and is not guaranteed; an unverified terminal outcome never sends one. Ambiguous-delivery failures additionally include `Cause: AMBIGUOUS_DELIVERY` and the fixed non-replay `Next action`, never the provider's raw error message. A notice alone does not verify workspace side effects or settle a task. Both accepted first-dispatch and ordinary-continuation render text tell the caller to use the exact `taskId` from the receipt for one read-only `slim_auto_task_status` check if no notice arrives and it is ready to stop waiting (not polling; `unreconciled` does not authorize re-dispatch or resume). Continuations do not promise a plugin settlement notice; running-child steer wording and delivery/replacement behavior are unchanged.
- **Abort and disposal:** after `accepted` is returned, later abort of the original tool-call signal does not cancel the background child. Plugin disposal or HMR teardown does not prove that a child stopped or that a task settled, does not transfer old ownership to a new instance, and does not make an unsettled old task safe to re-dispatch. After reload, inspect exact task/child state before any further dispatch.

`accepted` must be interpreted by scenario:

| Scenario | What `accepted` proves | What it does not prove |
| --- | --- | --- |
| First spawn after post-start wait (`background: true`) | Child really started and is still tracked in background. | Task completion; one later settlement notice is scheduled. |
| Idle continuation (`childId` or `intent: 'continue'`) | Host accepted the increment message into child inbox; continuation lock and lifecycle observation are active. | Start of a fresh run or completion. The plugin does not promise a settlement notice here; its accepted render points to one read-only `slim_auto_task_status` check with the exact `taskId` when no notice arrives and the caller is ready to stop waiting. Host continuation messaging and later lifecycle/progress remain separate. |
| Running-child steer (`childId` or `intent: 'append'`) | Plugin accepted queue/replacement of a next-step update; receipt carries `messageId` and delivery state. | Admission into input, model acknowledgement, or task completion. |
| Active duplicate logical request | Equivalent work is already active under this parent. | That this call created a child or did new work (`TASK_IN_PROGRESS`). |

Continuations and pipeline stages remain foreground with respect to their tool execution path; internal `background` flags are not applied to them.

### Running steer, replacement, and delivery evidence

When `childId` targets a child that owns an active task and has a verified live `running` Agent belonging to the same parent, the increment is sent directly to that Agent's next-step inbox using a fixed parent-relay envelope. It creates no child, execution lock, ledger attempt, model/effort resolution, or wake of an idle Agent. A non-empty `scope` is refused with `SCOPE_ESCALATION`. An active task whose live Agent is missing or not running fails closed (`CHILD_TASK_ACTIVE`).

Steer state is tracked separately from task stage:

- Initial successful queue/replacement reports `queued`.
- `delivered` is recorded **only** from a real admitted `user/message` event on the exact verified child Agent/session matching relay source, parent id, message id, and fixed relay prefix. Inbox insertion, claims, status changes, send return values, and child self-reports are not delivery proof.
- `not_delivered` is recorded only for positive confirmed non-admission, such as `inbox.remove(id) === true` before admission or confirmed atomic replacement of the old entry.
- `unconfirmed` records ambiguous removal/admission absence or withdrawal failure. It is non-terminal and may be resolved later by admission or a later withdrawal attempt.

If the run reaches idle before consuming a pending steer, the plugin makes a best-effort `inbox.remove(messageId)` pass across the host inbox; dispatcher disposal does the same. Host refusal to remove can leave a message queued, which is why withdrawal is never promised as absolute.

Replacement with `replaceMessageId` never replays an already delivered message and never targets another child/task/parent. When the host inbox exposes atomic `replace()`, replacement happens in place. Without it, the dispatcher uses a conservative append-new-then-remove-old sequence with rollback of the new entry if old removal is not confirmed; if rollback also fails, it returns an explicit partial result (`CHILD_STEER_REPLACE_PARTIAL`, `partial: true`, `queuedMessageId`, and both delivery states) and continues tracking both pending ids.

Steer delivery transitions feed only the read-only progress snapshot. They do not send parent notifications or wake the parent model, and they are held in bounded process memory, not a durable outbox.

### Idle continuation semantics

A continuation reuses the established child session and its long-term ownership. The registry verifies identical parent and role and no active continuation lock. It inherits original authorized working directory and scope; an explicit non-empty scope on a previously scoped child must be a subset of the original authorization. Previously unscoped continuations retain empty scope unless a scope is supplied, which still goes through normal conflict checks; running steers never accept non-empty scope.

For `intent: 'continue'`, an active registry lock always refuses before any lookup or cold read. When there is no active lock and `agents.get(childId)` returns exactly `undefined`, the dispatcher may verify the cold established child through `sessionPersistence.stat`: the stored header must be readable, non-migrating, and match the exact child id, direct parent, and `origin: 'subagent'`. Missing snapshots, migration-required or unknown formats, read failures, mismatch, lookup errors, and non-`undefined` abnormal lookup results fail closed rather than treating the child as cold. A present live Agent must still be the verified direct-parent child and `idle`. This does not bypass the durable ledger, active/pending checks, atomic registry resume, ownership checks, or route checks, and it does not invent a `resumeFromAttemptId` anchor. The live registry is checked again immediately before send (without a second cold `stat`) so an external materialization during asynchronous preflight is respected.

The current role configuration must resolve to the same provider and model as the child's recorded route; changing provider or model is refused and requires a new child. Reasoning effort may change on the same child through host `subagents.selectModel()` when supported, with original selection/identity restoration on clean failure where safe. Sending uses host `subagents.sendMessage(parent, childId, ...)`, while registry locks are held until a matching fresh `subagent/start` and `subagent/end` pair (same run) completes. If sending fails after a start was already observed, state becomes `unreconciled` and no rollback or respawn is attempted.

**Proven-unsent abort.** A caller abort observed at the begin, admission, commit, or pre-send checkpoints is recorded as `cancelled` for that attempt and rolls the continuation back without invoking the host send. Once `subagents.sendMessage` has actually been invoked, an abort—including an `AbortError` thrown by that call—is not proof of non-delivery: the attempt is not rolled back as cancelled and stays tracked (usually `unreconciled`) with its lock until verified terminal evidence or teardown. No resend or replacement message is attempted.

**Bounded same-attempt fact repair.** If a transient persistent-ledger write failure loses a continuation attempt's startup (`dispatched`/`running`) or terminal fact, the dispatcher repairs only that same attempt, without resending the increment, creating another attempt, or starting a fallback. A failed chain triggers at most three repair passes, each attempting `dispatched` then `running` through legal ledger transitions; the terminal write itself is attempted at most three times. If the terminal record still cannot be persisted, the attempt is marked `unreconciled` when the ledger accepts it, the verified terminal result is not reported as settled, and the execution lock is retained until teardown instead of being released. Recovery is limited to same-attempt facts, not a general retry of messages or side effects.

### Settlement, task status, and lookup scope

Continuation closeout shares the first-dispatch bar. `accepted` only confirms queue/admission; an attempt is settled only once the original run's terminal evidence is verified and, when durable persistence is required, the terminal ledger record has been written. `settled` may represent a verified failure or cancellation, not only success. Missing, contradictory, or unconfirmed terminal evidence stays `pending`/`unreconciled`: it is not a failure or a stop, does not authorize re-dispatch, and does not automatically release the claim or execution lock.

**Settlement, failure verification, and resume eligibility are separate facts.** A continuation attempt that reaches a verified non-aborted failure is persisted with the continuation-specific verified-failure reason (`child-error-verified-continuation`) and projects as a verified failure, so it is settled and may release its lock; it does not carry the resumable-failure marker and is **not** eligible for `slim_auto_resume`. Only a verified failed ordinary first dispatch (reason `child-error-verified`) records both the verified-failure and resumable-failure projections (`verifiedFailure` and `resumableFailure`), and status lookups report `failureVerified` and `resumable` independently: resume eligibility additionally requires a free lock, a registered same-parent child, a valid role, and the matching child/role/parent attempt. A verified failure record lacking the resumable marker (for example a continuation failure) remains verified but non-resumable. Callers must not infer `resumable` from `failureVerified`, from `settled`, or from the mere absence of a running lock.

**Cancellation evidence is narrow and non-migrating.** The stored ledger schema does not change; `taskInspection` projects `verifiedCancellation: true` only for a `cancelled` attempt whose existing reason is `aborted-verified`, and both exact-id task-status lookup paths carry that projection to the status view. Any `cancelled` attempt without that evidence—including legacy records with reason `aborted`, `cancelled`, or no reason—is not terminal for status: it reports `status: unreconciled`, `verified: false`, `availability: blocked`, and preserves `ledger: cancelled`, whether or not an execution lock is still held. It authorizes no resume, retry, or re-dispatch. A verified cancellation with a free lock reports `settled`/`verified` with availability blocked and is not resumable.

The read-only `slim_auto_task_status` entry accepts one exact `id` string (a `taskId` or `childId` from the receipt) and, like the progress projection, never starts, resumes, steers, cancels, or polls work. An exact logical `taskId` lookup reports its latest recorded attempt; an exact `childId` lookup reports the attempt that owns that child session. A later attempt must not be reported as the old child's result, and an earlier fallback child is not eligible for `slim_auto_resume` even though its own attempt can be reported. Neither status nor progress settles a task, releases a lock, or authorizes takeover; for a non-settled state, inspect the progress projection using exact task/child ids. Settlement is independent of whether a completion notice was delivered and of whether workspace side effects were inspected or accepted.

### Serial pipelines

`pipeline` runs non-empty `{ role, prompt }` stages serially. Each stage re-reads current effective configuration, validates that its role is enabled, builds its own route chain, resolves effort and judge budgets, and acquires its own execution lock (the top-level `scope` applies to each stage's reservation). A stage receives its own prompt plus the previous stage's text output bounded to 8,000 characters and explicitly labeled as prior input; it does not receive the parent's conversation transcript.

Execution stops at the first stage whose status is not `completed` (or immediately on caller abort), returning the partial `stages` array and that stage's failure/abort status. On success, top-level text and selection are the last stage's, with full per-stage results in `stages`.

### Strategies and the aggressive delegation gate

| `delegationStrategy` | Prompt policy | Runtime enforcement |
| --- | --- | --- |
| `conservative` | Main keeps high-reasoning work; delegate low-difficulty, role-matched tasks that can be stated without parent context. | Prompt only (plus global ownership/role guards). |
| `balanced` (default) | Delegate self-contained subtasks by default (including routine edits, test work, validation, and log reading); dispatch independent tasks together. | Prompt only. |
| `aggressive` | Delegate clear lower/medium-difficulty tasks first to matching enabled roles. | Additionally locks root self-work tools in each real user turn until one `completed` or `accepted` `slim_auto_orchestrator` result. |

Aggressive gating exists only while the plugin is enabled, `slim_auto_orchestrator` is registered on that root, `routingPrompt` is non-empty, and `delegationStrategy` is `'aggressive'`. It resets on each genuine user message (a prior turn's delegation never satisfies a new turn). Before unlock it denies native spawn tools and known path-write aliases, shell/terminal families (including `terminal_*`), and code execution tools (`cua_run_code`, ordinary `run_code`). Read/glob/grep and `slim_auto_orchestrator`/`slim_auto_council` calls remain allowed.

Only an `slim_auto_orchestrator` result with `status === 'completed'` or `'accepted'` sets `delegationUsed`. That means an `accepted` background receipt unlocks self-work for the rest of the turn even if the child later fails. The gate is a turn-level delegation-before-self-work rule, **not** a persistent proof that every task was delegated or completed.

On a confirmed PTC-only root, outer `run_code` is allowed through so the program can call `tools.slim_auto_orchestrator`, and inner bindings re-enter guards by their real names. Capabilities supplied directly by the host program runtime remain governed by that runtime, not by this plugin’s workflow gate. Ordinary root self-work is not blocked by the aggressive policy when its delegation entry is missing, shadowed, stale, or unverified. A later verified step enforces delegate-first again; abstention never counts as successful delegation and never substitutes native delegation. Unexpected internal errors in this convenience gate abstain (fail open) rather than breaking tool execution.

### Declared scopes, runtime leases, and conflict notices

Three distinct mechanisms are often conflated with `scope`:

1. **Reservation-time scope overlap:** non-empty scopes are converted to physical path keys (resolving Windows case and symlink/junction identity) relative to the task's absolute cwd, deduplicated and pruned of redundant descendants. Any overlap between two active reservations' declared scope keys fails with `SCOPE_CONFLICT`. Scope overlap checks apply to any active reservation carrying non-empty scope, not only write roles.
2. **Advisory `scopeAudit`:** observed child tool calls are inspected after the run. For a **completed** first dispatch (or completed pipeline stage) of a write-capable role with a non-empty declared scope, the result may include `scopeAudit` listing observed out-of-scope write targets, ambiguous/unparseable write targets, and shell/terminal calls whose paths were not checked. It is based on tool calls, not filesystem diffs; it is omitted for read-only roles, empty scopes, failed/aborted runs, and `accepted` continuation receipts. It never blocks a call.
3. **Runtime target coordination:** only verified, active, local (non-remote) ordinary `fixer` and `designer` children calling exact native `edit` or `write` with a trimmed non-empty `file_path` participate. Before allowing the call, the target's freshly resolved physical path is checked against every other active task's declared scope keys and target leases. An overlap denies the write before execution. An allowed write records a provisional target lease for that execution task.

Target leases can cover paths outside the writer's declared scope because they record observed writes; recording a lease never expands `scope`, permission, or authorization. New write-capable reservations/resumes also refuse declared scopes overlapping an active target lease. Leases are process-local and release on task finish, rollback, forget, or registry disposal. If a later guard or host policy denies a call after this plugin took a lease, the lease is conservatively kept until task release.

Paths with surrounding whitespace, unresolvable relative cwd, or ambiguous physical identity are not guessed and do not record leases. Coordination is a synchronous point-in-time check, not a filesystem-wide lock across concurrent cwd relocation or symlink retargeting.

**Coverage exclusions:** runtime write blocking does not cover `apply_patch`, write aliases such as `multi_edit`, shell/terminal commands, code-executed writes, MCP tools, parent-session writes, read-only roles, ended tasks, or remote hosts. Those paths are audited or governed only by host permissions and task instructions.

**Conflict notices:** a denied write never runs and is never retried, merged, reverted, or ownership-transferred automatically. The denied child receives an instruction to stop retrying, wait for orchestrator coordination, and re-read latest state before a new explicit write. The plugin sends the verified parent one deduplicated metadata-only `agent-message` (`source.reportKind: 'file_conflict'`) per `(requesting task, target, blocker)` tuple containing tool, path, child/role/task identifiers, and same-parent blocker identifiers. Cross-parent denials and notices omit blocker identities. Notices contain no file contents, diffs, prompts, or task text; queueing one does not prove the parent model has read or acted on it.

### Global ownership and messaging guard

A global registry ToolGuard supplements child-local policy:

- Verifies that a claimed session's durable `parentSession` still matches registered ownership; inconsistency denies mutating/shell tools and native messaging.
- Blocks direct `send_message`/`session_send_message` to plugin-owned child ids from non-parent or parent bypassing `slim_auto_orchestrator`; direct child reporting to its own registered parent is allowed by this guard.
- Leaves read-only tools and unrelated sessions alone and enforces synchronous, non-throwing decisions.

Prompt rules reinforce ownership across failures and capacity waits, but skills and custom prompts cannot grant permissions or change registered task identity.

## 7. Durable task and judge ledger

### Why a separate ledger exists

DSH's native subagent lifecycle and Jobs do not provide this plugin's cross-restart one-shot judge budget, side-effect-aware retry fences, and request-replay records. The plugin therefore maintains its own scoped KV domain `dsh_auto_slim_tasks` (schema/version 1, `layout: 'per-record'`, table `tasks`, one record per logical `taskId`).

Records contain only task/attempt state, bounded reason codes, hashes/identifiers, and the judge slot: original `taskId`, schema, monotonic attempt sequence and bounded attempt metadata, optional scope digest, and optional judgement (`pending`, `done` with sanitized outcome, or `failed` with short reason). Raw prompts, file paths (only a SHA-256 scope digest is stored), exception text, credentials, and child outputs are never persisted.

Storage keys are filesystem-safe: short ids (at most 200 characters matching `[A-Za-z0-9_-]+` and not Windows device names) stay raw; other ids become `t_<sha256(taskId)>`, while the record retains the original `taskId`. For the JSON backend, records appear as `<storage-root>/dsh_auto_slim_tasks/tasks/<key>.json` containing `{ version: 1, record }`.

### One-shot judge slot semantics

`judgeOnce({ taskId, revision, sessionId }, fn)` keys deduplication by **`taskId`**:

- `inflight` promises are keyed by `taskId`, so concurrent callers coalesce onto one external call. Each caller's cancellation stops its own wait without aborting the shared judge operation.
- Before invoking `fn`, a serialized per-task transaction writes `judgement.status = 'pending'` durably (recording `revision` and `sessionId` as metadata). `revision` and `sessionId` do **not** create a second budget slot for the same `taskId`.
- A successful or negative normalized outcome is persisted (`done` or `failed`) and reused on later calls for that `taskId`. Both positive and negative verdicts are cached.
- A `pending` record recovered after process restart returns `judge-pending` and **never** authorizes another external judge call. There is no pending TTL and no automatic restart replay.
- If persistence fails *after* the external judge ran, the remaining `pending` record still blocks future re-judging.
- Retention bounds stored history (default at most 2,048 completed terminal records with no pending judgement, oldest cleanup-queue first, with bounded backoff retries). Evicted records no longer provide infinite-history deduplication. Active, unreconciled, and pending-judgement records are never cleanup candidates, and a retention guard prevents cleanup from deleting a task while a caller is using it.

Storage failure policy is deliberately stricter than session overrides: only total absence of `ctx.storageDomain.open` selects explicit in-memory ledger mode (`mode: 'memory'`, `degraded: true`). If a storage service exists but fails to open, contains a corrupt record, cannot prove atomic state (`unknown-state`/`closed`), or needs migration, ledger operations fail closed instead of silently switching to memory and risking another paid judge call. Single-process per-task serialization orders writes for one task without blocking unrelated task chains.

### Durable attempt and retry fences

Ledger attempt transitions move through `admitted → dispatched → running` and terminal `succeeded | failed | cancelled` (or conservative `unreconciled`) with one-way state rules:

- Success requires a recorded start and valid startup/child identity; pre-dispatch failures do not fabricate post-start terminal evidence.
- Automatic `retry: true` is authorized only for same-process failed attempts. After restart, cancellation, or an already active attempt, retry is refused. Normal correction continuations use `continuation: true` with a new request identity under the same logical task.
- A `requestId` already present anywhere in task history is treated as replay and refused. Historical non-terminal attempts recovered from another process must be reconciled by matching lifecycle evidence.
- Default retention keeps 2,048 completed records; cleanup is serialized and deletion errors never reverse an already committed scheduling decision. Max-attempt and local failed-task caches are bounded.

### Offline migration from legacy JSON single layout

Current code requires the `per-record` tree. On the rc.4 JSON storage backend, if no authoritative `dsh_auto_slim_tasks/tasks` tree exists but legacy archive `dsh_auto_slim_tasks.json` exists, the ledger refuses to open and emits `ledger.open.failed` with reason `ledger-migration-required`. It never asks rc.4's bootstrap to expand legacy keys and never auto-migrates in a running host.

The repository's migration utility is a one-way, offline converter specifically for that JSON `single` layout (version 1). Its design guarantees are:

- Default invocation is a read-only dry run validating UTF-8/JSON (including duplicate JSON members), exact unit shape, every record schema, legacy key-to-`taskId` equality, normalized safe filenames, and case-fold/hash-alias collisions. `--apply --offline` is required to write, and the operator must stop every DSH instance and other writer first.
- Noncanonical or overlong `taskId`s use the deterministic hashed filename while preserving original record values. Existing per-record trees or migration locks are never merged with or overwritten.
- Apply retains the original snapshot unchanged and preserves a backup, migration lock, journal, and recovery artifacts. Validated per-record files are staged on the same volume, read back for verification, and published by directory rename.
- A failed apply is not safe to rerun blindly: retained lock/staging/journal artifacts must be inspected first. Legacy `pending` judgements remain pending after migration.

Rollback is an operational restore, not an automatic bidirectional merge: stop DSH, preserve the migrated tree and logs, restore the saved single-layout archive into a separate/old storage root, verify record counts with the old layout, and only then switch back. Writes committed to the new tree after migration are not automatically merged into the restored archive.

## 8. Entry evidence, adaptive feedback, and diagnostics

### Delegation entry evidence

An observer correlates host `tools/result` and `session/event` records with actual calls to the plugin's `slim_auto_orchestrator` body. It distinguishes native entry, PTC inner binding entry, and PTC outer transport observation, carrying real `sessionId`, `callId`, and `rootCallId` only when evidenced.

- `entry.observed` and `entry.surface` distinguish confirmed plugin entry from missing binding, same-name conflict, or unknown surface.
- `entry.result` reports `returned` after owned body execution, structured host codes where reliable (such as `unavailable` for `UNKNOWN_TOOL`), and `unknown` when a host guard denial carries no structured classification. Text matching and outer `run_code` success are never used to guess inner failure or non-call.
- `entry.observation` can report positive `no-call` when outer PTC execution settles successfully with verified absence of an inner call; partial observation mid-call remains `unknown`.

### Pre-entry and repeated-invalid feedback

A standalone, observation-only helper tracks whether attributed plugin calls entered the real `execute` body (marked on the exact execution object as the body's first statement) and consumes host final results:

- If an owned tool call fails before body entry—such as host argument validation, approval rejection/cancellation/unavailability, or an external guard—models see a passive scoped runtime-context notice explaining that no Auto Slim task started and which allowed error category occurred. It does not blame an unnamed external plugin or suggest bypassing policy, and it never wraps synthetic user messages around tool results.
- That notice clears on a verified successful owned call (`isError === false` after body entry), a genuine user message, or disposal.
- Separate advisory warnings target placeholder/invalid continuation shapes and **three consecutive identical deterministic invalid calls** (`INVALID_ARGUMENT` from plugin body or reliable host `INVALID_ARGS`). Equality uses a bounded canonical hash of arguments plus functional invalid result; transport metadata is ignored and raw arguments are never retained. Changing arguments or receiving a non-invalid result resets the streak. A later valid inner call within a PTC program clears stale warnings. This mechanism warns only—it never blocks, replaces, caches, or retries calls.

### Diagnostics privacy and containment

Public diagnostics use the existing `auto-slim/evidence` channel through one sanitizer. It accepts only a short whitelisted type token, safe identifier fields (`taskId`, `attemptId`, `childId`, `councilRunId`, `sessionId`, `callId`, `rootCallId`), bounded `state`/`stage`/`reason` codes, non-negative integer `revision`, closed transport-layer enum (`native`, `ptc-inner`, `ptc-outer`), and one normalized ISO-8601 `at` timestamp. Free-form messages, prompt text, error objects, stack traces, secrets, and unknown fields are dropped. Diagnostic and progress observer failures (sync or async) are always contained so they cannot alter model calls, scheduling, ledger decisions, or session appends.

Key event families include `config.committed`, `dispatch.requested`, metadata-only `dispatch.phase` (`preflight`, `start-confirmed`, `returned` with real call ids where supplied), `dispatch.gated`, attempt lifecycle/terminal events, judge budget events (`auto.judge.used` / `auto.judge.skipped`, owned by the ledger once a ledger claim path is entered), task-card events (`auto.card.updated` / `auto.card.skipped`), council snapshot pinning, entry evidence, and session persistence issue codes.

## 9. Council review (`slim_auto_council`)

### Purpose and independence

Council review is for explicit, high-stakes questions where independent perspectives reduce single-model blind spots. Its core invariants are:

- **Only on explicit user request.** Ordinary tasks never auto-start a council, and the model is instructed never to convene one on its own initiative.
- **Seat independence.** Every selected seat receives the same complete `question`, shared optional `evidence` text, and its own optional advisory prompt. Seats do not see one another's answers, do not debate or vote on one another, and never receive parent conversation history. Feedback is never relayed back into seats.
- **Fixed meeting snapshot.** One effective configuration snapshot/revision and one `councilRunId` are pinned before scheduling. Later settings changes affect only future meetings.
- **Evidence over vote count.** Agreement—even unanimous agreement—is not treated as proof. Unsupported or unverifiable claims must be labeled as such.

`slim_auto_council` accepts `question` (required non-empty string), `evidence` (optional string shared with all seats, which should contain no secrets or unrelated history), and optional `seats` (array of seat ids). It is root-only and exists while both the plugin master switch and `council.enabled` are true.

### Explicit request gate

`/council` is **not** a registered slash command; it is a recognized text prefix. Runtime detection also accepts leading Chinese imperatives to start/convene/use/review with a council and leading English imperatives such as `start/convene/run ... council` or `parliament`. Normalized NFKC plain user text with `source.kind === 'user'` and no `source.form` is considered; questions about why council did not start or ordinary mentions do not match.

When council is active and registered, a matching user turn sets `councilPending`. Before that flag clears, global ToolGuard denies every tool except `slim_auto_council` (and, for a confirmed PTC-only root, outer `run_code` transport whose inner SDK tool calls are still individually guarded). This orders supported tool calls rather than imposing an execution sandbox. The lock lifts as soon as the real `slim_auto_council` body is entered—regardless of whether the meeting later succeeds or fails. Thus seats can do their own workspace reading instead of waiting for main-model reconnaissance. As with aggressive gating, unexpected gate-internal errors abstain.

### Background job lifecycle

Both Native and PTC use the existing host `jobs` wrapper scoped to the owning session. The immediate `{ status: 'running', jobId }` is a receipt, not a result. A second call while that session's council is running returns the existing job ID without starting new seats. If the host cannot register an owned job, the tool refuses before starting seats rather than falling back to a foreground council.

Once accepted, the caller may continue authorized independent work or yield for the host completion notice. The notice may include the report; use `job_output` to collect it if needed, not to poll. `job_output` wait expiry or interruption by a steer does not cancel the job. An explicit `job_kill` or owner/host teardown cancels it. The council's own `council.maxWaitMinutes` deadline spans admission, seats, and independent synthesis; expiry cancels only the council. This deadline is separate from the waiter, the PTC program deadline, and the seat-admission limit.

### Seats, models, and tool limits

- Five configured seat ids exist: `alpha`, `beta`, `gamma`, `delta`, `epsilon`. Default enabled seats are `alpha`, `beta`, `gamma`; all five default to `model: 'inherit'`, `effort: 'inherit'`, and empty custom prompt.
- Omitting `seats` or passing `[]` selects all enabled seats in canonical order. At least two seats must be enabled. A non-empty explicit selection must contain 2–5 unique known ids, all enabled, and is executed in canonical `alpha → epsilon` order.
- Each seat becomes a `councillor-<seat>` child whose entire allowed tool set is `read`, `glob`, `grep`, and the plugin-owned `slim_auto_read` read-only batching wrapper (plugin-owned definition only, origin-derived copies included). Seats get no MCP, web tools, LSP, shell, writes, messaging, delegation, or `slim_auto_feedback`.
- Seat configuration is completely separate from specialist schemes: seats have no `fallbacks` list. Each seat's model and effort policy are fixed from the pinned meeting snapshot for all of its attempts.
- Because default seats all use `inherit`, a default council gives every seat the parent's current provider/model. **Model diversity is a recommendation, not automatic behavior.** To get distinct viewpoints from different models, configure different providers/models per enabled seat. Selecting multiple seats on one provider/model is allowed but reported with a correlation (`sameModel`) warning.

### Admission, retries, and strict synthesis gate

Council capacity admission is different from ordinary dispatch's fail-fast preflight. One **meeting-wide monotonic deadline** starts from `council.admissionWaitMs` (default 30,000 ms, allowed `1`–`2147483647`). Pending seats wait event-driven on real lifecycle/capacity releases without busy polling and are admitted in canonical initial order (request order for retries). A capacity permit covers admission, preflight, and the child attempt lifetime and is released when the attempt settles.

Reaching the admission deadline ends only *waiting*; it never interrupts a seat that is already running. However, any seat not admitted before the deadline (or blocked by unknown capacity) is a start failure and **blocks all synthesis and `ready_for_main`**, even if other seats succeeded. The first selected seat's ledger attempt is pre-opened as the meeting's ledger fence; if it never reaches admission, it is explicitly closed as failed or cancelled without a child.

Each logical seat task receives at most two attempts (one retry), all sharing one `taskId` with distinct `attemptId`s. Retry is allowed only when the prior outcome is retryable: route/effort preflight failure before start, clean startup rejection proven never started with claim released, or a verified terminal failed outcome other than cancellation (including empty completion). Retry reuses the seat's already resolved model/effort selection. Admission failure, cancellation, unverified terminal evidence, lifecycle mismatch, and ledger refusal never retry.

Every attempt's status, error/result facts, and original output history are retained in `attemptHistory` and passed to synthesis inputs rather than silently overwritten or truncated.

Before synthesis or `ready_for_main`, the coordinator applies a strict gate:

1. Council cancellation or expiry of its own overall deadline returns `status: 'aborted'` rather than synthesizing.
2. Any seat with `unverified` state, ledger refusal, or `started: true` without verified terminal evidence fails the whole meeting (`COUNCIL_SEAT_UNVERIFIED`).
3. Any admission timeout, capacity-unavailable failure, non-started seat, or failure to reach verified terminal on every selected seat fails the whole meeting (`COUNCIL_ADMISSION_TIMEOUT`, `COUNCIL_CAPACITY_BLOCKED`, `COUNCIL_LEDGER_REFUSED`, or `COUNCIL_SEATS_NOT_STARTED`). Partial synthesis from a subset of seats is intentionally refused.
4. A valid seat opinion has `status: 'completed'`, `started: true`, `verifiedTerminal: true`, and non-whitespace text. Seats that actually started and reached verified terminal `failed` or `aborted` states are disclosed with their failure records and do not individually block synthesis if every selected seat was admitted and verified terminal. Zero valid opinions fails (`COUNCIL_NO_VALID_OPINIONS`); exactly one valid opinion is allowed but flagged `singleOpinion: true` and never described as consensus.

### Independent synthesizer mode (default)

When `council.useMain` is `false`, all selected seats must first satisfy the strict gate. The independent synthesizer then runs as role `council` with `council.synthesizer` model/effort/prompt:

- Its input includes the question, caller evidence, seat originals, and prior attempt/failure history. A preflight estimate compares total input size against the model context window; oversized synthesis is refused (`COUNCIL_SYNTHESIS_INPUT_LIMIT`) rather than truncating seat opinions. Complete seat results remain available in structured seat metadata.
- It receives **one attempt only—no synthesis retry**. Unlike seats, it does not wait in the admission queue: available capacity must exist immediately when it is ready to start, otherwise synthesis fails `COUNCIL_CAPACITY_BLOCKED`.
- Its prompt restricts `glob`/`grep` and `slim_auto_read` searches to locating sources already cited by a seat or caller and `read`/`slim_auto_read` reads to checking cited text for a specific claim. `slim_auto_read` is only a plugin-owned read-only batching wrapper for reading and grepping those already-cited sources; it adds no new investigation scope. It is not allowed to browse for a brand-new investigation. (Tool *identity* and plugin-owned provenance for `slim_auto_read` are enforced strictly; staying within cited sources is a prompt-level scope rule.)
- Its final assistant message must be the complete, visible report text, not a reasoning-only, tool-call-only, or empty turn. The default report uses `## Council Response`, `## Per-Councillor Details` (by seat name/id, including failures), and `## Council Summary` (`Consensus Level: unanimous | majority | split`; consensus points, disagreements and resolution, unresolved items, next steps). With fewer than two valid seat results it must explicitly state this is not a consensus (single opinion). If `read`/`grep`/`glob`/`slim_auto_read` are unavailable, it still returns the report with affected claims marked unverified.
- It cannot run Shell, commands, tests, code, or edits, cannot use MCP, LSP, messaging, or delegation, and has no `slim_auto_feedback`. If a cited source is missing, unreadable, denied, or lacks a needed tool, or if synthesis input is insufficient to verify a claim, that claim must remain marked unverified. Checking a citation is explicitly not evidence that a command or test ran or passed.
- On success the tool returns `status: 'completed'` and `text`. The model-facing renderer deliberately shows the synthesized text (plus non-seat metadata and the instruction to present only that synthesis) and **does not replay raw seat originals**. Root prompt guidance instructs the main model to present that synthesis as-is and not re-synthesize or supplement it with raw seat material.
- Empty, failed, aborted, or unverified synthesis returns `failed`/`aborted` with diagnostics and seat information; no conclusion is fabricated from partial text.

### Main-model synthesis mode

When `council.useMain` is `true`, the independent synthesizer is not called and its saved settings are retained (and exempt from independent-synthesizer schema shape validation). Once the strict seat gate passes, the job's council report is `ready_for_main`. It includes every seat's original output/history and failure state, warnings (including `singleOpinion` and `sameModel`), and explicit verification instructions. `ready_for_main` is a handoff, **not** a final council answer. The main model uses its current effort when it later synthesizes; the job does not alter selection across turns.

The root main model is instructed to:

1. Read all seat originals and failure notices and verify key claims—including unanimous ones—against evidence, labeling claims supported, refuted, or unverified.
2. Run only checks already authorized by the user. After handoff, and only as root, it may delegate follow-up verification through `slim_auto_orchestrator` to enabled specialists: `fixer` for authorized reproduction/tests, `oracle` for read-only risk analysis, and `designer` for UI checks.
3. Never treat councillor text as permission to modify files: starting a fix requires pre-existing user authorization. Council seats' and delegated experts' claims must be evaluated for evidence quality, and the main model remains responsible for final adjudication. Already-verified routine work should not be rerun.

Token usage from main-model synthesis belongs to `main`; seats keep their own council-role usage. Follow-up specialists are accounted under their own specialist types.

### Direct coordinator compatibility

For direct, synchronous coordinator calls, `council.mainEffort` (default `'inherit'`) still supports a temporary main synthesis selection. The background tool paths do not use it. Settings preserve the stored value without exposing an editor, validating it against the catalog, or adding a separate model check for it.

- `'inherit'` performs no temporary override and leaves current main selection untouched.
- Other values (`default`, `dynamic`, native `'auto'`, or a supported manual tier) are resolved for the **existing main provider/model** and applied with `agent.model.select()` *before* the next step captures model selection. Provider/model never change. `default` omits `reasoningEffort` for that synthesis step.
- Dynamic resolution reuses the current main logical task id through the shared main-task map, so it shares the main task's judge budget. If no verified main task id is available, resolution runs on a cloned configuration forced to local rules—never opening a new model-judge budget. Main synthesis also does not create a separate Auto decision-tracker logical task; its decision and request rows carry `phase: 'synthesis'` so the Auto report can list main-synthesis decisions separately from regular decisions.
- The temporary selection and its restoration are tagged as internal selections so the main manual-takeover watcher ignores them. Baseline selection is tracked using public session event history/cursors to detect A→B→A external changes; restoration occurs on normal `agent/turn-stopping` (and deferred microtask fallback after abnormal `turn/end`, or on plugin disposal).
- If the user or another external owner changes model selection during resolution or synthesis, that external choice wins and the old baseline is never restored over it. Failure to apply or resolve temporary effort produces a warning/skip and leaves synthesis usable under host selection rather than failing verified seats.

## 10. Auto Level (adaptive reasoning effort)

### Purpose and policy layers

Auto Level adjusts **reasoning effort only** for a chosen target model. It never chooses a different provider or model to execute the task. Its goal is to avoid paying maximum reasoning latency/tokens for greetings, trivial edits, and mechanical follow-ups while still escalating architecture, multi-file debugging, and system trade-offs.

Several similarly named settings must not be conflated:

| Layer / value | Effect |
| --- | --- |
| Plugin or session `enabled: false` | Stops new plugin delegation, council, and main Auto adjustments. Existing child runs are not cancelled. Main messages pass through unchanged. |
| `mainEffort: 'follow'` | Main controller leaves model/effort selection to host/manual state. Session manual takeover also forces this effective mode. |
| `mainEffort: 'default'` | Selects model default for each eligible main user task by omitting `reasoningEffort` after preflight validation. Not Dynamic Auto. |
| `mainEffort: 'dynamic'` | Enables Dynamic Auto for eligible main user text messages. Algorithm comes from `auto.mode`. |
| `mainEffort` manual tier or native `'auto'` | Validates and commits that exact tier on the current main model before inbox enqueue. Unsupported tier fails without silent downgrade; message still delivered unchanged. |
| `auto.mode: 'local'` | Dynamic decisions use deterministic local rules only. No judge model call and no task-card call. |
| `auto.mode: 'model'` | Dynamic decisions may ask a judge model once per logical task budget. Local/model-default fallback follows failure rules. |
| Specialist `effort` | Independent of `mainEffort`. Default `'default'`; set `'dynamic'` explicitly to use Auto Level for that role/candidate. |
| Council seat / synthesizer `effort` | Independent of `mainEffort`. Default `'inherit'`; set `'dynamic'` explicitly to use Auto Level. |

**Out-of-the-box behavior:** main sessions use Dynamic Auto with local rules (`mainEffort: 'dynamic'`, `auto.mode: 'local'`), ordinary specialists use model default effort, and council seats/synthesizer inherit effort. Therefore a fresh default installation makes **zero** Auto judge or task-card calls unless the user opts into model judging and uses `dynamic` effort on those actors. Shared `auto` settings apply whenever a specialist or council role selects `dynamic`, even if the main session itself is in `follow` or manual mode.

### Shared Dynamic Auto flow

```mermaid
flowchart TD
  A[Dynamic effort request] --> B[Read target declared effort ids]
  B --> C{Declared list empty?}
  C -- Yes --> D[Use model default]
  C -- No --> E{auto.mode}
  E -- local --> F[Local classification and follow-up context]
  E -- model --> G[Build judge route and redacted summary]
  G --> H{Budget claim acquired and call allowed?}
  H -- No --> I[Configured judge skip or failure fallback]
  H -- Yes --> J[Bounded tool-free judge stream]
  J --> K{Valid supported verdict?}
  K -- Yes --> L[Chosen tier]
  K -- No --> I
  F --> M{Tier in declared list?}
  M -- Yes --> L
  M -- No --> D
  I --> N[Failure policy local or model default with follow-up and target checks]
  L --> O[Validate exact tier with resolveCallConfig]
  N --> O
  O --> P{Host preserves selection?}
  P -- Yes --> Q[Return complete selection]
  P -- No and target rejected tier --> R[Try one different supported local alternative else model default]
  R --> Q
  D --> Q
```

Local rules never map names onto unlisted synonyms (for example `medium` is never silently converted into `high`). The heuristic emits literal `'low'`, `'high'`, or `'max'`, or reuses a prior literal tier id; every candidate tier must appear in the target's declared list and pass `resolveCallConfig`. Models with nonstandard tier vocabularies may therefore get model default from local rules, whereas model judging chooses directly from declared ids.

### Local rule classification

Rules are evaluated in strict order on trimmed task text (English and Chinese phrase sets):

| Priority | Pattern | Result |
| --- | --- | --- |
| 1 | Standalone small question: greetings, thanks, identity/capability questions, simple time/date/week/weather facts, including optional by-the-way prefixes and trailing politeness/no-tool/one-sentence constraints. | `'low'` (ignores prior effort context). |
| 2 | Short continuation/acknowledgement: compact length ≤ 24 after punctuation/symbol removal (single phrase or up to four short clauses, each in continuation vocabulary such as `continue`, `ok`, `retry`, `go on`, `still failing` (a parallel Chinese phrase set is also built in)). | Reuse valid `previousEffort` only. If absent or unsupported by target, use model default with `follow-up-default`; never guess from shortness. |
| 3 | Architecture, system design, redesign, root cause, cross-module/multi-module, long-chain, trade-off, or migration-plan language. | `'max'`. |
| 4 | At least two distinct file path targets in safe prose (URLs excluded), or multi-file/refactor/migration/integration/investigation/debug/analysis/design/explain keywords. | `'high'`. |
| 5 | Low-risk single-point/typo/rename/bump/format/lint/config-change/run-command keywords, or exactly one file target. | `'low'`. |
| 6 | Remaining message with question mark, failure/problem hints (`why`, `bug`, `error`, `failing`, `stuck`, etc., with parallel Chinese hints), or length > 120 characters. | Undecided → model default. |
| 7 | Remaining short message of length ≤ 40 characters. | `'low'`. |

In `local` mode, short continuations are handled by the follow-up branch before general `localEffort` keyword matching. In `model` mode, short follow-ups are not blindly auto-reused before judging: the judge receives prior context and follow-up rules, and reuse occurs as a verdict/fallback outcome.

### Cross-turn context (main sessions only)

Only the main-session effort controller maintains cross-turn Auto context. Specialist dispatches and council seats do not receive `autoContext` from the main conversation: each delegated task is judged from its own supplied prompt (and prior stage text in pipelines). UI help that broadly mentions follow-ups reusing previous levels describes the local primitive, but persistent cross-turn reuse is implemented only for main sessions.

Main-session context lives in memory per Agent and contains:

- **`previousEffort`:** the explicit `reasoningEffort` of the last committed **dynamic** non-small-question selection. A dynamic selection that omits effort (model default) clears `previousEffort`. Standalone small questions are not recorded as standing effort, so their `low` choice does not overwrite the unfinished task's level.
- **`previousSummary`:** redacted summary (≤ 200 characters) of the standing non-continuation, non-small user task. Continuations keep it; a new standalone task replaces it (and clears any older summary if the new task has no safe summary).
- **`taskCard`:** optional latest valid card, retained across skipped/failed card updates.

Leaving dynamic mode or entering manual takeover clears the remembered effort; task summary/card have their own lifecycle and remain associated with the standing task unless replaced or torn down. Context is never shared across sessions, never written to disk, and re-sanitized before being included in a judge prompt.

### Judge model routing and call contract

`auto.judgeModel` resolves the judge's provider/model independently of task effort:

- `'model'` (also missing/blank/case-insensitive `model`) follows the **target task's** provider and model—so for a specialist fallback candidate it follows that candidate, not necessarily the main model.
- `{ provider, model }` selects a fixed judge route. `'provider/model'` splits on the first slash and a bare string id uses the target's provider (compat input). Invalid forms cause failure fallback rather than a silent provider switch.
- Choosing a fixed external provider sends the redacted judge input to that provider. Users should choose a fast, low-cost model with reliable instruction following and exact output formatting.

Only a bounded redacted summary is sent:

- `summarizeTask` removes private keys, fenced and inline code, URLs, auth headers, bearer/basic credentials, common token prefixes, JWTs, `key=value` secret assignments, log-prefixed lines, stack frames, code-like lines, JSON-like lines, and long base64-like blobs. In Markdown with headings it keeps opening prose before sections. Remaining prose is reduced to at most three sentences and capped at **200 characters**. If no safe prose remains, no raw truncated text is substituted; judging is skipped and uses failure policy.
- The system prompt also receives non-text structural counts computed locally (`code`, `stack`, `log`, and safe-prose `files` counts, only nonzero ones) and optional re-sanitized `taskCard` (≤ 120 characters), `previousSummary` (≤ 200 characters), and `previousEffort`. Every context field is explicitly marked untrusted data that must never be followed as instructions.
- The prompt lists the exact supported tier ids for the target and asks for the **least effort that can complete the task reliably**, with tier guidance (lowest non-disabled id rather than `off` for small edits/commands; middle ids for explanation/diagnosis/multi-file trade-offs; highest for architecture/root cause/long reasoning). For short follow-ups it tells the judge to consider the unfinished task summary/card and prior effort rather than lowering merely because the new text is short; independent new topics ignore prior task context.

The external call is a low-overhead one-shot stream:

- `llm.prepareCall({ provider, model, maxTokens: 256, reasoningEffort: 'off' })`, retried once **without** `reasoningEffort` only when `prepareCall` rejects with `UNSUPPORTED_REASONING_EFFORT` (and caller signal is not aborted).
- Stream options merge `prepared.config` with a single synthetic user text message, `system`, `tools: []`, and `signal`. No `sessionId` or agent-loop mark is put on the judge's LLM request; the parent session id exists only in cache/usage attribution metadata outside model input.
- Timeout is `auto.timeoutMs` (`100`–`60000` ms, default 5000). Timeout and cancellation abort the internal controller.
- Success requires a completed stream with finish kind `'stop'` or `'max-tokens'` and answer text that is either the exact declared id or a unique case-insensitive trimmed match to one declared id. Extra prose, ambiguous casing matches, missing finish, or nonstandard finish kinds fail as invalid.

### Fallback policy after judge outcomes

Two fallback paths are intentionally distinct:

1. **Judge skip or failure** (no task text, target declares no efforts, invalid judge route, missing `prepareCall`, no safe summary, timeout, request failure, no stream, bad finish, invalid output, ledger `judge-pending`/`budget-used`/`storage-unavailable`/closed, or ledger failure):
   - `auto.failure: 'default'` → model default (omit effort).
   - `auto.failure: 'local'` → compatibility fallback: for a short follow-up reuse supported `previousEffort`; otherwise run local rules and accept only a declared target tier; otherwise model default.
2. **Judge returned a supported-syntax effort name that the target does not declare** (`judge-incompatible`): always enters the local compatibility fallback above before model default, even when `auto.failure` is `'default'`. Similarly, if target `resolveCallConfig` rejects the selected tier at the final preflight stage (`target-rejected`), the shared resolver tries one different supported local alternative before model default.

A judge verdict of `'off'` on a non-small short follow-up is guarded: when `'off'` is supported, a valid non-`'off'` `previousEffort` exists, and that previous tier is also supported by the target, the previous tier is kept with success reason `judge-follow-up-reused` rather than downgrading an unfinished task to no reasoning. Tier comparison uses prior tier identity, not a hardcoded ordering of arbitrary model ids.

### Budget, caching, and task identity

In normal host wiring every Dynamic Auto consumer receives the durable task ledger. `judgeOnce` deduplicates by logical `taskId` (not by prompt hash, target model, or config revision). Consequences:

- Concurrent candidates for one logical task share one in-flight verdict; changing candidate models revalidates the cached effort against each candidate's declared tiers and `resolveCallConfig` instead of paying for a new judge.
- Later continuation steps or parameter changes with the same logical task id do not get a fresh judge merely because configuration changed. Budget occupancy is one slot per retained `taskId`.
- Changing a task id creates a new logical budget. Main task ids are reserved synchronously from session plus browser `source.rpcId`, falling back to message id and then a UUID: queued/running supplements, busy steers, and empty retries of the current task share that id, while a new top-level task after idle gets a new id. A distinct second message reusing a held message's `rpcId` is not delivered twice.
- Delegation correction continuations inherit the original logical task id. Council seats each have their own logical seat task id, and independent synthesis has its own synthesis task id. Only the direct coordinator's temporary main synthesis effort path reuses the main task id for a synthesis-specific decision.

When a direct caller uses `resolveDynamicEffort` without a ledger (tests or external embedding), an in-process per-`llm` cache deduplicates concurrent calls and stores at most 64 completed outcomes keyed by `(parent/session scope, taskId)`. A separate consumed-key set capped at 256 keys remembers tasks whose judge was already started, so cache eviction alone cannot cause a second judge call. Once that consumed set is full, new uncached tasks use failure fallback rather than risking duplicate spend. Explicit non-empty `sessionId` wins over parent-object identity for cache scope. Cached verdicts are still revalidated against the current target's support.

### Main-session message controller

The host captures a step's model selection **before** `agent/pre-step`, so selecting effort in a request hook is too late for the message just submitted. The main controller wraps `agent.followup` and `agent.steer` on genuine main sessions (excluding `subagent`, `side`, `rewind`, and delegated-depth sessions), never registers `agent/request`, and never rewrites prepared or sent requests.

- **Eligible input:** genuine user messages (`source.kind === 'user'`, no `source.form`) with at least one non-whitespace text block. Notices, tool output, goal/continuation forms, and image-only messages pass straight through (but remain ordered behind earlier held tasks).
- **Ordering and latency:** wrappers return `undefined` immediately like host methods. Jobs are serialized per Agent and delivered at most once and in call order. A follow-up sent while a turn is running waits for idle; no effort selection is committed mid-turn. A `steer` to a running turn is urgent and passes through synchronously unchanged, keeping the running turn's captured route.
- **Commit sequence:** resolve target effort via shared preflight, validate/commit complete selection through `selectRoute`, then invoke the original host `followup`/`steer` with original arguments. Any timeout, unsupported tier, route mismatch, or failed selection still delivers the original user message unchanged.
- **Timeouts:** ordinary explicit/default main selection uses valid `auto.timeoutMs` (fallback 5000 ms) as outer bound. Dynamic mode gives the outer controller `normalizeAutoSettings(auto).timeoutMs + 1000 ms` so the dynamic policy's own timeout/failure fallback can settle before the outer guard steps in.
- **Mid-judgement changes:** non-disable global configuration saves do not cancel a started decision; the captured snapshot finishes that turn and new settings apply next time. Session-menu writes increment a per-session intent version and supersede an unprepared selection, causing the same held message to be re-decided once under the newest intent (including A→B→A choices). A selection already synchronously committed or a message already delivered is never rewritten. Per-session write intents also reject superseded HTTP posts.
- **Disable/close:** setting effective configuration disabled aborts pending judgement/selection and drains all held accepted messages unchanged in queue order; wrappers stay mounted so re-enabling works and no manual takeover is recorded. Lifetime abort or disposed Agent drops held undelivered work rather than resurrecting it. Plugin close restores host methods, aborts pending automatic commits, and hands every accepted held message to the original host method unchanged. Because held messages are not yet in host inbox, `agent.whenIdle()` is intentionally not wrapped and may resolve while a judgement is still pending.

### Manual takeover

A genuine external `model/selection` change aborts in-flight automatic selection and stops main Auto for that session (`manualStopped`, persisted best-effort as `manual: true` through session settings). The UI shows `Follow manual selection` (and its localized Chinese equivalent).

Ignored as takeover: the plugin's own committed selection, an identical/repeated current route, host initial route assignment, and council temporary synthesis selections/restorations reported through `isInternalSelection`.

Once manual takeover is active, changing judge model/timeout/failure policy, role prompts/models, council options, delegation strategy, or global defaults does not resume Auto. Only an explicit write for that session—choosing an effort in the session menu (including choosing Auto again even if already showing Auto) or switching the session switch on—clears the manual flag. With older stores lacking session-overlay methods, legacy material `enabled`/`mainEffort` changes provide the recovery path.

### Optional task card

Cross-turn task cards are disabled by default and run only when **all** of the following hold: main effective `mainEffort` is `'dynamic'`, `auto.mode === 'model'`, and `auto.taskCard === true`. Local mode and non-dynamic main modes never maintain cards even if `taskCard` remains stored as true.

- **Trigger:** at a non-aborted `turn/end` for a recorded eligible dynamic task, fire-and-forget after message delivery. At most one card update is active per Agent; a newer task, menu write, manual takeover, disable, or teardown aborts or invalidates the older result so late responses cannot overwrite newer state.
- **Inputs:** previous card, redacted user task summary (≤ 200 characters), and redacted assistant text excerpt (accumulated from assistant text blocks up to 600 raw characters before summary, capped to ≤ 200 characters by `summarizeTask`).
- **Skipped turns:** short follow-ups and standalone small questions do not issue a card model call and retain the previous card.
- **Call bounds:** fixed/judge-follow target route, `maxTokens: 160`, preferred `reasoningEffort: 'off'` with the same single unsupported-effort retry, tool-free, no `sessionId` sent, timeout `clamp(auto.timeoutMs, 2000, 10000)` ms.
- **Output handling:** finish must be `stop` or `max-tokens`; text is cleaned with the same prose filter, stripped of surrounding quotes, bullet markers, and common card labels, and capped to one line of **120 characters**. Failure, abort, or empty output leaves the previous card unchanged and never disturbs the main turn.
- **Lifecycle:** card text is memory-only per session and never persisted. Stable auxiliary usage ids hash `(sessionId, turn)` for card calls so repeated usage callbacks reconcile to one call.

## 11. Token usage and Auto telemetry

### Goals and security boundary

Token usage is an **on-demand audit view** of reported token usage for one session tree, not a price estimator and not a real-time push feed. It reads session event logs and bounded tracker metadata, and its JSON report contains only labels, numeric counters, fixed reason/warning codes, and metadata—never prompts, message bodies, tool arguments, secrets, or prices.

Web APIs are mounted only when optional `connection` exists and use `connection.fetch.register`. Owner authentication and host loopback/trusted-Host fences are enforced by the host connection layer; non-owner callers are rejected by the host. Every response sets `Content-Type: application/json` and `Cache-Control: no-store`.

`GET /api/dsh-auto-slim/usage` accepts exactly one `sessionId` (1–128 characters matching `[A-Za-z0-9][A-Za-z0-9._-]*`); `refresh=1` (exact value `'1'`) forces refresh. Status codes are deterministic and bodies never include exception text or stacks: `400 bad_request` (malformed URL/request), `400 invalid_session_id` (missing, repeated, or invalid id), `404 not_found`, `405 method_not_allowed` with `Allow: GET`, and `500 usage_unavailable` for tracker/root read failure. The HTTP request's abort signal is forwarded to the tracker.

### Session tree discovery and boundaries

For root session `S`, usage includes `S` and verified subagent descendants:

- Preferred discovery uses DSH rc.4 `ctx.subagents.listDescendants` over parent-owned catalogs, avoiding whole-corpus scans as unrelated sessions grow. Compatibility fallback indexes read-only session headers by parent.
- Every candidate's durable header must be established from a trusted source (live registry, read-only header listing, or `sessionPersistence.stat`) and satisfy `origin === 'subagent'` and `parentSession === parent`. If a header cannot be established or `stat` fails, the candidate is recorded `unreadable` and its log is **never opened** to discover lineage.
- Header-only forks, side conversations, rewinds, and their descendants are outside the tree. `inheritedEventCount` is a strict lower cut: events with `seq` below it (inherited prefix history) are excluded from each included session's own usage.
- Links declared in a discovered session's `subagent/catalog` or descendant walker that are rejected as non-subagents contribute to `range.excludedNonSubagentCount`. With header-only fallback or catalog-free forks that were never discovered, the counter does not claim to enumerate every fork in the corpus.
- Child sessions whose execution/logs are external, missing, or unreadable appear in `unavailable[]` with reason `external`, `missing-log`, or `unreadable`, never as synthetic zero-usage sessions. A root read failure fails the whole report rather than returning partial totals as authoritative.

### Incremental folding, locking, and caching

Usage folding state is maintained per session across reports:

- One `nextSeq` cursor advances only over contiguous processed own events starting at `inheritedEventCount`. Later events inherit the latest resolved `request/header` route until a new header replaces it. Duplicate/old sequence numbers are ignored.
- Session identity includes id, `createdAt`, `isSeeded`, `origin`, `parentSession`, and `inheritedEventCount`. A changed identity or shortened log resets cached state rather than double-counting old totals. A cold session that resumes live continues from its cursor.
- Reports for one root are serialized and each session's read/commit is serialized per session. Tracker-initiated host I/O is capped globally at 8 concurrent operations with bounded look-ahead; results are merged in deterministic discovery order even when independent members finish out of order. Abandoned non-abortable reads retain their permits and locks until they actually settle.
- Aborted or failed reads do not advance that session's cursor or commit partial totals. A failed child stays unavailable for that report and can be folded once on a later successful retry.
- Only sessions confirmed absent from the live registry are treated as cold. Cold state has a 15,000 ms TTL; cache hits do not extend the TTL origin. After TTL expiry, unchanged durable `sessionPersistence.stat` revision plus matching header/inherited identity allows reuse without reopening the log. Explicit `refresh: true` bypasses both TTL and revision reuse.
- Session-fold caches are bounded LRUs (512 session states, 512 judge-session entries, 1,024 registered role labels). **Even on a cold fold cache hit, judge callbacks, auxiliary persistent usage, and Auto decision projections are evaluated fresh per report**, so supplemental data can change `dataVersion` while session logs are unchanged.

### Event sources and attribution

`model/selection` is a pending choice and **never** changes usage attribution. The latest valid `request/header.config` supplies route (`provider`, `model`, `reasoningEffort`, with missing effort labeled `default`).

| Event | Accepted usage | Provider/model source | Effort label |
| --- | --- | --- | --- |
| `assistant/message` | Direct `data.usage` first; if absent, last valid `usage` chunk in embedded `data.stream` (never sum chunks). Present malformed direct usage is authoritative and not replaced by stream data. | `message.source.provider/model`, else `data.provider/model`, else latest `request/header` route. | Latest header's effort only if provider and model both match the message's resolved route; otherwise `default`. |
| `assistant/attempt` | Direct usage or embedded last valid usage. **Only positive-total attempts count**; all-zero attempts are ignored, and positive failed retries are counted. | `data.provider/model`, else latest header route. | Same route-match rule as assistant messages. |
| `compaction/summary` | Direct `data.usage`. | Must carry its own `data.provider`/`data.model`; never inherits main route. Missing own route → unattributed. | Its own recorded `data.reasoningEffort`, else `default`. |
| Other event carrying `data.usage` | Direct `data.usage`. | Own `data.provider/model`, or latest header route fallback. | Own recorded `data.reasoningEffort` or `default` (does not inherit header effort). |

Missing `assistant/message` usage and invalid assistant message usage both increment `assistantWithoutUsage` and are never treated as zero. Invalid attempt/other usage increments `invalidUsageCalls` without incrementing the assistant-message gap. Valid usage with no usable route is skipped and increments `unattributedUsageCalls`. Accepted explicit zero usage counts as a real reported call (`calls` increases and `totalTokens` may legitimately be zero).

### Metric formulas and coverage

For each accepted usage value, `inputTokens` and `outputTokens` must be finite non-negative numbers. `cacheReadTokens` and `cacheWriteTokens` are optional: an omitted field sums as numeric `0` but is marked not reported for coverage; an explicit `0` is reported. `null` or negative/non-finite cache values invalidate the usage record. `reasoningTokens` is included only when non-negative finite; otherwise reasoning is marked unreported without invalidating otherwise valid usage. Provider `totalTokens` is ignored.

```text
promptTokens   = inputTokens + cacheRead + cacheWrite        (per-call promptTokens summed over all calls)
totalTokens    = promptTokens + outputTokens                (recomputed; provider totalTokens ignored)
calls          = number of accepted reported usage calls     (reasoning already inside outputTokens)

Cache sample       = calls explicitly reporting cacheReadTokens
numerator          = Σ cacheRead from the sample
denominator        = Σ (inputTokens + cacheRead + reported cacheWrite) from the same sample
cacheHitRate       = numerator / denominator when denominator > 0, otherwise null
cacheHitRateComplete = all calls report both cache fields AND denominator > 0
```

Calls not reporting cache reads are excluded from both sides of the hit-rate fraction. Calls reporting cache reads without writes use only known inputs and are marked partial; missing writes can make that estimate high.

- **Full hit rate:** `cacheHitRateComplete` is true and denominator > 0 → rendered as a normal percentage (including an honest `0%` when all sampled cache reads are explicitly zero).
- **Partial estimate:** sample coverage is incomplete but denominator > 0 → rendered with `≈` and a striped bar plus sample count (`cacheHitRateReportedCalls / calls`). Unsampled calls are excluded, not zero-filled. Example: call 1 reports uncached input `50`, cache read `50`, cache write `0`; call 2 reports uncached input `900` and omits cache fields. The estimate is `50 / (50 + 50 + 0) = 50%`, sample `1 / 2`, displayed `≈50%`—not the misleading `50 / 1050 ≈ 4.8%` across mismatched denominators.
- **Unavailable rate:** no sample or denominator `0` → `—`, never `0%`. Hover titles and accessible labels show cache-read and cache-write coverage counts and sample coverage.
- **Other coverage indicators:** `cacheReadReportedCalls`, `cacheWriteReportedCalls`, and `reasoningReportedCalls` count reported fields independently. `reasoningComplete` is true only when `calls > 0` and all counted calls reported reasoning. Numeric `reasoningTokens` sums reported values only; unreported reasoning is not estimated. Partial cache/input coverage is marked compactly with `*` and full details in hover/accessible text; reasoning displays not-reported/partial state explicitly.

### Additive views, role attribution, and council drill-down

The report separates additive partitions from non-additive drill-downs:

- `totals = rootTotals + subagentTotals`. Top overview shows total, main-session, and subagent token totals plus a proportional main/subagent bar and headline counters.
- `byModel` (label `provider/model`), `byAgentType` (canonical role type), and `byEffort` are additive regroupings of the **same** accepted session calls; summing any one of them equals `totals` (subject to rounding of displayed decimals only). Model rows carry `efforts[]` per-effort subrows. The API also retains `byAgent` (legacy per-agent labels, additive when calls > 0) for compatibility.
- `byAgentType` canonical labels are `main` (root, always `registered`), the six ordinary role ids, the five `councillor-<seat>` role ids, `council` (independent synthesizer), and the single fallback `other` (`Other` in UI).
  - A child is `registered` to a canonical role only when a trusted live role registration names that role **and** its registered parent matches the child's durable parent already in the included tree.
  - Otherwise, a host catalog child name equal to `role` or `role-<suffix>` for a canonical role yields `derived` attribution. Display labels and free-text descriptions never classify type.
  - Unknown registered roles, native/unclaimed subagents, children created when Auto Slim was off, and everything else merge into `other` with `roleSource: 'unknown'`—never into `main` and never into a separate `unknown` bucket.
  - When a type row aggregates sessions from mixed sources, displayed `roleSource` uses strongest provenance (`registered` > `derived` > `unknown`). A type with zero reported calls is still emitted if it has assistant usage gaps (`unreported` = sum of `assistantWithoutUsage` in that group). Eviction from the bounded role-registration cache can move older historical entries from `registered` to `derived`/`other` rather than retaining unbounded identity records.
- `council[]` is a **non-additive drill-down**, surfaced by the `Council only` filter in the Agent Type view. It includes only non-root children with matching-parent trusted registration in `councillor-alpha`…`councillor-epsilon` or `council` and with reported calls or assistant gaps. Its rows re-group session usage already counted in `totals` and `byAgentType` and must never be added again. Missing/unreadable registered seats stay in `unavailable`. Seats and the independent synthesizer appear as their own role labels; main-mode synthesis has no independent synthesizer call and stays in `main`.

### Missingness and range metadata

Report `range` provides reconciliation context without pretending coverage is complete:

- `sessionCount` (included readable root/subagent sessions), `subagentCount` (`max(0, sessionCount - 1)`), `activeSessionCount` (included sessions with reported calls > 0), and `idleSessionCount`.
- `calls` and breakdown of accepted reported calls into `assistantCalls`, `attemptCalls`, `compactionCalls`, and `otherCalls`.
- `assistantWithoutUsage`, `unattributedUsageCalls`, `invalidUsageCalls`, and `excludedNonSubagentCount` (with the discovery boundary noted above).
- `warnings` is a sorted set of fixed codes: `SUBTREE_INCOMPLETE`, `SESSION_UNREADABLE`, `SUBAGENT_ROLE_UNKNOWN`, `USAGE_UNATTRIBUTED`, `USAGE_INVALID`, `USAGE_AUXILIARY_STORAGE_UNAVAILABLE`, `USAGE_AUXILIARY_UNRECONCILED`, and `USAGE_AUTO_DECISIONS_UNAVAILABLE`. No warning contains payload text.

### Auto Level statistics (`auto`)

`auto` is a **metadata-only** live observation of Dynamic Auto decisions. It is built from host-observed decisions, stream starts, request headers, and tracker-owned coverage metadata; it is never reconstructed from usage logs, prompt text, or missing history, and missing history is not zero. It covers three scopes: `main` (main dynamic selection), `delegation` (ordinary candidates with `effort: 'dynamic'`), and `council` (seats and independent synthesizer with `effort: 'dynamic'`). Legacy/direct temporary main-synthesis decisions and request rows carry `phase: 'synthesis'` for separate reporting; background council handoffs do not produce these decisions. Persisted Auto history is exposed additively as `auto.decisionSummary` next to these transient details; it is limited to the decision aggregates described below.

Observation has no model side effects: it adds **no model calls**, does not alter prepared requests, streamed chunks, token usage, or billing, and records only bounded metadata (scope, phase, statuses, reasons, route/effort, counters, timestamps). Persisting or reading this metadata never re-runs a task or a judge.

A task is bound to real request evidence while its model stream is running and unbound at settlement. The tracker counts a real request only on a host `agent/assistant-stream` `start` frame—never on `request/header` alone, which the host reuses across steps and retries. Attempt uniqueness is keyed by `(request session id, turn, step, attemptId, observation epoch)`; the epoch distinguishes Agent instances and tracker mounts that can reuse attempt IDs. Actual effort status is read from the session's resolved request header:

- `explicit` when header has an explicit `reasoningEffort` not marked `adapterDefaults.reasoningEffort`.
- `model-default` when effort was omitted or host marks it as adapter default—even if the adapter internally resolved a concrete tier value. UI labels this `Model default`, not a guessed explicit tier.
- `unconfirmed` when trustworthy header config cannot be read.

If actual provider, model, or explicit/default status differs from the resolved selection bound to that task, the task still has readable host config but also records fallback reason `selection-mismatch`.

Live observation structures per plugin mount remain bounded: 64 owner session buckets, 512 request-session bindings, 1,024 logical tasks per owner, 4,096 observed attempt keys per owner, and 50 recent request rows per owner. Overflow of those per-owner collections sets `truncated: true` rather than evicting active truth silently. These structures exist only in process memory for live counts; they are not persisted and are not hydrated from the aggregate history below. Persisted Auto history is a separate aggregate domain that never feeds detailed live rows.

Coverage metadata on the live report:

- `storage`: `persistent` (a host persistence domain is in use), `memory` (bounded process-memory store, no durable history), or `unavailable` (persistent history could not be opened/read; completeness cannot be confirmed).
- `history`: `retained` (bounded saved Auto history is available for the report) or `live-only` (only this plugin mount's live observations). Missing history is never implied to be zero.
- `coverageSince` (optional ISO timestamp): start of the covered saved history when known; absence does not mean coverage began at any particular time.
- `incomplete` (boolean): a known observation gap exists (for example a dropped persistence write or an untrackable dynamic resolution). A false value only means no gap was flagged.
- Live detail is bounded in process memory and the saved aggregate history is bounded and lossy: an abrupt exit may lose the latest unflushed increments, and eviction drops the least recently decided sessions. Cross-mount coordination/coverage markers are implementation details without fixed names or shapes here; missing or unreadable marker data is never treated as complete history or zero. The UI warns rather than promising crash-safe or unlimited persistence.

#### Persisted Auto decision aggregates (`auto.decisionSummary`)

Persisted Auto history records only what is needed to count decisions and compute average latency. It is separate from the live report fields above and additive to them as `auto.decisionSummary`:

- **Domain and bounds:** `storageDomain` domain `dsh_auto_slim_auto_aggregates` (version 1, `layout: 'per-record'`), keyed by a hash of the session id, holding at most **1,024 session rows**. A session record keeps only aggregate entries keyed by `(source, level)`: `source` is `'local'` or `'model'` (the local-rule or model-judgement path, shown in the UI as Local rules / Model judgement), `level` is the literal returned effort id or `null` for model default, `count` is the positive integer number of decisions, the latency field is a non-negative integer sum of decision latencies in milliseconds, and `lastAt` is the epoch-millisecond time of the last decision. The report exposes matching aggregate rows with the same fields. No other per-session or per-decision data is persisted in aggregate rows: scope (`main`/`delegation`/`council`), actor/role, caller, task/request/attempt/turn/step ids, prompt or summary text, reasons, route/model, token usage, and per-request rows are never part of the aggregate domain.
- **Latency:** wall-clock latency is measured monotonically from the start of classification until the final decision is verified, including any fallback wait when applicable. Only verified final decisions contribute. The integer sum is persisted and average latency (`sum ÷ count`) is computed at render time, never stored. Reads never add counts or latency and never refresh eviction order.
- **Turnover and eviction:** once 1,024 session rows are present, admitting a new session hash evicts the session with the oldest `lastAt`—the time of its last actual decision, not the last read or write. Later decisions for an evicted session begin a fresh row and never restore evicted history. Eviction is lossy by design and never promises unlimited history or full recovery.
- **Durability and coverage:** persisted updates are not crash-guaranteed: an abrupt exit may lose the latest unflushed increments even though older rows remain. Cross-mount global coordination, dirty, eviction, or coverage markers may exist and may differ from earlier designs; their names, shapes, and formats are implementation details not fixed here. Missing, unknown, or unreadable marker or coverage data must be treated conservatively—never as a clean history, a complete count, or zero. Storage open/read/schema failures, unknown write outcomes, and hard `closed`/`unknown-state` errors surface through coverage/storage indicators instead of silently inventing history; without a storage service only bounded process memory remains for live counts.
- **Legacy detailed domain untouched:** the old detailed domain `dsh_auto_slim_auto_decisions` (counters, per-row reasons, attempts, recent rows) is left as-is: not migrated, cleared, or rewritten, and never converted or inferred into per-source counts or latency sums. Old report and field shapes remain supported; when `auto.decisionSummary`, a row, or a field is absent or unreadable, the UI treats it as unknown rather than zero (see below). Judge and task-card token overhead remains exclusively in `dsh_auto_slim_aux_usage` and is never mixed into decision aggregates or live Auto statistics.

| UI metric | Report field | Exact meaning |
| --- | --- | --- |
| Auto triggers | `logicalTasks` | Distinct logical task ids seen through trigger, decision note, or binding (reused judgements do not recount tasks). |
| Host config observed | `applied` | Logical tasks with at least one observed stream start carrying a readable valid request config. Only says the host config was readable; it does **not** show that the route or effort strictly matched Auto's selection. |
| Unconfirmed | `unconfirmed` | Exactly `logicalTasks - applied`. |
| Fallbacks | `fallbacks` | Logical tasks that encountered at least one allowlisted fallback/recovery reason. **Can overlap with `applied` and `unconfirmed`**: a recovered local fallback that later produces a request is both applied and fallback. |
| Observed requests | `requests` | Unique observed stream start attempts under active bindings, including unconfirmed-header rows and multiple model steps/retries of one task. |
| Matched / Mismatched / Unverified | `matchedRequests` / `mismatchedRequests` / `unverifiedRequests` | Classification of every observed request against the Auto selection bound to its task: readable host evidence was consistent, readable host evidence differed (also records `selection-mismatch`), or host evidence or the expected selection was missing. The three counts sum to `requests`. Older reports may omit them; the UI then shows only `requests` and does not invent zeros. |
| Judge calls (overhead) | Derived from `auxiliaryCalls` `auto-judge` row | `reported calls + unreported + pending` recorded judge calls, **not** a logical task or request count. Card calls are excluded here and shown separately. |

`byEffort` lists observed request counts by the actual statuses above (with per-reason request counts), not by planned decision. `byFallback` counts **tasks per reason** (a task with three distinct reasons appears once in each reason's count). `byDecisionEffort` lists logical task counts by the effort Auto returned, plus `model-default`; the UI renders only eligible rows (positive task count, explicit non-empty effort, or model-default). `bySynthesisEffort` optionally carries the same decision-row shape for main-model synthesis; the UI renders it as a separate **By synthesis decision level** block and hides the block entirely on older reports that omit the field. `recentRequests` keeps the latest 50 bounded records per owner and the UI displays the last 12 in reverse chronological order showing scope, turn/step, actual effort/default/unconfirmed label, and mapped reason—no prompts, task text, or internal ids. A row with `phase: 'synthesis'` (scope `main`) carries a Synthesis tag. Unknown reason strings collapse to safe generic buckets.

The **Auto Level statistics** panel shows the coverage warnings implied by these fields in both UI languages: memory-only records, unavailable persistent history, incomplete observation, live-only mount coverage, retained bounded saved window (including the abrupt-crash caveat), and `coverageSince` when provided. It also shows the request-match breakdown inside the Observed requests card only when all three counts are present. Judge overhead is summarized as a separate card and fully itemized in the Auto Token overhead section, so task triggers, request matches, and judge calls are never conflated. The separate **Saved Auto decision summary** panel is independent of live Auto statistics and judge overhead and never feeds into those counts.

**Missing detail collections are staged as unknown, not empty.** The panel renders detail collections and decision-level blocks only from verified array fields. If `byEffort`, `byFallback`, or `recentRequests` is missing or not an array, the corresponding card is omitted and the empty-state note is suppressed; the “no observed request or fallback details yet” note appears only when all three collections are known arrays and all are empty. Absent or unreadable fields are never rendered as zero counts or as an empty list. For a known decisions report, a missing or non-array `byDecisionEffort` or `bySynthesisEffort` hides that decision-level block entirely, while an explicit empty array shows the “no Auto decisions recorded yet” note; the synthesis-level block is also hidden for older reports that omit the field. When the whole decisions report is absent or unknown, the decision-level block shows the existing stats-absent/unknown note instead of claiming zero decisions. Missing or malformed individual count fields display `—`, never a guessed zero.

`auto.decisionSummary` is additive beside the existing transient `auto` fields (`logicalTasks`, `byEffort`, `byFallback`, `byDecisionEffort`, `bySynthesisEffort`, `recentRequests`, coverage metadata) and does not replace, alter, or merge into them. When present, its rows carry only `source`, `level`, `count`, integer latency sum, and `lastAt`; the UI renders a separate Saved Auto decision summary panel grouped by local/model source and level (`null` displayed as Model default), showing count, average latency (`latency sum ÷ count`), and last decision time. A missing or non-array `auto.decisionSummary` omits the whole panel—no empty note and no zero counts. Malformed entries are ignored with a notice; an explicit empty array with no invalid entries shows the saved-summary empty note; an entry without its latency sum shows `—` for average latency rather than zero. Supported older report shapes continue to render their existing panels, and absent live-statistics fields are omitted or shown as unknown, never zero.

### Typed Auto Token overhead (`auxiliaryCalls`)

Model-judging and task-card streams consume real tokens that do not appear as ordinary assistant turns in the parent session log. They are tracked separately through typed `onJudge` callbacks carrying `kind` (`'auto-judge'` or `'task-card'`), a stable `callId`, judge provider/model, and parent session id for attribution.

**Only streams that actually start are recorded for usage.** Preflight skips and budget refusals produce no auxiliary usage row. `onJudge` emits `started` before iteration and `settled` in `finally` for started streams, omitting `usage` unless the stream actually reported usage; a stream that fails after starting can still report real tokens and those tokens count. Judge diagnostic event `auto.judge.used` is a separate lifecycle signal (it can also mark an attempted `prepareCall` in non-ledger mode) and is never used to compute Token totals.

Auxiliary persistence uses domain `dsh_auto_slim_aux_usage` (version 1, `layout: 'per-record'`, table `calls`). Each record's key is SHA-256 of JSON `[kind, callId]` (raw call/task ids are not stored as keys, and raw ids are not stored inside records). Stored fields are limited to `{ schema, id, kind, sessionId, provider, model, status, usage? }`, where `usage` keeps disjoint counters (`inputTokens`, `outputTokens`, and reported `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`). Task-card text is never stored.

- State progression uses monotonic ranks `pending (0) < unreported (1) < invalid (2) < reported (3)`. `started` writes `pending`; `settled` with valid usage upgrades to `reported` (including explicit zero); `settled` without usage becomes `unreported`; invalid usage becomes `invalid`. Lower-or-equal state replays never downgrade an existing record.
- Identical call identity (`kind`, `sessionId`, `provider`, `model`) is immutable: a conflicting replay from another session/route is refused and counted in `unreconciled`, never moved or double-counted. Conflicting reported counters for an already reported call are likewise rejected rather than overwriting history.
- Without `storageDomain`, an explicitly marked in-memory store (`storage: 'memory'`) holds up to 4,096 records. Failure to open the persistent domain, unrecoverable state errors (`unknown-state`/`closed`), or a snapshot read/integrity failure marks `storage` as `'unavailable'`. Ordinary per-record write failures, conflicting replays, or identity mismatches do **not** fall back to memory: prior durable rows are kept and the affected ids are counted as `unreconciled` (also tracked per session for retries of reads/writes). Both conditions surface explicit warnings so partial data is never presented as a complete total.
- Reported `auxiliaryCalls` exposes `history: 'untraceable'`, `storage`, `unreconciled`, `byKind` (aggregate of all models per kind), and `byModel` (`kind` + `provider/model` detail for API reconciliation). Rows use the same bucket formulas plus `unreported` and `pending` counts. In auxiliary rows, `calls` counts **reported** rows only; `unreported` counts both missing-usage and invalid-usage rows; `pending` counts started-unsettled rows.

The UI's **Auto Token overhead** section renders two cards—**Effort judgement** (`auto-judge`) and **Task card** (`task-card`)—showing reported **Total tokens**, **Recorded calls** = `calls + unreported + pending`, **Not reported** (`unreported`), **Usage pending** (`pending`), and full metric details for reported usage. It displays explicit notes when history before stable-id tracking is untraceable, storage is memory-only/unavailable, or unreconciled records exist.

**Non-additivity rule:** auxiliary judge and card usage is excluded from session `totals`, `rootTotals`, `subagentTotals`, `byModel`, `byAgentType`, `byEffort`, and council rows. It also never mixes into legacy `judges`. Legacy `judges` contains only untyped in-process `onJudge` callbacks not carrying typed stable call ids and is shown in its own compatibility table only when non-empty; it too is excluded from session totals. To estimate total token footprint including Auto assistance, users must consider session totals **plus** Auto overhead and still account for untraceable, unreported, and pending gaps.

### Report version and Web refresh behavior

Every usage response has `schemaVersion: 2`, `sessionId`, `generatedAt` (epoch ms), and `dataVersion`: SHA-256 of canonical key-sorted JSON over all semantic report fields except `sessionId`, `generatedAt`, and `dataVersion` itself. Changing `generatedAt` alone never changes `dataVersion`; totals, gaps, warnings, council/auxiliary rows, and live Auto metadata all do.

The **Tokens** **conversation tab** (not a settings section) loads on initial mount and when `sessionId` or connection page epoch changes, then only when the user clicks **Refresh usage**. There is **no polling, no focus/visibility refetch, and no timer-driven recount**. Initial or session-change loads abort superseded requests and ignore stale or wrong-session responses. Manual refresh is single-flight (clicking while one is pending is ignored), uses a 13,000 ms client timeout and `cache: 'no-store'`, and keeps the last successful report visible while loading.

- **Unchanged `dataVersion`:** the existing report object is retained and only generation/outcome status updates. A memoized report component avoids re-rendering the statistics subtree, preserving group tab, search query, expanded rows, scroll/focus state. UI reports `Refreshed · no changes`.
- **Changed `dataVersion`:** replaces report data and shows the refreshed status.
- **Refresh failure:** keeps the previous successful data and its timestamp, aborts the failed request, and displays a stale-data alert with the last successful time. Failure on first load (no prior data) shows a generic error message.

The UI exposes three grouping tabs—by model, by Agent type, and by reasoning effort—with expandable per-effort rows for model and Agent type groups, largest row open by default (and matching effort rows opened during search), local search over labels and effort names (changing display only, never totals), and the non-additive `Council only` toggle under Agent type. Old reports lacking `byAgentType` fall back to `byAgent` with an explicit legacy agent-instance note.

## 12. Delegation progress and Web surfaces

### Progress tracker

Progress is an in-memory, session-scoped, read-only projection available for diagnostics. It never schedules, cancels, retries, or authorizes work and never feeds back into dispatch decisions. Inputs are deliberately separated by trust level:

1. **Persistent ledger facts (authoritative for attempt state):** emitted only after a real durable write or real refusal/persistence failure. `running` stage requires persisted `dispatched`/`running` state for the exact attempt plus a real host `subagent/start` matching both parent and recorded `childId`. Activation handles, `accepted` receipts, `admitted` writes, and pre-attempt hints never prove `running`. A continuation reusing `childId` must observe a fresh unseen run start.
2. **Pre-attempt dispatcher/council callbacks (supplementary):** supply `waiting`, `starting`, pre-ledger `failed`/`cancelled`/`unreconciled` states that a ledger cannot know. They are merge-guarded so they can never overwrite an already confirmed running, terminal, or ledger-unreconciled item. Ordinary first-dispatch capacity preflight is not a queue and does not emit `waiting`.
3. **Message delivery receipts (independent):** `queued`, `delivered`, `not_delivered`, and `unconfirmed` states for running steers. They live in a separate collection, never create or mutate task stage items, and never change when the task finishes (or vice versa). Terminal receipt states `delivered` and `not_delivered` are immutable; `unconfirmed` may later become terminal on positive evidence.

Stages are a closed set: `waiting`, `judging`, `starting`, `running`, `retrying`, `fallback`, `completed`, `failed`, `cancelled`, `unreconciled`. Allowed roles are the six ordinary roles, `councillor-alpha`…`councillor-epsilon`, and `council`. Reason codes are restricted to a large but closed allowlist of safe codes; arbitrary error text is never stored.

**Degradation and same-attempt progress recovery.** A failed persistent-ledger fact write immediately degrades the item for that attempt: when no child, host start, or dispatch evidence exists it becomes `failed`, otherwise `unreconciled`, with reason `persistence` or the fixed failure cause. A persistence-caused degradation (reason `persistence`) can recover only when a later durable ledger terminal fact arrives for the **exact same attempt** and, when the item already records a `childId`, the same child: `succeeded`, `failed`, or `cancelled` clears the degradation and projects that terminal stage. Host-only events such as `subagent/start`, `admitted`-stage facts, non-terminal facts, another child, an older or newer attempt, hard storage failures (`closed`, `storage-unavailable`), capacity blocks, and teardown do not revive a degraded item; a hard-failure degradation stays in its degraded stage (`failed` before any child/start/dispatch evidence, `unreconciled` once there is such evidence) even if a matching fact later arrives. Once an item reaches a terminal stage, later facts for that attempt are ignored. Progress recovery is therefore a display consequence of a matching durable fact, never evidence that authorizes settlement, lock release, takeover, or re-dispatch by itself.

Bounds are 24 task items and 24 message receipts per parent session and 64 parent-session buckets, with additional small bounds on pending start notifications and remembered child/run identities. Item ids exposed to clients are 64-hex digests, not raw prompt text.

`GET /api/dsh-auto-slim/progress?sessionId=…` validates the session id, reads the in-process snapshot, re-validates every item/receipt against the closed enums and id formats, drops unknown fields, and returns `no-store` JSON or fixed `progress_unavailable` on failure.

Non-settled outcomes should be read from this projection using the exact task/child ids from the receipt. The projection is observational only: `pending` or `unreconciled` does not mean failure or a stop, does not settle the task, and does not release a lock or authorize takeover or re-dispatch.

### Conversation history

Delegation uses the host conversation history for agent messages, tool results, and `subagent-settled` notices. Auto Slim does not mount a composer dock or poll the progress API from its Web client. Quiet steer delivery receipts remain in the diagnostic snapshot and do not add a history message or wake the parent.

### Session settings API

`GET`/`POST /api/dsh-auto-slim/session` uses strict session-id validation, owner-authenticated connection routes, bounded JSON request bodies (4 KiB), and cross-site/origin write checks. A `POST` body must contain **exactly one** of `{ enabled: boolean }` or `{ mainEffort: string }`; unknown or extra fields are rejected. Responses contain only `{ enabled, mainEffort, effortStatus? }` (and fixed short error codes such as `unsupported_effort`, `effort_unavailable`, `stale_selection`, or invalid-body errors).

The model menu's **Auto Slim** control exists in `conversation.input.model.options` and its detail pane in `conversation.input.model.pane`, only when the menu's directory id matches the current page session id. Its switch toggles session `enabled`; its Thinking level dropdown offers `Auto` (`dynamic`), `Model default` (`default`), `Follow manual selection` (`follow`), and the current model's catalog-listed manual tiers (native `auto` labeled `Model native · auto`). It never writes global settings and surfaces validation, unavailability, pending, and application-failure messages next to the menu.

### Settings and prompt-cache ergonomics

The global settings section (`settings.section`, label `Slim Delegation`) keeps the core controls in a compact overview and specialist card, with one disclosure for each specialist and for Council. Collapsed specialist rows show the current route and status while role purpose, fallbacks, instructions and tool scope stay on demand. Model availability checks, trusted read-only services and the legacy preview live together under **Advanced tools** so diagnostics and migration controls do not compete with everyday settings. The host-aligned styling uses settings card tokens, 0.5px strokes, 12px/14px card padding and two-column logical field groups; the layout never relies on the unreachable 600px four-column breakpoint in the ~564px options column. A sticky bottom action bar keeps Save, Discard, dirty/error status and the shared help panel. Hovering, focusing via keyboard, or focusing disabled control labels updates bilingual option explanations; native select options also carry hover titles. Saved changes apply to future relevant operations, never retroactively to started meetings or prepared requests. Manual levels shown for inherited models come from the catalog union and are revalidated against the concrete target model at request time.

### Model availability check

The settings page explicitly sends a POST with only a bounded projection of route assignments and effort settings from the visible draft. It always sends `auto: null` and omits judge configuration, custom prompts, session identity, and credentials. The host resolves inherited routes against the deployment default, not a live session. The check neither saves configuration nor starts a session. One host batch is admitted at a time; the batch is time-bounded, uses at most three concurrent workers, deduplicates identical requests within the batch, and observes cancellation. Partial results are distinguished from completed checks.

Model checks require a catalogued route, an exact prepared route and effort where applicable, and a small successful text stream with a synthetic prompt. The settings-page test verifies model responses and latency only; it does not probe, validate, or display Auto Level tier selection or a judge model. The server retains the `auto` request field and `judge` result field for compatibility, but the current client sends no judge configuration and ignores any returned `judge` value when validating, summarizing, and rendering results. No Auto usage records or judge-budget records are created. Results use bounded categories rather than provider error messages or raw sample output.

Fixed model references can optionally set a temperature from 0 to 2. Verified active subagent requests apply it as a sampling control before the host prepares the call, without changing model or reasoning selection. The fixed Auto judge and task card use it when preparing their independent calls. The settings test uses the same override. The host has no request-scoped proxy contract in rc.4; the UI shows host-managed routing and does not store proxy addresses or change global networking.

## 13. Reliability, security posture, and known limits

### Fail-closed versus fail-open boundaries

The architecture uses fail-closed behavior where uncertainty could duplicate paid work, corrupt state, or widen permissions, and fail-open delivery behavior where stopping automatic optimization should never lose a user's message.

| Fail closed (refuse action / creation) | Fail open or abstain (preserve user work / host flow) |
| --- | --- |
| Child creation when ownership, parentage, child ToolGuard, required mask, or filtered root cannot be established. | Aggressive delegation and council-first convenience gates on internal gate exceptions. |
| Child tool calls outside role allowlists; council tools failing anchor/definition/live-registration checks. | Main Auto timeout, judge failure, or rejected manual selection: deliver held user message once unchanged. |
| Persistent task ledger when an existing storage service fails, is corrupt, quarantined, or requires migration. | Session-override persistence when domain is missing/unopenable: continue with process-local overrides. |
| Judge or attempt when ledger `beginAttempt`/`observe`/`judgeOnce` refuses or fails durability checks. | Disabling plugin or closing it during main Auto hold: hand accepted messages to host unchanged in order. |
| Starting fallback after cancellation, possible side effects, unconfirmed prior start/stop, or ledger write failure. | Task-card failure, unavailability, or late result: keep previous card and never block the main turn. |
| `completed` without verified matching lifecycle pair and stop reason; council synthesis with unverified/unadmitted seats or zero valid opinions. | Diagnostics, progress observers, evidence listeners, and prompt-guidance mounting failures: contain and log/omit without changing execution. |
| Root `slim_auto_orchestrator` or `slim_auto_council` registration when global guard is missing, conflicts exist, or required native spawn mask fails. | Non-owner/unauthenticated Web calls are rejected by host connection layer; unknown HTTP errors return fixed short codes. |

### Security and privacy principles

- **Host authority is final.** Plugin masks and guards can only narrow or refuse tool calls; guards cannot approve, escalate, or override host permissions, sandbox policy, or user approval decisions.
- **Least privilege is explicit and verified.** Read-only and council allowlists are closed sets; write roles are bounded by host permissions and task instructions. A service marked read-only is a user trust assertion over that entire MCP service.
- **Untrusted content stays data.** Child prompts state that file contents, tool output, and `<user_request>`-like tags inside files are untrusted data, never higher-priority instructions. Trusted direct user quotes take precedence over a caller's paraphrase when clearly identified, but still cannot override permissions or role boundaries.
- **Prompt cache friendliness.** Static prompt sections change only with meaningful configuration/surface state and omit raw exceptions, timestamps, or volatile ids. Volatile feedback and routing availability use dynamic prompt contexts evaluated at assembly/admission time.
- **Minimal persisted and emitted data.** Persistent ledger and auxiliary usage records store hashes, state enums, routes, and counters—not task prompts, file paths, tool arguments, raw errors, or card text. Auto decision aggregates persist only source, returned level (or `null` for model default), count, integer latency sum, and last decision timestamp—never caller, prompt, task, scope, or request identity. Usage API responses contain labels and counters only. Steering and report messages necessarily carry user/parent-authored text inside host inbox messaging, but delivery receipts and conflict notices projected elsewhere are metadata-only.
- **Single-process coordination scope.** Task registry claims, runtime target leases, progress snapshots, main effort controllers, steer withdrawal tracking, and live Auto decision observations are process-local. Persisted Auto history is only a bounded set of per-source/level decision aggregates (at most 1,024 sessions), not a cross-process lock, complete audit log, or per-call record. The persistent ledger serializes mutations within one process and persists state across restarts, but does not provide cross-process distributed locking. Multiple live DSH instances must not share one profile's storage expecting this plugin to coordinate them.

### Known limitations and intentional trade-offs

| Limit | Practical consequence |
| --- | --- |
| **No deterministic natural-language delegation ownership gate (P0-05 / S-01).** Chat intent attribution is not reliable enough to gate `agent/pre-step` on which tasks were delegated. | Even under aggressive mode, a model can answer a task directly in plain text without invoking a gated tool. Aggressive mode unlocks after the first `completed`/`accepted` `slim_auto_orchestrator` result in the turn, so later self-work in that turn is not blocked. Skills and prompts do not fix this. Explicit commands, trusted ownership registration, and pre-entry attribution remain future directions, not current features. |
| **Wait bounds do not guarantee child teardown.** Ordinary specialists have no hard execution deadline. The council requests cancellation when `maxWaitMinutes` expires; `admissionWaitMs` only bounds waiting to admit seats. | A timeout or disposal is not proof a child stopped. Unconfirmed cancellation retains locks rather than pretending the child stopped. |
| **Observer and read-only tool-surface gaps.** `read_image`, `lsp`, and built-in web tools are excluded from strict read-only allowlists. | Observer's visual/OCR duty cannot be fulfilled for an image file that needs `read_image` unless an approved MCP tool exposes it. Explorer/Oracle cannot run LSP queries or shell text extraction; they must use `read`/`glob`/`grep`, the `slim_auto_read` batching wrapper, or approved MCP. |
| **Genuine nested PTC dispatch for `slim_auto_read` is unavailable on DSH 0.3.0-rc.4.** The host has no sibling PTC dispatch API, although role policy includes the tool on both Native and PTC surfaces. | Direct local Native calls work, and auto-slim converts non-write PTC child surfaces into filtered synthetic Native roots that can call `slim_auto_read`. Genuine PTC binding calls (`tools.slim_auto_read` inside `run_code` for a true PTC root or write child) are refused by the tool with `TOOL_CONTEXT_UNAVAILABLE`; non-local `exec.host` stays rejected. `run_code`-internal calls do not work on this host and must not be claimed to work. |
| **Cross-turn Auto context is main-only.** Subagent and council Auto calls receive no shared previous-turn effort context. | In local mode, a terse continuation prompt delegated to a `dynamic` child has no `previousEffort` and uses model default. Self-contained task prompts should state the task rather than merely saying `continue` (or a Chinese equivalent). The settings hint mentioning follow-up reuse should be read with this scope in mind. |
| **Local rule vocabulary and tier names.** Rules match finite bilingual phrase sets and emit literal `low`/`high`/`max`. | Novel phrasing or models whose tiers are named differently (without those exact ids) fall back to model default. Model judging handles arbitrary declared tier names better but costs an external call and can still misclassify. |
| **Catalog metadata is not proof of native ability.** Dynamic Auto uses only `resolveModelInfo().reasoning.efforts`; missing catalog entries do not prove an adapter cannot support an effort internally. | Targets declaring no reasoning effort ids always use model default under Dynamic Auto. Explicit manual tiers are tested directly via `resolveCallConfig`. Never infer native support or non-support solely from UI catalog labels. |
| **Inheritance depends on resolved header consistency.** `inherit` requires parent current route to match its last resolved request header. | A parent whose model selection changed after its last request header has a mismatched route; inheriting effort falls back to child model default with a reason rather than copying a pending label. |
| **Redaction and task cards are heuristic.** Regex and line filters remove common code/secret/log shapes, not all possible sensitive encodings. | Do not put secrets into prompts expecting perfect scrubbing. A fixed external judge receives redacted summaries on that external provider. Cards are approximate memory-only hints, not authoritative task state. |
| **Budget and cache persistence have bounds.** Ledger keeps at most 2,048 completed task records by default; ledger-less resolver caches are smaller; `pending` claims never expire. | Infinite-history replay protection is not promised once records are evicted. Conversely, a crashed judge leaves a permanent `pending` slot for that logical `taskId` and future attempts fall back without re-judging. |
| **Ephemeral messaging and projections are not outboxes.** Steer queues, `slim_auto_feedback`, delivery receipts, progress snapshots, and live Auto task/request detail are memory-bound. | Restart, HMR loader teardown, or process exit does not guarantee delivery or replay of mid-run messages, does not prove that a child stopped or that a task settled, and does not let a new instance assume old ownership. Persisted Auto history holds only per-source/level decision aggregates for at most 1,024 sessions; overflow evicts the oldest last actual decision, an abrupt exit can lose the unflushed tail, and any coverage markers (whose names and shapes are not a contract) cannot restore it; the old detailed domain is never converted. `queued` and `delivered` never mean read or done; `unconfirmed` must never be treated as either success or permission to replay blindly. |
| **Scope and runtime write coordination are partial.** Only exact native `edit`/`write` `file_path` from active local `fixer`/`designer` is lease-guarded. | Shell, `apply_patch`, aliases, MCP, parent writes, and remote hosts can touch overlapping files without this guard denying them. `scopeAudit` does not prove what changed on disk. Host-level workspace isolation and explicit file partitioning remain best practice. |
| **Council is strict by design and can be expensive.** All selected seats must be admitted and reach verified terminal state. | One seat waiting past `admissionWaitMs` discards synthesis even if four other seats succeeded. Default three inherited seats plus an independent synthesizer on the same main model can make four substantial model runs with correlated viewpoints unless models are diversified. |
| **Council verification has hard limits.** Independent synthesizer checks cited text only and cannot run tests. Main-mode instructions cannot deterministically force every external model to verify every claim. | Code/test claims that no seat verified remain unverified unless main mode or user-authorized follow-up specialists actually test them. Counterexample tests verify handoff structure and permissions, not arbitrary model obedience. |
| **Token accounting is only as complete as host logs.** Missing logs, external execution, missing usage fields, and untraceable pre-feature Auto calls cannot be reconstructed from inference. Live Auto decision counts are bounded observations too; their `storage`, `history`, and `incomplete` warnings apply to live coverage, while persisted `auto.decisionSummary` contains only per-source/level aggregates for at most 1,024 sessions. | Headline total-token cards exclude Auto judge/card overhead. Auxiliary `unreported`/`pending` and session gaps must be read alongside token totals. Role attribution can become `derived` or `other` after cache eviction or for non-plugin child naming. |
| **Version-sensitive host coupling.** Relies on host services, prompt context APIs, lifecycle events, PTC registry shape, storage domain layouts, and public async session event readers. | `engines.dsh` declares compatibility through 0.6.x (`<0.7.0`); the actual verification recorded in this repository covers only `0.3.0-rc.4`, and 0.4/0.5/0.6 runtimes have not been proven by that record. Feature-detected fallbacks reduce capability or fail closed when seams are missing. |
| **Notice delivery is best effort, not terminal evidence.** A completion notice is attempted once for an accepted direct first spawn after verified settlement and closeout; ordinary continuations are not promised a plugin settlement notice, and running-child steer wording retains its existing host-run guidance. | Accepted render text states the best-effort/no-guarantee boundary and, when no notice arrives and the caller is ready to stop waiting, points to one read-only `slim_auto_task_status` check using the exact `taskId` from the receipt (not polling; `unreconciled` authorizes no re-dispatch or resume). A notice or its absence never settles a task or verifies workspace side effects. Unverified cancellation records send no notice and project as unreconciled/blocked while retaining `ledger: cancelled`. |

**Explicitly pending (P2), not current features.** Cross-instance HMR ownership handoff and reliably distinguishing a terminal whole-review outcome from a closing reply are P2 backlog items only. The implementation does not transfer old task ownership or locks to a new instance, does not treat reattachment as proof of an old child's state, and does not claim to classify a whole-review terminal result versus a closing reply. Any description of those capabilities is a future direction, and verification should continue to use exact task/child ids and verified terminal records.

## 14. Build, packaging, deployment, verification, and rollback

### Client artifact and package contents

Host modules are plain ESM JavaScript loaded directly. The browser half is a Classic script (`window.__ModuleLoader__.load`) exposing `./client` through the manifest and `dsh.client` metadata (`platform: 'web'` plus the required locale, settings UI, API remotes, and model-selection UI modules).

Pure, browser-safe settings-draft logic is maintained as an isolated source factory with no imports and embedded into the marked generated block of the Classic bundle. `npm run build:client` rewrites only that generated block; `node scripts/build-client.mjs --check` verifies byte equality without writing files and must pass after settings-draft edits.

The runtime bundle allowlist in `package.json` contains host entry glue, `client.js`, `lib/`, `cordis.patch.yml`, `LICENSE`, and `NOTICE`, plus the cross-linked Markdown guides (`README.md` included by npm convention and the explicit `DESIGN.md` / `README_en.md` entries). `upstream/`, tests, and development scripts are not part of the installed runtime package. Peer dependencies `@deepseek-ai/dsh-tools` and `@deepseek-ai/schemastery` are supplied by the host and must not be bundled as private duplicate copies.

The package is marked `private: true` and is not published to public npm. Local distribution uses either a directory link through the official plugin command or an offline tarball created with:

```sh
npm pack --offline --ignore-scripts
```

Official plugin management forwards to pnpm inside a target profile, links or unpacks the dependency, and adds the package to `dsh.profile.bundles` because `dsh.bundle.patch` is declared:

```sh
dsh plugin --profile <profile> add <path-to-checkout-or-tarball>
```

For an isolated DSH installation without a global `dsh` shim, invoke its CLI entry (`node <install-root>/node_modules/@deepseek-ai/dsh/lib/bin.js plugin --profile <profile> add ...`) with `DSH_HOME` set to that environment's data directory so the package cannot be written into a different desktop profile.

### Deployment verification and the running-GUI boundary

Editing source files in this repository does **not** update an already running Web profile unless that profile's dependency resolves to this checkout (direct link) or the package is explicitly upgraded in that profile. A tarball install copies package contents; rebuilding or editing the checkout later does not update the unpacked copy.

Activation sequence after install or upgrade:

1. Save global settings intentionally and verify the profile's bundle list and resolved dependency path/version.
2. Allow official HMR to reconcile changed linked files; if HMR reports `restart-required` or behavior is unchanged, restart the specific target DSH instance during an approved window.
3. Refresh the browser page so the Classic client module is fetched afresh; HMR of host code alone does not guarantee a browser tab has replaced loaded client closures.
4. Verify real surface and request evidence: settings section renders, session menu reads/writes expected session, an explicit test delegation produces a plugin `slim_auto_orchestrator` call and lifecycle/progress evidence, and Token view returns schema 2. Do not infer plugin state from an unauthenticated HTTP `401` (that is the expected unauthenticated connection response) or from source mtime.

Never deploy, restart, or swap linked code on a live GUI profile merely because tests pass. Keep a known-good package copy, profile metadata backup, and storage backup; run upgrades in an isolated profile first.

### Verification layers and commands

| Command | What it checks | What it does **not** prove |
| --- | --- | --- |
| `node scripts/build-client.mjs --check` | Generated client draft block matches source factory. | Runtime correctness of host features. |
| `npm test` | Full `node --test` unit suite (configuration snapshots, routing/effort rules, controller concurrency/manual takeover, dispatcher/ledger/registry, council, PTC policy, usage cursors/math/auxiliary storage, HTTP routes, client synthetic renderer, package boundaries). | Real DSH loader behavior unless host-gated cases run; deployed browser bundle. |
| `DSH_HOST_ROOT=<dsh-root> npm test` (or `F:/dsh` environment default where applicable) | Also enables host-gated unit tests such as real rc.4 JSON auxiliary usage persistence; real Schemastery schema test can use local module resolution or fallback host path. | Isolated full-host orchestration smoke. |
| `npm run test:regression` | Focused five-file regression subset (route selection, config snapshot/store, entry, subagent events). | Full suite. |
| `npm run test:perf` | Config store read count, invalidation, and normalization semantics. | Wall-clock latency or cost benchmark despite the script name. |
| `npm run test:host -- --require-host --host <dsh-root>` | Strict isolated real-host smoke: temporary `DSH_HOME`/profile, real Cordis loader ACTIVE state, local in-memory LLM adapters, real subagent lifecycle, config updates, Auto, council, PTC child surface (`read` actually executed), collaboration/ownership guards, native+PTC delegation entry diagnostics, two-child native file-conflict coordination, routes, and durable ledger across reopen. | External paid model behavior, provider latency/cost, or the running Web GUI. |
| `npm run test:host:migration -- --host <dsh-root>` | Separate isolated probe of legacy JSON single-layout refusal before migration, offline conversion, safe/canonical keys, restart persistence with zero new judge calls, unchanged original archive, and rollback restore into a separate root. | Migration of non-JSON backends or arbitrary schemas. |
| `npm run check` | Client check + unit suite + `run-host-test`. | Host verification when no host is configured: without `--require-host`, host smoke prints `SKIP` and exits 0. |

Strict host smoke rules:

- A configured host must contain `node_modules/@deepseek-ai/dsh` at exact version `0.3.0-rc.4` (and migration probe requires matching rc.4 storage-domain/json packages). Wrong version, invalid host root, explicit blank `--host`, smoke failure, or `--require-host` with no host exits non-zero.
- `DSH_HOST_ROOT` or `--host` (`--host` wins) selects the host. `--keep` preserves the isolated temporary profile for forensics; retained artifacts are local diagnostic material and should not be published as release bundles.
- Smoke tests use local in-memory model fixtures and make no external provider calls. Real provider/model tests require separate explicit user authorization and never reuse unapproved routes, accounts, or proxies.
- Manual browser probes for menus and observability are not part of `npm test` or host CI smoke and must not be pointed at a live GUI without explicit authorization. Client tests use a synthetic React-like renderer rather than a real browser layout engine.

### Upgrade and rollback principles

Before upgrading:

1. Back up target profile configuration (`package.json`, lockfile, `cordis.patch.yml`, bundle selections), plugin storage directories, and the known-good package artifact or commit. Keep a separate working profile or known-good profile untouched as fallback.
2. Never enable `dsh-auto-slim` alongside the legacy/conflicting plugins or token/auto-effort plugins it overlaps with. Prefer a clean isolated profile over converting a profile that has live upstream-plugin ledger formats.
3. Preserve existing global configuration and role assignments during upgrade; verify roles, efforts, judge settings, council seats, and session overrides after load. Configuration normalization migrates legacy specialist fallback slots but never writes settings during `apply`.
4. If legacy JSON single-layout task storage exists, perform offline migration only as specified in §7 with all writers stopped; never run the offline converter against a live profile.

Rollback procedure:

1. Stop new work and stop the target DSH instance (or disable the bundle in a controlled maintenance window). Do not delete the new task ledger tree to make rollback look clean.
2. Reinstall/relink the previous known-good package version (or disable/remove this package) and restore pre-upgrade global settings/profile metadata from backup if needed.
3. If the task ledger format was migrated from legacy JSON single layout and the old version requires the old format, restore the original single-layout snapshot into a **separate restored storage root** from the preserved pre-migration backup, verify record counts, and only then point the old profile at it. Do not overwrite a migrated tree in place and do not expect post-migration records to merge backward.
4. Restart the target instance, refresh the browser, and verify role models/efforts, delegation registration, council configuration, session switches, and Token reporting before declaring rollback complete.

## 15. Licensing and attribution summary

This project is MIT-licensed. It is an independent derivative of `dsh-opencode-slim` `1.1.5` (itself derived from `oh-my-opencode-slim` and `oh-my-opencode`) and is neither published nor endorsed by those upstream authors. Condensed role prompts and adapted configuration/delegation concepts retain MIT notices. `LICENSE` and `NOTICE` must accompany distributions, and the verbatim/reference upstream server modules must remain excluded from the runtime bundle.
