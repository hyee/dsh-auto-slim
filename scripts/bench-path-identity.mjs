#!/usr/bin/env node
// Reproducible microbenchmark for physical path identity resolution.
// Usage: node scripts/bench-path-identity.mjs [iterations]
// Uses a temporary directory on this machine only; never touches user files.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, lstatSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createPathResolver, resolvePhysicalPath } from '../lib/path-identity.js'

const iterations = Math.max(50, Number.parseInt(process.argv[2] ?? '2000', 10) || 2000)
const root = mkdtempSync(join(tmpdir(), 'dsh-auto-slim-pathbench-'))
const existingDir = join(root, 'existing', 'nested')
mkdirSync(existingDir, { recursive: true })
const existingFile = join(existingDir, 'file.txt')
writeFileSync(existingFile, 'x')
const missingLeaf = join(existingDir, 'new-file.txt')
const missingDeep = join(existingDir, 'a', 'b', 'c', 'd', 'new-file.txt')

function percentile(sorted, fraction) {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return sorted[index]
}

function measure(label, input) {
  for (let index = 0; index < Math.min(200, iterations); index += 1) resolvePhysicalPath(input, root)
  const samples = new Array(iterations)
  const started = performance.now()
  for (let index = 0; index < iterations; index += 1) {
    const at = performance.now()
    const resolved = resolvePhysicalPath(input, root)
    samples[index] = performance.now() - at
    if (resolved === undefined) throw new Error(`resolution failed for ${label}: ${input}`)
  }
  const totalMs = performance.now() - started
  samples.sort((left, right) => left - right)
  return {
    case: label,
    iterations,
    totalMs: Number(totalMs.toFixed(2)),
    meanMs: Number((totalMs / iterations).toFixed(4)),
    p50Ms: Number(percentile(samples, 0.5).toFixed(4)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(4)),
    p99Ms: Number(percentile(samples, 0.99).toFixed(4)),
    maxMs: Number(samples[samples.length - 1].toFixed(4)),
  }
}

try {
  const rows = [
    measure('existing file (realpath only)', existingFile),
    measure('existing nested dir', existingDir),
    measure('missing direct child (existing parent)', missingLeaf),
    measure('missing 5 levels deep', missingDeep),
  ]

  // Count filesystem probes made by the exact resolver algorithm on each case.
  const counts = { realpath: 0, lstat: 0, stat: 0 }
  const instrumented = createPathResolver({
    platform: process.platform,
    realpath(path) { counts.realpath += 1; return realpathSync.native(path) },
    lstat(path) { counts.lstat += 1; return lstatSync(path) },
    stat(path) { counts.stat += 1; return statSync(path) },
  })
  const probes = {}
  for (const [label, input] of [
    ['existing file', existingFile],
    ['missing direct child', missingLeaf],
    ['missing 5 levels deep', missingDeep],
  ]) {
    counts.realpath = 0
    counts.lstat = 0
    counts.stat = 0
    instrumented.resolve(input, root)
    probes[label] = { ...counts }
  }
  // Batch duplicate targets: the same lexical target repeated in one audit.
  const duplicateCount = 250
  const calls = Array.from({ length: duplicateCount }, (_, index) => ({
    name: 'write',
    arguments: { file_path: existingFile, marker: index },
  }))
  const scopeDirKey = resolvePhysicalPath(existingDir, root)?.key
  if (typeof scopeDirKey !== 'string') throw new Error('could not resolve benchmark scope key')
  const { inspectScopeCalls } = await import('../lib/task-registry.js')
  const batchStarted = performance.now()
  for (let index = 0; index < 20; index += 1) {
    inspectScopeCalls([scopeDirKey], root, calls)
  }
  const batchMs = performance.now() - batchStarted
  console.log(JSON.stringify({
    platform: process.platform,
    node: process.version,
    iterations,
    timings: rows,
    probes,
    duplicateAuditBatch: {
      callsPerBatch: duplicateCount,
      batches: 20,
      totalMs: Number(batchMs.toFixed(2)),
    },
  }, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true })
}
