// Pure configuration layer for the 智能体委派 (agent delegation) settings.
//
// Everything here is a pure JSON-in / JSON-out function with zero imports, so
// the exact same logic can run on the host (Node ESM) and inside the client
// half (a plain browser classic script, where this module is duplicated
// verbatim inside client.js — a parity test asserts the two stay identical).
//
// The settings namespace shape (volatile schema in index.js):
//
//   enabled       boolean            master switch, default true
//   delegationStrategy string           routing-section propensity tier
//                                     ('conservative' | 'balanced' |
//                                     'aggressive'), default 'balanced'
//   activeScheme  string             id of the selected scheme, default 'default'
//   schemes       Array<Scheme>      at least the factory scheme 'default'
//
//   Scheme      { id: string, name: string, specialists: Record<agent, Assignment> }
//   Assignment  { enabled: boolean, model: 'inherit' | { provider, model },
//                 effort: string, fallbacks: Array<{provider, model, effort}>,
//                 externalTools: 'all' | string[] }
//
// Read-time normalization (normalizeConfig) repairs anything a hand edit or an
// older version may have written WITHOUT losing data: unknown fields and
// unknown specialists survive, missing entries are filled with defaults, and
// the factory scheme is re-created at the front when it is gone.

export const AGENT_IDS = ['explorer', 'oracle', 'designer', 'fixer', 'observer'];

export const FACTORY_SCHEME_ID = 'default';

/** 子智能体调用策略 (ADR 0005): propensity tiers of the routing section. */
export const DELEGATION_STRATEGIES = ['conservative', 'balanced', 'aggressive'];

/** Max scheme-name length after trimming (spec B: 1–40 characters). */
export const SCHEME_NAME_MAX = 40;

/** Ticket 05 (ADR 0008): at most three ordered fallback routes per specialist. */
export const MAX_FALLBACKS = 3;

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deep clone of a JSON-shaped value. Configs are stored as JSON, so this is total. */
export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function defaultAssignment() {
  return {
    enabled: true,
    model: 'inherit',
    effort: 'default',
    // Ticket 05 (ADR 0008): ordered fallback list replacing the legacy
    // fallbackModel/fallbackEffort single slot; entries are concrete routes
    // ({provider, model, effort}) or the '' placeholder addFallback writes.
    fallbacks: [],
    externalTools: 'all',
  };
}

/** A valid model reference: { provider: string, model: string }. */
export function isModelRef(value) {
  return isPlainObject(value) && typeof value.provider === 'string' && typeof value.model === 'string';
}

/** Repair one fallback-list entry into schema-valid shape (ADR 0008): a
 * non-string provider/model repairs to '' (the unset placeholder addFallback
 * writes), an unknown effort repairs to 'default' — tiers are
 * catalog-dependent, so stored values stay plain strings. */
function normalizeFallbackEntry(value) {
  const entry = isPlainObject(value) ? cloneJson(value) : {};
  return {
    provider: typeof entry.provider === 'string' ? entry.provider : '',
    model: typeof entry.model === 'string' ? entry.model : '',
    effort: typeof entry.effort === 'string' ? entry.effort : 'default',
  };
}

/** A concrete fallback entry: both the provider and the model are set. */
export function isConcreteFallback(entry) {
  return isPlainObject(entry)
    && typeof entry.provider === 'string' && entry.provider !== ''
    && typeof entry.model === 'string' && entry.model !== '';
}

/**
 * Repair one assignment object into schema-valid shape (never mutating the
 * input). Written values must always satisfy the volatile schema: an invalid
 * value would make the host's volatile commit silently refuse the write and
 * could throw on the next fiber remount.
 */
export function normalizeAssignment(value) {
  const out = isPlainObject(value) ? cloneJson(value) : {};
  out.enabled = typeof out.enabled === 'boolean' ? out.enabled : true;
  out.model = isModelRef(out.model) ? out.model : 'inherit';
  out.effort = typeof out.effort === 'string' ? out.effort : 'default';
  // Ticket 05 (ADR 0008): the ordered fallback list replaced the legacy
  // fallbackModel/fallbackEffort single slot. A stored legacy shape migrates
  // into the list on read (a concrete legacy slot becomes entry 0); the old
  // fields are dropped afterwards, so the next whole-schemes write stores the
  // converged shape and the migration happens exactly once. Entries repair
  // item by item and the list truncates to MAX_FALLBACKS.
  if (Array.isArray(out.fallbacks)) {
    out.fallbacks = out.fallbacks.slice(0, MAX_FALLBACKS).map(normalizeFallbackEntry);
  } else if (isModelRef(out.fallbackModel)) {
    out.fallbacks = [normalizeFallbackEntry({ provider: out.fallbackModel.provider, model: out.fallbackModel.model, effort: out.fallbackEffort })];
  } else {
    out.fallbacks = [];
  }
  delete out.fallbackModel;
  delete out.fallbackEffort;
  const tools = out.externalTools;
  const validList = Array.isArray(tools) && tools.every((item) => typeof item === 'string');
  out.externalTools = tools === 'all' || validList ? (tools === 'all' ? 'all' : tools.slice()) : 'all';
  // ADR 0009: the per-specialist promptAppend track was removed; a stored
  // value is dropped so the next whole-schemes write converges the shape
  // (same one-write convergence as the legacy fallback-slot migration).
  delete out.promptAppend;
  return out;
}

/** The factory scheme: every specialist enabled on inherited settings, unremovable. */
export function factoryScheme() {
  const specialists = {};
  for (const agent of AGENT_IDS) specialists[agent] = defaultAssignment();
  return { id: FACTORY_SCHEME_ID, name: '', specialists };
}

export function defaultConfig() {
  return {
    enabled: true,
    specialistsFirst: true,
    delegationStrategy: 'balanced',
    activeScheme: FACTORY_SCHEME_ID,
    schemes: [factoryScheme()],
    externalToolPolicies: {},
  };
}

/** One scheme entry: repaired in place (never mutating the input). */
function normalizeScheme(entry) {
  const out = cloneJson(entry);
  if (typeof out.id !== 'string' || out.id === '') out.id = FACTORY_SCHEME_ID;
  if (typeof out.name !== 'string') out.name = '';
  if (!isPlainObject(out.specialists)) {
    out.specialists = {};
  } else {
    const specialists = {};
    for (const [key, value] of Object.entries(out.specialists)) {
      if (AGENT_IDS.includes(key)) {
        specialists[key] = normalizeAssignment(value);
      } else if (isPlainObject(value)) {
        specialists[key] = cloneJson(value);
      }
      // unknown keys with non-object values are dropped
    }
    for (const agent of AGENT_IDS) {
      if (!(agent in specialists)) specialists[agent] = defaultAssignment();
    }
    out.specialists = specialists;
  }
  return out;
}

/**
 * Repair an arbitrary stored config into the canonical shape. Returns a new
 * object; the input is never mutated.
 */
export function normalizeConfig(raw) {
  const base = isPlainObject(raw) ? raw : {};
  const enabled = typeof base.enabled === 'boolean' ? base.enabled : true;

  const rawSchemes = Array.isArray(base.schemes) ? base.schemes.filter(isPlainObject) : [];
  const schemes = [];
  const seenIds = new Set();
  let hasFactory = false;
  for (const entry of rawSchemes) {
    const scheme = normalizeScheme(entry);
    if (seenIds.has(scheme.id)) continue;
    seenIds.add(scheme.id);
    if (scheme.id === FACTORY_SCHEME_ID) hasFactory = true;
    schemes.push(scheme);
  }
  if (!hasFactory) schemes.unshift(factoryScheme());

  let activeScheme = typeof base.activeScheme === 'string' ? base.activeScheme : FACTORY_SCHEME_ID;
  if (!schemes.some((scheme) => scheme.id === activeScheme)) activeScheme = FACTORY_SCHEME_ID;

  // 专家委派优先: default ON (ticket 14). Off restores the host's generic
  // subagent family untouched — the setting never changes stored schemes.
  const specialistsFirst = typeof base.specialistsFirst === 'boolean' ? base.specialistsFirst : true;

  // 子智能体调用策略 (ADR 0005): only the routing section's propensity block
  // depends on it; an unknown value is repaired back to the default.
  const delegationStrategy = DELEGATION_STRATEGIES.includes(base.delegationStrategy)
    ? base.delegationStrategy
    : 'balanced';

  return {
    enabled,
    specialistsFirst,
    delegationStrategy,
    activeScheme,
    schemes,
    externalToolPolicies: normalizeExternalToolPolicies(base.externalToolPolicies),
  };
}

/** The active scheme object of a normalized config (always exists post-normalization). */
export function activeSchemeOf(config) {
  return config.schemes.find((scheme) => scheme.id === config.activeScheme) ?? null;
}

// ── scheme CRUD (ticket 03) ──────────────────────────────────────────────
// Validation and the create / rename / delete / select rules of spec B as
// pure functions. Reason codes are locale-neutral ('empty' | 'long' |
// 'duplicate'); the client maps them to zh/en hint copy.

/**
 * Validate a user-entered scheme name against the stored schemes.
 * Trimmed length must be 1–SCHEME_NAME_MAX; unique case-insensitively against
 * every other scheme's stored (trimmed) name. `excludeId` leaves one scheme
 * out of the duplicate check so a scheme may keep its own name on rename.
 * Returns { ok: true, name } with the trimmed name, or
 * { ok: false, reason: 'empty' | 'long' | 'duplicate' }.
 */
export function validateSchemeName(name, schemes, excludeId) {
  if (typeof name !== 'string') return { ok: false, reason: 'empty' };
  const trimmed = name.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (trimmed.length > SCHEME_NAME_MAX) return { ok: false, reason: 'long' };
  const lower = trimmed.toLowerCase();
  const list = Array.isArray(schemes) ? schemes : [];
  for (const scheme of list) {
    if (!isPlainObject(scheme)) continue;
    if (typeof scheme.id === 'string' && scheme.id === excludeId) continue;
    if (typeof scheme.name === 'string' && scheme.name.trim().toLowerCase() === lower) {
      return { ok: false, reason: 'duplicate' };
    }
  }
  return { ok: true, name: trimmed };
}

/**
 * The smallest unused 'scheme-N' id (N ≥ 1). Deliberately deterministic (no
 * Math.random / Date.now) so the pure layer stays JSON-in / JSON-out and the
 * parity test can compare both copies exactly.
 */
export function nextSchemeId(schemes) {
  const taken = new Set(
    (Array.isArray(schemes) ? schemes : [])
      .map((scheme) => (isPlainObject(scheme) && typeof scheme.id === 'string' ? scheme.id : ''))
      .filter((id) => id !== ''),
  );
  for (let n = 1; ; n++) {
    const id = 'scheme-' + n;
    if (!taken.has(id)) return id;
  }
}

/** A brand-new scheme object: full deep copy of the source, new id and name. */
export function createSchemeFrom(source, id, name) {
  const scheme = cloneJson(isPlainObject(source) ? source : {});
  scheme.id = id;
  scheme.name = name;
  return scheme;
}

/**
 * Apply one user action to a (possibly unnormalized) config.
 * Returns the full next config, or null when the action is invalid.
 */
export function applyAction(config, action) {
  if (!isPlainObject(action) || typeof action.type !== 'string') return null;
  const next = normalizeConfig(config);
  if (action.type === 'toggleMaster') {
    if (typeof action.value !== 'boolean') return null;
    next.enabled = action.value;
    return next;
  }
  if (action.type === 'toggleSpecialistsFirst') {
    if (typeof action.value !== 'boolean') return null;
    next.specialistsFirst = action.value;
    return next;
  }
  if (action.type === 'setDelegationStrategy') {
    if (!DELEGATION_STRATEGIES.includes(action.value)) return null;
    next.delegationStrategy = action.value;
    return next;
  }
  if (action.type === 'toggleSpecialist') {
    if (!AGENT_IDS.includes(action.agent) || typeof action.value !== 'boolean') return null;
    return withSpecialistField(next, action.agent, 'enabled', action.value);
  }
  if (action.type === 'selectScheme') {
    if (typeof action.id !== 'string' || !next.schemes.some((scheme) => scheme.id === action.id)) return null;
    next.activeScheme = action.id;
    return next;
  }
  if (action.type === 'createScheme') {
    const verdict = validateSchemeName(action.name, next.schemes);
    if (!verdict.ok) return null;
    const source = activeSchemeOf(next);
    if (source === null) return null;
    // Full independent copy of the current scheme, appended in creation order,
    // and the new scheme becomes active (spec B: 新建方案).
    next.schemes.push(createSchemeFrom(source, nextSchemeId(next.schemes), verdict.name));
    next.activeScheme = next.schemes[next.schemes.length - 1].id;
    return next;
  }
  if (action.type === 'renameScheme') {
    if (typeof action.id !== 'string') return null;
    const scheme = next.schemes.find((entry) => entry.id === action.id);
    if (scheme === undefined || scheme.id === FACTORY_SCHEME_ID) return null; // factory: no rename
    const verdict = validateSchemeName(action.name, next.schemes, scheme.id);
    if (!verdict.ok) return null;
    const index = next.schemes.indexOf(scheme);
    next.schemes[index] = { ...cloneJson(scheme), name: verdict.name };
    return next;
  }
  if (action.type === 'deleteScheme') {
    if (typeof action.id !== 'string' || action.id === FACTORY_SCHEME_ID) return null; // factory: no delete
    const index = next.schemes.findIndex((entry) => entry.id === action.id);
    if (index === -1) return null;
    next.schemes.splice(index, 1);
    // Deleting the current scheme falls back to 默认; deleting any other
    // scheme leaves the selection untouched (spec B).
    if (next.activeScheme === action.id) next.activeScheme = FACTORY_SCHEME_ID;
    return next;
  }
  if (action.type === 'selectModel') {
    if (!AGENT_IDS.includes(action.agent)) return null;
    const model = action.model;
    if (model !== 'inherit' && !isModelRef(model)) return null;
    // Shape-only validation on purpose: the catalog gates which options the
    // UI lists, but stored settings stay catalog-independent so schemes
    // survive catalogs changing underneath them (spec B: plain stored values).
    const written = model === 'inherit' ? 'inherit' : { provider: model.provider, model: model.model };
    return withSpecialistField(next, action.agent, 'model', written);
  }
  if (action.type === 'selectEffort') {
    if (!AGENT_IDS.includes(action.agent)) return null;
    if (typeof action.effort !== 'string' || action.effort === '') return null;
    const scheme = activeSchemeOf(next);
    if (scheme === null) return null;
    // The effort control is locked while the model follows the main session
    // (spec H): no effort write may slip through in that state.
    if (normalizeAssignment(scheme.specialists[action.agent]).model === 'inherit') return null;
    return withSpecialistField(next, action.agent, 'effort', action.effort);
  }
  if (action.type === 'selectFallbackModel') {
    if (!AGENT_IDS.includes(action.agent)) return null;
    if (!Number.isInteger(action.index) || action.index < 0) return null;
    const model = action.model;
    // Ticket 05: a list entry is always a concrete route — 跟随主会话 is the
    // empty list, not an entry state; removal goes through removeFallback.
    if (!isModelRef(model)) return null;
    const scheme = activeSchemeOf(next);
    if (scheme === null) return null;
    // The whole fallback group is locked while the primary model follows the
    // main session (spec H, tickets 17/05): no fallback write slips through
    // in that state.
    if (normalizeAssignment(scheme.specialists[action.agent]).model === 'inherit') return null;
    const assignment = normalizeAssignment(scheme.specialists[action.agent]);
    if (action.index >= assignment.fallbacks.length) return null;
    return withFallbackEntry(next, action.agent, action.index, {
      provider: model.provider,
      model: model.model,
    });
  }
  if (action.type === 'selectFallbackEffort') {
    if (!AGENT_IDS.includes(action.agent)) return null;
    if (!Number.isInteger(action.index) || action.index < 0) return null;
    if (typeof action.effort !== 'string' || action.effort === '') return null;
    const scheme = activeSchemeOf(next);
    if (scheme === null) return null;
    const assignment = normalizeAssignment(scheme.specialists[action.agent]);
    // Locked while the primary model follows the main session (group lock)
    // or the entry's own model is unset (two-stage lock, per entry — spec H):
    // no write slips through.
    if (assignment.model === 'inherit') return null;
    if (action.index >= assignment.fallbacks.length) return null;
    if (!isConcreteFallback(assignment.fallbacks[action.index])) return null;
    return withFallbackEntry(next, action.agent, action.index, { effort: action.effort });
  }
  if (action.type === 'addFallback') {
    if (!AGENT_IDS.includes(action.agent)) return null;
    const scheme = activeSchemeOf(next);
    if (scheme === null) return null;
    // Group lock (spec H): no fallback write while the primary follows.
    if (normalizeAssignment(scheme.specialists[action.agent]).model === 'inherit') return null;
    const assignment = normalizeAssignment(scheme.specialists[action.agent]);
    if (assignment.fallbacks.length >= MAX_FALLBACKS) return null;
    return withFallbackEntry(next, action.agent, assignment.fallbacks.length, { provider: '', model: '', effort: 'default' });
  }
  if (action.type === 'removeFallback') {
    if (!AGENT_IDS.includes(action.agent)) return null;
    if (!Number.isInteger(action.index) || action.index < 0) return null;
    const scheme = activeSchemeOf(next);
    if (scheme === null) return null;
    if (normalizeAssignment(scheme.specialists[action.agent]).model === 'inherit') return null;
    const assignment = normalizeAssignment(scheme.specialists[action.agent]);
    if (action.index >= assignment.fallbacks.length) return null;
    return withoutFallbackEntry(next, action.agent, action.index);
  }
  if (action.type === 'selectExternalTools') {
    // Only the read-only agents (侦察/顾问/观察) may narrow their tool set;
    // designer/fixer keep the fixed 全部 policy and are not writable.
    if (!READ_ONLY_AGENT_IDS.includes(action.agent)) return null;
    const value = action.value;
    const valid = value === 'all' || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
    if (!valid) return null;
    // Shape-only validation on purpose: the service list gates which rows the
    // UI shows, but stored settings stay snapshot-independent so explicit
    // lists survive services coming and going (spec B: plain stored values).
    return withSpecialistField(next, action.agent, 'externalTools', value === 'all' ? 'all' : value.slice());
  }
  if (action.type === 'setExternalPolicy') {
    // Service-level read-only confirmation. 'read-only' unlocks a service whose
    // readOnly status could not be determined; 'auto' withdraws it.
    if (typeof action.id !== 'string' || action.id === '') return null;
    if (action.mode !== 'read-only' && action.mode !== 'auto') return null;
    const policies = normalizeExternalToolPolicies(next.externalToolPolicies);
    if (action.mode === 'read-only') policies[action.id] = 'read-only';
    else delete policies[action.id];
    next.externalToolPolicies = policies;
    return next;
  }
  return null;
}

/** Replace one field of one specialist assignment in the active scheme. */
function withSpecialistField(next, agent, field, value) {
  const scheme = activeSchemeOf(next);
  if (scheme === null) return null;
  const schemeIndex = next.schemes.indexOf(scheme);
  const assignment = normalizeAssignment(scheme.specialists[agent]);
  next.schemes[schemeIndex] = {
    ...cloneJson(scheme),
    specialists: { ...cloneJson(scheme.specialists), [agent]: { ...cloneJson(assignment), [field]: value } },
  };
  return next;
}

/** Patch one fallback-list entry (ticket 05): merges the given fields into
 * the entry at `index` and stores the whole assignment back. */
function withFallbackEntry(next, agent, index, patch) {
  const scheme = activeSchemeOf(next);
  if (scheme === null) return null;
  const schemeIndex = next.schemes.indexOf(scheme);
  const assignment = normalizeAssignment(scheme.specialists[agent]);
  const fallbacks = assignment.fallbacks.slice();
  fallbacks[index] = { ...fallbacks[index], ...patch };
  next.schemes[schemeIndex] = {
    ...cloneJson(scheme),
    specialists: { ...cloneJson(scheme.specialists), [agent]: { ...cloneJson(assignment), fallbacks } },
  };
  return next;
}

/** Remove the fallback-list entry at `index` (ticket 05) and store the whole
 * assignment back. */
function withoutFallbackEntry(next, agent, index) {
  const scheme = activeSchemeOf(next);
  if (scheme === null) return null;
  const schemeIndex = next.schemes.indexOf(scheme);
  const assignment = normalizeAssignment(scheme.specialists[agent]);
  const fallbacks = assignment.fallbacks.slice();
  fallbacks.splice(index, 1);
  next.schemes[schemeIndex] = {
    ...cloneJson(scheme),
    specialists: { ...cloneJson(scheme.specialists), [agent]: { ...cloneJson(assignment), fallbacks } },
  };
  return next;
}

/**
 * Turn one user action into settings path operations (version-checked writes).
 * Whole-top-level-field writes only: every path targets a volatile field, the
 * write replaces that volatile subtree atomically, and unknown fields inside
 * it survive because the written value is the normalized config itself.
 * Returns the operations array, or null when the action is invalid.
 */
export function planWrite(config, action) {
  const next = applyAction(config, action);
  if (next === null) return null;
  if (action.type === 'toggleMaster') {
    return [{ op: 'set', path: ['enabled'], value: next.enabled }];
  }
  if (action.type === 'toggleSpecialistsFirst') {
    return [{ op: 'set', path: ['specialistsFirst'], value: next.specialistsFirst }];
  }
  if (action.type === 'setDelegationStrategy') {
    return [{ op: 'set', path: ['delegationStrategy'], value: next.delegationStrategy }];
  }
  if (action.type === 'selectScheme') {
    return [{ op: 'set', path: ['activeScheme'], value: next.activeScheme }];
  }
  if (action.type === 'createScheme' || action.type === 'deleteScheme') {
    // One versioned write (one revision) covering both changed fields: the
    // schemes list plus the selection (create always switches; delete falls
    // back to 默认 only when the current scheme was removed).
    return [
      { op: 'set', path: ['schemes'], value: next.schemes },
      { op: 'set', path: ['activeScheme'], value: next.activeScheme },
    ];
  }
  if (action.type === 'setExternalPolicy') {
    return [{ op: 'set', path: ['externalToolPolicies'], value: next.externalToolPolicies }];
  }
  // toggleSpecialist, renameScheme, selectModel, selectEffort,
  // selectFallbackModel, selectFallbackEffort, addFallback, removeFallback
  // and selectExternalTools only touch the schemes subtree.
  return [{ op: 'set', path: ['schemes'], value: next.schemes }];
}

// ── model catalog views (ticket 04) ─────────────────────────────────────────
// The session model catalog face ({ groups, failures }) is outside data. The
// settings layer needs a hardened view of it plus two questions: is a stored
// (provider, model) pair still usable, and which effort tiers does a model
// declare. All pure JSON-in / JSON-out, so the parity test mirrors them
// verbatim against the client copy. Availability follows the spec glossary
// 「不可用」: provider not routable, provider has a catalog failure record, or
// the model is no longer in the catalog.

/**
 * Harden the raw session catalog into the canonical view used everywhere else.
 * Drops malformed groups / models / failures, maps each model's declared
 * effort tiers to plain { id, name } pairs, extracts the stored default model
 * reference ({ provider, model }, or null when it does not parse) and keeps
 * catalog order (the host already orders groups deterministically). Accepts
 * anything; never throws.
 */
export function normalizeCatalogView(raw) {
  const out = { groups: [], failures: [], default: null };
  if (!isPlainObject(raw)) return out;
  if (Array.isArray(raw.groups)) {
    for (const group of raw.groups) {
      if (!isPlainObject(group) || typeof group.id !== 'string' || group.id === '') continue;
      const models = [];
      if (Array.isArray(group.models)) {
        for (const model of group.models) {
          if (!isPlainObject(model)) continue;
          if (typeof model.id !== 'string' || model.id === '' || typeof model.name !== 'string') continue;
          const efforts = [];
          let defaultEffort = null;
          if (isPlainObject(model.reasoning)) {
            if (Array.isArray(model.reasoning.efforts)) {
              for (const tier of model.reasoning.efforts) {
                if (!isPlainObject(tier)) continue;
                if (typeof tier.id !== 'string' || tier.id === '' || typeof tier.name !== 'string') continue;
                efforts.push({ id: tier.id, name: tier.name });
              }
            }
            if (typeof model.reasoning.defaultEffort === 'string' && model.reasoning.defaultEffort !== '') {
              defaultEffort = model.reasoning.defaultEffort;
            }
          }
          models.push({ id: model.id, name: model.name, efforts, defaultEffort });
        }
      }
      out.groups.push({ id: group.id, name: typeof group.name === 'string' ? group.name : group.id, models });
    }
  }
  if (Array.isArray(raw.failures)) {
    for (const failure of raw.failures) {
      if (!isPlainObject(failure) || typeof failure.id !== 'string' || failure.id === '') continue;
      out.failures.push({
        id: failure.id,
        name: typeof failure.name === 'string' ? failure.name : failure.id,
        message: typeof failure.message === 'string' ? failure.message : '',
      });
    }
  }
  // The stored default model reference survives only in the { provider,
  // model } object shape — any other form (including the compact 'p/m'
  // string) collapses to null so the store keeps exactly one contract.
  if (isPlainObject(raw.default) && isModelRef(raw.default)) {
    out.default = { provider: raw.default.provider, model: raw.default.model };
  }
  return out;
}

/** Find one model entry in a normalized catalog view. Returns the entry or null. */
export function findCatalogModel(view, provider, modelId) {
  if (!isPlainObject(view) || !Array.isArray(view.groups)) return null;
  const group = view.groups.find((entry) => entry.id === provider);
  if (group === undefined) return null;
  return group.models.find((model) => model.id === modelId) ?? null;
}

/**
 * Availability of a stored model reference against a ready catalog view —
 * the spec glossary 「不可用」 in its three shapes. Returns { available,
 * reason } with reason 'ok' | 'provider-failed' | 'provider-missing' |
 * 'model-missing' | 'no-catalog' | 'invalid'. The failure record wins over
 * the group scan: a provider that dropped out is diagnosed by its record when
 * one exists.
 */
export function modelAvailability(view, ref) {
  if (!isModelRef(ref)) return { available: false, reason: 'invalid' };
  if (!isPlainObject(view) || !Array.isArray(view.groups)) return { available: false, reason: 'no-catalog' };
  if (Array.isArray(view.failures) && view.failures.some((failure) => failure.id === ref.provider)) {
    return { available: false, reason: 'provider-failed' };
  }
  const group = view.groups.find((entry) => entry.id === ref.provider);
  if (group === undefined) return { available: false, reason: 'provider-missing' };
  if (!group.models.some((model) => model.id === ref.model)) return { available: false, reason: 'model-missing' };
  return { available: true, reason: 'ok' };
}

/**
 * The effort tiers a concrete model declares. Returns { ok: true, tiers,
 * defaultEffort } for a model found in the view (tiers: [{ id, name }] in
 * catalog order), { ok: false, tiers: [], defaultEffort: null } for
 * 'inherit', an unknown model, or a non-ready view. `defaultEffort` is the
 * tier id the catalog marks as the model's default, when it declares one.
 */
export function effortTiers(view, ref) {
  if (!isModelRef(ref)) return { ok: false, tiers: [], defaultEffort: null };
  const model = findCatalogModel(view, ref.provider, ref.model);
  if (model === null) return { ok: false, tiers: [], defaultEffort: null };
  return {
    ok: true,
    tiers: (Array.isArray(model.efforts) ? model.efforts : []).map((tier) => ({ id: tier.id, name: tier.name })),
    defaultEffort: typeof model.defaultEffort === 'string' ? model.defaultEffort : null,
  };
}

// ── vision (ticket 10) ───────────────────────────────────────────────────────
// Which models of which providers accept images. The snapshot comes from the
// host half's remote face ({ providers: [{ id, models: [{ id, vision }] }],
// failures: [{ id, message }] }); a missing boolean stays undefined (「未知」),
// never false.

/**
 * Harden the raw vision endpoint payload. Keeps request order, drops garbage
 * entries, coerces every model's vision flag with `=== true` and isolates
 * per-provider listing failures. Accepts anything; never throws.
 */
export function normalizeVisionView(raw) {
  const out = { providers: [], failures: [] };
  if (!isPlainObject(raw)) return out;
  if (Array.isArray(raw.providers)) {
    for (const provider of raw.providers) {
      if (!isPlainObject(provider) || typeof provider.id !== 'string' || provider.id === '') continue;
      const models = [];
      if (Array.isArray(provider.models)) {
        for (const model of provider.models) {
          if (!isPlainObject(model) || typeof model.id !== 'string' || model.id === '') continue;
          models.push({ id: model.id, vision: model.vision === true });
        }
      }
      out.providers.push({ id: provider.id, models });
    }
  }
  if (Array.isArray(raw.failures)) {
    for (const failure of raw.failures) {
      if (!isPlainObject(failure) || typeof failure.id !== 'string' || failure.id === '') continue;
      out.failures.push({ id: failure.id, message: typeof failure.message === 'string' ? failure.message : '' });
    }
  }
  return out;
}

/**
 * Stamp each catalog model with its vision flag from a ready vision view.
 * Catalog models the snapshot did not query stay undefined (「未知」); vision
 * entries without a catalog model are ignored — merges annotate, never add.
 * Returns a new view; neither input is mutated.
 */
export function mergeVisionIntoCatalog(view, visionView) {
  const flags = new Map();
  if (isPlainObject(visionView) && Array.isArray(visionView.providers)) {
    for (const provider of visionView.providers) {
      if (!isPlainObject(provider) || typeof provider.id !== 'string' || !Array.isArray(provider.models)) continue;
      for (const model of provider.models) {
        if (isPlainObject(model) && typeof model.id === 'string') flags.set(`${provider.id}\u0000${model.id}`, model.vision);
      }
    }
  }
  const merged = { groups: [], failures: [], default: isPlainObject(view?.default) ? { ...view.default } : null };
  if (isPlainObject(view) && Array.isArray(view.groups)) {
    for (const group of view.groups) {
      const models = [];
      if (Array.isArray(group.models)) {
        for (const model of group.models) {
          const vision = flags.get(`${group.id}\u0000${model.id}`);
          models.push({ ...model, vision });
        }
      }
      merged.groups.push({ ...group, models });
    }
  }
  if (isPlainObject(view) && Array.isArray(view.failures)) merged.failures = view.failures.map((entry) => ({ ...entry }));
  return merged;
}

// ── external tools (ticket 05) ───────────────────────────────────────────────
// Per-agent external-tools policy plus a hardened view of the connected MCP
// services. The live service snapshot comes from the host half's remote face
// ({ connected: [{ id, tools }], failures: [{ id, message }] }); everything
// below re-derives from that snapshot on every call, so connection changes
// show up without any cached state.
//
// 「查询类工具」 (query-class tools) is THE shared notion of spec F's read-only
// whitelist: a tool whose name (after the `mcp__<service>__` prefix) starts
// with one of QUERY_TOOL_PREFIXES. Ticket 08 reuses isQueryToolName +
// QUERY_TOOL_PREFIXES from this module — do not duplicate the predicate.

export const MCP_TOOL_PREFIX = 'mcp__';

export const QUERY_TOOL_PREFIXES = ['get_', 'list_', 'search_', 'read_', 'query_', 'find_', 'fetch_', 'describe_', 'lookup_'];

/** The agents whose external tools may be narrowed (侦察/顾问/观察). */
export const READ_ONLY_AGENT_IDS = ['explorer', 'oracle', 'observer'];

/**
 * Is this tool name a query-class tool? MCP tools arrive as
 * `mcp__<service>__<tool>`; the predicate isolates the tool part (everything
 * after the first `__` inside the `mcp__` namespace) and matches it
 * case-insensitively against QUERY_TOOL_PREFIXES. A bare tool name without
 * the prefix (as some hosts register non-MCP tools) is treated as the tool
 * part itself. Accepts anything; non-strings are never query tools.
 */
export function isQueryToolName(name) {
  if (typeof name !== 'string' || name === '') return false;
  let bare = name;
  if (bare.toLowerCase().startsWith(MCP_TOOL_PREFIX)) bare = bare.slice(MCP_TOOL_PREFIX.length);
  const segments = bare.split('__');
  const tool = segments.length >= 2 ? segments.slice(1).join('__') : segments[0];
  const lower = tool.toLowerCase();
  return QUERY_TOOL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Canonical tool entry `{ name, readOnly }`. The host sends objects carrying
 * MCP's readOnlyHint when the server declares one; a bare string (older
 * snapshots, tests, hand-written fixtures) means "no metadata" → readOnly
 * null. Accepts anything; malformed entries become null.
 */
export function normalizeToolEntry(tool) {
  if (typeof tool === 'string') return tool === '' ? null : { name: tool, readOnly: null };
  if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name === '') return null;
  const readOnly = typeof tool.readOnly === 'boolean' ? tool.readOnly : null;
  return { name: tool.name, readOnly };
}

/** Tool names of a canonical service entry (drops malformed entries). */
export function toolNamesOf(tools) {
  if (!Array.isArray(tools)) return [];
  const names = [];
  for (const tool of tools) {
    const entry = typeof tool === 'string' ? normalizeToolEntry(tool) : tool;
    if (entry !== null && typeof entry?.name === 'string' && entry.name !== '') names.push(entry.name);
  }
  return names;
}

/** Does this service's tool list contain at least one query-class tool? */
export function hasQueryTools(tools) {
  return toolNamesOf(tools).some((name) => isQueryToolName(name));
}

/**
 * Services whose ENTIRE toolset counts as query-class (spec F): none of their
 * tool names carries a query prefix (e.g. Context7's `resolve-library-id`,
 * sequential-thinking's `sequentialthinking`) yet every one of them is
 * read-only. Case-insensitive service ids; extend the list here, not at the
 * call sites.
 */
export const ALWAYS_QUERY_SERVICES = ['context7', 'sequential-thinking'];

/** Is this MCP service id one of the always-query-class services? */
export function isAlwaysQueryService(serviceId) {
  if (typeof serviceId !== 'string' || serviceId === '') return false;
  const lower = serviceId.toLowerCase();
  return ALWAYS_QUERY_SERVICES.some((id) => id.toLowerCase() === lower);
}

/**
 * Harden the raw host snapshot into the canonical view: `connected[]` entries
 * carry `{ id, tools: [{ name, readOnly }] }`, `failures[]` carries
 * `{ id, message }`. Accepts bare tool-name strings for older snapshots.
 * Accepts anything; never throws.
 */
export function normalizeServiceSnapshot(raw) {
  const out = { connected: [], failures: [] };
  if (!isPlainObject(raw)) return out;
  if (Array.isArray(raw.connected)) {
    for (const entry of raw.connected) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id === '') continue;
      const tools = [];
      if (Array.isArray(entry.tools)) {
        for (const tool of entry.tools) {
          const normalized = normalizeToolEntry(tool);
          if (normalized !== null) tools.push(normalized);
        }
      }
      out.connected.push({ id: entry.id, tools });
    }
  }
  if (Array.isArray(raw.failures)) {
    for (const failure of raw.failures) {
      if (!isPlainObject(failure) || typeof failure.id !== 'string' || failure.id === '') continue;
      out.failures.push({ id: failure.id, message: typeof failure.message === 'string' ? failure.message : '' });
    }
  }
  return out;
}

/**
 * Repair stored per-service policies: `{ [serviceId]: 'read-only' }` only.
 * Anything else is dropped (unknown modes never unlock a service). Returns a
 * new object; never throws.
 */
export function normalizeExternalToolPolicies(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [id, mode] of Object.entries(raw)) {
    if (typeof id === 'string' && id !== '' && mode === 'read-only') out[id] = 'read-only';
  }
  return out;
}

/**
 * Classify one connected service for the read-only picker and the runtime
 * gate. Order matters:
 *   1. any tool explicitly flagged `readOnly: false` → 'write' (never usable,
 *      no confirmation can unlock it);
 *   2. always-query services (context7 / sequential-thinking) → 'read-only';
 *   3. a user-confirmed `read-only` policy → 'read-only';
 *   4. no tool detail at all (`tools: []`, ticket 13-A: the manager says the
 *      server is connected but the registry exposes no `mcp__<server>__*`
 *      entries right now) → 'undetermined': it counts as usable so the tools
 *      button never reads 未连接 while services are connected, but the picker
 *      keeps the row greyed and unchecked — the runtime gate is name-based
 *      (readonlyAllowList) so an undetermined service grants nothing;
 *   5. a query-named tool present → 'read-only';
 *   6. every tool explicitly flagged `readOnly: true` → 'read-only';
 *   7. otherwise → 'unknown' (needs explicit confirmation).
 * Returns { status, source } where source is 'write' | 'always' | 'policy' |
 * 'no-detail' | 'heuristic' | 'metadata' | null.
 */
export function serviceReadOnlyness(entry, policies) {
  if (!isPlainObject(entry) || typeof entry.id !== 'string') return { status: 'unknown', source: null };
  const tools = Array.isArray(entry.tools) ? entry.tools : [];
  if (tools.some((tool) => tool?.readOnly === false)) return { status: 'write', source: 'write' };
  if (isAlwaysQueryService(entry.id)) return { status: 'read-only', source: 'always' };
  const confirmed = normalizeExternalToolPolicies(policies);
  if (confirmed[entry.id] === 'read-only') return { status: 'read-only', source: 'policy' };
  if (tools.length === 0) return { status: 'undetermined', source: 'no-detail' };
  if (hasQueryTools(tools)) return { status: 'read-only', source: 'heuristic' };
  if (tools.length > 0 && tools.every((tool) => tool?.readOnly === true)) {
    return { status: 'read-only', source: 'metadata' };
  }
  return { status: 'unknown', source: null };
}

/**
 * Service ids that count as usable for the tools button and the picker:
 * confirmed read-only services plus undetermined ones (no tool detail —
 * ticket 13-A). Undetermined ids keep the button honest (connected services
 * exist) while the runtime gate stays name-based and grants them nothing.
 */
export function usableServiceNames(snapshot, policies) {
  return normalizeServiceSnapshot(snapshot).connected
    .filter((entry) => {
      const status = serviceReadOnlyness(entry, policies).status;
      return status === 'read-only' || status === 'undetermined';
    })
    .map((entry) => entry.id);
}

/**
 * Repair a stored externalTools value: 'all' or a string[] copy, else 'all'.
 * Shared by ticket 05's button surface and ticket 08's read-only allow list —
 * both must interpret the stored value identically.
 */
export function normalizeExternalTools(value) {
  if (value === 'all') return 'all';
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.slice();
  return 'all';
}

/**
 * The button state for one agent's stored externalTools against the live
 * snapshot. mode is the locale-neutral label derivation the client maps to
 * copy: 'not-connected' (button disabled, only when no service is connected)
 * | 'all' | 'none' (stored empty list) | 'partial' (「已选 N 个」 counting the
 * stored list verbatim — stale names stay stored and count, spec B/H; the
 * client may still show 「全部」 for a partial list that exactly equals the
 * usable set — ticket 31, display only, see explicitListEqualsUsable).
 * Never throws.
 */
export function externalToolsState(externalTools, snapshot, policies) {
  const usable = usableServiceNames(snapshot, policies);
  if (usable.length === 0) return { mode: 'not-connected', usable, selected: [] };
  const value = normalizeExternalTools(externalTools);
  if (value === 'all') return { mode: 'all', usable, selected: [] };
  const selected = value;
  if (selected.length === 0) return { mode: 'none', usable, selected };
  return { mode: 'partial', usable, selected };
}

/**
 * True when the stored explicit list, as a set, is exactly the current
 * usable set (ticket 31): the button may then show 「全部」 while the stored
 * value stays the explicit list — no write-back to 'all'. A stale name
 * (list-only) or a newly connected usable service (usable-only) breaks the
 * equality, so the label falls back to 「已选 N 个」; order and duplicates
 * do not matter (set semantics). Never throws.
 */
export function explicitListEqualsUsable(selected, usable) {
  const chosen = new Set();
  if (Array.isArray(selected)) {
    for (const item of selected) if (typeof item === 'string') chosen.add(item);
  }
  const live = new Set();
  if (Array.isArray(usable)) {
    for (const item of usable) if (typeof item === 'string') live.add(item);
  }
  if (chosen.size !== live.size) return false;
  for (const id of chosen) if (!live.has(id)) return false;
  return true;
}

/**
 * Checkbox rows for the popover: every connected service in snapshot order,
 * with its read-only classification. `usable` mirrors `status === 'read-only'`;
 * `confirmed` marks services unlocked by an explicit user policy (so the UI can
 * offer 「取消确认」). Checked only for usable services present in the stored
 * explicit list (in 'all' mode the client renders all usable rows checked —
 * stored value stays 'all').
 */
export function serviceRows(snapshot, externalTools, policies) {
  const view = normalizeServiceSnapshot(snapshot);
  const chosen = normalizeExternalTools(externalTools);
  const confirmedPolicies = normalizeExternalToolPolicies(policies);
  const rows = [];
  for (const entry of view.connected) {
    const verdict = serviceReadOnlyness(entry, confirmedPolicies);
    const usable = verdict.status === 'read-only';
    rows.push({
      id: entry.id,
      tools: toolNamesOf(entry.tools),
      status: verdict.status,
      source: verdict.source,
      confirmed: verdict.source === 'policy',
      usable,
      checked: usable && chosen !== 'all' && chosen.includes(entry.id),
    });
  }
  return rows;
}

/**
 * Toggle one service in an agent's externalTools list. `usable` is the live
 * usable-service list (usableServiceNames output). Checking starts or grows
 * the explicit list; unchecking shrinks it, and unchecking inside 'all' mode
 * starts the explicit list as every usable service except that one (an empty
 * result means 「无」 — stored as [], never conflated with 'all'). Returns the
 * next value ('all' | string[]) or null for no-ops / invalid input.
 */
export function toggleExternalService(externalTools, serviceId, checked, usable) {
  if (typeof serviceId !== 'string' || serviceId === '' || typeof checked !== 'boolean') return null;
  const ids = Array.isArray(usable) ? usable.filter((item) => typeof item === 'string') : [];
  const current = normalizeExternalTools(externalTools);
  if (checked) {
    if (current !== 'all' && current.includes(serviceId)) return null; // already chosen
    const list = current === 'all' ? [] : current.slice();
    if (!list.includes(serviceId)) list.push(serviceId);
    return list;
  }
  if (current === 'all') {
    // 'all' minus one service: the full usable list without it.
    return ids.filter((id) => id !== serviceId);
  }
  if (!current.includes(serviceId)) return null; // not chosen — no-op
  return current.filter((id) => id !== serviceId);
}
