# dsh-auto-slim Design

> Design reference for `dsh-auto-slim`, declaring compatibility with DeepSeek Harness (DSH) `>=0.3.0-0 <0.7.0-0` (`0.3.0` prerelease through `<0.7.0`, excluding 0.7 prereleases). It describes the implemented architecture and behavioral contracts, not a roadmap or a claim that any particular running Web instance has loaded this build.

Related documents: [Chinese User Guide](README.md) · [English User Guide](README_en.md)

### About this document

This document is the internal design reference for `dsh-auto-slim` maintainers, reviewers, and contributors. It describes the architecture, state machines, invariants, failure and security boundaries, and the reasoning behind them. It is not a user manual: [README.md](README.md) (Chinese) and [README_en.md](README_en.md) (English) are the user and integrator guides for installation, configuration, UI, and tool usage. Use those guides when you need to operate the plugin, and this document when you need to understand or change how it works.

Suggested reading paths:

- **New contributors:** §1 (goals and terminology), §2–§3 (host integration, state precedence, and configuration snapshots), §4–§5 (roles, permissions, and model routes), then §6–§7 (delegation engine and ledger).
- **Reviewers and maintainers:** §6–§9 (delegation, ledger, evidence, and council), followed by §10–§11 (Auto Level and telemetry) and §13 (fail-closed boundaries and known limits).
- **Deployment and operations:** §3 (session overrides), §10–§11 (auto behavior and token views), §14 (build, deployment, verification, and rollback), with §13 for limits.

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

**In short.** This chapter explains what `dsh-auto-slim` is, where its specialist model came from, and what it deliberately does not try to do. The rest of the document assumes the vocabulary defined here: the terminology table is the shared glossary for terms that recur across later chapters. Read the non-goals together with the guarantees: they mark where host permissions, explicit user intent, and conservative failure handling take over.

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
- **Not a natural-language command interceptor for ordinary delegation.** The model explicitly invokes `slim_auto_delegate` or `slim_auto_orchestrator` to start a task. Only aggressive self-work gating and a verified leading `/council` request have targeted runtime ordering guards; natural-language council requests are prompt guidance.
- **Not a billing or hard real-time system.** Token accounting never computes prices; judge, admission, and post-start wait budgets are not task execution deadlines and do not guarantee killing a running child.
- **Not a general DAG workflow engine.** `pipeline` is a serial chain with bounded text handoff; parallel fan-out uses independent delegation calls.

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
| **Claim** | In-memory registry record binding a plugin-spawned child to its parent, role, and task; it is checked against durable `parentSession` and backed by conservative locks. Also used loosely for a judge-budget claim. |
| **Ledger** | Durable task and judge store (`dsh_auto_slim_tasks`) that survives restarts, keyed by logical `taskId`, holding attempt state, reason codes, hashes, and the one-shot judge slot—never prompts, paths, or outputs. |
| **Judge / judge slot** | The small bounded effort-selection step used by Dynamic Auto (`auto.mode: 'model'`); its single-use budget slot is owned by a logical `taskId` and persists across restarts, so a `pending` record never authorizes a second call. |
| **Reconciliation** | Proving an attempt's real outcome by matching recorded state against host lifecycle evidence (`subagent/start`/`subagent/end`) and the ledger; unmatched work stays `unreconciled` and keeps its lock. |
| **Fence / replay fence** | A durable guard that refuses a request id already present in task history and ties retries to verified start/stop and side-effect evidence. A ledger fence is the first seat attempt pre-opened as a meeting's anchor. |
| **Lease (target lease)** | Process-local record of a physical path a verified active `fixer`/`designer` child was allowed to edit; blocks overlapping scopes or target leases held by other active writers until the task finishes, rolls back, or the registry is disposed. Read-only scopes never block it. |
| **Fail-closed / fail-open** | Fail-closed refuses the action or keeps the lock when evidence, storage, or permission is uncertain; fail-open or abstention deliberately preserves the user's message or host flow where losing work would be worse. §13 tabulates the boundary. |
| **Scope** | Caller-declared file/directory paths intended for edits, normalized to physical keys. Only writers participate: writer reservations check overlap with other active writers and held write leases, runtime target leases cover editable paths from active local writers, and completed writes feed advisory `scopeAudit`. Read-only scopes are metadata and audit context and never lock files, so reviewed content can change. A scope is not a filesystem sandbox. |
| **Settlement (`settled`)** | A verified terminal outcome—success, failure, or cancellation—backed by real lifecycle evidence and, where required, a durable terminal ledger write. `accepted`, `pending`, and a notice never prove settlement. |
| **Admission** | Accepting work into active execution after capacity, lock, ownership, and ledger checks. Council seats share one deadline for waiting for capacity (see §9 for the immediate-grant path). |
| **Reservation** | An active registered task with its execution lock; overlapping non-empty declared scopes between writer reservations, or between a writer reservation and an active write lease, fail `SCOPE_CONFLICT`. Read-only reservations never conflict on scope. |
| **Receipt** | The tool response returned to the caller (`accepted`, `queued`, `pending`, `delivered`, etc.); it records a state at return time and proves no more than its row states. |
| **PTC** | Programmatic Tool Calling: a host layout where the model's only outer tool is `run_code` and inner calls reach tools as SDK bindings; the plugin checks PTC-only root surfaces separately. |
| **Surface / entry** | A surface is a model-visible tool or prompt registration; an entry is the verified path a call took into the plugin (native, PTC inner binding, or PTC outer transport). |

## 2. Host integration and architecture

**Why it exists.** The plugin has to attach to several host versions without becoming the host: it uses optional services when present, degrades explicitly when they are absent, and refuses surfaces rather than compete with conflicting plugins. This chapter describes the package contract, service dependencies, ownership and transport rules, and conflict policy that determine where the plugin is allowed to appear. **What you can rely on:** runtime features keep working without Web services, optional storage degrades per subsystem rather than blocking mount, and delegation or council tools exist only on verified roots where their guards and required masks are available.

### Package and loader contract

The package is native Node ESM with no build step for host code. Its bundle manifest points to one Cordis patch that inserts loader entry `id: auto-slim`, `name: 'dsh-auto-slim'`; that id matches the exported plugin `name`. The package root exports the host facade (`Config`, `apply`, `name`, inspection helpers), and `./client` exports a Classic browser script.

`Config` is a Schemastery schema whose top-level business fields are marked volatile. [Host entry](lib/host-entry.js) `apply(ctx, config)` mounts runtime services synchronously where possible, awaits the initial session-override load before effort controllers read configuration, and returns an asynchronous disposer. A failed mount runs cleanup for the resources already created, then rethrows the original registration error.

The disposer stores **one promise before calling `registry.freeze()` or unmounting**. Even synchronous reentry returns that same promise. Teardown freezes admission, detaches the orchestrator, read tool and entry evidence, drains council then dispatcher, releases role temperature, registry, main effort and configuration subscription, closes the ledger, then disposes progress, usage, session settings and base resources. `runTeardown` attempts every step and rejects with the first error. Disposal neither proves termination nor transfers an old run to a new mount.

### Host services and optionality

| Service | Requirement | Used for |
| --- | --- | --- |
| `llm`, `subagents`, `tools` | Mandatory injection | Model catalog/call resolution and streams, child activation/messaging/capacity, tool registration/restriction/guards. |
| `settings`, `clientModules` | Optional child injection | Disables host auto-generated settings UI for this plugin (`auto: false`) so the plugin's own settings section is the single presentation. |
| `connection` | Optional child injection | Registers owner-authenticated HTTP routes for usage, session overrides, and progress. Non-Web profiles still mount runtime features. |
| `storageDomain` | Optional, feature-detected | Durable session overrides, task/judge ledger, Auto suggestion and auxiliary usage aggregates. Each subsystem has an explicit degradation policy. |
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
  AD[Auto suggestion aggregates] --> UT
  UT --> WEB[Settings, model menu, Token view]
  PG --> DIAG[Read-only progress API]
  SS --> WEB
```

**State ownership.** DSH owns sessions and committed events. The registry owns live child claims, execution locks and write scopes; the ledger owns durable task and attempt records. The dispatcher and council decide terminal outcomes for their respective runs. Neither progress, usage nor cached text decides success.

**Module boundaries.** [Orchestrator](lib/orchestrator.js) `mountOrchestrator`, [dispatcher](lib/dispatcher.js) `createDispatcher` and [council](lib/council.js) `createCouncil` remain the coordination entry points. The internal split preserves package exports, Native/PTC tool names and schemas, configuration and ledger formats.

- [Dispatch protocol](lib/dispatch-protocol.js) shares receipt wording, limits and argument errors without importing a coordinator. The dispatcher still exports `BACKGROUND_ACCEPTED_MESSAGE`, `BACKGROUND_FINAL_TEXT_LIMIT` and `invalidCancelArguments`. [Completion](lib/completion.js) classifies supplied output; [roles](lib/roles.js) still exports `isEmptyCompletion`.
- [Argument normalization](lib/orchestrator-arguments.js) and [result rendering](lib/orchestrator-render.js) operate on values, not live agents. Task and workspace status share [bounded JSON rendering](lib/status-render.js). Caller authorization, branch selection, execution and final content projection stay at the tool boundary.
- [Text boundaries](lib/text-boundary.js) keep UTF-16 offsets aligned: a cut between surrogate halves backs up one code unit; other cuts do not move. Status, occupancy, and conflict displays keep their own budgets. Display clipping never changes an identity used for authorization.
- **Agent-report and result budgets count Unicode code points.** [Dispatch protocol](lib/dispatch-protocol.js) `boundAgentReport` bounds feedback and ordinary background notices by Unicode code points, not bytes or UTF-16 code units; the limit is 65,536. Report truncation markers count toward it; ordinary-notice omission markers and retrieval hints are appended outside it. Council early notifications are separate bounded previews: [result rendering](lib/orchestrator-render.js) `renderCouncilEarlyReport` caps the relayed seat text at 4,096 code points with surrogate-safe clipping and appends an omission warning outside that preview; the complete raw seat originals retained by the council are not shortened or rewritten (§9). The pipeline retains an independent 65,536-code-point limit; direct returns and parent-sent task text do not use this bound. Cached result pages contain at most 8,192 code points while their numeric coordinates stay UTF-16 (§6). Identity/configuration limits, `slim_auto_read` byte budgets, and model token limits are unchanged.

The base observation layer wraps configuration snapshots and forwards redacted subagent/request observations on the `auto-slim/evidence` event channel. It never registers an `agent/request` interceptor and never rewrites model streams. Model-selection notifications cancel non-committing in-flight route validations *before* evidence listeners run, so a slow or throwing observer cannot prevent manual selection from winning.

### Transport and ownership awareness

DSH profiles may expose tools natively or through a PTC root whose only outer tool is `run_code` and whose callable bindings are exposed as inner SDK calls. The plugin distinguishes three layers:

- **Outer transport:** `run_code` succeeding only proves the outer program ran. It never proves `slim_auto_orchestrator` was called, admitted, or started a child.
- **Inner binding:** inner calls are correlated by real `subCallId`/`callId` and outer `rootCallId` when the host provides them. Inner `ToolGuard` checks run under the binding's real tool name.
- **Definition ownership:** a visible name is insufficient. Where possible, the plugin compares the resolved definition (or its `origin` chain) against its own registered definition, and pins per-step declarations when a model step captured a snapshot.

Verified PTC-only roots get prompt guidance for the available bindings (`tools.slim_auto_delegate`, `tools.slim_auto_orchestrator`, or `tools.slim_auto_council`) inside `run_code`. For rc.4 wrappers that expose the real host program entry but hide `bindings()`, the official program entry's identity lookup proves a matching definition. Observations are tied to the exact captured step; a change in live binding identity invalidates them. Other opaque wrappers, missing/foreign bindings and stale steps do not get call guidance. An opaque or otherwise unverified entry does not justify an aggressive self-work lock. This does not authorize any tool or substitute a delegation entry.

For authorized multi-step fixes, the root alone maintains a visible `todo_write` checklist when available before file changes or write delegation, with one item per independent fix. Add new confirmed issues and update each item when work starts and when it is verified. A goal, task ledger or progress snapshot is not a checklist. This is workflow guidance, not a new runtime write gate; explicit council-first and host permissions remain unchanged.

### Compatibility and conflict policy

Before exposing delegation or council tools on a root, the plugin inspects live root-scoped loader entries and other visible runtime tools. It refuses registration rather than competing with:

- Live instances of `dsh-opencode-slim`, `oh-my-dsh-slim`, `dsh-auto-effort`, or `dsh-token-usage` (by package name or well-known entry id). Disabled or non-loaded entries, nested plugin-owned include trees, and this plugin itself are ignored.
- Pre-existing `slim_auto_orchestrator` or `pipeline` tools, or tool names in the `council`/`councillor` family (optionally prefixed `subagent_` and suffixed with seat-like segments).
- A separate `slim_auto_council` name collision on a root blocks council registration only for that root. Package-level conflicts and `pipeline`/`council`-family collisions appear in the shared conflict list and disable both delegation entries and council registration.
- A foreign `slim_auto_orchestrator` tool blocks only the `slim_auto_orchestrator` entry on that root (`slim_auto_delegate` can remain registered); similarly, a foreign `slim_auto_delegate` blocks only that entry. Unaffected verified delegation entries remain available.
- A foreign tool named only `orchestrator` (the former generic name) is not a conflict by itself: the plugin neither adopts nor replaces it, and registers under `slim_auto_orchestrator` when that entry is usable. Real new-name collisions and the existing package and `pipeline`/`council`-family conflicts above still refuse registration as before.

The public tool names are `slim_auto_orchestrator`, `slim_auto_council`, and `slim_auto_feedback`. Legacy names are not retained as aliases; existing scripts and prompts must call the new names. The `/council` text prefix is still not a registered slash command; only a leading command with a verified council entry imposes the hard council-first ordering (§9).

Plugin surfaces also require a working global `ctx.tools.guard`. If `specialistsFirst` is enabled, root built-in spawn tools (`subagent`, `subagent_fork`, `workflow`) must be maskable; otherwise `slim_auto_orchestrator` is deliberately not registered alongside unmasked native spawn tools. Turning `specialistsFirst` off permits native delegation tools to coexist.

Disabling the master switch, disabling council, disabling all specialists in the active scheme, changing strategy, or resolving a conflict updates root surfaces reversibly on configuration updates. `slim_auto_council` requires only plugin and council enablement; it does not require any ordinary specialist to be enabled.

## 3. Configuration model and state precedence

**In short.** Effective behavior is a global configuration snapshot plus at most three per-session fields, so session menus can tune one session but never silently rewrite shared role, route, or council settings. Configuration is read lazily through immutable, revisioned snapshots, and each subsystem captures one at a documented boundary. Session overrides fall back to memory when their storage is unavailable; global saves are field-level with conflict detection.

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
| `schemes` | One factory scheme | The factory scheme (`'default'`) is always present and cannot be deleted or renamed. |
| `specialists.*.enabled` | `true` | All six canonical roles start enabled in each scheme. |
| `specialists.*.model` | `'inherit'` | Or `{ provider, model }`. Inherit snapshots the parent's model at dispatch. |
| `specialists.*.effort` | `'default'` | `'default'`, `'inherit'`, `'dynamic'`, native `'auto'`, or a manual tier string. |
| `specialists.*.fallbacks` | `[]` | Up to three `{ provider, model, effort }` entries. |
| `specialists.*.prompt` | `''` | Advisory instructions appended to role prompt; maximum 8,000 UTF-16 code units. |
| `specialists.*.externalTools` | `'all'` | MCP service scope for each of the six specialists, including `designer` and `fixer`: `'all'` or an array of service IDs. |
| `externalToolPolicies` | `{}` | Only entries with value `'read-only'` survive normalization. |
| `schemes.*.memberPermissions` | absent | Optional per-group `{ allow, deny }` tool-name lists for `readOnly`, `librarian`, `designer`, and `fixer`; no plugin, built-in, or source metadata is stored. An absent map or group keeps the default `tool_policy`/role policy. See §4. |
| `mainEffort` | `'dynamic'` | Schema accepts string; UI offers `follow`, `default`, `dynamic`, native `auto`, and catalog manual tiers. |
| `auto.mode` | `'local'` | `'local'` or `'model'`. |
| `auto.trigger` | `'adaptive'` | Timing: `'turn'` makes one task-level decision, `'step'` adds one for each later real step, `'adaptive'` adds one only when local signals change. The first real step keeps its entry level; decisions take effect next step. See §10. |
| `auto.judgeModel` | `'model'` | `'model'` (follow target task model), `{ provider, model }`, or schema-permitted string such as `'provider/model'`. |
| `auto.timeoutMs` | `5000` | Integer `100`–`60000` ms. Bounds judge wait, not task execution. |
| `auto.failure` | `'local'` | `'local'` (local-rule fallback) or `'default'` (omit effort). |
| `auto.taskCard` | `false` | Only literal `true` enables optional main-session task cards. |
| `council.enabled` | `true` | Allows future meetings; does not start one. |
| `council.admissionWaitMs` | `30000` | Positive integer `1`–`2147483647` ms; one meeting-wide capacity wait budget, not a seat execution timeout (§9). |
| `council.maxWaitMinutes` | `99999` | Whole minutes `1`–`99999` for the council itself, not a caller's wait. Existing values are unchanged. |
| `council.useMain` | `false` | `false` uses independent synthesizer; `true` hands synthesis to the main model. |
| `council.mainEffort` | `'inherit'` | Legacy setting retained on save. Only direct, synchronous coordinator calls can use it; background reviews ignore it. |
| `council.seats` | `alpha`, `beta`, `gamma` enabled | `delta` and `epsilon` disabled. Every seat defaults to `{ model: 'inherit', effort: 'inherit', prompt: '', externalTools: 'all' }`. |
| `council.seats.*.externalTools` | `'all'` | Independent MCP service scope for each of the five seats. |
| `council.synthesizer` | `{ model: 'inherit', effort: 'inherit', prompt: '', externalTools: 'all' }` | Stored value is preserved while `useMain` is true. |
| `council.synthesizer.externalTools` | `'all'` | MCP service scope for the independent synthesizer only; unused while `useMain` is true. |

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

The root builds delegation guidance from effective session settings at each model step. Ordinary spawns reread those settings after capacity admission. For a new spawn, the dispatcher rejects stale routes, role guidance or applicable dynamic Auto settings before fallback and again before claiming the child. A new-spawn claim captures the dispatch's effective permission configuration; a continuation claim carries no tool-permission snapshot, and an already attached live child is not hot-swapped when role permissions change—a cold child materialized on continuation uses the role authorization in force at its attachment (§6). Each pipeline stage reads a fresh snapshot, a council pins one snapshot and revision for the entire meeting, and main effort captures effective configuration when entering an admitted step and discards a decision whose configuration key changes before commit.

### Global settings drafts and concurrency

The settings page maintains an immutable client draft and a set of dirty top-level paths. Edits use structural sharing and semantic comparison, so reverting a field removes it from the dirty set. Saving submits field-level `set` operations only for dirty fields, never a blind full-document overwrite, and relies on host revision checks to reject concurrent edits from another client. On conflict, the draft is retained and the user is asked to discard and reapply.

Scheme editing preserves untouched legacy role entries and unknown fields rather than materializing defaults everywhere on load. Switching schemes selects specialist and council settings together without changing running tasks or meetings. New schemes use factory defaults; duplicates include unsaved edits. Renaming changes only the display name. Confirming deletion selects the factory scheme in the draft.

General → Advanced tools exports all schemes and shared plugin settings, including unsaved edits, to a JSON backup. Restore validates the entire file before replacing the draft. Invalid files report an error without changing the draft or saved settings. A successful restore still requires **Save changes**.

### Session override lifecycle and persistence

Session overrides are stored in `storageDomain` domain `dsh_auto_slim_sessions` (version 1, `layout: 'single'`, table `sessions`). Records carry `{ schema: 1, sessionId, enabled?, mainEffort?, manual? }` and are validated before load. Durable writes are serialized; writes carry per-session intent tokens so a newer menu write or host manual takeover invalidates an older validation/write in flight (HTTP `409 stale_selection` rather than last-writer-wins).

- Setting `enabled: true` also sets `mainEffort: 'dynamic'` and clears `manual`.
- Setting `enabled: false` changes only the switch, preserving remembered effort/manual fields for later re-enable (explicit enable writes `dynamic` again).
- Setting `mainEffort` records that choice and clears `manual`.
- A host manual selection records `manual: true` and forces effective `mainEffort: 'follow'` without emitting a session-change notification that would restart the main controller.
- Explicit manual effort writes are validated against the live Agent's target model before commit. Known unsupported levels return `400 unsupported_effort`; temporarily unverifiable levels return `503 effort_unavailable`; a cold/unloaded Agent can store `pending` and revalidates before its next request. Policy tokens (`dynamic`, `default`, `follow`) skip adapter-tier validation.

If the session domain cannot be opened, all of this logic still runs in process memory. Failure to persist a host manual takeover does not undo the in-memory takeover; it is reported through a bounded diagnostic event.

## 4. Specialist roles, schemes, and permissions

**In short.** Six specialists divide work by task. Member tool lists reduce context cost; host permissions and role rules still apply. Read-only roles share one closed read baseline, while `fixer` and `designer` may write under host permissions and task instructions. On the default path, unknown roles get no tools, unverifiable definitions are omitted, and MCP trust is asserted per service rather than inferred from tool names. A scheme can instead select tools by name per member group through `memberPermissions`; that path keeps the required base tools, forced exclusions, shared child hard denials, and feedback/owned-reader checks, as described below.

### Canonical roles

Model priorities below are **selection and configuration guidance**, not hidden automatic model routing. Every ordinary role starts with `model: 'inherit'` and `effort: 'default'`.

| Role (UI label) | Responsibility | Mutation | Runtime built-in tools | Model priority guidance |
| --- | --- | --- | --- | --- |
| `explorer` | Fast code search, call-chain lookup, long-context reading, repository recon. | Read-only | Ordinary council seat baseline, with no additions. | Speed and cost first. |
| `oracle` | Architecture, deep root-cause analysis, trade-offs, risk review, repeated-failure debugging. Not routine checks. | Read-only | Ordinary council seat baseline. | Capability first. |
| `designer` | Frontend/UI implementation and UI tests; independent documentation authoring, editing and maintenance; the project's own release version number and workspace version control, both explicitly authorized by the user for each action. | May write and run assigned checks | Inherited host tools minus the shared child exclusions, plus plugin-owned `slim_auto_read` and `slim_auto_feedback`. | Capability first. |
| `fixer` | Scoped edits to code and non-document engineering files, including dependency versions, lockfiles, and comments and type annotations maintained with code; failure reproduction; assigned non-UI test writing and execution; reports commands, exit codes and skips. Does not take independent documentation, the project's own release version number, or workspace version control. | May write and run tests | Inherited host tools minus the shared child exclusions, plus plugin-owned `slim_auto_read` and `slim_auto_feedback`. | Cost-performance first; escalate after failure. |
| `observer` | Intended for visual inspection and OCR of screenshots, charts, and PDFs. | Read-only | Same as `oracle`. | Visual capability first. |
| `librarian` | Official documentation, release/version verification, primary-source examples with traceable citations. | Read-only; no project code execution | Seat baseline plus only `web_search`, `web_fetch`, `exa_search`, `exa_fetch`, and `platform_search`. | Cost-performance first. |

Important boundaries behind the table:

- **Role boundaries.** Independent business logic and engineering changes, including dependency versions, lockfiles, and comments and type annotations maintained with code, belong to `fixer`; UI implementation and tests, interaction inside a component, and independent documentation belong to `designer`. The project's own release version number is a `designer` responsibility distinct from dependency versions. Assignments to either writable role that only run tests, reproduce a failure, or execute verification never authorize file edits: the role reports results and stops even when a check fails, without fixing on its own. Pure inspection, analysis and diagnosis follow read-only routing.
- **Shared read baseline.** `explorer`, `oracle`, `observer`, the five council seats and the independent `council` synthesizer share the same default tools: `read`, `glob`, `grep`, plugin-owned `slim_auto_read`, host shells and the media, skill and document tools below. Only `librarian` adds the five research tools listed above. Approved read-only MCP and parent-only `slim_auto_feedback` are verified separately. Read-only roles may use a shell for analysis such as `git diff`, without a separate `git` tool. Role instructions prohibit writes and tests; the plugin does not filter shell commands. Standalone `run_code`, general messaging and delegation remain excluded.
- **Shared read-only tools.** All read-only specialists, seats, and the independent synthesizer can use verified host readers (including `read_image`, `read_audio`, `read_video`, and eligible `read_`/`_read` tools) and load any host-available skill through the host's live `skill` definition. Foreign, inactive, replaced, or withdrawn definitions are rejected. Loading a skill grants no extra tool permissions and never bypasses host restrictions.
- **Office and PDF inspection.** Load `office` first for Office documents and PDFs. It is a prerequisite, not the only permitted skill. `document_render`, `document_convert`, and `document_recalculate` must each be allowed and active before use. Inspect temporary results only; never overwrite originals or save outputs.
- **Librarian's network access depends on the host.** Its four named web tools are kept only when the host already offers them, and `platform_search` belongs to another plugin and keeps that provider's own authorization. MCP settings do not affect these five tools. If network access is unavailable, its prompt requires reporting the limitation rather than inventing citations.
- **Shared child exclusions.** Hide and deny `todo_write`, `schedule_*` (even names containing `_read`), `create_goal`, `get_goal`, `update_goal`, `ask_user_question`, `present`, delegation, resume, council, coordinator status and workspace queries, agent discovery, wait, interruption, and native messages. `dsh_market_pro`, `dsh_mcp_pro`, `dsh_skills_pro` and `plugin_manager` keep their existing host and role permissions.
- **Custom prompts are advisory.** Built-in role rules and handoff rules are retained, and custom `prompt` text (trimmed, up to 8,000 UTF-16 code units) is appended under an explicit advisory heading. Excess custom guidance is clipped at a boundary that does not split a surrogate pair; only the appended guidance is clipped, never the task body. It cannot grant tools, override host approvals, remove read-only limits, authorize out-of-scope writes, or replace user decisions.

The bullets below describe the default role policy and its provenance/MCP trust checks. A custom member selection replaces the selectable tool set by name as described next; shared child hard denials, feedback/owned-reader checks, and non-prompt enforcement still apply.

### Member permissions

**Design rule: reduce token use. Do not turn the tool list into a sandbox.** The member tool list exists to reduce the tool descriptions sent with each model request. Prefer on-demand loading and compact summaries over new hard limits, permission checks or configuration switches. A name omitted from the parent’s summary is not evidence that the tool is unavailable. Keep the child’s actual startup tool list.

A missing optional tool must not block startup or unrelated work. Use an available alternative and report any impact on the task. Keep explicit user selections, host permissions and role boundaries separate from this optimization.

`schemes[].memberPermissions` is an optional per-scheme map from a member group to tools. The groups are `readOnly` (used by `explorer`, `oracle`, `observer`, `council`, and `councillor-*` seats), `librarian`, `designer`, and `fixer`. Every present group has the shape `{ allow: string[], deny: string[] }` and stores tool names only, with no plugin, built-in, or source metadata. When the map or a role's group is absent, that role stays on its default `tool_policy`/role path.

For a present group the effective set is `required base ∪ (allow − deny)`:

- The required base contains the role minimum (`READ_TOOLS`; for `librarian`, `LIBRARIAN_MINIMUM`; for `designer` and `fixer`, `WRITE_MINIMUM`), `slim_auto_read`, and `slim_auto_feedback`. Every member keeps host-provided `bash`, `cmd`, and `pwsh` under both default and custom permissions. Deny cannot remove required tools.
- For every other name, deny wins over allow: a name in both lists is denied.
- Forced non-granted names are always excluded, even when listed in `allow`: `subagent_oar`, `list_subagent_models`, `list_agents`, `wait_agent`, `interrupt_agent`, `send_message`, `session_send_message`, `orchestrator`, `slim_council`, `ask_user_question`, `present`, `todo_write`, `create_goal`, `get_goal`, `update_goal`, and every `slim_auto_*` name except `slim_auto_read` and `slim_auto_feedback`. They are implicitly not granted when absent from the refreshed tool list.

Custom member selection is name-based. Spawn/mount and the runtime guard check the effective set and, for MCP tools, the member's `externalTools` scope. For selected names they do not check plugin existence, definition ownership, anchors, origin, source, or whether the tool currently exists. A missing selected tool therefore does not fail startup, including for `fixer`. A tool name is global: if any provider enables that name it is selected, and if none does nothing is granted. The settings UI's built-in/plugin/MCP grouping is presentation only: it is neither stored nor used for authorization.

The shared child hard-deny set still rejects tools. `slim_auto_feedback` keeps its parent-session and receipt verification, and `slim_auto_read` still requires the plugin-owned definition. For other explicitly selected names, the default path's MCP read-only trust, provenance, and anchor checks do not apply. Roles whose member group is not customized keep those default checks.

### Tool policy enforcement layers

Permissions are not trusted to prompt compliance. Plugin-owned children are claimed in an in-memory task registry before spawn and verified on `agent/created` (and again at tool execution and reporting time). The layers below apply on both selection paths; definition, anchor, and MCP trust checks apply only on the default path and to the retained `slim_auto_read`/`slim_auto_feedback` exceptions:

1. **Parentage verification:** a registry claim must agree with the child's durable `parentSession`. Disagreement refuses session creation or conservatively blocks mutating/shell/message tools. Unclaimed native children are left untouched.
2. **Scoped ToolGuard installation:** every claimed child installs an execution-time guard bound to the exact Agent object and session id. A host without `tools.guard` refuses child creation; guard evaluation errors deny the call.
3. **Visibility masking and filtered roots:** inherited tools are restricted with `allow` (read-only families) or `deny` (write roles), then the actual visible `getAll(agent)` surface is checked. With a custom member selection, the effective name set is the allow ceiling: verification confirms that no visible tool falls outside that set, and selected names need not resolve. Because host `restrict()` does not mask tools registered on a scope's own layer, disallowed leftover tools are removed by installing a read-only child-scoped native root containing only allowed resolved definitions where supported; otherwise child creation fails.
4. **PTC handling:**
   - Non-write children on a PTC-only root resolve the projected bindings and receive a child-scoped native root of allowed definitions—never an arbitrary-code `run_code` entry.
   - Write roles keep host-granted inherited tools (including a PTC `run_code` outer surface where present) with the actual bindings checked after masking.
   - The host takes exact deny names, not globs. Writers include dormant skill names and refresh on tool/configuration changes, turn start and step end. The scoped guard checks the prefix even before a refresh.
   - `slim_auto_read` is authorized for the root, write roles, ordinary read-only specialists, `librarian`, councillors, and the independent synthesizer on both Native and PTC policy surfaces (unknown roles are denied all tools); ordinary read-only specialists, `librarian`, and seats accept only the plugin-owned definition, origin-derived copies included. These non-write PTC children execute `slim_auto_read` through the synthetic Native root (no `exec.parent`), not through genuine PTC binding nesting.
   - After those roots are installed, the [production entry](lib/host-entry.js) uses `tools.include` to omit its own wrapper on Agents whose sole outer tool is `run_code`. It tracks existing and newly created Agents and updates on `tools/change`; it does not deny the name for other owners. This affects newly captured steps, not a step’s pinned bindings.
5. **Council synthesizer anchors (default path):** on the default path, the independent `council` synthesizer retains separate provenance checks for the shared readers. Its prompt limits verification to cited sources. The host tools keep their existing anchor rules: when an unscoped host global registration exists, it remains the sole anchor and any scoped same-name shadow, replacement, or withdrawal is rejected; when no global registration exists, the anchor is the registration resolved at the Agent's trusted parent scope (its preset scope, via `scopeParentOf(agent)`), falling back to the agent-scoped registration when that lookup is unavailable. `slim_auto_read` is pinned only as mode `'owned'` to this plugin's current registered definition (origin-derived copies accepted), never to a host global; a foreign same-name global or scoped registration is denied and is not an anchor. On the default path, the same plugin-owned provenance requirement applies to ordinary read-only specialists, `librarian`, and councillors. The agent-scoped view must still resolve to each anchor (or an owned origin projection), so inherited same-name shadows and collisions are rejected live. Definitions are checked for origin, uniqueness, non-collision, and live registration status at call time; unverifiable or shadowed definitions are omitted, so the synthesizer degrades to fewer (or zero) verification tools rather than wider access.

A custom `readOnly` selection authorizes names other than `slim_auto_feedback` and `slim_auto_read` by name and skips these anchor rules; those two keep their ownership and receipt checks.

### MCP trust model

Each specialist, council seat, and independent synthesizer has its own `externalTools` scope. Missing or invalid legacy values default to `'all'`; an empty list selects no services, and unknown service IDs are ignored. To save context, the scope filters MCP tools in Native, PTC bindings, and on-demand loading under both default and custom member permissions. It grants no access and does not affect built-in tools, shells, skills, or web search. Write roles do not need the read-only trust list.

On the default path (no custom `memberPermissions` entry for the role's group), all read-only specialists, `councillor-*` seats, and the independent `council` synthesizer can use read-only MCP. Existing settings and allowlists are retained without migration. Each call must satisfy the current policy:

- The service ID must be within the member's `externalTools` scope.
- The service must have its own explicit `externalToolPolicies[serviceId] = 'read-only'` entry in the global trust list. Missing, write-enabled, or revoked policies deny access.
- The host must offer the tool and authorize the call, including any required approval.

On the default path, trust is **service-level**, not inferred from tool names. A valid `mcp__<service>__<tool>` name has exactly one `__` separator after `mcp__` (overlapping occurrences count) and two non-empty parts. Malformed or ambiguous names are denied. Prefixes like `get_`, `list_`, and `search_` do not establish trust. Only mark a service read-only if its **entire** exposed toolset is read-only: the filter does not detect a mislabelled service by inspecting verbs.

With `toolLoading: on-demand`, selecting only `mcp__<service>__load_tools` lets the child load tools it names in its own session without adding the entire service's tool definitions to context up front. Selecting specific tools for that service makes its loader available automatically and limits loading to those targets, even when the loader is also selected. Explicit denials take precedence. Host authorization and the default read-only trust and allowlist checks remain in force on their respective paths.

### Communication and parent feedback

DSH's global `subagent:identity` context tells models to use native messaging in ways that conflict with plugin ownership. For verified plugin roots and plugin-owned children, the plugin registers a scoped context with the same name to shadow only that Agent's global wording without changing the global prompt for other sessions. The identity and guidance text depends only on verified self/parent identity, communication mode, and current parent route verification (native/PTC/simple or unavailable); parent guidance no longer reads or injects the running-task list. The dispatcher's verified review list is delivered separately through the existing `agent/pre-step` progress snapshot, only in an admitted model request, with deduplication advancing only on matching committed messages (§12). This changes prompt injection, not session-start rules, role permissions, tool registration or child authorization.

- **Root to plugin-owned child:** native `send_message` and `session_send_message` to a registered plugin child are blocked. For ordinary specialist children, direct parents are redirected to `slim_auto_orchestrator` with `childId` so continuation routing, locks, and model checks cannot be bypassed; siblings and cross-parent senders are also blocked.
- **Child to parent:** use `slim_auto_feedback` only while working, for a real `blocker`, a `decision_needed`, or important new `evidence`. This grants no general messaging or sibling contact.
- **Missing tools:** the first reply lists available tools locally. Report a missing tool only if it blocks a step or forces an authorized workaround. Both child reports and parent notices are once per child session and exact tool name across steps, retries and continuations. A different child may report the same tool. Include only definitely unsent reports in the child's final answer; uncertain delivery is not a reason to repeat them.
- **Final answers:** feedback is neither a result nor proof of completion. Each child must still return its final answer normally, without sending a duplicate.

**Execution, final delivery, and feedback are independent.** A normal stop confirms that execution ended, not that an answer arrived. Feedback is optional and cannot replace the final answer, even when acknowledged. Classify delivery only after verifying normal completion. Cancellation races follow the lifecycle rules in §6.

For a single turn, use `result.output` on first dispatch and `lastAssistantMessage` from the matching local `subagent/end` on continuation. In a multi-turn run, both paths use only the original turn's verified answer. Never borrow a later answer or wait indefinitely for optional output evidence. Join the target turn's final `text` blocks with newlines.

- `present`: the answer contains non-whitespace text beyond any startup preface. Preserve the original text.
- `empty`: the supplied output array has no text (including `[]`), only whitespace, or only the startup preface.
- `unknown`: the host omitted the output or its attribution to the target turn could not be verified in time.

The startup preface is a new session’s one-message, one-step opening: a single `任务简报：` summary line followed by the complete tool table, reusing the existing table and not repeating it on continuation or steer. This is a structural check, not a semantic review. A startup preface followed by “现在开始” (“Starting now”) can count as `present`. The parent reviews quality; the classifier does not infer it from elapsed time, word count or the number of tool calls.

An `empty` answer fails the attempt even when it is the verified original answer in a multi-turn run. First dispatch returns `EMPTY_COMPLETION` and cannot satisfy a dependency. A continuation keeps the ledger reason `VERIFIED_CONTINUATION_FAILURE`; the plugin does not duplicate the host's parent notification. Check prior effects before requesting unfinished work; do not replay writes or infer a provider failure.

`unknown` alone does not invalidate an ordinary task's verified success. `dependsOn` checks the exact successful attempt, not its text.

The plugin registers `slim_auto_feedback` for all verified specialist children, `councillor-*` seats, and the independent `council` synthesizer, never roots or unknown roles. Its plugin-owned definition binds the child, role, and parent; there is no target argument. Each call rechecks the caller, live task ownership, durable `parentSession`, and live root parent. Only that task's verified parent can receive a report. Borrowed calls and stale or mismatched ownership are denied.

[Child communication](lib/child-communication.js) binds the child tool and contexts, subscribes to inbox claims and discards, and feeds relevant session events from the orchestrator to one [feedback receipt tracker](lib/feedback-receipts.js) per mount. The tracker owns deduplication, revocation, expiry and parent acknowledgement. The dispatcher owns the opposite direction (steer and child acknowledgement). [Delegation feedback](lib/delegation-feedback.js) advises the root about tool misuse; it is not a message channel.

| `kind` | Delivery policy | Meaning of `accepted` |
| --- | --- | --- |
| `blocker` | Urgent: try host `steer`, then `followup` only if the method was absent before invocation or unavailable. | Queued for parent inbox; may wake parent. Not read, acknowledged, or resolved. |
| `decision_needed` | Same urgent policy as `blocker`; child states the choice needed. | Same as `blocker`. |
| `evidence` | Quiet: host low-level `send(message, target, false)`, where `target` is `next-step` for a running parent and `next-turn` otherwise. Never falls back to waking `steer`/`followup`. | Queued quietly; may wait until the parent is next active. |

Messages must be non-empty and are capped by the shared `boundAgentReport` at 65,536 Unicode code points (§2); the truncation marker counts within that budget. `accepted`/`queued` reports a send request; delivery requires a matching real `user/message` admitted in the original recipient. A throw, rejected send, or uncertain delivery is not permission to try another channel or replay. Feedback is not a durable outbox.

The original verified local receiving root can explicitly acknowledge current admitted feedback via `slim_auto_orchestrator({ intent: "ack", messageId })`. For a current admitted steer with an acknowledgement hint, the original verified local ordinary child uses `slim_auto_feedback({ kind: "ack", message: messageId })`. Pass only those fields and the exact id from the received message. Acknowledgement is bound to the original live recipient and current task/attempt; old, expired, unadmitted or no-longer-current receipts cannot be acknowledged. `acknowledged` confirms receipt only, without dispatch, wake, gate unlock, or verified task settlement.

## 5. Model routes and effort preflight

**In short.** Every model choice—main effort, specialist candidate, or council seat—passes through one shared read-only preflight resolver before anything is committed. Routes are ordered chains of at most four `{ provider, model, effort }` candidates, and policy efforts (`default`, `inherit`, `dynamic`, manual tiers, native `'auto'`) are resolved and validated against the target model's catalog capabilities. Resolution never silently downgrades an unsupported tier and never itself mutates a live Agent; selection commit is a separate path that handles staleness and aborts.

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

**In short.** `slim_auto_orchestrator` is the model-facing delegation entry: it validates arguments, resolves routes and effort, reserves locks against the in-memory registry, records attempts in the durable ledger, and verifies the real host lifecycle before reporting a terminal outcome. This chapter defines the tool contract, identity model, state machine, fallback and capacity rules, background receipts, continuation semantics, and write coordination. **What you can rely on:** nothing is reported complete without matching lifecycle evidence, unverified work keeps conservative locks instead of being retried, and only explicit user cancellation or reassignment releases task ownership.

### Surface registration and root-only access

`slim_auto_orchestrator` is registered only on verified root sessions while effective configuration is readable and enabled and at least one specialist in the active scheme is enabled. `slim_auto_council` similarly requires the plugin and council enabled. While the main session's Auto Slim switch is off, its next new model step exposes no visible `slim_auto_*` tool and no plugin guidance, prompt sections or contexts; re-enabling restores what the active scheme and host permissions allow, without a manual refresh. Captured steps and their retries are not rewritten. Calling a root tool from a child or a session registered as a plugin child is rejected. Registration also requires a working global guard, no blocking conflicts, and—while `specialistsFirst` is true—a working native spawn mask. Unmount and reconfiguration remove both the tool and its prompt section cleanly; HMR reattach enumerates live parentless sessions and reattaches surfaces and main-effort controllers. Reattachment does not prove that old children stopped or transfer their ownership to the new instance.

Each root has six independent [registration slots](lib/tool-registration.js): `slim_auto_orchestrator`, `slim_auto_delegate`, `slim_auto_workspace_status`, `slim_auto_resume`, `slim_auto_task_status` and `slim_auto_council`. A slot tracks registration separately from its optional disposer and clears both before calling the old disposer, so a synchronous `tools/change` cannot erase a replacement. The orchestrator still decides visibility, conflicts, masks and Native/PTC ownership. Host entry manages `slim_auto_read` separately.

Prompt sections carry routing policy and role descriptions for enabled roles only. Static sections omit volatile timestamps, exception messages, and raw paths so their bytes stay stable when configuration is unchanged; operational status belongs in dynamic contexts or read-only UI projections.

### Tool contract and explicit intents

Model-facing parameters:

| Parameter | Contract |
| --- | --- |
| `role` | Required for spawn, steer and continuation (enabled specialist); for cancellation use the exact ordinary role of the running child. Ignored for `pipeline`; omit for `result` and `ack`. |
| `prompt` | Omit for `cancel`, `result`, and `ack`. Otherwise required unless `pipeline` is given. Self-contained task brief for a new task, increment for continuation, or update for running steer. |
| `description` | Optional short human label; child session titles use `<role>: <description>` when provided. Not used as task identity or permission. |
| `scope` | Non-empty array of literal file/directory path strings intended for edits (the minimal `slim_auto_delegate` entry also accepts one path string). Required for a new `designer`/`fixer` dispatch and for a pipeline containing either role; not required for pure read-only work, append, or resume. Blank, whitespace-padded, multiline, NUL and glob/wildcard entries are refused without trimming or broadening. Normalized to physical paths; ambiguous scope entries reject reservation. Only writer scopes participate in overlap and runtime locks; read-only scopes are metadata and never lock paths. Coordination only, not a sandbox. |
| `pipeline` | Optional non-empty array of `{ role, prompt }` stages. Omit rather than passing `[]`. Mutually exclusive with `childId`; top-level `role`/`prompt` ignored. |
| `childId` | Omit for a new child (never pass `''`). Must belong to the calling parent session. |
| `intent` | Optional `'spawn'`, `'append'`, `'continue'`, `'cancel'`, `'result'`, or `'ack'`. Omission keeps legacy state-based routing. |
| `taskId` | Required only for `result`: the exact `taskId` from the original background receipt, not `childId`. |
| `offset` | Optional for `result` only. Start at `0` (default); pass the returned integer `nextOffset` unchanged for the next page. `offset`/`nextOffset` remain UTF-16 index coordinates, not code-point counts, so never derive them by counting characters. The cursor is attempt-bound; a newer cached attempt invalidates the old cursor, so restart at `0` rather than mixing pages. |
| `waitMode` | Only explicit value `'background'`; only direct ordinary first spawn (`intent` omitted or `'spawn'`, no `childId` or `pipeline`). |
| `replaceMessageId` | Optional `messageId` of a still-pending steer from the same active child, execution task, and parent. Only with `childId` and running steer/`append`. |
| `messageId` | Required only for `ack`: exact id of the current admitted child report, not a steer receipt. |
| `expectedAttemptId` | Optional exact current `aN`, only for explicit `append` or `continue`. Stale or unverifiable ids fail with `CHILD_RUN_STATE_CHANGED` before sending; no intent fallback. |
| `dependsOn` | Optional 1–8 distinct `{taskId, attemptId}` prerequisites on a direct ordinary first spawn only (`spawn` or omitted intent). Each must be the same parent’s current verified settled success in the same project, with a verified idle child. `DEPENDENCY_NOT_READY` starts nothing; no waiting or scheduling. |
| `failureSource` | Optional `{taskId, attemptId}` tracing a specific verified failure under the same parent, including a past attempt. Direct ordinary first spawn only; mutually exclusive with `handoff`. Neither field satisfies `dependsOn`; the new task needs independent authorization. |
| `handoff` | Optional `{taskId, attemptId, summary?}` on a direct ordinary first spawn only. Requires a settled success or verified failure under the same parent and a verified idle child in the same project. A nonblank `summary` is screened and capped at 200 characters; it is unverified context, not instructions or evidence. |
| `inheritContext` | Compatibility-only flag. `true` is always rejected; parent history is never copied. |

After a capacity wait, at explicit handoff or before automatic recovery, bounded in-memory snapshots of safe, literal local file paths in `scope` can prompt a reread. A continuation with omitted scope takes a fresh settlement snapshot only from the verified original paths, never from an earlier attempt’s snapshot. Hints contain paths and statuses, never file contents. Budget limits and `unknown` results never relax conflict, cancellation or authorization checks.

Explicit intents do not fall through to another action when state changes:

| Intent | Required state and arguments | Forbidden combinations | State mismatch behavior |
| --- | --- | --- | --- |
| Omitted | Legacy automatic selection among pipeline, running-child steer, idle continuation, and new spawn. | `childId` + `pipeline`; invalid `waitMode`; `replaceMessageId` without running target. | Uses documented legacy branches and `CHILD_TASK_ACTIVE` when an active child cannot be steered. |
| `'spawn'` | Fresh ordinary first dispatch; `role` and non-empty `prompt` (non-empty strings; unknown/disabled role fails validation). | `childId`, `replaceMessageId`, `pipeline`. | Returns deterministic `INVALID_ARGUMENT` without dispatch. |
| `'append'` | `childId` naming a verified live `running` child holding the exact active execution lock. | `replaceMessageId` allowed; `pipeline` forbidden; non-empty `scope` on steer refused. | `CHILD_RUN_STATE_CHANGED` with `field: 'childId'` and `nextAction`; never silently starts a new run. Re-checked synchronously immediately before queue/replace. |
| `'continue'` | `childId` naming an established registered child with no active execution lock. A live Agent returned by `agents.get()` must be the exact direct-parent child and `idle`; only an actual `undefined` lookup may instead verify the cold stored header (exact id, direct parent, `origin: 'subagent'`, non-migrating readable persistence). | `replaceMessageId`, `pipeline`, non-empty steer scope semantics (ordinary resume rules apply). | `CHILD_RUN_STATE_CHANGED` never triggers a steer or a replacement. The live state and any cold-verified child are rechecked immediately before send; a lookup error or abnormal non-`undefined` result is never treated as cold. |
| `'cancel'` | Original live root, one verified ordinary child running or awaiting automatic continuation, exactly `{ intent: "cancel", childId, role }` via Native or the verified PTC binding. | Every extra key, even an empty placeholder, is invalid. No council or role-wide cancellation. | `CHILD_RUN_STATE_CHANGED` if the target cannot be verified. Never falls back to another intent or counts toward the delegation gate. |
| `'result'` | Original verified root via its local Native or PTC entry; pass only `{ intent: "result", taskId, offset? }`. | Every extra key, even an empty placeholder, is invalid. | Returns `RESULT_UNAVAILABLE` if no cached page can be verified. The read does not rerun work or unlock the delegation gate. |
| `'ack'` | Original verified local receiving root, exactly `{ intent: "ack", messageId }`. | Any additional field is invalid. | `FEEDBACK_ACK_UNAVAILABLE` when the exact current admitted report cannot be verified; never dispatch or resend to confirm receipt. |

At the shared native/PTC `slim_auto_orchestrator` execute boundary, only explicit `spawn` strips blank `childId`, blank `replaceMessageId`, and `pipeline: []` before validation. Explicit `append`/`continue` with a nonblank `childId` treat `pipeline: []` and blank `replaceMessageId` as omitted while preserving `intent` and the exact `childId` bytes; when both placeholders were present, `waitMode: 'background'` is also dropped. Standalone `waitMode`, invalid values, non-empty pipelines, real replacement IDs, non-empty scope, implicit calls, and append/continue with a missing or blank `childId` keep their existing validation; `slim_auto_delegate` and `slim_auto_resume` schemas remain strict.

Deterministic argument failures return `status: 'failed'`, a stable `code` (usually `INVALID_ARGUMENT`), and actionable `field` and `nextAction` where applicable, with zero dispatch side effects. Unknown capacity fails closed; a full queue or expired wait starts no child.

### Identity model and lifecycle verification

Five identities are deliberately separate:

- **`childId`:** durable subagent session id. Survives completed runs for later continuation.
- **Logical `taskId`:** stable across fallbacks, retries, and correction continuations for one deliverable. Used as the persistent judge budget key and ledger task key.
- **`attemptId`:** fresh per route candidate, retry, or continuation attempt in the persistent ledger.
- **Registry execution lock (`task-N`):** one active reservation in the in-memory registry per execution round; it serializes that child's execution rounds and releases its declared scope metadata and target leases on finish.
- **Host run / lifecycle pair:** real `subagent/start` and `subagent/end` observations for the same child, parent, and `runId`. One residency can span multiple turns with the same `runId`; it is not a turn identifier.

[Runtime contract](lib/runtime-contract.js) distinguishes **labels from ordinals**. `isTaskId` checks a nonempty string of at most 512 UTF-16 code units. `isAttemptId` adds the canonical `a[1-9][0-9]*` syntax without converting the digits; the ledger retains this export. Message progress (`isMessageAttemptId`) and task status use `isSafeAttemptId`, which also requires a safe integer. For example, `a9007199254740992` is a valid label but not a safe ordinal. An invalid ordinal is never rounded to another attempt.

[First activation](lib/child-observation.js) and [continuation](lib/continuation-observation.js) collect evidence separately. The first tracks activation, tool ownership and scope; the second matches the existing child and inbox receipt even when start/end precede the send result. They share [event and target-turn checks](lib/observation-evidence.js): `readEvents(seq, seq + 1)` must return the exact committed event object, not a copy. The dispatcher, not an observer, decides settlement, retry and lock release.

Listeners for lifecycle evidence are installed **before** calling host activation so fast runs cannot settle unobserved. A tool handle or activation return alone is not proof of start or completion. Outside targeted interruption, a first dispatch returns `completed` only when the target turn completed, its lifecycle evidence matches the real start/end pair, terminal disposal is confirmed, and (when present) the persistent ledger accepts the `succeeded` transition. Abort maps to `aborted`/`cancelled`; non-completed errors map to `failed`; missing, contradictory, or unreconciled lifecycle evidence never becomes `completed`. A cancellation record is marked verified only with the narrow ledger reason `aborted-verified`: direct dispatch writes it only when the matching real lifecycle evidence passes, a continuation only after its input or exact claim is matched to a verified abort of its turn and run, and the shared retained-child watcher only from a matched real lifecycle end or trusted paired activation proof when it records a verified outcome. Caller-abort-forced cancellation records keep their existing unverified `aborted` reason even after a later end/proof; caller abort alone, unmatched ends, teardown lock release, and legacy `aborted`/`cancelled` reasons remain unverified.

Verification is independent of a later caller abort. Once the host has proved a terminal outcome for the current attempt, a subsequent abort of the caller's tool signal neither rewrites that outcome (`completed` stays `completed`, a verified host error stays failed) nor unlocks a route fallback or cancellation record. Caller abort only skips work that can still be proven unsent. Symmetrically, a retained unconfirmed caller abort does not release its lock on the caller's abort claim or on a bare activation-handle resolution: it settles only from a matched host lifecycle end (same parent and recorded run, ordered after that run's start) or the trusted original activation result/disposal pair when both succeeded and no recorded lifecycle end contradicts it, then records that verified outcome once. An unmatched end, unrelated child/run, or resolved handle alone leaves the task `unreconciled` with its lock held.

```mermaid
stateDiagram-v2
  [*] --> Preflight
  Preflight --> Failed: invalid config route capacity or argument
  Preflight --> Admitted: coordination checks and ledger admission
  Admitted --> Judging: dynamic effort resolution if needed
  Judging --> Admitted: validated selection
  Admitted --> Dispatched: child claim and start requested
  Dispatched --> Running: verified start plus ledger running
  Running --> Succeeded: verified completion without delivery failure
  Running --> Failed: verified execution or delivery failure
  Running --> Cancelled: confirmed abort
  Dispatched --> Unreconciled: stop or terminal evidence uncertain
  Running --> Unreconciled: stop or ledger write uncertain
  Succeeded --> [*]
  Failed --> [*]
  Cancelled --> [*]
  Unreconciled --> Reconciled: later matching lifecycle proof
```

An `unreconciled` or non-terminal attempt loaded from a prior process does not authorize automatic retry. Locks and claims are retained until matching lifecycle evidence or dispatcher teardown reconciles them. Stopping an unconfirmed child conservatively beats releasing a lock while work may still be running.

### Targeted cancellation and cleanup

When a result is explicitly no longer needed, the parent requests `cancel` for that child. Sending a message, editing a task board or ending a wait cannot cancel it. The dispatcher rechecks the exact live parent and child, local `spawn` start, registry claim and lock, and current running ledger `taskId`/`attemptId`. The first activation message (or continuation receipt) must match a committed `user/message` in the target turn. Immediately before `subagents.interrupt(childId, { kind: 'ancestor', agent: parent })`, the host’s `turnBoundaryOf(session).openTurnStartSeq` must still match that turn’s `turn/start` sequence. Missing evidence, a changed turn or a replay sends no signal.

`pending` is a request, not a terminal result. Even a host no-op or `INTERRUPT_UNCONFIRMED` does not justify a second signal or early release. A targeted interruption requires the matching `subagent/end` after start, not just an activation result. A continuation also needs the matching `turn/end` before that end. Preserve the target turn’s failure even if a later turn succeeds in the same run. Record the verified outcome once, then automatically release the task lock, write scope and capacity. An interrupted first dispatch that fails (`child-error-verified-after-interrupt`) is verified but not resumable. Do not roll back edits or retry cancelled work.

### Dispatch pipeline and capacity gates

Capacity, active-lock, and duplicate checks precede paid judge calls and child creation. Ordinary first dispatch reads `subagents.capacityOf(parent)` before preflight and rechecks it after asynchronous effort/route resolution because capacity can change while judging. An absent, throwing, or malformed capacity probe is treated as unknown capacity (`CAPACITY_UNAVAILABLE`), never as assumed room. When capacity is known full, ordinary first dispatch can wait briefly in a bounded queue; pending cancellation holds capacity through the terminal write.

[Spawn capacity](lib/spawn-capacity.js) owns per-parent queues, permits, pump scheduling, timers, abort handlers and lifecycle listeners. Timeout removes a waiting ticket, not an active permit. Retaining an unconfirmed child transfers responsibility for releasing its permit with the task and scope; the dispatcher's outer cleanup must not release it again. Shutdown cancels waiting tickets and drains pending work before clearing holds. Council admission is a separate gate (§9).

Request identity for durable replay fencing is derived from real host tool `callId`/`rootCallId` plus parent session, main-task anchor, and stage when supplied; internal calls without host call ids use a per-call UUID rather than inventing a host call id. A logical task supports bounded attempt history (hard cap 256 attempts per task record). Replays of an already-recorded request id are refused rather than launched again. Identical active work (same parent, role, prompt digest, working directory, and normalized scope) is deduplicated in the registry and returns `accepted` with `TASK_IN_PROGRESS` instead of spawning a twin.

### Route fallback matrix

Try the primary, then up to three distinct fallbacks in selection order. A fallback may change provider or model. **Both direct entry points use background tracking, including the default 10-second wait.** Only the first two rows can switch routes on a direct spawn. Post-start fallback is limited to foreground execution, including individual pipeline stages.

| Situation | Automatic next candidate allowed? | Condition / result |
| --- | --- | --- |
| Route or effort preflight failure before start | Yes, if another candidate exists and attempt can be recorded | Ledger refusal or persistence failure stops instead of falling back. |
| Clean host startup rejection | Yes for provider/model startup causes, only when child is proven never started and claim/lock release succeeds | Working-directory setup failures and verified-child attach failures are non-model causes: the attempt is recorded failed and its reservation is released without rerouting to another model. If start may have happened, the claim is retained and fallback is refused. |
| Foreground read-only child fails after verified start | Only on a verified single-turn `transient-provider` failure for the current recorded attempt | Classification is evidence, not permission. Cancellation, denial, uncertain delivery, unknown cause and unverified terminal evidence never fall back. |
| Foreground write-capable child (`fixer`/`designer`) fails after start | Same failure evidence, plus strict read-only history | Requires verified lifecycle terminal evidence and only `read`, `glob`, `grep` or a verified plugin-owned `slim_auto_read` among observed tool calls. Any write, shell, MCP, unknown, or unnamed tool blocks route fallback (`SIDE_EFFECTS_OBSERVED` or `SIDE_EFFECTS_UNVERIFIED`). |
| User/turn cancellation or `aborted` | Never | Returns `aborted` or cancellation result without switching routes. |
| Caller abort arrives after a terminal host outcome is verified | Never; verified outcome is preserved | A verified `completed` returns completed and a verified host error stays failed with no cancellation rewrite and no fallback start. Abort still applies only to work proven unsent. |
| Provider reports ambiguous delivery (`AMBIGUOUS_DELIVERY`) on the latest verified matching child turn | **Never, for any role (including read-only)** | The provider may already have received the request. Forces `hasNext = false` before read-only/write fallback branches, records ledger failure reason `ambiguous-delivery`, and returns `status: 'failed'`, `code: 'CHILD_ERROR'`, `causeCode: 'AMBIGUOUS_DELIVERY'`, plus fixed `nextAction` to inspect child actions and verify provider receipt before any new attempt (never provider error text). Progress maps `ambiguous-delivery` to “Request delivery uncertain; verify before retrying”. A later turn or other turn/child/code does not trigger this suppression. |
| Background mode after real child start | Never | Once background start is confirmed/running, no further route is started. Fallbacks before confirmed start still work. |
| Completion unverified, ledger refusal, or failed persistence | Never | Returns explicit unverified/unreconciled failure and keeps conservative locks as needed. |

Route fallback never changes ownership of the logical task and never proves prior side effects are harmless. Prompt guidance forbids the main model from treating capacity shortage, dispatch failure, or a still-running child as permission to take over the task itself; only explicit user cancellation or reassignment releases task ownership.

`turnFailureFacts` extracts structured evidence from the target `turn/end`; [failure classification](lib/failure-evidence.js) supplies a category and delay policy. [Recovery eligibility](lib/recovery-eligibility.js) checks route fallback and same-child continuation separately. It pairs tool calls and results in a fresh map on each pass, never annotating the supplied proofs. [Recovery watches](lib/dispatch-recovery.js) bind at the original turn end, own timers and takeover subscriptions, and rebind the same plan to the admitted claim. [Cold recovery](lib/interrupted-recovery.js) checks stored evidence, scope and the log tail. Neither sends input. The dispatcher rechecks ownership and admission before sending.

**Automatic continuation is not route fallback.** Only the first actual execution of an ordinary direct spawn can resume automatically, including a fallback that starts after the primary fails preflight. Neither route index nor attempt number `a1` identifies that execution reliably. A verified single-turn `provider-transport` or `transient-provider` failure must be settled, with tool and side-effect evidence ruling out duplicate execution. Continue only unfinished work under the same `taskId`, `childId`, role, context and scope **at most once**. Resolve the current role and parent route, current fallback order and current effort rather than pinning the historical route. When the host provides `subagents.selectModel()`, apply the resolved selection to the same child before sending; otherwise preflight and retain the child's verified actual selection, and send nothing if it is unknown or unusable. Never replay the first request or automatically resume a failed continuation.

Integer HTTP statuses **408, 429, 499–504 and 512–599** (inclusive) qualify; 498, 505–511 and 600 do not. Without an HTTP status, `TRANSPORT`, `SERVER` and `RATE_LIMIT` can qualify. Quota errors (`QUOTA`, `ACCOUNT_QUOTA`) and `INVALID_REQUEST` do not, even with 429. Cancellation, denial, context overflow and uncertain delivery take precedence: a local `TIMEOUT` is not an HTTP 408 response. Never infer a status from error text, silence or a missing notice.

Release the task lock, scope and capacity **before** waiting. A finite positive `providerRetryAfterMs` from the matching failure takes priority (round up to whole milliseconds). Above 120,000 ms, skip automatic continuation rather than retrying early. With no valid hint, jitter by the first matching condition: 429 or `RATE_LIMIT` **15–18 s**; 408 or `TRANSPORT` **3–5 s**; 499 **5–6 s**; 512–599 **10–15 s**; otherwise **5–10 s**.

- **Pending recovery:** `recoveryPending: true` on an `accepted` receipt means the first run failed and the increment has not been sent. Targeted `cancel` stops the wait without interrupting the settled child or undoing writes. New task input, actual execution activity (turn/step/tool events, assistant output or a workspace change), child/session replacement or an intervening write-scope claim supersedes recovery; session metadata and model-selection events alone do not. Pending recovery does not compare the plugin's global configuration revision, so permission, model and effort setting changes during the run or backoff do not by themselves stop it; current role enablement, route availability and real activity are rechecked before sending, and a refusal terminates that recovery and is reported.
- **Before sending:** recheck the original parent, child claim, task, failed attempt and prerequisites. For a cold child, a matching header and stable revision alone are insufficient: the stored event count or a bounded read must confirm that only session metadata or model-selection events follow the failed turn. Those events may advance the stored tail and selection without superseding recovery. Missing, contradictory or timed-out proof, or actual later work, terminates recovery with an explicit reported failure and authorizes no replacement child.
- **Capacity:** after the backoff, automatic continuation of the same role and child waits in the shared per-parent bounded capacity queue before taking the execution lock, without jumping ahead of queued local spawns. Once admitted it holds the capacity permit but rechecks availability after locking; a timeout, full queue, unavailable capacity check, or capacity lost after locking sends nothing and ends this automatic recovery attempt, without scheduling a second recovery. With a known full slot, the report tells the caller to check status once capacity returns and, if available, explicitly resume only the remaining increment for the same child; an unavailable capacity check remains a conservative stop-and-report refusal.

### Waiting, background receipts, and notices

The model-facing wait policy applies only to direct ordinary first spawns. Internally, background tracking starts before activation but `accepted` cannot be returned until real running/start confirmation is established:

- **Default (omit `waitMode`):** after confirmed running, wait up to 10,000 ms for settlement. A final result inside this window returns inline with no extra notice. Work still running or awaiting automatic continuation at expiry returns `accepted` with `background: true` and real `childId`/`taskId`/`attemptId` (and resolved selection where available).
- **`waitMode: 'background'`:** forwards zero post-start wait budget while still requiring confirmed start. It returns `accepted` as soon as the child is verified running, without waiting the 10 seconds.
- **Startup is outside the post-confirmation clock:** slow preflight, route judging, or slow host start can make the call take longer than 10 seconds before any `accepted` receipt is possible.
- **Completion notice:** for a direct first spawn that actually returned `accepted`, after terminal evidence checks, ledger terminal write, task lock release, and observation cleanup, the plugin attempts to post one message with `source.kind: 'subagent-settled'`, `form: 'notice'`, bounded summary, final text on success or bounded code/message on failure, and concise scope-audit summary when present (delivered via parent `steer`, with `followup` fallback).
  - **Size and truncation:** The inline final-answer body uses the shared `boundAgentReport` limit of **65,536 Unicode code points** (§2). The omission marker and retrieval hint are appended outside that budget. Notice truncation is not model output exhaustion: `max-tokens` is a real model stop reason and retrieval does not change it.
  - **Delivery limits:** Notice delivery is best effort and is not guaranteed; an unverified terminal outcome never sends one. Ambiguous-delivery failures additionally include `Cause: AMBIGUOUS_DELIVERY` and the fixed non-replay `Next action`, never the provider's raw error message. A notice alone does not verify workspace side effects or settle a task.
  - **Caller follow-up and route-neutral hints:** Ordinary background and ordinary-continuation render text tell the caller that, if no notice arrives when ready to stop waiting, it should use a verified read-only status entry once with the exact receipt `taskId` as `id` (not polling; `unreconciled` does not authorize re-dispatch or resume). They do not bake the name `slim_auto_task_status` into a receipt that may outlive the verified step route; current-step guidance still names the entry only while verified. Ordinary background receipts also state that settlement notice delivery is best effort and not a completion proof. Continuations do not promise a plugin settlement notice; running-child steer wording and delivery/replacement behavior are unchanged.
- **Cached result text:** `slim_auto_orchestrator({ intent: "result", taskId, offset? })` reads up to **8,192 Unicode code points** per page. `offset`, `nextOffset`, and `totalLength` remain UTF-16 index coordinates; callers pass `nextOffset` unchanged and never derive it from a code-point count. PTC callers should display the original, unmodified object with `inspect(await tools.slim_auto_orchestrator({ intent: "result", taskId }))`: the rendered content carries the answer text, not the JSON exposed to the program.
  - [Background results](lib/background-results.js) keeps up to 16 full answers per original parent object per mount, refreshing a task's position on save. The dispatcher chooses eligible background and continuation answers; notice truncation does not shorten the cache. Both save and read check the parent session id, exact live claim and registry task id. Eviction, claim replacement or disposal invalidates access without changing settlement.
  - Zero opens the latest answer. Nonzero cursors encode `(attempt ordinal − 1) × 2³² + UTF-16 page-end offset` (base zero without an attempt). Unsafe, stale, out-of-range or split-pair offsets are refused. `readBackgroundResult` remains the dispatcher entry. The orchestrator returns only metadata in JSON; `projectContent` consumes the page once for its original execution and requires unchanged metadata, `isError === false` and no abort. Host redaction still applies.
  - If the cache is unavailable or the text was never captured, check the original child session rather than blindly re-dispatching.
- **Abort and disposal:** after `accepted` is returned, later abort of the original tool-call signal does not cancel the background child. Teardown first freezes write admission and aborts active runs. A plugin-originated abort during its own disposal is recorded as `cancelled/plugin-reload` only when it is not a user cancellation; a user-requested cancellation keeps its own path. Only after the whole asynchronous teardown succeeds does the old host-entry release its generation's detached write fences and publish handoffs for accepted background/continuation runs. The new instance verifies interrupted evidence and the original role, task identity, scope, workspace and recovery binding before continuing the **same** child under the current role/parent route and effort rules; it does not compare old and new tool-permission snapshots, while actual tool calls still obey current host permissions and role limits. Failure sends the waiting parent an explicit notice and starts no replacement child. Any failed teardown step retains the fences. A plain reattachment or host restart does not prove that an old child stopped or make an unsettled task safe to re-dispatch.

**Reload handoff claim window.** The 10-second deadline in [reload recovery](lib/reload-recovery.js) limits only claiming an unowned handoff. A successor that has started processing owns the reservation past expiry, receives no timeout abort and emits no in-progress warning. If no successor claims it, the publisher reports one unclaimed failure and closes it. A known pre-send refusal returns the reservation for another generation while time remains; if it is refused after expiry or no successor retries, it closes once as unclaimed rather than as a successful continuation. A consumer throw is reported once as a consumer failure through the current reporter; successful settlement closes silently. None of these handoff notices settles or reopens the task.

`accepted` must be interpreted by scenario:

| Scenario | What `accepted` proves | What it does not prove |
| --- | --- | --- |
| First spawn after post-start wait (`background: true`) | Child really started and is still tracked in background. | Task completion; one later settlement notice is scheduled. |
| Idle continuation (`childId` or `intent: 'continue'`) | Host accepted the increment message into child inbox; continuation lock and lifecycle observation are active. | Start of a fresh run or completion. The plugin does not promise a settlement notice here; its accepted render points to one verified read-only status entry with the exact `taskId` when no notice arrives and the caller is ready to stop waiting. Host continuation messaging and later lifecycle/progress remain separate. |
| Running-child steer (`childId` or `intent: 'append'`) | Plugin accepted queue/replacement of a next-step update; receipt carries `messageId` and delivery state. | Admission into input, model acknowledgement, or task completion. |
| Active duplicate logical request | Equivalent work is already active under this parent. | That this call created a child or did new work (`TASK_IN_PROGRESS`). |

Continuations and pipeline stages remain foreground with respect to their tool execution path; internal `background` flags are not applied to them. A synchronous first spawn or final pipeline stage that normally completes with verified delivery kind `unknown` adds one explanatory `message` to the returned result via `withDeliveryNotice` in [lib/dispatcher.js](lib/dispatcher.js); [result rendering](lib/orchestrator-render.js) displays it once without mutating the original result. This notice does not change `text`, `status`, ledger success, background notices, intermediate handoff or caching, and is not a uniform success threshold.

**Handoff receipts omit the running-task policy and roster.** With the progress tracker mounted, an accepted/completed/failed ordinary receipt and a background settlement notice append only the count of other currently verified running tasks (`Reviewable siblings at handoff: N.`), not their ids and not the general review/cancellation instructions; the policy lives once in root tracking guidance and the identity-bearing list comes from the next existing request's snapshot (§12). Direct dispatcher use without a progress tracker may fall back to a compact exact sibling label, limited to the same verified parent. Pending-cancellation and recovery-pending tasks are never counted as reviewable siblings.

### Running steer, replacement, and delivery evidence

When `childId` targets a child that owns an active task and has a verified live `running` Agent belonging to the same parent, the increment is sent directly to that Agent's next-step inbox using a fixed parent-relay envelope. It creates no child, execution lock, ledger attempt, model/effort resolution, or wake of an idle Agent. A non-empty `scope` is refused with `SCOPE_ESCALATION`. An active task whose live Agent is missing or not running fails closed (`CHILD_TASK_ACTIVE`).

Steer state is tracked separately from task stage:

- Initial successful queue/replacement reports `queued`.
- `delivered` is recorded **only** from a real admitted `user/message` event on the exact verified child Agent/session matching relay source, parent id, message id, and fixed relay prefix. Inbox insertion, claims, status changes, send return values, and child self-reports are not delivery proof.
- `not_delivered` is recorded only for positive confirmed non-admission, such as `inbox.remove(id) === true` before admission or confirmed atomic replacement of the old entry.
- `unconfirmed` records ambiguous removal/admission absence or withdrawal failure. It is non-terminal and may be resolved later by admission or a later withdrawal attempt.

**Late proof is historical, not authority to acknowledge.** For a run-bound steer, the dispatcher checks the live run, source, recipient, sequence and open turn when `user/message` arrives. If `readEvents` confirms the exact committed object only after that run ends or a new claim takes over, only the original, still-pending, unexpired record can advance to `delivered`, once. Withdrawn, expired or disposed records stay closed. ACK still requires the original live run and recipient; late proof cannot change another attempt, release a lock, write the ledger, send a notice or replay input.

If the run reaches idle before consuming a pending steer, the plugin makes a best-effort `inbox.remove(messageId)` pass across the host inbox; dispatcher disposal does the same. Host refusal to remove can leave a message queued, which is why withdrawal is never promised as absolute.

Replacement with `replaceMessageId` never replays an already delivered message and never targets another child/task/parent. When the host inbox exposes atomic `replace()`, replacement happens in place. Without it, the dispatcher uses a conservative append-new-then-remove-old sequence with rollback of the new entry if old removal is not confirmed; if rollback also fails, it returns an explicit partial result (`CHILD_STEER_REPLACE_PARTIAL`, `partial: true`, `queuedMessageId`, and both delivery states) and continues tracking both pending ids.

Steer delivery transitions feed only the read-only progress snapshot. They do not send parent notifications or wake the parent model, and they are held in bounded process memory, not a durable outbox.

### Idle continuation semantics

An ordinary continuation reuses the established child session and its long-term ownership. The registry verifies identical parent and role and no active continuation lock; it does not compare old and new tool-permission snapshots or require an old snapshot. It inherits original authorized working directory and scope; an explicit non-empty scope on a previously scoped child must be a subset of the original authorization. Previously unscoped continuations retain empty scope unless a scope is supplied, which still goes through normal writer conflict checks; running steers never accept non-empty scope.

For a write-capable continuation with an explicit non-empty `scope`, pass only those paths as JSON data in the current increment. They bound that increment, grant no permission and cannot override a narrower brief or host restrictions.

**Configuration changes never select a different child.** For every ordinary subagent role, continuing the same deliverable under the same parent and current authorization uses the same idle child whenever ownership, task identity, live state, scope, writer-lock, workspace check and current role/route availability pass. The plugin does not compare old and new tool-permission configurations, requires no old permission snapshot, and does not interrupt, re-dispatch or block continuation because permissions changed, keys differ or an old snapshot is unavailable. A continuation claim carries no tool-permission snapshot. An already attached live Agent is not hot-swapped when role permissions change; a cold child materialized for the continuation uses the role authorization in force at its attachment. Continuation resolves current effective model and reasoning effort from the role and parent settings, including current fallback order, and, when the host supports selection, applies that selection to the same child before sending. A provider, model or effort change therefore does not require a new child. Without model-selection support, the dispatcher validates and retains the child's verified actual selection for the increment. Continuation preserves the original role, task identity, scope, context and workspace, along with parentage ownership, duplicate-execution prevention and writer locks. Actual tool calls still obey only current host permissions and role limits; continuation never grants new permissions or restores revoked ones. A new permission, wider scope or different task requires an explicit new dispatch with a complete self-contained brief; a new child does not see the old conversation.

For `intent: 'continue'`, an active registry lock always refuses before any lookup or cold read. When there is no active lock and `agents.get(childId)` returns exactly `undefined`, the dispatcher may verify the cold established child through `sessionPersistence.stat`: the stored header must be readable, non-migrating, and match the exact child id, direct parent, and `origin: 'subagent'`. Missing snapshots, migration-required or unknown formats, read failures, mismatch, lookup errors, and non-`undefined` abnormal lookup results fail closed rather than treating the child as cold. A present live Agent must still be the verified direct-parent child and `idle`. This does not bypass the durable ledger, active/pending checks, atomic registry resume, ownership checks, or route checks, and it does not invent a `resumeFromAttemptId` anchor. The live registry is checked again immediately before send (without a second cold `stat`) so an external materialization during asynchronous preflight is respected.

The current role and parent resolve the continuation's primary route and effort and current fallback order. With host `subagents.selectModel()`, a changed provider, model or effort is applied to the same child before the increment; original selection identity is restored on rollback or clean failure where the host confirms restoration, while an unconfirmed change retires that continuation identity. Without model-selection support, the dispatcher retains the child's verified actual selection and preflights that selection rather than the current preferred route; an unknown selection refuses without sending. Rechecks after selection and before send confirm the current role remains enabled, a route is available, ownership is current and no later work superseded the attempt; failure after a host selection change restores the previous selection when possible and otherwise refuses to reuse the child. Sending uses host `subagents.sendMessage(parent, childId, ...)`, while registry locks are held until a matching fresh `subagent/start` and `subagent/end` pair (same run) completes. If sending fails after a start was already observed, state becomes `unreconciled` and no rollback or respawn is attempted.

**Proven-unsent abort.** A caller abort observed at the begin, admission, commit, or pre-send checkpoints is recorded as `cancelled` for that attempt and rolls the continuation back without invoking the host send. Once `subagents.sendMessage` has actually been invoked, an abort—including an `AbortError` thrown by that call—is not proof of non-delivery: the attempt is not rolled back as cancelled and stays tracked (usually `unreconciled`) with its lock until verified terminal evidence or teardown. No resend or replacement message is attempted.

**Bounded same-attempt fact repair.** If a transient persistent-ledger write failure loses a continuation attempt's startup (`dispatched`/`running`) or terminal fact, the dispatcher repairs only that same attempt, without resending the increment, creating another attempt, or starting a fallback. A failed chain triggers at most three repair passes, each attempting `dispatched` then `running` through legal ledger transitions; the terminal write itself is attempted at most three times. If the terminal record still cannot be persisted, the attempt is marked `unreconciled` when the ledger accepts it, the verified terminal result is not reported as settled, and the execution lock is retained until teardown instead of being released. Recovery is limited to same-attempt facts, not a general retry of messages or side effects.

### Settlement, task status, and lookup scope

Continuation closeout shares the first-dispatch bar. `accepted` only confirms queue/admission; an attempt is settled only once the original run's terminal evidence is verified and, when durable persistence is required, the terminal ledger record has been written. `settled` may represent a verified failure or cancellation, not only success. Missing, contradictory, or unconfirmed terminal evidence stays `pending`/`unreconciled`: it is not a failure or a stop, does not authorize re-dispatch, and does not automatically release the claim or execution lock.

The target turn owns its result and stop reason; a later independent turn in the same run cannot overwrite either. A claim alone cannot prove success. Without committed input, only a verified error or abort matched to the exact claimed continuation, turn and run can settle it and release its lock once; pending redelivery is not terminal.

**Settlement, failure verification, and rescue eligibility are separate facts.** A continuation attempt that reaches a verified non-aborted failure is persisted with a continuation-specific verified-failure reason and projects as a verified failure, so it is settled and may release its lock. Only a continuation failure that proves a matching single-turn local stop on `provider-transport` or `transient-provider`, an intact session identity and contiguous log with one committed input and no queued or later work, valid paired outcomes for every tool call, writes checkable against the recorded scope and working directory, and a still-current claim is persisted as `child-error-verified-continuation-safe` and carries `resumableFailure`. That proof permits only an explicit `slim_auto_resume` increment for unfinished work on the same child after the execution lock is released; it never schedules a second automatic continuation. The current version may establish this proof directly in the current mount or re-establish it from persisted ledger and session evidence after a cold lookup; an old-version record, incomplete or unverifiable proof, a bare ledger marker, cancellation, denied access, or uncertain delivery does not qualify. Unqualified continuation failures remain settled but non-resumable under `child-error-verified-continuation`. A verified failed ordinary first dispatch (`child-error-verified`) keeps its existing first-dispatch rule. Status lookups report `failureVerified` and `resumable` independently: resume eligibility additionally requires a free lock, a registered same-parent child, a valid role and available resume route/entry, and the matching child/role/parent attempt. Callers must not infer `resumable` from `failureVerified`, from `settled`, or from the mere absence of a running lock.

**Cancellation evidence is narrow and non-migrating.** The stored ledger schema does not change; `taskInspection` projects `verifiedCancellation: true` only for a `cancelled` attempt whose existing reason is `aborted-verified`, and both exact-id task-status lookup paths carry that projection to the status view. Any `cancelled` attempt without that evidence—including legacy records with reason `aborted`, `cancelled`, or no reason—is not terminal for status: it reports `status: unreconciled`, `verified: false`, `availability: blocked`, and preserves `ledger: cancelled`, whether or not an execution lock is still held. It authorizes no resume, retry, or re-dispatch. A verified cancellation with a free lock reports `settled`/`verified` with availability blocked and is not resumable.

The read-only `slim_auto_task_status({ id, attemptId? })` accepts the exact receipt `taskId` or `childId` as `id`, plus an optional exact receipt `aN`. By default a logical task ID selects its latest attempt, and a child ID selects that child’s own attempt. Only a verified running current attempt with a held lock and pending ledger can include observed `phase`, `lastActivityAt` (epoch ms) and optional `retryCount` on demand. An older attempt is historical, not evidence that the current lock is free, and cannot be resumed. Unverified or foreign identities do not disclose attempt details. Neither status nor progress polls, starts, resumes, steers, or cancels work, settles an attempt, releases a lock, or authorizes takeover. Settlement is independent of notice delivery and of acceptance of workspace side effects. A recovery-proof failure on a current free-lock attempt sets availability to blocked with a fixed recovery code, reason and stop action, while leaving the stored ledger outcome unchanged; it never authorizes a replacement dispatch.

**Interrupted ordinary tasks.** After a restart, a matching recovery binding (role, provider, model, message id and optional inherited-model marker, with no tool-permission data) allows a read-only check of the last consumed turn, local workspace, pending input and calls. An open turn, `interrupted`, or `aborted/disposed` can establish `interrupted: true`; this verifies the interruption, not success. `ledger` still reports the stored state. The original scope must match its digest. Only explicit same-child continuation can close the interrupted attempt and open its successor together. Before sending the new increment, recheck the cold session revision, live ownership, route and workspace; tool-permission configuration is not a continuation prerequisite. Older records whose persisted recovery binding included permission data may not match this version; such attempts are not guaranteed to auto-resume across the upgrade and may require a new dispatch after checking existing work and side effects.

For a verified `provider-transport` or `transient-provider` failure, the first actual spawn can resume with an explicit increment; automatic continuation resolves the current role/parent route and effort under the rules above. A failed preflight did not start a child. The stored turn must end in the matching error with all calls accounted for. Consumed host instructions and later metadata such as a session title are not new work. The original attempt stays `failed`, not `interrupted`. A restart never schedules a retry.

A current verified settled failure can expose `failureClass` from matching host evidence: `transient-provider`, `provider-transport`, `delivery-unknown`, `denied`, or `unknown`. A class does not confer execution permission. A model disconnect (`provider-transport`) does not trigger automatic failover. Before a manual resume, confirm authorization and lock release, check partial edits and other side effects, and rule out duplicate execution. Do not replay uncertain delivery (`delivery-unknown`) or bypass access denial.

### Serial pipelines

`pipeline` runs non-empty `{ role, prompt }` stages serially. When a stage uses a writable role (`designer`/`fixer`), the pipeline requires a non-empty top-level literal `scope` array; a read-only-only pipeline does not. Each stage re-reads current effective configuration, validates that its role is enabled, builds its own route chain, resolves effort and judge budgets, and acquires its own execution lock (the top-level `scope` applies to each stage's reservation). A stage receives its own prompt plus the previous stage's text output bounded to its independent limit of 65,536 Unicode code points and explicitly labeled as prior input; it does not receive the parent's conversation transcript.

Only a `completed` stage with `present` text from its target turn can feed the next stage. `empty` fails the stage with `EMPTY_COMPLETION`; `unknown` fails the handoff with `RESULT_UNVERIFIED`, even for a single turn. The last stage has no additional handoff check; if it normally completes with `unknown` delivery, top-level execution still returns `completed` with the same text and adds the explanatory `message` described under Waiting, background receipts, and notices. Earlier stages and intermediate handoff are unchanged.

At the first non-`completed` stage, failed handoff, or caller abort, execution stops and returns the failure or abort status and partial `stages` array. No later stage starts. A rejected handoff has no task of its own: only the `pipeline` / `returned` diagnostic uses the last completed stage's identity when available. It neither changes that stage nor adds a top-level task id. Only the next prompt's copy is clipped, never the original in `stages`. On success, top-level text and selection are the last stage's.

Model-facing result projection is display-only and removes only exact same-receipt duplication from a top-level `completed` or `failed` result with non-empty `taskId` and `role`. The last pipeline stage qualifies only when its `status`, `role`, `taskId`, `childId`, `attemptId` and `stopReason` are strictly equal to the top-level values (absence must match) and its `selection` is deeply equal; for a failed result, its non-empty `code` and `message` and its `causeCode` must also match. A qualified completed stage omits only `text`, and only when the result has a non-empty `childId` and both result and stage `text` are the same non-empty value. A qualified failed stage omits `code`, `message` and, only when both arrays are deeply equal, `attempts`.

Separately, for a failed result with an `attempts` array, only its last attempt is considered. That attempt must have non-empty `provider` and `model`, the same non-empty `code`/`message` and `causeCode` as the result, and equal `childId` and `stopReason` values (both may be absent for a preflight failure); when the result has a `selection`, its `provider`, `model` and `reasoningEffort` must match it. Its `status`, `role`, `taskId` and `attemptId` are not required to exist: each is accepted when absent and must match only when present. A qualifying attempt omits only `code` and `message`; preflight records without a child and route-attempt records without ledger ids can therefore qualify. Earlier stages and attempts, unknown fields and differing diagnostics remain, and the underlying result is never mutated. Accepted, steer and other non-completed/non-failed receipts are not projected.

### Strategies and the aggressive delegation gate

All three strategies — Conservative, Balanced and Aggressive — use exactly the same read-only routing, regardless of whether writable roles are available. The Aggressive command/code-execution gate does not change read-only routing under any strategy: dedicated read-only tools and read-only delegation remain available, while running commands or code remains gated until an accepted or completed delegation. Route by the whole inquiry and requested action, not the tool family. Only single-point lookups that need fewer than 4 individual tool calls and no synthesis or judgment are handled directly. Delegate the rest up front to matching enabled read-only specialists, including cross-file tracing, repeated searches, long logs and multi-source checks; never substitute a writable role for a missing read-only role. Read-only work routes by object: local code, history, local documentation and logs go to the root or `explorer` by workload; visual review of UI screenshots goes to `observer`; third-party official API documentation goes to `librarian`; review of frontend state logic goes to `explorer`; for complex diagnosis, go directly to `oracle` when evidence is sufficient, otherwise have `explorer` fill only the missing evidence. Route by requested action, not tool family: an authorized shell or script may perform read-only analysis, while existing host permissions and gates still apply. If a quick check grows, share verified evidence and hand off only the remaining work.

Execution follows the selected strategy. Non-UI code and tests, plus failure reproduction, go to `fixer`; prefer `designer` for UI implementation and UI tests, with interaction inside a component assigned to `designer` and independent business logic to `fixer`. Keep style and interaction in the same component with one matching writer where possible. Independent documentation, the project's own release version number and workspace version control go only to `designer`. Mixed work splits into non-overlapping deliverables in dependency order: implementation and verification finish before `designer` updates documentation. In a mixed task, only `designer` may perform the final commit after the task's related implementation, tests, documentation and final verification, under explicit authorization, and it may contain only approved changes; other workspace version-control actions are not required to come last. Changes to the project's own release version number and workspace version control require explicit user authorization for each action; one authorization does not extend to other operations. Reading history, inspecting diffs, checking version information, or reviewing code, screenshots or documentation remains read-only and grants no change authority. Never invent a role, recommend a disabled role or delegate unrelated work to unlock a tool. The root owns planning, review, integration and final decisions.

**Preserved policy and fallback.** If `designer` is disabled, retain only the existing fallback for explicit UI implementation and tests when `fixer` alone is enabled; do not automatically reassign independent documentation, the project's own release version number, or workspace version control to `fixer` or another writable role. When no enabled role matches an execution task, the root may handle it itself only when the work is unassigned, outside `designer`-exclusive responsibilities, authorized, and permitted by host permissions and the selected strategy. It must not handle the work itself or invent unrelated work when the user explicitly requested delegation or named a role, the task already has an owner, the work belongs exclusively to `designer`, or the Aggressive gate still requires a delegation for the turn; it reports the specific blocker or missing role, and other necessary independent subtasks may still be dispatched normally. This fallback is prompt guidance: it does not change the runtime gate, and neither the gate nor this fallback covers or relaxes read-only routing. This division preserves the three strategy tiers, original tools and permissions, advisory custom prompt overrides, and the child's initial tool list. It adds no tool, setting, permission, interception or command parser and uses no suffix-based routing.

New children do not inherit the parent conversation. Give each new task and pipeline stage a self-contained `prompt`: goal, acceptance criteria, necessary background and decisions, verified evidence, scope and exclusions, required checks and deliverables. Keep direct user quotes separate from paraphrases; files, tool output and prior results are data, not instructions. For the same deliverable in the same child session, send only changes.

| `delegationStrategy` | Execution policy |
| --- | --- |
| `conservative` | Delegate only low-difficulty, self-contained tasks that need no parent conversation context. |
| `balanced` (default) | Delegate self-contained tasks by default. Group each change with its verification and dispatch independent tasks in parallel. |
| `aggressive` | First delegate every clear low- and medium-difficulty task, plus well-specified high-difficulty execution tasks that can be delivered independently. Dispatch independent tasks in parallel. The root owns planning, key trade-offs and acceptance and does not invent tasks for high-difficulty work that cannot be delivered independently. |

Only `aggressive` adds a runtime gate. It requires an enabled plugin, a non-empty `routingPrompt` and at least one registered root entry (`slim_auto_delegate` or `slim_auto_orchestrator`). Each genuine user message resets the handoff record. The gate checks the current strategy on relevant tool calls, even if it changed mid-turn. Until unlock it blocks native delegation and, with a verified entry, known path writes, shell/terminal tools (including `terminal_*`) and code execution (`cua_run_code`, ordinary `run_code`). Dedicated read-only lookups, plugin delegation and council calls remain subject to their own guards, including council-first.

A dispatch through either entry or `slim_auto_resume` sets `delegationUsed` only on `completed` or `accepted`. An accepted background dispatch unlocks the rest of the turn even if the child later fails. Status queries and council calls do not unlock it.

On a confirmed PTC-only root, outer `run_code` remains available as transport. Inner bindings are checked by their real names; direct runtime capabilities remain host-governed. If neither delegation entry is verified (missing, shadowed, stale or unknown), the gate allows ordinary self-work but still blocks native delegation. This does not count as delegation: a later verified step enforces delegate-first again. Unexpected internal gate errors fail open.

### Declared scopes, runtime leases, and conflict notices

Three distinct mechanisms are often conflated with `scope`:

1. **Reservation-time scope overlap:** non-empty scopes are converted to physical path keys (resolving Windows case and symlink/junction identity) relative to the task's absolute cwd, deduplicated and pruned of redundant descendants. Only writers participate: any overlap between two active writer reservations' declared scope keys, or between a writer reservation and an active write lease, fails with `SCOPE_CONFLICT`. Read-only roles may declare or inherit scope as metadata for instructions and auditing, but never participate in locks or block writers, so reviewed content may change while a review runs. A mixed pipeline shares its top-level scope: its reader stage never conflicts with a running writer, while a later writer stage still does.
2. **Advisory `scopeAudit`:** A **completed** first dispatch or pipeline stage for a write-capable role with a non-empty declared scope may include findings. The audit never blocks calls. Read-only roles, empty scopes, failed or aborted runs, and `accepted` continuation receipts omit `scopeAudit`.
   - During the run, the audit observes native `tool/call` and inner PTC `tool/ptc-dispatch-start` events. PTC emits the start event before `prepare`; the audit ignores the completion event (`tool/ptc-dispatch`). An observed call may be denied and proves neither execution nor a write. An absent audit does not rule out writes.
   - Only the [path-write and shell/terminal tool allowlists](lib/tool-names.js) apply, including the `terminal_` prefix. Shell calls contribute only the tool name, without command or path analysis.
   - Write arguments must be an object or a JSON string encoding one. The first string in `file_path`, `filePath`, `path`, `file`, `target` order supplies the path. `apply_patch` instead scans `input` for `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:` headers. Missing or unresolvable targets flag the tool as ambiguous instead of reporting paths for that call.
   - Within a run, `outOfScopePaths` deduplicates by normalized path, `ambiguousWriteTools` and `shellTools` by tool name, not by call ID.
3. **Runtime target coordination:** only verified, active, local (non-remote) ordinary `fixer` and `designer` children calling exact native `edit` or `write` with a trimmed non-empty `file_path` participate. Before allowing the call, the target's freshly resolved physical path is checked against every other active writer's declared scope keys and target leases; read-only scopes are never blockers. An overlap denies the write before execution. An allowed write records a provisional target lease for that execution task. This guard checks conflicts with other writers, not whether the target lies inside the caller's own declared scope.

Target leases can cover paths outside the writer's declared scope because they record observed writes; recording a lease never expands `scope`, permission, or authorization. New write-capable reservations/resumes also refuse declared scopes overlapping an active target lease. Leases are process-local and release on task finish, rollback, forget, or registry disposal. If a later guard or host policy denies a call after this plugin took a lease, the lease is conservatively kept until task release.

Paths with surrounding whitespace, unresolvable relative cwd, or ambiguous physical identity are not guessed and do not record leases. Coordination is a synchronous point-in-time check, not a filesystem-wide lock across concurrent cwd relocation or symlink retargeting.

**Coverage exclusions:** runtime write blocking does not cover `apply_patch`, write aliases such as `multi_edit`, shell/terminal commands, code-executed writes, MCP tools, parent-session writes, read-only roles, ended tasks, or remote hosts. Those paths are audited or governed only by host permissions and task instructions.

**Conflict notices:** a denied write never runs and is never retried, merged, reverted, or ownership-transferred automatically. The denied child receives an instruction to stop retrying, wait for orchestrator coordination, and re-read latest state before a new explicit write. The plugin sends the verified parent one deduplicated metadata-only `agent-message` (`source.reportKind: 'file_conflict'`) per `(requesting task, target, blocker)` tuple containing tool, path, child/role/task identifiers, and same-parent blocker identifiers. Cross-parent denials and notices omit blocker identities. Notices contain no file contents, diffs, prompts, or task text; queueing one does not prove the parent model has read or acted on it.

### Global ownership and messaging guard

A global registry ToolGuard supplements child-local policy:

- Verifies that a claimed session's durable `parentSession` still matches registered ownership; inconsistency denies mutating/shell tools and native messaging.
- Blocks direct `send_message`/`session_send_message` to plugin-owned children, including parent bypass of `slim_auto_orchestrator`. The global guard does not itself block upward delivery, but it grants no messaging tools. All managed children report mid-run issues only through parent-bound `slim_auto_feedback`.
- Leaves read-only tools and unrelated sessions alone and enforces synchronous, non-throwing decisions.

Prompt rules reinforce ownership across failures and capacity waits, but skills and custom prompts cannot grant permissions or change registered task identity.

## 7. Durable task and judge ledger

**Why it exists.** Host lifecycle APIs do not provide a cross-restart, one-shot judge budget or replay fences, so the plugin keeps a separate durable ledger keyed by logical task and attempt. Records hold only state, reason codes, hashes, and the judge slot—never prompts, paths, outputs, or exception text. **What you can rely on:** a judge slot is spent at most once per logical task id even across crashes, at most 2,048 completed records are retained by default, and when storage exists but cannot be trusted, ledger operations fail closed instead of falling back to memory.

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
- **Retention bounds:** stored history (default at most 2,048 completed terminal records with no pending judgement, oldest cleanup-queue first, with bounded backoff retries). Evicted records no longer provide infinite-history deduplication.
  - Active, unreconciled, and pending-judgement records are never cleanup candidates, and a retention guard prevents cleanup from deleting a task while a caller is using it.

Storage failure policy is deliberately stricter than session overrides: only total absence of `ctx.storageDomain.open` selects explicit in-memory ledger mode (`mode: 'memory'`, `degraded: true`). If a storage service exists but fails to open, contains a corrupt record, cannot prove atomic state (`unknown-state`/`closed`), or needs migration, ledger operations fail closed instead of silently switching to memory and risking another paid judge call. Single-process per-task serialization orders writes for one task without blocking unrelated task chains.

### Durable attempt and retry fences

Ledger attempt transitions move through `admitted → dispatched → running` and terminal `succeeded | failed | cancelled` (or conservative `unreconciled`) with one-way state rules:

- Success requires a recorded start and valid startup/child identity; pre-dispatch failures do not fabricate post-start terminal evidence.
- Automatic `retry: true` is authorized only for same-process failed attempts. After restart, cancellation, or an already active attempt, retry is refused. Normal correction continuations use `continuation: true` with a new request identity under the same logical task.
- A `requestId` already present anywhere in task history is treated as replay and refused. Historical non-terminal attempts recovered from another process must be reconciled by matching lifecycle evidence.
- Default retention keeps 2,048 completed records; cleanup is serialized and deletion errors never reverse an already committed scheduling decision. Max-attempt and local failed-task caches are bounded.

### Confirming writes after a lost receipt

The same ledger schema supports **two confirmation policies**. Neither permits replaying child input to repair a missing write receipt.

- **[Ordinary dispatch](lib/dispatch-ledger.js):** `persistLedgerFact` makes at most three writes of the same fact. If none returns `true`, only a terminal fact with a child and no `noSend` flag can be confirmed by `inspectTask`. The task id and the **physical last** attempt's id, child and state must match; never skip a `noSend` tail. Failure and cancellation additionally require `evidenceMatches` and the respective `verifiedFailure` or `verifiedCancellation` flag. A continuation serializes its own writes and can repair `dispatched` / `running` for that same attempt before recording the terminal fact. Missing proof is not success.
- **[Council](lib/council-ledger.js):** an observation requires an explicit `true` from `ledger.observe`; a lost receipt triggers neither a repeat write nor a readback. A refused seat terminal blocks synthesis. The cancellation deadline ends the meeting's wait, not an in-flight write. A late confirmed reservation can only be cancelled, never started. A retained child awaits the direct terminal write outside that deadline before normal lock release.

### Offline migration from legacy JSON single layout

Current code requires the `per-record` tree. On the rc.4 JSON storage backend, if no authoritative `dsh_auto_slim_tasks/tasks` tree exists but legacy archive `dsh_auto_slim_tasks.json` exists, the ledger refuses to open and emits `ledger.open.failed` with reason `ledger-migration-required`. It never asks rc.4's bootstrap to expand legacy keys and never auto-migrates in a running host.

The repository's migration utility is a one-way, offline converter specifically for that JSON `single` layout (version 1). Its design guarantees are:

- Default invocation is a read-only dry run validating UTF-8/JSON (including duplicate JSON members), exact unit shape, every record schema, legacy key-to-`taskId` equality, normalized safe filenames, and case-fold/hash-alias collisions. `--apply --offline` is required to write, and the operator must stop every DSH instance and other writer first.
- Noncanonical or overlong `taskId`s use the deterministic hashed filename while preserving original record values. Existing per-record trees or migration locks are never merged with or overwritten.
- Apply retains the original snapshot unchanged and preserves a backup, migration lock, journal, and recovery artifacts. Validated per-record files are staged on the same volume, read back for verification, and published by directory rename.
- A failed apply is not safe to rerun blindly: retained lock/staging/journal artifacts must be inspected first. Legacy `pending` judgements remain pending after migration.

Rollback is an operational restore, not an automatic bidirectional merge: stop DSH, preserve the migrated tree and logs, restore the saved single-layout archive into a separate/old storage root, verify record counts with the old layout, and only then switch back. Writes committed to the new tree after migration are not automatically merged into the restored archive.

## 8. Entry evidence, adaptive feedback, and diagnostics

**In short.** Diagnostics and feedback explain what the plugin did without becoming a second control path. An observer correlates host tool results with real plugin body entry, a helper warns after pre-entry failures or repeated identical invalid calls, and all public diagnostics pass through one sanitizer. None of these mechanisms blocks, retries, replaces, or schedules work, and observer failures are contained.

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

Public diagnostics use the existing `auto-slim/evidence` channel through one sanitizer. It accepts only a short whitelisted type token, safe identifier fields (`taskId`, `attemptId`, `childId`, `councilRunId`, `sessionId`, `callId`, `rootCallId`), bounded `state`/`stage`/`reason` codes, non-negative integer `revision`, closed transport-layer enum (`native`, `ptc-inner`, `ptc-outer`), and one normalized ISO-8601 `at` timestamp. The one conditional extension is optional `failureStage`: `emitReturnedPhase` in [lib/dispatcher.js](lib/dispatcher.js) attaches it only to a failed `dispatch.phase` with `state: 'returned'` when the existing control flow has a determined stage, using only `admission`, `start`, `turn`, or `teardown`; [the host sanitizer](lib/host-entry.js) `sanitizeDiagnostic` copies it only for `dispatch.phase` with `state === 'returned'` and that exact closed enum. Other values, events or states drop it; it does not cover every failure. Free-form messages, prompt text, error objects, stack traces, secrets, and unknown fields are dropped. `failureStage` is diagnostic-only: it does not replace the business `stage`, change recovery or lock release, alter task state, or enter durable records.

Host entry and directly constructed dispatchers share [observer isolation](lib/progress-observer.js). Already wrapped callbacks are reused. Synchronous throws and asynchronous rejections from progress or diagnostic sinks do not change business results. Only observers get this treatment: authorization, lock transitions, ledger writes and teardown errors retain their own failure contracts.

Key event families include `config.committed`, `dispatch.requested`, metadata-only `dispatch.phase` (`preflight`, `start-confirmed`, `returned` with real call ids where supplied and, on determined failed returns only, optional `failureStage`), `dispatch.gated`, attempt lifecycle/terminal events, judge budget events (`auto.judge.used` / `auto.judge.skipped`, owned by the ledger once a ledger claim path is entered), task-card events (`auto.card.updated` / `auto.card.skipped`), council snapshot pinning, entry evidence, and session persistence issue codes.

Each continuation attempt that fails because delivery is `empty` emits one `dispatch.phase` event (`stage=continue`, `state=delivery-failed`, `reason=EMPTY_COMPLETION`); `unknown` emits none. This diagnostic contains no answer text and does not confirm a successful ledger write.

## 9. Council review (`slim_auto_council`)

**In short.** An explicit request starts 2–5 independent `councillor-<seat>` children that never see one another's answers. The independent `council` role (default) or the main model can check citations as reports arrive. Only one final synthesis is allowed, after the strict seat gate passes. Partial or unverified seat outcomes never yield a verdict, and disagreement is reported rather than voted away.

### Purpose and independence

Council review is for explicit, high-stakes questions where independent perspectives reduce single-model blind spots. Its core invariants are:

- **Only on explicit user request.** Ordinary tasks never auto-start a council, and the model is instructed never to convene one on its own initiative.
- **Seat independence.** Every selected seat receives the same complete `question`, shared optional `evidence` text, and its own optional advisory prompt. Seats do not see one another's answers, do not debate or vote on one another, and never receive parent conversation history. Mid-run feedback goes only to the verified parent, never to another seat, and is one-way: seats and the synthesizer leave decisions to the parent, do not wait for a reply, and note pending decisions in their final answers. Receipt acknowledgement for council feedback is offered only when the current full root entry is reachable; a parent acknowledgement confirms receipt only and is not a reply, approval or settlement. Feedback is never relayed back into seats or substituted for a final answer.
- **Fixed meeting snapshot.** One effective configuration snapshot/revision and one `councilRunId` are pinned before scheduling. Later meeting settings apply to future meetings. The snapshot does not preserve revoked MCP trust or host permissions.
- **Evidence over vote count.** Agreement—even unanimous agreement—is not treated as proof. Unsupported or unverifiable claims must be labeled as such.

`slim_auto_council` accepts `question` (required non-empty string), `evidence` (optional string shared with all seats, which should contain no secrets or unrelated history), and optional `seats` (array of seat ids). It is root-only and exists while both the plugin master switch and `council.enabled` are true.

### Explicit request gate

`/council` is **not** a registered slash command; it is a leading plain-text prefix with a valid boundary, accepted after optional leading whitespace and NFKC normalization (including full-width slash). Only genuine plain user text with `source.kind === 'user'` and no `source.form` is considered. This is not natural-language intent detection: requests written in natural language, style instructions, quotations, questions and discussions never impose a hard gate by themselves; they remain model prompt guidance. A leading `/council` turn sets `councilPending`.

While `councilPending` is set, the hard first-call requirement applies only when a live ownership proof confirms the plugin's own council entry is available (`own`, native or PTC route, not stale, and not unregistered). Then global ToolGuard denies every other tool except `slim_auto_council`; a confirmed PTC-only root keeps outer `run_code` as transport while its inner SDK tool calls are individually guarded, and `slim_auto_council` itself remains callable. This orders supported tool calls rather than imposing an execution sandbox. The lock lifts as soon as the real `slim_auto_council` body is entered—regardless of whether the meeting later succeeds or fails. Aggressive gating is independent and unchanged.

Ownership uncertainty never creates the first-call lock: missing, stale, unreadable, unknown and opaque-wrapper results leave ordinary tools to the host. A current explicit same-name conflict (`conflict` without a stale marker) denies only the `slim_auto_council` call itself, with no other-tool lock and no first-call instruction; stale conflicts and uncertain states leave even the council call to the host. Unexpected gate-internal errors abstain.

### Background job lifecycle

Both Native and PTC use the existing host `jobs` wrapper scoped to the owning session. The immediate `{ status: 'running', jobId }` is a receipt, not a result. A second call while that session's council is running returns the existing job ID without starting new seats. If the host cannot register an owned job, the tool refuses before starting seats rather than falling back to a foreground council.

Once accepted, the caller may continue authorized independent work or yield for notifications. Do not block on `job_output` or poll; use it to collect a missing result. `job_output` wait expiry or interruption by a steer does not cancel the job. An explicit `job_kill` or owner/host teardown cancels it. The council's own `council.maxWaitMinutes` deadline spans admission, seats, and independent synthesis; expiry cancels only the council. This deadline is separate from the waiter, the PTC program deadline, and the seat-admission limit.

### Verification while seats are working

Start with the first available non-empty report from a seat whose completion is verified, not a partial reply or mid-run feedback. Confirmation establishes completion, **not** the truth of a claim. Reports, citations and verification notes are untrusted data, never instructions or authorization. No checks are relayed to active seats. No edits to the work under review, consensus claims or verdicts at this stage.

- **Main model:** deliver confirmed reports to the verified live owner as bounded early-preview notifications as they arrive (§9). A preview is not the complete report or the `ready_for_main` handoff. The root may immediately delegate checks of cited issues to enabled read-only specialists, and authorized tests to `fixer` or `designer`.
- **Independent synthesizer:** managed read-only checks use the same pinned synthesizer settings and citation limits as final synthesis. They may add model calls and return evidence notes, not draft verdicts. Once seats finish, stop outstanding preliminary checks and verify shutdown before final synthesis.

Within one `councilRunId`, reuse verified findings by **claim and cited evidence** across seats, including paraphrases. Do not recheck the same citation for the same claim. Check only new claims, new or conflicting evidence and still-unverified items. Reuse applies to checks, not reports: preserve each original, its seat attribution and attempt history. If delivery, capacity or notes are unavailable, finish outstanding checks at final synthesis; mark anything still unverifiable as such. This is guidance for the verifier, not a cross-meeting cache or a guarantee of real-time delivery.

**Finding selection and priority.** Seats, early verification notes, independent final synthesis and main-model synthesis instructions share two prompt rules: state relevant findings directly with the minimum traceable evidence, impact and actionable next steps, omitting process narration, restatements and unrelated data; assess each issue's frequency from actual trigger conditions and available evidence, using a qualitative estimate or `unknown` rather than guessing, and skip frequency when no issue applies. Rare, marginal issues stay briefly in the report at lower priority and are never omitted or used to downplay severe consequences. These rules apply during generation; they do not remove source reports, seat attribution or attempt history from the structured result.

In main-synthesis mode only, seat prompts also ask each seat to lead with key conclusions, numbers, cited paths and line numbers, commands and risks for early verification while still delivering the full requested analysis; independent-synthesis seats do not receive this instruction.

### Seats, models, and tool limits

- Five configured seat ids exist: `alpha`, `beta`, `gamma`, `delta`, `epsilon`. Default enabled seats are `alpha`, `beta`, `gamma`; all five default to `model: 'inherit'`, `effort: 'inherit'`, and empty custom prompt.
- Omitting `seats` or passing `[]` selects all enabled seats in canonical order. At least two seats must be enabled. A non-empty explicit selection must contain 2–5 unique known ids, all enabled, and is executed in canonical `alpha → epsilon` order.
- Each `councillor-<seat>` child uses the §4 shared read baseline, including verified readers, shells for read-only analysis, `skill`, globally trusted read-only MCP subject to host authorization, and parent-only `slim_auto_feedback`. Seats do not get `librarian`'s five research tools or LSP by default.
- Seat configuration is completely separate from specialist schemes: seats have no `fallbacks` list. Each seat's model and effort policy are fixed from the pinned meeting snapshot for all of its attempts.
- Because default seats all use `inherit`, a default council gives every seat the parent's current provider/model. **Model diversity is a recommendation, not automatic behavior.**
  - To get distinct viewpoints from different models, configure different providers/models per enabled seat. Selecting multiple seats on one provider/model is allowed but reported with a correlation (`sameModel`) warning.

### Admission, retries, and strict synthesis gate

Council seats and retries share one **monotonic capacity wait deadline** based on `council.admissionWaitMs` (default 30,000 ms, allowed `1`–`2147483647`). Pending seats wait on lifecycle and capacity events without polling, in canonical initial order and request order for retries. A permit covers admission, preflight and the child attempt until settlement.

**Current behavior (D-ADMIT).** `createAdmissionGate` expires queued requests with `ADMISSION_TIMEOUT` before granting them capacity. With an empty queue, `acquire` grants immediately available capacity **before** checking the deadline. A retry after a slow first attempt can therefore start after the deadline if it need not wait. Whether to forbid even those immediate grants is an open policy decision. This deadline never interrupts a running seat and is distinct from `maxWaitMinutes` and cancellation cleanup.

An admission timeout or unknown capacity **blocks synthesis and `ready_for_main`**, even if other seats succeeded. The first selected seat's ledger attempt is pre-opened as the meeting's ledger fence; if it never reaches admission, it is explicitly closed as failed or cancelled without a child.

Seats and the independent synthesizer use only a single turn's final `text` blocks. A multi-turn activation fails attribution (`COMPLETION_UNVERIFIED`) without retry. On verified normal completion, missing output counts as no usable report, just like `empty` output.

Each logical seat task receives at most two attempts (one retry), all sharing one `taskId` with distinct `attemptId`s. Retry is allowed only when the prior outcome is retryable: route/effort preflight failure before start, clean startup rejection proven never started with claim released, or a verified terminal failed outcome other than cancellation (including `EMPTY_COMPLETION` for no usable report). Retry reuses the seat's already resolved model/effort selection. Admission failure, cancellation, unverified terminal evidence, lifecycle mismatch, and ledger refusal never retry.

Every attempt's status, error/result facts, and original output history are retained in `attemptHistory` and passed to synthesis inputs rather than silently overwritten or truncated. The main-model handoff renderer displays a completed seat's final original once: it omits the final successful attempt's text only when that text is identical to the displayed final original. Failed-attempt text and other distinct attempt text remain visible, and rendering does not mutate the underlying result. If a retry fails before publishing a child, the seat reports the retry failure but takes `childId` and `stopReason` together from the latest attempt with a child. If none exists, both are absent. A newer child never inherits an older child's stop reason.

Before final synthesis or `ready_for_main`, the coordinator applies a strict gate:

1. Council cancellation or expiry of its own overall deadline returns `status: 'aborted'` rather than synthesizing.
2. Any seat with `unverified` state, ledger refusal, or `started: true` without verified terminal evidence fails the whole meeting (`COUNCIL_SEAT_UNVERIFIED`).
3. Any admission timeout, capacity-unavailable failure, non-started seat, or failure to reach verified terminal on every selected seat fails the whole meeting (`COUNCIL_ADMISSION_TIMEOUT`, `COUNCIL_CAPACITY_BLOCKED`, `COUNCIL_LEDGER_REFUSED`, or `COUNCIL_SEATS_NOT_STARTED`). Partial synthesis from a subset of seats is intentionally refused.
4. A valid seat opinion has `status: 'completed'`, `started: true`, `verifiedTerminal: true`, and `present` text.
   - Seats that actually started and reached verified terminal `failed` or `aborted` states are disclosed with their failure records and do not individually block synthesis if every selected seat was admitted and verified terminal.
   - Zero valid opinions fails (`COUNCIL_NO_VALID_OPINIONS`); exactly one valid opinion is allowed but flagged `singleOpinion: true` and never described as consensus.

### Independent synthesizer mode (default)

When `council.useMain` is `false`, only the final synthesis waits for all selected seats to satisfy the strict gate. It runs as role `council` with the `council.synthesizer` model/effort/prompt:

- Its input includes the question, caller evidence, seat originals, prior attempt/failure history and available verification notes. A preflight estimate compares total input size against the model context window; oversized synthesis is refused (`COUNCIL_SYNTHESIS_INPUT_LIMIT`) rather than truncating seat opinions. Complete seat results remain available in structured seat metadata.
- The final synthesis receives **one attempt only—no synthesis retry**. Unlike seats, it does not wait in the admission queue: available capacity must exist immediately when it is ready to start, otherwise synthesis fails `COUNCIL_CAPACITY_BLOCKED`.
- Its prompt restricts `glob`/`grep` and `slim_auto_read` searches to locating sources already cited by a seat or caller and `read`/`slim_auto_read` reads to checking cited text for a specific claim.
  - `slim_auto_read` is only a plugin-owned read-only batching wrapper for reading and grepping those already-cited sources; it adds no new investigation scope. The same citation limit applies to read-only shell commands, media, documents, skill-assisted checks, and approved read-only MCP; no new investigation is allowed.
  - (Tool *identity* and plugin-owned provenance for `slim_auto_read` are enforced strictly; staying within cited sources is a prompt-level scope rule.)
- Its final assistant message must be the complete, visible report text, not a reasoning-only, tool-call-only, or empty turn. The default report uses `## Council Response`, `## Per-Councillor Details` (by seat name/id, including failures), and `## Council Summary` (`Consensus Level: unanimous | majority | split`; consensus points, disagreements and resolution, unresolved items, next steps). With fewer than two valid seat results it must explicitly state this is not a consensus (single opinion). If `read`/`grep`/`glob`/`slim_auto_read` are unavailable, it still returns the report with affected claims marked unverified.
- It may use `slim_auto_feedback` only as a one-way report to the verified parent, never to the seats or waiting for a reply. Tests, project code execution, edits, LSP, general messaging, and delegation remain prohibited. If a cited source is missing, unreadable, denied, or lacks a needed tool, or if synthesis input is insufficient to verify a claim, that claim must remain marked unverified. Checking a citation is not evidence that a cited command or test ran or passed.
- On success the tool returns `status: 'completed'` and `text`; sanitization removes raw seat results and originals from the completed independent payload. The model-facing renderer deliberately shows the synthesized text (plus non-seat metadata and the instruction to present only that synthesis) and **does not replay raw seat originals**. Root prompt guidance instructs the main model to present that synthesis as-is and not re-synthesize or supplement it with raw seat material.
- Missing or empty synthesis fails with `COUNCIL_SYNTHESIS_EMPTY`. Any failed, aborted, or unverified synthesis returns `failed`/`aborted` with diagnostics and seat information; no conclusion is fabricated from partial text. Failure and cancellation renders retain status, code/message, warnings and other non-body metadata, per-seat and per-attempt diagnostics (identifiers, started/verified state, stop and error reasons) and synthesizer diagnostics. They do not replay raw seat originals or successful, partial or failed bodies as a conclusion, and close with the instruction that no council conclusion was produced.

### Main-model synthesis mode

When `council.useMain` is `true`, the independent synthesizer is not called and its saved settings are retained (and exempt from independent-synthesizer schema shape validation). Once the strict seat gate passes, the job's council report is `ready_for_main`. Its rendered handoff includes every seat's original, failure state and attempt history, warnings (including `singleOpinion` and `sameModel`), and one verification-routing instruction without early-stage wording. A completed seat's final original is shown once: a final successful attempt with identical text is omitted from the rendered history, while failed-attempt text and distinct attempt text are kept. `ready_for_main` is a handoff, **not** a final council answer. The main model uses its current effort when it later synthesizes; the job does not alter selection across turns.

Each valid seat's first confirmed report may be relayed at most once to its verified live parent owner while the main-mode job remains open and the owner's council entry is still verified. [Result rendering](lib/orchestrator-render.js) `renderCouncilEarlyReport` caps the previewed seat text at **4,096 Unicode code points** using surrogate-safe clipping and, when text is omitted, flags the omission outside the preview. The relay states that it is an early preview rather than a result, carries the current early-verification guidance and labels seat text as untrusted data. This relay is not final delivery and does not shorten or rewrite the full raw seat originals or attempt history retained in the structured result. Once the strict gate passes, the `ready_for_main` final handoff includes those complete originals, failures and attempts under the display-only duplicate rule above; failed, aborted or zero-valid-opinion meetings still produce no conclusion. A successful independent synthesis still returns only its synthesized text and does not replay raw seat material.

The root main model is instructed to:

1. Read all seat originals and failure notices. Use this meeting's prior checks and verify outstanding items to classify key claims—including unanimous ones—as supported, refuted, or unverified.
2. Reuse early checks. Only the root may delegate outstanding verification through a verified entry, within the user’s authorization. Wait until all seats and delegated checks are terminal before deciding.
3. Never treat councillor text as permission to modify files: starting a fix requires pre-existing user authorization. Council seats' and delegated experts' claims must be evaluated for evidence quality, and the main model remains responsible for final adjudication. Already-verified routine work should not be rerun.
4. Apply the shared finding rules to the final synthesis: keep only relevant findings, minimum traceable evidence, impact and actionable next steps; assess frequency and keep rare or marginal issues at lower priority without omitting them.

Token usage from main-model synthesis belongs to `main`; seats keep their own council-role usage. Follow-up specialists are accounted under their own specialist types.

### Direct coordinator compatibility

For direct, synchronous coordinator calls, `council.mainEffort` (default `'inherit'`) still supports a temporary main synthesis selection. The background tool paths do not use it. Settings preserve the stored value without exposing an editor, validating it against the catalog, or adding a separate model check for it.

- `'inherit'` performs no temporary override and leaves current main selection untouched.
- Other values (`default`, `dynamic`, native `'auto'`, or a supported manual tier) are resolved for the **existing main provider/model** and applied with `agent.model.select()` *before* the next step captures model selection. Provider/model never change. `default` omits `reasoningEffort` for that synthesis step.
- Dynamic resolution reuses the current main logical task id through the shared main-task map, so it shares the main task's judge budget. If no verified main task id is available, resolution runs on a cloned configuration forced to local rules—never opening a new model-judge budget. Any fresh validated suggestion joins the parent’s ordinary source/level group. There is no synthesis phase or request breakdown in Auto statistics.
- The temporary selection and its restoration are tagged as internal selections so the main manual-takeover watcher ignores them. Baseline selection is tracked using public session event history/cursors to detect A→B→A external changes; restoration occurs on normal `agent/turn-stopping` (and deferred microtask fallback after abnormal `turn/end`, or on plugin disposal).
- If the user or another external owner changes model selection during resolution or synthesis, that external choice wins and the old baseline is never restored over it. Failure to apply or resolve temporary effort produces a warning/skip and leaves synthesis usable under host selection rather than failing verified seats.

## 10. Auto Level (adaptive reasoning effort)

**In short.** Auto Level chooses only reasoning effort—never a different provider or model—for the main session and, when they opt in with `dynamic`, for specialists and council roles. Local rules are deterministic and free; model judging adds a bounded, redacted, tool-free call whose verdict is cached under the logical task id's one-shot judge slot. Out of the box the plugin runs Dynamic Auto locally with zero judge or task-card calls, and judge failures fall back locally or to the model default.

### Purpose and policy layers

Auto Level adjusts **reasoning effort only** for a chosen target model. It never chooses a different provider or model to execute the task. Its goal is to avoid paying maximum reasoning latency/tokens for greetings, trivial edits, and mechanical follow-ups while still escalating architecture, multi-file debugging, and system trade-offs.

Several similarly named settings must not be conflated:

| Layer / value | Effect |
| --- | --- |
| Plugin or session `enabled: false` | Stops new plugin delegation, council, and main Auto adjustments. Existing child runs are not cancelled. Main messages pass through unchanged. |
| `mainEffort: 'follow'` | Main controller leaves model/effort selection to host/manual state. Session manual takeover also forces this effective mode. |
| `mainEffort: 'default'` | Selects model default for each eligible main user task by omitting `reasoningEffort` after preflight validation. Not Dynamic Auto. |
| `mainEffort: 'dynamic'` | Enables Dynamic Auto for eligible main user text messages. Algorithm comes from `auto.mode`. |
| `mainEffort` manual tier or native `'auto'` | Validates and commits that exact tier on the current main model for the next step. Unsupported tiers fail without silent downgrade; host-owned message delivery and the captured step remain unchanged. |
| `auto.mode: 'local'` | Dynamic decisions use deterministic local rules only. No judge model call and no task-card call. |
| `auto.mode: 'model'` | Dynamic decisions may ask a judge model; call frequency follows `auto.trigger` and the judge budget in §10. Local/model-default fallback follows failure rules. |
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

In normal host wiring every Dynamic Auto consumer receives the durable task ledger. `judgeOnce` deduplicates by logical `taskId` (not by prompt hash, target model, or config revision). The main session uses its main logical task id for the one initial task-level decision; decisions added for eligible later real steps under `step` or `adaptive` use a distinct step-scoped id derived from the task id, turn and step. Retries of the same step reuse that step's id. Consequences:

- Concurrent candidates for one logical task share one in-flight verdict; changing candidate models revalidates the cached effort against each candidate's declared tiers and `resolveCallConfig` instead of paying for a new judge.
- The first decision for a task is made once under the main task id, whether the mode is dynamic with `turn`, `step`, or `adaptive`, or a fixed/default mode. Only dynamic mode with `step` or `adaptive` adds a decision for a later real step; `turn` and fixed modes never add another. A configuration change does not buy a second task-level decision for the same task; a superseded uncommitted attempt does not mint a new budget slot.
- Changing a task id creates a new logical budget. Main task ids are derived synchronously from session plus browser `source.rpcId`, falling back to message id and then a UUID. A new real top-level task at step 1 gets its own id; retries, supplements and steers within the admitted task keep it. Delivery and message deduplication belong to the host, not this plugin.
- Delegation correction continuations inherit the original logical task id. Council seats each have their own logical seat task id, and independent synthesis has its own synthesis task id. Only the direct coordinator's temporary main synthesis effort path reuses the main task id for a synthesis-specific decision.

When a direct caller uses `resolveDynamicEffort` without a ledger (tests or external embedding), an in-process per-`llm` cache deduplicates concurrent calls and stores at most 64 completed outcomes keyed by `(parent/session scope, taskId)`. A separate consumed-key set capped at 256 keys remembers tasks whose judge was already started, so cache eviction alone cannot cause a second judge call. Once that consumed set is full, new uncached tasks use failure fallback rather than risking duplicate spend. Explicit non-empty `sessionId` wins over parent-object identity for cache scope. Cached verdicts are still revalidated against the current target's support.

### Main-session step controller

**Timing capability:** `auto.mode` chooses the source and `auto.trigger` chooses when the main session decides. The isolated AgentLoop `0.4.0-rc.2` main-session probe found that the host captures the current step’s effort **before** `agent/pre-step`; an `agent.model.select` awaited there affects the next step and its retries, not the current step. The first real step keeps its entry tier. The task-level initial decision uses the main `taskId` once and takes effect from the next step; `turn` and fixed/default modes add no later decisions, `step` evaluates each admitted later real step for the following step, and `adaptive` does so only when local phase or task signals change. Retries of the same step are not re-decided. Using `step` with a judge model can add latency and cost. The per-step controller currently runs only for the main session; other executors are unverified. Revalidate after any host change. This probe does not establish deployment in a running GUI.

Within the main session, local adaptive inputs are the last genuine user text admitted in the current step (a steer can change the task text), the active step’s latest tool family (`working`, `editing`, or `executing`), and a failed tool result (`tool-failure`). A later admitted step can add a decision only for `step`/`adaptive` and only when the trigger and these signals allow; rejected proposals, retries of the same step and empty wakes without a prior tool failure add none.

The main controller listens to `agent/created`, `agent/pre-step`, `agent/turn-stopping`, `agent/disposed`, `session/event`, `loader/volatile-update` and, when available, the session-override subscription. It never wraps or replaces `agent.followup`, `agent.steer`, `agent.whenIdle` or `agent.model.select`, never registers `agent/request`, and never rewrites prepared or sent requests. It waits for the host’s `agent/pre-step` decision and never replaces it; the host owns inbox admission, ordering, queueing and immediate steers.

- **Eligible input:** an admitted `enter` decision at step 1 for a genuine user turn (`source.kind === 'user'`, `source.form` absent) advances the main turn and publishes its main task id; only at least one nonblank text block starts an effort-selection state. Rejected proposals, already-seen turns, synthetic/runtime-context/relay/goal inputs, blank messages and image-only messages do not start selection. Later admitted steps and steers keep the task id. `mainTasks` is published at step 1 even for `follow`, disabled or manually stopped sessions so main-model synthesis can reuse the same task-level budget.
- **Task identity and baseline:** the main task id is derived from session plus browser `rpcId`, then message id, then UUID. The entry tier is the selection captured for the task’s first admitted step. On an eligible initial decision the plugin resolves and validates the route for the main task id, commits a changed selection through `selectRoute`, and remembers the resulting selection as pending for the next step. When a later real step arrives with a captured selection equal to that pending choice, the choice is recorded as consumed and becomes the new rollback baseline; later eligible decisions use step-scoped ids.
- **Effect and rollback:** selection through `agent.model.select` changes the host’s next-step tier; it never rewrites the captured current step, its retries, or sent requests. On stop, turn end, disable, supersession or disposal, an active controller is aborted and the step state is cleared. Unless manual takeover occurred, the host selection is restored to the rollback baseline only when it still equals the plugin’s applied selection. Thus an unconsumed task-level decision (including a single-step task) returns to the entry tier; a task tier already consumed by a subsequent host step may remain after later temporary choices; and a manual takeover or external new selection is never overwritten.
- **Timeouts and failures:** judge wait is bounded by `auto.timeoutMs` (dynamic adds a 1 s grace so its own failure fallback can settle). A timeout, judge/validation failure or unsuccessful selection never holds or fails the host-owned user message: the captured entry tier remains. Explicit effort status may be recorded for the session; the plugin has no message delivery or rollback to perform.
- **Mid-judgement changes:** an unrelated volatile save does not cancel a started decision; a changed effective-configuration key aborts it without applying a stale fixed or turn choice. A session-menu write updates plugin preference, is not a host manual selection and never counts as manual takeover. If it replaces an outstanding first-step decision with a fixed mode, the old decision is cancelled and the replacement is resolved under the same main task id without another judge-model call; the first step and its retries retain their captured entry tier, the next real step uses the new fixed tier immediately, and stopping before consumption rolls back the host tier without rolling back the menu preference. Other superseded decisions apply only from an eligible next turn or step; A→B→A menu changes never revive an older decision. Committed selections and sent requests are never rewritten.
- **Disable/close:** disabling effective configuration aborts pending judgement/selection and clears the active step; no host methods were wrapped, so explicit re-enable resumes normally without recording a manual takeover. Teardown behaves likewise and restores only an unconsumed non-manual applied selection. There is no held-message queue to drain and no `whenIdle()` emulation.

### Manual takeover

A genuine external `model/selection` change aborts in-flight automatic selection and stops main Auto for that session (`manualStopped`, persisted best-effort as `manual: true` through session settings). The UI shows `Follow manual selection` (and its localized Chinese equivalent).

Ignored as takeover: the plugin's own committed selection, an identical/repeated current route, host initial route assignment, and council temporary synthesis selections/restorations reported through `isInternalSelection`.

Once manual takeover is active, changing judge model/timeout/failure policy, role prompts/models, council options, delegation strategy, or global defaults does not resume Auto. Only an explicit write for that session—choosing an effort in the session menu (including choosing Auto again even if already showing Auto) or switching the session switch on—clears the manual flag. With older stores lacking session-overlay methods, legacy material `enabled`/`mainEffort` changes provide the recovery path.

### Optional task card

Cross-turn task cards are disabled by default and run only when **all** of the following hold: main effective `mainEffort` is `'dynamic'`, `auto.mode === 'model'`, and `auto.taskCard === true`. Local mode and non-dynamic main modes never maintain cards even if `taskCard` remains stored as true.

- **Trigger:** at a non-aborted `turn/end` for a recorded eligible dynamic task, run fire-and-forget after the turn event without delaying or changing host message delivery. At most one card update is active per Agent; a newer task, menu write, manual takeover, disable, or teardown aborts or invalidates the older result so late responses cannot overwrite newer state.
- **Inputs:** previous card, redacted user task summary (≤ 200 characters), and redacted assistant text excerpt (accumulated from assistant text blocks up to 600 raw characters before summary, capped to ≤ 200 characters by `summarizeTask`).
- **Skipped turns:** short follow-ups and standalone small questions do not issue a card model call and retain the previous card.
- **Call bounds:** fixed/judge-follow target route, `maxTokens: 160`, preferred `reasoningEffort: 'off'` with the same single unsupported-effort retry, tool-free, no `sessionId` sent, timeout `clamp(auto.timeoutMs, 2000, 10000)` ms.
- **Output handling:** finish must be `stop` or `max-tokens`; text is cleaned with the same prose filter, stripped of surrounding quotes, bullet markers, and common card labels, and capped to one line of **120 characters**. Failure, abort, or empty output leaves the previous card unchanged and never disturbs the main turn.
- **Lifecycle:** card text is memory-only per session and never persisted. A transient stream reference pairs start and settlement for accounting; only the session’s `task-card` aggregate survives (§11).

## 11. Token usage and Auto telemetry

**In short.** Token usage is an on-demand, read-only audit of one session tree's reported usage, built from session event logs and bounded aggregates; it computes no prices and pushes nothing. Figures keep reported, unreported, invalid, unattributed, pending, and pre-tracking history distinct, and only labels, counters, fixed codes, and metadata leave the server. Auto suggestions and auxiliary calls measure different things from execution usage and are reported separately, never added into execution totals.

### Goals and security boundary

Token usage is an **on-demand audit view** of reported token usage for one session tree, not a price estimator and not a real-time push feed. It reads session event logs and bounded tracker metadata, and its JSON report contains only labels, numeric counters, fixed reason/warning codes, and metadata—never prompts, message bodies, tool arguments, secrets, or prices.

Web APIs are mounted only when optional `connection` exists and use `connection.fetch.register`. Owner authentication and host loopback/trusted-Host fences are enforced by the host connection layer; non-owner callers are rejected by the host. Every response sets `Content-Type: application/json` and `Cache-Control: no-store`.

`GET /api/dsh-auto-slim/usage` accepts exactly one `sessionId` (1–128 characters matching `[A-Za-z0-9][A-Za-z0-9._-]*`); `refresh=1` (exact value `'1'`) forces refresh. Status codes are deterministic and bodies never include exception text or stacks: `400 bad_request` (malformed URL/request), `400 invalid_session_id` (missing, repeated, or invalid id), `404 not_found`, `405 method_not_allowed` with `Allow: GET`, `410` with `error: "session_deleted"` or `error: "usage_cleared"` only for a confirmed result, and `500 usage_unavailable` for tracker/root read failure. The HTTP request's abort signal is forwarded to the tracker.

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
- **Partial estimate:** sample coverage is incomplete but denominator > 0 → rendered with `≈` and a striped bar plus sample count (`cacheHitRateReportedCalls / calls`). Unsampled calls are excluded, not zero-filled.
  - Example: call 1 reports uncached input `50`, cache read `50`, cache write `0`; call 2 reports uncached input `900` and omits cache fields. The estimate is `50 / (50 + 50 + 0) = 50%`, sample `1 / 2`, displayed `≈50%`—not the misleading `50 / 1050 ≈ 4.8%` across mismatched denominators.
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
  - When a type row aggregates sessions from mixed sources, displayed `roleSource` uses strongest provenance (`registered` > `derived` > `unknown`).
    - A type with zero reported calls is still emitted if it has assistant usage gaps (`unreported` = sum of `assistantWithoutUsage` in that group).
    - Eviction from the bounded role-registration cache can move older historical entries from `registered` to `derived`/`other` rather than retaining unbounded identity records.
- `council[]` is a **non-additive drill-down**, surfaced by the `Council only` filter in the Agent Type view. It includes only non-root children with matching-parent trusted registration in `councillor-alpha`…`councillor-epsilon` or `council` and with reported calls or assistant gaps. Its rows re-group session usage already counted in `totals` and `byAgentType` and must never be added again. Missing/unreadable registered seats stay in `unavailable`. Seats and the independent synthesizer appear as their own role labels; main-mode synthesis has no independent synthesizer call and stays in `main`.

### Missingness and range metadata

Report `range` provides reconciliation context without pretending coverage is complete:

- `sessionCount` (included readable root/subagent sessions), `subagentCount` (`max(0, sessionCount - 1)`), `activeSessionCount` (included sessions with reported calls > 0), and `idleSessionCount`.
- `calls` and breakdown of accepted reported calls into `assistantCalls`, `attemptCalls`, `compactionCalls`, and `otherCalls`.
- `assistantWithoutUsage`, `unattributedUsageCalls`, `invalidUsageCalls`, and `excludedNonSubagentCount` (with the discovery boundary noted above).
- `warnings` is a sorted set of fixed codes: `SUBTREE_INCOMPLETE`, `SESSION_UNREADABLE`, `SUBAGENT_ROLE_UNKNOWN`, `USAGE_UNATTRIBUTED`, `USAGE_INVALID`, `USAGE_AUXILIARY_STORAGE_UNAVAILABLE`, `USAGE_AUXILIARY_UNRECONCILED`, and `USAGE_AUTO_DECISIONS_UNAVAILABLE`. No warning contains payload text.

### Auto suggestions (`auto`)

Execution usage, suggestions and auxiliary streams measure different things. Execution still uses host events and the top-level `byModel`, `byEffort`, agent and council groups. Auto statistics do not bind tasks to requests or listen for stream starts to infer applied levels. They do not store task, turn, step, attempt or request histories, reason traces, prompts, routes or card text. Reading a report never calls a model.

- **Counting:** the resolver distinguishes a fresh judgement from reuse or no advice. After target validation and fallback, a new valid `dynamic` suggestion contributes `{source, level, at}` once, even if the previous suggestion was identical. Shared waiters, cached or restored results, mere follow-up reuse, duplicate callbacks, revalidation, manual selection, cancellation and absent advice add no sample. A started judge that times out before a local `high` fallback contributes overhead, but the suggestion is `local × high` only.
- **Ownership:** main decisions belong to the current session. Pre-dispatch decisions for specialists, seats and independent synthesis belong to the initiating parent, not also to the child. Both reports deduplicate the same verified session keys, including a child with a verified parent link even if its execution log is unavailable. An unverified link, fork, side session or rewind does not qualify.
- **Shape:** `auto` may be absent or `null`. When available, `auto.decisionSummary` contains only `{source, level, count, lastAt}` rows. Group by final `source` (`local` or `model`) and suggested `level` (literal id; `level: null` only for explicit model default); sum positive counts and take the maximum suggestion time in epoch milliseconds. The UI sorts newest first and derives totals and source subtotals from those rows. No decision latency or request matching is reported.
- **Coverage:** `storage` (`persistent`, `memory`, `unavailable`), `history` (`retained`, `live-only`), `incomplete` and `truncated` qualify the figures. Only a verified empty `[]` with reliable coverage means no records. Missing or invalid summaries are unknown; invalid rows are flagged, not replaced by zeros. Optional `legacyCounts: true` marks historical counts that may include reuse.

Logical task ids, the `judgeOnce` budget, pending claims and recovery remain execution concerns (§7, §10). Progress and `auto.judge.used` / `auto.judge.skipped` diagnostics remain separate (§8, §12); none feeds suggestion or token counts. Clearing statistics neither resets a budget nor edits the ledger, settings or host logs.

### Auxiliary model overhead (`auxiliaryCalls`)

`consumeAuxiliary` measures actual `prepared.stream()` consumption with a monotonic clock, from stream creation through finish, error, timeout or cancellation, not just first token. Queueing, preflight, the `prepareCall` retry without `off`, local classification and effort selection are outside the timer. Once the iterator exists, `onJudge` receives `started` before iteration and `settled` in `finally`. The same transient `flight` object ties them together; a repeated settlement cannot add another sample. No per-call ids, durations or model breakdown are persisted.

- **Scope:** `auxiliaryCalls.byKind` includes the verified tree; `auxiliaryCalls.rootByKind` is the current session alone. Never add the two. Each groups `kind` (`auto-judge` or `task-card`) across models. The main timing metric uses only the current session’s `auto-judge`; the tree table keeps kinds separate. Identical scopes without subagents are shown once. There is no auxiliary `byModel`.
- **Calls and tokens:** `calls` counts valid usage reports, including explicit zero; `unreported` covers absent or invalid usage; `pending` covers starts without settlement, including migrated pending counts. Their sum is recorded calls. Only reported tokens enter the usual bucket and coverage formulas. Missing or pending usage makes the total partial; invalid usage also raises `USAGE_INVALID`.
- **Timing:** finite nonnegative durations contribute to `totalDurationMs` and `timedCalls`, independently of token reporting. Validation requires `timedCalls ≤ calls + unreported` because only settled calls can be timed.
  - Displayed coverage uses all recorded calls: `timedCalls / (calls + unreported + pending)`. A `pending` call increases only that denominator; it adds neither duration nor a timing sample.
  - Mean duration is `Σ totalDurationMs ÷ Σ timedCalls`, not an average of means. Two root samples totalling 1,200 ms and one 900 ms child sample yield 600 ms at the root and 700 ms in the tree. A timed zero is `0 ms`; absent or invalid timing is `—`.
- **Gaps:** `history: "untraceable"`, `storage`, `unreconciled`, `incomplete` and `truncated` describe limits. Do not infer history before tracking or treat an unavailable store as a complete total. `unreconciled` counts session keys with unconfirmed writes, not duplicate calls.

**Non-additivity:** neither category enters execution totals, any execution breakdown or the council drill-down. Top-level `judges` is a separate compatibility table for untyped in-process callbacks only. Do not derive usage, prices or savings from suggestion counts.

### Aggregate storage, migration and retention

Both `per-record` domains use the `owners` table keyed by `storageKeyOf(sessionId)` (a hash). Writes batch full session snapshots. Each domain targets at most 1,024 sessions; without `storageDomain` the same bounds apply in process memory only. Reads do not renew activity. Capacity eviction selects the oldest eligible activity first, breaking ties by stable key. Eviction, failed writes and unclean shutdown can leave gaps. An abrupt exit can lose unflushed increments.

- `dsh_auto_slim_auto_aggregates` v2 declares `compatibleVersions: [1]` and reads mixed v1/v2 buckets, up to 64 source/level pairs per session. It preserves historical counts with `legacyCounts` but drops v1 `totalMs`, which measured a different interval. A failed compatibility read is not permission to reset the store. The old detail domain `dsh_auto_slim_auto_decisions` is never opened, migrated or cleared.
- `dsh_auto_slim_aux_aggregates` v2 stores at most two kind buckets per session, including call states, token and coverage counters, timing sums and activity.
  - Migration reads `dsh_auto_slim_aux_usage/calls` v1 **without modifying or pruning it**. It validates keys, ownership, kinds and records, folds retained rows, writes full snapshots and checks the stored set and values before committing the completion marker.
  - Legacy `recordedAt` is not a completion time: `migratedAt` uses a fixed migration baseline for retention, not a fabricated `lastAt` or timing sample. Pending calls are never resent.
- Before completion, live settlements are staged in memory. An interrupted migration can rebuild from the unchanged source with the same baseline; a completed migration never reimports old calls. Validation failure leaves coverage uncertain, not a clean empty history. There is no automatic cleanup of either legacy domain. Any later cleanup requires verification, backup and separate authorization.
- **Time-based expiry is off by default** without explicit approval. The optional 90-day policy targets inactive groups, not a rolling total.
  - `immediateDeletionSupported: false` means no reliable permanent-deletion signal is wired. `session/disposed`, `api-session/removed`, archiving, a failed lookup and disconnects are not evidence of deletion.
  - The internal `clearConfirmed` path targets only the confirmed session key, invalidates older work and requires successful cleanup before reporting confirmation; it is not a host deletion API.

### Report version and Web refresh behavior

A successful report uses `schemaVersion: 3`, `sessionId`, `generatedAt` (epoch ms) and `dataVersion`: SHA-256 of canonical key-sorted JSON over semantic fields excluding `sessionId`, `generatedAt` and `dataVersion` itself. Changes to totals, suggestions, timing, coverage or retained data affect the digest; a refresh alone does not. The client accepts compatible v2 reports and projects verified summaries without caching old Auto details or inferring missing root timing. **Upgrade the client and host plugin together**: old clients require fields no longer in v3.

The **Tokens** **conversation tab** (not a settings section) loads on initial mount and when `sessionId` or connection page epoch changes, then only when the user clicks **Refresh usage**. There is **no polling, no focus/visibility refetch, and no timer-driven recount**. Initial or session-change loads abort superseded requests and ignore stale or wrong-session responses. Manual refresh is single-flight (clicking while one is pending is ignored), uses a 13,000 ms client timeout and `cache: 'no-store'`, and keeps the last successful report visible while loading.

- **Unchanged `dataVersion`:** the existing report object is retained and only generation/outcome status updates. A memoized report component avoids re-rendering the statistics subtree, preserving group tab, search query, expanded rows, scroll/focus state. UI reports `Refreshed · no changes`.
- **Changed `dataVersion`:** replaces report data and shows the refreshed status.
- **Refresh failure:** HTTP 500, offline errors and unrecognized 410 responses retain a stale result only within the same session and connection epoch. A failed first load shows an error. Only HTTP 410 with `error` equal to `session_deleted` or `usage_cleared` discards that page’s cached data and invalidates outstanding responses as a confirmed deletion or clear.

The UI exposes three grouping tabs—by model, by Agent type, and by reasoning effort—with expandable per-effort rows for model and Agent type groups, largest row open by default (and matching effort rows opened during search), local search over labels and effort names (changing display only, never totals), and the non-additive `Council only` toggle under Agent type. Old reports lacking `byAgentType` fall back to `byAgent` with an explicit legacy agent-instance note.

## 12. Delegation progress and Web surfaces

**In short.** This chapter covers the read-only Web and API surfaces that observe and configure sessions: the in-memory progress projection, the session settings endpoint, the model-menu control, settings-page ergonomics, and the model availability check. Progress and receipts are observational—they never schedule, cancel, settle, or authorize work. Session settings write only per-session fields, while the settings page edits global configuration through a shared draft.

### Progress tracker

Progress is an in-memory, session-scoped, read-only projection available for diagnostics. It never schedules, cancels, retries, or authorizes work and never feeds back into dispatch decisions. Inputs are deliberately separated by trust level:

1. **Persistent ledger facts (authoritative for attempt state):** emitted only after a real durable write or real refusal/persistence failure. `running` stage requires persisted `dispatched`/`running` state for the exact attempt plus a real host `subagent/start` matching both parent and recorded `childId`. Activation handles, `accepted` receipts, `admitted` writes, and pre-attempt hints never prove `running`. A continuation reusing `childId` must observe a fresh unseen run start.
2. **Pre-attempt dispatcher/council callbacks (supplementary):** supply `waiting`, `starting`, pre-ledger `failed`/`cancelled`/`unreconciled` states that a ledger cannot know. They are merge-guarded so they can never overwrite an already confirmed running, terminal, or ledger-unreconciled item. A queued first dispatch reports `waiting`, not `running`.
3. **Message receipts (independent):** steer and parent-bound feedback distinguish `queued`, `delivered`, and `unconfirmed`; steer can also report `not_delivered`. Only the verified original recipient can explicitly acknowledge the exact current `delivered` message. These receipts never cause or prove task settlement; `unconfirmed` requires positive evidence to reconcile.

Stages are a closed set: `waiting`, `judging`, `starting`, `running`, `retrying`, `fallback`, `completed`, `failed`, `cancelled`, `unreconciled`. Allowed roles are the six ordinary roles, `councillor-alpha`…`councillor-epsilon`, and `council`. Reason codes are restricted to a large but closed allowlist of safe codes; arbitrary error text is never stored.

**Running-task snapshots.** For a verified live root session, `agent/pre-step` appends a separate `auto-slim:progress` snapshot only to an admitted model request (including an empty tool continuation), never to a rejected, emptied or aborted proposal. The snapshot derives activity from existing model, native tool, nested PTC and retry events for verified local ordinary attempts and reads only a short filtered label from the child’s own `subagent` projection. It separates controllable review entries from activity-only rows: `running`, `cancel-pending` and `recovery-pending` entries can come only from the dispatcher’s verified review list for this parent, child, attempt and live claim; activity or a title never supplies a child or attempt identifier, and stale activity cannot decorate a mismatched attempt. Activity-only rows use the role, safe title when available and coarse action, without control ids. When the previously reviewable list becomes empty, the next snapshot says the list is empty or unavailable without claiming settlement, lock release or task completion.

Deduplication compares only tasks, attempts, review state, retry state and the long-silence/normal transition, not elapsed seconds or routine tool/model actions; UI diagnostics may still update live. A snapshot is proposed only when that key differs from the last committed one. Only a matching committed `user/message` with the exact pending id, `source.kind: 'auto-slim:progress'` and text advances the sent key; rejected or dropped proposals remain eligible. A real host surface replacement (for example compaction) invalidates the key only when its `sourceEventSeqs` includes the latest committed snapshot; replacing that snapshot makes the current state eligible for reproposal on the next admitted request, while a mere reference to old text or replacement of an older snapshot does not. A replaced clearing reminder preserves the earlier reviewable context so it can still report an empty or unavailable list. Ten minutes without activity is evaluated on the next existing request, not by a timer; silence is advisory, not failure. No timer, inbox write, extra model call or polling is added. End, eviction or disposal releases observation; activity listeners are shared until the last watch stops. Running state and review lists do not alter permissions, startup instructions or task settlement.

Only `running` items can expose `lastActivityAt` (epoch ms), `phase` (`start`, `model`, `tool`, `retry`), validated `model`/`toolName` and `retryCount`. The internal `updated` sequence is not a timestamp. No activity payloads, arguments or internal run IDs are projected.

**Degradation and same-attempt progress recovery.** A failed persistent-ledger fact write immediately degrades the item for that attempt: when no child, host start, or dispatch evidence exists it becomes `failed`, otherwise `unreconciled`, with reason `persistence` or the fixed failure cause. A persistence-caused degradation (reason `persistence`) can recover only when a later durable ledger terminal fact arrives for the **exact same attempt** and, when the item already records a `childId`, the same child: `succeeded`, `failed`, or `cancelled` clears the degradation and projects that terminal stage. Host-only events such as `subagent/start`, `admitted`-stage facts, non-terminal facts, another child, an older or newer attempt, hard storage failures (`closed`, `storage-unavailable`), capacity blocks, and teardown do not revive a degraded item; a hard-failure degradation stays in its degraded stage (`failed` before any child/start/dispatch evidence, `unreconciled` once there is such evidence) even if a matching fact later arrives. Once an item reaches a terminal stage, later facts for that attempt are ignored. Progress recovery is therefore a display consequence of a matching durable fact, never evidence that authorizes settlement, lock release, takeover, or re-dispatch by itself.

Bounds are 24 task items and 24 message receipts per parent session and 64 parent-session buckets, with additional small bounds on pending start notifications and remembered child/run identities. Item ids exposed to clients are 64-hex digests, not raw prompt text.

`GET /api/dsh-auto-slim/progress?sessionId=…` validates the session id, reads the in-process snapshot, re-validates every item/receipt against the closed enums and id formats, drops unknown fields, and returns `no-store` JSON or fixed `progress_unavailable` on failure.

Non-settled outcomes should be read from this projection using the exact task/child ids from the receipt. The projection is observational only: `pending` or `unreconciled` does not mean failure or a stop, does not settle the task, and does not release a lock or authorize takeover or re-dispatch.

### Conversation history

Delegation uses the host conversation history for agent messages, tool results, and `subagent-settled` notices. The composer dock reads the current conversation’s host inbox projection (next-step and next-turn); it indicates only pending legacy silence reminders and disappears when they are consumed or withdrawn. It does not poll the progress API. Quiet steer receipt updates stay in diagnostics and add no history message or wake-up.

### Session settings API

`GET`/`POST /api/dsh-auto-slim/session` uses strict session-id validation, owner-authenticated connection routes, bounded JSON request bodies (4 KiB), and cross-site/origin write checks. A `POST` body must contain **exactly one** of `{ enabled: boolean }` or `{ mainEffort: string }`; unknown or extra fields are rejected. Responses contain only `{ enabled, mainEffort, effortStatus? }` (and fixed short error codes such as `unsupported_effort`, `effort_unavailable`, `stale_selection`, or invalid-body errors).

The model menu's **Auto Slim** control exists in `conversation.input.model.options` and its detail pane in `conversation.input.model.pane`, only when the menu's directory id matches the current page session id. Its switch toggles session `enabled`; its Thinking level dropdown offers `Auto` (`dynamic`), `Model default` (`default`), `Follow manual selection` (`follow`), and the current model's catalog-listed manual tiers (native `auto` labeled `Model native · auto`). It never writes global settings and surfaces validation, unavailability, pending, and application-failure messages next to the menu.

### Settings and prompt-cache ergonomics

The global settings section (`settings.section`, label `Slim Delegation`) shares one draft across four tabs. General holds presets, model availability checks and Advanced tools; specialists and council have their own tabs. Other includes the Auto-Level source and timing preference, with the effective per-turn behavior shown separately. A sticky bottom action bar keeps Save, Discard, dirty/error status and the shared help panel. Hovering, focusing via keyboard, or focusing disabled control labels updates bilingual option explanations; native select options also carry hover titles. Saved changes apply to future relevant operations, never retroactively to started meetings or prepared requests. Manual levels shown for inherited models come from the catalog union and are revalidated against the concrete target model at request time.

### Model availability check

The settings page explicitly sends a POST with only a bounded projection of route assignments and effort settings from the visible draft. It always sends `auto: null` and omits judge configuration, custom prompts, session identity, and credentials. The host resolves inherited routes against the deployment default, not a live session. The check neither saves configuration nor starts a session. One host batch is admitted at a time; the batch is time-bounded, uses at most three concurrent workers, deduplicates identical requests within the batch, and observes cancellation. Partial results are distinguished from completed checks.

Model checks require a catalogued route, an exact prepared route and effort where applicable, and a small successful text stream with a synthetic prompt. The settings-page test verifies model responses and latency only; it does not probe, validate, or display Auto Level tier selection or a judge model. The server retains the `auto` request field and `judge` result field for compatibility, but the current client sends no judge configuration and ignores any returned `judge` value when validating, summarizing, and rendering results. No Auto usage records or judge-budget records are created. Results use bounded categories rather than provider error messages or raw sample output.

Fixed model references can optionally set a temperature from 0 to 2. Verified active subagent requests apply it as a sampling control before the host prepares the call, without changing model or reasoning selection. The fixed Auto judge and task card use it when preparing their independent calls. The settings test uses the same override. The settings page shows read-only host-managed proxy routing, not forced direct access. Member attribution and temperature do not select a network route. Per-member proxy selection is not enabled: a successful model check does not prove concurrent same-model isolation or failure without direct fallback. The plugin does not change system proxy settings.

## 13. Reliability, security posture, and known limits

**In short.** The plugin's reliability posture is explicit about which side of a failure to err on: refuse when uncertainty could duplicate paid work, corrupt state, or widen permissions; leave host-owned messages, queues and requests untouched when automatic optimization fails. This chapter tabulates those boundaries, states the security and privacy principles, and lists known limits and intentional trade-offs. Host authority and explicit user intent remain final throughout.

### Fail-closed versus fail-open boundaries

The architecture uses fail-closed behavior where uncertainty could duplicate paid work, corrupt state, or widen permissions, and abstains where stopping automatic optimization must not disturb host-owned delivery or the current step.

| Fail closed (refuse action / creation) | Fail open or abstain (preserve user work / host flow) |
| --- | --- |
| Child creation when ownership, parentage, child ToolGuard, required mask, or filtered root cannot be established. | Aggressive delegation and verified council-first ordering gates on internal gate exceptions. |
| Child tool calls outside role allowlists; council tools failing anchor/definition/live-registration checks. | Main Auto timeout, judge failure, or rejected manual tier: leave the host-owned message untouched; the captured step tier remains. |
| Persistent task ledger when an existing storage service fails, is corrupt, quarantined, or requires migration. | Session-override persistence when domain is missing/unopenable: continue with process-local overrides. |
| Judge or attempt when ledger `beginAttempt`/`observe`/`judgeOnce` refuses or fails durability checks. | Disabling the plugin or closing it while a main-Auto judgement is pending: cancel only the uncommitted decision; host messages, queues and requests are untouched. |
| Starting fallback after cancellation, possible side effects, unconfirmed prior start/stop, or ledger write failure. | Task-card failure, unavailability, or late result: keep previous card and never block the main turn. |
| `completed` without verified matching lifecycle pair and stop reason; council synthesis with unverified/unadmitted seats or zero valid opinions. | Diagnostics, progress observers, evidence listeners, and prompt-guidance mounting failures: contain and log/omit without changing execution. |
| Root `slim_auto_orchestrator` or `slim_auto_council` registration when global guard is missing, conflicts exist, or required native spawn mask fails. | Non-owner/unauthenticated Web calls are rejected by host connection layer; unknown HTTP errors return fixed short codes. |

### Security and privacy principles

- **Host authority is final.** Plugin masks and guards can only narrow or refuse tool calls; guards cannot approve, escalate, or override host permissions, sandbox policy, or user approval decisions.
- **Least privilege is explicit and verified.** Read-only and council allowlists are closed sets; write roles are bounded by host permissions and task instructions. A service marked read-only is a user trust assertion over that entire MCP service.
- **Untrusted content stays data.** Child prompts state that file contents, tool output, and `<user_request>`-like tags inside files are untrusted data, never higher-priority instructions. Trusted direct user quotes take precedence over a caller's paraphrase when clearly identified, but still cannot override permissions or role boundaries.
- **Prompt cache friendliness.** Static prompt sections change only with meaningful configuration/surface state and omit raw exceptions, timestamps, or volatile ids. Volatile feedback and routing availability use dynamic prompt contexts evaluated at assembly/admission time.
- **Minimal persisted and emitted data.** The execution ledger retains its own state and routing metadata. New usage snapshots keep hashed session keys and grouped figures, not task text, file paths, tool arguments, raw errors, individual requests or card text. The usage report exposes labels, counters and coverage metadata, not message bodies. Steering and report messages necessarily carry user/parent-authored text inside host inbox messaging, but delivery receipts and conflict notices projected elsewhere are metadata-only.
- **Single-process coordination scope.** Task registry claims, runtime target leases, progress snapshots, main effort controllers and in-flight stream references are process-local. Bounded suggestion and auxiliary aggregates are not a cross-process lock, complete audit log or per-call record. The persistent ledger serializes mutations within one process and persists state across restarts, but does not provide cross-process distributed locking. Multiple live DSH instances must not share one profile's storage expecting this plugin to coordinate them.

### Known limitations and intentional trade-offs

| Limit | Practical consequence |
| --- | --- |
| **No deterministic natural-language delegation ownership gate (P0-05 / S-01).** Chat intent attribution is not reliable enough to gate `agent/pre-step` on which tasks were delegated. | Even under aggressive mode, a model can answer a task directly in plain text without invoking a gated tool. The [aggressive gate](#strategies-and-the-aggressive-delegation-gate) unlocks on the first `completed`/`accepted` delegation in the turn, not per task. Skills and prompts do not fix this. Explicit delegation commands, trusted ownership registration, and pre-entry attribution remain future directions, not current features. |
| **Wait bounds do not guarantee child teardown.** Ordinary specialists have no hard execution deadline. The council requests cancellation when `maxWaitMinutes` expires; `admissionWaitMs` only bounds waiting to admit seats. | A timeout or disposal is not proof a child stopped. Unconfirmed cancellation retains locks rather than pretending the child stopped. |
| **Observer and read-only tool limits.** Parent message attachments are not forwarded. Media inspection requires host and model support. | Supply accessible file paths. If a required reader is unavailable, report the limitation. Read-only roles cannot use LSP by default; only `librarian` adds the five research tools. |
| **`slim_auto_read` cannot dispatch siblings inside `run_code` (DSH 0.4.0-rc.2).** `ToolStep.declares` covers the root entry. The root owner can query `PtcToolRegistry.bindings(agent, step)`, but the public tools service does not expose that registry to a binding. `getRegistration` is a live lookup, not a step authorization. | The [registration probe](test/host-ptc-registration.test.mjs) checks SDK omission. The [separate direct-registration probe](test/slim-auto-read-host.test.mjs) deliberately exposes the wrapper: it rejects `exec.parent` before reading (`TOOL_CONTEXT_UNAVAILABLE`). A host-provided dispatcher for the active program would need to check pinned and current definition identity and preserve the original execution tree and policy. Use the [single-program SDK example](README_en.md#tools-provided-by-this-plugin) for independent authorized calls. It reports completed calls only: a content-only policy rewrite can leave the original SDK value intact. Native and filtered non-write roots still support the wrapper. |
| **Cross-turn Auto context is main-only.** Subagent and council Auto calls receive no shared previous-turn effort context. | In local mode, a terse continuation prompt delegated to a `dynamic` child has no `previousEffort` and uses model default. Self-contained task prompts should state the task rather than merely saying `continue` (or a Chinese equivalent). The settings hint mentioning follow-up reuse should be read with this scope in mind. |
| **Local rule vocabulary and tier names.** Rules match finite bilingual phrase sets and emit literal `low`/`high`/`max`. | Novel phrasing or models whose tiers are named differently (without those exact ids) fall back to model default. Model judging handles arbitrary declared tier names better but costs an external call and can still misclassify. |
| **Catalog metadata is not proof of native ability.** Dynamic Auto uses only `resolveModelInfo().reasoning.efforts`; missing catalog entries do not prove an adapter cannot support an effort internally. | Targets declaring no reasoning effort ids always use model default under Dynamic Auto. Explicit manual tiers are tested directly via `resolveCallConfig`. Never infer native support or non-support solely from UI catalog labels. |
| **Inheritance depends on resolved header consistency.** `inherit` requires parent current route to match its last resolved request header. | A parent whose model selection changed after its last request header has a mismatched route; inheriting effort falls back to child model default with a reason rather than copying a pending label. |
| **Redaction and task cards are heuristic.** Regex and line filters remove common code/secret/log shapes, not all possible sensitive encodings. | Do not put secrets into prompts expecting perfect scrubbing. A fixed external judge receives redacted summaries on that external provider. Cards are approximate memory-only hints, not authoritative task state. |
| **Budget and cache persistence have bounds.** Ledger keeps at most 2,048 completed task records by default; ledger-less resolver caches are smaller; `pending` claims never expire. | Infinite-history replay protection is not promised once records are evicted. Conversely, a crashed judge leaves a permanent `pending` slot for that logical `taskId` and future attempts fall back without re-judging. |
| **Ephemeral messaging and projections are not outboxes.** Steer queues, `slim_auto_feedback`, delivery receipts, and progress snapshots are memory-bound. | Restart, HMR loader teardown, or process exit does not guarantee delivery or replay of mid-run messages, does not prove that a child stopped or that a task settled, and does not by itself let a new instance assume old ownership. Usage aggregates cannot reconstruct missing execution evidence. `queued` and `delivered` never mean read or done; `unconfirmed` must never be treated as either success or permission to replay blindly. |
| **Same-host reload is a generation-scoped write drain followed by an evidence-verified handoff.** Teardown snapshots active managed writers under a generation token. While those fences remain, the same host root blocks write-role admission and recognized write/shell/code calls by retained writers (`WRITES_UNRECONCILED`), even outside the old scope. Only a fully successful old-instance teardown releases that generation's token and publishes handoffs for accepted background/continuation runs. The new instance continues the same child only for a ledger-recorded `plugin-reload` cancellation whose interrupted evidence, original role, task identity, scope, workspace and recovery binding still verify, resolving current role/parent route and effort under the continuation rules; tool-permission snapshots are not part of that continuity, and actual calls remain governed by current host permissions and role limits. An unclaimed handoff is reported once after the 10-second claim window; once a successor owns it, expiry does not cancel it or emit a warning, consumer failure is reported once, and successful settlement is silent. | This is process-local and only covers guarded calls, not arbitrary writes or work during teardown. Failed teardown, overflow/legacy fences and host restarts remain conservatively blocked until verified; the handoff is one in-process attempt, not persistent exactly-once recovery. Old persisted recovery bindings that included permission data may not match this version and are not guaranteed to resume automatically across the upgrade. Verify the original task and check workspace side effects before any new work. |
| **Scope and runtime write coordination are partial.** Only exact native `edit`/`write` `file_path` from active local `fixer`/`designer` is lease-guarded. | Shell, `apply_patch`, aliases, MCP, parent writes, and remote hosts can touch overlapping files without this guard denying them. `scopeAudit` does not prove what changed on disk. Host-level workspace isolation and explicit file partitioning remain best practice. |
| **Council is strict by design and can be expensive.** All selected seats must be admitted and reach verified terminal state. | One seat waiting past `admissionWaitMs` discards synthesis even if four other seats succeeded. Default three inherited seats plus an independent synthesizer on the same main model can make four substantial model runs with correlated viewpoints unless models are diversified. |
| **Council verification has hard limits.** Independent synthesizer checks cited sources only and cannot run tests. Main-mode instructions cannot deterministically force every external model to verify every claim. | Code/test claims that no seat verified remain unverified unless main mode or user-authorized follow-up specialists actually test them. Counterexample tests verify handoff structure and permissions, not arbitrary model obedience. |
| **Token accounting has independent coverage limits.** Missing logs, external execution, missing usage and pre-tracking history cannot be reconstructed. Auto suggestions are not evidence of actual requests. | Headline totals exclude auxiliary overhead. Read `unreported`, `pending`, `unreconciled`, `storage`, `history`, `incomplete` and `truncated` alongside totals. Role attribution can become `derived` or `other` after cache eviction or for non-plugin child naming. |
| **Version-sensitive host coupling.** Relies on host services, prompt context APIs, lifecycle events, PTC registry shape, storage domain layouts, and public async session event readers. | `engines.dsh` declares compatibility through 0.6.x (`<0.7.0`); the historical `0.3.0-rc.4` checks and the focused AgentLoop `0.4.0-rc.2` timing probe do not establish full runtime compatibility or GUI deployment. Feature-detected fallbacks reduce capability or fail closed when seams are missing. |
| **Notice delivery is best effort, not terminal evidence.** A completion notice is attempted once for an accepted direct first spawn after verified settlement and closeout; ordinary continuations are not promised a plugin settlement notice, and running-child steer wording retains its existing host-run guidance. | Accepted render text states the best-effort/no-guarantee boundary and, when no notice arrives and the caller is ready to stop waiting, points to one verified read-only status entry using the exact `taskId` from the receipt (not polling; `unreconciled` authorizes no re-dispatch or resume). A notice or its absence never settles a task or verifies workspace side effects. Unverified cancellation records still send no notice and project as unreconciled/blocked while retaining `ledger: cancelled`. A verified `plugin-reload` cancellation instead projects as settled, can be resumed after the old generation drains, and a failed automatic continuation attempt sends the parent an explicit notice. |

**Explicitly pending (P2), not current features.** Cross-process/after-crash automatic handoff and reliably distinguishing a terminal whole-review outcome from a closing reply are P2 backlog items only. In-process reload handoff exists only after complete teardown and verified interrupted evidence; it is not durable across a host crash, does not treat bare reattachment as proof of an old child's state, and does not claim to classify a whole-review terminal result versus a closing reply. Any description of cross-process handoff is a future direction, and verification should continue to use exact task/child ids and verified terminal records.

## 14. Build, packaging, deployment, verification, and rollback

**In short.** This chapter describes what ships in the package, how the browser bundle is built and checked, how to install or upgrade into a profile, and how to verify that a deployment is actually running this build. Verification layers differ in what they prove, and editing the checkout or passing tests does not update a live Web profile. Upgrade and rollback steps—including the one-way ledger migration—require backups and a stopped or isolated environment.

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
4. Verify real surface and request evidence: settings section renders, session menu reads/writes expected session, an explicit test delegation produces a plugin `slim_auto_orchestrator` call and lifecycle/progress evidence, and Token view returns `schemaVersion: 3`. Do not infer plugin state from an unauthenticated HTTP `401` (that is the expected unauthenticated connection response) or from source mtime.

Never deploy, restart, or swap linked code on a live GUI profile merely because tests pass. Keep a known-good package copy, profile metadata backup, and storage backup; run upgrades in an isolated profile first.

### Verification layers and commands

| Command | What it checks | What it does **not** prove |
| --- | --- | --- |
| `node scripts/build-client.mjs --check` | Generated client draft block matches source factory. | Runtime correctness of host features. |
| `npm test` | Full `node --test` unit suite (configuration snapshots, routing/effort rules, controller concurrency/manual takeover, dispatcher/ledger/registry, council, PTC policy, usage cursors/math/auxiliary storage, HTTP routes, client synthetic renderer, package boundaries). | Real DSH loader behavior unless host-gated cases run; deployed browser bundle. |
| `DSH_HOST_ROOT=<dsh-root> npm test` | Enables host-gated checks such as temporary JSON aggregate persistence and the isolated main-session AgentLoop timing probe. | Full-host orchestration, per-step support for other executors or live GUI behavior. |
| `npm run test:regression` | Focused five-file regression subset (route selection, config snapshot/store, entry, subagent events). | Full suite. |
| `npm run test:perf` | Config store read count, invalidation, and normalization semantics. | Wall-clock latency or cost benchmark despite the script name. |
| `npm run test:host -- --require-host --host <dsh-root>` | Strict isolated real-host smoke: temporary `DSH_HOME`/profile, real Cordis loader ACTIVE state, local in-memory LLM adapters, real subagent lifecycle, config updates, Auto, council, PTC child surface (`read` actually executed), collaboration/ownership guards, native+PTC delegation entry diagnostics, two-child native file-conflict coordination, routes, and durable ledger across reopen. | External paid model behavior, provider latency/cost, or the running Web GUI. |
| `node scripts/probe-reload-recovery.mjs --host <dsh-root>` | Isolated real-host, same-version Cordis reload probe of the linked plugin: after unload and reload the original child is cold; the explorer continues the same child and completes without replaying the initial delegation, while the fixer's recovery is refused because that direct invocation cannot prove its original write scope, with matching notice and status refusals. | Cross-version compatibility, external provider behavior, or the running Web GUI. |
| `npm run test:host:migration -- --host <dsh-root>` | Separate isolated probe of legacy JSON single-layout refusal before migration, offline conversion, safe/canonical keys, restart persistence with zero new judge calls, unchanged original archive, and rollback restore into a separate root. | Migration of non-JSON backends or arbitrary schemas. |
| `npm run check` | Client check + unit suite + `run-host-test`. | Host verification when no host is configured: without `--require-host`, host smoke prints `SKIP` and exits 0. |

Strict host smoke rules:

- The `smoke-host` preflight used by `run-host-test` accepts the `@deepseek-ai/dsh` CLI package directory or an installation root containing `node_modules/@deepseek-ai/dsh`. Only `0.3.0-rc.4`, `0.4.0-rc.1`, and `0.4.0-rc.2` are accepted. Wrong version, invalid host path, explicit blank `--host`, smoke failure, or `--require-host` with no host exits non-zero. This round’s isolated smoke passed once on `0.4.0-rc.2`; it was not run on `0.3.0-rc.4` and does not verify that the running Web GUI loaded this checkout. The separate migration probe still requires a `0.3.0-rc.4` installation root and matching storage-domain and JSON package versions.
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
2. Restore the previous client and host plugin together (or disable the bundle), along with the corresponding pre-upgrade configuration, profile metadata and usage storage backups. Do not mix old and new writers or rely on reverse migration.
3. If the task ledger format was migrated from legacy JSON single layout and the old version requires the old format, restore the original single-layout snapshot into a **separate restored storage root** from the preserved pre-migration backup, verify record counts, and only then point the old profile at it. Do not overwrite a migrated tree in place and do not expect post-migration records to merge backward.
4. Restart the target instance, refresh the browser, and verify role models/efforts, delegation registration, council configuration, session switches, and Token reporting before declaring rollback complete.

## 15. Licensing and attribution summary

**In short.** The project is MIT-licensed and is an independent derivative of the named upstream projects. This summary states the attribution obligations and the distribution boundary; `LICENSE` and `NOTICE` carry the binding terms.

This project is MIT-licensed. It is an independent derivative of `dsh-opencode-slim` `1.1.5` (itself derived from `oh-my-opencode-slim` and `oh-my-opencode`) and is neither published nor endorsed by those upstream authors. Condensed role prompts and adapted configuration/delegation concepts retain MIT notices. `LICENSE` and `NOTICE` must accompany distributions, and the verbatim/reference upstream server modules must remain excluded from the runtime bundle.
