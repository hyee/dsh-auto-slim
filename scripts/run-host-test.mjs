#!/usr/bin/env node
/**
 * Run the real-host smoke test only when a DSH host root is explicitly
 * configured with --host or DSH_HOST_ROOT. With neither, print SKIP and exit
 * 0; an explicit host that fails the smoke run exits non-zero instead of
 * turning into a skip.
 *
 * Usage:
 *   node scripts/run-host-test.mjs [--host <dsh-install-root>]
 *   DSH_HOST_ROOT=F:/dsh node scripts/run-host-test.mjs
 *   npm run test:host -- --host F:/dsh
 *
 * --host overrides DSH_HOST_ROOT; whitespace-only values count as not
 * configured. The host root is the directory containing
 * node_modules/@deepseek-ai/dsh, e.g. F:/dsh.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const SMOKE = join(dirname(fileURLToPath(import.meta.url)), 'smoke-host.mjs')

function main() {
  let host
  try {
    ({ values: { host } } = parseArgs({
      args: process.argv.slice(2),
      options: { host: { type: 'string' } },
    }))
  } catch (error) {
    process.stderr.write(`test:host: ${error.message}\n`)
    return 1
  }

  const explicit = host !== undefined
  const configured = (explicit ? host : process.env.DSH_HOST_ROOT ?? '').trim()
  if (configured === '') {
    if (!explicit) {
      process.stdout.write('test:host: SKIP — no DSH host configured; pass --host <dsh-install-root> or set DSH_HOST_ROOT to run the host gate.\n')
      return 0
    }
    process.stderr.write('test:host: FAILED — --host needs a directory\n')
    return 1
  }

  const result = spawnSync(process.execPath, [SMOKE, '--host', configured], { stdio: 'inherit' })
  if (result.error !== undefined) {
    process.stderr.write(`test:host: FAILED — ${result.error.message}\n`)
    return 1
  }
  return result.status ?? 1
}

process.exitCode = main()
