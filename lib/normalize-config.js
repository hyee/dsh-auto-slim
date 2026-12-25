// Derived from dsh-opencode-slim 1.1.5 config.js (MIT, Copyright (c) 2026 the dsh-opencode-slim authors); see NOTICE.

export const AGENT_IDS = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian'];
const AGENT_ID_SET = new Set(AGENT_IDS);

export const FACTORY_SCHEME_ID = 'default';

export const DELEGATION_STRATEGIES = ['conservative', 'balanced', 'aggressive'];

export const MAX_FALLBACKS = 3;

export const DEFAULT_ADMISSION_WAIT_MS = 30000;
export const MAX_ADMISSION_WAIT_MS = 2147483647;
export const DEFAULT_COUNCIL_WAIT_MINUTES = 99999;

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
  delete assignment.promptAppend;
  return assignment;
}

function normalizeScheme(scheme) {
  if (typeof scheme.id !== 'string' || scheme.id === '') scheme.id = FACTORY_SCHEME_ID;
  if (typeof scheme.name !== 'string') scheme.name = '';
  const specialists = isPlainObject(scheme.specialists) ? scheme.specialists : {};
  for (const [agent, assignment] of Object.entries(specialists)) {
    if (AGENT_ID_SET.has(agent)) specialists[agent] = normalizeAssignment(assignment);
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
