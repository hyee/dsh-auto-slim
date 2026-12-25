/**
 * Runtime conversation policy for dsh-auto-slim.
 *
 * The delegation guidance is a prompt, not an enforcement mechanism: in the
 * field the main model repeatedly decided to inspect, edit and test everything
 * itself while the orchestrator tool sat unused, and an explicit council
 * request was delayed behind many self-run reconnaissance steps. This module
 * adds the missing runtime feedback without importing host internals:
 *
 *   - An explicit council request (for example `/council` or a message that
 *     starts with 启动议会) locks the root session to `slim_council` until the
 *     tool is invoked. The seats have their own read-only tools; the main
 *     model does not need to build an evidence pack first.
 *   - Under `delegationStrategy: 'aggressive'`, a root session with a live
 *     delegation entry must obtain one completed or accepted delegation
 *     through either verified entry (`slim_auto_delegate` or `orchestrator`) in a
 *     user turn before it may run self-work tools itself
 *     (edit/write/shell/code execution). Read-only lookups stay available for
 *     framing the task and verifying a returned handoff.
 *
 * Only root surfaces registered by mountOrchestrator are gated. Children,
 * sessions with the plugin disabled, and sessions with no registered
 * delegation entry are untouched. ToolGuard returns a denial string or
 * undefined; unexpected failures in this module abstain rather than breaking
 * a model call. An unconfirmed PTC transport is not an exception: it is
 * treated as an ordinary self-executing code tool.
 */

import {
  isMainSelfWorkToolName,
  isShellToolName,
  MAIN_SELF_WORK_TOOL_NAMES,
  NATIVE_DELEGATION_TOOL_NAMES,
  PTC_TRANSPORT_TOOL_NAMES,
} from './tool-names.js'
import { isPtcOnlyTransportRoot } from './ptc-surface.js'
import { WORKSPACE_STATUS_TOOL_NAME } from './workspace-status.js'

// Keep the public constants importable from this module for existing callers.
export { MAIN_SELF_WORK_TOOL_NAMES, NATIVE_DELEGATION_TOOL_NAMES, PTC_TRANSPORT_TOOL_NAMES }

const NATIVE_DELEGATION_TOOLS = new Set(NATIVE_DELEGATION_TOOL_NAMES)
const PTC_TRANSPORT_TOOLS = new Set(PTC_TRANSPORT_TOOL_NAMES)

export const COUNCIL_TOOL_NAME = 'slim_council'
export const ORCHESTRATOR_TOOL_NAME = 'orchestrator'
export const SLIM_AUTO_DELEGATE_TOOL_NAME = 'slim_auto_delegate'
const DELEGATION_ENTRY_NAMES = Object.freeze([SLIM_AUTO_DELEGATE_TOOL_NAME, ORCHESTRATOR_TOOL_NAME])

const ZH_POLITE = '(?:(?:请|麻烦|帮我|帮忙|给我|你可以|你能|能不能|能否|可不可以|可以)\\s*)*'
const ZH_URGENCY = '(?:(?:马上|立即|现在|直接|先)\\s*)?'
const ZH_VERB = '(?:启动|召开|开始|开启|发起|运行|举行|来一场|开一场|调用|使用|用|开)'
const ZH_OBJECT = '(?:议会|议会评审|议会审查|议会分析|议会讨论|议会复核|议会检查|议会研究|议会评估)'
const ZH_IMPERATIVE = new RegExp(
  '^\\s*' + ZH_POLITE + ZH_URGENCY + ZH_VERB + '[^\\n。！？!?]{0,14}?' + ZH_OBJECT,
)
const ZH_REVIEW_VERB = '(?:评审|审查|分析|讨论|复核|检查|研究|评估)'
const ZH_NOUN_FIRST = new RegExp(
  '^\\s*' + ZH_POLITE + ZH_URGENCY + '议会(?:来)?' + ZH_REVIEW_VERB,
)
const SLASH_COUNCIL = /^\s*[\/／]council(?=$|[\s，。；：、,.;:!?！？()（）\[\]【】{}<>《》「」『』“”‘’"'…—–])/i
const EN_PREFIX = '(?:(?:please|pls|can you|could you|would you|will you|help me|let me|let\'s|lets|i want you to|i\'d like you to)\\s+)*'
const EN_URGENCY = '(?:(?:now|immediately|first|directly|just)\\s+)?'
const EN_VERB = '(?:start|begin|run|convene|hold|open|launch|trigger|call|use|have)'
const EN_COUNCIL_REQUEST = new RegExp(
  '^\\s*' + EN_PREFIX + EN_URGENCY + EN_VERB +
  '[^\\n.!?]{0,56}?\\b(?:council|parliament)\\b',
  'i',
)

/**
 * Whether a user text explicitly asks to start/use a council review. This is
 * intentionally an imperative/leading-request matcher: questions about a
 * council ("为什么没启动议会？") or negated mentions must not trigger it.
 */
export function isExplicitCouncilRequest(text) {
  if (typeof text !== 'string') return false
  const value = text.trim().normalize('NFKC')
  if (value.length === 0) return false
  if (SLASH_COUNCIL.test(value)) return true
  if (ZH_IMPERATIVE.test(value) || ZH_NOUN_FIRST.test(value)) return true
  if (EN_COUNCIL_REQUEST.test(value)) return true
  return false
}

function genuineUserTexts(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined
  if (message.role !== undefined && message.role !== 'user') return undefined
  const source = message.source
  if (source === null || typeof source !== 'object' || source.kind !== 'user') return undefined
  if (source.form !== undefined) return undefined
  if (!Array.isArray(message.content)) return undefined
  const texts = []
  for (const block of message.content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
    }
  }
  return texts
}

/**
 * Text of every genuine user turn, including an empty string for a real
 * image-only turn. Callers use this to reset per-turn policy; a missing text
 * block is not a reason to carry an earlier turn's delegation or council lock.
 * Synthetic runtime contexts and other non-user roles still return undefined.
 */
export function userTurnTextOf(message) {
  const texts = genuineUserTexts(message)
  return texts === undefined ? undefined : texts.join('\n')
}

/** Plain text blocks of a genuine user message; image-only messages are not text requests. */
export function userTextOf(message) {
  const texts = genuineUserTexts(message)
  return texts === undefined || texts.length === 0 ? undefined : texts.join('\n')
}

export const PTC_COUNCIL_ARGUMENT_GUIDANCE =
  'If using `run_code` for this read-only council dispatch, pass `code` and a non-empty `description`; omit both `sandbox_permissions` and `justification`. Do not send empty placeholders or request broader access.'
  + ' If the outer call is rejected before the program starts with `invalid justification`, remove both fields and make the corrected council call once. Do not replay when execution or dispatch is uncertain.'

const COUNCIL_FIRST_DENIAL = (name) =>
  'dsh-auto-slim: the user explicitly requested a council review. Call slim_council now as your first tool call, before '
  + (name || 'other tools')
  + '. Do not inspect the workspace first: the seats have their own read-only '
  + 'tools (read/glob/grep) and receive the question and any evidence you already have. Invoke '
  + 'slim_council with the complete question, then wait for its result. If your only outer tool is run_code (a PTC SDK root), call tools.slim_council(...) inside run_code: the outer run_code transport is allowed and the inner binding is checked separately.'
  + ' ' + PTC_COUNCIL_ARGUMENT_GUIDANCE

/**
 * Require a verified council definition before recommending or admitting it.
 * The sole compatibility exception is the positively identified opaque PTC
 * wrapper: it exposes no exact SDK bindings to classify, so its legacy
 * runtime-only path remains available while no SDK guidance is claimed.
 * Missing, stale, conflicting, unregistered and unreadable proofs fail closed
 * with an honest denial instead of pointing the model at an unverified tool.
 */
function councilProofUnavailable(proof) {
  if (entryProofVerified(proof)) return false
  return !(proof !== null && typeof proof === 'object'
    && proof.stale !== true
    && proof.route === 'ptc'
    && proof.state === 'unknown'
    && proof.source === 'opaque-wrapper')
}

function councilUnavailableDenial(proof) {
  let reason
  if (proof?.stale === true) {
    reason = 'the held slim_council definition is stale because the effective tool surface changed during this model step'
  } else if (proof?.state === 'conflict') {
    reason = 'slim_council is a same-name conflict or is shadowed by a definition this plugin does not own'
  } else if (proof?.state === 'missing') {
    reason = 'slim_council is missing from the current tool surface'
  } else if (proof?.registered === false) {
    reason = 'slim_council is not registered for this step'
  } else {
    reason = 'the effective slim_council definition could not be verified'
  }
  return 'dsh-auto-slim: the user explicitly requested a council review, but ' + reason + '. '
    + 'Do not call slim_council or treat a foreign same-name tool as this plugin\'s council review on this step. '
    + 'Wait for the next model step to re-resolve the current tool surface; other tools remain blocked by the council-first request.'
}

const NATIVE_DELEGATION_DENIAL = (name) =>
  `dsh-auto-slim: aggressive delegation is active and the orchestrator tool is available. Do not use ${name}; `
  + 'call orchestrator with role and a complete prompt (and scope for write work) so the delegated task is registered and tracked.'

const SELF_WORK_DENIAL = (name) =>
  `dsh-auto-slim: aggressive delegation is active and the user turn has no completed orchestrator delegation yet. `
  + `Do not run ${name} yourself. First call orchestrator for the clear subtask (for example fixer for bounded edits/tests, `
  + 'explorer for codebase reading), with a complete prompt and scope for write work. After a completed or accepted '
  + 'delegation the main session may verify, integrate and finish the remaining work. Read-only lookups remain available now.'

// Verified PTC effective bindings: the outer tool is only run_code, so every
// instruction names the SDK call instead of a directly callable outer tool.
const PTC_NATIVE_DELEGATION_DENIAL = (name) =>
  `dsh-auto-slim: aggressive delegation is active and the orchestrator binding is available in this PTC step. Do not use ${name}; `
  + 'inside run_code, call tools.orchestrator with role and a complete prompt (and scope for write work) so the delegated task is registered and tracked. '
  + 'Do not call an outer orchestrator tool directly.'

const PTC_SELF_WORK_DENIAL = (name) =>
  `dsh-auto-slim: aggressive delegation is active and the user turn has no completed orchestrator delegation yet. `
  + `Do not run ${name} yourself. Inside run_code, first call tools.orchestrator for the clear subtask (for example fixer for bounded edits/tests, `
  + 'explorer for codebase reading), with a complete prompt and scope for write work. After a completed or accepted '
  + 'delegation the main session may verify, integrate and finish the remaining work. Read-only lookups remain available now.'

function entryCallName(name, route) {
  return route === 'ptc' ? 'tools.' + name : '`' + name + '`'
}

function followUpEntry(legacyProof) {
  if (legacyProof === undefined) return ''
  const target = entryCallName(ORCHESTRATOR_TOOL_NAME, legacyProof.route)
  return ' Use ' + target + (legacyProof.route === 'ptc' ? ' inside `run_code`' : '')
    + ' for append/continue and pipelines.'
}

function slimSelfWorkDenial(name, slimProof, legacyProof) {
  const followUp = followUpEntry(legacyProof)
  if (slimProof.route === 'ptc') {
    return 'dsh-auto-slim: aggressive delegation is active and the user turn has no completed delegation yet. '
      + 'Do not run ' + name + ' yourself. Inside run_code, first call tools.slim_auto_delegate with role and a complete prompt (and scope for write work) for the clear subtask (for example fixer for bounded edits/tests, explorer for codebase reading). '
      + 'After a completed or accepted delegation the main session may verify, integrate and finish the remaining work. Read-only lookups remain available now. '
      + 'Do not call an outer slim_auto_delegate tool directly.' + followUp
  }
  return 'dsh-auto-slim: aggressive delegation is active and the user turn has no completed delegation yet. '
    + 'Do not run ' + name + ' yourself. First call `slim_auto_delegate` with role and a complete prompt (and scope for write work) for the clear subtask (for example fixer for bounded edits/tests, explorer for codebase reading). '
    + 'After a completed or accepted delegation the main session may verify, integrate and finish the remaining work. Read-only lookups remain available now.'
    + followUp
}

function slimNativeDelegationDenial(name, slimProof, legacyProof) {
  const followUp = followUpEntry(legacyProof)
  if (slimProof.route === 'ptc') {
    return 'dsh-auto-slim: aggressive delegation is active and the `tools.slim_auto_delegate` binding is available in this PTC step. '
      + 'Do not use ' + name + '; inside run_code, call tools.slim_auto_delegate with role and a complete prompt (and scope for write work) so the delegated task is registered and tracked. '
      + 'Do not call an outer slim_auto_delegate tool directly.' + followUp
  }
  return 'dsh-auto-slim: aggressive delegation is active and `slim_auto_delegate` is available. '
    + 'Do not use ' + name + '; call `slim_auto_delegate` with role and a complete prompt (and scope for write work) so the delegated task is registered and tracked.'
    + followUp
}

function unavailableDelegationDenial(name, entries) {
  const proofs = entries.map(entry => entry.proof)
  let reason
  if (proofs.some(proof => proof?.stale === true)) {
    reason = 'a held delegation entry is stale because the effective tool surface changed during this model step'
  } else if (proofs.some(proof => proof?.state === 'conflict')) {
    reason = 'a delegation entry is a same-name conflict or is shadowed by a definition this plugin does not own'
  } else if (proofs.some(proof => proof?.state === 'missing')) {
    reason = 'a delegation entry is missing from the current tool surface'
  } else {
    reason = 'the effective delegation entry could not be verified'
  }
  return 'dsh-auto-slim: aggressive delegation is active for this root session, but ' + reason + '. '
    + 'Do not use ' + name + '; no delegation entry is currently confirmed available, so do not substitute built-in subagent or workflow tools and do not replay this call. '
    + 'Do not call an unverified delegation entry. Wait for the next model step to re-resolve the current tool surface.'
}

function entryProofVerified(proof) {
  return proof !== null && typeof proof === 'object'
    && proof.stale !== true && proof.state === 'own'
    && (proof.route === 'native' || proof.route === 'ptc')
    && proof.registered !== false
}

/**
 * Optional read-only inspection alternative appended to an aggressive-mode
 * shell denial. Name the status tool only when its exact live definition was
 * verified for this call; otherwise retain the always-safe read/glob/grep
 * guidance. No shell command is ever suggested or authorized here.
 */
function shellInspectionAdvice(proof) {
  if (!entryProofVerified(proof)) {
    return 'For read-only inspection, use `read`, `glob`, or `grep` instead of a shell command.'
  }
  const call = proof.route === 'ptc'
    ? 'inside `run_code` call `tools.' + WORKSPACE_STATUS_TOOL_NAME + '` with optional `paths`'
    : 'call `' + WORKSPACE_STATUS_TOOL_NAME + '` with optional `paths`'
  return 'For read-only workspace and task status, ' + call + ' instead of a shell command. '
    + 'That status tool does not satisfy the aggressive-delegation handoff.'
}

function withShellInspectionAdvice(denial, session, exec, workspaceStatusOf) {
  if (typeof denial !== 'string' || !isShellToolName(exec.name)) return denial
  let proof
  if (typeof workspaceStatusOf === 'function') {
    try {
      proof = workspaceStatusOf(session, exec)
    } catch {
      proof = undefined
    }
  }
  return denial + ' ' + shellInspectionAdvice(proof)
}

function ownershipDenial(name, entries, nativeDelegationTool) {
  const verified = entries.filter(entry => entryProofVerified(entry.proof))
  const slim = verified.find(entry => entry.name === SLIM_AUTO_DELEGATE_TOOL_NAME)
  const legacy = verified.find(entry => entry.name === ORCHESTRATOR_TOOL_NAME)
  if (!nativeDelegationTool) {
    if (slim !== undefined) return slimSelfWorkDenial(name, slim.proof, legacy?.proof)
    if (legacy === undefined) return undefined
    return legacy.proof.route === 'ptc' ? PTC_SELF_WORK_DENIAL(name) : SELF_WORK_DENIAL(name)
  }
  if (slim !== undefined) return slimNativeDelegationDenial(name, slim.proof, legacy?.proof)
  if (legacy !== undefined) {
    return legacy.proof.route === 'ptc' ? PTC_NATIVE_DELEGATION_DENIAL(name) : NATIVE_DELEGATION_DENIAL(name)
  }
  return unavailableDelegationDenial(name, entries)
}

/**
 * @param {object} options
 * @param {(sessionId: string) => object|undefined} options.effectiveConfigFor
 * @param {(config: object) => string} options.routingPrompt
 * @param {(session: object) => object|undefined} options.surfaceOf Live root surface
 *   with `toolRegistered`, `slimDelegateRegistered`, and `councilRegistered`
 *   booleans, or undefined.
 * @param {(session: object, exec: object, entryName: string) => object|undefined} [options.ownershipOf]
 *   Optional effective-ownership proof for the named delegation entry at this
 *   call. Both entries are verified independently. Verified native/PTC routes
 *   enforce delegate-first; an unavailable proof lets self-work reach the host
 *   but does not permit native delegation. Omission of the resolver keeps the
 *   legacy behavior for standalone callers.
 * @param {(session: object, exec: object) => object|undefined} [options.workspaceStatusOf]
 *   Optional exact live ownership proof for the read-only workspace status
 *   entry at this call. It only shapes the read-only alternative in a denied
 *   aggressive-mode shell message; it never authorizes a tool, satisfies the
 *   delegation handoff, or unlocks a turn.
 * @param {(session: object, exec: object) => object|undefined} [options.councilOwnershipOf]
 *   Optional exact live ownership proof for slim_council at this call. Only a
 *   verified owned native/PTC entry, or the identifiable opaque PTC wrapper's
 *   legacy runtime-only path, may receive the council-first recommendation.
 *   Unverified, stale, missing, conflicting or unregistered proofs produce an
 *   honest denial and keep other tools blocked.
 */
export function createDelegationGate(options = {}) {
  const {
    effectiveConfigFor,
    routingPrompt,
    surfaceOf,
    ownershipOf,
    workspaceStatusOf,
    councilOwnershipOf,
  } = options
  const states = new WeakMap()
  if (typeof effectiveConfigFor !== 'function' || typeof routingPrompt !== 'function'
    || typeof surfaceOf !== 'function') {
    throw new TypeError('createDelegationGate: effectiveConfigFor, routingPrompt and surfaceOf are required')
  }

  function surfaceFor(session) {
    try {
      const surface = surfaceOf(session)
      return surface !== null && typeof surface === 'object' && surface.dead !== true ? surface : undefined
    } catch {
      return undefined
    }
  }

  function configFor(session) {
    try {
      const id = session?.id
      return typeof id === 'string' && id.length > 0 ? effectiveConfigFor(id) : undefined
    } catch {
      return undefined
    }
  }

  function councilActive(surface, config) {
    return surface !== undefined && surface.councilRegistered === true
      && config !== null && typeof config === 'object' && config.enabled !== false
      && config.council !== null && typeof config.council === 'object' && config.council.enabled === true
  }

  function aggressiveActive(surface, config) {
    if (surface === undefined) return false
    if (surface.toolRegistered !== true && surface.slimDelegateRegistered !== true) return false
    if (config === null || typeof config !== 'object' || config.enabled === false) return false
    if (config.delegationStrategy !== 'aggressive') return false
    try {
      return routingPrompt(config) !== ''
    } catch {
      return false
    }
  }

  /** Start a new user turn. A prior turn's delegation never satisfies this one. */
  function observeUserMessage(session, text) {
    try {
      if (session === null || typeof session !== 'object' || typeof text !== 'string') return
      const surface = surfaceFor(session)
      if (surface === undefined) return
      const config = configFor(session)
      const councilPending = councilActive(surface, config) && isExplicitCouncilRequest(text)
      const delegationRequired = aggressiveActive(surface, config)
      if (!councilPending && !delegationRequired) {
        states.delete(session)
        return
      }
      states.set(session, { councilPending, delegationRequired, delegationUsed: false })
    } catch {
      // Policy observation must never break a session append.
    }
  }

  /** The council tool was actually entered for this root; lift the council-first lock. */
  function noteCouncilStarted(session) {
    try {
      const state = states.get(session)
      if (state !== undefined) state.councilPending = false
    } catch {
      // Observation only.
    }
  }

  /** Only a real completed or accepted delegation answers the aggressive-mode gate. */
  function noteDelegationResult(session, result) {
    try {
      const state = states.get(session)
      if (state === undefined || state.delegationRequired !== true) return
      if (result !== null && typeof result === 'object'
        && (result.status === 'completed' || result.status === 'accepted')) {
        state.delegationUsed = true
      }
    } catch {
      // Observation only.
    }
  }

  /** ToolGuard-compatible check: denial string or undefined to abstain. */
  function check(exec) {
    try {
      if (exec === null || typeof exec !== 'object') return undefined
      let session
      try {
        session = exec.agent?.session
      } catch {
        session = undefined
      }
      if (session === null || typeof session !== 'object') return undefined
      const state = states.get(session)
      if (state === undefined) return undefined
      const surface = surfaceFor(session)
      if (surface === undefined) {
        states.delete(session)
        return undefined
      }
      const config = configFor(session)
      const name = typeof exec.name === 'string' ? exec.name : ''
      // A PTC root exposes only run_code as its outer tool; slim_council and
      // orchestrator are SDK bindings inside the program. Only a root whose
      // live surface is exactly the run_code transport AND whose bindings can
      // be resolved may pass the outer transport early. A native/ordinary
      // run_code (or one whose exec/agent surface cannot be confirmed) falls
      // through to the council and aggressive checks below like any other
      // self-executing code tool. Inner PTC bindings re-enter ToolGuard with
      // their real names, so those locks still apply to them. Capabilities
      // provided directly by the host runtime are outside this workflow gate.
      if (PTC_TRANSPORT_TOOLS.has(name) && isPtcOnlyTransportRoot(exec.agent)) return undefined

      if (state.councilPending === true) {
        if (!councilActive(surface, config)) {
          state.councilPending = false
        } else {
          if (typeof councilOwnershipOf === 'function') {
            let councilProof
            try {
              councilProof = councilOwnershipOf(session, exec)
            } catch {
              councilProof = undefined
            }
            if (councilProofUnavailable(councilProof)) {
              return councilUnavailableDenial(councilProof)
            }
          }
          if (name !== COUNCIL_TOOL_NAME) return COUNCIL_FIRST_DENIAL(name)
          return undefined
        }
      }
      if (!aggressiveActive(surface, config)) return undefined
      if (state.delegationUsed === true) return undefined
      if (name === ORCHESTRATOR_TOOL_NAME || name === SLIM_AUTO_DELEGATE_TOOL_NAME || name === COUNCIL_TOOL_NAME) return undefined
      const nativeDelegationTool = NATIVE_DELEGATION_TOOLS.has(name)
      if (!nativeDelegationTool && !isMainSelfWorkToolName(name)) return undefined
      if (typeof ownershipOf !== 'function') {
        const denial = nativeDelegationTool ? NATIVE_DELEGATION_DENIAL(name) : SELF_WORK_DENIAL(name)
        return withShellInspectionAdvice(denial, session, exec, workspaceStatusOf)
      }
      const entries = []
      if (ownershipOf.length < 3) {
        // Backward-compatible resolver: a legacy ownershipOf(session, exec)
        // only ever proved the orchestrator entry. Treat it as legacy-only so
        // existing callers keep their exact guidance and do not receive a
        // slim_auto_delegate recommendation the resolver never verified.
        let proof
        try {
          const value = ownershipOf(session, exec)
          if (value !== null && typeof value === 'object') proof = value
        } catch {
          proof = undefined
        }
        entries.push({ name: ORCHESTRATOR_TOOL_NAME, proof })
        entries.push({ name: SLIM_AUTO_DELEGATE_TOOL_NAME, proof: undefined })
      } else {
        for (const entryName of DELEGATION_ENTRY_NAMES) {
          let proof
          try {
            const value = ownershipOf(session, exec, entryName)
            if (value !== null && typeof value === 'object') proof = value
          } catch {
            proof = undefined
          }
          entries.push({ name: entryName, proof })
        }
      }
      const denial = ownershipDenial(name, entries, nativeDelegationTool)
      return withShellInspectionAdvice(denial, session, exec, workspaceStatusOf)
    } catch {
      return undefined
    }
  }

  return { observeUserMessage, noteCouncilStarted, noteDelegationResult, check }
}
