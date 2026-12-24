import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { migrateTaskLedger } from '../scripts/migrate-task-ledger.mjs'
import { TASK_LEDGER_DOMAIN } from '../lib/task-ledger.js'

const SCRIPT = fileURLToPath(new URL('../scripts/migrate-task-ledger.mjs', import.meta.url))
const SOURCE = `${TASK_LEDGER_DOMAIN}.json`
const LOCK = `.${TASK_LEDGER_DOMAIN}.migration.lock`
const hash = value => createHash('sha256').update(value).digest('hex')

function record(taskId, extra = {}) {
  return { schema: 1, taskId, attemptSeq: 0, attempts: [], ...extra }
}

function legacy(tasks) {
  return { unit: { name: TASK_LEDGER_DOMAIN, version: 1 }, global: null, tables: { tasks } }
}

async function fixture(document) {
  // Own task-generated temp path only; intentionally leave evidence in the OS temp directory.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ledger-migration-test-')))
  const source = join(root, SOURCE)
  if (document !== undefined) {
    await writeFile(source, typeof document === 'string' ? document : `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' })
  }
  return { root, source, target: join(root, TASK_LEDGER_DOMAIN) }
}

function runCli(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 5000 })
  assert.equal(result.error, undefined)
  assert.equal(result.signal, null)
  assert.notEqual(result.status, null)
  return result
}

test('dry-run leaves bytes and directory unchanged; apply publishes full records and retains backup and audit', async () => {
  const active = {
    attemptId: 'a1', state: 'running', scopeDigest: '1'.repeat(64), requestId: 'request-1', childId: 'child-1',
  }
  const original = {
    'safe-one': record('safe-one', { attemptSeq: 1, attempts: [active], judgement: { status: 'pending', revision: 3 } }),
    'safe-two': record('safe-two', {
      judgement: { status: 'done', revision: 4, outcome: { ok: true, effort: 'high' } },
      preservedExtension: { notes: ['literal {braces}: and a \"quote\"'] },
    }),
  }
  const { root, source, target } = await fixture(legacy(original))
  const before = await readFile(source)
  const beforeStat = await lstat(source, { bigint: true })
  const dry = runCli([`--storage-root=${root}`])
  assert.equal(dry.status, 0, dry.stderr)
  assert.deepEqual(JSON.parse(dry.stdout), { mode: 'dry-run', records: 2, source, target })
  assert.deepEqual(await readdir(root), [SOURCE])

  const apply = runCli(['--apply', '--offline', '--storage-root', root])
  assert.equal(apply.status, 0, apply.stderr)
  const report = JSON.parse(apply.stdout)
  assert.equal(report.mode, 'applied')
  assert.equal(report.records, 2)
  assert.equal(report.target, target)
  assert.equal(report.lock, join(root, LOCK))
  assert.deepEqual(await readFile(source), before)
  assert.equal((await lstat(source, { bigint: true })).mtimeNs, beforeStat.mtimeNs)
  assert.deepEqual(await readFile(report.backup), before)
  const journalText = await readFile(report.journal, 'utf8')
  assert.equal(JSON.parse(journalText).sourceSha256, hash(before))
  for (const output of [apply.stdout, apply.stderr, journalText]) assert.doesNotMatch(output, /safe-one|safe-two/)
  assert.deepEqual((await readdir(join(target, 'tasks'))).sort(), ['safe-one.json', 'safe-two.json'])
  for (const [key, stored] of Object.entries(original)) {
    const value = JSON.parse(await readFile(join(target, 'tasks', `${key}.json`), 'utf8'))
    assert.deepEqual(value, { version: 1, record: stored })
  }
})

test('old noncanonical keys become safe file names while original taskIds and values survive', async () => {
  const ids = ['task/subpart', 'task:colon', 'task-雪', 'z'.repeat(201)]
  if (process.platform === 'win32') ids.push('CON')
  const originals = Object.fromEntries(ids.map(taskId => [taskId, record(taskId, {
    judgement: { status: 'failed', revision: 9, failure: 'judge-failed' },
  })]))
  const { root, target } = await fixture(legacy(originals))
  const report = await migrateTaskLedger({ storageRoot: root, apply: true, offline: true })
  assert.equal(report.records, ids.length)
  const table = join(target, 'tasks')
  const names = ids.map(id => `t_${hash(id)}.json`)
  assert.deepEqual((await readdir(table)).sort(), names.sort())
  for (const id of ids) {
    const saved = JSON.parse(await readFile(join(table, `t_${hash(id)}.json`), 'utf8'))
    assert.deepEqual(saved, { version: 1, record: originals[id] })
  }
})

test('an empty old ledger publishes an empty declared tasks directory', async () => {
  const { root, target } = await fixture(legacy({}))
  const report = await migrateTaskLedger({ storageRoot: root, apply: true, offline: true })
  assert.equal(report.records, 0)
  assert.deepEqual(await readdir(join(target, 'tasks')), [])
})

test('missing, corrupt, wrong-version, mismatched, and duplicate records fail before creating artifacts', async () => {
  const good = record('valid-first')
  const cases = [
    [undefined, /legacy single-layout ledger is missing/],
    ['{broken', /not valid UTF-8 JSON/],
    [{ ...legacy({}), unit: { name: TASK_LEDGER_DOMAIN, version: 2 } }, /expected rc.4/],
    [{ ...legacy({}), global: false }, /expected rc.4/],
    [legacy([]), /expected rc.4/],
    [legacy({ 'valid-first': good, 'wrong-key': record('secret-original') }), /record #2 does not match/],
    [legacy({ 'valid-first': good, broken: record('broken', { attemptSeq: 1 }) }), /record #2 fails/],
    [JSON.stringify(legacy({ 'valid-first': good })).replace('\"valid-first\":', '\"valid-first\":null,\"valid-\\u0066irst\":'), /duplicate JSON object member/],
  ]
  for (const [document, expected] of cases) {
    const { root } = await fixture(document)
    await assert.rejects(migrateTaskLedger({ storageRoot: root, apply: true, offline: true }), error => {
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, /secret-original/)
      return true
    })
    assert.deepEqual(await readdir(root), document === undefined ? [] : [SOURCE])
  }
})

test('case-folded and hash-alias collisions fail the full operation without leaking keys', async () => {
  const unsafe = 'task:alias'
  const alias = `t_${hash(unsafe)}`
  for (const ids of [['first-private', 'CasePrivate', 'caseprivate'], ['first-private', unsafe, alias]]) {
    const { root, source } = await fixture(legacy(Object.fromEntries(ids.map(id => [id, record(id)]))))
    const before = await readFile(source)
    await assert.rejects(migrateTaskLedger({ storageRoot: root, apply: true, offline: true }), error => {
      assert.match(error.message, /normalized storage key collision between legacy records #2 and #3/)
      for (const id of ids) assert.equal(error.message.includes(id), false)
      return true
    })
    assert.deepEqual(await readdir(root), [SOURCE])
    assert.deepEqual(await readFile(source), before)
  }
})

test('a pre-existing target of either type is never overwritten or merged', async () => {
  for (const directory of [true, false]) {
    const { root, target } = await fixture(legacy({ safe: record('safe') }))
    if (directory) await mkdir(target)
    else await writeFile(target, 'do not replace', { flag: 'wx' })
    await assert.rejects(migrateTaskLedger({ storageRoot: root }), /migration target already exists/)
    await assert.rejects(migrateTaskLedger({ storageRoot: root, apply: true, offline: true }), /migration target already exists/)
    if (directory) assert.deepEqual(await readdir(target), [])
    else assert.equal(await readFile(target, 'utf8'), 'do not replace')
    assert.deepEqual((await readdir(root)).sort(), [TASK_LEDGER_DOMAIN, SOURCE].sort())
  }
})

test('apply requires an offline acknowledgement and always requires an explicit absolute root', async () => {
  const { root } = await fixture(legacy({}))
  const cases = [
    [[], /explicit absolute local directory/],
    [['--storage-root', 'relative-storage'], /explicit absolute local directory/],
    [['--storage-root', root, '--apply'], /stop DSH and all other writers/],
    [['--storage-root', root, '--dry-run', '--apply', '--offline'], /mutually exclusive/],
    [['--storage-root', root, '--storage-root', root], /repeated migration options/],
  ]
  for (const [args, expected] of cases) {
    const result = runCli(args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, expected)
  }
  assert.deepEqual(await readdir(root), [SOURCE])
})

test('an existing migration lock is retained and only one concurrent apply publishes', async () => {
  const alreadyLocked = await fixture(legacy({}))
  const lockFile = join(alreadyLocked.root, LOCK)
  await writeFile(lockFile, 'operator evidence', { flag: 'wx' })
  await assert.rejects(migrateTaskLedger({ storageRoot: alreadyLocked.root, apply: true, offline: true }), /migration lock requires inspection/)
  assert.equal(await readFile(lockFile, 'utf8'), 'operator evidence')
  const { root } = await fixture(legacy({ safe: record('safe') }))
  const args = { storageRoot: root, apply: true, offline: true }
  const results = await Promise.allSettled([migrateTaskLedger(args), migrateTaskLedger(args)])
  const succeeded = results.filter(result => result.status === 'fulfilled')
  const failed = results.filter(result => result.status === 'rejected')
  assert.equal(succeeded.length, 1)
  assert.equal(failed.length, 1)
  assert.match(failed[0].reason.message, /migration lock requires inspection|migration target already exists/)
  assert.equal(succeeded[0].value.mode, 'applied')
  assert.equal((await readdir(root)).filter(name => name.includes('.migration-')).length, 1)
})
