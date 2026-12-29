#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { isSupportedHostVersion } from './host-versions.mjs'

const SELF = fileURLToPath(import.meta.url)
const HOST_PACKAGE = '@deepseek-ai/dsh'
const PACKAGE_NAME = 'dsh-auto-slim'
const BASE_BUNDLE = '@deepseek-ai/dsh-base'
const ENTRY_ID = 'auto-slim'
const PROFILE = 'smoke'
const TEMP_PREFIX = 'dsh-auto-slim-smoke-'
const CHILD_TIMEOUT_MS = 240_000
const FIBER_STATES = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING']
const ACTIVE = 2
const DEFAULT_HOST = process.env.DSH_HOST_ROOT?.trim() || 'F:/dsh'

function usage() {
  return [
    'Usage: node scripts/smoke-host.mjs [--host <dsh-install-root>] [--package <dir>] [--keep]',
    '',
    '  --host     installation root or @deepseek-ai/dsh package directory (default: $DSH_HOST_ROOT or F:/dsh)',
    '  --package  dsh-auto-slim package directory (default: current directory)',
    '  --keep     keep the isolated temp root and print its path',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { host: DEFAULT_HOST, packageDir: process.cwd(), keep: false }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--host') options.host = argv[++index]
    else if (argument === '--package') options.packageDir = argv[++index]
    else if (argument === '--keep') options.keep = true
    else if (argument === '--help' || argument === '-h') {
      process.stdout.write(usage() + '\n')
      process.exit(0)
    } else {
      throw new Error(`unknown argument ${JSON.stringify(argument)}\n${usage()}`)
    }
  }
  if (!options.host) throw new Error('--host needs a directory')
  if (!options.packageDir) throw new Error('--package needs a directory')
  return options
}

function readJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function hostManifestPath(hostRoot) {
  const installed = join(hostRoot, 'node_modules', HOST_PACKAGE, 'package.json')
  return existsSync(installed) ? installed : join(hostRoot, 'package.json')
}

export function readHost(hostRoot) {
  const manifestPath = hostManifestPath(hostRoot)
  const manifest = readJson(manifestPath, 'DSH host manifest')
  if (manifest?.name !== HOST_PACKAGE || !isSupportedHostVersion(manifest.version)) {
    throw new Error(`expected ${HOST_PACKAGE} at a supported version, found ${manifest?.name}@${manifest?.version} at ${manifestPath}`)
  }
  return manifest
}

function readPackage(packageDir) {
  const manifestPath = join(packageDir, 'package.json')
  const manifest = readJson(manifestPath, 'package manifest')
  if (manifest.name !== PACKAGE_NAME) {
    throw new Error(`expected package name ${JSON.stringify(PACKAGE_NAME)}, found ${JSON.stringify(manifest.name)} in ${manifestPath}`)
  }
  if (manifest.dsh?.bundle?.patch === undefined) {
    throw new Error(`${manifestPath} must declare dsh.bundle.patch so the host can load the package as a bundle`)
  }
  return manifest
}

function createSandbox(packageDir, packageName) {
  const root = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  try {
    const home = join(root, 'dsh-home')
    const agentsHome = join(root, 'agents-home')
    const workspace = join(root, 'workspace')
    const userHome = join(root, 'user-home')
    const temp = join(root, 'tmp')
    for (const directory of [home, agentsHome, workspace, userHome, temp]) {
      mkdirSync(directory, { recursive: true })
    }
    const profileDir = join(home, 'profiles', PROFILE)
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: `dsh-profile-${PROFILE}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [BASE_BUNDLE, packageName] } },
    }, undefined, 2) + '\n')
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
    symlinkSync(packageDir, join(profileDir, 'node_modules', packageName), process.platform === 'win32' ? 'junction' : 'dir')
    return { root, home, agentsHome, workspace, userHome, temp, resultPath: join(root, 'result.json') }
  } catch (error) {
    try {
      removeOwnTempRoot(root)
    } catch {
    }
    throw error
  }
}

function childEnvironment(sandbox) {
  const environment = {
    PATH: process.env.PATH ?? '',
    HOME: sandbox.userHome,
    USERPROFILE: sandbox.userHome,
    TMP: sandbox.temp,
    TEMP: sandbox.temp,
    TMPDIR: sandbox.temp,
    DSH_HOME: sandbox.home,
    DSH_AGENTS_HOME: sandbox.agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_SLIM_SMOKE_CHILD: '1',
    DSH_SLIM_SMOKE_RESULT: sandbox.resultPath,
    DSH_SLIM_SMOKE_RESTART: sandbox.restart ? '1' : '0',
    DSH_SLIM_SMOKE_PROFILE: PROFILE,
    DSH_SLIM_SMOKE_PACKAGE: PACKAGE_NAME,
  }
  if (process.platform === 'win32') {
    for (const name of ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'WINDIR']) {
      if (process.env[name] !== undefined) environment[name] = process.env[name]
    }
  } else if (process.env.LANG !== undefined) {
    environment.LANG = process.env.LANG
  }
  return environment
}

function runHostChild(hostRoot, sandbox) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [SELF, '--host', hostRoot], {
      cwd: sandbox.workspace,
      env: childEnvironment(sandbox),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const collect = (current, chunk) => (current + chunk).slice(-32_000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout = collect(stdout, chunk) })
    child.stderr.on('data', chunk => { stderr = collect(stderr, chunk) })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, CHILD_TIMEOUT_MS)
    child.once('error', (error) => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal, timedOut, stdout, stderr })
    })
  })
}

function removeOwnTempRoot(root) {
  const parent = resolve(tmpdir())
  const absolute = resolve(root)
  if (dirname(absolute) !== parent || !basename(absolute).startsWith(TEMP_PREFIX)) {
    throw new Error(`refusing to remove unexpected temp path ${absolute}`)
  }
  if (!existsSync(absolute)) return
  const info = lstatSync(absolute)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`refusing to remove non-directory temp path ${absolute}`)
  }
  rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

async function runParent(options) {
  const hostRoot = resolve(options.host)
  const packageDir = resolve(options.packageDir)
  const host = readHost(hostRoot)
  const packageManifest = readPackage(packageDir)
  const sandbox = createSandbox(packageDir, packageManifest.name)
  let result
  let child
  let failure
  let tempRoot = options.keep ? sandbox.root : 'removed'
  try {
    child = await runHostChild(hostRoot, sandbox)
    if (existsSync(sandbox.resultPath)) {
      result = JSON.parse(readFileSync(sandbox.resultPath, 'utf8'))
    }
    if (child.code === 0 && !child.timedOut && result?.pass) {
      const restart = { ...sandbox, resultPath: join(sandbox.root, 'restart.json'), restart: true }
      const next = await runHostChild(hostRoot, restart)
      if (next.stderr) process.stderr.write(next.stderr)
      result.restart = existsSync(restart.resultPath) ? JSON.parse(readFileSync(restart.resultPath, 'utf8')) : null
      result.pass = next.code === 0 && !next.timedOut && result.restart?.pass === true
    }
  } catch (error) {
    failure = error
  } finally {
    if (!options.keep) {
      try {
        removeOwnTempRoot(sandbox.root)
      } catch (error) {
        tempRoot = `cleanup failed: ${sandbox.root}`
        process.stderr.write(`smoke: could not remove temp root ${sandbox.root}: ${String(error)}\n`)
      }
    }
  }

  if (child?.stdout) process.stdout.write(child.stdout)
  if (child?.stderr) process.stderr.write(child.stderr)
  if (failure !== undefined) {
    process.stderr.write(`smoke: child run failed: ${failure instanceof Error ? failure.message : String(failure)}\n`)
  }

  const reason = child === undefined ? 'child did not start'
    : child.timedOut ? 'child timed out before writing a result' : 'child produced no result'
  const checks = result !== null && typeof result === 'object' ? result : failedResult(failure ?? new Error(reason))
  const pass = failure === undefined && !child.timedOut && child.code === 0 && checks.pass === true
  const report = {
    host: { root: hostRoot, package: `${host.name}@${host.version}` },
    package: { dir: packageDir, name: packageManifest.name, version: packageManifest.version },
    profile: PROFILE,
    bundles: [BASE_BUNDLE, packageManifest.name],
    isolation: { tempRoot },
    child: child === undefined ? null : { code: child.code, signal: child.signal, timedOut: child.timedOut },
    childError: failure === undefined ? null : (failure instanceof Error ? failure.message : String(failure)),
    checks,
    pass,
  }
  process.stdout.write(JSON.stringify(report, undefined, 2) + '\n')
  if (!pass) {
    process.stderr.write('smoke: FAILED — host load, simulated lifecycle, config update, spawn isolation, Auto effort, council, PTC child surface, collaboration, delegation entry, file coordination, route, or task ledger probe did not pass\n')
    process.exitCode = 1
  } else {
    process.stdout.write('smoke: PASS — host ACTIVE, simulated lifecycle, config update, spawn isolation, Auto effort, council, PTC child surface, collaboration, delegation entry, file coordination, route, and task ledger probe matched\n')
  }
}

function writeResult(resultPath, value) {
  writeFileSync(resultPath, JSON.stringify(value, undefined, 2) + '\n')
}

function inspectLoaded(ctx, packageName) {
  const matches = [...ctx.loader.entries()].filter(entry => entry.options.id === ENTRY_ID)
  const entry = matches.length === 1 ? matches[0] : undefined
  const fiber = entry?.fiber
  const namespace = entry?.moduleNamespace
  const inject = fiber === undefined ? [] : Object.keys(fiber.inject ?? {})
  const missingServices = fiber === undefined ? [] : inject.filter(name => ctx.get(name) === undefined)
  const state = fiber?.state
  const pass = matches.length === 1
    && entry.options.name === packageName
    && namespace?.name === ENTRY_ID
    && typeof namespace?.apply === 'function'
    && state === ACTIVE
    && missingServices.length === 0
  return {
    pass,
    entry: {
      id: entry?.id ?? null,
      name: entry?.options.name ?? null,
      fiberState: FIBER_STATES[state] ?? null,
      inject,
      missingServices,
    },
  }
}

function broadcastSubagentEvent(ctx, carrier, name, info) {
  for (const callback of ctx.events.dispatch('emit', [carrier, name, info])) {
    try {
      void Promise.resolve(callback(info)).catch((error) => {
        ctx.logger.warn(`smoke: simulated ${name} listener rejected: ${String(error)}`)
      })
    } catch (error) {
      ctx.logger.warn(`smoke: simulated ${name} listener threw: ${String(error)}`)
    }
  }
}

async function probeEvidence(ctx, scopeTarget) {
  const base = {
    runId: 'smoke-simulated-run-1',
    provider: 'in-process',
    parentSessionId: 'smoke-parent-session',
    id: 'smoke-child-session',
    local: true,
  }
  const expectedStart = {
    event: 'subagent/start',
    runId: base.runId,
    parentSessionId: base.parentSessionId,
    childId: base.id,
    provider: base.provider,
    local: base.local,
  }
  const expected = [expectedStart, { ...expectedStart, event: 'subagent/end', stopReason: 'completed' }]
  const secrets = [
    'SMOKE_PROMPT_SECRET',
    'SMOKE_LABEL_SECRET',
    'SMOKE_SCHEMA_SECRET',
    'SMOKE_TOOL_SECRET',
    'SMOKE_REPLY_SECRET',
    'SMOKE_DIAGNOSTIC_SECRET',
    'SMOKE_ERROR_SECRET',
    'SMOKE_API_KEY_SECRET',
  ]
  const records = []
  const offEvidence = ctx.on('auto-slim/evidence', (record) => { records.push(record) })
  try {
    if (ctx.subagents === undefined) {
      return { pass: false, simulated: true, error: 'host composition has no subagents service', records }
    }
    const carrier = scopeTarget(ctx.subagents, undefined)
    broadcastSubagentEvent(ctx, carrier, 'subagent/start', {
      ...base,
      prompt: [{ type: 'text', text: 'SMOKE_PROMPT_SECRET' }],
      label: 'SMOKE_LABEL_SECRET',
      outputSchema: { type: 'object', properties: { secret: { const: 'SMOKE_SCHEMA_SECRET' } } },
      tools: ['SMOKE_TOOL_SECRET'],
    })
    broadcastSubagentEvent(ctx, carrier, 'subagent/end', {
      ...base,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'SMOKE_REPLY_SECRET' }],
      diagnostic: 'SMOKE_DIAGNOSTIC_SECRET',
      error: { message: 'SMOKE_ERROR_SECRET' },
      apiKey: 'SMOKE_API_KEY_SECRET',
    })
    await new Promise(resolveTimer => setTimeout(resolveTimer, 0))
  } finally {
    offEvidence()
  }
  const serialized = JSON.stringify(records)
  const leakedSecrets = secrets.filter(secret => serialized.includes(secret))
  const checks = {
    exactlyTwoRecords: records.length === 2,
    exactStartRecord: isDeepStrictEqual(records[0], expected[0]),
    exactEndRecord: isDeepStrictEqual(records[1], expected[1]),
    noSecretFields: leakedSecrets.length === 0,
  }
  return {
    pass: Object.values(checks).every(Boolean),
    simulated: true,
    note: 'Simulated subagent lifecycle through the host carrier; no real subagent was started.',
    checks,
    records,
    leakedSecrets,
  }
}

function failedResult(error) {
  return {
    entry: { id: null, name: null, fiberState: null, inject: [], missingServices: [] },
    evidenceProbe: { pass: false },
    configProbe: { pass: false },
    spawnProbe: { pass: false },
    autoProbe: { pass: false },
    councilProbe: { pass: false },
    ptcProbe: { pass: false },
    collaborationProbe: { pass: false },
    delegationEntryProbe: { pass: false },
    fileConflictProbe: { pass: false },
    routeProbe: null,
    ledgerProbe: { pass: false },
    pass: false,
    error: error instanceof Error ? error.message : String(error),
  }
}

async function runChild(hostRoot) {
  const resultPath = process.env.DSH_SLIM_SMOKE_RESULT
  const profile = process.env.DSH_SLIM_SMOKE_PROFILE
  const packageName = process.env.DSH_SLIM_SMOKE_PACKAGE
  if (!resultPath || !profile || !packageName) throw new Error('smoke child is missing its launch markers')
  let shutdown
  let result
  try {
    const manifestPath = hostManifestPath(resolve(hostRoot))
    const hostRequire = createRequire(manifestPath)
    const { runProfile } = await import(pathToFileURL(hostRequire.resolve(`${HOST_PACKAGE}/profile-boot`)).href)
    const { createLaunchEnvironmentSnapshot } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-launch-environment')).href)
    const { scopeTarget } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-scope')).href)
    const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }])
    const booted = await runProfile({ environment, profile, patchFiles: [], args: [] })
    shutdown = booted.shutdown
    const loaded = inspectLoaded(booted.ctx, packageName)
    const { probeConfig, probePresets } = await import('./probe-config.mjs')
    if (process.env.DSH_SLIM_SMOKE_RESTART === '1') {
      writeResult(resultPath, await probePresets(booted.ctx, true))
      await shutdown.shutdown(0)
      return
    }
    const evidenceProbe = await probeEvidence(booted.ctx, scopeTarget)
    const configProbe = await probeConfig(booted.ctx, hostRequire)
    const { probeCouncil } = await import('./probe-council.mjs')
    const councilProbe = await probeCouncil(booted.ctx, hostRequire)
    const { probePtc } = await import('./probe-ptc.mjs')
    const ptcProbe = await probePtc(booted.ctx, hostRequire)
    const { probeCollaboration } = await import('./probe-collaboration.mjs')
    const collaborationProbe = await probeCollaboration(booted.ctx, hostRequire)
    const { probeDelegationEntry } = await import('./probe-delegation-entry.mjs')
    const delegationEntryProbe = await probeDelegationEntry(booted.ctx, hostRequire)
    const { probeFileConflict } = await import('./probe-file-conflict.mjs')
    const fileConflictProbe = await probeFileConflict(booted.ctx, hostRequire)
    const { probeRoute } = await import('./probe-route.mjs')
    const routeProbe = loaded.pass ? await probeRoute(booted.ctx, hostRequire) : null
    // Run after the write probes: reattach can quarantine managed writers.
    const { probeSpawn } = await import('./probe-spawn.mjs')
    const spawnProbe = await probeSpawn(booted.ctx, hostRequire)
    // Keep Auto's persistent-storage check in the verified post-reattach phase.
    const { probeAuto } = await import('./probe-auto.mjs')
    const autoProbe = await probeAuto(booted.ctx, hostRequire)
    const { probeLedger } = await import('./probe-ledger.mjs')
    const ledgerProbe = await probeLedger(booted.ctx, hostRequire)
    result = {
      entry: loaded.entry,
      evidenceProbe,
      configProbe,
      spawnProbe,
      autoProbe,
      councilProbe,
      ptcProbe,
      collaborationProbe,
      delegationEntryProbe,
      fileConflictProbe,
      routeProbe,
      ledgerProbe,
      pass: loaded.pass && evidenceProbe.pass && configProbe.pass && spawnProbe.pass
        && autoProbe.pass && councilProbe.pass && ptcProbe.pass && collaborationProbe.pass
        && delegationEntryProbe.pass && fileConflictProbe.pass && routeProbe?.pass === true && ledgerProbe.pass,
    }
    if (result.pass) {
      try {
        result.presets = await probePresets(booted.ctx, false)
      } catch (error) {
        result.presets = { pass: false, error: String(error.stack ?? error) }
        result.pass = false
      }
    }
  } catch (error) {
    result = failedResult(error)
  }
  writeResult(resultPath, result)
  process.exitCode = result.pass ? 0 : 1
  if (shutdown !== undefined) {
    try {
      await shutdown.shutdown(result.pass ? 0 : 1)
    } catch {
    }
  }
}

if (import.meta.main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {
  const options = parseArgs(process.argv.slice(2))
  if (process.env.DSH_SLIM_SMOKE_CHILD === '1') await runChild(options.host)
  else await runParent(options)
}
