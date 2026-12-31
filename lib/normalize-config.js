// Derived from dsh-opencode-slim 1.1.5 config.js (MIT, Copyright (c) 2026 the dsh-opencode-slim authors); see NOTICE.

import { validateMemberPermissions, isForcedDeniedMemberTool } from './member-permissions.js';

export const AGENT_IDS = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian'];
const AGENT_ID_SET = new Set(AGENT_IDS);

export const FACTORY_SCHEME_ID = 'default';

export const DELEGATION_STRATEGIES = ['conservative', 'balanced', 'aggressive'];

export const MAX_FALLBACKS = 3;
export const MAX_PROMPT_LENGTH = 8000;

export const DEFAULT_ADMISSION_WAIT_MS = 30000;
export const MAX_ADMISSION_WAIT_MS = 2147483647;
export const DEFAULT_COUNCIL_WAIT_MINUTES = 99999;

const WORK_DEFAULTS = {
  specialistsFirst: true,
  delegationStrategy: 'balanced',
  mainEffort: 'dynamic',
  slimAutoRead: true,
  slimAutoReadMaxRequests: 4,
  slimAutoReadMaxReadLines: 80,
  slimAutoReadMaxOutputBytes: 8192,
  slimAutoReadAlignReadLimit: true,
  slimAutoReadSpill: false,
};
const WORK_KEYS = [...Object.keys(WORK_DEFAULTS), 'auto', 'council'];
const SEAT_IDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
const SEAT_DEFAULTS = { model: 'inherit', effort: 'inherit', prompt: '', externalTools: 'all' };
const AUTO_TRIGGERS = ['turn', 'step', 'adaptive'];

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
    prompt: '',
    fallbacks: [],
    externalTools: 'all',
  };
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

export function normalizeExternalTools(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : 'all';
}

function normalizeAssignment(value) {
  const assignment = isPlainObject(value) ? value : {};
  assignment.enabled = typeof assignment.enabled === 'boolean' ? assignment.enabled : true;
  assignment.model = isModelRef(assignment.model) ? assignment.model : 'inherit';
  assignment.effort = typeof assignment.effort === 'string' ? assignment.effort : 'default';
  if (typeof assignment.prompt !== 'string') assignment.prompt = '';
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
  assignment.externalTools = normalizeExternalTools(assignment.externalTools);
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

function normalizeMemberPermissions(permissions) {
  for (const group of Object.keys(permissions)) {
    const value = permissions[group];
    if (value === undefined) {
      delete permissions[group];
      continue;
    }
    if (Array.isArray(value)) {
      const filtered = value.filter((id) => !isForcedDeniedMemberTool(id));
      if (filtered.length !== value.length) permissions[group] = filtered;
      continue;
    }
    const ids = Array.isArray(value.allow) ? value.allow : [];
    const filtered = ids.filter((id) => !isForcedDeniedMemberTool(id));
    if (filtered.length !== ids.length) value.allow = filtered;
  }
  return permissions;
}

function normalizeExternalToolPolicies(value) {
  if (!isPlainObject(value)) return {};
  for (const id of Object.keys(value)) {
    if (id === '' || value[id] !== 'read-only') delete value[id];
  }
  return value;
}

// Schemes replace whole routes and arrays. Only council members inherit individual fields.
function workOf(scheme, legacy) {
  const work = {};
  for (const [key, fallback] of Object.entries(WORK_DEFAULTS)) {
    work[key] = scheme[key] ?? legacy[key] ?? fallback;
  }
  if (typeof work.specialistsFirst !== 'boolean') work.specialistsFirst = true;
  if (!DELEGATION_STRATEGIES.includes(work.delegationStrategy)) work.delegationStrategy = 'balanced';
  const auto = work.auto = {
    trigger: 'adaptive', mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local', taskCard: false,
    ...legacy.auto, ...scheme.auto,
  };
  if (!AUTO_TRIGGERS.includes(auto.trigger)) auto.trigger = 'adaptive';
  if (auto.mode !== 'model') auto.mode = 'local';
  if (auto.failure !== 'default') auto.failure = 'local';

  const base = legacy.council;
  const own = scheme.council;
  const council = work.council = {
    enabled: true, useMain: false, mainEffort: 'inherit', maxWaitMinutes: DEFAULT_COUNCIL_WAIT_MINUTES,
    ...base, ...own,
    seats: { ...base?.seats, ...own?.seats },
  };
  council.admissionWaitMs ??= DEFAULT_ADMISSION_WAIT_MS;
  for (const [index, id] of SEAT_IDS.entries()) {
    const seat = council.seats[id] = { enabled: index < 3, ...SEAT_DEFAULTS, ...base?.seats?.[id], ...own?.seats?.[id] };
    seat.externalTools = normalizeExternalTools(seat.externalTools);
  }
  // Main-model synthesis can carry an opaque legacy independent synthesizer.
  if (council.synthesizer === undefined || isPlainObject(council.synthesizer)) {
    council.synthesizer = {
      ...SEAT_DEFAULTS, ...(isPlainObject(base?.synthesizer) && base.synthesizer), ...own?.synthesizer,
    };
    council.synthesizer.externalTools = normalizeExternalTools(council.synthesizer.externalTools);
  }
  return work;
}

function checkInteger(key, value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${key} must be an integer from ${min} to ${max}`);
  }
}

function validateWork(work) {
  const { council } = work;
  checkInteger('council.admissionWaitMs', council.admissionWaitMs, 1, MAX_ADMISSION_WAIT_MS);
  checkInteger('council.maxWaitMinutes', council.maxWaitMinutes, 1, DEFAULT_COUNCIL_WAIT_MINUTES);
  if (council.enabled && SEAT_IDS.filter(id => council.seats[id].enabled === true).length < 2) {
    throw new TypeError('council requires at least two enabled seats');
  }
  // A sparse scheme can inherit useMain, so the schema alone cannot tell if synthesis is hidden.
  if (council.enabled && !council.useMain) {
    const { model, prompt, effort } = council.synthesizer ?? {};
    const temperature = model?.temperature;
    if ((model !== 'inherit' && (!isModelRef(model) || !model.provider || !model.model))
      || (temperature != null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2))
      || typeof prompt !== 'string' || prompt.length > MAX_PROMPT_LENGTH || typeof effort !== 'string') {
      throw new TypeError('council.synthesizer must be a valid independent assignment');
    }
  }
  checkInteger('auto.timeoutMs', work.auto.timeoutMs, 100, 60000);
  checkInteger('slimAutoReadMaxRequests', work.slimAutoReadMaxRequests, 1, 8);
  checkInteger('slimAutoReadMaxReadLines', work.slimAutoReadMaxReadLines, 1, 500);
  checkInteger('slimAutoReadMaxOutputBytes', work.slimAutoReadMaxOutputBytes, 1024, 65536);
  for (const key of ['slimAutoRead', 'slimAutoReadAlignReadLimit', 'slimAutoReadSpill']) {
    if (typeof work[key] !== 'boolean') throw new TypeError(`${key} must be a boolean`);
  }
}

// Only project work fields; routes and permissions stay on the scheme resolved by activeSchemeOf.
export function sessionSchemeWork(scheme, config) {
  if (Object.hasOwn(scheme, 'memberPermissions') && scheme.memberPermissions !== undefined) {
    validateMemberPermissions(scheme.memberPermissions);
  }
  const work = WORK_KEYS.every(key => Object.hasOwn(scheme, key))
    ? Object.fromEntries(WORK_KEYS.map(key => [key, scheme[key]]))
    : workOf(scheme, config);
  validateWork(work);
  return work;
}

export function normalizeConfig(raw) {
  const config = isPlainObject(raw) ? raw : {};
  const schemes = Array.isArray(config.schemes) ? config.schemes : [];
  const byId = new Map();
  for (const scheme of schemes) {
    if (!isPlainObject(scheme)) continue;
    if (Object.hasOwn(scheme, 'memberPermissions') && scheme.memberPermissions !== undefined) {
      validateMemberPermissions(scheme.memberPermissions);
    }
    const id = typeof scheme.id === 'string' && scheme.id ? scheme.id : FACTORY_SCHEME_ID;
    if (!byId.has(id)) byId.set(id, scheme);
  }
  const activeScheme = byId.has(config.activeScheme) ? config.activeScheme : FACTORY_SCHEME_ID;
  const activeWork = workOf(byId.get(activeScheme) ?? {}, config);
  validateWork(activeWork);

  schemes.length = 0;
  if (!byId.has(FACTORY_SCHEME_ID)) schemes.push({ id: FACTORY_SCHEME_ID });
  for (const scheme of byId.values()) schemes.push(scheme);
  for (const scheme of schemes) {
    normalizeScheme(scheme);
    if (Object.hasOwn(scheme, 'memberPermissions') && scheme.memberPermissions !== undefined) {
      normalizeMemberPermissions(scheme.memberPermissions);
    }
    Object.assign(scheme, scheme.id === activeScheme ? activeWork : workOf(scheme, config));
  }

  // Never let arbitrary scheme extensions override enabled, trust policy or the scheme list.
  Object.assign(config, activeWork);
  config.enabled = typeof config.enabled === 'boolean' ? config.enabled : true;
  config.activeScheme = activeScheme;
  config.schemes = schemes;
  config.externalToolPolicies = normalizeExternalToolPolicies(config.externalToolPolicies);
  activeIndexByConfig.set(config, schemes.findIndex(scheme => scheme.id === activeScheme));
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
