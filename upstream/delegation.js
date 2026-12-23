// Delegation wiring for dsh-opencode-slim (ticket 06, delegation trunk).
//
// Two host behaviors, driven by the live volatile config (index.js Config):
//
//   1. Parent-less agents (main sessions) get the `orchestrator` tool plus a
//      routing prompt section — but only while the plugin master is on, at
//      least one specialist is enabled, and the host's `spawn` subagent
//      provider is registered. The section's text function re-reads the live
//      config on every assembly, and a `loader/volatile-update` sync detaches
//      the tool itself from sessions that already carry it when delegation
//      stops being live mid-session (restoring it when it goes live again):
//      toggling specialists or the master applies within the same session.
//      The tool's `execute` still re-reads the live config as a second gate,
//      rejecting disabled specialists with an actionable message.
//
//   2. Children the plugin itself spawned (matched by pre-reserved child ids)
//      get exactly one thing plus, for the read-only specialists (侦察/顾问/
//      观察), a tool allow mask on the child's own scope: every global tool
//      outside the allow list becomes invisible to the child, including tools
//      registered later. Non-plugin children keep neither the tool, the
//      section, nor any restriction.
//
// Design notes (decided in the ticket):
//
//   * Registration topology happens at agent creation — the `agent/created`
//     listener is the only seam for attaching a NEW surface. A main session
//     that already existed before the plugin loads (or before the master is
//     switched on) picks the tool up on its NEXT session creation, not
//     retroactively; within an existing session the surface tracks the live
//     config through the volatile-update sync (tool removal/restore above).
//   * Child ids are globally unique (`slim-<uuid>`) because the host rejects
//     a child id that matches any resident agent, session, or persisted
//     history entry (SubagentError DUPLICATE_CHILD).
//   * Names follow the spec (specialist code, `-2`/`-3` on collision). The
//     plugin keeps its own per-parent in-memory name ledger to skip known
//     names, and retries on the host's DUPLICATE_AGENT_NAME error code, which
//     is thrown before any state is reserved — retrying with the next suffix
//     is safe.
//   * Model assignment (ticket 07/05): each specialist's live `model`/`effort`
//     assignment (plus its ordered `fallbacks` chain, up to MAX_FALLBACKS=3
//     entries of {provider, model, effort}) is read per
//     delegation call and shipped to the spawn spec as `agentOptions` (DSH
//     `AgentOptions`: {provider, model, reasoningEffort?}): `inherit` omits
//     the field entirely; 「默认」 effort sends the model only. Before
//     spawning an assigned route, the same pre-spawn preflight the built-in
//     subagent tool runs is executed — `llm.resolveCallConfig`
//     (@deepseek-ai/dsh-tool-subagent model-selection.ts:173-193 → dsh-llm
//     index.ts:913), which rejects unregistered providers (NO_ADAPTER),
//     unknown models (UNKNOWN_MODEL) and unsupported efforts
//     (UNSUPPORTED_REASONING_EFFORT) before any child exists. A preflight
//     failure walks the full chain 指派模型 → 备选模型₁ → … → 跟随主会话
//     (ticket 05 fallback chain): the entries are preflighted in order with
//     the same helper and the child spawns on the first one that passes
//     (with its effort); only when no configured route survives does the
//     child spawn on the parent's route. The tool result always names the
//     route actually used and carries every failed entry's reason.
//     Runtime-only model failures (ticket 16): the child still
//     settles with stopReason 'error' and the subagent manager injects the
//     settlement notice into the parent's inbox
//     (@deepseek-ai/dsh-subagent manager.ts:1104-1141,
//     continuation-messages.ts:106-176) — the plugin never intercepts that.
//     On top of it the plugin watches the activation's own `result` promise
//     (the host resolves it only AFTER the settlement notice: the manager's
//     settle order is notify → lifecycle event → result), and respawns the
//     specialist on the first chain entry past the route it actually ran on
//     (spawnArgs.nextRouteIndex) when the child ended in error and that
//     entry's route preflight passes at respawn time; the respawned child
//     re-arms the same watcher one entry further, so a chain of N entries
//     tolerates at most N runtime failures in total (each respawn continues
//     past the route that just failed). A cancelled delegation (signal
//     aborted) is not resurrected either, and a spawn that already exhausted
//     the whole chain at preflight time (parent route) leaves nothing for
//     the watcher to continue on.
//   * The assignment is never checked against the 「子代理委派」 page's model
//     whitelist: that Session policy gates only explicit per-call selection
//     (model-selection.ts:100-128 `requestedAgentOptions`); configured values
//     flow straight to the preflight + spawn, per spec B.

import { randomUUID } from 'node:crypto';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  AGENT_IDS,
  MCP_TOOL_PREFIX,
  activeSchemeOf,
  isAlwaysQueryService,
  isQueryToolName,
  normalizeAssignment,
  normalizeConfig,
  normalizeExternalToolPolicies,
  normalizeExternalTools,
} from './config.js';
import { SPECIALISTS, buildSpecialistPrompt, buildRoutingText } from './specialists.js';
import { rootOf } from './root-context.js';

/** The host spawn backend this plugin delegates through (ships with DSH). */
const SPAWN_PROVIDER = 'spawn';

/** The host fork backend for context-inheriting hand-offs (ticket 03; the
 * @deepseek-ai/dsh-subagent-fork-in-process package registers under this
 * name by default — its config `providerName: z.string().default('fork')`,
 * src/index.ts:35). */
const FORK_PROVIDER = 'fork';

/**
 * Ticket 03: the fork receipt note — what the child inherited, what it
 * cannot see (parent turns after the one-time snapshot), and which
 * assignment feature is intentionally off (ADR 0011 keeps the route
 * identical to the parent's so the KV-prefix reuse is real).
 */
const FORK_NOTE =
  '已按延续模式派发：子代理一次性继承本会话至派发时刻的已完成对话前缀（之后父级的新进展不可见），' +
  '运行在主会话同一模型路由上（专家模型指派与备选链不生效）。' +
  'Results arrive later as a completion notice from the child.';

/** Model-facing tool name; also the tool section's tool name in the schema. */
export const DELEGATE_TOOL_NAME = 'orchestrator';

/**
 * Long-running host errors carry a `.code`; DUPLICATE_AGENT_NAME means the
 * requested child name is taken by a previous delegation of this parent
 * (persisted catalog). The throw happens before any state reservation, so
 * bumping the numeric suffix and retrying is safe.
 */
const DUPLICATE_AGENT_NAME = 'DUPLICATE_AGENT_NAME';
const NAME_ATTEMPT_LIMIT = 99;

/**
 * Read the live config as the plain snapshot the pure layer expects, then
 * return the normalized active scheme (or null when there is none — a
 * disabled master switch or a config with no schemes). Shared prologue of
 * enabledSpecialists and specialistAssignment.
 *
 * @param {{ enabled: {get(): boolean}, activeScheme: {get(): string}, schemes: {get(): unknown} } | undefined} config
 * @returns {object | null} The normalized active scheme, or null when none.
 */
function liveActiveScheme(config) {
  const snapshot = liveConfigSnapshot(config);
  if (snapshot === null) return null;
  // Normalize first: a user-written scheme may omit specialist entries, and
  // the pure layer's contract is that missing entries mean factory defaults.
  return activeSchemeOf(normalizeConfig(snapshot));
}

/**
 * Unwrap the volatile Config the host hands apply() into the plain snapshot
 * the pure layer expects. Every declared field arrives as a Volatile ref
 * ({get()}), so a bare `normalizeConfig(config)` sees refs where it expects
 * values: Array.isArray(schemes.get) is false, the scheme list silently
 * empties and the active scheme falls back to factory defaults — the face
 * then reports 跟随主会话 for assignments the settings page clearly shows.
 * A plain-object config (tests, minimal fake hosts) passes through
 * untouched, so both shapes stay readable through one helper.
 *
 * @param {{ enabled?: unknown, activeScheme?: unknown, schemes?: unknown } | undefined | null} config
 * @returns {object | null} {enabled, activeScheme, schemes} plain values, or null without a config.
 */
export function liveConfigSnapshot(config) {
  if (config === undefined || config === null) return null;
  const read = (field) => (field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field);
  return {
    enabled: read(config.enabled),
    activeScheme: read(config.activeScheme),
    schemes: read(config.schemes),
  };
}

/**
 * Read the live config as the plain snapshot the pure layer expects, then
 * return the enabled specialists of the active scheme, in AGENT_IDS order.
 * Unknown specialist ids in a scheme are ignored.
 *
 * @param {{ enabled: {get(): boolean}, activeScheme: {get(): string}, schemes: {get(): unknown} } | undefined} config
 * @returns {Array<{code: string, name: string, readOnly: boolean, duty: string}>}
 */
export function enabledSpecialists(config) {
  const scheme = liveActiveScheme(config);
  return AGENT_IDS.filter((id) => scheme?.specialists?.[id]?.enabled === true).map(
    (id) => SPECIALISTS[id],
  );
}

/**
 * Read the live model assignment of one specialist from the volatile config
 * (fresh on every call, so a settings change applies to the next delegation).
 * Returns the normalized assignment ({enabled, model, effort, fallbacks,
 * externalTools}) or undefined when the active scheme has no
 * entry for the code — note that normalizeAssignment coerces a malformed model
 * ref back to 'inherit', so a hand-edited scheme can never leak a broken route
 * into the spawn spec.
 */
export function specialistAssignment(config, code) {
  const scheme = liveActiveScheme(config);
  const raw = scheme?.specialists?.[code];
  return raw === undefined ? undefined : normalizeAssignment(raw);
}

/**
 * Map one assignment onto the spawn spec's `agentOptions` (ticket 07 matrix):
 * `inherit` → undefined (no field at all, the child follows the parent's
 * route); a concrete model → {provider, model}; effort 「默认」/'default' →
 * model only. A non-default effort id is passed through verbatim — the
 * preflight below is the authority on whether the route actually supports it.
 */
export function assignmentAgentOptions(assignment) {
  if (assignment?.model === undefined || assignment.model === 'inherit') return undefined;
  return {
    provider: assignment.model.provider,
    model: assignment.model.model,
    ...(assignment.effort === 'default' || !assignment.effort ? {} : { reasoningEffort: assignment.effort }),
  };
}

/**
 * Map one assignment's fallback chain onto the same spawn `agentOptions`
 * shape (ticket 05, replacing ticket 15's single slot): every concrete
 * entry of `fallbacks` (provider and model both set), in list order; an
 * entry's effort rides along like `fallbackEffort` did. The list is the
 * ordered candidate set the preflight walk and the runtime respawn
 * continue down. The chain is inactive whenever the primary model is
 * 'inherit' — the chain 指派模型 → 备选模型₁ → … → 跟随主会话 only ever
 * starts from an assigned route (spec D: 跟随主会话 has nothing to fall
 * back from, and the chain is locked in the UI for it).
 */
export function assignmentFallbackChain(assignment) {
  if (assignment?.model === undefined || assignment.model === 'inherit') return [];
  return (assignment.fallbacks ?? [])
    .filter((entry) => entry.provider !== '' && entry.model !== '')
    .map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      ...(entry.effort === 'default' || !entry.effort
        ? {}
        : { reasoningEffort: entry.effort }),
    }));
}

/**
 * Human-facing description of one resolved spawn-options route, for the tool
 * result's `model` field and the fallback notes: 「跟随主会话」 or
 * `provider/model` with an effort suffix when one was assigned.
 */
function describeSpawnRoute(options) {
  if (options === undefined) return '跟随主会话';
  const base = `${options.provider}/${options.model}`;
  return options.reasoningEffort === undefined ? base : `${base} (effort ${options.reasoningEffort})`;
}

/**
 * One-line reason for a failed route preflight. Host LlmErrors carry a stable
 * `.code` (NO_ADAPTER / UNKNOWN_MODEL / UNSUPPORTED_REASONING_EFFORT / …);
 * leading with it keeps the note greppable without parsing prose.
 */
function describeRouteFailure(error) {
  const text = error?.message ?? String(error);
  return error?.code === undefined ? text : `${error.code}: ${text}`;
}

/**
 * Mirror of the built-in subagent tool's pre-spawn preflight
 * (@deepseek-ai/dsh-tool-subagent model-selection.ts:173-193,
 * `preflightChildLlmRoute`): resolve the effective route through the live LLM
 * adapter BEFORE the child is created, with the same effort semantics — an
 * assigned effort wins; on an unchanged route an omitted effort preflights
 * with the parent's effort (spawn has no `agentRouteDefaults`, so
 * `inheritParentReasoningEffort` is always true for our configured
 * assignments); on a changed route the parent's effort is dropped, matching
 * the child-option merge (dsh-subagent child-agent.ts:116-117). Throws when
 * the route is unusable — the caller decides the fallback.
 */
export async function preflightChildRoute(llm, parentOptions, requested, signal) {
  const provider = requested?.provider ?? parentOptions.provider;
  const model = requested?.model ?? parentOptions.model;
  if (provider === undefined || model === undefined) {
    throw new Error('cannot select child LLM values without an effective provider and model');
  }
  const routeChanged = provider !== parentOptions.provider || model !== parentOptions.model;
  const reasoningEffort = requested?.reasoningEffort ?? (routeChanged ? undefined : parentOptions.reasoningEffort);
  await llm.resolveCallConfig(
    { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
    signal,
  );
}

/**
 * Preflight one route and collapse the outcome: null when the route is
 * usable, otherwise its one-line failure reason (describeRouteFailure).
 * Keeps the ticket-15 chain linear — each tier asks this, and the caller
 * only decides where the child actually spawns.
 */
async function routeFailureReason(llm, parentOptions, requested, signal) {
  try {
    await preflightChildRoute(llm, parentOptions, requested, signal);
    return null;
  } catch (error) {
    return describeRouteFailure(error);
  }
}

/**
 * The shape shared by the two route preflights (ticket 07 primary chain,
 * ticket 16 respawn): without the host `llm` service nothing can be
 * preflighted, and that unavailability counts as 「不可用」 for the route —
 * a one-line guard that used to be duplicated at both call sites (ticket 18).
 */
function routeFallbackReason(llm, parentOptions, requested, signal) {
  return llm === undefined
    ? '路由预检不可用：llm 服务缺失'
    : routeFailureReason(llm, parentOptions, requested, signal);
}

/**
 * The doctor endpoint (ticket 04) asks the same question about one route
 * without a parent session: preflight {provider, model, …} against an empty
 * parent route — which keeps the requested reasoning effort and never
 * inherits the parent's — and collapse the outcome to {ok} / {ok, reason}.
 * The llm-missing wording stays in routeFallbackReason so both faces report
 * unavailability with the same line.
 */
export async function doctorRouteVerdict(llm, requested) {
  const reason = await routeFallbackReason(llm ?? undefined, {}, requested, undefined);
  return reason === null ? { ok: true } : { ok: false, reason };
}

/**
 * Walk the full candidate list in order — [primary, ...fallback entries] —
 * preflighting each route with the same helper and returning the first one
 * that survives, with every failed candidate's route+reason recorded for
 * the note. A missing `llm` service fails every candidate without calling
 * anything (routeFallbackReason's llm-missing branch). `usedIndex === -1`
 * means the whole chain failed and the caller spawns on the parent route.
 */
async function resolveSpawnRoute({ llm, parentOptions, candidates, signal }) {
  const failures = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const reason = await routeFallbackReason(llm, parentOptions, candidates[index], signal);
    if (reason === null) {
      return { agentOptions: candidates[index], usedIndex: index, candidates, failures };
    }
    failures.push({ options: candidates[index], reason });
  }
  return { agentOptions: undefined, usedIndex: -1, candidates, failures };
}

/**
 * The tier-note variants of the ticket-05 chain share one head and one tail;
 * this builds them so the copy lives in exactly one place (ticket 18).
 * Single-failure wordings stay byte-identical to the previous inline
 * templates; two or more failed entries compact into one list.
 */
function buildFallbackNote({ failures, usedIndex, candidates, visionCaveat }) {
  const tail = `${visionCaveat}。Results arrive later as a completion notice from the child.`;
  const primaryFailure = failures[0];
  const primaryText = describeSpawnRoute(primaryFailure.options);
  const head = `分配的模型 ${primaryText} 现在用不了（${primaryFailure.reason}），`;
  const fallbackFailures = failures.slice(1);
  if (usedIndex >= 0) {
    // A fallback entry took the spawn: name it, and compact any earlier
    // fallback failures beside it.
    const usedText = describeSpawnRoute(candidates[usedIndex]);
    if (fallbackFailures.length === 0) {
      return `${head}已改用备选模型 ${usedText}${tail}`;
    }
    const earlier = fallbackFailures
      .map((entry) => `${describeSpawnRoute(entry.options)}（${entry.reason}）`)
      .join('；');
    return `${head}已改用备选模型 ${usedText}（此前备选也不可用：${earlier}）${tail}`;
  }
  // The whole chain failed: follow the parent's model, listing every
  // fallback entry that was tried.
  if (fallbackFailures.length === 0) {
    return `${head}已改用主会话的模型${tail}`;
  }
  if (fallbackFailures.length === 1) {
    const only = fallbackFailures[0];
    return `${head}备选模型 ${describeSpawnRoute(only.options)} 也不可用（${only.reason}），已改用主会话的模型${tail}`;
  }
  const items = fallbackFailures
    .map((entry) => `${describeSpawnRoute(entry.options)}（${entry.reason}）`)
    .join('；');
  return `${head}备选模型 ${items} 也不可用，已改用主会话的模型${tail}`;
}

/**
 * Mirror of dsh-subagent's `parentAgentOptionsForDelegation`
 * (child-agent.ts:68-85): the parent's latest request header owns the route
 * after request-time selection; creation options are the fallback. Defensive
 * form so fake hosts (no `requestHeader`) still resolve their `options`.
 */
export function parentRouteOf(parent) {
  const requestConfig = parent?.session?.requestHeader?.()?.config;
  if (requestConfig !== undefined) {
    const { provider: _p, model: _m, reasoningEffort: _e, ...created } = parent.options ?? {};
    return {
      ...created,
      provider: requestConfig.provider,
      model: requestConfig.model,
      ...(requestConfig.reasoningEffort === undefined ? {} : { reasoningEffort: requestConfig.reasoningEffort }),
    };
  }
  return { ...(parent?.options ?? {}) };
}

/**
 * True when the delegation surface should exist: master on, at least one
 * specialist enabled, and the spawn provider registered.
 */
export function delegationLive(config, subagents) {
  if (config?.enabled?.get() !== true) return false;
  if (enabledSpecialists(config).length === 0) return false;
  if (subagents === undefined || typeof subagents.getProvider !== 'function') return false;
  return subagents.getProvider(SPAWN_PROVIDER) !== undefined;
}

/**
 * Compact runtime identity of a captured service value, for the doctor's
 * capture probe (issue 25 diagnosis). Reports null/undefined verbatim, the
 * constructor name for real objects (a traceable proxy forwards it), or
 * `throw:<message>` when even touching the value throws. String-only output
 * so it rides every strict typert artifact unchanged.
 */
export function describeService(value) {
  if (value === null || value === undefined) return String(value);
  try {
    const ctor = value?.constructor?.name;
    return typeof ctor === 'string' && ctor !== '' ? ctor : typeof value;
  } catch (error) {
    return `throw:${error?.message ?? error}`;
  }
}

/**
 * `describeService` plus whether the spawn provider answers through the same
 * capture right now — the exact read delegationLive makes, spelled out for
 * the doctor view.
 */
export function describeSpawnFace(subagents) {
  const kind = describeService(subagents);
  if (subagents === null || subagents === undefined) return `${kind} (spawn=?)`;
  try {
    const has = typeof subagents.getProvider === 'function' && subagents.getProvider(SPAWN_PROVIDER) !== undefined;
    return `${kind} (spawn=${has ? 'yes' : 'no'})`;
  } catch (error) {
    return `${kind} (spawn=throw:${error?.message ?? error})`;
  }
}

/**
 * Parent-less detection: main sessions have no `parentSession` in their
 * session header. Delegated children carry `parentSession` (and `origin:
 * 'subagent'`), so they fail this check and receive no delegation surface.
 */
export function isParentless(agent) {
  return agent?.session?.header?.parentSession === undefined;
}

/** First line of the task, truncated for the human-facing activation label. */
function firstLine(text, cap = 60) {
  const line = String(text).split('\n', 1)[0].trim();
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
}

/**
 * Spawn one specialist child and return the activation. The prompt carries
 * only the task — the role prompt arrives through the child's prompt section,
 * attached by the `agent/created` listener before the first request.
 *
 * `subagents` is the parent session's own registry, captured at attach time by
 * the wiring and closed over by the tool. It must NOT be re-read here: on the
 * real host the cordis guard rejects service property access from realms that
 * hold no inject grant for it — `parent.ctx.subagents` inside a tool execute
 * throws `cannot get property "subagents" without inject` (the attach-time
 * listener realm is granted, which is why the capture there works and this
 * call site must reuse it). This mirrors the built-in dsh-tool-subagent,
 * whose execute closure also uses the module context resolved by its own
 * `inject` declaration instead of `exec.agent.ctx`.
 *
 * `agentOptions` (ticket 07) is the resolved model assignment or undefined:
 * the field name matches the host seam (`SubagentStartRequest.agentOptions`,
 * dsh-subagent types.ts:172-177), which the spawn backend merges over the
 * parent's route (child-agent.ts:98-119). Omitting it is the documented
 * inherit path — no route fields reach the child at all.
 *
 * `inheritContext` (ticket 03) switches the backend to the host fork
 * provider (FORK_PROVIDER): the child is seeded once with the parent's
 * completed-turn prefix (fork provider `prepareContinuable`), so the task
 * need not restate context. Fork children keep the parent's route (ADR
 * 0011), so `agentOptions` is never sent on this path.
 *
 * `name: null` (ticket 05) opts out of the sibling name while staying
 * parent-delivered — the pipeline courier: its settlement notice is the
 * payload, a stable name would only squat the parent's namespace.
 *
 * `delivery: 'caller'` (ticket 05) marks a pipeline intermediate stage: the
 * host only returns the child's result to the awaiting caller and posts no
 * settlement notice to the parent (dsh-subagent manager.ts:1120), and
 * caller-delivered runs take no requested name (manager.ts:436-438 —
 * 'agent names require a cataloged child'), so name reservation is skipped
 * for this path entirely.
 */
async function spawnSpecialist({ delegation, parent, subagents, signal, specialist, task, cwd, childId, agentOptions, inheritContext, delivery, name: requestedName }) {
  const label = `${specialist.name} · ${firstLine(task)}`;
  const callerDelivery = delivery === 'caller';
  // Fork and plain delegations are named parent-delivery children; `null`
  // opts out (courier), caller-delivery implies unnamed (manager.ts:436-438).
  const named = callerDelivery !== true && requestedName !== null;
  const taken = named ? delegation.takenNames(parent.id) : null;
  let attempt = 1;
  for (;;) {
    const name = named
      ? (requestedName ?? (attempt === 1 ? specialist.code : `${specialist.code}-${attempt}`))
      : undefined;
    if (named && attempt >= NAME_ATTEMPT_LIMIT) {
      throw new Error(`could not find a free subagent name for "${specialist.code}"`);
    }
    if (named && taken?.has(name)) {
      attempt += 1;
      continue;
    }
    try {
      const started = await subagents.startActivation({
        provider: inheritContext === true ? FORK_PROVIDER : SPAWN_PROVIDER,
        label,
        ...(name === undefined ? {} : { name }),
        childId,
        cwd: cwd || undefined,
        prompt: [{ type: 'text', text: task }],
        parent,
        ...(agentOptions === undefined ? {} : { agentOptions }),
        signal,
        delivery: callerDelivery ? 'caller' : 'parent',
      });
      if (name !== undefined) delegation.rememberName(parent.id, name);
      return started;
    } catch (error) {
      if (name !== undefined && error?.code === DUPLICATE_AGENT_NAME) {
        attempt += 1;
        continue;
      }
      throw error;
    }
  }
}

/**
 * Ticket 05: the stage-boundary task prefix and truncation marker. Every
 * non-first stage's task is prepended with the previous stage's text output
 * (the text blocks of `SubagentResult.output: readonly ContentBlock[]`,
 * dsh-subagent types.ts:260-267 + dsh-llm types.ts:69-72), hard-capped at
 * PIPELINE_STAGE_OUTPUT_LIMIT characters — beyond the cap the tail is cut
 * and the marker appended, so one chatty stage cannot drown the next.
 */
const PIPELINE_STAGE_PREFIX = '前一阶段的产出如下（作为你的输入继续，不要重复前一阶段的工作）：';
const PIPELINE_STAGE_TRUNCATED = '\n\n[前一阶段产出超长，已截断]';
const PIPELINE_STAGE_OUTPUT_LIMIT = 8000;

/**
 * Ticket 05 ③: the pipeline receipt note — what happens in the background
 * and how the result arrives.
 */
const PIPELINE_NOTE =
  '流水线已后台串行执行：各阶段产出文本化注入下一阶段任务，最终结果经最后一个阶段的 completion notice 回主会话；' +
  '若中途取消或失败，会有一条如实列出「已完成 / 已取消或失败 / 未启动」的部分完成通知（父级委派被主动取消时仅记录日志）。';

/**
 * Ticket 05 ②: build one stage's full task — the previous stage's output
 * (prefixed, truncated at the cap) ahead of this stage's own text. The
 * first stage's task is returned untouched.
 */
function pipelineStageTask(stage, previousOutput) {
  const output = typeof previousOutput === 'string' ? previousOutput : '';
  if (output.length === 0) return stage.task;
  const body = output.length <= PIPELINE_STAGE_OUTPUT_LIMIT
    ? output
    : `${output.slice(0, PIPELINE_STAGE_OUTPUT_LIMIT)}${PIPELINE_STAGE_TRUNCATED}`;
  return `${PIPELINE_STAGE_PREFIX}\n${body}\n\n${stage.task}`;
}

/**
 * Stage output text: the visible text of one stage's settled
 * `SubagentResult` — `output` is a ContentBlock array, so the text blocks
 * (`{ type: 'text', text }`, dsh-llm types.ts:69-72) are joined; reasoning,
 * image and tool blocks are skipped, an absent array yields ''.
 */
function stageOutputText(outcome) {
  const blocks = Array.isArray(outcome?.output) ? outcome.output : [];
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * Ticket 05 ①: strict semantic validation of the pipeline argument beyond
 * the JSON-schema shape the host already enforces (the tool-schema DSL
 * cannot express minItems): stages must be a non-empty array of {agent,
 * task} rows whose agents are currently enabled specialists. Returns
 * normalized rows; throws an honest error otherwise.
 */
function validatePipelineStages(pipeline, enabledCodes) {
  const stages = pipeline?.stages;
  if (Array.isArray(stages) !== true || stages.length === 0) {
    throw new Error('"pipeline.stages" must be a non-empty array of {agent, task} rows');
  }
  return stages.map((stage, index) => {
    const agent = stage?.agent;
    const task = stage?.task;
    if (typeof agent !== 'string' || enabledCodes.includes(agent) !== true) {
      throw new Error(`pipeline stage ${index + 1}: agent "${agent}" is not an enabled specialist`);
    }
    if (typeof task !== 'string' || task.length === 0) {
      throw new Error(`pipeline stage ${index + 1}: "task" must be a non-empty string`);
    }
    return { agent, task };
  });
}

/**
 * Ticket 06 ②: the honest partial-completion rollup — exactly which stages
 * finished, which failed or was cancelled (with the upstream reason), and
 * which never started. Never claims the whole pipeline ran.
 */
function buildPipelineRollup({ completed, failed, stages }) {
  const done = completed.length > 0
    ? `已完成 ${completed.map((entry) => `${entry.name}（${entry.agent}）`).join('、')}`
    : '无已完成阶段';
  const parts = [done];
  if (failed !== undefined) {
    const stage = stages[Math.min(failed.index, stages.length - 1)];
    const label = stage?.agent ?? '?';
    parts.push(
      failed.kind === 'aborted'
        ? `已取消 阶段${failed.index + 1}/${stages.length}（${label}）：父级委派已取消`
        : failed.kind === 'runner'
          ? `已失败 流水线内部异常（${failed.reason ?? 'unknown'}）`
          : `已失败 阶段${failed.index + 1}/${stages.length}（${label}，stopReason=${failed.stopReason}${failed.reason === undefined ? '' : `，${failed.reason}`}）`,
    );
  }
  const nextIndex = failed === undefined ? stages.length : failed.index + 1;
  const remaining = stages.slice(nextIndex).map((stage) => stage.agent);
  parts.push(remaining.length > 0 ? `未启动 ${remaining.join('、')}` : '无未启动阶段');
  return parts.join('；');
}

/**
 * Ticket 05/06: run one pipeline to completion, detached from the tool call
 * (the receipt returned long before this runs). Stages spawn serially on
 * the shared specialist assembly path (reserveChild + spawnSpecialist, so
 * role prompt, read-only masks and name rules are identical); intermediate
 * stages are caller-delivered (silent) and the final stage is
 * parent-delivered, so the host's own settlement notice carries the final
 * report into the parent session — the plugin adds nothing on top.
 *
 * Stage output flows forward as TEXT only: the previous stage's
 * `SubagentResult.output` is prepended (capped) to the next stage's task;
 * a missing output degrades to an empty string. Stage routes resolve per
 * stage through the same 指派模型 → 备选 → 跟随主会话 chain as single
 * delegations (spawn-anyway semantics; a chain that entirely fails at
 * preflight just follows the parent's route).
 *
 * Terminal semantics (ticket 06): a parent-signal abort stops the launch
 * loop and is recorded in the log only (the user cancelled deliberately);
 * a stage settling with stopReason ≠ 'completed' skips everything after it
 * and its upstream reason is forwarded; any runner exception is swallowed
 * into the same fate. Every non-completed terminal state produces the
 * honest partial rollup via buildPipelineRollup — logged through the
 * injected logger (ticket 18 pattern), and, unless the parent signal
 * aborted, delivered to the session by one tiny courier child whose task
 * is to relay the rollup verbatim (no model synthesis — the plugin does
 * not summarize stage content). A courier spawn failure degrades to the
 * log line alone. This function itself never rejects: the returned
 * promise always resolves, and callers only guard against a synchronous
 * crash before the try.
 */
async function runPipelineStages({ config, getLlm, delegation, parent, subagents, signal, stages, cwd, logger, pipelineId }) {
  const completed = [];
  let failed;
  let rollup;
  try {
    const parentOptions = parentRouteOf(parent);
    const llm = typeof getLlm === 'function' ? getLlm() : undefined;
    for (let index = 0; index < stages.length; index += 1) {
      if (signal?.aborted === true) {
        failed = { index, kind: 'aborted' };
        break;
      }
      const stage = stages[index];
      const specialist = SPECIALISTS[stage.agent];
      const assignment = specialistAssignment(config, stage.agent);
      const primaryOptions = assignmentAgentOptions(assignment);
      const candidates = primaryOptions === undefined
        ? []
        : [primaryOptions, ...assignmentFallbackChain(assignment)];
      const resolved = candidates.length > 0
        ? await resolveSpawnRoute({ llm, parentOptions, candidates, signal })
        : { agentOptions: undefined };
      const task = pipelineStageTask(stage, completed.length === 0 ? '' : completed[completed.length - 1].output);
      const childId = `slim-${randomUUID()}`;
      delegation.reserveChild(childId, specialist.code, assignment?.externalTools);
      try {
        const started = await spawnSpecialist({
          delegation,
          parent,
          subagents,
          signal,
          specialist,
          task,
          cwd,
          childId,
          agentOptions: resolved.agentOptions,
          delivery: index === stages.length - 1 ? 'parent' : 'caller',
        });
        let outcome;
        if (started?.result) {
          try {
            outcome = await started.result;
          } catch (error) {
            outcome = { stopReason: 'error', error };
          }
        }
        const stopReason = outcome?.stopReason ?? 'completed';
        if (stopReason !== 'completed') {
          failed = {
            index,
            kind: stopReason === 'aborted' ? 'aborted' : 'stage',
            stopReason,
            reason: outcome?.error?.message,
          };
          break;
        }
        completed.push({
          agent: stage.agent,
          name: started?.name ?? `${stage.agent}·阶段${index + 1}`,
          output: stageOutputText(outcome),
        });
      } finally {
        delegation.releaseChild(childId);
      }
    }
    rollup = buildPipelineRollup({ completed, failed, stages });
  } catch (error) {
    failed = { index: completed.length, kind: 'runner', reason: error?.message ?? String(error) };
    try {
      rollup = buildPipelineRollup({ completed, failed, stages });
    } catch {
      rollup = `流水线 ${pipelineId} 内部异常终止`;
    }
  }
  if (failed === undefined) return { status: 'completed' };
  logger?.warn?.(`pipeline ${pipelineId}: ${rollup}`);
  if (failed.kind === 'aborted') return { status: 'aborted', rollup };
  // Stage failure or runner exception: relay the rollup to the parent
  // session through one courier child (parent-delivered, so its notice is
  // the rollup). Best effort only — a courier spawn failure degrades to
  // the log line above.
  try {
    const specialist = SPECIALISTS[stages[0].agent];
    const childId = `slim-${randomUUID()}`;
    delegation.reserveChild(childId, specialist.code, undefined);
    try {
      await spawnSpecialist({
        delegation,
        parent,
        subagents,
        signal,
        specialist,
        task:
          `这是流水线 ${pipelineId} 的部分完成状态汇总。请把下面这行内容作为完成通知原样转达，` +
          `不要补充任何分析、检索或修改：\n${rollup}`,
        cwd,
        childId,
        name: null,
      });
    } finally {
      delegation.releaseChild(childId);
    }
  } catch (error) {
    logger?.warn?.(`pipeline ${pipelineId}: courier rollup failed to spawn: ${error?.message ?? error}`);
  }
  return { status: 'failed', rollup };
}

/**
 * The one-sentence caveat appended to a respawned child's task (ticket 16,
 * spec D): the failed attempt may have left half-done changes behind, so the
 * fresh child must re-check the current state before continuing.
 */
const RESPAWN_NOTE = '上次尝试运行中失败，可能有半成品改动，先检查现状再继续。';

/**
 * Ticket 16: watch one plugin-initiated delegation's terminal result and
 * respawn the specialist on the first chain entry PAST the route it ran on
 * (spawnArgs.nextRouteIndex) when the child settles with stopReason 'error'
 * (ticket 05 chain semantics). The respawned child re-arms this watcher one
 * entry further, so a chain of N entries tolerates at most N runtime
 * failures per delegation.
 *
 * Seam (verified against the extracted host sources, node_modules/.dsh-host
 * @deepseek-ai/dsh-subagent): `startActivation` returns a `SubagentActivation`
 * whose `result` is a promise of the settle outcome (types.ts:49-66;
 * stopReason ∈ 'completed'|'aborted'|'error'|'max-tokens'|'refusal',
 * types.ts:241-255). The manager resolves it LAST in its settle path
 * (notifySettlement → lifecycle event → result resolve, manager.ts:1104-1141),
 * so when this watcher fires the host has already delivered the error notice
 * to the parent — the plugin adds the respawn on top and never intercepts or
 * swallows the notice. A `subagent/end` listener is deliberately NOT used:
 * the promise needs no new event wiring and cannot double-fire.
 *
 * The no-respawn boundaries (ticket 16 acceptance): the chain is exhausted
 * — nothing at or after nextRouteIndex (also covers an
 * 'inherit' primary, whose chain never starts); every remaining entry's
 * route preflight fails at respawn time (`routeFailureReason`, re-run fresh
 * so a since-recovered route can still take the retry; a missing llm
 * service counts as failed); or the parent signal aborted (user cancelled
 * the delegation) — never resurrected.
 *
 * The respawn walks the exact same assembly path as a normal delegation:
 * `reserveChild` + `spawnSpecialist`, so the child picks up the role prompt
 * section, the read-only allow mask from the assignment's `externalTools`,
 * the leaf deny mask, the same label/first-line rule, and the name-collision
 * suffix (the failed child's name is already in the ledger, so the respawn
 * lands on `code-2`). The task is the original text plus RESPAWN_NOTE.
 *
 * Everything degrades: this runs detached from `execute` (which already
 * returned its receipt), so any failure is swallowed — never an unhandled
 * rejection, and the host's own settlement flow is untouched. Swallowed
 * failures still reach the injected `logger` (ticket 18): a dropped respawn
 * or a rejected `result` is observable, not silent. Without a `result`
 * promise (minimal fake hosts) this is a no-op.
 *
 * The respawn reuses the caller's `spawnArgs` delegation-context object (the
 * parent/subagents/signal/specialist/task/cwd clump stated once in `execute`)
 * and overrides only childId, agentOptions, task and the chain position
 * (nextRouteIndex).
 */
function armRuntimeRespawn({ config, getLlm, logger, started, spawnArgs }) {
  const { delegation, signal, specialist, task } = spawnArgs;
  const settle = started?.result;
  if (typeof settle?.then !== 'function') return;
  void settle
    .then(async (result) => {
      try {
        if (result?.stopReason !== 'error') return;
        if (signal?.aborted === true) return;
        // Fresh assignment read: a settings change between the spawn and the
        // settle applies here, exactly like the per-call reads of ticket 07.
        const assignment = specialistAssignment(config, specialist.code);
        // Rebuild the candidate list fresh: [primary, ...fallback entries].
        // Index 0 is the primary — a respawn never re-tries it (it already
        // failed at runtime once), so the walk starts at max(next, 1).
        const primaryOptions = assignmentAgentOptions(assignment);
        const candidates = primaryOptions === undefined
          ? []
          : [primaryOptions, ...assignmentFallbackChain(assignment)];
        const llm = typeof getLlm === 'function' ? getLlm() : undefined;
        const parentOptions = parentRouteOf(spawnArgs.parent);
        for (
          let index = Math.max(spawnArgs.nextRouteIndex ?? candidates.length, 1);
          index < candidates.length;
          index += 1
        ) {
          const reason = await routeFallbackReason(llm, parentOptions, candidates[index], signal);
          if (reason !== null) continue; // this entry unusable now — try the next
          const respawnId = `slim-${randomUUID()}`;
          delegation.reserveChild(respawnId, specialist.code, assignment?.externalTools);
          try {
            const respawned = await spawnSpecialist({
              ...spawnArgs,
              childId: respawnId,
              agentOptions: candidates[index],
              task: `${task}\n${RESPAWN_NOTE}`,
            });
            // Chain: the respawned child re-arms the same watcher one entry
            // further, so a second runtime failure continues down the list;
            // the walk index bounds total respawns per delegation.
            armRuntimeRespawn({
              config,
              getLlm,
              logger,
              started: respawned,
              spawnArgs: { ...spawnArgs, nextRouteIndex: index + 1 },
            });
          } finally {
            delegation.releaseChild(respawnId);
          }
          return; // one respawn per arm
        }
      } catch (error) {
        // Degraded but not silent (ticket 18): the parent still got the
        // host's own error notice; this line only makes the dropped respawn
        // visible.
        logger?.warn?.(`orchestrator: runtime respawn dropped: ${error?.message ?? error}`);
      }
    })
    .catch((error) => {
      // The activation result rejects when capture fails; nothing to respawn
      // on. Logged for observability, still never an unhandled rejection.
      logger?.warn?.(
        `orchestrator: activation result rejected before respawn could observe it: ${error?.message ?? error}`,
      );
    });
}

/**
 * Build the `orchestrator` tool definition. The `agent` enum reflects the
 * enabled specialists at attach time; `execute` re-reads the live config so a
 * specialist disabled mid-session is rejected with an actionable message.
 *
 * `getLlm` (ticket 07) resolves the host `llm` service at execute time for the
 * route preflights; when absent no route can be preflighted and an assigned
 * model falls back to the parent's route with a note (same disposition as a
 * failed preflight — the built-in tool throws instead, but for this tool the
 * ticket mandates spawn-anyway semantics for every precheck failure source).
 *
 * With two or more specialists the `agent` parameter is a `oneOf` of const
 * branches (the tool-schema DSL allows descriptions beside `oneOf` but not
 * beside a flat `enum`), the JSON-Schema-idiomatic way to give every enum
 * value its own description. A single enabled specialist compiles to a flat
 * one-entry `enum` carrying the duty in the property description.
 */
export function createDelegateTool({ config, delegation, liveNow, getLlm, subagents, logger }) {
  const enabled = enabledSpecialists(config);
  const agentProperty =
    enabled.length === 1
      ? {
          type: 'string',
          required: true,
          enum: [enabled[0].code],
          description: enabled[0].duty,
        }
      : {
          description: 'Which specialist to hand the task to.',
          required: true,
          oneOf: enabled.map((specialist) => ({
            type: 'string',
            const: specialist.code,
            description: specialist.duty,
          })),
        };
  return defineTool({
    name: DELEGATE_TOOL_NAME,
    description:
      'Delegate a self-contained task to a specialist subagent ' +
      '(explorer/oracle/designer/fixer/observer). The specialist runs in a ' +
      'fresh context and reports back to you as a completion notice. ' +
      'With inheritContext the child starts from this conversation\'s ' +
      'history instead of a fresh context; with pipeline the specialist ' +
      'stages run serially and feed each other\'s output.',
    parameters: {
      agent: agentProperty,
      task: {
        type: 'string',
        description:
          'Self-contained task: goal, scope, relevant paths, and what to ' +
          'return. It must make sense without this conversation\'s context; ' +
          'for image/PDF analysis pass the full file path. Required unless ' +
          'pipeline is given.',
      },
      cwd: {
        type: 'string',
        description:
          'Working directory for the child agent; defaults to this session\'s working directory.',
      },
      inheritContext: {
        type: 'boolean',
        description:
          'Fork mode (ticket 03): spawn through the host fork provider so the ' +
          'child starts from this session\'s completed-turn prefix — a one-time ' +
          'snapshot; parent turns after the delegation are invisible to it — ' +
          'instead of needing the task to restate context. The child runs on ' +
          'the parent\'s model route: specialist model assignment and the ' +
          'fallback chain do not apply; a missing fork backend fails with ' +
          'the host\'s own error. Mutually exclusive with pipeline.',
      },
      pipeline: {
        type: 'object',
        additionalProperties: false,
        description:
          'Staged pipeline (tickets 05/06): run specialist stages serially, ' +
          'feeding each stage\'s text output into the next stage\'s task. The ' +
          'final result arrives as the last stage\'s completion notice; an ' +
          'interruption produces an honest partial-completion notice. ' +
          'Mutually exclusive with task and inheritContext.',
        properties: {
          stages: {
            type: 'array',
            required: true,
            description: 'Ordered stages; each runs to completion before the next starts.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                agent: {
                  type: 'string',
                  required: true,
                  description: 'Specialist code for this stage.',
                },
                task: {
                  type: 'string',
                  required: true,
                  description:
                    'This stage\'s task; the previous stage\'s output is ' +
                    'prepended automatically.',
                },
              },
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          agent: { type: 'string', required: true, description: 'Specialist code.' },
          subagent: { type: 'string', required: true, description: 'Child agent name.' },
          model: {
            type: 'string',
            required: true,
            description:
              "Route the child runs on: `跟随主会话` (parent's model) or `provider/model` with an optional `(effort …)` suffix.",
          },
          note: {
            type: 'string',
            required: true,
            description: 'How the result arrives, plus the fallback reason when the assigned model was unusable.',
          },
          pipeline: {
            type: 'boolean',
            required: true,
            description: 'True when the task was dispatched as a staged pipeline.',
          },
          pipelineId: {
            type: 'string',
            description: 'Pipeline run id when pipeline is true.',
          },
          stages: {
            type: 'array',
            description: 'Planned specialist codes in order when pipeline is true.',
            items: { type: 'string' },
          },
        },
      },
      render(_args, value) {
        if (value.pipeline === true) {
          return [
            {
              type: 'text',
              text: `流水线 ${value.pipelineId} 已派发：${(value.stages ?? []).join(' → ')}。${value.note}`,
            },
          ];
        }
        return [
          {
            type: 'text',
            text: `Delegated to ${value.agent} as "${value.subagent}" (${value.model}). ${value.note}`,
          },
        ];
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (liveNow() !== true) {
        throw new Error(
          'opencode-slim delegation is unavailable (master off, no specialist enabled, or spawn backend missing)',
        );
      }
      const enabledCodes = enabledSpecialists(config).map((specialist) => specialist.code);
      if (enabledCodes.includes(args.agent) !== true) {
        throw new Error(`specialist "${args.agent}" is not enabled; available: ${enabledCodes.join(', ') || '(none)'}`);
      }
      const specialist = SPECIALISTS[args.agent];

      // Ticket 07/05: read the assignment fresh (per-call, so a settings
      // change applies to the very next delegation) and resolve the spawn
      // route through the chain 指派模型 → 备选模型₁ → … → 跟随主会话:
      // every candidate (primary first, then the configured fallback entries
      // in list order) preflights with the same helper, and the child spawns
      // on the first route that survives; only when none does does the child
      // follow the parent's model. The note carries every failed entry's
      // route and reason.
      const assignment = specialistAssignment(config, args.agent);

      // Ticket 03/05: argument guards the schema cannot express. "task" is
      // optional in the schema so a pipeline can omit it; single and fork
      // modes still require it. pipeline and inheritContext are exclusive.
      if (args.pipeline === undefined && args.inheritContext !== true && typeof args.task !== 'string') {
        throw new Error('orchestrator needs "task", or "pipeline" with a non-empty "stages" list');
      }
      if (args.pipeline !== undefined && (args.inheritContext === true || typeof args.task === 'string')) {
        throw new Error('"pipeline" is mutually exclusive with "task" and "inheritContext"; pass one mode only');
      }

      // Ticket 03 fork mode: context-inheriting hand-off through the host
      // fork provider. The child's context is the parent's completed-turn
      // prefix captured once at creation (host prepareContinuable), so the
      // task carries only the new instruction and the route stays the
      // parent's (ADR 0011 — no agentOptions, no fallback chain, therefore
      // no runtime respawn watcher to arm). A missing fork backend surfaces
      // as the host's own start error, passed through honestly (issue 04).
      if (args.inheritContext === true) {
        const childId = `slim-${randomUUID()}`;
        delegation.reserveChild(childId, specialist.code, assignment?.externalTools);
        try {
          const started = await spawnSpecialist({
            delegation,
            parent: exec.agent,
            subagents,
            signal: exec.signal,
            specialist,
            task: args.task,
            cwd: args.cwd,
            inheritContext: true,
            childId,
            name: null,
          });
          return {
            agent: specialist.code,
            subagent: started.name,
            model: '跟随主会话（fork 继承父级路由）',
            note: FORK_NOTE,
            pipeline: false,
          };
        } finally {
          delegation.releaseChild(childId);
        }
      }

      // Ticket 05 pipeline mode: validate semantically, then run detached —
      // the receipt returns immediately (③) while the stages chain in the
      // background on the captured spawn context. The runner itself never
      // rejects; the .catch below only guards a synchronous crash before
      // its own try (belt and braces).
      if (args.pipeline !== undefined) {
        const stages = validatePipelineStages(args.pipeline, enabledCodes);
        const pipelineId = `pipe-${randomUUID().slice(0, 8)}`;
        runPipelineStages({
          config,
          getLlm,
          delegation,
          parent: exec.agent,
          subagents,
          signal: exec.signal,
          stages,
          cwd: args.cwd,
          logger,
          pipelineId,
        }).catch((error) => {
          logger?.warn?.(`pipeline ${pipelineId}: runner crashed: ${error?.message ?? error}`);
        });
        return {
          agent: stages[0].agent,
          subagent: `(pipeline ${pipelineId})`,
          model: '多阶段串行（各阶段按指派解析路由）',
          note: PIPELINE_NOTE,
          pipeline: true,
          pipelineId,
          stages: stages.map((stage) => stage.agent),
        };
      }

      const primaryOptions = assignmentAgentOptions(assignment);
      const candidates = primaryOptions === undefined
        ? []
        : [primaryOptions, ...assignmentFallbackChain(assignment)];
      let agentOptions = primaryOptions;
      let modelText = describeSpawnRoute(primaryOptions);
      let note = 'Results arrive later as a completion notice from the child.';
      // Ticket 10: when the observer's assignment does not survive the chain
      // onto its assigned route, the child may lose image input (neither the
      // fallback nor the parent's model might accept images) — tell the
      // parent up front instead of letting a read_image call fail inside the
      // child. Other specialists never get the caveat: their duties don't
      // involve reading images.
      const visionCaveat =
        args.agent === 'observer'
          ? '；且 child 需要读图时可能同样读不了（read_image 需要视觉模型），请考虑直接派给主会话或改派给 vision-capable 的模型。'
          : '';
      // The chain position the runtime watcher continues from (ticket 05):
      // one past the route this child actually runs on. A parent-route spawn
      // (the whole chain failed at preflight time) leaves the default
      // candidates.length — the watcher has nothing left to continue on.
      let nextRouteIndex = candidates.length;
      if (candidates.length > 0) {
        // Pre-spawn route preflights, same source of truth as the built-in
        // subagent tool. Any failure — llm service missing, resolveCallConfig
        // rejecting the provider/model/effort — means 「不可用」 and walks one
        // step down the chain. (Catalog membership is advisory in DSH, so
        // only provider/model/effort resolution failures surface here; a
        // model that fails only at runtime reaches the parent as the host's
        // settlement notice with stopReason 'error' — dsh-subagent
        // manager.ts:1104-1141 — and the armRuntimeRespawn watcher armed
        // below continues the chain on top; the notice itself is never
        // intercepted.)
        const parentOptions = parentRouteOf(exec.agent);
        const llm = typeof getLlm === 'function' ? getLlm() : undefined;
        const resolved = await resolveSpawnRoute({ llm, parentOptions, candidates, signal: exec.signal });
        agentOptions = resolved.agentOptions;
        modelText = describeSpawnRoute(agentOptions);
        if (resolved.failures.length > 0) {
          note = buildFallbackNote({ ...resolved, visionCaveat });
        }
        nextRouteIndex = resolved.usedIndex === -1 ? candidates.length : resolved.usedIndex + 1;
      }

      const childId = `slim-${randomUUID()}`;
      delegation.reserveChild(childId, specialist.code, assignment?.externalTools);
      // The shared spawn context (ticket 18): one object feeds both the
      // original spawn and the ticket-16 respawn watcher, so the parent/
      // subagents/signal/specialist/task/cwd clump is stated once, plus the
      // chain position (ticket 05) the watcher continues from.
      const spawnArgs = {
        delegation,
        parent: exec.agent,
        subagents,
        signal: exec.signal,
        specialist,
        task: args.task,
        cwd: args.cwd,
        nextRouteIndex,
      };
      try {
        const started = await spawnSpecialist({ ...spawnArgs, childId, agentOptions });
        // Ticket 16: arm the runtime-respawn watcher. The receipt below
        // still returns immediately; the watcher fires only if the child
        // later settles with stopReason 'error', continuing the chain past
        // the route this child ran on.
        armRuntimeRespawn({ config, getLlm, logger, started, spawnArgs });
        return {
          agent: specialist.code,
          subagent: started.name,
          model: modelText,
          note,
          pipeline: false,
        };
      } finally {
        delegation.releaseChild(childId);
      }
    },
  });
}

/**
 * Attach the delegation surface to one parent-less agent's own scope: the
 * `orchestrator` tool plus the routing prompt section. Both registrations
 * die with the agent's scope. The section text re-reads the live config on
 * every assembly, so mid-session toggles degrade gracefully.
 *
 * Returns `{ removeTool, restoreTool }` so wireDelegation can also detach the
 * tool mid-session when delegation stops being live (master off or every
 * specialist disabled): the host tools DSL supports unregistering from a live
 * scope — `ctx.tools.register` returns "the exact disposer that unregisters
 * the tool" (@deepseek-ai/dsh-tools lib/index.js:431-444), the disposer
 * deletes from the live per-scope registry (dsh-scope NamedEntries.insert,
 * dsh-scope lib/index.js:27-38), and tool resolution iterates those live
 * entries on every request (dsh-tools lib/index.js:480-497), so the removal
 * applies from the agent's next turn. `restoreTool` re-registers the same
 * tool object when delegation goes live again; its `agent` enum still
 * reflects attach-time state, but `execute` re-reads the live config, so a
 * specialist disabled meanwhile is rejected with the clean error.
 * `onGone` fires once from the scope-death cleanup so the caller can drop the
 * surface from its ledger.
 */
function attachParentSurface(agent, config, delegation, subagents, liveNow, getLlm, onGone) {
  const tool = createDelegateTool({ config, delegation, liveNow, getLlm, subagents, logger: agent.ctx.logger });
  // Sections register through the agent scope's own SystemPrompt service
  // (scoped registration; the service resolves orders centrally).
  const systemPrompt = agent.ctx.systemPrompt;
  let unregisterTool;
  let removed = false;
  const removeTool = () => {
    if (removed) return;
    removed = true;
    try {
      unregisterTool?.();
    } catch {
      /* degrade: the scope may be tearing down; the cleanup below is a no-op */
    }
  };
  const restoreTool = () => {
    if (!removed) return;
    try {
      unregisterTool = agent.ctx.tools.register(tool);
      removed = false;
    } catch {
      /* degrade: a dying scope cannot take registrations; the next sync no-ops */
    }
  };
  // 专家委派优先: while on, all three host spawn tools are masked off this
  // session's own tool view — `subagent`, `subagent_fork` and `workflow` —
  // so delegation can only go through the five specialists. Widened from the
  // original `subagent`-only mask (2026-12-20 user decision, superseding the
  // ticket 32 "rule, not mask" posture for this switch): context-inheriting
  // hand-offs and script-level fan-out lose their carrier while the switch
  // is on; that price is accepted and turning the switch off restores the
  // tools. The mask is scope-local (agent.ctx), applies from the next tool
  // assembly, and is lifted live when the user flips the setting.
  const SPAWN_MASK_TOOLS = ['subagent', 'subagent_fork', 'workflow'];
  let liftSpawnMask = [];
  // Ticket 06 ④: a per-tool restrict failure is logged once (warn), so an
  // older host missing one spawn tool is observable without spamming the
  // log on every sync retry.
  const maskWarned = new Set();
  const syncSpawnMask = () => {
    let wanted = false;
    try {
      wanted = liveNow() && config.specialistsFirst?.get?.() === true;
    } catch {
      wanted = false;
    }
    if (wanted === (liftSpawnMask.length > 0)) return;
    if (wanted) {
      // Per-tool restricts, each with its own degrade: the host rejects a
      // restriction naming an unregistered tool, so one missing spawn tool
      // must not sink the masks for the others. An all-degraded outcome
      // simply retries on the next sync instead of pretending the mask is
      // in place.
      for (const name of SPAWN_MASK_TOOLS) {
        try {
          const lift = agent.ctx.tools.restrict({ deny: [name] });
          if (typeof lift === 'function') liftSpawnMask.push(lift);
        } catch {
          if (maskWarned.has(name) !== true) {
            maskWarned.add(name);
            try {
              agent.ctx.logger?.warn?.(
                `spawn mask: could not restrict "${name}" on this host; it stays visible this session`,
              );
            } catch {
              /* degrade: no logger on this scope; the missing mask stays a silent no-op */
            }
          }
          /* older host without this spawn tool: nothing to mask for it */
        }
      }
      return;
    }
    for (const lift of liftSpawnMask) {
      try {
        lift();
      } catch {
        /* degrade: the scope may be tearing down; the mask dies with it anyway */
      }
    }
    liftSpawnMask = [];
  };
  agent.ctx.effect(() => {
    removed = false;
    unregisterTool = agent.ctx.tools.register(tool);
    syncSpawnMask();
    const unregisterSection =
      typeof systemPrompt?.section === 'function'
        ? systemPrompt.section({
            name: 'slim:delegation',
            order: systemPrompt.getSectionOrder('TOOL_SUBAGENT') + 1,
            interpolate: false,
            text: () => {
              try {
                return liveNow()
                  ? buildRoutingText(
                      enabledSpecialists(config),
                      config.specialistsFirst?.get?.() === true,
                      config.delegationStrategy?.get?.(),
                    )
                  : '';
              } catch {
                return '';
              }
            },
          })
        : undefined;
    return () => {
      unregisterSection?.();
      removeTool();
      try {
        liftSpawnMask?.();
      } catch {
        /* degrade: the scope teardown lifts scope-local restrictions anyway */
      }
      liftSpawnMask = null;
      onGone?.();
    };
  });
  return { removeTool, restoreTool, syncSpawnMask };
}

/**
 * Attach the specialist role prompt to one plugin-spawned child's own scope,
 * before its first request. Nothing else is attached: the child keeps its own
 * tools and gets no delegation surface of its own.
 *
 * ADR 0009: the per-specialist promptAppend append track was removed —
 * specialists run on the factory prompt alone; the factory text is never
 * replaced and nothing rides after it.
 */
function attachSpecialistSection(agent, code) {
  const systemPrompt = agent.ctx.systemPrompt;
  if (typeof systemPrompt?.section !== 'function') return;
  const prompt = buildSpecialistPrompt(code);
  agent.ctx.effect(() => {
    const unregisterSection = systemPrompt.section({
      name: 'slim:specialist',
      order: systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1,
      interpolate: false,
      text: prompt,
    });
    return () => unregisterSection?.();
  });
}

// ── read-only child tool mask (ticket 08) ────────────────────────────────────

/**
 * Builtin host tools the read-only specialists may keep (spec F). The final
 * allow list intersects this with the names actually registered at child
 * creation — the host rejects a restriction naming an unregistered tool —
 * and appends the query-class tools of the services the assignment allows.
 * Deliberately absent: write/exec, scheduling/goal, config/sync, browser,
 * IM messaging, the re-delegation surface, and the MCP resource tools.
 */
export const READ_ONLY_TOOL_CANDIDATES = [
  'read',
  'read_image',
  'glob',
  'grep',
  'web_fetch',
  'web_search',
  'skill',
  'working_directory',
  'load_workspace_dependencies',
  'list_subagent_models',
  // Plugin query tools (web/research/weather/vision).
  'advanced_search',
  'multi_search',
  'research',
  'domain_search',
  'cache_search',
  'video_search',
  'platform_search',
  'free_search_test',
  'weather',
  'modlens_read_image',
];

/** `mcp__<service>__<tool>` → `<service>`; anything else → the whole rest. */
function mcpServiceOf(name) {
  const bare = name.slice(MCP_TOOL_PREFIX.length);
  const sep = bare.indexOf('__');
  return sep === -1 ? bare : bare.slice(0, sep);
}

/**
 * The read-only allow list for one specialist child (spec F): builtin
 * read-only candidates that exist in the registry right now, plus the
 * query-class tools (matching config.QUERY_TOOL_PREFIXES, e.g. `get_`/
 * `list_`/`search_`, against the `mcp__<service>__<tool>` tool part)
 * of the services the assignment allows, plus every tool of an
 * always-query-class service (config.ALWAYS_QUERY_SERVICES). `externalTools`
 * is the assignment's stored value; anything malformed degrades to 'all'
 * through the config layer's normalizer. Pure; testable without a host.
 */
export function readonlyAllowList(registeredNames, externalTools, policies) {
  const names = Array.isArray(registeredNames)
    ? registeredNames.filter((name) => typeof name === 'string' && name !== '')
    : [];
  const allowed = normalizeExternalTools(externalTools);
  // Services the user explicitly vetted as read-only: every tool of theirs is
  // in scope (same rule the picker applies when it marks the row usable).
  const confirmed = normalizeExternalToolPolicies(policies);
  const out = [];
  for (const name of names) {
    if (READ_ONLY_TOOL_CANDIDATES.includes(name)) {
      out.push(name);
      continue;
    }
    if (!name.toLowerCase().startsWith(MCP_TOOL_PREFIX)) continue;
    const service = mcpServiceOf(name);
    const serviceAllowed =
      allowed === 'all' || (Array.isArray(allowed) && allowed.includes(service));
    if (!serviceAllowed) continue;
    if (confirmed[service] === 'read-only') {
      out.push(name);
      continue;
    }
    if (isQueryToolName(name) || isAlwaysQueryService(service)) {
      out.push(name);
    }
  }
  return out;
}

/**
 * Apply the read-only allow mask to one plugin-spawned child's own scope
 * (spec F): every global tool outside the allow list becomes invisible to
 * the child — including tools registered later, because this is an allow
 * mask, not a deny list. The tools service registers the restriction as a
 * layer of the child scope, so it disappears when the child does. Silent
 * no-op on surfaces without the tools service (keeps the minimal fake hosts
 * of the tests working). The assignment's stored value flows in unchanged;
 * `undefined` (older callers) degrades to 'all'.
 */
export function restrictReadOnlyChild(agent, externalTools, policies) {
  const tools = agent?.ctx?.tools;
  if (typeof tools?.restrict !== 'function') return;
  // Dual-host enumeration (ADR 0006): 0.3.x renamed `definitions()` to
  // `getAll()` (upgrade guide v0.2.3-alpha.2 "tool-registry-roots") and the
  // new call THROWS while the scope has no selected root — treat that as an
  // empty surface (the allow mask then hides everything, which is what an
  // empty registry means anyway). 0.2.x keeps `definitions()`.
  const enumerate =
    typeof tools.getAll === 'function'
      ? () => {
          try {
            const listed = tools.getAll(agent.ctx);
            return Array.isArray(listed) ? listed : [];
          } catch {
            return [];
          }
        }
      : typeof tools.definitions === 'function'
        ? () => {
            const listed = tools.definitions(agent.ctx);
            return Array.isArray(listed) ? listed : [];
          }
        : null;
  if (enumerate === null) return;
  const allow = () =>
    readonlyAllowList(enumerate().map((tool) => tool?.name), externalTools, policies);
  try {
    tools.restrict({ allow: allow() });
  } catch {
    // The only realistic failure is an unregister racing the name read
    // (restrict rejects names no longer registered). Recompute against the
    // fresh registry once; a second failure leaves the child on its default
    // surface rather than throwing into the host's creation path.
    try {
      tools.restrict({ allow: allow() });
    } catch {
      /* degrade: unrestricted child, logged nowhere by design */
    }
  }
}

/**
 * Wire delegation onto a plugin context. Returns the delegation bookkeeping
 * object (also useful for tests), or null when the context cannot support
 * event listening (missing `on`/`effect` — keeps the minimal fake hosts of
 * the older tests working). Safe to call once from apply(); everything
 * registers under an effect and dies with the plugin scope.
 *
 * Liveness rides the plugin's own inject realm: index.js declares
 * `inject = ['subagents', 'llm']`, cordis resolves both onto the plugin
 * context before apply runs, and wireDelegation captures the shared
 * instances once (the in-body design note below details why per-agent
 * re-resolution is wrong on the real host). A cordis Service provides
 * itself under `super(ctx, key)` (R10 in docs/research/dsh-buildfree-plugin.md),
 * so a null capture means the first apply cycle raced the bundle — the
 * doctor probe quadruple separates that race from a genuinely absent
 * service (issue 25).
 *
 * @param {object} ctx plugin (host extension) context
 * @param {object} config resolved volatile Config (index.js export)
 */
export function wireDelegation(ctx, config) {
  // The real host always provides the event API and an effect lifetime;
  // minimal fake hosts may not.
  const canListen = typeof ctx?.on === 'function' && typeof ctx?.effect === 'function';
  if (config === undefined || !canListen) return null;

  // childId -> { code, externalTools }
  const pendingChildren = new Map();
  const namesByParent = new Map(); // parent agent id -> Set<child name>
  // Parent agent id -> { agent, live, surface }. `agent` is kept so the
  // onGone callback can drop the entry when the session's scope dies.
  const parentSurfaces = new Map();
  const delegation = {
    reserveChild(childId, code, externalTools) {
      pendingChildren.set(childId, { code, externalTools });
    },
    releaseChild(childId) {
      pendingChildren.delete(childId);
    },
    takenNames(parentId) {
      return namesByParent.get(parentId);
    },
    rememberName(parentId, name) {
      let names = namesByParent.get(parentId);
      if (names === undefined) {
        names = new Set();
        namesByParent.set(parentId, names);
      }
      names.add(name);
    },
  };

  // The `subagents` service must come from THIS plugin's own granted realm:
  // index.js declares `inject = ['subagents', 'llm']`, so cordis resolves the
  // instances onto the plugin context before apply runs (the same pattern the
  // built-in dsh-tool-subagent uses). Reading the service off `agent.ctx`
  // instead is rejected by the cordis inject guard — probed live on the real
  // desktop host (2026-12-10): `cannot get property "subagents" without
  // inject`, so every agent/created hit the not-live early return and no
  // session ever received the tool. The earlier per-agent resolution design
  // (subagentsFor) was based on a fake-host observation and is wrong on the
  // real host.
  //
  // One capture for the whole plugin is safe: both services expose live
  // registry methods (`getProvider`, `resolveCallConfig`), so mid-session
  // provider/adapter changes stay visible through the same instance, and the
  // instance outlives any single session.
  const sharedSubagents = ctx?.subagents;
  const liveNowFor = (subagents) => delegationLive(config, subagents);
  // The host `llm` service arrives through the same inject declaration. The
  // captured instance reads registrations live (`resolveCallConfig`), so the
  // ticket-07 preflight still sees the registration the host has at the
  // moment of the delegation.
  const getLlm = () => {
    try {
      return ctx?.llm;
    } catch {
      return undefined;
    }
  };

  // Doctor capture probe (issue 25 diagnosis): what wireDelegation saw at
  // apply time, and whether the same capture answered live at that moment.
  // Pure reads; every piece degrades so the probe can never break wiring.
  const wireProbe = {
    at: new Date().toISOString(),
    subagents: describeSpawnFace(sharedSubagents),
    liveAtCapture: 'unknown',
  };
  try {
    wireProbe.liveAtCapture = liveNowFor(sharedSubagents) === true ? 'live' : 'dead';
  } catch (error) {
    wireProbe.liveAtCapture = `throw:${error?.message ?? error}`;
  }
  delegation.probe = () => {
    const probe = { at: wireProbe.at, subagents: wireProbe.subagents, liveAtCapture: wireProbe.liveAtCapture };
    try {
      probe.liveNow = liveNowFor(sharedSubagents) === true ? 'live' : 'dead';
    } catch (error) {
      probe.liveNow = `throw:${error?.message ?? error}`;
    }
    probe.parentSurfaces = parentSurfaces.size;
    probe.pendingParents = pendingParents.size;
    return probe;
  };

  // Mid-session master-off (or every specialist disabled) removes the
  // `orchestrator` tool from sessions that already carry it: the loader
  // fires `loader/volatile-update` on every volatile write (shipping
  // precedent: index.js subscribes the same event for the external-tools
  // face), and the tools DSL unregisters from live scopes (see
  // attachParentSurface). Master-on restores the tool on the same sessions.
  // 专家委派优先: a main session that appears while delegation is off gets
  // no surface at creation, so the mask would never reach it if the user
  // switches the feature on later. Remember parent-less agents (bounded —
  // older sessions are evicted, they simply stay unmasked) and mount their
  // surface on the next sync once delegation is live.
  const MAX_PENDING_PARENTS = 50;
  const pendingParents = new Map();
  const rememberPendingParent = (agent) => {
    if (pendingParents.has(agent.id)) return;
    pendingParents.set(agent.id, agent);
    if (pendingParents.size > MAX_PENDING_PARENTS) {
      pendingParents.delete(pendingParents.keys().next().value);
    }
  };
  const mountMainSurface = (agent, subagents) => {
    let surface;
    try {
      surface = attachParentSurface(agent, config, delegation, subagents, () => liveNowFor(subagents), getLlm, () => {
        parentSurfaces.delete(agent.id);
      });
    } catch {
      // A guard rejection here must degrade to "no surface", never fail the
      // session creation (the serial dispatch rejects on listener throws).
      return false;
    }
    parentSurfaces.set(agent.id, { agent, subagents, live: true, surface });
    return true;
  };

  // Every entry shares the plugin-level `subagents` capture; the live check
  // reads provider state through it, so a provider (un)mount flips all
  // surfaces together.
  const syncParentSurfaces = () => {
    // A session created while delegation was off: now that it is live, mount
    // it so the tool, routing section and spawn mask reach it without a
    // restart.
    try {
      if (liveNowFor(sharedSubagents) && pendingParents.size > 0) {
        for (const [id, agent] of Array.from(pendingParents)) {
          pendingParents.delete(id);
          mountMainSurface(agent, sharedSubagents);
        }
      }
    } catch {
      /* degrade: keep the pending agents for the next sync */
    }
    for (const entry of parentSurfaces.values()) {
      let live;
      try {
        live = liveNowFor(entry.subagents);
      } catch {
        continue;
      }
      if (live !== entry.live) {
        entry.live = live;
        if (live) entry.surface.restoreTool();
        else entry.surface.removeTool();
      }
      // The 专家委派优先 mask follows the same live config; resync on every
      // volatile write so a flip applies without reopening the session.
      try {
        entry.surface.syncSpawnMask();
      } catch {
        /* degrade: a dying scope ignores the mask */
      }
    }
  };

  ctx.effect(() => {
    const off = ctx.on('agent/created', ({ agent }) => {
      // Plugin-spawned child: the specialist role prompt, and for read-only
      // specialists an allow mask over the child's own tool scope. The scope
      // reads inside must never break the host's creation flow — the
      // agent/created serial dispatch rejects on listener failure — so every
      // attach degrades silently instead of throwing.
      const reserved = pendingChildren.get(agent.id);
      if (reserved !== undefined) {
        pendingChildren.delete(agent.id);
        try {
          attachSpecialistSection(agent, reserved.code);
          if (SPECIALISTS[reserved.code]?.readOnly === true) {
            restrictReadOnlyChild(agent, reserved.externalTools, config.externalToolPolicies);
          }
        } catch {
          /* degrade: no specialist surface rather than a failed creation */
        }
        // 专家委派优先: every plugin-spawned child is a leaf for spawn tools.
        // It keeps messaging and may be continued by its parent, but it never
        // starts agents of its own. Separate try so an older host missing one
        // of the names cannot swallow the specialist surface above.
        try {
          agent.ctx.tools.restrict({ deny: ['subagent', 'subagent_fork', 'workflow'] });
        } catch {
          /* degrade: older host without one of the spawn tools */
        }
        return;
      }
      // Delegated child spawned by someone else: leave it untouched.
      if (!isParentless(agent)) return;
      // Main session: surface the tool + routing while delegation is live.
      // The registry comes from the plugin's own granted realm (captured
      // once above); every surface shares it and reads provider state live.
      const subagents = sharedSubagents;
      if (!liveNowFor(subagents)) {
        // Created while off: keep it for the next sync (switch-on without a
        // restart mounts the surface, and the mask with it).
        rememberPendingParent(agent);
        return;
      }
      mountMainSurface(agent, subagents);
    });
    // Volatile config writes reach the root context; listeners there fire
    // regardless of which fiber did the emitting (rootOf falls back to ctx
    // for the minimal fake hosts of the tests, and handles the 0.2.x/0.3.0
    // root-key split — see root-context.js and ADR 0007).
    const root = rootOf(ctx);
    const offUpdate =
      typeof root?.on === 'function' ? root.on('loader/volatile-update', syncParentSurfaces) : undefined;
    // A provider (re)mount refreshes already-attached surfaces; NEW agents
    // re-resolve at attach time, so this is only the mid-session catch-up
    // path (scoped provider-added events that bubble to the root).
    const offAdded =
      typeof ctx.on === 'function' ? ctx.on('subagent/provider-added', () => syncParentSurfaces()) : undefined;
    return () => {
      off?.();
      offUpdate?.();
      offAdded?.();
    };
  });

  return delegation;
}
