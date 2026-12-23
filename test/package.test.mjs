// Package maintenance tests: publish scope, runtime dependency boundaries,
// script wiring, and the explicit host gate's skip/fail behavior. They never
// boot DSH or touch a real host.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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
  for (const required of ['index.js', 'lib/', 'cordis.patch.yml', 'LICENSE', 'NOTICE']) {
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

test('package root resolves to the host entry and schemastery is a host-provided peer', () => {
  assert.equal(normalizeEntryPath(manifest.main), 'lib/host-entry.js')
  assert.equal(manifest.exports?.['.'], './lib/host-entry.js')
  assert.equal(existsSync(join(ROOT, 'lib', 'host-entry.js')), true)

  const schemastery = manifest.peerDependencies?.['@deepseek-ai/schemastery']
  assert.equal(typeof schemastery, 'string')
  assert.notEqual(schemastery.trim(), '')
  assert.equal(manifest.dependencies?.['@deepseek-ai/schemastery'], undefined)
})

test('host entry declares six volatile config fields and re-exports the runtime surface', () => {
  const source = readFileSync(join(ROOT, 'lib', 'host-entry.js'), 'utf8')
  assert.match(source, /^import z from ['"]@deepseek-ai\/schemastery['"]$/m)

  const configStart = source.indexOf('export const Config = z.object({')
  assert.notEqual(configStart, -1, 'Config must be declared as a z.object')
  const configEnd = source.indexOf('\n})', configStart)
  assert.notEqual(configEnd, -1, 'Config declaration must close')
  const configBlock = source.slice(configStart, configEnd)
  const fields = [...configBlock.matchAll(/^\s{2}([A-Za-z_$][\w$]*):/gm)].map(match => match[1])
  assert.deepEqual(fields.sort(), [...HOST_CONFIG_FIELDS].sort())
  for (const field of HOST_CONFIG_FIELDS) {
    const line = configBlock.match(new RegExp(`^\\s{2}${field}:.*$`, 'm'))?.[0] ?? ''
    assert.match(line, /\.volatile\(\)/, `Config.${field} must be volatile`)
  }

  const indexExport = source.match(/export\s*\{([^}]*)\}\s*from\s*['"]\.\.\/index\.js['"]/)
  assert.notEqual(indexExport, null, 'host entry must explicitly re-export from index.js')
  const names = indexExport[1].split(',').map(name => name.trim()).filter(Boolean)
  assert.deepEqual(names.sort(), ['apply', 'getConfigStore', 'name', 'selectRoute'])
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
