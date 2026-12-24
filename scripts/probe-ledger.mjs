/**
 * Real rc.4 host probe for the persistent task ledger.
 *
 * Runs inside the isolated smoke child against the booted profile's real
 * `ctx.storageDomain` and the mounted plugin instance (`getTaskLedger`). The
 * ledger module is imported through the isolated profile's package link and
 * must be the same module instance the plugin loaded; importing the probe
 * workspace's copy would silently test different code and detach the event
 * sink from the mounted singleton.
 * It never creates a storage service: when the host lacks the domain form or
 * its json backend the probe reports that explicitly and fails instead of
 * substituting an in-memory facility.
 *
 * The probe verifies one-shot judge budget persistence:
 *   - the reservation (`pending`) is durable before the judge callback runs;
 *   - the finished outcome is stored in the declared domain record;
 *   - closing the plugin ledger releases the domain and singleton;
 *   - rebuilding and judging the same taskId returns the cached result without
 *     calling the judge again, even when the requested revision changes.
 *   - attempt diagnostics carry the contract's `state`, and a planned attempt
 *     loaded after close/reopen is reported as unreconciled without a
 *     fabricated terminal state.
 * A second invalid judge outcome checks that the raw value is not copied into
 * events, the record, or the on-disk unit (redacted diagnostic evidence).
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const HOST_VERSION = '0.3.0-rc.4'
const ENTRY_ID = 'auto-slim'
const ACTIVE = 2
const DOMAIN = 'dsh_auto_slim_tasks'
const TABLE = 'tasks'
const SESSION_ID = 'probe-ledger-session'
const TASK_ID = 'probe-ledger-task'
const INVALID_TASK_ID = 'probe-ledger-invalid'
const ATTEMPT_TASK_ID = 'probe-ledger-attempt'
const PENDING_TASK_ID = 'probe-ledger-recovery'
const ATTEMPT_REQUEST_ID = 'probe-ledger-request-1'
const PENDING_REQUEST_ID = 'probe-ledger-request-2'
const CHILD_ID = 'probe-ledger-child'
const RAW_SECRET = 'PROBE LEDGER SECRET / 05b7c9'
const LEDGER_EVENT_TYPES = new Set([
  'auto.judge.used',
  'auto.judge.skipped',
  'task.recorded',
  'dispatch.gated',
  'child.started',
  'attempt.terminal',
])

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function validAt(value) {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function readPersisted(home, taskId) {
  // The production ledger uses the host's per-record JSON layout. Read the
  // record document for this safe probe key first; keep the old whole-unit
  // file only as a compatibility fallback for older profiles.
  const recordPath = join(home, 'storages', DOMAIN, TABLE, `${taskId}.json`)
  const legacyPath = join(home, 'storages', `${DOMAIN}.json`)
  const perRecord = existsSync(recordPath)
  const path = perRecord ? recordPath : legacyPath
  if (!existsSync(path)) return { exists: false, path, text: undefined, record: undefined }
  try {
    const text = readFileSync(path, 'utf8')
    const document = JSON.parse(text)
    const record = perRecord
      ? document?.record
      : (document?.tables?.[TABLE]?.[taskId] ?? document?.record)
    return { exists: true, path, layout: perRecord ? 'per-record' : 'single', text, record }
  } catch (error) {
    return { exists: true, path, layout: perRecord ? 'per-record' : 'single', text: undefined, record: undefined, error: errorMessage(error) }
  }
}

function lookup(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

export async function probeLedger(ctx, hostRequire) {
  const report = { pass: false, checks: {}, taskId: TASK_ID }
  const checks = report.checks
  const events = []
  let ledger
  let rebuilt
  let offEvidence
  const hostEvidence = []
  try {
    assert.equal(hostRequire('@deepseek-ai/dsh/package.json').version, HOST_VERSION, 'host version mismatch')
    const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === ENTRY_ID)
    assert.ok(entry, `entry ${ENTRY_ID} not found`)
    assert.equal(entry.fiber?.state, ACTIVE, `entry ${ENTRY_ID} fiber is not ACTIVE`)
    const pluginCtx = entry.fiber.ctx

    const storageDomain = lookup(ctx, 'storageDomain')
    checks.storageDomain = storageDomain !== null
      && typeof storageDomain === 'object'
      && typeof storageDomain.open === 'function'
      && typeof storageDomain.get === 'function'
    assert.ok(checks.storageDomain, 'host ctx.storageDomain is missing; real persistence cannot be verified and no fake storage is created')

    const storage = lookup(ctx, 'storage')
    let backendNames = []
    let jsonBackend
    try {
      backendNames = storage?.backend?.names?.() ?? []
      jsonBackend = storage?.backend?.get?.('json')
    } catch {
      jsonBackend = undefined
    }
    checks.storageJsonBackend = backendNames.includes('json') && jsonBackend?.kv !== undefined
    assert.ok(checks.storageJsonBackend, `host has no json storage backend with kv (registered: ${backendNames.join(', ') || 'none'})`)

    const profileContext = lookup(ctx, 'profileContext')
    const home = profileContext?.home ?? process.env.DSH_HOME
    assert.ok(typeof home === 'string' && home.length > 0, 'cannot locate the DSH home for on-disk persistence evidence')
    report.storage = { domain: DOMAIN, backend: 'json', home }

    const profileDir = profileContext?.dir
    const loadedPackageName = entry.options?.name
    assert.ok(typeof profileDir === 'string' && profileDir.length > 0,
      'cannot locate the isolated profile directory for the loaded task ledger')
    assert.ok(typeof loadedPackageName === 'string' && loadedPackageName.length > 0,
      'cannot identify the loaded plugin package for the task ledger')
    const loadedLedgerFile = realpathSync(join(profileDir, 'node_modules', loadedPackageName, 'lib', 'task-ledger.js'))
    const module = await import(pathToFileURL(loadedLedgerFile).href)
    const namespace = entry.moduleNamespace
    const getLedger = namespace?.getTaskLedger
    checks.loadedTaskLedgerModule = typeof getLedger === 'function' && getLedger === module.getTaskLedger
    assert.ok(checks.loadedTaskLedgerModule,
      'probe task-ledger module is not the task ledger loaded with the plugin package')
    const createLedger = typeof namespace?.createTaskLedger === 'function' ? namespace.createTaskLedger : module.createTaskLedger
    assert.equal(typeof createLedger, 'function', 'task-ledger does not export createTaskLedger')

    ledger = getLedger(ctx) ?? getLedger(pluginCtx)
    checks.pluginMountedLedger = ledger !== undefined
    assert.ok(checks.pluginMountedLedger, 'plugin did not create a task ledger at apply (getTaskLedger returned undefined); the probe does not create one to mask a missing mount')
    assert.notEqual(typeof ledger.then, 'function', 'createTaskLedger did not return a synchronous instance')
    assert.equal(typeof ledger.judgeOnce, 'function', 'mounted ledger has no judgeOnce')
    assert.equal(typeof ledger.close, 'function', 'mounted ledger has no close')

    checks.ledgerPersistent = ledger.mode === 'persistent'
    checks.ledgerNotDegraded = ledger.degraded === false
    checks.ledgerNotFailed = ledger.failed === false
    assert.ok(checks.ledgerPersistent, `mounted ledger is in "${ledger.mode}" mode instead of using ctx.storageDomain`)
    assert.equal(ledger.degraded, false, 'mounted ledger reports degraded persistence')
    assert.equal(ledger.failed, false, 'mounted ledger reports a storage failure')

    if (typeof ctx.on === 'function') {
      offEvidence = ctx.on('auto-slim/evidence', record => { hostEvidence.push(record) })
    }
    const sink = event => { events.push(event) }
    const same = createLedger(ctx, { recordEvent: sink })
    checks.singletonReuse = same === ledger

    let judgeCalls = 0
    let placeholder
    const first = await ledger.judgeOnce({ taskId: TASK_ID, revision: 7, sessionId: SESSION_ID }, async () => {
      judgeCalls += 1
      const record = storageDomain.get(DOMAIN)?.table?.(TABLE)?.get(TASK_ID)
      const onDisk = readPersisted(home, TASK_ID)
      placeholder = {
        status: record?.judgement?.status,
        revision: record?.judgement?.revision,
        sessionId: record?.judgement?.sessionId,
        diskStatus: onDisk.record?.judgement?.status,
      }
      return { ok: true, effort: 'high' }
    })
    report.first = first
    report.placeholder = placeholder
    checks.firstResult = isDeepStrictEqual(first, { ok: true, effort: 'high' })
    checks.judgeCalledOnce = judgeCalls === 1
    checks.reservedBeforeJudge = placeholder?.status === 'pending'
    checks.reservationMetadata = placeholder?.revision === 7 && placeholder?.sessionId === SESSION_ID
    checks.reservationDurableBeforeJudge = placeholder?.diskStatus === 'pending'

    const openDomain = storageDomain.get(DOMAIN)
    const record = openDomain?.table?.(TABLE)?.get(TASK_ID)
    checks.domainOpenAfterJudge = openDomain !== undefined
    checks.domainRecordStored = record !== undefined
    checks.domainOutcomeStored = record?.judgement?.status === 'done'
      && record.judgement.outcome?.ok === true
      && record.judgement.outcome?.effort === 'high'

    let invalidCalls = 0
    const invalid = await ledger.judgeOnce({ taskId: INVALID_TASK_ID, revision: 11, sessionId: SESSION_ID }, async () => {
      invalidCalls += 1
      return { ok: false, reason: RAW_SECRET }
    })
    report.invalid = invalid
    checks.invalidResult = isDeepStrictEqual(invalid, { ok: false, reason: 'judge-invalid' })
    checks.invalidJudgeCalledOnce = invalidCalls === 1
    const invalidRecord = storageDomain.get(DOMAIN)?.table?.(TABLE)?.get(INVALID_TASK_ID)
    checks.invalidRecordRedacted = invalidRecord !== undefined && !JSON.stringify(invalidRecord).includes(RAW_SECRET)

    const recorded = await ledger.beginAttempt({
      taskId: ATTEMPT_TASK_ID,
      requestId: ATTEMPT_REQUEST_ID,
      revision: 7,
    })
    checks.attemptRecorded = isDeepStrictEqual(recorded, { ok: true, attemptId: 'a1' })
    const dispatched = recorded.ok === true
      && await ledger.observe({
        taskId: ATTEMPT_TASK_ID,
        attemptId: recorded.attemptId,
        state: 'dispatched',
        childId: CHILD_ID,
      }) === true
    const terminal = dispatched
      && await ledger.observe({
        taskId: ATTEMPT_TASK_ID,
        attemptId: recorded.attemptId,
        state: 'succeeded',
        childId: CHILD_ID,
      }) === true
    checks.attemptLifecycle = dispatched && terminal
    const pending = await ledger.beginAttempt({
      taskId: PENDING_TASK_ID,
      requestId: PENDING_REQUEST_ID,
      revision: 7,
    })
    checks.pendingAttemptRecorded = isDeepStrictEqual(pending, { ok: true, attemptId: 'a1' })

    await ledger.close()
    checks.domainReleased = storageDomain.get(DOMAIN) === undefined
    checks.singletonReleased = getLedger(ctx) === undefined && getLedger(pluginCtx) === undefined
    const closedDisk = readPersisted(home, TASK_ID)
    checks.closedDiskRecord = closedDisk.record?.judgement?.status === 'done'
      && closedDisk.record?.judgement?.outcome?.effort === 'high'
    checks.diskRedacted = closedDisk.exists === true
      && typeof closedDisk.text === 'string'
      && !closedDisk.text.includes(RAW_SECRET)

    rebuilt = createLedger(ctx, { recordEvent: sink })
    checks.rebuiltNewInstance = rebuilt !== ledger
    checks.rebuiltSync = rebuilt !== null && typeof rebuilt === 'object' && typeof rebuilt.then !== 'function'
    checks.rebuiltPersistent = rebuilt.mode === 'persistent' && rebuilt.degraded === false && rebuilt.failed === false
    let replayCalls = 0
    const replay = await rebuilt.judgeOnce({ taskId: TASK_ID, revision: 8, sessionId: SESSION_ID }, async () => {
      replayCalls += 1
      return { ok: true, effort: 'low' }
    })
    report.replay = replay
    checks.replayNoSecondJudge = replayCalls === 0 && judgeCalls === 1
    checks.replayCachedResult = isDeepStrictEqual(replay, { ok: true, effort: 'high' })
    let invalidReplayCalls = 0
    const invalidReplay = await rebuilt.judgeOnce({ taskId: INVALID_TASK_ID, revision: 12, sessionId: SESSION_ID }, async () => {
      invalidReplayCalls += 1
      return { ok: true, effort: 'low' }
    })
    checks.invalidReplayNoSecondJudge = invalidReplayCalls === 0 && invalidCalls === 1
    checks.invalidReplayCached = isDeepStrictEqual(invalidReplay, { ok: false, reason: 'judge-invalid' })
    const recovered = pending.ok === true
      ? await rebuilt.beginAttempt({
          taskId: PENDING_TASK_ID,
          requestId: PENDING_REQUEST_ID,
          revision: 8,
        })
      : undefined
    checks.recoveryRejected = isDeepStrictEqual(recovered, { ok: false, reason: 'unreconciled' })
    const fabricated = pending.ok === true
      && await rebuilt.observe({
        taskId: PENDING_TASK_ID,
        attemptId: pending.attemptId,
        state: 'succeeded',
        childId: CHILD_ID,
      }) === true
    checks.recoveryNoFabricatedTerminal = pending.ok === true && fabricated === false
    const reconciled = pending.ok === true
      && await rebuilt.observe({
        taskId: PENDING_TASK_ID,
        attemptId: pending.attemptId,
        state: 'unreconciled',
      }) === true
    const recoveredRecord = storageDomain.get(DOMAIN)?.table?.(TABLE)?.get(PENDING_TASK_ID)
    checks.recoveryReconciled = reconciled
      && recoveredRecord?.attempts?.at?.(-1)?.state === 'unreconciled'
    await rebuilt.close()
    checks.rebuiltReleased = storageDomain.get(DOMAIN) === undefined

    await new Promise(resolveTimer => setTimeout(resolveTimer, 0))
    const ledgerEvents = events.filter(event => LEDGER_EVENT_TYPES.has(event?.type))
    const recordedEvents = ledgerEvents.filter(event => event.type === 'task.recorded'
      && (event.taskId === ATTEMPT_TASK_ID || event.taskId === PENDING_TASK_ID))
    checks.recordedEventState = recordedEvents.length === 2
      && recordedEvents.every(event => event.attemptId === 'a1' && event.state === 'planned')
    checks.childStartedEventState = ledgerEvents.some(event => event.type === 'child.started'
      && event.taskId === ATTEMPT_TASK_ID && event.attemptId === 'a1'
      && event.state === 'dispatched' && event.childId === CHILD_ID)
    checks.attemptTerminalEventState = ledgerEvents.some(event => event.type === 'attempt.terminal'
      && event.taskId === ATTEMPT_TASK_ID && event.attemptId === 'a1'
      && event.state === 'succeeded' && event.childId === CHILD_ID)
    checks.recoveryGatedEventState = ledgerEvents.some(event => event.type === 'dispatch.gated'
      && event.taskId === PENDING_TASK_ID && event.reason === 'unreconciled'
      && event.state === 'planned')
    const usedEvents = ledgerEvents.filter(event => event.type === 'auto.judge.used')
    checks.usedEventEmitted = usedEvents.filter(event => event.taskId === TASK_ID).length === 1
      && usedEvents.filter(event => event.taskId === INVALID_TASK_ID).length === 1
    checks.usedEventCarriesTask = usedEvents.some(event => event.taskId === TASK_ID)
    checks.skippedEventEmitted = ledgerEvents.some(event => event.type === 'auto.judge.skipped'
      && event.taskId === TASK_ID && event.reason === 'cached')
    checks.ledgerEventsClean = ledgerEvents.length > 0
      && ledgerEvents.every(event => validAt(event.at) && typeof event.type === 'string')
      && !JSON.stringify(ledgerEvents).includes(RAW_SECRET)

    const forwarded = hostEvidence.filter(record => LEDGER_EVENT_TYPES.has(record?.type))
    report.pluginEvidence = forwarded.length === 0
      ? { observed: false }
      : {
          observed: true,
          count: forwarded.length,
          clean: forwarded.every(record => validAt(record.at)) && !JSON.stringify(forwarded).includes(RAW_SECRET),
        }
    if (forwarded.length > 0) {
      const states = new Set(forwarded.map(record => record.state))
      checks.pluginEvidenceClean = report.pluginEvidence.clean
      checks.pluginEvidenceStates = ['planned', 'dispatched', 'succeeded'].every(state => states.has(state))
    }
    report.eventTypes = [...new Set(ledgerEvents.map(event => event.type))].sort()
  } catch (error) {
    report.error = errorMessage(error)
  } finally {
    try {
      offEvidence?.()
    } catch {
      // A probe-side teardown hiccup must not hide the recorded verdict.
    }
    for (const instance of [rebuilt, ledger]) {
      if (instance !== undefined) {
        try {
          await instance.close()
        } catch {
          // The host's own teardown still owns the storage facility.
        }
      }
    }
  }
  report.pass = report.error === undefined && Object.values(checks).every(value => value === true)
  return report
}
