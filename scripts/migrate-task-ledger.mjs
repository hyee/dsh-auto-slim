#!/usr/bin/env node
/**
 * Offline, one-way migration of the rc.4 JSON task ledger.
 * Stop DSH and other writers before applying. The lock only coordinates this
 * CLI, not running hosts or any other process that writes to this storage.
 * The original and all recovery artifacts are deliberately retained.
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { parseTaskLedgerRecord, taskLedgerStorageKey, TASK_LEDGER_DOMAIN } from '../lib/task-ledger.js'

const VERSION = 1
const TABLE = 'tasks'
const LOCK_NAME = `.${TASK_LEDGER_DOMAIN}.migration.lock`
const RECOVERY_PREFIX = `.${TASK_LEDGER_DOMAIN}.migration-`
const FILE_KEY = /^[A-Za-z0-9_-]{1,200}$/
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const usage = [
  'Usage: node scripts/migrate-task-ledger.mjs --storage-root <absolute> [--dry-run | --apply --offline]',
  'The storage root is the local rc.4 JSON storages directory; no default is used.',
  'Dry-run validates without writing. Apply requires DSH and all other writers to be stopped.',
  'The migration lock, backup, and journal are retained. Never retry a failed apply until its artifacts are inspected.',
].join('\n')

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Native FS messages include paths, potentially a record's raw safe key.
function diagnostic(error) {
  return typeof error?.errno === 'number' ? `filesystem operation failed (${error.code})` : error.message
}

function hasExactly(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

// JSON.parse already validated the grammar. Scan its lexical tokens to catch
// duplicate object keys that it would silently collapse, including JSON escapes.
function rejectDuplicateMembers(text) {
  const scopes = []
  let previous
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:]/g)) {
    if (token === '{') scopes.push(new Set())
    else if (token === '[') scopes.push(null)
    else if (token === '}' || token === ']') scopes.pop()
    else if (token === ':') {
      const keys = scopes.at(-1)
      const key = JSON.parse(previous)
      if (keys.has(key)) throw new Error('legacy document has a duplicate JSON object member')
      keys.add(key)
    }
    previous = token
  }
}

function planMigration(bytes) {
  let text
  let document
  try {
    text = UTF8.decode(bytes)
    document = JSON.parse(text)
  } catch {
    throw new Error('legacy document is not valid UTF-8 JSON')
  }
  rejectDuplicateMembers(text)
  if (!hasExactly(document, ['unit', 'global', 'tables'])
    || !hasExactly(document.unit, ['name', 'version'])
    || document.unit.name !== TASK_LEDGER_DOMAIN || document.unit.version !== VERSION
    || document.global !== null || !hasExactly(document.tables, [TABLE]) || !isObject(document.tables[TABLE])) {
    throw new Error('legacy document is not the expected rc.4 task ledger single-layout unit (version 1)')
  }

  const plan = []
  const foldedKeys = new Map()
  for (const [legacyKey, raw] of Object.entries(document.tables[TABLE])) {
    const row = plan.length + 1
    let record
    try {
      record = parseTaskLedgerRecord(raw)
    } catch {
      throw new Error(`legacy record #${row} fails the task ledger schema`)
    }
    if (legacyKey !== record.taskId) throw new Error(`legacy record #${row} does not match its stored taskId`)
    const key = taskLedgerStorageKey(record.taskId)
    if (!FILE_KEY.test(key)) throw new Error(`legacy record #${row} does not resolve to a safe storage key`)
    const fold = key.toLowerCase()
    const other = foldedKeys.get(fold)
    if (other !== undefined) throw new Error(`normalized storage key collision between legacy records #${other} and #${row}`)
    foldedKeys.set(fold, row)
    const wrapped = { version: VERSION, record: raw }
    const text = JSON.stringify(wrapped) + '\n'
    if (!isDeepStrictEqual(JSON.parse(text), wrapped)) {
      throw new Error(`legacy record #${row} cannot be preserved without changing its values`)
    }
    plan.push({ file: `${key}.json`, wrapped, text })
  }
  return plan
}

async function verifyAbsent(path, message) {
  try {
    await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  throw new Error(message)
}

function sameSourceStat(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

async function readSource(path) {
  const initial = await lstat(path, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') throw new Error('legacy single-layout ledger is missing')
    throw error
  })
  if (!initial.isFile()) throw new Error('legacy single-layout ledger must be a regular file, not a link')
  const file = await open(path, 'r')
  try {
    const bytes = await file.readFile()
    const stat = await file.stat({ bigint: true })
    if (!sameSourceStat(initial, stat)) throw new Error('legacy single-layout ledger changed while reading')
    return { bytes, stat }
  } finally {
    await file.close()
  }
}

async function writeExclusive(path, data) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(data)
    await file.sync()
  } finally {
    await file.close()
  }
}

async function syncDirectory(path) {
  // Node cannot open directories for fsync on Windows. Every data file is
  // synced; directory entries get an additional sync where Node supports it.
  if (process.platform === 'win32') return
  const dir = await open(path, 'r')
  try {
    await dir.sync()
  } finally {
    await dir.close()
  }
}

async function verifyStaged(table, plan) {
  const expected = new Map(plan.map(row => [row.file, row.wrapped]))
  const entries = await readdir(table, { withFileTypes: true })
  if (entries.length !== expected.size) throw new Error('staged record count mismatch')
  for (const entry of entries) {
    if (!entry.isFile() || !expected.has(entry.name)) throw new Error('staged record set mismatch')
    const bytes = await readFile(join(table, entry.name))
    let value
    try {
      value = JSON.parse(UTF8.decode(bytes))
    } catch {
      throw new Error('staged record is not valid UTF-8 JSON')
    }
    if (!isDeepStrictEqual(value, expected.get(entry.name))) throw new Error('staged record content mismatch')
  }
}

/** Validate a user-selected root; only apply after the operator confirms it is offline. */
export async function migrateTaskLedger({ storageRoot, apply = false, offline = false } = {}) {
  if (typeof storageRoot !== 'string' || !isAbsolute(storageRoot)
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(storageRoot))) {
    throw new Error('--storage-root must be an explicit absolute local directory (drive-qualified on Windows)')
  }
  if (typeof apply !== 'boolean' || typeof offline !== 'boolean') throw new TypeError('apply and offline must be booleans')
  if (apply && !offline) throw new Error('--apply requires --offline: stop DSH and all other writers before migrating')
  const selected = await lstat(storageRoot)
  if (!selected.isDirectory()) throw new Error('--storage-root must be a directory, not a link')
  const root = await realpath(storageRoot)
  const source = join(root, `${TASK_LEDGER_DOMAIN}.json`)
  const target = join(root, TASK_LEDGER_DOMAIN)
  const lock = join(root, LOCK_NAME)
  const targetExists = 'migration target already exists; refusing to overwrite or merge it'
  const locked = 'an existing migration lock requires inspection before retrying; no automatic recovery is attempted'
  await verifyAbsent(target, targetExists)
  await verifyAbsent(lock, locked)
  const snapshot = await readSource(source)
  const plan = planMigration(snapshot.bytes)
  const records = plan.length
  if (!apply) return { mode: 'dry-run', records, source, target }

  // The lock stays even on error, so a second invocation cannot accidentally
  // publish over incomplete work. No migration path deletes any artifacts.
  try {
    await writeExclusive(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n')
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(locked)
    throw error
  }

  let recovery
  let published = false
  try {
    await verifyAbsent(target, targetExists)
    recovery = await mkdtemp(join(root, RECOVERY_PREFIX))
    const backup = join(recovery, `${TASK_LEDGER_DOMAIN}.json`)
    const journal = join(recovery, 'journal.json')
    const staging = join(recovery, 'staging')
    const table = join(staging, TABLE)
    await writeExclusive(backup, snapshot.bytes)
    if (!(await readFile(backup)).equals(snapshot.bytes)) throw new Error('backup content mismatch')
    await writeExclusive(journal, JSON.stringify({
      version: VERSION,
      phase: 'prepared',
      preparedAt: new Date().toISOString(),
      source, target, backup, lock, records,
      sourceSha256: createHash('sha256').update(snapshot.bytes).digest('hex'),
    }, null, 2) + '\n')
    await mkdir(staging, { mode: 0o700 })
    await mkdir(table, { mode: 0o700 })
    for (const row of plan) await writeExclusive(join(table, row.file), row.text)
    await verifyStaged(table, plan)
    await syncDirectory(table)
    await syncDirectory(staging)
    await syncDirectory(recovery)
    await syncDirectory(root)
    const latest = await readSource(source)
    if (!sameSourceStat(snapshot.stat, latest.stat) || !snapshot.bytes.equals(latest.bytes)) {
      throw new Error('legacy single-layout ledger changed after validation; not publishing')
    }
    await verifyAbsent(target, targetExists)
    // One same-filesystem rename publishes the full tree. On POSIX the
    // no-overwrite check relies on the supported offline, single-writer
    // contract (the lock excludes any other invocation of this CLI).
    await rename(staging, target)
    published = true
    await syncDirectory(root)
    await syncDirectory(recovery)
    await writeExclusive(join(recovery, 'applied.json'), JSON.stringify({
      mode: 'applied', appliedAt: new Date().toISOString(), records,
    }) + '\n')
    await syncDirectory(recovery)
    return { mode: 'applied', records, source, target, backup, journal, lock }
  } catch (error) {
    const state = published ? 'migration target was published, but final verification bookkeeping failed' : 'migration not published'
    throw new Error(`${state}; inspect the retained lock and recovery artifacts at ${recovery ?? root}: ${diagnostic(error)}`)
  }
}

async function main(args) {
  const { values, tokens } = parseArgs({
    args, tokens: true,
    options: {
      'storage-root': { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const names = tokens.map(token => token.name)
  if (new Set(names).size !== names.length) throw new Error('repeated migration options are not allowed')
  if (values.help) {
    process.stdout.write(usage + '\n')
    return
  }
  if (values.apply && values['dry-run']) throw new Error('--apply and --dry-run are mutually exclusive')
  const report = await migrateTaskLedger({
    storageRoot: values['storage-root'], apply: values.apply, offline: values.offline,
  })
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}

if (import.meta.main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`task-ledger migration: ${diagnostic(error)}\n`)
    process.exitCode = 1
  }
}
