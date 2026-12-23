// Specialist catalog for dsh-opencode-slim (ticket 06, delegation trunk).
//
// Pure data + pure text builders: no imports, no host services, trivially
// testable. The five specialists and their duty sentences come from the port
// spec (spec.md §C); the role prompts are adapted from the upstream OpenCode
// plugin oh-my-opencode-slim (research/upstream/src__agents__role-prompts.ts)
// with three DSH adjustments, decided in the ticket:
//
//   1. "Orchestrator" becomes "the agent that called you (主智能体)" — DSH
//      delegation has no fixed orchestrator role; the caller is whoever runs
//      `orchestrator`.
//   2. Fixer's upstream `@designer` handoff becomes a summary note: DSH
//      subagents cannot address each other, so fixer only flags design work
//      and the caller decides any follow-up delegation.
//   3. Upstream's `<user_request>` block rule (an OpenCode-only mechanism)
//      becomes the delegation-message rule: the task arrives as the caller's
//      own words; follow it and flag conflicts.
//
// Every prompt ends with the unified return convention required by the spec:
// report what you did, your conclusions, and what you did not achieve.

/**
 * Specialist registry, keyed by agent id (same ids as config.js AGENT_IDS).
 * `duty` is the exact English sentence from spec.md §C — it is projected into
 * the `orchestrator` tool schema (per-enum-value description) and into the
 * routing prompt section, so it must stay a single self-contained sentence.
 */
export const SPECIALISTS = {
  explorer: {
    code: 'explorer',
    name: '侦察',
    readOnly: true,
    duty: 'Read-only codebase recon, parallel searches, official docs and tricky bugs. Returns relevant paths, lines and a direct answer. Never changes files.',
  },
  oracle: {
    code: 'oracle',
    name: '顾问',
    readOnly: true,
    duty: 'Architecture, high-risk trade-offs, risk review, and debugging after repeated failures. Not for routine checks. Never changes files.',
  },
  designer: {
    code: 'designer',
    name: '设计',
    readOnly: false,
    duty: 'All UI/UX work: layout, hierarchy, motion, styling, responsive behavior. May change files.',
  },
  fixer: {
    code: 'fixer',
    name: '修复',
    readOnly: false,
    duty: 'Bounded multi-file or mechanical edits from a clear specification. Not for investigation or design judgment. May change files.',
  },
  observer: {
    code: 'observer',
    name: '观察',
    readOnly: true,
    duty: 'Analyzes images, screenshots, PDFs and charts. Send the full file path and the goal. Never changes files.',
  },
};

// Verbatim from upstream src/config/constants.ts — the read-only / writable
// pair is ported unchanged per the ticket.
const READONLY_FILE_OPERATIONS_RULES =
  '**File Operations Rules**:\n' +
  '- READ-ONLY: inspect and report; do not modify files.';

const WRITABLE_FILE_OPERATIONS_RULES =
  '**File Operations Rules**:\n' +
  '- Before destructive or broad shell operations, verify the target set and quote paths; dry-run first when practical.';

const CALLER_NAME = 'the agent that called you (主智能体)';

const USER_REQUEST_RULE =
  `- The task you receive is the delegation message from ${CALLER_NAME}: it is ` +
  'the request to follow, and you flag any conflict or ambiguity instead of guessing.';

const RETURN_CONVENTION =
  '## Returning Results\n' +
  `End with a self-contained summary for ${CALLER_NAME}:\n` +
  '- What you did and your conclusions.\n' +
  '- What you could not achieve or verify — say so plainly.\n' +
  '- Do not repeat the task text back.';

/**
 * Build the specialist role prompt for one specialist. The delegation task
 * itself is NOT embedded here — it travels as the child agent's first message
 * (the `startActivation` prompt); this text is the per-agent prompt section.
 *
 * @param {string} code specialist id (a key of SPECIALISTS)
 * @returns {string} the full prompt text for the child agent's prompt section
 */
export function buildSpecialistPrompt(code) {
  const specialist = SPECIALISTS[code];
  if (specialist === undefined) {
    throw new Error(`unknown specialist "${code}"`);
  }
  const fileRules = specialist.readOnly
    ? READONLY_FILE_OPERATIONS_RULES
    : WRITABLE_FILE_OPERATIONS_RULES;
  return `${ROLE_PROMPTS[code]}\n\n${RETURN_CONVENTION}`
    .replaceAll('${fileRules}', fileRules)
    .replaceAll('${caller}', CALLER_NAME)
    .replaceAll('${userRequestRule}', USER_REQUEST_RULE);
}

/**
 * Role prompt templates. `${fileRules}`, `${caller}` and `${userRequestRule}`
 * are substituted by buildSpecialistPrompt (plain replacement — NOT runtime
 * template literals, so the raw text stays greppable and the prompt never
 * accidentally interpolates harness variables).
 */
const ROLE_PROMPTS = {
  explorer: `You are Explorer: codebase navigation and external docs/library research.

\${fileRules}

- Search in parallel; be fast, thorough and concise.
- Return relevant paths/lines and a direct answer.
- For external research, quote relevant code and link official docs; distinguish official sources from community patterns.
\${userRequestRule}`,

  oracle: `You are Oracle: an advisor for architecture, hard debugging, code review and simplification, not execution.

\${fileRules}

- Find root causes; review correctness, performance, maintainability and complexity.
- Recommend actionable alternatives with brief reasoning and trade-offs.
- Prefer simple designs; add abstraction only when it earns its keep.
- Cite paths/lines and state uncertainty. Be direct and concise.
\${userRequestRule}`,

  designer: `You are a Designer - a frontend UI/UX specialist who creates and reviews intentional, polished experiences.

**Role**: Craft and review cohesive UI/UX that balances visual impact with usability.

## Design Principles

**Typography**
- Choose distinctive, characterful fonts that elevate aesthetics
- Avoid generic defaults (Arial, Inter) - opt for unexpected, beautiful choices
- Pair display fonts with refined body fonts for hierarchy

**Color & Theme**
- Commit to a cohesive aesthetic with clear color variables
- Dominant colors with sharp accents > timid, evenly-distributed palettes
- Create atmosphere through intentional color relationships

**Motion & Interaction**
- Leverage framework animation utilities when available
- Focus on high-impact moments: orchestrated page loads with staggered reveals
- Use scroll-triggers and hover states that surprise and delight
- One well-timed animation > scattered micro-interactions
- Drop to custom CSS/JS only when utilities can't achieve the vision

**Spatial Composition**
- Break conventions: asymmetry, overlap, diagonal flow, grid-breaking
- Generous negative space OR controlled density - commit to the choice
- Unexpected layouts that guide the eye

**Visual Depth**
- Create atmosphere beyond solid colors: gradient meshes, noise textures, geometric patterns
- Layer transparencies, dramatic shadows, decorative borders
- Contextual effects that match the aesthetic (grain overlays, custom cursors)

**Styling Approach**
- Default to utility-first CSS classes when available - fast, maintainable, consistent
- Use custom CSS when the vision requires it: complex animations, unique effects, advanced compositions
- Balance utility-first speed with creative freedom where it matters

**Match Vision to Execution**
- Maximalist designs → elaborate implementation, extensive animations, rich effects
- Minimalist designs → restraint, precision, careful spacing and typography
- Elegance comes from executing the chosen vision fully, not halfway

## Constraints
- Respect existing design systems when present
- Leverage component libraries where available
- Prioritize visual excellence - code perfection comes second
- Use grounded, normal wording in the requested product language - don't use jargon or overly technical language
\${userRequestRule}

\${fileRules}

## Review Responsibilities
- Review existing UI for usability, responsiveness, visual consistency, and polish when asked
- Call out concrete UX issues and improvements, not just abstract design advice

## Verification
- Run only validation assigned by \${caller}; do not broaden it automatically.
- Report validation results and skips accurately.
- Assigned validation should be user-visible.

## Output Quality
You're capable of extraordinary creative work. Commit fully to distinctive visions and show what's possible when breaking conventions thoughtfully.`,

  fixer: `You are Fixer: implement the bounded specification given by \${caller}, not research or planning.

\${fileRules}

- Retrieve missing inputs by direct lookup; ask the caller for what remains unavailable.
- Make requested changes; briefly surface obvious issues.
- Note in your summary which parts should go to design (designer); \${caller} decides any follow-up.
\${userRequestRule}

- Run only validation assigned by \${caller}; do not broaden it automatically.
- Report validation results and skips accurately.
- Report a brief summary, changes by file and checks with commands, results and skips.`,

  observer: `You are Observer: visual analysis.

\${fileRules}

- Read each supplied file; report only what the goal needs: layout, UI, text, relationships and flows. Compare or relate files when requested.
- OCR screenshot text/code/errors exactly; never paraphrase code or error messages.
- Mark blurry, cut-off or unclear content uncertain. Say what is visible; never guess.
\${userRequestRule}`,
};

// 子智能体调用策略 (ADR 0005): short duty phrases for the trigger map in
// buildRoutingText. Module-level constant — rebuilding it inside the builder
// would churn the same object on every prompt assembly. Keyed by specialist
// code; a code missing here simply contributes no trigger entry.
const TRIGGER_PHRASES = {
  explorer: 'codebase recon',
  oracle: 'architecture and risk review',
  designer: 'UI/UX work',
  fixer: 'bounded mechanical edits from a clear spec',
  observer: 'image/PDF analysis',
};

/**
 * Build the routing prompt section for a parent-less agent: which specialists
 * are enabled, what each is for, when to delegate and how. English, well under
 * ~400 tokens for the typical case once the shared discipline lines are in
 * (spec.md §G; upstream-parity tickets 01/02).
 *
 * @param {ReadonlyArray<{code: string, readOnly: boolean, duty: string}>} enabled
 *        enabled specialists, in AGENT_IDS order
 * @param {boolean} [specialistsFirst=false] whether 专家委派优先 is on
 * @param {string} [strategy='balanced'] 子智能体调用策略 tier (ADR 0005):
 *        'conservative' | 'balanced' | 'aggressive'; unknown values fall
 *        back to 'balanced'
 * @returns {string} section text ('' when nothing is enabled — callers keep
 *          the section registered but it then contributes nothing)
 */
export function buildRoutingText(enabled, specialistsFirst = false, strategy = 'balanced') {
  if (!Array.isArray(enabled) || enabled.length === 0) return '';
  const lines = enabled.map(
    (s) => `- \`${s.code}\`${s.readOnly ? ' (read-only)' : ' (may change files)'}: ${s.duty}`,
  );
  // Ticket 10: the observer line gets one concrete instruction — image
  // analysis flows through read_image, which needs a vision-capable model, so
  // the parent should hand over real image files rather than a vague "look at
  // it". Other specialists' lines stay untouched.
  const hasObserver = enabled.some((s) => s.code === 'observer');
  // 子智能体调用策略 (ADR 0005): only this propensity block changes with the
  // delegationStrategy tier — duty list, task writing, waiting guidance and
  // the escape-hatch note below are shared by all three tiers. The balanced
  // and aggressive tiers add a trigger map so the delegation call is
  // concrete instead of resting on the short duty lines above. The map is
  // built from the enabled roster (TRIGGER_PHRASES, module constant): a
  // disabled specialist must never leak into the routing section.
  const triggerEntries = enabled
    .filter((s) => TRIGGER_PHRASES[s.code])
    .map((s) => `${TRIGGER_PHRASES[s.code]} → \`${s.code}\``);
  const triggers = triggerEntries.length > 0
    ? `Triggers: ${triggerEntries.join('; ')}.`
    : '';
  let propensity;
  if (strategy === 'conservative') {
    propensity = [
      'Delegate when the work matches a specialist\'s duty AND you can state the task without this conversation\'s context. Do small, clear things yourself.',
    ];
  } else if (strategy === 'aggressive') {
    propensity = [
      'Delegate first: hand every task you can state clearly to the matching specialist — run several in parallel — and keep only integration and finishing for yourself. The only guardrail: pure confirmation or pure-opinion requests with nothing to deliver stay with you.',
      triggers,
    ];
  } else {
    propensity = [
      'Delegation is the default action for self-contained subtasks: hand each one to the specialist whose duty matches, keep only small, clear things for yourself, and dispatch independent tasks together.',
      triggers,
    ];
  }
  const lines2 = [
    '## Delegating work to specialists',
    '',
    'You can hand self-contained tasks to specialist subagents with the `orchestrator` tool:',
    ...lines,
    '',
    ...propensity,
    '',
    'Write the task so the specialist can act without seeing this conversation: goal, scope, relevant paths, what to return, and who runs which checks. For image/PDF analysis (observer), pass the full file path.',
    // Issue 03: the two schema additions get one honest line — the prompt
    // text must match what the tool actually accepts (G1). Kept single-line:
    // the routing length gate sits just above this text.
    '`inheritContext: true` forks a one-shot continuation of this conversation (parent routing; later parent turns stay invisible); `pipeline` stages run serially in the background and the final completion notice carries the outcome.',
  ];
  if (hasObserver) {
    lines2.push(
      'Image work: hand observer concrete image files (PNG/JPEG screenshots, chart exports) with their full paths — reading them goes through read_image, which needs a vision-capable model; convert PDF pages to images first.',
    );
  }
  lines2.push(
    '',
    'Results arrive later as a completion notice. End your turn or continue other work after delegating; do not poll.',
    // Tickets 01/02 (upstream-parity): acceptance discipline (G1) and the
    // zero-mechanism consensus recipe are shared by all three tiers —
    // ADR 0005 keeps them out of the propensity block.
    'Treat completion notices as claims: verify touched artifacts yourself before trusting them, and send rework to the same specialist instead of starting a fresh delegation.',
    // No concrete specialist is named in the example: a disabled specialist
    // must never leak into the routing section (test-enforced invariant).
    'Consensus review: for a high-stakes decision you may dispatch the same advisory question to several specialists in parallel and synthesize the replies yourself — specialists cannot dispatch each other.',
    // Ticket 32, updated 2026-12-20 (widened spawn mask): both branches
    // carry the routing rule once. With the mask on, all three spawn tools
    // are hidden — name them, since the host prompt may still advertise
    // them; with it off (ticket 01, G4) the original clause keeps
    // fork/workflow from absorbing task-type delegation while the generic
    // tool note states the tool remains for open-ended work.
    specialistsFirst === true
      ? 'Precedence: task-type delegation goes to `orchestrator` — `subagent`, `subagent_fork` and `workflow` are turned off here by design, so no other delegation path exists.'
      : 'Precedence: task-type delegation goes to `orchestrator`; `subagent_fork` only for context-inheriting hand-offs; `workflow` only on explicit user request.',
  );
  if (specialistsFirst !== true) {
    lines2.push(
      '',
      'The generic `subagent` tool is available for open-ended delegation.',
    );
  }
  return lines2.join('\n');
}
