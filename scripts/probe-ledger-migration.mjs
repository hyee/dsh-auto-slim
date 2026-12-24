#!/usr/bin/env node
/** Isolated migration/restart/rollback acceptance against the installed rc.4 storage services. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { migrateTaskLedger } from './migrate-task-ledger.mjs'
import { createTaskLedger, parseTaskLedgerRecord, taskLedgerStorageKey, TASK_LEDGER_DOMAIN } from '../lib/task-ledger.js'

const SELF = fileURLToPath(import.meta.url)
const VERSION = '0.3.0-rc.4'
const TABLE = 'tasks'
const OLD_SPEC = {
  name: TASK_LEDGER_DOMAIN, version: 1, layout: 'single',
  tables: { [TABLE]: { valueSchema: { parse: parseTaskLedgerRecord } } },
}
const scopeDigest = '0'.repeat(64)
function row(taskId, state, judgement) {
  const attempts = state === undefined ? [] : [{
    attemptId: 'a1', requestId: 'old-request-1', scopeDigest, state,
    ...(state === 'running' || state === 'succeeded' ? { childId: 'old-child' } : {}),
  }]
  return { schema: 1, taskId, attemptSeq: attempts.length, attempts, ...(judgement ? { judgement } : {}) }
}
const done = { status: 'done', outcome: { ok: true, effort: 'high' } }
const RECORDS = [
  row('safe-completed', 'succeeded', done),
  row('safe-pending', undefined, { status: 'pending' }),
  row('safe-running', 'running'),
  row('safe-unreconciled', 'unreconciled'),
  row('legacy report: 雪', 'succeeded', done),
  row(`legacy-long-${'a'.repeat(209)}`, 'succeeded', done),
]
const byKey = (left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0

async function withStorage(host, root, use) {
  const hostRequire = createRequire(join(host, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  for (const name of ['dsh', 'dsh-storage-domain', 'dsh-storage-json']) {
    assert.equal(hostRequire(`@deepseek-ai/${name}/package.json`).version, VERSION, `${name} version mismatch`)
  }
  const [{ JsonStorageBackend }, { DomainFacility }] = await Promise.all([
    import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-storage-json')).href),
    import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-storage-domain')).href),
  ])
  const backend = new JsonStorageBackend(root)
  const facilities = new Map([['storage.backend.json', backend]])
  const ctx = { storage: { backend: { get: () => backend } }, emit() {}, get: name => facilities.get(name) }
  const facility = new DomainFacility(ctx, { backend: 'json' })
  facilities.set('storageDomain', facility)
  try {
    return await use(ctx, facility)
  } finally {
    await facility.closeAll()
    await backend.close()
  }
}

async function runChild(mode, host, root) {
  await withStorage(host, root, async (ctx, facility) => {
    if (mode === 'legacy-write' || mode === 'rollback-read') {
      const domain = await facility.open(OLD_SPEC)
      const table = domain.table(TABLE)
      if (mode === 'legacy-write') {
        for (const value of RECORDS) await table.put(value.taskId, value)
      }
      assert.deepEqual([...table.entries()].sort(byKey), RECORDS.map(value => [value.taskId, value]).sort(byKey))
      return
    }
    const diagnostics = []
    const ledger = createTaskLedger(ctx, { maxRetainedTasks: 0, recordEvent: event => diagnostics.push(event) })
    let judgeCalls = 0
    const judge = () => { judgeCalls++; return { ok: true, effort: 'low' } }
    try {
      if (mode === 'blocked') {
        assert.deepEqual(await ledger.judgeOnce({ taskId: RECORDS[0].taskId }, judge), { ok: false, reason: 'storage-unavailable' })
        assert.equal(facility.get(TASK_LEDGER_DOMAIN), undefined)
        assert.ok(diagnostics.some(event => event.type === 'ledger.open.failed' && event.reason === 'ledger-migration-required'))
        return
      }
      assert.equal(mode, 'restart-read')
      for (const value of RECORDS) {
        if (value.judgement?.status === 'done') {
          assert.deepEqual(await ledger.judgeOnce({ taskId: value.taskId }, judge), done.outcome)
          assert.deepEqual(await ledger.beginAttempt({ taskId: value.taskId, requestId: 'old-request-1' }), { ok: false, reason: 'duplicate' })
        } else if (value.judgement?.status === 'pending') {
          assert.deepEqual(await ledger.judgeOnce({ taskId: value.taskId }, judge), { ok: false, reason: 'judge-pending' })
        } else {
          assert.deepEqual(await ledger.beginAttempt({ taskId: value.taskId, requestId: 'new-request-2' }), { ok: false, reason: 'unreconciled' })
        }
      }
      const table = facility.get(TASK_LEDGER_DOMAIN).table(TABLE)
      assert.deepEqual([...table.entries()].sort(byKey), RECORDS.map(value => [taskLedgerStorageKey(value.taskId), value]).sort(byKey))
    } finally {
      assert.equal(judgeCalls, 0, 'a migration must not spend another judgement')
      await ledger.close()
    }
  })
}

function runStage(mode, host, root) {
  const result = spawnSync(process.execPath, [SELF, '--host', host, '--stage', mode, '--root', root], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true,
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      DSH_LEDGER_PROBE_ROOT: root,
    },
  })
  if (result.error) throw result.error
  assert.equal(result.signal, null, `${mode}: ${result.stderr}`)
  assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
}

async function diskSnapshot(root) {
  const dir = join(root, TASK_LEDGER_DOMAIN, TABLE)
  const actual = (await readdir(dir)).sort()
  const expected = RECORDS.map(row => `${taskLedgerStorageKey(row.taskId)}.json`).sort()
  assert.deepEqual(actual, expected)
  const snapshots = []
  for (const value of RECORDS) {
    const path = join(dir, `${taskLedgerStorageKey(value.taskId)}.json`)
    const text = await readFile(path, 'utf8')
    assert.deepEqual(JSON.parse(text), { version: 1, record: value })
    snapshots.push([text, (await stat(path)).mtimeMs])
  }
  return snapshots
}

async function runParent(host) {
  const work = await mkdtemp(join(tmpdir(), 'dsh-ledger-migration-probe-'))
  // Keep private synthetic artifacts; never touch an actual profile or remove a directory.
  const storage = join(work, 'storages')
  const rollback = join(work, 'rollback-storages')
  await mkdir(storage)
  await mkdir(rollback)
  const legacy = join(storage, `${TASK_LEDGER_DOMAIN}.json`)
  runStage('legacy-write', host, storage)
  const archive = await readFile(legacy)
  runStage('blocked', host, storage)
  assert.deepEqual(await readdir(storage), [`${TASK_LEDGER_DOMAIN}.json`])
  const plan = await migrateTaskLedger({ storageRoot: storage })
  assert.equal(plan.mode, 'dry-run')
  assert.equal(plan.records, RECORDS.length)
  const migrated = await migrateTaskLedger({ storageRoot: storage, apply: true, offline: true })
  assert.equal(migrated.mode, 'applied')
  assert.equal(migrated.records, RECORDS.length)
  assert.deepEqual(await readFile(legacy), archive)
  assert.deepEqual(await readFile(migrated.backup), archive)
  const initial = await diskSnapshot(storage)
  runStage('restart-read', host, storage)
  runStage('restart-read', host, storage)
  assert.deepEqual(await diskSnapshot(storage), initial, 'restarts must not rewrite the migrated snapshot')
  await copyFile(migrated.backup, join(rollback, `${TASK_LEDGER_DOMAIN}.json`))
  runStage('rollback-read', host, rollback)
  assert.deepEqual(await readFile(join(rollback, `${TASK_LEDGER_DOMAIN}.json`)), archive)
  return {
    pass: true, host: VERSION, backend: 'json', records: RECORDS.length,
    oldBootstrapBlocked: true, safeAndNormalizedKeys: true, restarts: 2,
    judgeCalls: 0, unchangedArchive: true, unchangedMigratedFiles: true,
    rollback: 'restored original single-layout snapshot into a separate storage root',
    retainedFixture: work,
  }
}

const { values } = parseArgs({ options: { host: { type: 'string' }, stage: { type: 'string' }, root: { type: 'string' } } })
if (typeof values.host !== 'string' || !isAbsolute(values.host)) throw new Error('--host must be an explicitly configured absolute installation path')
if (values.stage !== undefined) {
  // Only internal child processes spawned with an owned fixture use --stage.
  // No CLI path may accidentally apply to someone else's storage.
  if (process.env.DSH_LEDGER_PROBE_ROOT !== values.root) throw new Error('internal migration probe stage requires its fixture marker')
  await runChild(values.stage, resolve(values.host), values.root)
} else {
  process.stdout.write(`${JSON.stringify(await runParent(resolve(values.host)), null, 2)}\n`)
}
