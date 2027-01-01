import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readHost } from '../scripts/smoke-host.mjs'

test('host preflight validates the CLI package at either supported root', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-auto-slim-host-gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cli = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(cli, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'installation' }))
  const manifest = join(cli, 'package.json')
  const name = '@deepseek-ai/dsh'
  for (const version of ['0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2']) {
    writeFileSync(manifest, JSON.stringify({ name, version }))
    assert.equal(readHost(root).version, version)
    assert.equal(readHost(cli).version, version)
  }
  assert.throws(() => readHost(join(cli, 'missing')), /DSH host manifest not found/)
  for (const invalid of [{ name: 'other', version: '0.4.0-rc.1' }, { name, version: '0.4.1-alpha.1' }]) {
    writeFileSync(manifest, JSON.stringify(invalid))
    assert.throws(() => readHost(root), /expected @deepseek-ai\/dsh/)
    assert.throws(() => readHost(cli), /expected @deepseek-ai\/dsh/)
  }
})
