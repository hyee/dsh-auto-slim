// Derived in part from dsh-opencode-slim 1.1.5 delegation.js (MIT, Copyright (c) 2026 the dsh-opencode-slim authors); see NOTICE.

import { invalidArgument } from './dispatch-protocol.js'
import { ROLE_IDS } from './roles.js'
import { failedResult, isNonArrayObject, isNonBlankString as nonEmptyString } from './runtime-contract.js'
import { normalizeTaskStatusArgs } from './task-status.js'

const WAIT_MODE_NEXT_ACTION = 'Omit waitMode for the default bounded wait, or use waitMode "background" only for a direct ordinary spawn (intent "spawn" or omitted) with no childId or pipeline.'

export function invalidWaitModeResult(message) {
  return invalidArgument(message, 'waitMode', WAIT_MODE_NEXT_ACTION)
}

const WORKSPACE_STATUS_ARGS_NEXT_ACTION =
  'Call slim_auto_workspace_status with no arguments, or with only a bounded paths array of relative literal path strings. Do not send commands, cwd, other keys, or placeholder values; use read/glob/grep when a path or the workspace cannot be inspected.'

export function workspaceStatusArgumentFailure(error) {
  let message = 'workspace status arguments are invalid'
  let field
  let nextAction
  try {
    if (error !== null && typeof error === 'object' && error.code === 'INVALID_ARGUMENT') {
      if (typeof error.message === 'string' && error.message.trim() !== '') message = error.message
      if (typeof error.field === 'string' && error.field !== '') field = error.field
      if (typeof error.nextAction === 'string' && error.nextAction !== '') nextAction = error.nextAction
    }
  } catch {
  }
  return failedResult('INVALID_ARGUMENT', message, {
    ...(field === undefined ? {} : { field }),
    nextAction: nextAction ?? WORKSPACE_STATUS_ARGS_NEXT_ACTION,
  })
}

export function invalidDelegationPlaceholders(args) {
  const intent = args?.intent
  const continuing = intent === 'append' || intent === 'continue'
  const childId = args?.childId
  const blankChildId = typeof childId === 'string' && !nonEmptyString(childId)
  const pipeline = args?.pipeline
  const emptyPipeline = Array.isArray(pipeline) && pipeline.length === 0
  let field
  let message
  let correction
  if (blankChildId || (continuing && !nonEmptyString(childId))) {
    field = 'childId'
    message = blankChildId
      ? 'childId must be a non-empty string when supplied'
      : `intent "${intent}" requires childId naming an existing ${intent === 'append' ? 'running' : 'idle'} child`
    if (continuing) {
      correction = `Keep intent "${intent}" and provide the verified ${intent === 'append' ? 'running' : 'idle'} childId returned by the original dispatch.`
      if (pipeline !== undefined) correction += ' Omit pipeline; it cannot be combined with this intent.'
    } else if (intent !== 'spawn' && args?.replaceMessageId !== undefined) {
      correction = 'Provide the verified running childId for that pending steer; a replacement cannot create a new task.'
      if (pipeline !== undefined) correction += ' Omit pipeline; it cannot target an existing child.'
    } else if (emptyPipeline) {
      correction = 'For an ordinary first dispatch, omit both childId and pipeline and send role and a complete prompt. For an intentional pipeline, omit childId and provide at least one stage.'
      if (intent === 'spawn') correction = 'For intent "spawn", omit both childId and pipeline and send role and a complete prompt.'
    } else if (intent === 'spawn') {
      correction = 'Omit childId for intent "spawn"; send role and a complete prompt for a new child.'
    } else {
      correction = 'Omit childId if starting a new ordinary delegation or a pipeline; to target an existing child, pass its verified childId instead.'
    }
  } else if (emptyPipeline) {
    field = 'pipeline'
    message = 'pipeline must be a non-empty array of {role, prompt} stages'
    if (continuing) {
      correction = `Omit pipeline and keep intent "${intent}" with the verified childId.`
    } else if (intent === 'spawn') {
      correction = 'Omit pipeline for intent "spawn"; send role and a complete prompt.'
    } else if (childId !== undefined || args?.replaceMessageId !== undefined) {
      correction = 'Omit pipeline when targeting an existing child; it cannot be combined with a childId or steer replacement.'
    } else {
      correction = 'Omit pipeline for an ordinary first dispatch with role and prompt; only supply pipeline for an intentional non-empty series of stages.'
    }
  } else {
    return undefined
  }
  return invalidArgument(message, field, `${correction} Do not resend this request unchanged.`)
}

const SLIM_AUTO_DELEGATE_ALLOWED_KEYS = new Set(['role', 'prompt', 'scope'])
const WRITE_ROLES = new Set(['designer', 'fixer'])
const SLIM_AUTO_DELEGATE_MULTILINE = /[\r\n\u2028\u2029]/
const SLIM_AUTO_DELEGATE_GLOB_PATTERN = /[*?\[\]{}]/
const SAFE_ARGUMENT_NAME = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/

// The narrow tools validate enumerable keys. Result and cancel deliberately
// validate all own keys instead, including symbols and non-enumerable fields.
function unsupportedArguments(args, allowed) {
  const keys = Object.keys(args).filter(key => !allowed.has(key))
  if (!keys.length) return
  const names = keys.slice(0, 8).map(key => SAFE_ARGUMENT_NAME.test(key) ? key : 'unrecognized argument')
  const plural = keys.length === 1 ? '' : 's'
  return {
    field: keys.find(key => SAFE_ARGUMENT_NAME.test(key)) ?? 'arguments',
    description: `unsupported argument${plural}: ${names.join(', ')}`,
    plural,
  }
}

const LITERAL_SCOPE_RULES = 'Do not use glob/wildcard patterns, multiline text, NUL, blank entries, or leading/trailing whitespace. '
const SLIM_AUTO_DELEGATE_SCOPE_NEXT_ACTION =
  'Pass scope as one literal file or directory path string, or a non-empty array of literal path strings; omit scope only for a read-only role. '
  + LITERAL_SCOPE_RULES
  + 'For designer/fixer an explicit non-empty scope is required. scope is advisory coordination, not a sandbox or permission grant.'

export function slimDelegateScopeProblem(value) {
  if (typeof value !== 'string') return 'scope entries must be strings'
  if (value.length === 0) return 'scope entries must not be empty strings'
  if (value.trim().length === 0) return 'scope entries must not be blank'
  if (value.trim() !== value) return 'scope entries must not have leading or trailing whitespace'
  if (SLIM_AUTO_DELEGATE_MULTILINE.test(value)) return 'scope entries must be single-line paths'
  if (value.includes(String.fromCharCode(0))) return 'scope entries must not contain NUL'
  if (SLIM_AUTO_DELEGATE_GLOB_PATTERN.test(value)) return 'scope entries must be literal paths without glob or wildcard patterns'
  return undefined
}

function scopeEntriesProblem(entries) {
  if (entries.length === 0) return 'scope must not be an empty array when supplied'
  for (let index = 0; index < entries.length; index += 1) {
    const problem = slimDelegateScopeProblem(entries[index])
    if (problem !== undefined) return 'scope entry ' + (index + 1) + ': ' + problem
  }
}

export function invalidOrchestratorWriteScope(args, directFirstDispatch) {
  // Leave malformed dispatches to the existing argument diagnostics, not a scope correction.
  if (!args || (args.description !== undefined && typeof args.description !== 'string')) return
  if (directFirstDispatch) {
    if (!WRITE_ROLES.has(args.role) || !nonEmptyString(args.prompt)) return
  } else {
    if (args.intent !== undefined || args.childId !== undefined || !Array.isArray(args.pipeline)) return
    let hasWriter = false
    for (const stage of args.pipeline) {
      if (!isNonArrayObject(stage) || 'failureSource' in stage || 'handoff' in stage
        || !ROLE_IDS.includes(stage.role) || !nonEmptyString(stage.prompt)) return
      if (WRITE_ROLES.has(stage.role)) hasWriter = true
    }
    if (!hasWriter) return
  }
  const problem = Array.isArray(args.scope) ? scopeEntriesProblem(args.scope)
    : 'scope is required as a non-empty array for a new designer/fixer task or pipeline stage'
  if (problem !== undefined) return invalidArgument(problem, 'scope',
    'For slim_auto_orchestrator, provide top-level scope as a non-empty array of literal file or directory paths before dispatch. '
    + LITERAL_SCOPE_RULES + 'Scope cannot be inferred from the prompt and is not a sandbox or permission grant.')
}

export function normalizeSlimDelegateArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { failure: invalidArgument('slim_auto_delegate arguments must be an object with role, prompt, and optional scope',
      'arguments', 'Call slim_auto_delegate with only role, prompt, and optional scope. Do not send other keys or infer intent separately.') }
  }
  const extra = unsupportedArguments(args, SLIM_AUTO_DELEGATE_ALLOWED_KEYS)
  if (extra) {
    return { failure: invalidArgument(
      'slim_auto_delegate accepts only role, prompt, and optional scope; ' + extra.description, extra.field,
      `Remove the unsupported key${extra.plural} for a new task. For other actions use only an entry verified for that action; never turn a follow-up into a new dispatch.`) }
  }
  const rawRole = args.role
  if (typeof rawRole !== 'string' || rawRole.trim() === '') {
    return { failure: invalidArgument('role must be a non-empty string', 'role',
      'Provide one supported role id: ' + ROLE_IDS.join(', ') + '. Surrounding whitespace and case are normalized; only roles enabled in the current configuration can be dispatched.') }
  }
  const role = rawRole.trim().toLowerCase()
  if (!ROLE_IDS.includes(role)) {
    return { failure: invalidArgument('role is not a supported specialist role', 'role',
      'Use one of: ' + ROLE_IDS.join(', ') + '. Role is trimmed and lowercased; check the spelling and use an enabled supported role.') }
  }
  const prompt = args.prompt
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    return { failure: invalidArgument('prompt must be a non-empty string', 'prompt',
      'Provide a complete, self-contained task in prompt. The prompt is preserved verbatim.') }
  }
  const rawScope = args.scope
  let scope
  if (rawScope !== undefined) {
    if (typeof rawScope === 'string') {
      scope = [rawScope]
    } else if (Array.isArray(rawScope)) {
      scope = [...rawScope]
    } else {
      return { failure: invalidArgument('scope must be one path string or a non-empty array of path strings',
        'scope', SLIM_AUTO_DELEGATE_SCOPE_NEXT_ACTION) }
    }
    const problem = scopeEntriesProblem(scope)
    if (problem !== undefined) return { failure: invalidArgument(problem, 'scope', SLIM_AUTO_DELEGATE_SCOPE_NEXT_ACTION) }
  } else if (WRITE_ROLES.has(role)) {
    return { failure: invalidArgument('scope is required for write-capable role ' + JSON.stringify(role), 'scope',
      'Provide an explicit non-empty scope as one literal path string or a non-empty array of literal path strings. '
        + 'Scope is advisory coordination, not a sandbox, and cannot be inferred from prompt wording; only the caller can declare write scope. '
        + SLIM_AUTO_DELEGATE_SCOPE_NEXT_ACTION) }
  }
  const normalized = { role, prompt }
  if (scope !== undefined) normalized.scope = scope
  normalized.intent = 'spawn'
  return { args: normalized }
}

const SLIM_AUTO_RESUME_ALLOWED_KEYS = new Set(['childId', 'prompt'])
const SLIM_AUTO_RESUME_MAX_CHILD_ID = 512

const SLIM_AUTO_RESUME_NEXT_ACTION =
  'Call slim_auto_resume with exactly childId and prompt for a settled child of this same parent session. '
  + 'It accepts no role, scope, intent, options, pipeline, waitMode, replaceMessageId, or other extra keys, and never appends to a running child.'

function slimResumeArgumentFailure(message, field) {
  return { failure: invalidArgument(message, field, SLIM_AUTO_RESUME_NEXT_ACTION) }
}

export function normalizeSlimResumeArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return slimResumeArgumentFailure('slim_auto_resume arguments must be an object with exactly childId and prompt', 'arguments')
  }
  const extra = unsupportedArguments(args, SLIM_AUTO_RESUME_ALLOWED_KEYS)
  if (extra) {
    return slimResumeArgumentFailure('slim_auto_resume accepts only childId and prompt; ' + extra.description, extra.field)
  }
  const childId = args.childId
  if (typeof childId !== 'string' || childId.length === 0) {
    return slimResumeArgumentFailure('childId must be a non-empty string naming the existing child', 'childId')
  }
  if (childId.trim() !== childId || childId.trim().length === 0) {
    return slimResumeArgumentFailure('childId must be the exact child id without surrounding whitespace', 'childId')
  }
  if (childId.length > SLIM_AUTO_RESUME_MAX_CHILD_ID) {
    return slimResumeArgumentFailure(`childId is longer than the supported ${SLIM_AUTO_RESUME_MAX_CHILD_ID}-character limit`, 'childId')
  }
  const prompt = args.prompt
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    return slimResumeArgumentFailure('prompt must be a non-empty increment for the existing child', 'prompt')
  }
  return { args: { childId, prompt } }
}

export function invalidResultArguments(args) {
  if (args === null || args === undefined || args.intent === 'cancel') return
  let field
  if (args.intent !== 'result') {
    field = ['taskId', 'offset'].find(key => Object.hasOwn(args, key))
  } else if (!Object.hasOwn(args, 'intent')) {
    field = 'intent'
  } else if (!Object.hasOwn(args, 'taskId') || normalizeTaskStatusArgs({ id: args.taskId }).failure) {
    field = 'taskId'
  } else if (Object.hasOwn(args, 'offset') && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
    field = 'offset'
  } else {
    field = Reflect.ownKeys(args).find(key => !['intent', 'taskId', 'offset'].includes(key))
  }
  if (field !== undefined) return invalidArgument('Result reads require exactly intent, taskId and optional offset.',
    typeof field === 'string' && SAFE_ARGUMENT_NAME.test(field) ? field : 'arguments',
    'For a read, send only {intent: "result", taskId} with the exact receipt taskId and optional nonnegative integer offset from the same attempt. Otherwise omit taskId and offset.')
}

export function elideDelegationPlaceholders(args) {
  if (args === null || typeof args !== 'object') return args
  const intent = args.intent
  const blankReplaceMessageId = typeof args.replaceMessageId === 'string' && !nonEmptyString(args.replaceMessageId)
  const emptyPipeline = Array.isArray(args.pipeline) && args.pipeline.length === 0
  if (intent === 'spawn') {
    const blankChildId = typeof args.childId === 'string' && !nonEmptyString(args.childId)
    if (!blankChildId && !blankReplaceMessageId && !emptyPipeline) return args
    const normalized = { ...args }
    if (blankChildId) delete normalized.childId
    if (blankReplaceMessageId) delete normalized.replaceMessageId
    if (emptyPipeline) delete normalized.pipeline
    return normalized
  }
  if (intent !== 'append' && intent !== 'continue') return args
  if (typeof args.childId !== 'string' || !nonEmptyString(args.childId)) return args
  if (!emptyPipeline && !blankReplaceMessageId) return args
  const normalized = { ...args }
  if (emptyPipeline) delete normalized.pipeline
  if (blankReplaceMessageId) delete normalized.replaceMessageId
  if (emptyPipeline && blankReplaceMessageId && args.waitMode === 'background') delete normalized.waitMode
  return normalized
}
