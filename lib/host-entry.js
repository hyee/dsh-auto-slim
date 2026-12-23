// Host-facing configuration facade for dsh-auto-slim.
//
// The host loads this module through package.json (main / exports ".") and
// reads `Config`, `name`, `inject` and `apply`. `name`, `getConfigStore` and
// `selectRoute` are re-exported from index.js; `Config` is declared in
// settings-schema.js; `apply` wraps index.js's apply so the settings
// presentation policy and the runtime orchestration can ride the
// index-created store. `@deepseek-ai/schemastery` and
// `@deepseek-ai/dsh-tools` are provided by the host and declared as peer
// dependencies.
//
// Derived from dsh-opencode-slim 1.1.5 index.js (MIT); see NOTICE.

import { defineTool } from '@deepseek-ai/dsh-tools'
import { apply as baseApply, getConfigStore } from '../index.js'
import { detectConflicts } from './compatibility.js'
import { createCouncil, isInternalSelection } from './council.js'
import { createDispatcher } from './dispatcher.js'
import { mountMainEffort } from './main-effort.js'
import { mountOrchestrator } from './orchestrator.js'
import { createSessionSettings, mountSessionApi } from './session-settings.js'
import { createTaskRegistry } from './task-registry.js'
import { createUsageTracker } from './usage.js'
import { mountUsageApi } from './usage-api.js'

export { Config } from './settings-schema.js'
export { name, getConfigStore, selectRoute } from '../index.js'

const usageTrackers = new WeakMap()
const sessionSettingsByCtx = new WeakMap()

/** The usage tracker owned by `ctx` (for isolated probes), or undefined. */
export function getUsageTracker(ctx) {
  return usageTrackers.get(ctx)
}

/** The session settings wrapper owned by `ctx` (for real-host probes), or undefined. */
export function getSessionSettings(ctx) {
  return sessionSettingsByCtx.get(ctx)
}

// Services the host must provide before the plugin activates. Settings and
// the web client page carrier are optional child injections in apply, so base
// profiles without them can still keep this entry ACTIVE.
export const inject = ['llm', 'subagents', 'tools']

/** Run teardown steps in order, awaiting each and continuing if one throws. */
async function runTeardown(steps) {
  let firstError
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      if (firstError === undefined) firstError = error
    }
  }
  if (firstError !== undefined) throw firstError
}

/**
 * Host apply wrapper. Settings presentation policy stays optional (settings
 * plus the web client page carrier `clientModules`), and the observation/route
 * core stays in index.js. On top of the index-created store this mounts the
 * session settings wrapper, usage tracker, main-effort policy, task registry,
 * dispatcher, council and orchestrator, passing the session settings wrapper
 * to the runtime consumers; the usage and session APIs register only while
 * the optional connection service (Web carrier) exists. The returned async
 * disposer tears the manually-owned pieces down in reverse order
 * (orchestrator, council, awaited dispatcher, registry, main-effort, tracked
 * usage, sessions, then the index store), and a registration failure cleans
 * up everything already created before rethrowing. Cordis collects the
 * returned disposer once, and owns the optional settings and connection child
 * effects.
 */
export async function apply(ctx, config) {
  ctx.inject(['settings', 'clientModules'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const disposeBase = baseApply(ctx, config)
  let disposeSessionSettings
  let disposeUsageTracker
  let disposeMainEffort
  let registry
  let dispatcher
  let council
  let unmount
  let disposal
  const dispose = () => {
    if (disposal === undefined) {
      disposal = runTeardown([
        () => unmount?.(),
        () => council?.dispose(),
        () => dispatcher?.dispose(),
        () => registry?.dispose(),
        () => disposeMainEffort?.(),
        () => disposeUsageTracker?.(),
        () => disposeSessionSettings?.(),
        () => disposeBase?.(),
      ])
    }
    return disposal
  }

  try {
    const store = getConfigStore(ctx)
    if (store === undefined) throw new Error('host-entry: config store was not created')
    const sessions = createSessionSettings(store)
    if (sessions === null || typeof sessions !== 'object') {
      throw new TypeError('host-entry: createSessionSettings returned no session settings')
    }
    sessionSettingsByCtx.set(ctx, sessions)
    disposeSessionSettings = () => {
      sessionSettingsByCtx.delete(ctx)
      return sessions.disposeSessions()
    }
    const usage = createUsageTracker(ctx)
    if (usage === null || typeof usage !== 'object') {
      throw new TypeError('host-entry: createUsageTracker returned no tracker')
    }
    usageTrackers.set(ctx, usage)
    disposeUsageTracker = () => {
      usageTrackers.delete(ctx)
      return usage.dispose()
    }
    disposeMainEffort = mountMainEffort(ctx, sessions, {
      onJudge: usage.onJudge,
      isInternalSelection,
    })
    registry = createTaskRegistry()
    dispatcher = createDispatcher(ctx, sessions, registry, { onJudge: usage.onJudge })
    council = createCouncil(ctx, sessions, registry, { onJudge: usage.onJudge, onRole: usage.onRole })
    unmount = mountOrchestrator(ctx, sessions, { defineTool, dispatcher, registry, council, detectConflicts })
    ctx.inject(['connection'], (child) => {
      if (disposal !== undefined) return
      child.effect(() => mountUsageApi(child.connection, usage), 'auto-slim: usage route')
      child.effect(() => mountSessionApi(child.connection, sessions), 'auto-slim: session settings route')
    })
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch {
      // Preserve the registration failure that triggered this cleanup.
    }
    throw error
  }
}
