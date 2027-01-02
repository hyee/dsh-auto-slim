
import { defineTool } from '@deepseek-ai/dsh-tools'
import { apply as baseApply, getConfigStore } from '../index.js'
import { createAutoDecisionTracker } from './auto-decision-tracker.js'
import { detectConflicts } from './compatibility.js'
import { createCouncil, isInternalSelection } from './council.js'
import { createDispatcher } from './dispatcher.js'
import { createEntryEvidence } from './entry-evidence.js'
import { createPublisher } from './evidence.js'
import { mountMainEffort } from './main-effort.js'
import { mountMemberToolsApi } from './member-tools.js'
import { mountModelCheckApi } from './model-check.js'
import { mountOrchestrator } from './orchestrator.js'
import { createProgressTracker, getProgressTracker } from './progress.js'
import { mountProgressApi } from './progress-api.js'
import { containProgressObserver } from './progress-observer.js'
import { keepReloadObservers, publishReloadHandoffs, subscribeReloadHandoffs } from './reload-recovery.js'
import { listVisibleToolNames, serviceOf } from './ptc-surface.js'
import { isShortReason } from './runtime-contract.js'
import { createSessionSettings, mountSessionApi } from './session-settings.js'
import { createSlimAutoReadTool } from './slim-auto-read.js'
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

const EVIDENCE_CHANNEL = 'auto-slim/evidence'

const DIAGNOSTIC_TYPE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
const DIAGNOSTIC_ID = /^[\x21-\x7E]{1,512}$/
const DIAGNOSTIC_ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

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
  if (type === 'dispatch.phase' && record.state === 'returned') {
    const value = event.failureStage
    if (['admission', 'start', 'turn', 'teardown'].includes(value)) record.failureStage = value
  }
  if (event.layer === 'native' || event.layer === 'ptc-inner' || event.layer === 'ptc-outer') {
    record.layer = event.layer
  }
  if (type.startsWith('entry.') && event.entryName === 'slim_auto_delegate') record.entryName = event.entryName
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
  const publish = createPublisher(ctx, record => emit(EVIDENCE_CHANNEL, record), 'diagnostics')
  return function recordEvent(event) {
    try {
      const record = sanitizeDiagnostic(event)
      if (record !== undefined) publish(record)
    } catch {
    }
  }
}

export function getUsageTracker(ctx) {
  return usageTrackers.get(ctx)
}

export function getSessionSettings(ctx) {
  return sessionSettingsByCtx.get(ctx)
}

function storageDomainOf(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get('storageDomain')
      if (service !== undefined && service !== null) return service
    } catch {
    }
  }
  try {
    return ctx.storageDomain ?? undefined
  } catch {
    return undefined
  }
}

export const inject = ['llm', 'subagents', 'tools']

async function runTeardown(freeze, steps) {
  let firstError
  // Freeze and begin unmounting in the same stack, even if freeze fails.
  try {
    freeze()
  } catch (error) {
    firstError = error
  }
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      if (firstError === undefined) firstError = error
    }
  }
  if (firstError !== undefined) throw firstError
}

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
  let disposeSlimAutoRead
  let disposeReloadHandoffs
  let disposal
  const dispose = () => {
    if (disposal === undefined) {
      // Both freeze and unmount can reenter dispose before the first await.
      const { promise, resolve } = Promise.withResolvers()
      disposal = promise
      let drained = false
      const teardown = runTeardown(() => {
        disposeReloadHandoffs?.()
        disposeReloadHandoffs = undefined
        registry?.freeze?.()
      }, [
        () => unmount?.(),
        () => disposeSlimAutoRead?.(),
        () => entryEvidence?.dispose(),
        () => council?.dispose(),
        async () => {
          if (!dispatcher) return
          await dispatcher.dispose()
          drained = true
        },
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
      // A failed telemetry or settings disposer must not strand a proven stop.
      // Never substitute a successful cleanup for proof from the dispatcher.
      resolve(teardown.finally(() => {
        if (!drained || !registry) return
        const handoffs = dispatcher.takeReloadHandoffs()
        registry.releaseDetachedWriters()
        publishReloadHandoffs(ctx, handoffs, dispatcher.reportReloadIssue)
      }))
    }
    return disposal
  }

  try {
    disposeBase = baseApply(ctx, config)
    const store = getConfigStore(ctx)
    if (store === undefined) throw new Error('host-entry: config store was not created')
    let unregisterSlimAutoRead
    let ownedSlimAutoReadTool
    let slimAutoReadRegistrationFailed = false
    const programs = new Map()
    const ptcRoutes = new WeakMap()
    const scopedTools = typeof ctx.tools.include === 'function'
    const readSessionId = agent => agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id
    const readConfigFor = agent => {
      const parentId = agent?.session?.header?.parentSession
      const owner = parentId || readSessionId(agent)
      const current = owner ? sessions.effectiveConfig(owner) : store.current()
      if (!parentId || !current.enabled || !current.slimAutoRead) return current
      const record = registry?.lookup?.(readSessionId(agent))
      return record?.parentId === parentId && record.permissionConfig ? record.permissionConfig : current
    }
    const enabledFor = agent => {
      try {
        // A legacy child can opt out; an inherited global off must not mask the parent.
        if (agent?.session?.header?.parentSession && !config?.schemes && store.current().enabled) {
          const id = readSessionId(agent)
          if (id && !sessions.effectiveConfig(id).enabled) return false
        }
        const current = readConfigFor(agent)
        return current.enabled && current.slimAutoRead
      } catch {
        return false
      }
    }
    const syncSlimAutoRead = () => {
      if (disposal !== undefined) return
      let snapshot
      try {
        // The store's earlier volatile-update listener only marks it dirty.
        snapshot = store.current()
      } catch {
        recordEvent({ type: 'config.invalid' })
      }
      // Only include() can hide an inactive global tool while a session opts in.
      if ((snapshot?.enabled && snapshot.slimAutoRead)
        || (scopedTools && snapshot?.schemes?.some(scheme => scheme.slimAutoRead))) {
        if (unregisterSlimAutoRead === undefined && !slimAutoReadRegistrationFailed) {
          try {
            const isEnabled = agent => ownedSlimAutoReadTool === slimAutoReadTool && enabledFor(agent)
            const slimAutoReadTool = createSlimAutoReadTool({
              defineTool,
              tools: ctx.tools,
              programs,
              isEnabled,
              getOptions: agent => {
                const current = readConfigFor(agent)
                return {
                  maxRequests: current.slimAutoReadMaxRequests,
                  maxReadLines: current.slimAutoReadMaxReadLines,
                  maxOutputBytes: current.slimAutoReadMaxOutputBytes,
                  alignReadLimit: current.slimAutoReadAlignReadLimit,
                  spill: current.slimAutoReadSpill,
                }
              },
              getSpillStore: () => {
                try {
                  return typeof ctx.get === 'function' ? ctx.get('spillStore') : undefined
                } catch {
                  return undefined
                }
              },
            })
            ownedSlimAutoReadTool = slimAutoReadTool
            const visibleTo = agent => !ptcRoutes.get(agent) && isEnabled(agent)
            unregisterSlimAutoRead = scopedTools
              ? ctx.tools.include({
                get: (name, agent) => name === slimAutoReadTool.name && visibleTo(agent) ? slimAutoReadTool : undefined,
                // DSH compiles restrict() against the unscoped catalogue, even for session-only tools.
                getAll: agent => agent === undefined || visibleTo(agent) ? [slimAutoReadTool] : [],
              })
              : ctx.tools.register(slimAutoReadTool)
          } catch {
            unregisterSlimAutoRead = undefined
            ownedSlimAutoReadTool = undefined
            slimAutoReadRegistrationFailed = true
          }
        }
      } else {
        slimAutoReadRegistrationFailed = false
        ownedSlimAutoReadTool = undefined
        if (unregisterSlimAutoRead !== undefined) {
          const unregister = unregisterSlimAutoRead
          unregisterSlimAutoRead = undefined
          unregister()
        }
      }
    }
    let stopSlimAutoReadSync
    let stopReadCreated
    let stopReadChange
    const stopPrograms = ctx.on('tools/execute', async (exec, next) => {
      if (!ownedSlimAutoReadTool || exec.name !== 'run_code' || exec.parent !== undefined
        || exec.host !== undefined || !exec.toolStep) return next()
      programs.set(exec.token, exec)
      try { return await next() } finally { programs.delete(exec.token) }
    })
    disposeSlimAutoRead = () => {
      stopReadCreated?.()
      stopReadChange?.()
      stopPrograms()
      programs.clear()
      stopSlimAutoReadSync?.()
      stopSlimAutoReadSync = undefined
      ownedSlimAutoReadTool = undefined
      const unregister = unregisterSlimAutoRead
      unregisterSlimAutoRead = undefined
      unregister?.()
    }
    const recordEvent = createRecordEvent(ctx)
    let lastCommittedRevision = typeof store.revision === 'function' ? store.revision() : 0
    unsubscribeConfig = store.subscribe((_snapshot, revision) => {
      if (!Number.isSafeInteger(revision) || revision <= lastCommittedRevision) return
      lastCommittedRevision = revision
      recordEvent({ type: 'config.committed', revision })
    })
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
    await sessions.ready?.()
    sessionSettingsByCtx.set(ctx, sessions)
    disposeSessionSettings = () => {
      sessionSettingsByCtx.delete(ctx)
      return sessions.disposeSessions()
    }
    syncSlimAutoRead()
    stopSlimAutoReadSync = ctx.on('loader/volatile-update', syncSlimAutoRead)
    autoUsage = createAutoDecisionTracker(ctx, {
      storageDomain: storageDomainOf(ctx),
    })
    const usage = createUsageTracker(ctx, { reportAuto: autoUsage.readReport, clearAuto: autoUsage.clear })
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
    const mainTasks = new WeakMap()
    disposeMainEffort = mountMainEffort(ctx, sessions, {
      onJudge: usage.onJudge,
      autoUsage,
      isInternalSelection,
      ledger,
      recordEvent,
      mainTasks,
    })
    // shortcut: untracked versions cannot hand off old writers; drain them and restart the Host before first activation.
    registry = createTaskRegistry(ctx)
    disposeRoleTemperature = mountRoleTemperature(ctx, registry)
    const getSlimAutoReadTool = agent => enabledFor(agent) ? ownedSlimAutoReadTool : undefined
    dispatcher = createDispatcher(ctx, sessions, registry, {
      getSlimAutoReadTool,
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
    unmount = mountOrchestrator(ctx, sessions, {
      defineTool,
      dispatcher,
      registry,
      council,
      detectConflicts,
      entryEvidence,
      getSlimAutoReadTool,
    })
    if (scopedTools) {
      // Query outside include() to avoid recursion, after the orchestrator has installed synthetic Native roots.
      const updateRoute = agent => {
        const names = listVisibleToolNames(ctx.tools, agent)
        ptcRoutes.set(agent, names?.length === 1 && names[0] === 'run_code')
      }
      const agents = serviceOf(ctx, 'agents')
      for (const agent of agents?.list?.() ?? []) updateRoute(agent)
      stopReadCreated = ctx.on('agent/created', ({ agent }) => updateRoute(agent))
      stopReadChange = ctx.on('tools/change', () => {
        for (const agent of agents?.list?.() ?? []) {
          if (ptcRoutes.has(agent)) updateRoute(agent)
        }
      })
    }
    ctx.inject(['connection'], (child) => {
      if (disposal !== undefined) return
      child.effect(() => mountUsageApi(child.connection, usage), 'auto-slim: usage route')
      child.effect(() => mountSessionApi(child.connection, sessions), 'auto-slim: session settings route')
      child.effect(() => mountProgressApi(child.connection, progress), 'auto-slim: progress route')
      child.effect(() => mountModelCheckApi(child.connection, ctx), 'auto-slim: model check route')
      child.effect(() => mountMemberToolsApi(child.connection, ctx), 'auto-slim: member tools route')
    })
    disposeReloadHandoffs = subscribeReloadHandoffs(ctx, ([handoff], signal) =>
      dispatcher.recoverReloaded(handoff, signal), dispatcher.reportReloadIssue)
    keepReloadObservers(ctx.fiber, dispose)
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch {
    }
    throw error
  }
}
