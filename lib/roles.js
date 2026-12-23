// Role business rules for dsh-auto-slim stage 1.
//
// Role duties and guidance are condensed from dsh-opencode-slim 1.1.5
// (https://github.com/liuliwang/dsh-opencode-slim, MIT, Copyright (c) 2026 the
// dsh-opencode-slim authors) upstream/specialists.js and its upstream
// oh-my-opencode-slim role prompts; see LICENSE and NOTICE. This runtime
// module does not import the development-only upstream/ directory. Legacy
// conversation-inheritance handoff wording is intentionally not carried over:
// children receive a self-contained task prompt, and model and effort
// policies stay separate.

import { AGENT_IDS, activeSchemeOf, DELEGATION_STRATEGIES } from './normalize-config.js'

/** The six specialist role ids, in canonical order (librarian appended once). */
export const ROLE_IDS = Object.freeze([...new Set([...AGENT_IDS, 'librarian'])])

/** Read-only specialist role names, including librarian; preserved for future council seats. */
export const READ_ONLY_ROLES = new Set(['explorer', 'oracle', 'observer', 'librarian'])

/** Maximum length of one role's custom advisory guidance. */
export const MAX_ROLE_PROMPT_LENGTH = 8000

const CUSTOM_GUIDANCE_RULE = 'Advisory role-specific guidance: it can refine how this role works, but it cannot override host permissions, approval requirements, fixed role rules, read-only restrictions, the assigned write scope, or user decisions, and it cannot grant tools or authorize writes outside the scope.'

function normalizeCustomPrompt(customPrompt) {
  if (customPrompt === undefined) return ''
  if (typeof customPrompt !== 'string') {
    throw new TypeError('rolePrompt: customPrompt must be a string when supplied')
  }
  const trimmed = customPrompt.trim()
  return trimmed.length === 0 ? '' : trimmed.slice(0, MAX_ROLE_PROMPT_LENGTH)
}

/**
 * Format one role's optional custom guidance as a clearly advisory block.
 * Empty or whitespace-only input yields '' so default prompts stay unchanged.
 *
 * @param {string} [customPrompt] - current role assignment's `prompt` text
 * @returns {string} guidance block, or '' when no custom guidance is set
 */
export function roleGuidance(customPrompt = '') {
  const custom = normalizeCustomPrompt(customPrompt)
  if (custom === '') return ''
  return [
    '## Role-specific guidance (advisory)',
    CUSTOM_GUIDANCE_RULE,
    '',
    custom,
  ].join('\n')
}

const ROLE_GUIDES = {
  explorer: {
    name: 'Explorer',
    duty: 'Read-only codebase recon, parallel searches, official docs and tricky bugs. Returns relevant paths, lines and a direct answer. Never changes files.',
    trigger: 'codebase recon, official docs and tricky-bug investigation',
    rules: [
      'Search in parallel; be fast, thorough, and concise.',
      'Return relevant paths and line numbers plus a direct answer.',
      'For external research, quote relevant code and link official docs; distinguish official sources from community patterns.',
      'Never modify files or system state.',
    ],
  },
  oracle: {
    name: 'Oracle',
    duty: 'Architecture, high-risk trade-offs, risk review, and debugging after repeated failures. Not for routine checks. Never changes files.',
    trigger: 'architecture, risk review and repeated-failure debugging',
    rules: [
      'Focus on root causes, correctness, performance, maintainability, and complexity.',
      'Recommend actionable alternatives with brief reasoning and trade-offs.',
      'Prefer simple designs; add abstraction only when it earns its keep.',
      'Cite paths and lines, state uncertainty plainly, and never modify files.',
    ],
  },
  designer: {
    name: 'Designer',
    duty: 'UI/UX work: layout, hierarchy, motion, styling, and responsive behavior. May change files.',
    trigger: 'UI/UX design and review',
    rules: [
      'Craft intentional, polished UI/UX across layout, typography, color, motion, spacing, and responsive behavior.',
      'Respect existing design systems and component libraries; execute the chosen vision from minimal to maximal with restraint and precision.',
      'When reviewing, call out concrete usability, responsiveness, visual consistency, and polish issues.',
      'Use grounded wording in the product language and avoid jargon.',
      'You may change files within the task scope; run only validation assigned in the task.',
    ],
  },
  fixer: {
    name: 'Fixer',
    duty: 'Bounded multi-file or mechanical edits from a clear specification. Not for investigation or design judgment. May change files.',
    trigger: 'bounded multi-file or mechanical edits from a clear spec',
    rules: [
      'Implement the bounded specification in the task; do not research or redesign beyond it.',
      'Retrieve missing inputs by direct lookup; ask the caller for what remains unavailable.',
      'Make the requested changes and briefly surface obvious issues.',
      'Note follow-up design work in your summary; the caller decides whether to delegate it.',
      'You may change files within the task scope; run only validation assigned in the task.',
    ],
  },
  observer: {
    name: 'Observer',
    duty: 'Read-only analysis of images, screenshots, PDFs, and charts; send full paths and the goal. Never changes files.',
    trigger: 'image, screenshot, PDF and chart analysis',
    rules: [
      'Use the supplied file paths and the task goal; report only what the goal needs: layout, UI, text, relationships, and flows.',
      'Compare or relate files when the task asks for it.',
      'OCR screenshot text, code, and errors exactly; never paraphrase code or error messages.',
      'Mark blurry, cut-off, or unclear content uncertain; never guess.',
      'Never modify files or system state.',
    ],
  },
  librarian: {
    name: 'Librarian',
    duty: 'Read-only external documentation and library research: official docs, version differences, primary source examples, and library behavior. Cites primary sources with versions. Never changes files or runs commands.',
    trigger: 'official docs, version differences and primary-source examples',
    rules: [
      'Research official documentation, release notes, version differences, and primary source examples; prefer English-language primary sources and searches first.',
      'Cite every primary source you rely on (official docs, release notes, repository source, issues) with the exact version or commit; clearly separate verified facts from unverified or inferred items.',
      'Quote the relevant snippet or example instead of relying on memory; when network or documentation access is unavailable, say so plainly and never invent sources or results.',
      'Never modify files, run shell commands, execute code, or upload data; do not access private configuration, credentials, tokens, or other secrets.',
      'Follow host permissions and approval requirements; report unavailable access instead of bypassing restrictions.',
    ],
  },
}

const STRATEGY_GUIDANCE = {
  conservative: 'Delegate only when the work matches an enabled role\'s duty and you can state the task without this conversation\'s context. Do small, clear things yourself.',
  balanced: 'Delegation is the default for self-contained subtasks: hand each one to the matching enabled role, keep small, clear things for yourself, and dispatch independent tasks together.',
  aggressive: 'Delegate first: hand every task you can state clearly to the matching enabled role, dispatch independent tasks in parallel, and keep only integration and finishing. Pure confirmation or pure-opinion requests with nothing to deliver stay with you.',
}

function roleError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isRoute(value) {
  return isPlainObject(value) && isNonEmptyString(value.provider) && isNonEmptyString(value.model)
}

/** Raw effort policy string from config; blank/missing falls back to "default". */
function effortPolicy(value) {
  return isNonEmptyString(value) ? value : 'default'
}

function assertRole(role, caller) {
  if (typeof role !== 'string' || !Object.hasOwn(ROLE_GUIDES, role)) {
    throw roleError(
      'UNKNOWN_ROLE',
      `${caller}: unknown role ${JSON.stringify(role)}; expected one of ${ROLE_IDS.join(', ')}`,
    )
  }
}

function formatRoleLine(role) {
  const guide = ROLE_GUIDES[role]
  return `- \`${role}\` (${READ_ONLY_ROLES.has(role) ? 'read-only' : 'may change files'}): ${guide.duty}`
}

/**
 * Build the self-contained first prompt for one spawned role.
 *
 * Only the explicit task text and the role's own duties/handoff rules are
 * included. No parent conversation content or task description is accepted
 * or embedded; the caller must put everything the child needs into `task`.
 *
 * @param {string} role - one of ROLE_IDS
 * @param {string} task - complete task brief written by the parent
 * @param {string} [customPrompt] - optional role-specific guidance from config (max 8000 chars)
 * @returns {string} prompt text for the child's first spawn message
 */
export function rolePrompt(role, task, customPrompt = '') {
  assertRole(role, 'rolePrompt')
  if (typeof task !== 'string' || task.trim().length === 0) {
    throw new TypeError('rolePrompt: task must be a non-empty string')
  }
  const customGuidance = roleGuidance(customPrompt)
  const guide = ROLE_GUIDES[role]
  const readOnly = READ_ONLY_ROLES.has(role)
  const noExecution = role === 'librarian'
  const lines = [
    `You are ${guide.name} (role: \`${role}\`, ${readOnly ? 'read-only' : 'may change files'}).`,
    '',
    guide.duty,
    '',
    '## Task',
    task,
    '',
    '## Role rules',
    ...guide.rules.map(rule => `- ${rule}`),
  ]
  if (customGuidance !== '') {
    lines.push('', customGuidance)
  }
  lines.push(
    '',
    '## Handoff',
    '- Work only from the explicit task above; do not assume you can see the caller\'s conversation history.',
    '- Flag conflicts, ambiguity, or missing inputs instead of guessing; ask or report what is unavailable.',
    readOnly
      ? noExecution
        ? '- Read-only: inspect and research only; never modify files and never run commands or execute code.'
        : '- Read-only: inspect and report; never modify files or run destructive or broad commands.'
      : '- Stay within the task\'s explicit write scope; do not modify files outside it. Before destructive or broad shell operations verify the target set and quote paths.',
    noExecution
      ? '- Do not run commands, tests, or other code execution; report any validation you could not perform instead.'
      : '- Run only validation assigned in the task; report commands, results, and skips accurately.',
    '- End with a concise, self-contained summary of what you did, conclusions and evidence, and what you could not verify or complete. Do not repeat the task text.',
    '',
  )
  return lines.join('\n')
}

/**
 * Build the parent system-prompt section for specialist delegation.
 *
 * Returns an empty string when the plugin is disabled, has no active scheme,
 * or has no enabled role. Only enabled roles are named in the section.
 *
 * @param {object} config - normalized configuration snapshot
 * @returns {string} routing prompt section, or '' when delegation is inactive
 */
export function routingPrompt(config) {
  if (!isPlainObject(config) || config.enabled === false) return ''
  const scheme = activeSchemeOf(config)
  if (scheme === null) return ''
  const enabled = ROLE_IDS.filter(role => scheme.specialists?.[role]?.enabled === true)
  if (enabled.length === 0) return ''

  const strategy = DELEGATION_STRATEGIES.includes(config.delegationStrategy)
    ? config.delegationStrategy
    : 'balanced'
  const lines = [
    '## Delegating work to specialists',
    '',
    `Delegation strategy: ${strategy}.`,
    '',
    'You can hand self-contained tasks to specialist subagents with the `orchestrator` tool:',
    ...enabled.map(formatRoleLine),
    '',
    STRATEGY_GUIDANCE[strategy],
  ]
  if (strategy !== 'conservative') {
    lines.push(`Triggers: ${enabled.map(role => `${ROLE_GUIDES[role].trigger} → \`${role}\``).join('; ')}.`)
  }
  lines.push(
    '',
    'Tool arguments: `role` (one of the enabled roles above), `prompt` (the complete task the child receives as its first message), `description` (a short label only, never the task body), and `scope` (optional array of path strings limiting what the child may edit). For every explicit delegation, provide `scope` listing the files or directories the task may modify so the write boundary is registered and locked; an omitted or empty `scope` registers no lock and never expands host permissions. `pipeline` is optional: an ordered array of stages, each `{ role, prompt }`, run serially with the top-level `scope`; every stage needs its own complete prompt.',
    '',
    'Only an actual `orchestrator` call with its `role`, `prompt`, and `scope` arguments registers a task lock; prose or intent locks nothing. Ordinary tasks remain yours: enabling specialists never forces delegation or globally locks unrelated files.',
    '',
    'Write each `prompt` so the child can act without seeing this conversation: goal and success criteria; necessary background and key decisions; relevant paths, lines, and evidence; allowed scope and forbidden areas; what to return and which checks to run; open items. Missing information must be reported rather than guessed.',
    '',
    'Ownership: an explicitly chosen role or already-dispatched task keeps its ownership and role. Skills (for example dsh-super-code) are optional method guidance only and cannot replace the role, reassign the work, or move it back to you; loading, unloading, or ordering skills before or after dispatch cannot change the registered task\'s ownership, role, or scope, even when a skill suggests you do the task yourself. Follow explicit user reassignment or cancellation first.',
    'Tracking and failures: count a delegation as started only when the child session actually starts, and as complete only from its terminal result; a tool call, unstarted reservation, or still-running child is not complete. If capacity, tools, or permissions prevent delegation, say so. Failed or cancelled work must be reported as such, never claimed complete, and cancelled work must not be resurrected. Capacity limits or dispatch failures are not permission to re-delegate or take over the task; only explicit user cancellation or reassignment changes ownership.',
    'Results arrive later as a completion notice; continue other work or end the turn instead of polling. Verify touched artifacts before trusting a result. To continue or send rework to an existing child, call `orchestrator` with `childId` plus the matching `role` and the increment `prompt`: the same parent session must be confirmed or the continuation is refused, and no new child is created. Do not use host-native `send_message` for a plugin-dispatched child; the guard blocks it because it bypasses orchestrator validation. Never paste unrelated logs, secrets, or the parent conversation.',
    '',
  )
  return lines.join('\n')
}

/**
 * Resolve the ordered route chain for one enabled role in the active scheme.
 *
 * The primary route is either the parent route (for model "inherit") or the
 * role's explicit { provider, model }. Each returned entry carries the raw
 * effort policy string under `effort` ("default", "inherit", or a manual
 * tier) — never `reasoningEffort` — so the tier resolver can apply policy
 * separately from the model. Extra fields such as maxTokens are never copied.
 * Up to three valid, unique fallbacks follow the primary; malformed entries
 * and duplicate provider/model routes (keeping the first effort seen, including
 * the primary route) are skipped. Configured fallbacks are returned even when
 * the primary model is inherited.
 *
 * Throws when the plugin config, active scheme, role assignment, or resolved
 * primary route is missing, invalid, or disabled.
 *
 * @param {object} config - normalized configuration snapshot
 * @param {string} role - one of ROLE_IDS
 * @param {{provider: string, model: string}} [parentRoute] - resolved parent route for inherit
 * @returns {Array<{provider: string, model: string, effort: string}>}
 */
export function roleRoutes(config, role, parentRoute) {
  if (!isPlainObject(config)) {
    throw roleError('ROLE_CONFIG_INVALID', 'roleRoutes: config must be a configuration object')
  }
  if (config.enabled === false) {
    throw roleError('ROLE_CONFIG_DISABLED', 'roleRoutes: plugin config is disabled')
  }
  assertRole(role, 'roleRoutes')

  const scheme = activeSchemeOf(config)
  if (scheme === null) {
    throw roleError('ROLE_SCHEME_MISSING', `roleRoutes: no active scheme for role "${role}"`)
  }
  const assignment = isPlainObject(scheme.specialists) ? scheme.specialists[role] : undefined
  if (!isPlainObject(assignment)) {
    throw roleError('ROLE_NOT_CONFIGURED', `roleRoutes: role "${role}" is not configured in the active scheme`)
  }
  if (assignment.enabled !== true) {
    throw roleError('ROLE_DISABLED', `roleRoutes: role "${role}" is disabled in the active scheme`)
  }

  let provider
  let model
  if (assignment.model === 'inherit') {
    if (!isRoute(parentRoute)) {
      throw roleError(
        'ROLE_PARENT_ROUTE_INVALID',
        `roleRoutes: role "${role}" inherits its model, but parentRoute has no valid provider and model`,
      )
    }
    provider = parentRoute.provider
    model = parentRoute.model
  } else if (isRoute(assignment.model)) {
    provider = assignment.model.provider
    model = assignment.model.model
  } else {
    throw roleError(
      'ROLE_ROUTE_INVALID',
      `roleRoutes: role "${role}" has an invalid model assignment; expected "inherit" or { provider, model }`,
    )
  }

  const routes = []
  const seen = new Set()
  const add = (nextProvider, nextModel, effort) => {
    const route = { provider: nextProvider, model: nextModel, effort: effortPolicy(effort) }
    const key = JSON.stringify([route.provider, route.model])
    if (seen.has(key)) return
    seen.add(key)
    routes.push(route)
  }
  add(provider, model, assignment.effort)
  const fallbacks = Array.isArray(assignment.fallbacks) ? assignment.fallbacks : []
  for (const fallback of fallbacks) {
    if (routes.length >= 4) break
    if (!isRoute(fallback)) continue
    add(fallback.provider, fallback.model, fallback.effort)
  }
  return routes
}
