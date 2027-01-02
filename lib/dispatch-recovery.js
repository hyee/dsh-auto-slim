import { isChildLifecycleEvent } from './child-lifecycle.js'
import { isRecoveryActivity } from './interrupted-recovery.js'
import { serviceOf } from './ptc-surface.js'
import { READ_ONLY_ROLES } from './roles.js'

// A watch starts at the target turn/end, before the terminal ledger write. It
// becomes pending only once the caller has checked ownership and released its permit.
export function createDispatchRecovery(ctx, registry) {
  const pending = new Map()

  function watch({ parent, parentId, parentSession, child, childId, session, identity, claim, role, taskId, attemptId }, end) {
    const disposers = []
    const wait = Promise.withResolvers()
    const admission = new AbortController()
    let signal, timer
    const onAbort = () => plan.cancel('aborted')
    const remove = () => {
      if (pending.get(childId) === plan) pending.delete(childId)
    }
    const plan = {
      parent, parentId, parentSession, child, childId, session, identity, known: claim, role, taskId, attemptId,
      seq: end.seq + 1, turn: end.data.turn, ready: wait.promise, admissionSignal: admission.signal,
      schedule(abortSignal) {
        if (plan.cancelled || pending.has(childId)) return false
        pending.set(childId, plan)
        signal = abortSignal
        signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(wait.resolve, plan.delay)
        timer.unref?.()
        return true
      },
      admit(known, lockId, attemptId) {
        Object.assign(plan, { known, lockId, attemptId })
      },
      cancel(reason) {
        if (plan.cancelled) return
        plan.cancelled = reason
        remove()
        admission.abort()
        wait.resolve()
      },
      // Stop watching before sendMessage can synchronously publish our own input.
      detach() {
        remove()
        while (disposers.length) {
          try { disposers.pop()?.() } catch {}
        }
      },
      dispose() {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        plan.detach()
      },
    }
    const onInput = info => {
      if (info?.agent?.id === childId) plan.cancel('superseded')
    }
    try {
      disposers.push(ctx.on('subagent/start', info => {
        if (isChildLifecycleEvent(info, childId)) plan.cancel('superseded')
      }))
      disposers.push(ctx.on('agent/inbox/inserted', onInput))
      disposers.push(ctx.on('agent/inbox/claimed', onInput))
      disposers.push(ctx.on('session/event', (changed, event) => {
        if (changed === parentSession && event?.type === 'workspace-root/change') return plan.cancel('superseded')
        if (changed?.id !== childId || event === end || plan.cancelled) return
        if (event?.seq !== plan.seq || isRecoveryActivity(event)) return plan.cancel('superseded')
        if (changed !== session) {
          // Cold model maintenance temporarily restores the same id with a new Session.
          // Keep the earlier cursor so the stored tail must prove this metadata before send.
          const live = serviceOf(ctx, 'agents')?.get(childId)
          if (live === child || (live && live.session !== changed)) return plan.cancel('superseded')
          plan.storedSeq ??= plan.seq
        } else if (event.type === 'model/selection') plan.selection = event.data
        plan.seq = event.seq + 1
      }))
      if (!READ_ONLY_ROLES.has(role)) disposers.push(registry.watchRecoveryScope?.(childId, () => plan.cancel('scope')))
      if (disposers.every(off => typeof off === 'function')) return plan
    } catch { /* Partial subscriptions cannot establish continuous ownership. */ }
    plan.dispose()
  }

  return {
    watch,
    get: childId => pending.get(childId),
    has: childId => pending.has(childId),
    values: () => pending.values(),
  }
}
