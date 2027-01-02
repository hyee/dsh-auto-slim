import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as indexEntry from '../index.js'
import { defaultConfig } from '../lib/normalize-config.js'
import { PIPELINE_PREVIOUS_RESULT_LIMIT } from '../lib/runtime-contract.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const RUN_HOST_TEST = join(ROOT, 'scripts', 'run-host-test.mjs')

function importSpecifiers(source) {
  const patterns = [
    /^\s*import\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/gm,
    /^\s*export\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  return patterns.flatMap(pattern => [...source.matchAll(pattern)].map(match => match[1]))
}

function normalizeEntryPath(value) {
  return typeof value === 'string' ? value.replace(/^\.\//, '') : value
}

const HOST_CONFIG_FIELDS = [
  'enabled',
  'slimAutoRead',
  'slimAutoReadMaxRequests',
  'slimAutoReadMaxReadLines',
  'slimAutoReadMaxOutputBytes',
  'slimAutoReadAlignReadLimit',
  'slimAutoReadSpill',
  'specialistsFirst',
  'delegationStrategy',
  'activeScheme',
  'schemes',
  'externalToolPolicies',
  'mainEffort',
  'auto',
  'council',
]

const STUB_STATE_KEY = '__dshAutoSlimPackageTestStubs'

const stubState = {
  events: [],
  calls: {},
  failOn: undefined,
  registry: null,
  dispatcher: null,
  usageTracker: null,
  progress: null,
  progressRejects: false,
  sessions: null,
  council: null,
  ledger: null,
  entryEvidence: null,
  isInternalSelection: null,
  defineTool: function defineTool(...args) {
    return { name: 'stub-tool', args }
  },
  detectConflicts: null,
  conflicts: [],
}
globalThis[STUB_STATE_KEY] = stubState

function resetStubState() {
  stubState.events.length = 0
  stubState.calls = {}
  stubState.failOn = undefined
  stubState.registry = null
  stubState.dispatcher = null
  stubState.usageTracker = null
  stubState.progress = null
  stubState.progressRejects = false
  stubState.sessions = null
  stubState.council = null
  stubState.ledger = null
  stubState.entryEvidence = null
  stubState.conflicts = []
}

const SCHEMA_STUB = `
const makeNode = (kind, payload) => {
  const node = { kind, payload, calls: [] }
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop === 'then') return target[prop]
      if (prop in target) return target[prop]
      return (...args) => {
        target.calls.push([prop, ...args])
        if (prop === 'volatile') target.volatileFlag = true
        if (prop === 'default') target.defaultValue = args[0]
        return proxy
      }
    },
  })
  return proxy
}
const z = new Proxy({}, {
  get(_target, prop) {
    if (typeof prop === 'symbol' || prop === 'then') return undefined
    return (...args) => makeNode(String(prop), args[0])
  },
})
export default z
`

const TOOLS_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export const defineTool = state.defineTool
`

const TASK_REGISTRY_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createTaskRegistry(ctx) {
  state.events.push('createTaskRegistry')
  state.calls.createTaskRegistry = { ctx }
  if (state.failOn === 'createTaskRegistry') throw new Error('createTaskRegistry failed')
  const registry = {
    releaseDetachedWriters() { registry.released = true },
    dispose() {
      state.events.push('registry.dispose')
      if (state.failOn === 'registry.dispose') throw new Error('registry.dispose failed')
    },
  }
  state.registry = registry
  return registry
}
`

const TASK_LEDGER_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createTaskLedger(ctx, options) {
  state.events.push('createTaskLedger')
  state.calls.createTaskLedger = { ctx, options }
  if (state.failOn === 'createTaskLedger') throw new Error('createTaskLedger failed')
  const ledger = {
    mode: 'persistent',
    degraded: false,
    async close() {
      state.events.push('ledger.close')
      if (state.failOn === 'ledger.close') throw new Error('ledger.close failed')
      if (state.ledger === ledger) state.ledger = null
    },
  }
  state.ledger = ledger
  return ledger
}
export function getTaskLedger(ctx) {
  return state.ledger ?? undefined
}
state.getTaskLedger = getTaskLedger
`

const DISPATCHER_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createDispatcher(ctx, store, registry, options) {
  state.events.push('createDispatcher')
  state.calls.createDispatcher = { ctx, store, registry, options }
  if (state.failOn === 'createDispatcher') throw new Error('createDispatcher failed')
  const dispatcher = {
    recovered: [],
    takeReloadHandoffs() { return [] },
    async recoverReloaded(handoff) { dispatcher.recovered.push(handoff); return { status: 'accepted' } },
    dispose() {
      return Promise.resolve().then(() => {
        state.events.push('dispatcher.dispose')
        if (state.failOn === 'dispatcher.dispose') throw new Error('dispatcher.dispose failed')
      })
    },
  }
  state.dispatcher = dispatcher
  return dispatcher
}
`

const COMPATIBILITY_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function detectConflicts(ctx, toolNames = []) {
  state.events.push('detectConflicts')
  state.calls.detectConflicts = { ctx, toolNames }
  return state.conflicts
}
state.detectConflicts = detectConflicts
`

const ORCHESTRATOR_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function mountOrchestrator(ctx, store, deps) {
  state.events.push('mountOrchestrator')
  const mount = { ctx, store, deps }
  state.calls.mountOrchestrator = mount
  if (state.failOn === 'mountOrchestrator') throw new Error('mountOrchestrator failed')
  return function unmountOrchestrator() {
    state.events.push('unmount')
    const once = mount.onUnmount
    mount.onUnmount = undefined
    once?.()
    if (state.failOn === 'unmount') throw new Error('unmount failed')
  }
}
`

const MAIN_EFFORT_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function mountMainEffort(ctx, store, options) {
  state.events.push('mountMainEffort')
  state.calls.mountMainEffort = { ctx, store, options }
  if (state.failOn === 'mountMainEffort') throw new Error('mountMainEffort failed')
  return function disposeMainEffort() {
    state.events.push('disposeMainEffort')
    if (state.failOn === 'disposeMainEffort') throw new Error('disposeMainEffort failed')
  }
}
`

const USAGE_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createUsageTracker(ctx, options) {
  state.events.push('createUsageTracker')
  state.calls.createUsageTracker = { ctx, options }
  if (state.failOn === 'createUsageTracker') throw new Error('createUsageTracker failed')
  const tracker = {
    onJudge(info) {
      state.events.push('usage.onJudge')
      state.calls.onJudge = info
    },
    onRole(info) {
      state.events.push('usage.onRole')
      state.calls.onRole = info
    },
    report(sessionId, options) {
      state.events.push('usage.report')
      state.calls.report = { sessionId, options }
      if (state.failOn === 'usage.report') throw new Error('usage.report failed')
      return state.usageReport ?? { totals: { totalTokens: 0 } }
    },
    dispose() {
      state.events.push('tracker.dispose')
      if (state.failOn === 'tracker.dispose') throw new Error('tracker.dispose failed')
    },
  }
  state.usageTracker = tracker
  return tracker
}
`

const PROGRESS_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
const trackers = new WeakMap()
export function createProgressTracker(ctx, options) {
  state.events.push('createProgressTracker')
  state.calls.createProgressTracker = { ctx, options }
  if (state.failOn === 'createProgressTracker') throw new Error('createProgressTracker failed')
  const tracker = {
    onProgress(event) {
      state.events.push('progress.onProgress')
      state.calls.progressProgressEvent = event
      if (state.failOn === 'progress.onProgress') throw new Error('progress.onProgress failed')
      if (state.progressRejects === true) return Promise.reject(new Error('progress.onProgress rejected'))
      return undefined
    },
    onLedgerEvent(event) {
      state.events.push('progress.onLedgerEvent')
      state.calls.progressLedgerEvent = event
      if (state.failOn === 'progress.onLedgerEvent') throw new Error('progress.onLedgerEvent failed')
      if (state.progressRejects === true) return Promise.reject(new Error('progress.onLedgerEvent rejected'))
      return undefined
    },
    onMessageProgress(event) {
      state.events.push('progress.onMessageProgress')
      state.calls.progressMessageEvent = event
      if (state.failOn === 'progress.onMessageProgress') throw new Error('progress.onMessageProgress failed')
      if (state.progressRejects === true) return Promise.reject(new Error('progress.onMessageProgress rejected'))
      return undefined
    },
    snapshot(sessionId) {
      state.calls.progressSnapshot = sessionId
      return { sessionId, items: [] }
    },
    dispose() {
      if (trackers.get(ctx) === tracker) trackers.delete(ctx)
      state.events.push('progress.dispose')
      if (state.failOn === 'progress.dispose') throw new Error('progress.dispose failed')
    },
  }
  trackers.set(ctx, tracker)
  state.progress = tracker
  return tracker
}
export function getProgressTracker(ctx) {
  return trackers.get(ctx)
}
state.getProgressTracker = getProgressTracker
`

const PROGRESS_API_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function mountProgressApi(connection, progress) {
  state.events.push('mountProgressApi')
  state.calls.mountProgressApi = { connection, progress }
  if (state.failOn === 'mountProgressApi') throw new Error('mountProgressApi failed')
  return function disposeProgressApi() {
    state.events.push('progressApi.dispose')
    if (state.failOn === 'progressApi.dispose') throw new Error('progressApi.dispose failed')
  }
}
`

const COUNCIL_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createCouncil(ctx, store, registry, options) {
  state.events.push('createCouncil')
  state.calls.createCouncil = { ctx, store, registry, options }
  if (state.failOn === 'createCouncil') throw new Error('createCouncil failed')
  const council = {
    execute() {
      state.events.push('council.execute')
      return Promise.resolve({ status: 'completed' })
    },
    dispose() {
      state.events.push('council.dispose')
      if (state.failOn === 'council.dispose') throw new Error('council.dispose failed')
    },
  }
  state.council = council
  return council
}
export function isInternalSelection(value) {
  return state.internalSelection === value
}
state.isInternalSelection = isInternalSelection
`

const SESSION_SETTINGS_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createSessionSettings(store) {
  state.events.push('createSessionSettings')
  state.calls.createSessionSettings = { store }
  if (state.failOn === 'createSessionSettings') throw new Error('createSessionSettings failed')
  const sessions = {
    store,
    effectiveConfig(sessionId) {
      state.events.push('sessions.effectiveConfig')
      state.calls.effectiveConfig = { sessionId }
      return store.current()
    },
    disposeSessions() {
      state.events.push('sessions.disposeSessions')
      if (state.failOn === 'sessions.disposeSessions') throw new Error('sessions.disposeSessions failed')
    },
  }
  state.sessions = sessions
  return sessions
}
export function mountSessionApi(connection, sessions) {
  state.events.push('mountSessionApi')
  state.calls.mountSessionApi = { connection, sessions }
  if (state.failOn === 'mountSessionApi') throw new Error('mountSessionApi failed')
  return function disposeSessionApi() {
    state.events.push('sessionApi.dispose')
    if (state.failOn === 'sessionApi.dispose') throw new Error('sessionApi.dispose failed')
  }
}
`

const ENTRY_EVIDENCE_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createEntryEvidence(ctx, options) {
  state.calls.createEntryEvidence = { ctx, options }
  if (state.failOn === 'createEntryEvidence') throw new Error('createEntryEvidence failed')
  const observer = {
    entered() { return false },
    noteSurface() { return false },
    snapshot() { return { active: true } },
    dispose() {
      state.calls.entryEvidenceDisposed = (state.calls.entryEvidenceDisposed ?? 0) + 1
      if (state.failOn === 'entryEvidence.dispose') throw new Error('entryEvidence.dispose failed')
    },
  }
  state.entryEvidence = observer
  return observer
}
`

const SLIM_AUTO_READ_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createSlimAutoReadTool(options) {
  state.calls.createSlimAutoReadTool = options
  return { name: 'slim_auto_read', args: [{ name: 'slim_auto_read', ...options }] }
}
`

const STUB_URLS = new Map(Object.entries({
  '@deepseek-ai/schemastery': SCHEMA_STUB,
  '@deepseek-ai/dsh-tools': TOOLS_STUB,
  './slim-auto-read.js': SLIM_AUTO_READ_STUB,
  './task-registry.js': TASK_REGISTRY_STUB,
  './task-ledger.js': TASK_LEDGER_STUB,
  './dispatcher.js': DISPATCHER_STUB,
  './compatibility.js': COMPATIBILITY_STUB,
  './orchestrator.js': ORCHESTRATOR_STUB,
  './main-effort.js': MAIN_EFFORT_STUB,
  './usage.js': USAGE_STUB,
  './council.js': COUNCIL_STUB,
  './session-settings.js': SESSION_SETTINGS_STUB,
  './progress.js': PROGRESS_STUB,
  './progress-api.js': PROGRESS_API_STUB,
  './entry-evidence.js': ENTRY_EVIDENCE_STUB,
}).map(([specifier, source]) => [specifier, 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')]))

let hostEntryPromise
function loadHostEntry() {
  if (hostEntryPromise === undefined) {
    hostEntryPromise = (async () => {
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          const stubUrl = STUB_URLS.get(specifier)
          const fromHostEntry = (context.parentURL ?? '').endsWith('/lib/host-entry.js')
          if (stubUrl !== undefined && (!specifier.startsWith('.') || fromHostEntry)) {
            return { url: stubUrl, shortCircuit: true }
          }
          return nextResolve(specifier, context)
        },
      })
      try {
        return await import('dsh-auto-slim')
      } finally {
        hooks.deregister()
      }
    })()
  }
  return hostEntryPromise
}

function findLocalSchemastery() {
  try {
    return import.meta.resolve('@deepseek-ai/schemastery')
  } catch {
  }
  for (const host of [process.env.DSH_HOST_ROOT, 'F:/dsh']) {
    if (typeof host !== 'string' || host.trim() === '') continue
    const file = join(host, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')
    if (existsSync(file)) return pathToFileURL(file).href
  }
  return undefined
}

const LOCAL_SCHEMASTERY_URL = findLocalSchemastery()

let realSettingsSchemaPromise
function loadRealSettingsSchema() {
  if (realSettingsSchemaPromise === undefined) {
    realSettingsSchemaPromise = (async () => {
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@deepseek-ai/schemastery') {
            return { url: LOCAL_SCHEMASTERY_URL, shortCircuit: true }
          }
          return nextResolve(specifier, context)
        },
      })
      try {
        return await import(new URL('../lib/settings-schema.js?real-schemastery', import.meta.url).href)
      } finally {
        hooks.deregister()
      }
    })()
  }
  return realSettingsSchemaPromise
}

function createEntryContext() {
  const listeners = new Map()
  const injected = []
  const configureCalls = []
  const evidence = []
  let evidenceFailure = false
  let evidenceRejects = false
  let rootEffects = 0
  const controller = new AbortController()
  const fiber = { marker: 'plugin-fiber', signal: controller.signal, abort: () => controller.abort(),
    tasks: [], task(callback) { const work = callback(); this.tasks.push(work); return work },
  }
  const registeredTools = new Set()
  const toolRegistrations = []
  const toolDisposals = []
  const tools = {
    async execute() {
      throw new Error('unexpected tools.execute in host-entry lifecycle test')
    },
    register(tool) {
      if (registeredTools.has(tool)) throw new Error('tool already registered')
      registeredTools.add(tool)
      toolRegistrations.push(tool)
      return () => {
        if (registeredTools.delete(tool)) toolDisposals.push(tool)
      }
    },
  }
  const ctx = {
    fiber,
    tools,
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    emit(name, record) {
      if (evidenceFailure) throw new Error('evidence consumer failed')
      evidence.push({ name, record })
      if (evidenceRejects) return Promise.reject(new Error('evidence consumer rejected'))
    },
    inject(deps, callback) {
      injected.push({ deps, callback })
      return () => {}
    },
    effect() {
      rootEffects += 1
      throw new Error('host apply must not register an extra root effect')
    },
  }
  return {
    ctx,
    fiber,
    listeners,
    injected,
    configureCalls,
    evidence,
    tools,
    toolRegistrations,
    toolDisposals,
    activeTools: () => [...registeredTools],
    fire(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    setEvidenceFailure(value) {
      evidenceFailure = value
    },
    setEvidenceRejects(value) {
      evidenceRejects = value
    },
    rootEffects: () => rootEffects,
    installSettingsChild() {
      const effects = []
      const child = {
        effect(setup) {
          const cleanup = setup()
          effects.push(cleanup)
          return cleanup
        },
        settings: {
          configure(options, owner) {
            configureCalls.push({ options, owner })
            return () => {}
          },
        },
      }
      injected.find(entry => entry.deps.includes('settings')).callback(child)
      return effects
    },
    installConnectionChild() {
      const effects = []
      const routes = []
      let disposedRoutes = 0
      const connection = {
        fetch: {
          register(registered) {
            routes.push(registered)
            return () => { disposedRoutes += 1 }
          },
        },
      }
      const child = {
        effect(setup) {
          const cleanup = setup()
          effects.push(cleanup)
          return cleanup
        },
        connection,
      }
      injected.find(entry => entry.deps.includes('connection')).callback(child)
      return { route: routes[0], routes, effects, disposedRoutes: () => disposedRoutes, connection }
    },
  }
}

function runHostGate({ args = [], hostRoot } = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() !== 'dsh_host_root') env[key] = value
  }
  if (hostRoot !== undefined) env.DSH_HOST_ROOT = hostRoot
  return spawnSync(process.execPath, [RUN_HOST_TEST, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  })
}

test('publishes only runtime files and keeps private, host engine, MIT license and NOTICE', () => {
  assert.equal(manifest.private, true)
  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i)
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.engines?.dsh, '>=0.3.0-0 <0.7.0-0')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')

  const files = manifest.files
  assert.equal(Array.isArray(files), true)
  for (const required of ['index.js', 'client.js', 'lib/', 'cordis.patch.yml', 'LICENSE', 'NOTICE']) {
    assert.equal(files.includes(required), true, `files must include ${required}`)
  }
  for (const entry of files) {
    assert.equal(/^(?:upstream|test|scripts)\/?/.test(entry), false, `files must not include ${entry}`)
    assert.equal(existsSync(join(ROOT, entry)), true, `files entry must exist: ${entry}`)
  }
  assert.equal(existsSync(join(ROOT, 'LICENSE')), true)
  assert.equal(existsSync(join(ROOT, 'NOTICE')), true)
})

test('README offline install commands use the package name and explain the version placeholder', () => {
  const label = `\`${manifest.name}\``
  const install = `dsh plugin --profile <profile> add ./${manifest.name}-<version>.tgz`
  for (const file of ['README.md', 'README_en.md']) {
    const doc = readFileSync(join(ROOT, file), 'utf8')
    assert.ok(doc.split(/\r?\n/).includes(install), `${file} must show ${install}`)
    assert.match(doc, /^npm pack --offline --ignore-scripts\r?\n# .*<version>/m, file)
    assert.ok(doc.includes(label), `${file} must identify ${label}`)
  }
})

test('package root and client export resolve to their files and host peers stay peer-only', () => {
  assert.equal(normalizeEntryPath(manifest.main), 'lib/host-entry.js')
  assert.equal(manifest.exports?.['.'], './lib/host-entry.js')
  assert.equal(manifest.exports?.['./client'], './client.js')
  assert.equal(existsSync(join(ROOT, 'lib', 'host-entry.js')), true)

  for (const peer of ['@deepseek-ai/schemastery', '@deepseek-ai/dsh-tools']) {
    const range = manifest.peerDependencies?.[peer]
    assert.equal(typeof range, 'string', `${peer} must be declared as a host peer`)
    assert.notEqual(range.trim(), '')
    assert.equal(manifest.dependencies?.[peer], undefined, `${peer} must not be a runtime dependency`)
  }
})

test('declares dsh-scope as an optional host peer', () => {
  assert.equal(manifest.peerDependencies?.['@deepseek-ai/dsh-scope'], '*')
  assert.equal(manifest.peerDependenciesMeta?.['@deepseek-ai/dsh-scope']?.optional, true)
  assert.equal(manifest.dependencies?.['@deepseek-ai/dsh-scope'], undefined)
})

test('client half declares its web module dependencies and ships client.js', () => {
  assert.equal(manifest.files.includes('client.js'), true)
  assert.equal(manifest.exports?.['./client'], './client.js')
  assert.deepEqual(manifest.dsh?.client, {
    platform: 'web',
    inject: [
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-api-remotes',
      '@deepseek-ai/dsh-client-ui-model-selection',
    ],
  })
})

test('host entry exports Config, required inject services and the index runtime surface', async () => {
  const hostEntry = await loadHostEntry()
  assert.equal(hostEntry.name, indexEntry.name)
  assert.equal(hostEntry.getConfigStore, indexEntry.getConfigStore)
  assert.equal(hostEntry.selectRoute, indexEntry.selectRoute)
  assert.equal(typeof hostEntry.getUsageTracker, 'function')
  assert.equal(typeof hostEntry.getProgressTracker, 'function')
  assert.equal(hostEntry.getProgressTracker, stubState.getProgressTracker)
  assert.equal(typeof hostEntry.getSessionSettings, 'function')
  assert.equal(typeof hostEntry.getTaskLedger, 'function')
  assert.equal(hostEntry.getTaskLedger, stubState.getTaskLedger)
  assert.equal(typeof hostEntry.apply, 'function')
  assert.notEqual(hostEntry.apply, indexEntry.apply)
  assert.deepEqual(hostEntry.inject, ['llm', 'subagents', 'tools'])

  assert.equal(hostEntry.Config.kind, 'object')
  const fields = hostEntry.Config.payload
  for (const field of HOST_CONFIG_FIELDS) {
    assert.equal(Object.hasOwn(fields, field), true, `Config must declare ${field}`)
    assert.equal(fields[field].volatileFlag, true, `${field} must be volatile`)
  }
  assert.equal(fields.enabled.defaultValue, true)
  assert.equal(fields.slimAutoRead.defaultValue, true)
  const slimRequestsCalls = Object.fromEntries(fields.slimAutoReadMaxRequests.calls)
  assert.equal(fields.slimAutoReadMaxRequests.kind, 'number')
  assert.equal(slimRequestsCalls.step, 1)
  assert.equal(slimRequestsCalls.min, 1)
  assert.equal(slimRequestsCalls.max, 8)
  assert.equal(fields.slimAutoReadMaxRequests.defaultValue, 4)
  const slimLinesCalls = Object.fromEntries(fields.slimAutoReadMaxReadLines.calls)
  assert.equal(fields.slimAutoReadMaxReadLines.kind, 'number')
  assert.equal(slimLinesCalls.step, 1)
  assert.equal(slimLinesCalls.min, 1)
  assert.equal(slimLinesCalls.max, 500)
  assert.equal(fields.slimAutoReadMaxReadLines.defaultValue, 80)
  const slimOutputCalls = Object.fromEntries(fields.slimAutoReadMaxOutputBytes.calls)
  assert.equal(fields.slimAutoReadMaxOutputBytes.kind, 'number')
  assert.equal(slimOutputCalls.step, 1)
  assert.equal(slimOutputCalls.min, 1024)
  assert.equal(slimOutputCalls.max, 65536)
  assert.equal(fields.slimAutoReadMaxOutputBytes.defaultValue, 8192)
  assert.equal(fields.slimAutoReadAlignReadLimit.kind, 'boolean')
  assert.equal(fields.slimAutoReadAlignReadLimit.defaultValue, true)
  assert.equal(fields.slimAutoReadSpill.kind, 'boolean')
  assert.equal(fields.slimAutoReadSpill.defaultValue, false)
  assert.equal(fields.specialistsFirst.defaultValue, true)
  assert.equal(fields.delegationStrategy.defaultValue, 'balanced')
  assert.deepEqual(fields.delegationStrategy.payload.map(node => node.payload), ['conservative', 'balanced', 'aggressive'])
  assert.equal(fields.activeScheme.defaultValue, 'default')
  const { id, name, specialists } = defaultConfig().schemes[0]
  assert.deepEqual(fields.schemes.defaultValue, [{ id, name, specialists }], 'schema must leave inherited work fields absent')
  const defaultSpecialists = fields.schemes.defaultValue[0].specialists
  assert.equal(Object.hasOwn(defaultSpecialists, 'librarian'), true)
  assert.deepEqual(defaultSpecialists.librarian, {
    enabled: true,
    model: 'inherit',
    effort: 'default',
    prompt: '',
    fallbacks: [],
    externalTools: 'all',
  })
  assert.deepEqual(fields.externalToolPolicies.defaultValue, {})

  assert.equal(fields.mainEffort.kind, 'string')
  assert.equal(fields.mainEffort.defaultValue, 'follow')

  assert.equal(fields.auto.kind, 'object')
  assert.deepEqual(fields.auto.defaultValue, {
    trigger: 'adaptive',
    mode: 'local',
    judgeModel: 'model',
    timeoutMs: 5000,
    failure: 'local',
    taskCard: false,
  })
  assert.equal(fields.auto.payload.mode.kind, 'union')
  assert.deepEqual(fields.auto.payload.mode.payload.map(node => node.payload), ['local', 'model'])
  assert.equal(fields.auto.payload.mode.defaultValue, 'local')
  assert.equal(fields.auto.payload.judgeModel.kind, 'union')
  assert.equal(fields.auto.payload.judgeModel.defaultValue, 'model')
  assert.equal(fields.auto.payload.judgeModel.payload.some(node => node.kind === 'object'), true)
  assert.equal(fields.auto.payload.judgeModel.payload.some(node => node.kind === 'string'), true)
  assert.equal(fields.auto.payload.timeoutMs.kind, 'number')
  const timeoutCalls = Object.fromEntries(fields.auto.payload.timeoutMs.calls)
  assert.equal(timeoutCalls.min, 100)
  assert.equal(timeoutCalls.max, 60000)
  assert.equal(timeoutCalls.step, 1)
  assert.equal(fields.auto.payload.timeoutMs.defaultValue, 5000)
  assert.equal(fields.auto.payload.failure.defaultValue, 'local')
  assert.deepEqual(fields.auto.payload.failure.payload.map(node => node.payload), ['local', 'default'])
  assert.equal(fields.auto.payload.taskCard.kind, 'boolean')
  assert.equal(fields.auto.payload.taskCard.defaultValue, false)

  const councilMember = { model: 'inherit', effort: 'inherit', prompt: '', externalTools: 'all' }
  const expectedCouncil = {
    enabled: true,
    useMain: false,
    mainEffort: 'inherit',
    admissionWaitMs: 30000,
    maxWaitMinutes: 99999,
    seats: {
      alpha: { enabled: true, ...councilMember },
      beta: { enabled: true, ...councilMember },
      gamma: { enabled: true, ...councilMember },
      delta: { enabled: false, ...councilMember },
      epsilon: { enabled: false, ...councilMember },
    },
    synthesizer: councilMember,
  }
  assert.equal(fields.council.kind, 'union')
  assert.deepEqual(fields.council.defaultValue, expectedCouncil)
  const [independentCouncil, mainCouncil] = fields.council.payload
  assert.equal(independentCouncil.payload.useMain.defaultValue, false)
  assert.equal(independentCouncil.payload.admissionWaitMs.kind, 'number')
  assert.equal(independentCouncil.payload.admissionWaitMs.defaultValue, 30000)
  assert.equal(independentCouncil.payload.mainEffort.kind, 'string')
  assert.equal(independentCouncil.payload.mainEffort.defaultValue, 'inherit')
  assert.equal(independentCouncil.payload.synthesizer.kind, 'object')
  assert.deepEqual(independentCouncil.payload.seats.defaultValue, expectedCouncil.seats)
  assert.equal(mainCouncil.payload.useMain.kind, 'const')
  assert.equal(mainCouncil.payload.useMain.payload, true)
  assert.equal(mainCouncil.payload.admissionWaitMs.kind, 'number')
  assert.equal(mainCouncil.payload.admissionWaitMs.defaultValue, 30000)
  assert.equal(mainCouncil.payload.mainEffort.kind, 'string')
  assert.equal(mainCouncil.payload.mainEffort.defaultValue, 'inherit')
  assert.equal(mainCouncil.payload.synthesizer.kind, 'any')
  assert.deepEqual(mainCouncil.payload.seats.defaultValue, expectedCouncil.seats)

  assert.equal(fields.schemes.kind, 'array')
  const schemeShape = fields.schemes.payload.payload
  const assignmentShape = schemeShape.specialists.payload.payload
  assert.equal(assignmentShape.prompt.kind, 'string')
  assert.equal(assignmentShape.prompt.defaultValue, '')
  assert.equal(Object.fromEntries(assignmentShape.prompt.calls).max, 8000)
  const seatShape = independentCouncil.payload.seats.payload.alpha.payload
  assert.equal(seatShape.externalTools.defaultValue, 'all')
  assert.equal(seatShape.prompt.kind, 'string')
  assert.equal(seatShape.prompt.defaultValue, '')
  assert.equal(Object.fromEntries(seatShape.prompt.calls).max, 8000)
  const synthesizerShape = independentCouncil.payload.synthesizer.payload
  assert.equal(synthesizerShape.externalTools.defaultValue, 'all')
  assert.equal(synthesizerShape.prompt.kind, 'string')
  assert.equal(synthesizerShape.prompt.defaultValue, '')
  assert.equal(Object.fromEntries(synthesizerShape.prompt.calls).max, 8000)
})

test('settings preserve sparse member permissions and decode through host schema projection', {
  skip: LOCAL_SCHEMASTERY_URL === undefined ? 'local host @deepseek-ai/schemastery not found' : false,
}, async () => {
  const { Config } = await loadRealSettingsSchema()
  const choices = {
    readOnly: { allow: ['plugin:acme.docs#lookup'], deny: ['web_search'] },
    librarian: { allow: ['platform_search'], deny: [] },
    designer: { allow: ['mcp__docs__lookup'] },
    fixer: { allow: [], deny: ['git'] },
  }
  const legacyChoices = { readOnly: ['plugin:acme.docs#lookup'], fixer: [] }
  const parsed = Config({ schemes: [
    { id: 'default' },
    { id: 'limited', memberPermissions: { fixer: [] } },
    { id: 'custom', memberPermissions: choices },
    { id: 'legacy', memberPermissions: legacyChoices },
  ] })
  assert.equal(Object.hasOwn(Config({}).schemes.get()[0], 'memberPermissions'), false)
  const saved = Config.simplify(parsed)
  for (const config of [parsed, Config(saved)]) {
    assert.equal(Object.hasOwn(config, 'memberPermissions'), false)
    const [bare, limited, custom, legacy] = config.schemes.get()
    assert.equal(Object.hasOwn(bare, 'memberPermissions'), false)
    assert.deepEqual(limited.memberPermissions, { fixer: [] })
    assert.deepEqual(custom.memberPermissions, choices)
    assert.deepEqual(legacy.memberPermissions, legacyChoices)
  }

  // Host plainSchema() re-serializes every volatile field via new z(schema.toJSON())
  // and the wire schema is serialized again; any z.transform loses its callback in
  // that cycle, so Config must survive the full projection plus client rehydration.
  const { default: Schema } = await import(LOCAL_SCHEMASTERY_URL)
  const projected = new Schema(Config.toJSON())
  const wire = JSON.parse(JSON.stringify(projected.toJSON()))
  const rehydrated = new Schema(wire)
  const stored = {
    enabled: true,
    activeScheme: 'preset-1',
    schemes: [
      {
        id: 'default', name: '', specialists: {},
        council: { enabled: true, useMain: false, seats: {}, synthesizer: { model: 'inherit', effort: 'inherit', prompt: '' } },
      },
      {
        id: 'preset-1', name: 'Preset', memberPermissions: choices,
        specialists: { fixer: { enabled: true, model: 'inherit', effort: 'max', prompt: '', fallbacks: [], externalTools: 'all' } },
        council: { enabled: true, useMain: true, seats: {}, synthesizer: { model: 'inherit', effort: 'inherit', prompt: '' } },
      },
      {
        id: 'preset-legacy', name: 'Legacy', memberPermissions: legacyChoices,
        specialists: {}, council: { enabled: true, useMain: false, seats: {}, synthesizer: { model: 'inherit', effort: 'inherit', prompt: '' } },
      },
    ],
  }
  const decoded = rehydrated(stored)
  const [independent, preset, legacy] = decoded.schemes.get()
  assert.equal(Object.hasOwn(independent, 'memberPermissions'), false)
  assert.deepEqual(preset.memberPermissions, choices)
  assert.deepEqual(legacy.memberPermissions, legacyChoices)
  assert.equal(independent.council.useMain, false)
  assert.equal(preset.council.useMain, true)
  assert.equal(Object.hasOwn(rehydrated({}).schemes.get()[0], 'memberPermissions'), false)
})

test('settings schema adds role prompts without losing stored routing or validating stale independent config', {
  skip: LOCAL_SCHEMASTERY_URL === undefined ? 'local host @deepseek-ai/schemastery not found' : false,
}, async () => {
  const { Config } = await loadRealSettingsSchema()
  const longPrompt = 'x'.repeat(8000)
  const stored = {
    enabled: true,
    specialistsFirst: true,
    delegationStrategy: 'aggressive',
    activeScheme: 'custom',
    schemes: [
      { id: 'default', name: '', specialists: {} },
      {
        id: 'custom',
        name: 'Custom',
        specialists: {
          fixer: {
            enabled: true,
            model: { provider: 'p', model: 'm' },
            effort: 'high',
            prompt: longPrompt,
            fallbacks: [{ provider: 'q', model: 'n', effort: 'low' }],
            externalTools: ['get_x'],
          },
        },
      },
    ],
    externalToolPolicies: { docs: 'read-only' },
    mainEffort: 'default',
    auto: { mode: 'model', judgeModel: 'org/legacy', timeoutMs: 5000, failure: 'default' },
    council: {
      enabled: true,
      useMain: false,
      seats: { alpha: { enabled: true, model: { provider: 'p', model: 'm' }, effort: 'high', prompt: longPrompt } },
      synthesizer: { model: 'inherit', effort: 'inherit', prompt: longPrompt },
    },
  }
  const parsed = Config(stored)
  assert.equal(parsed.activeScheme.get(), 'custom')
  assert.equal(parsed.delegationStrategy.get(), 'aggressive')
  assert.equal(parsed.mainEffort.get(), 'default')
  assert.equal(parsed.slimAutoRead.get(), true)
  assert.equal(parsed.council.get().mainEffort, 'inherit')
  assert.equal(parsed.auto.get().judgeModel, 'org/legacy')
  assert.equal(parsed.externalToolPolicies.get().docs, 'read-only')
  const fixer = parsed.schemes.get().find(scheme => scheme.id === 'custom').specialists.fixer
  assert.equal(fixer.prompt, longPrompt)
  assert.deepEqual(fixer.model, { provider: 'p', model: 'm' })
  assert.equal(fixer.effort, 'high')
  assert.deepEqual(fixer.fallbacks, [{ provider: 'q', model: 'n', effort: 'low' }])
  assert.deepEqual(fixer.externalTools, ['get_x'])
  assert.equal(parsed.council.get().seats.alpha.prompt, longPrompt)
  assert.equal(parsed.council.get().synthesizer.prompt, longPrompt)

  const legacy = Config({
    schemes: [{
      id: 'default',
      name: '',
      specialists: {
        explorer: { enabled: true, model: 'inherit', effort: 'default', fallbacks: [], externalTools: 'all' },
      },
    }],
  })
  const explorer = legacy.schemes.get()[0].specialists.explorer
  assert.equal(explorer.prompt, '')
  assert.equal(explorer.model, 'inherit')
  assert.equal(explorer.externalTools, 'all')

  const defaults = Config({})
  assert.equal(defaults.mainEffort.get(), 'follow')
  assert.equal(defaults.slimAutoRead.get(), true)
  assert.equal(Config({ slimAutoRead: false }).slimAutoRead.get(), false)
  assert.equal(defaults.slimAutoReadMaxRequests.get(), 4)
  assert.equal(defaults.slimAutoReadMaxReadLines.get(), 80)
  assert.equal(defaults.slimAutoReadMaxOutputBytes.get(), 8192)
  assert.equal(defaults.slimAutoReadAlignReadLimit.get(), true)
  assert.equal(defaults.slimAutoReadSpill.get(), false)
  const customSlim = Config({
    slimAutoReadMaxRequests: 8,
    slimAutoReadMaxReadLines: 500,
    slimAutoReadMaxOutputBytes: 65536,
    slimAutoReadAlignReadLimit: false,
    slimAutoReadSpill: true,
  })
  assert.equal(customSlim.slimAutoReadMaxRequests.get(), 8)
  assert.equal(customSlim.slimAutoReadMaxReadLines.get(), 500)
  assert.equal(customSlim.slimAutoReadMaxOutputBytes.get(), 65536)
  assert.equal(customSlim.slimAutoReadAlignReadLimit.get(), false)
  assert.equal(customSlim.slimAutoReadSpill.get(), true)
  assert.throws(() => Config({ slimAutoReadMaxRequests: 0 }), /slimAutoReadMaxRequests/)
  assert.throws(() => Config({ slimAutoReadMaxRequests: 9 }), /slimAutoReadMaxRequests/)
  assert.throws(() => Config({ slimAutoReadMaxReadLines: 0 }), /slimAutoReadMaxReadLines/)
  assert.throws(() => Config({ slimAutoReadMaxReadLines: 501 }), /slimAutoReadMaxReadLines/)
  assert.throws(() => Config({ slimAutoReadMaxOutputBytes: 1023 }), /slimAutoReadMaxOutputBytes/)
  assert.throws(() => Config({ slimAutoReadMaxOutputBytes: 65537 }), /slimAutoReadMaxOutputBytes/)
  assert.equal(Config({ mainEffort: 'dynamic' }).mainEffort.get(), 'dynamic')
  assert.equal(Config({ mainEffort: 'follow' }).mainEffort.get(), 'follow')
  assert.equal(defaults.council.get().mainEffort, 'inherit')
  assert.equal(Config({ council: { useMain: false, mainEffort: 'high' } }).council.get().mainEffort, 'high')
  assert.equal(Config({ council: { useMain: true, mainEffort: 'high' } }).council.get().mainEffort, 'high')
  assert.equal(Config({
    council: { useMain: true, mainEffort: 'high', synthesizer: { model: { provider: 'p' } } },
  }).council.get().mainEffort, 'high')
  assert.equal(Config({
    council: { useMain: true, synthesizer: { model: { provider: 'p' } } },
  }).council.get().mainEffort, 'inherit')
  assert.equal(defaults.schemes.get()[0].specialists.fixer.prompt, '')
  assert.deepEqual(defaults.schemes.get()[0].specialists.librarian, {
    enabled: true,
    model: 'inherit',
    effort: 'default',
    prompt: '',
    fallbacks: [],
    externalTools: 'all',
  })
  assert.equal(defaults.council.get().seats.alpha.prompt, '')
  assert.equal(defaults.council.get().seats.delta.prompt, '')
  assert.equal(defaults.council.get().synthesizer.prompt, '')

  const librarianConfig = overrides => ({
    schemes: [{
      id: 'default',
      name: '',
      specialists: {
        librarian: {
          enabled: true,
          model: { provider: 'docs', model: 'reference' },
          effort: 'high',
          prompt: 'cite primary sources',
          fallbacks: [
            { provider: 'f1', model: 'm1', effort: 'low' },
            { provider: 'f2', model: 'm2', effort: 'medium' },
            { provider: 'f3', model: 'm3', effort: 'high' },
          ],
          externalTools: 'all',
          ...overrides,
        },
      },
    }],
  })
  const librarian = Config(librarianConfig({})).schemes.get()[0].specialists.librarian
  assert.equal(librarian.prompt, 'cite primary sources')
  assert.equal(librarian.fallbacks.length, 3)
  assert.equal(librarian.externalTools, 'all')
  Config(librarianConfig({ prompt: 'x'.repeat(8000) }))
  assert.throws(() => Config(librarianConfig({ prompt: 'x'.repeat(8001) })))
  assert.throws(() => Config(librarianConfig({
    fallbacks: [
      { provider: 'f1', model: 'm1', effort: 'low' },
      { provider: 'f2', model: 'm2', effort: 'low' },
      { provider: 'f3', model: 'm3', effort: 'low' },
      { provider: 'f4', model: 'm4', effort: 'low' },
    ],
  })))

  const withFixerPrompt = prompt => ({
    schemes: [{ id: 'default', name: '', specialists: { fixer: { prompt } } }],
  })
  Config(withFixerPrompt('x'.repeat(8000)))
  assert.throws(() => Config(withFixerPrompt('x'.repeat(8001))))

  const withSeatPrompt = prompt => ({ council: { useMain: false, seats: { alpha: { prompt } } } })
  Config(withSeatPrompt('x'.repeat(8000)))
  assert.throws(() => Config(withSeatPrompt('x'.repeat(8001))))

  const withSynthesizerPrompt = (prompt, useMain) => ({ council: { useMain, synthesizer: { prompt } } })
  Config(withSynthesizerPrompt('x'.repeat(8000), false))
  assert.throws(() => Config(withSynthesizerPrompt('x'.repeat(8001), false)))
  const held = Config(withSynthesizerPrompt('x'.repeat(8001), true)).council.get()
  assert.equal(held.useMain, true)
  assert.equal(held.synthesizer.prompt.length, 8001)
})

const HOST_TEARDOWN_EVENTS = [
  'unmount',
  'council.dispose',
  'dispatcher.dispose',
  'registry.dispose',
  'disposeMainEffort',
  'ledger.close',
  'progress.dispose',
  'tracker.dispose',
  'sessions.disposeSessions',
]

test('host apply mounts runtime wiring, keeps settings optional, and unmounts in reverse order', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, { enabled: false })

  assert.equal(typeof dispose, 'function')
  assert.equal(host.rootEffects(), 0)
  assert.equal(host.injected.length, 2)
  assert.deepEqual(host.injected.find(entry => entry.deps.includes('settings')).deps, ['settings', 'clientModules'])
  assert.deepEqual(host.injected.find(entry => entry.deps.includes('connection')).deps, ['connection'])
  assert.equal(host.configureCalls.length, 0)
  assert.deepEqual(stubState.events, [
    'createSessionSettings',
    'createUsageTracker',
    'createProgressTracker',
    'createTaskLedger',
    'mountMainEffort',
    'createTaskRegistry',
    'createDispatcher',
    'createCouncil',
    'mountOrchestrator',
  ])
  assert.equal(host.listeners.get('loader/volatile-update')?.size, 2)
  assert.equal(host.listeners.has('agent/assistant-stream'), false)
  assert.deepEqual([...host.listeners.keys()].sort(), [
    'agent/request',
    'llm/stream',
    'loader/volatile-update',
    'session/event',
    'subagent/end',
    'subagent/start',
    'tools/execute',
  ])
  const store = hostEntry.getConfigStore(host.ctx)
  assert.notEqual(store, undefined)
  assert.equal(store.current().enabled, false)
  const sessions = stubState.sessions
  assert.notEqual(sessions, null)
  assert.notEqual(sessions, store)
  assert.equal(hostEntry.getConfigStore(host.ctx), store)
  assert.equal(hostEntry.getSessionSettings(host.ctx), sessions)
  assert.equal(hostEntry.getSessionSettings({}), undefined)
  assert.equal(stubState.calls.createSessionSettings.store, store)
  const tracker = stubState.usageTracker
  assert.notEqual(tracker, null)
  assert.equal(hostEntry.getUsageTracker(host.ctx), tracker)
  assert.equal(hostEntry.getUsageTracker({}), undefined)
  const progressTracker = stubState.progress
  assert.notEqual(progressTracker, null)
  assert.equal(hostEntry.getProgressTracker(host.ctx), progressTracker)
  assert.equal(hostEntry.getProgressTracker({}), undefined)
  assert.equal(stubState.calls.createProgressTracker.ctx, host.ctx)
  assert.equal(stubState.calls.createProgressTracker.options, undefined)
  const ledgerCall = stubState.calls.createTaskLedger
  assert.equal(ledgerCall.ctx, host.ctx)
  assert.equal(typeof ledgerCall.options.recordEvent, 'function')
  assert.equal(typeof ledgerCall.options.onProgress, 'function')
  assert.equal(hostEntry.getTaskLedger(host.ctx), stubState.ledger)

  const mainEffortCall = stubState.calls.mountMainEffort
  assert.equal(mainEffortCall.ctx, host.ctx)
  assert.equal(mainEffortCall.store, sessions)
  assert.equal(mainEffortCall.options.onJudge, tracker.onJudge)
  assert.equal(mainEffortCall.options.isInternalSelection, stubState.isInternalSelection)
  assert.equal(typeof mainEffortCall.options.isInternalSelection, 'function')
  assert.equal(mainEffortCall.options.ledger, stubState.ledger)
  assert.equal(mainEffortCall.options.recordEvent, ledgerCall.options.recordEvent)
  const mainTasks = mainEffortCall.options.mainTasks
  assert.equal(mainTasks instanceof WeakMap, true)
  const dispatcherCall = stubState.calls.createDispatcher
  assert.equal(dispatcherCall.ctx, host.ctx)
  assert.equal(dispatcherCall.store, sessions)
  assert.equal(dispatcherCall.registry, stubState.registry)
  assert.equal(dispatcherCall.options.onJudge, tracker.onJudge)
  assert.equal(dispatcherCall.options.onRole, tracker.onRole)
  assert.equal(dispatcherCall.options.ledger, stubState.ledger)
  assert.equal(dispatcherCall.options.recordEvent, ledgerCall.options.recordEvent)
  assert.equal(dispatcherCall.options.mainTasks, mainTasks)
  const onProgress = dispatcherCall.options.onProgress
  assert.equal(typeof onProgress, 'function')
  assert.notEqual(onProgress, ledgerCall.options.onProgress)
  const onMessageProgress = dispatcherCall.options.onMessageProgress
  assert.equal(typeof onMessageProgress, 'function')
  assert.notEqual(onMessageProgress, onProgress)
  const councilCall = stubState.calls.createCouncil
  assert.equal(councilCall.ctx, host.ctx)
  assert.equal(councilCall.store, sessions)
  assert.equal(councilCall.registry, stubState.registry)
  assert.equal(councilCall.options.onJudge, tracker.onJudge)
  assert.equal(councilCall.options.onRole, tracker.onRole)
  assert.equal(councilCall.options.ledger, stubState.ledger)
  assert.equal(councilCall.options.recordEvent, ledgerCall.options.recordEvent)
  assert.equal(councilCall.options.mainTasks, mainTasks)
  const autoUsage = mainEffortCall.options.autoUsage
  assert.equal(dispatcherCall.options.autoUsage, autoUsage)
  assert.equal(councilCall.options.autoUsage, autoUsage)
  assert.equal(stubState.calls.createUsageTracker.options.reportAuto, autoUsage.readReport)
  assert.equal(councilCall.options.onProgress, onProgress)
  assert.equal(councilCall.options.onMessageProgress, undefined)
  const mountCall = stubState.calls.mountOrchestrator
  assert.equal(mountCall.ctx, host.ctx)
  assert.equal(mountCall.store, sessions)
  assert.deepEqual(Object.keys(mountCall.deps).sort(), ['council', 'defineTool', 'detectConflicts', 'dispatcher', 'entryEvidence', 'getSlimAutoReadTool', 'registry'])
  assert.equal(typeof mountCall.deps.getSlimAutoReadTool, 'function')
  assert.equal(mountCall.deps.getSlimAutoReadTool(), undefined, 'a disabled host exposes no slim_auto_read definition')
  assert.equal(mountCall.deps.council, stubState.council)
  assert.equal(mountCall.deps.defineTool, stubState.defineTool)
  assert.equal(mountCall.deps.dispatcher, stubState.dispatcher)
  assert.equal(mountCall.deps.registry, stubState.registry)
  assert.equal(typeof stubState.detectConflicts, 'function')
  assert.equal(mountCall.deps.detectConflicts, stubState.detectConflicts)
  const entryEvidenceCall = stubState.calls.createEntryEvidence
  assert.equal(entryEvidenceCall.ctx, host.ctx)
  assert.equal(entryEvidenceCall.options.recordEvent, ledgerCall.options.recordEvent)
  assert.equal(mountCall.deps.entryEvidence, stubState.entryEvidence)
  assert.equal(typeof stubState.entryEvidence.entered, 'function')

  const effects = host.installSettingsChild()
  assert.deepEqual(host.configureCalls, [{ options: { auto: false }, owner: host.fiber }])
  assert.equal(effects.length, 1)

  await dispose()
  assert.equal(stubState.calls.entryEvidenceDisposed, 1)
  assert.deepEqual(stubState.events, [
    'createSessionSettings',
    'createUsageTracker',
    'createProgressTracker',
    'createTaskLedger',
    'mountMainEffort',
    'createTaskRegistry',
    'createDispatcher',
    'createCouncil',
    'mountOrchestrator',
    ...HOST_TEARDOWN_EVENTS,
  ])
  assert.equal([...host.listeners.values()].every(set => set.size === 0), true)
  assert.equal(hostEntry.getConfigStore(host.ctx), undefined)
  assert.equal(hostEntry.getUsageTracker(host.ctx), undefined)
  assert.equal(hostEntry.getProgressTracker(host.ctx), undefined)
  assert.equal(hostEntry.getSessionSettings(host.ctx), undefined)
  assert.equal(hostEntry.getTaskLedger(host.ctx), undefined)

  await dispose()
  assert.equal(stubState.events.length, 18)
})

test('slim_auto_read defaults on and requires both global enabled and slimAutoRead', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  for (const [label, config, expected, savedPreference] of [
    ['default on', {}, 1, true],
    ['explicit off', { enabled: true, slimAutoRead: false }, 0, false],
    ['master off with preference on', { enabled: false, slimAutoRead: true }, 0, true],
  ]) {
    const host = createEntryContext()
    const dispose = await hostEntry.apply(host.ctx, config)
    const store = hostEntry.getConfigStore(host.ctx)
    const getSlimAutoReadTool = stubState.calls.mountOrchestrator.deps.getSlimAutoReadTool
    assert.equal(typeof getSlimAutoReadTool, 'function', label)
    assert.equal(store.revision(), 1, `${label}: setup reads the effective snapshot`)
    assert.equal(host.activeTools().length, expected, label)
    assert.equal(host.toolRegistrations.length, expected, label)
    for (const tool of host.activeTools()) assert.equal(tool.args[0].name, 'slim_auto_read', label)
    assert.equal(getSlimAutoReadTool(), host.toolRegistrations[0], `${label}: getter returns the exact registered definition`)
    assert.equal(store.revision(), 1, `${label}: registration reuses that snapshot`)
    assert.equal(store.current().slimAutoRead, savedPreference, label)
    await dispose()
    assert.equal(host.activeTools().length, 0, label)
    assert.equal(host.toolDisposals.length, expected, label)
    assert.equal(getSlimAutoReadTool(), undefined, `${label}: dispose clears the owned handle`)
    assert.equal([...host.listeners.values()].every(set => set.size === 0), true, label)
  }
})

test('slim_auto_read follows the viewing session and its parent without touching other sessions', async t => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  let source
  host.tools.include = registry => { source = registry; return () => { source = undefined } }
  let enabled = true
  const dispose = await hostEntry.apply(host.ctx, { enabled: { get: () => enabled } })
  t.after(dispose)
  const { createSessionSettings } = await import('../lib/session-settings.js')
  const settings = createSessionSettings(stubState.sessions.store)
  t.after(() => settings.disposeSessions())
  stubState.sessions.effectiveConfig = settings.effectiveConfig
  const a = { id: 'agent-a', session: { id: 'a' } }
  const b = { session: { id: 'b' } }
  const child = { session: { id: 'child', header: { parentSession: 'a', origin: 'subagent' } } }
  settings.setSession('a', { enabled: false })
  const tool = stubState.calls.mountOrchestrator.deps.getSlimAutoReadTool()
  const { isEnabled } = stubState.calls.createSlimAutoReadTool
  assert.deepEqual(source.getAll(), [tool])
  assert.equal(source.get('read', b), undefined)
  for (const [agent, visible] of [[a, false], [child, false], [b, true]]) {
    assert.deepEqual(source.getAll(agent), visible ? [tool] : [])
    assert.equal(source.get('slim_auto_read', agent), visible ? tool : undefined)
    assert.equal(stubState.calls.mountOrchestrator.deps.getSlimAutoReadTool(agent), visible ? tool : undefined)
    assert.equal(isEnabled(agent), visible)
  }
  settings.setSession('a', { enabled: true })
  assert.equal(source.get('slim_auto_read', a), tool)
  assert.equal(isEnabled(child), true)
  settings.setSession('child', { enabled: false })
  assert.equal(isEnabled(child), false)
  assert.equal(isEnabled(a), true)
  enabled = false
  host.fire('loader/volatile-update', [['enabled']])
  assert.equal(isEnabled(b), false)
  assert.equal(isEnabled({ session: { id: 'sibling', header: { parentSession: 'a' } } }), true)
  await dispose()
  assert.equal(isEnabled(a), false)
})

test('scoped slim_auto_read uses each session or parent scheme even when the global route is off', async t => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  let source
  host.tools.include = registry => { source = registry; return () => { source = undefined } }
  let enabled = false
  t.after(await hostEntry.apply(host.ctx, {
    enabled: { get: () => enabled },
    activeScheme: 'off',
    schemes: [
      { id: 'off', slimAutoRead: false },
      { id: 'small', slimAutoReadMaxRequests: 1, slimAutoReadMaxReadLines: 9,
        slimAutoReadMaxOutputBytes: 2048, slimAutoReadAlignReadLimit: false, slimAutoReadSpill: true },
      { id: 'large', slimAutoReadMaxRequests: 6 },
    ],
  }))
  const { sessions } = stubState
  const { schemes } = sessions.store.current()
  const a = { session: { id: 'a' } }
  const b = { session: { header: { id: 'b' } } }
  const child = { session: { id: 'child', header: { parentSession: 'a' } } }
  const selected = new Map([['a', 'small'], ['b', 'large']])
  sessions.effectiveConfig = id => selected.has(id)
    ? { ...schemes.find(s => s.id === selected.get(id)), enabled: true }
    : sessions.store.current()
  const { getSlimAutoReadTool } = stubState.calls.mountOrchestrator.deps
  const { getOptions, isEnabled } = stubState.calls.createSlimAutoReadTool
  const tool = getSlimAutoReadTool(a)
  assert.ok(tool)
  assert.deepEqual(getOptions(a), {
    maxRequests: 1, maxReadLines: 9, maxOutputBytes: 2048, alignReadLimit: false, spill: true,
  })
  assert.deepEqual(getOptions(child), getOptions(a))
  assert.equal(getOptions(b).maxRequests, 6)
  for (enabled of [false, true]) {
    host.fire('loader/volatile-update', [['enabled']])
    assert.deepEqual(source.getAll(), [tool], 'unscoped restrictable catalogue includes locally enabled tools')
    assert.equal(source.get('slim_auto_read'), undefined)
    assert.equal(isEnabled(), false)
    assert.equal(getSlimAutoReadTool(), undefined)
    assert.deepEqual(source.getAll({ id: 'other' }), [])
    assert.equal(source.get('slim_auto_read', child), tool)
    assert.equal(isEnabled(child), true)
  }
  selected.set('a', 'off')
  assert.equal(getSlimAutoReadTool(a), undefined)
  assert.equal(isEnabled(child), false)
  assert.deepEqual(source.getAll(child), [])
  assert.deepEqual(source.getAll(b), [tool])
  host.tools.getAll = () => ['run_code']
  host.fire('agent/created', { agent: b })
  assert.deepEqual(source.getAll(b), [])
  assert.equal(source.get('slim_auto_read', b), undefined)
})

test('registered child read budgets use the snapshot, subject to live parent disable', async t => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  t.after(await hostEntry.apply(host.ctx, { slimAutoReadMaxRequests: 6 }))
  const { sessions, registry, calls } = stubState
  const { getOptions, isEnabled } = calls.createSlimAutoReadTool
  const live = sessions.store.current()
  const pinned = { ...live, slimAutoReadMaxRequests: 1 }
  const child = { session: { id: 'child', header: { parentSession: 'a' } } }
  const record = { parentId: 'a', permissionConfig: pinned }
  registry.lookup = id => id === 'child' ? record : undefined
  assert.equal(getOptions(child).maxRequests, 1)
  assert.equal(getOptions({ session: { id: 'child', header: { parentSession: 'b' } } }).maxRequests, 6)
  record.permissionConfig = { ...pinned, slimAutoRead: false }
  assert.equal(isEnabled(child), false)
  record.permissionConfig = pinned
  assert.equal(isEnabled(child), true)
  sessions.effectiveConfig = () => ({ ...live, enabled: false })
  assert.equal(isEnabled(child), false)
})

test('slim_auto_read commits one snapshot per volatile update without duplicate registrations', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  let enabled = true
  let slimAutoRead = true
  let enabledReads = 0
  let slimReads = 0
  const dispose = await hostEntry.apply(host.ctx, {
    enabled: { get() { enabledReads += 1; return enabled } },
    slimAutoRead: { get() { slimReads += 1; return slimAutoRead } },
  })
  const store = hostEntry.getConfigStore(host.ctx)
  const getSlimAutoReadTool = stubState.calls.mountOrchestrator.deps.getSlimAutoReadTool
  assert.equal(typeof getSlimAutoReadTool, 'function')
  let revision = 1
  const fire = paths => {
    host.fire('loader/volatile-update', paths)
    assert.equal(store.revision(), ++revision)
    assert.deepEqual([enabledReads, slimReads], [revision, revision], 'one read per snapshot')
  }
  assert.equal(store.revision(), revision)
  assert.equal(host.activeTools().length, 1)
  assert.equal(host.toolRegistrations.length, 1)
  assert.equal(host.toolRegistrations[0].args[0].name, 'slim_auto_read')
  assert.equal(getSlimAutoReadTool(), host.toolRegistrations[0])
  assert.deepEqual([enabledReads, slimReads], [1, 1])

  fire([['delegationStrategy']])
  assert.equal(host.activeTools().length, 1)

  slimAutoRead = false
  fire([['slimAutoRead']])
  assert.equal(host.activeTools().length, 0)
  assert.equal(host.toolDisposals.length, 1)
  assert.equal(getSlimAutoReadTool(), undefined, 'disabling slim_auto_read clears the owned handle')

  slimAutoRead = true
  fire()
  assert.equal(host.activeTools().length, 1)
  assert.equal(host.toolRegistrations.length, 2)
  assert.notEqual(host.toolRegistrations[1], host.toolRegistrations[0])
  assert.equal(host.toolRegistrations[1].args[0].name, 'slim_auto_read')
  assert.equal(getSlimAutoReadTool(), host.toolRegistrations[1], 'a fresh registration replaces the cleared handle')

  enabled = false
  fire([['enabled']])
  assert.equal(host.activeTools().length, 0)
  assert.equal(host.toolDisposals.length, 2)
  assert.equal(getSlimAutoReadTool(), undefined, 'disabling the plugin clears the owned handle')
  fire([['slimAutoRead']])
  assert.equal(host.toolRegistrations.length, 2)
  assert.equal(host.toolDisposals.length, 2)
  assert.equal(getSlimAutoReadTool(), undefined)

  enabled = true
  fire([['enabled']])
  assert.equal(host.activeTools().length, 1)
  assert.equal(host.toolRegistrations.length, 3)
  assert.notEqual(host.toolRegistrations[2], host.toolRegistrations[1])
  assert.equal(host.toolRegistrations[2].args[0].name, 'slim_auto_read')
  assert.equal(getSlimAutoReadTool(), host.toolRegistrations[2])

  slimAutoRead = false
  fire([['slimAutoRead']])
  assert.equal(host.activeTools().length, 0)
  assert.equal(host.toolDisposals.length, 3)
  assert.equal(getSlimAutoReadTool(), undefined)

  await dispose()
  assert.equal([...host.listeners.values()].every(set => set.size === 0), true)
  assert.equal(getSlimAutoReadTool(), undefined, 'dispose clears the owned handle')
  const readsAtDispose = [enabledReads, slimReads]
  enabled = true
  slimAutoRead = true
  host.fire('loader/volatile-update')
  assert.equal(host.activeTools().length, 0)
  assert.equal(host.toolRegistrations.length, 3)
  assert.equal(getSlimAutoReadTool(), undefined)
  assert.equal(store.revision(), revision)
  assert.deepEqual([enabledReads, slimReads], readsAtDispose)
})

test('scheme-only updates change budgets in place and never revive withdrawn handles', async t => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  let active = 'a'
  const schemes = [{ id: 'a' }, { id: 'b', slimAutoRead: false }]
  t.after(await hostEntry.apply(host.ctx, {
    slimAutoReadMaxRequests: 7,
    activeScheme: { get: () => active }, schemes: { get: () => schemes },
  }))
  const original = stubState.calls.createSlimAutoReadTool
  const update = path => host.fire('loader/volatile-update', [path])
  assert.equal(original.getOptions().maxRequests, 7)
  schemes[1].slimAutoReadMaxRequests = 5
  update(['schemes', 1, 'slimAutoReadMaxRequests'])
  assert.equal(original.getOptions().maxRequests, 7)
  schemes[0].slimAutoReadMaxRequests = 3
  update(['schemes', 0, 'slimAutoReadMaxRequests'])
  assert.equal(original.getOptions().maxRequests, 3)
  assert.equal(host.toolRegistrations.length, 1)
  active = 'b'
  update(['activeScheme'])
  assert.equal(host.activeTools().length, 0)
  assert.equal(original.isEnabled(), false)
  const store = hostEntry.getConfigStore(host.ctx)
  const revision = store.revision()
  active = 'a'
  schemes[0].slimAutoReadMaxRequests = 9
  update(['activeScheme'])
  assert.equal(store.revision(), revision)
  assert.equal(host.evidence.at(-1).record.type, 'config.invalid')
  assert.equal(host.activeTools().length, 0)
  schemes[0].slimAutoReadMaxRequests = 4
  update(['schemes'])
  assert.equal(store.revision(), revision + 1)
  assert.equal(host.activeTools().length, 1)
  assert.equal(host.toolRegistrations.length, 2)
  assert.equal(original.isEnabled(), false)
  assert.equal(stubState.calls.createSlimAutoReadTool.isEnabled(), true)
})

test('slim_auto_read reads volatile budget settings live through getOptions and resolves the optional spillStore', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  let maxRequests = 2
  let maxReadLines = 12
  let maxOutputBytes = 2048
  let alignReadLimit = false
  let spill = true
  const dispose = await hostEntry.apply(host.ctx, {
    slimAutoReadMaxRequests: { get() { return maxRequests } },
    slimAutoReadMaxReadLines: { get() { return maxReadLines } },
    slimAutoReadMaxOutputBytes: { get() { return maxOutputBytes } },
    slimAutoReadAlignReadLimit: { get() { return alignReadLimit } },
    slimAutoReadSpill: { get() { return spill } },
  })
  assert.equal(host.toolRegistrations.length, 1)
  assert.equal(host.toolRegistrations[0].args[0].name, 'slim_auto_read')
  const options = stubState.calls.createSlimAutoReadTool
  assert.equal(typeof options.getOptions, 'function')
  assert.equal(typeof options.getSpillStore, 'function')
  assert.deepEqual(options.getOptions(), {
    maxRequests: 2,
    maxReadLines: 12,
    maxOutputBytes: 2048,
    alignReadLimit: false,
    spill: true,
  })

  maxRequests = 8
  maxReadLines = 500
  maxOutputBytes = 65536
  alignReadLimit = true
  spill = false
  host.fire('loader/volatile-update', [['slimAutoReadMaxRequests'], ['slimAutoReadSpill']])
  assert.equal(host.toolRegistrations.length, 1, 'budget-only volatile updates must not re-register the tool')
  assert.equal(host.activeTools().length, 1)
  assert.deepEqual(options.getOptions(), {
    maxRequests: 8,
    maxReadLines: 500,
    maxOutputBytes: 65536,
    alignReadLimit: true,
    spill: false,
  })

  const spillStore = { saveText() { return Promise.reject(new Error('unused in lifecycle test')) } }
  host.ctx.get = name => name === 'spillStore' ? spillStore : undefined
  assert.equal(options.getSpillStore(), spillStore)
  host.ctx.get = name => {
    if (name === 'spillStore') throw new Error('spill unavailable')
    return undefined
  }
  assert.equal(options.getSpillStore(), undefined)
  delete host.ctx.get
  assert.equal(options.getSpillStore(), undefined)
  await dispose()

  const defaultsHost = createEntryContext()
  const disposeDefaults = await hostEntry.apply(defaultsHost.ctx, { enabled: true, slimAutoRead: true })
  assert.equal(defaultsHost.toolRegistrations.length, 1)
  assert.deepEqual(stubState.calls.createSlimAutoReadTool.getOptions(), {
    maxRequests: 4,
    maxReadLines: 80,
    maxOutputBytes: 8192,
    alignReadLimit: true,
    spill: false,
  })
  await disposeDefaults()
})

test('slim_auto_read registration failure is contained without retaining a handle or retrying unrelated volatile updates', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const originalRegister = host.tools.register
  let attempts = 0
  host.tools.register = tool => {
    if (tool.args[0].name === 'slim_auto_read') {
      attempts += 1
      throw new Error('slim_auto_read already registered by another plugin')
    }
    return originalRegister(tool)
  }
  let slimAutoRead = true
  const dispose = await hostEntry.apply(host.ctx, {
    enabled: true,
    slimAutoRead: { get() { return slimAutoRead } },
  })

  assert.equal(typeof dispose, 'function')
  assert.equal(attempts, 1)
  assert.equal(host.activeTools().length, 0)
  assert.equal(host.toolRegistrations.length, 0)
  assert.equal(host.toolDisposals.length, 0)
  assert.equal(stubState.calls.mountOrchestrator.ctx, host.ctx)
  assert.equal(typeof stubState.calls.mountOrchestrator.deps.defineTool, 'function')
  const getSlimAutoReadTool = stubState.calls.mountOrchestrator.deps.getSlimAutoReadTool
  assert.equal(typeof getSlimAutoReadTool, 'function')
  assert.equal(getSlimAutoReadTool(), undefined, 'a failed registration leaves no owned definition')
  assert.equal(host.listeners.get('loader/volatile-update')?.size, 2)

  host.fire('loader/volatile-update', [['delegationStrategy']])
  host.fire('loader/volatile-update', [['enabled']])
  host.fire('loader/volatile-update')
  assert.equal(attempts, 1, 'unrelated or unchanged volatile updates must not retry registration')
  assert.equal(host.activeTools().length, 0)

  slimAutoRead = false
  host.fire('loader/volatile-update', [['slimAutoRead']])
  assert.equal(attempts, 1)
  slimAutoRead = true
  host.fire('loader/volatile-update', [['slimAutoRead']])
  assert.equal(attempts, 2, 'a fresh off/on preference may retry once')
  assert.equal(host.activeTools().length, 0)
  assert.equal(host.toolDisposals.length, 0, 'failed registration must not leave a stale unregister handle')

  await dispose()
  assert.deepEqual(stubState.events, [
    'createSessionSettings',
    'createUsageTracker',
    'createProgressTracker',
    'createTaskLedger',
    'mountMainEffort',
    'createTaskRegistry',
    'createDispatcher',
    'createCouncil',
    'mountOrchestrator',
    'unmount',
    'council.dispose',
    'dispatcher.dispose',
    'registry.dispose',
    'disposeMainEffort',
    'ledger.close',
    'progress.dispose',
    'tracker.dispose',
    'sessions.disposeSessions',
  ])
  assert.equal(hostEntry.getConfigStore(host.ctx), undefined)
  assert.equal([...host.listeners.values()].every(set => set.size === 0), true)
  await dispose()
  assert.equal(stubState.calls.entryEvidenceDisposed, 1)
  assert.equal(stubState.events.filter(event => event === 'unmount').length, 1)
  host.fire('loader/volatile-update')
  assert.equal(attempts, 2)
  assert.equal(host.activeTools().length, 0)
  assert.equal(host.toolDisposals.length, 0)
  assert.equal(getSlimAutoReadTool(), undefined)
})

test('slim_auto_read ownership getter becomes available only after a successful retry and never exposes stale handles', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const originalRegister = host.tools.register
  let failNext = true
  host.tools.register = tool => {
    if (tool.args[0].name === 'slim_auto_read' && failNext) {
      failNext = false
      throw new Error('slim_auto_read already registered by another plugin')
    }
    return originalRegister(tool)
  }
  let enabled = true
  let slimAutoRead = true
  const dispose = await hostEntry.apply(host.ctx, {
    enabled: { get() { return enabled } },
    slimAutoRead: { get() { return slimAutoRead } },
  })
  const getSlimAutoReadTool = stubState.calls.mountOrchestrator.deps.getSlimAutoReadTool
  assert.equal(typeof getSlimAutoReadTool, 'function')
  assert.equal(getSlimAutoReadTool(), undefined, 'failed initial registration is not exposed')
  assert.equal(host.activeTools().length, 0)

  slimAutoRead = false
  host.fire('loader/volatile-update', [['slimAutoRead']])
  assert.equal(getSlimAutoReadTool(), undefined)
  slimAutoRead = true
  host.fire('loader/volatile-update', [['slimAutoRead']])
  assert.equal(host.activeTools().length, 1)
  assert.equal(host.toolRegistrations.length, 1)
  assert.equal(getSlimAutoReadTool(), host.toolRegistrations[0])
  assert.equal(host.toolRegistrations[0].args[0].name, 'slim_auto_read')

  enabled = false
  host.fire('loader/volatile-update', [['enabled']])
  assert.equal(getSlimAutoReadTool(), undefined)
  enabled = true
  host.fire('loader/volatile-update', [['enabled']])
  assert.equal(host.activeTools().length, 1)
  assert.equal(host.toolRegistrations.length, 2)
  assert.equal(getSlimAutoReadTool(), host.toolRegistrations[1])
  assert.notEqual(getSlimAutoReadTool(), host.toolRegistrations[0])

  await dispose()
  assert.equal(getSlimAutoReadTool(), undefined)
  assert.equal(host.activeTools().length, 0)
})

test('host diagnostics publish whitelisted events and report only real config revisions', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, { enabled: false })
  const store = hostEntry.getConfigStore(host.ctx)
  const recordEvent = stubState.calls.createTaskLedger.options.recordEvent
  assert.equal(typeof recordEvent, 'function')
  assert.equal(host.evidence.length, 1, 'startup publishes the first effective snapshot')

  assert.equal(store.current().enabled, false)
  assert.equal(store.revision(), 1)
  assert.equal(host.evidence.length, 1)
  assert.equal(host.evidence[0].name, 'auto-slim/evidence')
  const firstAt = host.evidence[0].record.at
  assert.match(firstAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.deepEqual(host.evidence[0].record, {
    type: 'config.committed',
    revision: 1,
    at: firstAt,
  })

  store.current()
  store.invalidate()
  assert.equal(store.revision(), 1)
  assert.equal(host.evidence.length, 1)
  store.current()
  assert.equal(store.revision(), 2)
  assert.equal(host.evidence.length, 2)
  assert.deepEqual(host.evidence[1].record, {
    type: 'config.committed',
    revision: 2,
    at: host.evidence[1].record.at,
  })

  const secret = 'sk-body-secret-123456'
  recordEvent({
    type: 'attempt.terminal',
    revision: 4,
    taskId: 'task-1',
    attemptId: 'a1',
    childId: 'child-1',
    councilRunId: 'council-1',
    state: 'succeeded',
    stage: 'main',
    reason: 'completed',
    failureStage: 'turn',
    at: 1760000000123,
    text: secret,
    message: secret,
    error: new Error(secret),
    prompt: secret,
    token: secret,
  })
  recordEvent({
    type: 'auto.judge.used',
    taskId: 'task-2',
    at: '2026-01-02T03:04:05.000Z',
    reason: 'free text with spaces is dropped',
    extra: secret,
  })
  recordEvent({
    type: 'task.recorded',
    taskId: 'task-3',
    text: secret,
    state: 'not a code',
    stage: 7,
    reason: 'Bad Reason!',
  })
  recordEvent({ type: 'bad type with spaces', text: secret })
  recordEvent(null)
  recordEvent({ get type() { throw new Error(secret) } })

  assert.equal(host.evidence.length, 5)
  assert.deepEqual(host.evidence[2].record, {
    type: 'attempt.terminal',
    revision: 4,
    taskId: 'task-1',
    attemptId: 'a1',
    childId: 'child-1',
    councilRunId: 'council-1',
    state: 'succeeded',
    stage: 'main',
    at: new Date(1760000000123).toISOString(),
    reason: 'completed',
  })
  assert.deepEqual(host.evidence[3].record, {
    type: 'auto.judge.used',
    taskId: 'task-2',
    at: '2026-01-02T03:04:05.000Z',
  })
  assert.deepEqual(Object.keys(host.evidence[4].record).sort(), ['at', 'taskId', 'type'])
  assert.equal(host.evidence[4].record.taskId, 'task-3')
  assert.equal(JSON.stringify(host.evidence).includes(secret), false)

  host.setEvidenceFailure(true)
  assert.doesNotThrow(() => recordEvent({ type: 'task.recorded', taskId: 'task-4' }))
  store.invalidate()
  assert.doesNotThrow(() => store.current())
  assert.equal(store.revision(), 3)
  assert.equal(host.evidence.length, 5)
  host.setEvidenceFailure(false)
  store.invalidate()
  store.current()
  assert.equal(store.revision(), 4)
  assert.equal(host.evidence.length, 6)
  assert.equal(host.evidence[5].record.type, 'config.committed')
  assert.equal(host.evidence[5].record.revision, 4)

  recordEvent({
    type: 'entry.result',
    sessionId: 'sess-1',
    callId: 'call-1:ptc:2',
    rootCallId: 'call-1',
    layer: 'ptc-inner',
    state: 'blocked',
    reason: 'APPROVAL_REJECTED',
    text: secret,
    arguments: { secret },
    content: secret,
    error: new Error(secret),
  })
  const entryRecord = host.evidence[6].record
  assert.deepEqual(entryRecord, {
    type: 'entry.result',
    sessionId: 'sess-1',
    callId: 'call-1:ptc:2',
    rootCallId: 'call-1',
    layer: 'ptc-inner',
    state: 'blocked',
    reason: 'APPROVAL_REJECTED',
    at: entryRecord.at,
  })
  recordEvent({
    type: 'entry.result',
    callId: 'bad id',
    rootCallId: 'bad id',
    layer: 'native?',
    state: 'unknown',
    reason: 'Bad Reason!',
    secret,
  })
  assert.deepEqual(Object.keys(host.evidence[7].record).sort(), ['at', 'state', 'type'])
  assert.equal(JSON.stringify(host.evidence).includes(secret), false)
  for (const layer of ['native', 'ptc-inner', 'ptc-outer']) {
    recordEvent({ type: 'entry.surface', callId: 'call-2', rootCallId: 'call-2', layer, state: 'own' })
    assert.equal(host.evidence.at(-1).record.layer, layer)
  }
  for (const failureStage of ['admission', 'start', 'turn', 'teardown']) {
    recordEvent({ type: 'dispatch.phase', stage: 'pipeline', state: 'returned', failureStage, text: secret })
    const { at, ...record } = host.evidence.at(-1).record
    assert.deepEqual(record, { type: 'dispatch.phase', stage: 'pipeline', state: 'returned', failureStage })
  }
  for (const failureStage of ['unknown', 'TURN', ['turn'], secret]) {
    recordEvent({ type: 'dispatch.phase', state: 'returned', failureStage, message: secret })
    assert.deepEqual(Object.keys(host.evidence.at(-1).record).sort(), ['at', 'state', 'type'])
  }
  recordEvent({ type: 'dispatch.phase', state: 'preflight', failureStage: 'turn' })
  assert.equal('failureStage' in host.evidence.at(-1).record, false)
  assert.equal(JSON.stringify(host.evidence).includes(secret), false)

  await dispose()
  assert.equal(hostEntry.getTaskLedger(host.ctx), undefined)
})

test('a rejected promise returned by ctx.emit is handled, not left as an unhandled rejection', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, { enabled: false })
  const recordEvent = stubState.calls.createTaskLedger.options.recordEvent
  const unhandled = []
  const onUnhandled = reason => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    host.setEvidenceRejects(true)
    recordEvent({ type: 'attempt.terminal', taskId: 'task-reject' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(host.evidence.map(e => e.record.type), ['config.committed', 'attempt.terminal'])
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    host.setEvidenceRejects(false)
  }

  recordEvent({ type: 'task.recorded', taskId: 'task-recovered' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.evidence.length, 3)
  assert.equal(host.evidence.at(-1).record.type, 'task.recorded')
  await dispose()
})

test('host apply registers routes only through the optional connection service', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, {})

  assert.equal(host.injected.some(entry => entry.deps.includes('connection')), true)
  assert.equal(stubState.events.includes('usage.report'), false)
  const child = host.installConnectionChild()
  assert.equal(child.route.path, '/api/dsh-auto-slim/usage')
  assert.deepEqual(child.route.methods, ['GET'])
  assert.equal(child.route.requestBody, 'buffered')
  assert.equal(typeof child.route.fetch, 'function')
  const sessionApiCall = stubState.calls.mountSessionApi
  assert.equal(sessionApiCall.connection, child.connection)
  assert.equal(sessionApiCall.sessions, stubState.sessions)
  const progressApiCall = stubState.calls.mountProgressApi
  assert.equal(progressApiCall.connection, child.connection)
  assert.equal(progressApiCall.progress, stubState.progress)

  const request = new Request('http://localhost/api/dsh-auto-slim/usage?sessionId=session-1&refresh=1')
  const response = await child.route.fetch(request)
  assert.equal(response.status, 200)
  assert.equal(stubState.calls.report.sessionId, 'session-1')
  assert.equal(stubState.calls.report.options.refresh, true)
  assert.equal(stubState.calls.report.options.signal, request.signal)
  assert.equal(response.headers.get('cache-control'), 'no-store')

  const check = child.routes.find(route => route.path === '/api/dsh-auto-slim/model-check')
  assert.deepEqual(check.methods, ['POST'])
  assert.equal(typeof check.fetch, 'function')

  const members = child.routes.find(route => route.path === '/api/dsh-auto-slim/member-tools')
  assert.deepEqual(members.methods, ['GET'])
  const memberRequest = new Request('http://localhost' + members.path)
  host.tools.getAll = () => [{ name: 'read', description: 'private' }]
  const unavailable = await members.fetch(memberRequest)
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: 'unavailable' })

  host.ctx.agents = { list: () => [{ session: { id: 'session-1', header: {} }, ctx: host.ctx }] }
  const catalog = await members.fetch(memberRequest)
  assert.equal(catalog.status, 200)
  const groups = ['readOnly', 'librarian', 'designer', 'fixer']
  assert.deepEqual(await catalog.json(), {
    tools: [{ id: 'read', kind: 'builtin', required: groups, defaults: groups, selectable: groups }],
  })

  assert.equal(child.effects.length, 5)
  for (const cleanup of child.effects) await cleanup?.()
  assert.equal(child.disposedRoutes(), 3)
  assert.equal(stubState.events.includes('sessionApi.dispose'), true)
  assert.equal(stubState.events.includes('progressApi.dispose'), true)
  await dispose()
  assert.equal(hostEntry.getUsageTracker(host.ctx), undefined)
  assert.equal(hostEntry.getProgressTracker(host.ctx), undefined)
  assert.equal(hostEntry.getSessionSettings(host.ctx), undefined)
})

test('host apply cleans up created runtime parts when a factory fails', async () => {
  const hostEntry = await loadHostEntry()
  const cases = [
    ['createSessionSettings', ['createSessionSettings']],
    ['createUsageTracker', ['createSessionSettings', 'createUsageTracker', 'sessions.disposeSessions']],
    ['createProgressTracker', ['createSessionSettings', 'createUsageTracker', 'createProgressTracker', 'tracker.dispose', 'sessions.disposeSessions']],
    ['createTaskLedger', ['createSessionSettings', 'createUsageTracker', 'createProgressTracker', 'createTaskLedger', 'progress.dispose', 'tracker.dispose', 'sessions.disposeSessions']],
    ['mountMainEffort', ['createSessionSettings', 'createUsageTracker', 'createProgressTracker', 'createTaskLedger', 'mountMainEffort', 'ledger.close', 'progress.dispose', 'tracker.dispose', 'sessions.disposeSessions']],
    ['createTaskRegistry', ['createSessionSettings', 'createUsageTracker', 'createProgressTracker', 'createTaskLedger', 'mountMainEffort', 'createTaskRegistry', 'disposeMainEffort', 'ledger.close', 'progress.dispose', 'tracker.dispose', 'sessions.disposeSessions']],
    ['createDispatcher', ['createSessionSettings', 'createUsageTracker', 'createProgressTracker', 'createTaskLedger', 'mountMainEffort', 'createTaskRegistry', 'createDispatcher', 'registry.dispose', 'disposeMainEffort', 'ledger.close', 'progress.dispose', 'tracker.dispose', 'sessions.disposeSessions']],
    ['createCouncil', ['createSessionSettings', 'createUsageTracker', 'createProgressTracker', 'createTaskLedger', 'mountMainEffort', 'createTaskRegistry', 'createDispatcher', 'createCouncil', 'dispatcher.dispose', 'registry.dispose', 'disposeMainEffort', 'ledger.close', 'progress.dispose', 'tracker.dispose', 'sessions.disposeSessions']],
    ['mountOrchestrator', ['createSessionSettings', 'createUsageTracker', 'createProgressTracker', 'createTaskLedger', 'mountMainEffort', 'createTaskRegistry', 'createDispatcher', 'createCouncil', 'mountOrchestrator', 'council.dispose', 'dispatcher.dispose', 'registry.dispose', 'disposeMainEffort', 'ledger.close', 'progress.dispose', 'tracker.dispose', 'sessions.disposeSessions']],
  ]
  for (const [failOn, expectedEvents] of cases) {
    resetStubState()
    stubState.failOn = failOn
    const host = createEntryContext()
    await assert.rejects(hostEntry.apply(host.ctx, {}), new RegExp(`${failOn} failed`))
    assert.deepEqual(stubState.events, expectedEvents, failOn)
    assert.equal([...host.listeners.values()].every(set => set.size === 0), true, failOn)
    assert.equal(hostEntry.getConfigStore(host.ctx), undefined, failOn)
    assert.equal(hostEntry.getUsageTracker(host.ctx), undefined, failOn)
    assert.equal(hostEntry.getSessionSettings(host.ctx), undefined, failOn)
  }
})

test('host entry contains throwing and rejecting progress observers', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, {})
  const onProgress = stubState.calls.createDispatcher.options.onProgress
  const onMessageProgress = stubState.calls.createDispatcher.options.onMessageProgress
  const onLedgerProgress = stubState.calls.createTaskLedger.options.onProgress
  const unhandled = []
  const onUnhandled = reason => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const signal = { parentId: 'p1', taskId: 't1', role: 'explorer', stage: 'waiting' }
    stubState.failOn = 'progress.onProgress'
    assert.doesNotThrow(() => onProgress(signal))
    assert.deepEqual(stubState.calls.progressProgressEvent, signal)
    stubState.failOn = undefined
    const receipt = { parentId: 'p1', taskId: 't1', childId: 'c1', messageId: 'm1', state: 'queued', at: 1 }
    stubState.failOn = 'progress.onMessageProgress'
    assert.doesNotThrow(() => onMessageProgress(receipt))
    assert.deepEqual(stubState.calls.progressMessageEvent, receipt)
    stubState.failOn = undefined
    stubState.progressRejects = true
    assert.doesNotThrow(() => onProgress(signal))
    assert.doesNotThrow(() => onMessageProgress(receipt))
    assert.doesNotThrow(() => onLedgerProgress({ type: 'attempt.judge', taskId: 't1' }))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
    stubState.failOn = 'progress.onLedgerEvent'
    stubState.progressRejects = false
    assert.doesNotThrow(() => onLedgerProgress({ type: 'attempt.judge', taskId: 't2' }))
  } finally {
    process.off('unhandledRejection', onUnhandled)
    stubState.failOn = undefined
    stubState.progressRejects = false
  }
  await dispose()
})

test('host apply continues reverse-order teardown when a disposer throws', async () => {
  const hostEntry = await loadHostEntry()
  for (const failOn of ['unmount', 'council.dispose', 'disposeMainEffort', 'ledger.close', 'progress.dispose', 'tracker.dispose', 'sessions.disposeSessions']) {
    resetStubState()
    const host = createEntryContext()
    const dispose = await hostEntry.apply(host.ctx, {})
    stubState.failOn = failOn
    const failure = new RegExp(`${failOn} failed`)

    await assert.rejects(dispose(), failure)
    assert.deepEqual(stubState.events, [
      'createSessionSettings',
      'createUsageTracker',
      'createProgressTracker',
      'createTaskLedger',
      'mountMainEffort',
      'createTaskRegistry',
      'createDispatcher',
      'createCouncil',
      'mountOrchestrator',
      ...HOST_TEARDOWN_EVENTS,
    ])
    assert.equal([...host.listeners.values()].every(set => set.size === 0), true, failOn)
    assert.equal(hostEntry.getConfigStore(host.ctx), undefined, failOn)
    assert.equal(hostEntry.getUsageTracker(host.ctx), undefined, failOn)
    assert.equal(hostEntry.getProgressTracker(host.ctx), undefined, failOn)
    assert.equal(hostEntry.getSessionSettings(host.ctx), undefined, failOn)
    await assert.rejects(dispose(), failure)
    assert.equal(stubState.events.length, 18)
  }
})

test('host apply shares one disposal promise across synchronous unmount reentry', async t => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  // Count calls to the handles, not just successful deletions from the host's Sets.
  const removals = []
  const track = register => (...args) => {
    const remove = t.mock.fn(register(...args))
    removals.push([args[0].name ?? args[0], remove])
    return remove
  }
  host.ctx.on = track(host.ctx.on)
  host.tools.register = track(host.tools.register)
  const dispose = await hostEntry.apply(host.ctx, {})
  const start = stubState.events.length
  stubState.registry.freeze = () => { stubState.events.push('registry.freeze') }
  const disposeAuto = t.mock.method(stubState.calls.mountMainEffort.options.autoUsage, 'dispose')
  let reentrant
  stubState.calls.mountOrchestrator.onUnmount = () => {
    // Capture only: awaiting or returning the in-flight disposal would make it wait on itself.
    reentrant = dispose()
  }

  const first = dispose()
  const firstStep = stubState.events[start]
  const second = dispose()
  await Promise.all([first, second, reentrant])
  assert.ok(first instanceof Promise)
  assert.equal(firstStep, 'registry.freeze', 'admission freezes before dispose returns')
  assert.equal(second, first)
  assert.deepEqual({
    samePromise: reentrant === first,
    steps: stubState.events.slice(start),
    entryEvidence: stubState.calls.entryEvidenceDisposed,
    autoUsage: disposeAuto.mock.callCount(),
  }, {
    samePromise: true,
    steps: ['registry.freeze', ...HOST_TEARDOWN_EVENTS],
    entryEvidence: 1,
    autoUsage: 1,
  })
  for (const [name, remove] of removals) assert.equal(remove.mock.callCount(), 1, name)
  assert.equal(host.toolRegistrations.length, 1)
  assert.deepEqual(host.toolDisposals, host.toolRegistrations)
  assert.equal([...host.listeners.values()].every(set => set.size === 0), true)
  assert.equal(hostEntry.getConfigStore(host.ctx), undefined)
})

test('host abort drains dispatch before the fiber releases its event listeners', async () => {
  resetStubState()
  const entry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await entry.apply(host.ctx, {})
  const dispatcher = stubState.dispatcher
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  dispatcher.dispose = () => { started.resolve(); return gate.promise }
  host.fiber.abort()
  let cleared = false
  const effects = Promise.allSettled(host.fiber.tasks).then(() => { cleared = true })
  await started.promise
  assert.equal(cleared, false)
  gate.resolve()
  await effects
  assert.equal(stubState.registry.released, true)
  await dispose()
})

test('host reload publishes only after dispatcher drain and survives unrelated cleanup errors', async t => {
  for (const failure of ['dispatcher.dispose', 'progress.dispose']) await t.test(failure, async () => {
    resetStubState()
    const entry = await loadHostEntry()
    const host = createEntryContext()
    host.ctx[Symbol.for('cordis.root')] = {}
    const dispose = await entry.apply(host.ctx, {})
    const work = { parentId: 'root', role: 'fixer', taskId: 'task', attemptId: 'a1', childId: 'child' }
    const old = stubState.registry
    stubState.dispatcher.takeReloadHandoffs = () => [work]
    stubState.failOn = failure
    await assert.rejects(dispose(), error => error.message === `${failure} failed`)
    assert.equal(old.released === true, failure !== 'dispatcher.dispose')
    stubState.failOn = undefined
    const close = await entry.apply(host.ctx, {})
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(stubState.dispatcher.recovered, failure === 'dispatcher.dispose' ? [] : [work])
    await close()
  })
})

test('host apply preserves the first teardown error and isolates a reload from stale listeners', async t => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, {})
  const oldUpdates = [...host.listeners.get('loader/volatile-update')]
  const oldStore = hostEntry.getConfigStore(host.ctx)
  const [oldTool] = host.activeTools()
  const start = stubState.events.length
  const failure = new Error('first unmount failure')
  stubState.calls.mountOrchestrator.onUnmount = () => { throw failure }
  stubState.failOn = 'dispatcher.dispose' // also rejects asynchronously
  const closing = dispose()
  await assert.rejects(closing, error => error === failure)
  assert.deepEqual(stubState.events.slice(start), HOST_TEARDOWN_EVENTS)
  assert.equal(stubState.calls.entryEvidenceDisposed, 1)
  assert.equal(hostEntry.getConfigStore(host.ctx), undefined)
  assert.deepEqual(host.toolDisposals, [oldTool])
  assert.equal([...host.listeners.values()].every(set => set.size === 0), true)

  stubState.failOn = undefined
  let enabled = false
  const disposeNew = await hostEntry.apply(host.ctx, { enabled: { get: () => enabled } })
  t.after(disposeNew)
  const store = hostEntry.getConfigStore(host.ctx)
  assert.notEqual(store, oldStore)
  const before = host.evidence.length
  enabled = true
  for (const update of oldUpdates) update([['enabled']])
  assert.equal(dispose(), closing)
  assert.equal(host.evidence.length, before)
  assert.equal(oldStore.revision(), 1)
  assert.equal(store.revision(), 1)
  assert.deepEqual(host.activeTools(), [])

  host.fire('loader/volatile-update', [['enabled']])
  assert.equal(hostEntry.getConfigStore(host.ctx), store)
  assert.equal(store.revision(), 2)
  assert.deepEqual(host.evidence.slice(before).map(({ record }) => record.type), ['config.committed'])
  assert.equal(host.activeTools().length, 1)
  assert.notEqual(host.activeTools()[0], oldTool)
  assert.equal(host.activeTools()[0], stubState.calls.mountOrchestrator.deps.getSlimAutoReadTool())
})

test('delegation docs distinguish transport failures and give the current pipeline handoff limit', () => {
  const limit = PIPELINE_PREVIOUS_RESULT_LIMIT.toLocaleString('en-US')
  for (const file of ['README.md', 'README_en.md', 'DESIGN.md']) {
    const doc = readFileSync(join(ROOT, file), 'utf8')
    assert.match(doc, /`failureClass`.*`provider-transport`.*`delivery-unknown`/, file)
    assert.match(doc, new RegExp('`pipeline`.*' + limit), file)
  }
})

test('NOTICE attributes runtime derivatives and marks upstream/ repo-only', () => {
  const notice = readFileSync(join(ROOT, 'NOTICE'), 'utf8')
  assert.match(notice, /lib\/normalize-config\.js is a modified derivative of config\.js/)
  assert.match(notice, /lib\/roles\.js is condensed from upstream\/specialists\.js/)
  assert.match(notice, /lib\/orchestrator\.js is derived in part from\s+delegation\.js/)
  assert.match(notice, /upstream\/ directory is retained in this repository as\s+a development reference only/)
  assert.match(notice, /not included in the published package/)
})

test('runtime code stays in index.js and lib/ and imports no unwired upstream baseline', () => {
  const runtimeFiles = ['index.js', ...readdirSync(join(ROOT, 'lib'))
    .filter(name => name.endsWith('.js'))
    .map(name => join('lib', name))]
  for (const file of runtimeFiles) {
    const source = readFileSync(join(ROOT, file), 'utf8')
    for (const specifier of importSpecifiers(source)) {
      assert.equal(/(?:^|\/)upstream(?:\/|$)/.test(specifier), false, `${file} imports ${specifier}`)
      if (file === 'index.js') {
        assert.equal(specifier.startsWith('./lib/'), true, `index.js import ${specifier} must resolve under lib/`)
      }
    }
  }
  const indexImports = importSpecifiers(readFileSync(join(ROOT, 'index.js'), 'utf8'))
  assert.equal(indexImports.length > 0, true, 'index.js must have detectably parsed imports')
})

test('scripts wire unit tests, regression/perf selections and the gated host check', () => {
  const scripts = manifest.scripts ?? {}
  assert.equal(typeof scripts.test, 'string')
  assert.match(scripts['test:host'], /scripts\/run-host-test\.mjs/)
  assert.equal(existsSync(RUN_HOST_TEST), true)

  assert.match(scripts['test:regression'], /test\/select-route\.test\.mjs/)
  assert.match(scripts['test:regression'], /test\/config-snapshot\.test\.mjs/)
  assert.match(scripts['test:regression'], /test\/subagent-events\.test\.mjs/)

  assert.match(scripts['test:perf'], /test\/config-snapshot\.test\.mjs/)
  assert.doesNotMatch(scripts['test:perf'], /bench/i)

  assert.match(scripts.check, /(?:npm test|node --test)/)
  assert.match(scripts.check, /(?:run-host-test\.mjs|test:host)/)
  assert.match(scripts.check, /&&/)
  assert.match(scripts['check:release'], /run-host-test\.mjs --require-host/)
})

test('host gate skips explicitly when neither --host nor DSH_HOST_ROOT is configured', () => {
  for (const hostRoot of [undefined, '', '   ']) {
    const result = runHostGate({ hostRoot })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /test:host: SKIP/)
    assert.equal(result.stdout.includes('PASS'), false)
    assert.equal(result.stderr, '')
  }
})

test('the isolated host smoke ships all of its local probe sources', () => {
  const script = join(ROOT, 'scripts', 'smoke-host.mjs')
  const probes = importSpecifiers(readFileSync(script, 'utf8')).filter(specifier => specifier.startsWith('./'))
  assert.ok(probes.includes('./probe-ptc.mjs'), 'PTC compatibility is required for host smoke')
  assert.ok(probes.includes('./probe-ledger.mjs'), 'durable ledger verification is required for host smoke')
  for (const specifier of probes) {
    assert.ok(existsSync(resolve(dirname(script), specifier)), `${specifier} must be included with the host smoke source`)
  }
})

test('strict host gate requires a host and validates explicit host options', () => {
  const missingInstallation = join(ROOT, 'test')
  for (const hostRoot of [undefined, '', '   ']) {
    const result = runHostGate({ args: ['--require-host'], hostRoot })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /FAILED.*--require-host.*--host.*DSH_HOST_ROOT/)
    assert.doesNotMatch(result.stdout, /SKIP|PASS/)
  }
  const explicitEmpty = runHostGate({ args: ['--require-host', '--host', '  '], hostRoot: missingInstallation })
  assert.ifError(explicitEmpty.error)
  assert.equal(explicitEmpty.status, 1, explicitEmpty.stderr)
  assert.match(explicitEmpty.stderr, /--host needs a directory/)
  for (const options of [
    { args: ['--require-host', '--host', missingInstallation] },
    { args: ['--require-host'], hostRoot: missingInstallation },
  ]) {
    const result = runHostGate(options)
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /DSH host manifest not found/)
    assert.doesNotMatch(result.stdout, /SKIP|PASS/)
  }
})

test('host gate fails for explicit invalid configuration instead of skipping', () => {
  const missing = mkdtempSync(join(tmpdir(), 'dsh-auto-slim-no-host-'))
  try {
    const cases = [
      { args: ['--host'] },
      { args: ['--host', ''] },
      { args: ['--bogus'] },
      { args: ['--host', missing] },
      { hostRoot: missing },
    ]
    for (const { args = [], hostRoot } of cases) {
      const result = runHostGate({ args, hostRoot })
      const label = JSON.stringify({ args, hostRoot })
      assert.notEqual(result.status, 0, `explicit configuration must fail: ${label}`)
      assert.equal(result.stdout.includes('SKIP'), false, `explicit configuration must not skip: ${label}`)
      assert.notEqual(result.stderr.trim(), '', `explicit failure should report on stderr: ${label}`)
    }
  } finally {
    rmSync(missing, { recursive: true, force: true })
  }
})
