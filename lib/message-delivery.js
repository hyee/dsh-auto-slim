// Reserve only after finding a usable channel. The synchronous factory can
// decline a duplicate, or start tracking before a reentrant inbox event.
export async function deliverMessage({ recipient, message, wakeup = true, target }) {
  const methods = !wakeup ? ['send'] : target === 'next-turn' ? ['followup', 'steer'] : ['steer', 'followup']
  for (const name of methods) {
    let send
    try {
      send = recipient?.[name]
    } catch {
      continue
    }
    if (typeof send !== 'function') continue
    if (!wakeup && target === undefined) {
      target = 'next-turn'
      try {
        if (recipient.status === 'running') target = 'next-step'
      } catch {
      }
    }
    const channel = wakeup ? { delivery: name } : { delivery: 'quiet', target, wakeup: false }
    const input = typeof message === 'function' ? message() : message
    if (input === undefined) return { state: 'not_delivered', ...channel }
    try {
      await (wakeup ? send.call(recipient, input) : send.call(recipient, input, target, false))
      return { state: 'queued', ...channel }
    } catch {
      // Even a synchronous throw can follow an inbox splice. Never try another route.
      return { state: 'unconfirmed', ...channel }
    }
  }
  return { state: 'not_delivered' }
}
