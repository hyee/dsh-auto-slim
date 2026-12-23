// Host-side composition for dsh-auto-slim.
//
// This entry is still observation-only. It forwards already-redacted
// subagent/request evidence as `auto-slim/evidence`, exposes the internal
// config store, and re-exports selectRoute for explicit callers. It installs no
// `agent/request` listener, writes no Agent or request state, registers no
// tools, and does not take over role routing: selecting a role route stays an
// explicit caller decision (none is wired here).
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
  const stopSubagents = watchSubagents(ctx, emit)
  const stopRequests = watchRequests(ctx, emit)
  return () => {
    stopRequests()
    stopSubagents()
    store.dispose()
  }
}
