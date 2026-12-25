// Host-facing configuration facade for dsh-auto-slim.
//
// The host loads this module through package.json (main / exports ".") and
// reads `Config`, `name`, `inject` and `apply`. `name`, `getConfigStore` and
// `selectRoute` are re-exported from index.js; `Config` is declared in
// settings-schema.js; `apply` wraps index.js's apply so the settings
// presentation policy and the runtime orchestration can ride the
// index-created store. `getTaskLedger` is re-exported from the task ledger
// and `getProgressTracker` from the in-memory progress projection for isolated
// host probes. `@deepseek-ai/schemastery` and
// `@deepseek-ai/dsh-tools` are provided by the host and declared as peer
// dependencies.
//
// Derived from dsh-opencode-slim 1.1.5 index.js (MIT); see NOTICE.

import { defineTool } from '@deepseek-ai/dsh-tools'
import { apply as baseApply, getConfigStore } from '../index.js'
import { createAutoDecisionTracker } from './auto-decision-tracker.js'
import { detectConflicts } from './compatibility.js'
import { createCouncil, isInternalSelection } from './council.js'
import { createDispatcher } from './dispatcher.js'
import { createEntryEvidence } from './entry-evidence.js'
import { createPublisher } from './evidence.js'
import { mountMainEffort } from './main-effort.js'
import { mountModelCheckApi } from './model-check.js'
import { mountOrchestrator } from './orchestrator.js'
import { createProgressTracker, getProgressTracker } from './progress.js'
import { mountProgressApi } from './progress-api.js'
import { isShortReason } from './runtime-contract.js'
import { createSessionSettings, mountSessionApi } from './session-settings.js'
import { createTaskRegistry } from './task-registry.js'
import { mountRoleTemperature } from './role-temperature.js'
import { createTaskLedger, getTaskLedger } from './task-ledger.js'
import { createUsageTracker } from './usage.js'
import { mountUsageApi } from './usage-api.js'

export { Config } from './settings-schema.js'
export { name, getConfigStore, selectRoute } from '../index.js'
export { getProgressTracker }
export { getTaskLedger }

const usageTrackers = new WeakMap()
const sessionSettingsByCtx = new WeakMap()

/** Existing host evidence channel carrying observation and task diagnostics. */
const EVIDENCE_CHANNEL = 'auto-slim/evidence'

// `recordEvent` is the single diagnostics seam handed to the ledger and the
// runtime modules. It forwards only these design-chapter-2 event fields and
// never prompts, messages, exception objects/text, or credentials.
const DIAGNOSTIC_TYPE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
const DIAGNOSTIC_ID = /^[\x21-\x7E]{1,512}$/
const DIAGNOSTIC_ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

/** Copy only whitelisted scalar diagnostics fields; return undefined when unusable. */
function sanitizeDiagnostic(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return undefined
  const type = event.type
  if (typeof type !== 'string' || !DIAGNOSTIC_TYPE.test(type)) return undefined
  const record = { type }
  const revision = event.revision
  if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) {
    record.revision = revision
  }
  for (const field of ['taskId', 'attemptId', 'childId', 'councilRunId', 'sessionId', 'callId', 'rootCallId']) {
    const value = event[field]
    if (typeof value === 'string' && DIAGNOSTIC_ID.test(value)) record[field] = value
  }
  for (const field of ['state', 'stage']) {
    const value = event[field]
    if (isShortReason(value)) record[field] = value
  }
  // Entry evidence adds only this closed provenance enum: which host layer a
  // delegation call was observed at. Unknown values are dropped, not guessed.
  if (event.layer === 'native' || event.layer === 'ptc-inner' || event.layer === 'ptc-outer') {
    record.layer = event.layer
  }
  // Legacy records keep their original shape; label only the second owned entry.
  if (type.startsWith('entry.') && event.entryName === 'slim_auto_delegate') record.entryName = event.entryName
  // One timestamp format on the channel: ISO-8601, whether the producer sent
  // an ISO string (the ledger) or a numeric Date.now() (runtime modules).
  const at = event.at
  let time
  if (typeof at === 'number' && Number.isFinite(at)) time = new Date(at)
  else if (typeof at === 'string' && DIAGNOSTIC_ISO_TIME.test(at)) time = new Date(at)
  if (at === undefined) time = new Date()
  if (time !== undefined && !Number.isNaN(time.getTime())) record.at = time.toISOString()
  const reason = event.reason
  if (isShortReason(reason)) record.reason = reason
  return record
}

/**
 * Build the host's diagnostics publisher. Events ride the existing
 * `auto-slim/evidence` channel; payload fields are whitelisted, and a throwing
 * or rejecting evidence consumer can never reach the main execution path.
 */
function createRecordEvent(ctx) {
  let emit
  try {
    if (ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function')
      && typeof ctx.emit === 'function') {
      emit = ctx.emit.bind(ctx)
    }
  } catch {
    emit = undefined
  }
  if (emit === undefined) return () => {}
  // Return the host emit result so createPublisher can contain a rejected
  // promise returned by an async emitter instead of leaving it unhandled.
  const publish = createPublisher(ctx, record => emit(EVIDENCE_CHANNEL, record), 'diagnostics')
  return function recordEvent(event) {
    try {
      const record = sanitizeDiagnostic(event)
      if (record !== undefined) publish(record)
    } catch {
      // Diagnostics must never change a model call, dispatch, or session append.
    }
  }
}

/**
 * Wrap a progress observer so a throwing or rejecting subscriber can never
 * reach a dispatcher, council, ledger or session append. Progress is purely a
 * projection: its failures must not change any scheduling outcome.
 */
function containProgressObserver(observer) {
  if (typeof observer !== 'function') return undefined
  return function notifyProgress(event) {
    try {
      const result = observer(event)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).then(undefined, () => {})
      }
    } catch {
      // Progress notifications never alter the real operation.
    }
  }
}

/** The usage tracker owned by `ctx` (for isolated probes), or undefined. */
export function getUsageTracker(ctx) {
  return usageTrackers.get(ctx)
}

/** The session settings wrapper owned by `ctx` (for real-host probes), or undefined. */
export function getSessionSettings(ctx) {
  return sessionSettingsByCtx.get(ctx)
}

/**
 * Resolve the optional storage-domain service without requiring it in the
 * plugin's mandatory inject list. Test contexts may expose the facility as a
 * plain property; a Cordis context uses get().
 */
function storageDomainOf(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get('storageDomain')
      if (service !== undefined && service !== null) return service
    } catch {
      // Fall through to the direct-property path for test contexts.
    }
  }
  try {
    return ctx.storageDomain ?? undefined
  } catch {
    return undefined
  }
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
 * session settings wrapper, usage tracker, progress tracker, diagnostics
 * publisher, task ledger, main-effort policy, task registry, dispatcher,
 * council and orchestrator, passing the session settings wrapper, the shared
 * `{ ledger, recordEvent, mainTasks }` wiring and a failure-contained
 * `onProgress` observer to every runtime consumer. A metadata-only
 * `createEntryEvidence` observer subscribes to `tools/result` and
 * `session/event`, emits only whitelisted entry/result/surface records on
 * `auto-slim/evidence`, and is passed to the orchestrator as the optional
 * `entryEvidence` dependency (`entered(exec)` / `noteSurface(proof)`). The host creates one
 * `mainTasks` WeakMap and one task ledger synchronously; no storage service is
 * required for `apply` to complete (the ledger itself reports an explicit
 * memory mode when the optional storage domain is absent). Quiet delivery
 * receipts reach the progress tracker only through the contained
 * `onMessageProgress` observer passed in the dispatcher options. A real config-store
 * commit publishes `config.committed` with that revision on the existing
 * `auto-slim/evidence` channel through a whitelisted, failure-contained
 * diagnostics publisher. The usage, session and progress APIs register only
 * while the optional connection service (Web carrier) exists. The returned
 * async disposer tears the manually-owned pieces down in reverse order
 * (orchestrator, entry evidence observer, council, awaited dispatcher, registry, main-effort, config
 * subscription, awaited task ledger close, progress tracker, tracked usage,
 * sessions, then the index store), and a
 * registration failure cleans up everything already created before rethrowing.
 * Cordis collects the returned disposer once, and owns the optional settings
 * and connection child effects.
 */
export async function apply(ctx, config) {
  ctx.inject(['settings', 'clientModules'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  let disposeBase
  let disposeSessionSettings
  let disposeUsageTracker
  let autoUsage
  let disposeProgress
  let disposeMainEffort
  let registry
  let disposeRoleTemperature
  let dispatcher
  let council
  let ledger
  let entryEvidence
  let unsubscribeConfig
  let unmount
  let disposal
  const dispose = () => {
    if (disposal === undefined) {
      disposal = runTeardown([
        () => unmount?.(),
        () => entryEvidence?.dispose(),
        () => council?.dispose(),
        () => dispatcher?.dispose(),
        () => disposeRoleTemperature?.(),
        () => registry?.dispose(),
        () => disposeMainEffort?.(),
        () => unsubscribeConfig?.(),
        () => ledger?.close(),
        () => disposeProgress?.(),
        () => disposeUsageTracker?.(),
        () => autoUsage?.dispose(),
        () => disposeSessionSettings?.(),
        () => disposeBase?.(),
      ])
    }
    return disposal
  }

  try {
    disposeBase = baseApply(ctx, config)
    const store = getConfigStore(ctx)
    if (store === undefined) throw new Error('host-entry: config store was not created')
    const recordEvent = createRecordEvent(ctx)
    const sessions = createSessionSettings(store, {
      storageDomain: storageDomainOf(ctx),
      onPersistenceIssue: issue => {
        if (issue !== null && typeof issue === 'object'
          && (issue.type === 'session.manual.persist-failed'
            || issue.type === 'session.stale-write-restore-failed')) {
          recordEvent({ type: issue.type })
        }
      },
    })
    if (sessions === null || typeof sessions !== 'object') {
      throw new TypeError('host-entry: createSessionSettings returned no session settings')
    }
    // Load durable per-session overrides before any main-effort/control code
    // can read an effective config. A host without storageDomain keeps the
    // original synchronous process-local behavior.
    await sessions.ready?.()
    sessionSettingsByCtx.set(ctx, sessions)
    disposeSessionSettings = () => {
      sessionSettingsByCtx.delete(ctx)
      return sessions.disposeSessions()
    }
    autoUsage = createAutoDecisionTracker(ctx, { coverage: ['main', 'delegation', 'council'] })
    const usage = createUsageTracker(ctx, { reportAuto: autoUsage.report })
    if (usage === null || typeof usage !== 'object') {
      throw new TypeError('host-entry: createUsageTracker returned no tracker')
    }
    usageTrackers.set(ctx, usage)
    disposeUsageTracker = () => {
      usageTrackers.delete(ctx)
      return usage.dispose()
    }
    const progress = createProgressTracker(ctx)
    if (progress === null || typeof progress !== 'object'
      || typeof progress.onProgress !== 'function'
      || typeof progress.onLedgerEvent !== 'function'
      || typeof progress.onMessageProgress !== 'function'
      || typeof progress.snapshot !== 'function'
      || typeof progress.dispose !== 'function') {
      throw new TypeError('host-entry: createProgressTracker returned no progress tracker')
    }
    disposeProgress = () => progress.dispose()
    const onProgress = containProgressObserver(progress.onProgress)
    const onLedgerProgress = containProgressObserver(progress.onLedgerEvent)
    const onMessageProgress = containProgressObserver(progress.onMessageProgress)
    ledger = createTaskLedger(ctx, { recordEvent, onProgress: onLedgerProgress })
    if (ledger === null || typeof ledger !== 'object' || typeof ledger.close !== 'function') {
      throw new TypeError('host-entry: createTaskLedger returned no ledger')
    }
    let lastCommittedRevision = typeof store.revision === 'function' ? store.revision() : 0
    unsubscribeConfig = store.subscribe((_snapshot, revision) => {
      // The config store notifies only after a real snapshot commit; guard
      // against stale/duplicate notifications so config.committed reflects a
      // new effective revision and never an invalidate-only or retry read.
      if (!Number.isSafeInteger(revision) || revision <= lastCommittedRevision) return
      lastCommittedRevision = revision
      recordEvent({ type: 'config.committed', revision })
    })
    const mainTasks = new WeakMap()
    disposeMainEffort = mountMainEffort(ctx, sessions, {
      onJudge: usage.onJudge,
      autoUsage,
      isInternalSelection,
      ledger,
      recordEvent,
      mainTasks,
    })
    registry = createTaskRegistry()
    disposeRoleTemperature = mountRoleTemperature(ctx, registry)
    dispatcher = createDispatcher(ctx, sessions, registry, {
      onJudge: usage.onJudge,
      autoUsage,
      onRole: usage.onRole,
      ledger,
      recordEvent,
      mainTasks,
      onProgress,
      onMessageProgress,
    })
    council = createCouncil(ctx, sessions, registry, {
      onJudge: usage.onJudge,
      autoUsage,
      onRole: usage.onRole,
      ledger,
      recordEvent,
      mainTasks,
      onProgress,
    })
    entryEvidence = createEntryEvidence(ctx, { recordEvent })
    if (entryEvidence === null || typeof entryEvidence !== 'object'
      || typeof entryEvidence.entered !== 'function'
      || typeof entryEvidence.dispose !== 'function') {
      throw new TypeError('host-entry: createEntryEvidence returned no entry evidence observer')
    }
    unmount = mountOrchestrator(ctx, sessions, { defineTool, dispatcher, registry, council, detectConflicts, entryEvidence })
    ctx.inject(['connection'], (child) => {
      if (disposal !== undefined) return
      child.effect(() => mountUsageApi(child.connection, usage), 'auto-slim: usage route')
      child.effect(() => mountSessionApi(child.connection, sessions), 'auto-slim: session settings route')
      child.effect(() => mountProgressApi(child.connection, progress), 'auto-slim: progress route')
      child.effect(() => mountModelCheckApi(child.connection, ctx), 'auto-slim: model check route')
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
