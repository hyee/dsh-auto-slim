// Foundational observation layer for dsh-auto-slim. The package's host
// entry is lib/host-entry.js, which composes this layer with delegation,
// effort control, the council, and the session APIs.
//
// This layer forwards redacted subagent/request evidence as
// `auto-slim/evidence`, exposes the internal configuration store, and
// re-exports selectRoute for explicit callers. It never installs an
// `agent/request` interceptor or registers tools on its own.
//
// The config store is created lazily and registers only its invalidation
// listener during apply(); apply() never reads config. `getConfigStore(ctx)`
// returns the store for this exact context. On plugin cleanup the watchers and
// the store are disposed together.
//
// A model/selection observation first notifies selectRoute() about the
// Session's selection change and only then publishes evidence. That ordering
// keeps an in-flight route validation cancellable even when an evidence
// consumer throws or rejects; the watchers already contain emit failures, so
// observation never changes a model stream, next() count, or session append.

import { createConfigStore } from './lib/config-snapshot.js'
import { normalizeConfig } from './lib/normalize-config.js'
import { watchRequests } from './lib/request-events.js'
import { notifyModelSelection } from './lib/select-route.js'
import { watchSubagents } from './lib/subagent-events.js'

export { createConfigSnapshot, getConfigStore } from './lib/config-snapshot.js'
export { selectRoute } from './lib/select-route.js'

export const name = 'auto-slim'

export function apply(ctx, config) {
  // Creating the store registers only its `loader/volatile-update` listener;
  // no config value is read until a consumer calls current().
  const store = createConfigStore(ctx, config ?? {}, { normalize: normalizeConfig })
  const emit = record => {
    // Notify before publishing so evidence consumers cannot block cancellation
    // of a route validation that is still in flight for this Session.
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
    try { dispose() } catch { /* Preserve the registration failure. */ }
    throw error
  }
  return dispose
}
