import { isChildLifecycleEvent } from './child-lifecycle.js'
import { READ_ONLY_ROLES } from './roles.js'

// A watch starts at the target turn/end, before the terminal ledger write. It
// becomes pending only once the caller has checked ownership and released its permit.
export function createDispatchRecovery(ctx, registry) {
  const pending = new Map()

  function watch({ parent, parentId, parentSession, child, childId, session, identity, claim, role, taskId, attemptId }, end) {
    const disposers = []
    const wait = Promise.withResolvers()
    let signal, timer
    const onAbort = () => plan.cancel('aborted')
    const remove = () => {
      if (pending.get(childId) === plan) pending.delete(childId)
    }
    const plan = {
      parent, parentId, parentSession, child, childId, session, identity, known: claim, role, taskId, attemptId,
      seq: end.seq + 1, turn: end.data.turn, ready: wait.promise,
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
      if (info?.agent?.id === childId) plan.cancel('takeover')
    }
    try {
      disposers.push(ctx.on('subagent/start', info => {
        if (isChildLifecycleEvent(info, childId)) plan.cancel('takeover')
      }))
      disposers.push(ctx.on('agent/inbox/inserted', onInput))
      disposers.push(ctx.on('agent/inbox/claimed', onInput))
      disposers.push(ctx.on('session/event', (changed, event) => {
        if ((changed?.id === childId && event !== end) || (changed === parentSession && event?.type === 'workspace-root/change')) plan.cancel('takeover')
      }))
      if (!READ_ONLY_ROLES.has(role)) disposers.push(registry.watchRecoveryScope?.(childId, () => plan.cancel('scope')))
      if (disposers.every(off => typeof off === 'function')) return plan
    } catch { /* Partial subscriptions cannot establish continuous ownership. */ }
    plan.dispose()
  }

  return { watch, get: childId => pending.get(childId), has: childId => pending.has(childId) }
}
