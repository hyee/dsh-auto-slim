
import { createConfigStore } from './lib/config-snapshot.js'
import { normalizeConfig } from './lib/normalize-config.js'
import { watchRequests } from './lib/request-events.js'
import { notifyModelSelection } from './lib/select-route.js'
import { watchSubagents } from './lib/subagent-events.js'

export { createConfigSnapshot, getConfigStore } from './lib/config-snapshot.js'
export { selectRoute } from './lib/select-route.js'

export const name = 'auto-slim'

export function apply(ctx, config) {
  const store = createConfigStore(ctx, config ?? {}, { normalize: normalizeConfig })
  const emit = record => {
    if (record.event === 'model/selection') notifyModelSelection(record.sessionId)
    ctx.emit('auto-slim/evidence', record)
  }
  let stopSubagents, stopRequests, disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    const errors = []
    for (const stop of [stopRequests, stopSubagents, () => store.dispose()]) {
      try { stop?.() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw errors[0]
  }
  try {
    stopSubagents = watchSubagents(ctx, emit)
    stopRequests = watchRequests(ctx, emit)
  } catch (error) {
    try { dispose() } catch {  }
    throw error
  }
  return dispose
}
