#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const SMOKE = join(SCRIPTS, 'smoke-host.mjs')
const SLIM_AUTO_READ_HOST_TEST = join(SCRIPTS, '..', 'test', 'slim-auto-read-host.test.mjs')

function main() {
  let options
  try {
    ({ values: options } = parseArgs({
      args: process.argv.slice(2),
      options: {
        host: { type: 'string' },
        'require-host': { type: 'boolean' },
        keep: { type: 'boolean' },
      },
    }))
  } catch (error) {
    process.stderr.write(`test:host: ${error.message}\n`)
    return 1
  }

  const explicit = options.host !== undefined
  const configured = (explicit ? options.host : process.env.DSH_HOST_ROOT ?? '').trim()
  if (configured === '') {
    if (explicit) {
      process.stderr.write('test:host: FAILED — --host needs a directory\n')
      return 1
    }
    if (options['require-host']) {
      process.stderr.write('test:host: FAILED — --require-host requires --host <dsh-install-root> or DSH_HOST_ROOT.\n')
      return 1
    }
    process.stdout.write('test:host: SKIP — no DSH host configured; pass --host <dsh-install-root> or set DSH_HOST_ROOT to run the host gate.\n')
    return 0
  }

  const smokeArgs = [SMOKE, '--host', configured]
  if (options.keep) smokeArgs.push('--keep')
  const env = { ...process.env, DSH_HOST_ROOT: configured }
  delete env.NODE_TEST_CONTEXT
  const smoke = spawnSync(process.execPath, smokeArgs, { env, stdio: 'inherit' })
  if (smoke.error !== undefined) {
    process.stderr.write(`test:host: FAILED — ${smoke.error.message}\n`)
    return 1
  }
  if (smoke.status !== 0) return smoke.status ?? 1
  const probe = spawnSync(process.execPath, ['--test', SLIM_AUTO_READ_HOST_TEST], { env, stdio: 'inherit' })
  if (probe.error !== undefined) {
    process.stderr.write(`test:host: FAILED — ${probe.error.message}\n`)
    return 1
  }
  return probe.status ?? 1
}

process.exitCode = main()
