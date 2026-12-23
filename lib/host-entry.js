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
import { createDispatcher } from './dispatcher.js'
import { mountMainEffort } from './main-effort.js'
import { mountOrchestrator } from './orchestrator.js'
import { createTaskRegistry } from './task-registry.js'

export { Config } from './settings-schema.js'
export { name, getConfigStore, selectRoute } from '../index.js'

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
 * main-effort policy, then the task registry, dispatcher and orchestrator; the
 * returned async disposer tears them down in reverse order (orchestrator,
 * awaited dispatcher, registry, main-effort, then the index store), and a
 * registration failure cleans up everything already created before
 * rethrowing. Cordis collects the returned disposer once, and owns the optional
 * settings child effect.
 */
export async function apply(ctx, config) {
  ctx.inject(['settings', 'clientModules'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const disposeBase = baseApply(ctx, config)
  let disposeMainEffort
  let registry
  let dispatcher
  let unmount
  let disposal
  const dispose = () => {
    if (disposal === undefined) {
      disposal = runTeardown([
        () => unmount?.(),
        () => dispatcher?.dispose(),
        () => registry?.dispose(),
        () => disposeMainEffort?.(),
        () => disposeBase?.(),
      ])
    }
    return disposal
  }

  try {
    const store = getConfigStore(ctx)
    if (store === undefined) throw new Error('host-entry: config store was not created')
    // Reserved callback slot for the later main/subagent Auto Token judge
    // wiring; nothing is invoked here yet.
    const onJudge = undefined
    disposeMainEffort = mountMainEffort(ctx, store, { onJudge })
    registry = createTaskRegistry()
    dispatcher = createDispatcher(ctx, store, registry)
    unmount = mountOrchestrator(ctx, store, { defineTool, dispatcher, registry, detectConflicts })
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
