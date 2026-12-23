// Package maintenance tests: publish scope, runtime dependency boundaries,
// host entry Config/apply wiring, script wiring, and the explicit host gate's
// skip/fail behavior. They never boot DSH, install dependencies, or touch a
// real host; only host peers and runtime factories are substituted for the
// entry checks.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as indexEntry from '../index.js'
import { defaultConfig } from '../lib/normalize-config.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const RUN_HOST_TEST = join(ROOT, 'scripts', 'run-host-test.mjs')

/** Import specifiers from static import/export-from and dynamic import only. */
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
  'specialistsFirst',
  'delegationStrategy',
  'activeScheme',
  'schemes',
  'externalToolPolicies',
]

const STUB_STATE_KEY = '__dshAutoSlimPackageTestStubs'

const stubState = {
  events: [],
  calls: {},
  failOn: undefined,
  registry: null,
  dispatcher: null,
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
  stubState.conflicts = []
}

// The host provides schemastery at runtime; this generic chainable stub lets
// the entry and future Config additions execute without installing or
// resolving host packages.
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
export function createTaskRegistry() {
  state.events.push('createTaskRegistry')
  if (state.failOn === 'createTaskRegistry') throw new Error('createTaskRegistry failed')
  const registry = {
    dispose() {
      state.events.push('registry.dispose')
      if (state.failOn === 'registry.dispose') throw new Error('registry.dispose failed')
    },
  }
  state.registry = registry
  return registry
}
`

const DISPATCHER_STUB = `
const state = globalThis[${JSON.stringify(STUB_STATE_KEY)}]
export function createDispatcher(ctx, store, registry) {
  state.events.push('createDispatcher')
  state.calls.createDispatcher = { ctx, store, registry }
  if (state.failOn === 'createDispatcher') throw new Error('createDispatcher failed')
  const dispatcher = {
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
  state.calls.mountOrchestrator = { ctx, store, deps }
  if (state.failOn === 'mountOrchestrator') throw new Error('mountOrchestrator failed')
  return function unmountOrchestrator() {
    state.events.push('unmount')
    if (state.failOn === 'unmount') throw new Error('unmount failed')
  }
}
`

const STUB_URLS = new Map(Object.entries({
  '@deepseek-ai/schemastery': SCHEMA_STUB,
  '@deepseek-ai/dsh-tools': TOOLS_STUB,
  './task-registry.js': TASK_REGISTRY_STUB,
  './dispatcher.js': DISPATCHER_STUB,
  './compatibility.js': COMPATIBILITY_STUB,
  './orchestrator.js': ORCHESTRATOR_STUB,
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
        return await import('../lib/host-entry.js')
      } finally {
        hooks.deregister()
      }
    })()
  }
  return hostEntryPromise
}

function createEntryContext() {
  const listeners = new Map()
  const injected = []
  const configureCalls = []
  let rootEffects = 0
  const fiber = { marker: 'plugin-fiber' }
  const ctx = {
    fiber,
    on(name, listener) {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    },
    emit() {},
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
      injected[0].callback(child)
      return effects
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
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.engines?.dsh, '0.3.0-rc.4')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')

  const files = manifest.files
  assert.equal(Array.isArray(files), true)
  for (const required of ['index.js', 'client.js', 'lib/', 'cordis.patch.yml', 'LICENSE', 'NOTICE']) {
    assert.equal(files.includes(required), true, `files must include ${required}`)
  }
  for (const entry of files) {
    // The unwired upstream baseline, tests, and local scripts are not shipped.
    assert.equal(/^(?:upstream|test|scripts)\/?/.test(entry), false, `files must not include ${entry}`)
    assert.equal(existsSync(join(ROOT, entry)), true, `files entry must exist: ${entry}`)
  }
  assert.equal(existsSync(join(ROOT, 'LICENSE')), true)
  assert.equal(existsSync(join(ROOT, 'NOTICE')), true)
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

test('client half declares its web module dependencies and ships client.js', () => {
  assert.equal(manifest.files.includes('client.js'), true)
  assert.equal(manifest.exports?.['./client'], './client.js')
  assert.deepEqual(manifest.dsh?.client, {
    platform: 'web',
    inject: [
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-api-remotes',
    ],
  })
})

test('host entry exports Config, required inject services and the index runtime surface', async () => {
  const hostEntry = await loadHostEntry()
  assert.equal(hostEntry.name, indexEntry.name)
  assert.equal(hostEntry.getConfigStore, indexEntry.getConfigStore)
  assert.equal(hostEntry.selectRoute, indexEntry.selectRoute)
  assert.equal(typeof hostEntry.apply, 'function')
  assert.notEqual(hostEntry.apply, indexEntry.apply)
  assert.deepEqual(hostEntry.inject, ['llm', 'subagents'])

  assert.equal(hostEntry.Config.kind, 'object')
  const fields = hostEntry.Config.payload
  for (const field of HOST_CONFIG_FIELDS) {
    assert.equal(Object.hasOwn(fields, field), true, `Config must declare ${field}`)
    assert.equal(fields[field].volatileFlag, true, `${field} must be volatile`)
  }
  assert.equal(fields.enabled.defaultValue, true)
  assert.equal(fields.specialistsFirst.defaultValue, true)
  assert.equal(fields.delegationStrategy.defaultValue, 'balanced')
  assert.deepEqual(fields.delegationStrategy.payload.map(node => node.payload), ['conservative', 'balanced', 'aggressive'])
  assert.equal(fields.activeScheme.defaultValue, 'default')
  assert.deepEqual(fields.schemes.defaultValue, defaultConfig().schemes)
  assert.deepEqual(fields.externalToolPolicies.defaultValue, {})
})

test('host apply mounts runtime wiring, keeps settings optional, and unmounts in reverse order', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, { enabled: false })

  assert.equal(typeof dispose, 'function')
  assert.equal(host.rootEffects(), 0)
  assert.equal(host.injected.length, 1)
  assert.deepEqual(host.injected[0].deps, ['settings', 'clientModules'])
  assert.equal(host.configureCalls.length, 0)
  assert.deepEqual(stubState.events, ['createTaskRegistry', 'createDispatcher', 'mountOrchestrator'])
  assert.equal(host.listeners.get('loader/volatile-update')?.size, 1)
  assert.deepEqual([...host.listeners.keys()].sort(), [
    'llm/stream',
    'loader/volatile-update',
    'session/event',
    'subagent/end',
    'subagent/start',
  ])
  const store = hostEntry.getConfigStore(host.ctx)
  assert.notEqual(store, undefined)
  assert.equal(store.current().enabled, false)

  const dispatcherCall = stubState.calls.createDispatcher
  assert.equal(dispatcherCall.ctx, host.ctx)
  assert.equal(dispatcherCall.store, store)
  assert.equal(dispatcherCall.registry, stubState.registry)
  const mountCall = stubState.calls.mountOrchestrator
  assert.equal(mountCall.ctx, host.ctx)
  assert.equal(mountCall.store, store)
  assert.deepEqual(Object.keys(mountCall.deps).sort(), ['defineTool', 'detectConflicts', 'dispatcher', 'registry'])
  assert.equal(mountCall.deps.defineTool, stubState.defineTool)
  assert.equal(mountCall.deps.dispatcher, stubState.dispatcher)
  assert.equal(mountCall.deps.registry, stubState.registry)
  assert.equal(typeof stubState.detectConflicts, 'function')
  assert.equal(mountCall.deps.detectConflicts, stubState.detectConflicts)

  const effects = host.installSettingsChild()
  assert.deepEqual(host.configureCalls, [{ options: { auto: false }, owner: host.fiber }])
  assert.equal(effects.length, 1)

  await dispose()
  assert.deepEqual(stubState.events, [
    'createTaskRegistry',
    'createDispatcher',
    'mountOrchestrator',
    'unmount',
    'dispatcher.dispose',
    'registry.dispose',
  ])
  assert.equal([...host.listeners.values()].every(set => set.size === 0), true)
  assert.equal(hostEntry.getConfigStore(host.ctx), undefined)

  await dispose()
  assert.equal(stubState.events.length, 6)
})

test('host apply cleans up created runtime parts when a factory fails', async () => {
  const hostEntry = await loadHostEntry()
  const cases = [
    ['createTaskRegistry', ['createTaskRegistry']],
    ['createDispatcher', ['createTaskRegistry', 'createDispatcher', 'registry.dispose']],
    ['mountOrchestrator', ['createTaskRegistry', 'createDispatcher', 'mountOrchestrator', 'dispatcher.dispose', 'registry.dispose']],
  ]
  for (const [failOn, expectedEvents] of cases) {
    resetStubState()
    stubState.failOn = failOn
    const host = createEntryContext()
    await assert.rejects(hostEntry.apply(host.ctx, {}), new RegExp(`${failOn} failed`))
    assert.deepEqual(stubState.events, expectedEvents, failOn)
    assert.equal([...host.listeners.values()].every(set => set.size === 0), true, failOn)
    assert.equal(hostEntry.getConfigStore(host.ctx), undefined, failOn)
  }
})

test('host apply continues reverse-order teardown when a disposer throws', async () => {
  resetStubState()
  const hostEntry = await loadHostEntry()
  const host = createEntryContext()
  const dispose = await hostEntry.apply(host.ctx, {})

  stubState.failOn = 'unmount'
  await assert.rejects(dispose(), /unmount failed/)
  assert.deepEqual(stubState.events, [
    'createTaskRegistry',
    'createDispatcher',
    'mountOrchestrator',
    'unmount',
    'dispatcher.dispose',
    'registry.dispose',
  ])
  assert.equal([...host.listeners.values()].every(set => set.size === 0), true)
  assert.equal(hostEntry.getConfigStore(host.ctx), undefined)
  await assert.rejects(dispose(), /unmount failed/)
  assert.equal(stubState.events.length, 6)
})

test('NOTICE attributes the runtime normalizer and marks upstream/ repo-only', () => {
  const notice = readFileSync(join(ROOT, 'NOTICE'), 'utf8')
  assert.match(notice, /lib\/normalize-config\.js is a modified derivative of config\.js/)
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
      // Only real import/export statements count; attribution comments may name upstream/.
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

  // Regression covers both documented failure modes and subagent lifecycle observation.
  assert.match(scripts['test:regression'], /test\/select-route\.test\.mjs/)
  assert.match(scripts['test:regression'], /test\/config-snapshot\.test\.mjs/)
  assert.match(scripts['test:regression'], /test\/subagent-events\.test\.mjs/)

  // test:perf is a read-count/invalidation selection, not a timing benchmark.
  assert.match(scripts['test:perf'], /test\/config-snapshot\.test\.mjs/)
  assert.doesNotMatch(scripts['test:perf'], /bench/i)

  // check runs the automatic unit tests and the gated host smoke.
  assert.match(scripts.check, /(?:npm test|node --test)/)
  assert.match(scripts.check, /(?:run-host-test\.mjs|test:host)/)
  assert.match(scripts.check, /&&/)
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
