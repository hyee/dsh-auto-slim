/**
 * Pure configuration normalization for dsh-auto-slim.
 *
 * Derived from dsh-opencode-slim v1.1.5 upstream/config.js (MIT, Copyright (c)
 * 2026 the dsh-opencode-slim authors; see LICENSE and NOTICE). Only read-time
 * configuration normalization is kept; the upstream scheme CRUD, catalog,
 * vision and MCP view helpers are intentionally not copied.
 *
 * Upstream-compatible schema and defaults:
 *   enabled               boolean                   true
 *   specialistsFirst      boolean                   true
 *   delegationStrategy    'conservative' | 'balanced' | 'aggressive'  'balanced'
 *   activeScheme          string                    'default'
 *   schemes               Scheme[]                  [factoryScheme()]
 *   externalToolPolicies  { [serviceId]: 'read-only' }  {}
 *
 *   Scheme     { id: string, name: string, specialists: { [agent]: Assignment } }
 *   Assignment { enabled: boolean, model: 'inherit' | { provider, model },
 *                effort: string, fallbacks: Array<{ provider, model, effort }>,
 *                externalTools: 'all' | string[] }
 *
 * Deliberate differences from upstream:
 * - `normalizeConfig(raw)` does not deep/JSON clone. It repairs `raw` in place
 *   and returns that same root for plain-object input, so callers must pass an
 *   independent, mutable JSON tree and must not reuse it afterwards. The result
 *   is ready to be deep-frozen by the caller (ConfigStore). Unknown fields at
 *   every level (top-level business config, scheme/assignment extras, fallback
 *   extras, unknown specialist entries) are preserved; upstream rebuilds
 *   top-level fields and drops fallback extras and non-object specialist
 *   entries.
 * - The canonical specialist list keeps the five upstream roles and appends
 *   `librarian` as the sixth ordinary specialist. A missing or non-object
 *   `specialists` map is also filled with the canonical defaults instead of
 *   staying empty; every existing role's fields are preserved.
 * - `activeSchemeOf(config)` first uses a WeakMap index recorded by the last
 *   `normalizeConfig` call (O(1), no property added to the config); it verifies
 *   the id and falls back to upstream's linear scan for cloned or
 *   not-yet-normalized configs.
 * - For upstream-shaped data, known-field repairs otherwise match 1.1.5:
 *   legacy fallbackModel/fallbackEffort migration, promptAppend removal and
 *   the 3-fallback cap.
 * - A present `council.admissionWaitMs` is normalized without touching the
 *   rest of the council section: missing or nullish values become 30000 and
 *   invalid explicit values are rejected before any other field is repaired.
 *   An absent council section stays absent for upstream parity.
 */

export const AGENT_IDS = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian'];
const AGENT_ID_SET = new Set(AGENT_IDS);

export const FACTORY_SCHEME_ID = 'default';

export const DELEGATION_STRATEGIES = ['conservative', 'balanced', 'aggressive'];

/** Ticket 05 (ADR 0008): at most three ordered fallback routes per specialist. */
export const MAX_FALLBACKS = 3;

/** Council capacity-admission wait: positive integer ms within the safe timer range. */
export const DEFAULT_ADMISSION_WAIT_MS = 30000;
export const MAX_ADMISSION_WAIT_MS = 2147483647;
export const DEFAULT_COUNCIL_WAIT_MINUTES = 99999;

/** Scheme id -> index recorded by normalizeConfig for O(1) activeSchemeOf. */
const activeIndexByConfig = new WeakMap();

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isModelRef(value) {
  return isPlainObject(value) && typeof value.provider === 'string' && typeof value.model === 'string';
}

function defaultAssignment() {
  return {
    enabled: true,
    model: 'inherit',
    effort: 'default',
    fallbacks: [],
    externalTools: 'all',
  };
}

function factoryScheme() {
  const specialists = {};
  for (const agent of AGENT_IDS) specialists[agent] = defaultAssignment();
  return { id: FACTORY_SCHEME_ID, name: '', specialists };
}

/** Canonical default configuration (fresh object). */
export function defaultConfig() {
  return normalizeConfig({});
}

function normalizeFallbackEntry(value) {
  const entry = isPlainObject(value) ? value : {};
  entry.provider = typeof entry.provider === 'string' ? entry.provider : '';
  entry.model = typeof entry.model === 'string' ? entry.model : '';
  entry.effort = typeof entry.effort === 'string' ? entry.effort : 'default';
  return entry;
}

/** Repair one assignment in place (upstream normalizeAssignment semantics). */
function normalizeAssignment(value) {
  const assignment = isPlainObject(value) ? value : {};
  assignment.enabled = typeof assignment.enabled === 'boolean' ? assignment.enabled : true;
  assignment.model = isModelRef(assignment.model) ? assignment.model : 'inherit';
  assignment.effort = typeof assignment.effort === 'string' ? assignment.effort : 'default';
  if (Array.isArray(assignment.fallbacks)) {
    const fallbacks = assignment.fallbacks;
    const length = Math.min(fallbacks.length, MAX_FALLBACKS);
    for (let index = 0; index < length; index += 1) {
      fallbacks[index] = normalizeFallbackEntry(fallbacks[index]);
    }
    fallbacks.length = length;
    assignment.fallbacks = fallbacks;
  } else if (isModelRef(assignment.fallbackModel)) {
    // Legacy single-slot shape migrates to the list exactly once.
    assignment.fallbacks = [normalizeFallbackEntry({
      provider: assignment.fallbackModel.provider,
      model: assignment.fallbackModel.model,
      effort: assignment.fallbackEffort,
    })];
  } else {
    assignment.fallbacks = [];
  }
  delete assignment.fallbackModel;
  delete assignment.fallbackEffort;
  if (assignment.externalTools !== 'all') {
    const tools = assignment.externalTools;
    if (!Array.isArray(tools) || !tools.every((item) => typeof item === 'string')) {
      assignment.externalTools = 'all';
    }
  }
  // ADR 0009: removed track; dropping it converges the shape on the next write.
  delete assignment.promptAppend;
  return assignment;
}

/** Repair one scheme in place (upstream normalizeScheme semantics). */
function normalizeScheme(scheme) {
  if (typeof scheme.id !== 'string' || scheme.id === '') scheme.id = FACTORY_SCHEME_ID;
  if (typeof scheme.name !== 'string') scheme.name = '';
  const specialists = isPlainObject(scheme.specialists) ? scheme.specialists : {};
  for (const [agent, assignment] of Object.entries(specialists)) {
    if (AGENT_ID_SET.has(agent)) specialists[agent] = normalizeAssignment(assignment);
    // Unknown specialist entries are kept verbatim (non-upstream config).
  }
  for (const agent of AGENT_IDS) {
    if (!(agent in specialists)) specialists[agent] = defaultAssignment();
  }
  scheme.specialists = specialists;
  return scheme;
}

function normalizeExternalToolPolicies(value) {
  if (!isPlainObject(value)) return {};
  for (const id of Object.keys(value)) {
    if (id === '' || value[id] !== 'read-only') delete value[id];
  }
  return value;
}

function normalizeCouncilAdmissionWait(council) {
  if (!isPlainObject(council)) return;
  const minutes = council.maxWaitMinutes;
  if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > DEFAULT_COUNCIL_WAIT_MINUTES)) {
    throw new TypeError(`council.maxWaitMinutes must be an integer from 1 to ${DEFAULT_COUNCIL_WAIT_MINUTES}`);
  }
  const wait = council.admissionWaitMs;
  if (wait === undefined || wait === null) {
    council.admissionWaitMs = DEFAULT_ADMISSION_WAIT_MS;
    return;
  }
  if (!Number.isSafeInteger(wait) || wait < 1 || wait > MAX_ADMISSION_WAIT_MS) {
    throw new TypeError(
      `council.admissionWaitMs must be a positive safe integer no greater than ${MAX_ADMISSION_WAIT_MS}`,
    );
  }
}

/**
 * Repair an arbitrary stored config into the canonical upstream 1.1.5 shape.
 * Consumes `raw` in place when it is a plain object (no JSON/deep clone) and
 * returns it; non-object input yields a fresh default config. Callers own the
 * input and may freeze the returned tree.
 */
export function normalizeConfig(raw) {
  const config = isPlainObject(raw) ? raw : {};
  normalizeCouncilAdmissionWait(config.council);
  config.enabled = typeof config.enabled === 'boolean' ? config.enabled : true;
  config.specialistsFirst = typeof config.specialistsFirst === 'boolean' ? config.specialistsFirst : true;
  config.delegationStrategy = DELEGATION_STRATEGIES.includes(config.delegationStrategy)
    ? config.delegationStrategy
    : 'balanced';

  const schemes = Array.isArray(config.schemes) ? config.schemes : [];
  const seenIds = new Set();
  let write = 0;
  let hasFactory = false;
  for (let read = 0; read < schemes.length; read += 1) {
    const entry = schemes[read];
    if (!isPlainObject(entry)) continue;
    const scheme = normalizeScheme(entry);
    if (seenIds.has(scheme.id)) continue;
    seenIds.add(scheme.id);
    if (scheme.id === FACTORY_SCHEME_ID) hasFactory = true;
    schemes[write] = scheme;
    write += 1;
  }
  schemes.length = write;
  if (!hasFactory) schemes.unshift(factoryScheme());

  let activeScheme = typeof config.activeScheme === 'string' ? config.activeScheme : FACTORY_SCHEME_ID;
  let activeIndex = schemes.findIndex((scheme) => scheme.id === activeScheme);
  if (activeIndex === -1) {
    activeScheme = FACTORY_SCHEME_ID;
    activeIndex = schemes.findIndex((scheme) => scheme.id === FACTORY_SCHEME_ID);
  }

  config.activeScheme = activeScheme;
  config.schemes = schemes;
  config.externalToolPolicies = normalizeExternalToolPolicies(config.externalToolPolicies);
  activeIndexByConfig.set(config, activeIndex);
  return config;
}

/**
 * The active scheme of a normalized config. O(1) after normalizeConfig via the
 * WeakMap index; a cloned/plain config falls back to the linear scan.
 */
export function activeSchemeOf(config) {
  if (!isPlainObject(config)) return null;
  const schemes = config.schemes;
  if (!Array.isArray(schemes)) return null;
  const cachedIndex = activeIndexByConfig.get(config);
  if (cachedIndex !== undefined) {
    const scheme = schemes[cachedIndex];
    if (isPlainObject(scheme) && scheme.id === config.activeScheme) return scheme;
  }
  return schemes.find((scheme) => isPlainObject(scheme) && scheme.id === config.activeScheme) ?? null;
}
