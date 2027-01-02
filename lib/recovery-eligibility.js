import { verifyChildTerminalEvidence } from './child-lifecycle.js'
import { isBasicReadTool } from './observation-evidence.js'
import { roleRoutes } from './roles.js'
import { isNonEmptyString } from './runtime-contract.js'
import { isPathWriteToolName, SLIM_AUTO_READ_TOOL_NAME } from './tool-names.js'

export function isTransientProviderFailure(failureClass) {
  return failureClass === 'provider-transport' || failureClass === 'transient-provider'
}

// Only a proven inherited primary can supply the original model. roleRoutes
// still applies today's enabled state, explicit routes, fallbacks and effort.
export function continuationRoutes(config, parent, known) {
  const { role, selection } = known
  const source = known.inheritedModel === true ? selection : parent.model.current()
  const routes = roleRoutes(config, role, source)
  return selection === undefined ? routes : routes.filter(route =>
    route.provider === selection.provider && route.model === selection.model)
}

export function verifiedRecoveryTools(turn, events, scopeKeys) {
  const calls = new Map()
  let previous = turn.message.seq
  for (const proof of events) {
    const { seq, ptc, id, name, rootCallId } = proof
    if (!proof.verified || seq <= previous || seq >= turn.end.seq || !isNonEmptyString(id)) return false
    previous = seq
    if (ptc) {
      const outer = calls.get(rootCallId)
      if (rootCallId !== proof.parentCallId || outer?.name !== 'run_code' || outer.done) return false
      outer.nested = true
    } else if (proof.turn !== turn.number) return false
    const call = calls.get(id)
    if (proof.start) {
      if (call) return false
      if (!isBasicReadTool(name) && !(scopeKeys?.length && isPathWriteToolName(name))
        && (ptc || (name !== 'run_code' && name !== SLIM_AUTO_READ_TOOL_NAME))) return false
      // Evidence may be frozen or checked more than once. Only this pass owns call state.
      calls.set(id, { name, ptc, rootCallId, step: proof.step, done: false, nested: false })
    } else {
      if (!call || call.done || call.ptc !== ptc || !proof.success) return false
      if (ptc ? rootCallId !== call.rootCallId || name !== call.name : proof.step !== call.step) return false
      call.done = true
    }
  }
  return [...calls.values()].every(call => call.done && (call.name !== 'run_code' || call.nested))
}

// Changing routes and continuing the same child have different evidence requirements.
export function allowsRouteFallback(failureClass, facts, attemptId) {
  return failureClass === 'transient-provider' && attemptId !== undefined
    && !(facts.code === 'RATE_LIMIT' && facts.status === undefined)
}

export function allowsSameChildRecovery({ run, failureClass, teardownFailed, aborted, uncertainDelivery, observation, scopeKeys }) {
  return !!run.recoveryTools && !run.multipleTurns && !teardownFailed && !aborted && !uncertainDelivery
    && isTransientProviderFailure(failureClass)
    && !observation.unverifiedRead && !observation.scopeAudit && verifiedRecoveryTools(run.firstTurn, run.recoveryTools, scopeKeys)
}

export function writeRetrySafety(observation, parentId, expectedStopReason) {
  const evidence = verifyChildTerminalEvidence(observation, parentId, expectedStopReason, { parentLabel: 'dispatch' })
  if (!evidence.ok) {
    return {
      ok: false,
      code: 'SIDE_EFFECTS_UNVERIFIED',
      reason: `a write-capable child cannot be retried automatically because its side effects cannot be verified (${evidence.reason})`,
    }
  }
  if (observation.unverifiedRead && !observation.unsafeToolActivity) {
    return {
      ok: false,
      code: 'SIDE_EFFECTS_UNVERIFIED',
      reason: 'a write-capable child called slim_auto_read without verified plugin ownership; automatic re-dispatch is refused',
    }
  }
  if (observation.unsafeToolActivity) {
    const names = [...observation.unsafeToolNames].sort().join(', ')
    return {
      ok: false,
      code: 'SIDE_EFFECTS_OBSERVED',
      reason: `a write-capable child invoked tools that may already have changed files or state (${names || 'unnamed tool'}); automatic re-dispatch is refused`,
    }
  }
  return { ok: true }
}
