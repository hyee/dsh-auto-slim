#!/usr/bin/env node
/**
 * Run the real-host smoke test only when a DSH host root is explicitly
 * configured with --host or DSH_HOST_ROOT. With neither, print SKIP and exit
 * 0 by default, or fail with --require-host. A configured host's smoke failure
 * always exits non-zero, never SKIP.
 *
 * Usage:
 *   node scripts/run-host-test.mjs [--require-host] [--host <dsh-install-root>] [--keep]
 *   DSH_HOST_ROOT=F:/dsh node scripts/run-host-test.mjs --require-host
 *   npm run test:host -- --require-host --host F:/dsh
 *
 * --keep retains the isolated smoke profile for inspection.
 * --host overrides DSH_HOST_ROOT; an explicitly blank value is an error.
 * The host root contains node_modules/@deepseek-ai/dsh, e.g. F:/dsh.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const SMOKE = join(dirname(fileURLToPath(import.meta.url)), 'smoke-host.mjs')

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
  const result = spawnSync(process.execPath, smokeArgs, { stdio: 'inherit' })
  if (result.error !== undefined) {
    process.stderr.write(`test:host: FAILED — ${result.error.message}\n`)
    return 1
  }
  return result.status ?? 1
}

process.exitCode = main()
