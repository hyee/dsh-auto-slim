import { ROLE_IDS } from './roles.js'
import { failedResult, isNonEmptyString } from './runtime-contract.js'
import { characterCount, characterEnd } from './text-boundary.js'

export const BACKGROUND_ACCEPTED_MESSAGE = 'the child is still running in the background; this accepted receipt is not the child\'s result. The plugin attempts one subagent-settled completion notice in the parent inbox, but notice delivery is best effort and not guaranteed. If no notice arrives and you are ready to stop waiting, call slim_auto_task_status once with the exact taskId from this receipt (read-only, not polling); an unreconciled result does not authorize re-dispatching.'
export const AGENT_REPORT_CHARACTER_LIMIT = 65536
export { AGENT_REPORT_CHARACTER_LIMIT as BACKGROUND_FINAL_TEXT_LIMIT }

export function boundAgentReport(text, marker = '') {
  const originalLength = characterCount(text)
  if (originalLength <= AGENT_REPORT_CHARACTER_LIMIT) return { text, truncated: false, originalLength }

  const end = characterEnd(text, AGENT_REPORT_CHARACTER_LIMIT - characterCount(marker))
  return { text: text.slice(0, end) + marker, truncated: true, originalLength }
}

export function invalidArgument(message, field, nextAction) {
  return failedResult('INVALID_ARGUMENT', message, { field, nextAction })
}

export function invalidCancelArguments(args) {
  const keys = ['intent', 'childId', 'role']
  const extra = Reflect.ownKeys(args).find(key => !keys.includes(key))
  const field = extra ?? keys.find(key => !Object.hasOwn(args, key)
    || !isNonEmptyString(args[key]) || args[key].trim() !== args[key])
  if (field !== undefined || !ROLE_IDS.includes(args.role)) {
    const safe = typeof field === 'string' && /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/.test(field)
    return invalidArgument('cancel requires exactly intent, childId and the matching ordinary role',
      field === undefined ? 'role' : safe ? field : 'arguments',
      'Send only {intent: "cancel", childId, role} for the verified running child. Omit even empty extra fields.')
  }
}
