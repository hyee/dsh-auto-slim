import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { makeCwd, resolvePhysicalPath } from '../lib/path-identity.js'
import { openReloadWriteFences } from '../lib/reload-write-fences.js'

const unsafe = { ok: false, code: 'unsafe-storage' }
const conflict = { ok: false, code: 'conflict' }
const stale = { ok: false, code: 'stale-lock' }
const capacity = { ok: false, code: 'capacity' }
const invalid = { ok: false, code: 'invalid-input' }
const attempt = { attemptId: 'a1', childId: 'child-1' }
const receipt = 'private receipt text: prompt/output/token'
const owner = (parentId, logicalTaskId = 'task') => ({ rootId: `root-${parentId}`, parentId, logicalTaskId, role: 'fixer' })
const request = (who, ...scopeKeys) => ({ ...who, scopeKeys })

function fakeBackend() {
  const medium = new Map()
  const opened = new Set()
  return {
    medium, names: [], writes: 0, fault: undefined,
    async open(spec) {
      assert.equal(spec.layout, 'single')
      assert.equal(spec.invalidRecords, undefined)
      if (opened.has(spec.name)) throw Error('already open')
      this.names.push(spec.name)
      const records = new Map([...medium.get(spec.name) ?? []].map(([key, value]) =>
        [key, spec.tables.fences.valueSchema.parse(structuredClone(value))]))
      opened.add(spec.name)
      let chain = Promise.resolve()
      let closed = false
      function enqueue(apply) {
        if (closed) return Promise.reject(Error('closed'))
        const result = chain.then(apply)
        chain = result.then(() => {}, () => {})
        return result
      }
      const persist = async (key, value) => {
        const fault = this.fault
        this.fault = undefined
        await Promise.resolve()
        if (fault === 'before') throw Error(receipt)
        const next = new Map(records)
        next.set(key, value)
        medium.set(spec.name, structuredClone(next))
        this.writes++
        if (fault === 'after') throw Error(receipt)
        records.set(key, value)
      }
      const table = {
        get size() { return records.size },
        get: key => records.get(key),
        put: (key, value) => enqueue(() => persist(key, value)),
        update: (key, fn) => enqueue(async () => {
          if (!records.has(key)) throw Error('missing key')
          const next = fn(records.get(key))
          await persist(key, next)
          return next
        }),
      }
      return {
        table: name => { assert.equal(name, 'fences'); return table },
        async close() {
          closed = true
          await chain
          opened.delete(spec.name)
        },
      }
    },
  }
}

async function fixture(t, storageDomain = fakeBackend()) {
  const temp = await mkdtemp(join(tmpdir(), 'reload-write-fences-'))
  const profileDir = join(temp, 'profile')
  const stopped = new Map()
  await mkdir(profileDir)
  t.after(() => rm(temp, { force: true, recursive: true }))
  const open = async options => {
    const result = await openReloadWriteFences({ storageDomain, profileDir, verifyReady: () => true,
      verifyStopped: fence => isDeepStrictEqual(stopped.get(fence.lockId), fence), ...options })
    if (result.ok) t.after(() => result.store.close())
    return result
  }
  return { temp, profileDir, stopped, open, key: path => resolvePhysicalPath(path, makeCwd(temp)).key,
    init: async options => ready(await open({ mode: 'initialize', ...options })), storageDomain }
}

function ready(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.store
}

async function bound(store, input, ids = attempt) {
  const reserved = await store.reserve(input)
  assert.equal(reserved.ok, true, JSON.stringify(reserved))
  const result = await store.bind(reserved.fence, ids)
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.fence
}

test('concurrent cross-parent reservations serialize on the same physical directory without disclosing the holder', async t => {
  const fx = await fixture(t)
  await mkdir(join(fx.temp, 'real'))
  await symlink(join(fx.temp, 'real'), join(fx.temp, 'alias'), 'junction')
  const store = await fx.init()
  const broad = request(owner('hidden-parent'), fx.key('real'))
  const nested = request(owner('second-parent'), fx.key(join('alias', 'file')))
  assert.equal(nested.scopeKeys[0], fx.key(join('real', 'file')))
  const results = await Promise.all([store.reserve(broad), store.reserve(nested)])
  assert.equal(results.filter(result => result.ok).length, 1)
  assert.deepEqual(results.find(result => !result.ok), conflict)
  assert.equal(fx.storageDomain.writes, 2)
  assert.deepEqual(store.lookup(owner('unknown-parent')), { ok: false, code: 'not-found' })
  const { lockId, attemptId, childId, ...winner } = results.find(result => result.ok).fence
  assert.deepEqual(store.lookup(winner), { ok: true, fence: { ...winner, lockId, attemptId, childId } })
  assert.equal((await store.reserve(request(owner('second-parent', 'other'), fx.key('real2')))).ok, true)
})

test('leases require exact bound ownership and compete atomically with future scopes and leases', async t => {
  const fx = await fixture(t)
  const store = await fx.init()
  const a = (await store.reserve(request(owner('a'), fx.key('scope-a')))).fence
  const target = fx.key('third-area')
  assert.deepEqual(await store.extend(a, target), { ok: false, code: 'not-bound' })
  const a1 = (await store.bind(a, attempt)).fence
  const b1 = await bound(store, request(owner('b'), fx.key('scope-b')), { attemptId: 'a2', childId: 'child-2' })
  assert.deepEqual(await store.extend(a, target), stale)
  assert.deepEqual(await store.extend({ ...a1, attemptId: 'a2' }, target), stale)
  assert.deepEqual(await store.extend({ ...a1, rootId: 'different-root' }, target), stale)
  assert.deepEqual(await store.extend({ ...a1, childId: 'different-child' }, target), stale)
  assert.deepEqual(await store.bind(a, attempt), stale)
  const leases = await Promise.all([store.extend(a1, target), store.extend(b1, target)])
  const winner = leases.find(result => result.ok).fence
  assert.deepEqual(leases.find(result => !result.ok), conflict)
  const writes = fx.storageDomain.writes
  assert.deepEqual(await store.extend(winner, target), { ok: true, fence: winner })
  assert.equal(fx.storageDomain.writes, writes)
  assert.deepEqual(await store.reserve(request(owner('c'), fx.key(join('third-area', 'descendant')))), conflict)
  assert.deepEqual(await store.extend(b1, fx.key('scope-a')), conflict)
})

test('recovery retains old bound attempts and leases unless the exact stop is verified', async t => {
  const fx = await fixture(t)
  const store = await fx.init()
  const mine = owner('a')
  const a = await bound(store, request(mine, fx.key('scope')))
  const target = fx.key('leased')
  assert.equal((await store.extend(a, target)).ok, true)
  assert.deepEqual(await store.close(), { ok: true })
  assert.deepEqual(store.lookup(mine), unsafe)
  assert.deepEqual(await fx.open({ verifyReady: () => false }), unsafe)
  const recovered = ready(await fx.open())
  assert.deepEqual(recovered.lookup(mine), { ok: true, fence: a })
  assert.deepEqual(await recovered.reserve(request(owner('b'), target)), conflict)
  assert.deepEqual(await recovered.release({ ...a, role: 'designer' }), stale)
  assert.deepEqual(await recovered.release({ ...a, receipt }), invalid)
  assert.deepEqual(await recovered.release(a), { ok: false, code: 'stop-unverified' })
  fx.stopped.set(a.lockId, { ...a, attemptId: 'inactive' })
  assert.deepEqual(await recovered.release(a), { ok: false, code: 'stop-unverified' })
  fx.stopped.set(a.lockId, a)
  assert.deepEqual(await recovered.release(a), { ok: true })
  assert.equal((await recovered.reserve(request(owner('b'), target))).ok, true)
})

test('late stop proof cannot remove a replacement lock for the same owner and attempt', async t => {
  const fx = await fixture(t)
  const { promise, resolve: finish } = Promise.withResolvers()
  let proofs = 0
  const store = await fx.init({ verifyStopped: () => (++proofs === 1 ? promise : true) })
  const input = request(owner('a'), fx.key('scope'))
  const old = await bound(store, input)
  const late = store.release(old)
  assert.deepEqual(await store.release(old), { ok: true })
  const replacement = await bound(store, input)
  assert.notEqual(old.lockId, replacement.lockId)
  finish(true)
  assert.deepEqual(await late, stale)
  assert.deepEqual(await store.extend(old, fx.key('other')), stale)
  assert.deepEqual(store.lookup(owner('a')), { ok: true, fence: replacement })
})

test('missing, malformed, and extra rows never initialize or reopen silently', async t => {
  const fx = await fixture(t)
  assert.deepEqual(await fx.open(), unsafe)
  assert.deepEqual(await fx.open({ mode: 'initialize', verifyReady: () => ({ receipt }) }), unsafe)
  const store = await fx.init()
  const a = await bound(store, request(owner('a'), fx.key('scope')))
  assert.equal((await store.extend(a, fx.key(join('scope', 'own-child')))).ok, true)
  await store.close()
  const medium = fx.storageDomain.medium.get(fx.storageDomain.names.at(-1))
  const writes = fx.storageDomain.writes
  const valid = medium.get('active')
  assert.deepEqual(await fx.open({ mode: 'initialize' }), unsafe)
  await ready(await fx.open()).close()
  medium.set('active', { schema: 1, fences: [...valid.fences,
    { ...owner('other'), lockId: 'other-lock', attemptId: null, childId: null,
      scopeKeys: [fx.key(join('scope', 'other-child'))], leaseKeys: [] }] })
  assert.deepEqual(await fx.open(), unsafe)
  medium.set('active', { schema: 1, fences: [], receipt })
  assert.deepEqual(await fx.open(), unsafe)
  assert.deepEqual(await fx.open({ mode: 'initialize' }), unsafe)
  medium.set('active', { schema: 1, fences: [] })
  medium.set('foreign', { schema: 1, fences: [] })
  assert.deepEqual(await fx.open(), unsafe)
  medium.delete('active')
  assert.deepEqual(await fx.open(), unsafe)
  medium.delete('foreign')
  assert.deepEqual(await fx.open(), unsafe)
  assert.equal(fx.storageDomain.writes, writes)
})

test('failed initialization and uncertain publication never authorize queued or subsequent writes', async t => {
  const fx = await fixture(t)
  fx.storageDomain.fault = 'before'
  assert.deepEqual(await fx.open({ mode: 'initialize' }), unsafe)
  assert.deepEqual(await fx.open(), unsafe)
  const store = await fx.init()
  fx.storageDomain.fault = 'after'
  const mine = owner('a')
  const key = fx.key('affected')
  const results = await Promise.all([store.reserve(request(mine, key)),
    store.reserve(request(owner('b'), fx.key('disjoint')))])
  assert.deepEqual(results, [unsafe, unsafe])
  assert.deepEqual(store.lookup(mine), unsafe)
  assert.deepEqual(await store.reserve(request(owner('c'), fx.key('also-disjoint'))), unsafe)
  await store.close()
  assert.deepEqual(await fx.open({ verifyReady: () => false }), unsafe)
  const recovered = ready(await fx.open())
  assert.deepEqual(await recovered.reserve(request(owner('b'), key)), conflict)
  assert.equal(recovered.lookup(mine).ok, true)
  assert.equal(JSON.stringify([...fx.storageDomain.medium.values()].flatMap(rows => [...rows.values()])).includes(receipt), false)
  await recovered.close()
  fx.storageDomain.medium.get(fx.storageDomain.names.at(-1)).set('active', { schema: 1, fences: [] })
  assert.deepEqual(await fx.open({ verifyReady: () => false }), unsafe)
})

test('invalid scope inputs and bounded rows or leases never evict prior locks', async t => {
  const fx = await fixture(t)
  const store = await fx.init()
  const mine = owner('a')
  const key = fx.key('first')
  assert.deepEqual(await store.reserve(request(mine)), invalid)
  assert.deepEqual(await store.reserve(request(mine, key, key)), invalid)
  assert.deepEqual(await store.reserve(request(mine, `${key}/../`)), invalid)
  assert.deepEqual(await store.reserve({ ...request(mine, key), receipt }), invalid)
  assert.deepEqual(await store.reserve(Object.defineProperty(request(mine, key), 'receipt', { value: receipt })), invalid)
  assert.deepEqual(await store.reserve(request(mine, ...Array.from({ length: 33 }, (_, i) => fx.key(`scope-${i}`)))), capacity)
  const a = await bound(store, request(mine, key))
  for (let i = 0; i < 64; i++) assert.equal((await store.extend(a, fx.key(`lease-${i}`))).ok, true)
  assert.deepEqual(await store.extend(a, fx.key('overflow-lease')), capacity)
  assert.deepEqual(await store.reserve(request(owner('b'), fx.key('lease-0'))), conflict)
  for (let i = 1; i < 32; i++) assert.equal((await store.reserve(request(owner(`p-${i}`), fx.key(`scope-${i}`)))).ok, true)
  assert.deepEqual(await store.reserve(request(owner('b'), fx.key('new-scope'))), capacity)
  assert.deepEqual(store.lookup(mine), { ok: true, fence: a })
})

test('same physical profile shares a stable namespace, other profiles do not', async t => {
  const fx = await fixture(t)
  const alias = join(fx.temp, 'alias')
  const otherDir = join(fx.temp, 'other')
  await symlink(fx.profileDir, alias, 'junction')
  await mkdir(otherDir)
  const store = await fx.init()
  const input = request(owner('a'), fx.key('scope'))
  assert.equal((await store.reserve(input)).ok, true)
  assert.deepEqual(await fx.open({ profileDir: alias }), unsafe)
  await store.close()
  const aliased = ready(await fx.open({ profileDir: alias }))
  assert.deepEqual(await aliased.reserve(input), conflict)
  const independent = await fx.init({ profileDir: otherDir })
  assert.equal((await independent.reserve(input)).ok, true)
  assert.deepEqual(await fx.open({ profileDir: 'relative' }), unsafe)
})

const hostRoot = process.env.DSH_HOST_ROOT?.trim()
test('installed rc.2 single JSON backend retains locks on reopen and rejects malformed or missing rows',
  { skip: !hostRoot && 'set DSH_HOST_ROOT to enable the installed-host probe' }, async t => {
    const requireHost = createRequire(join(resolve(hostRoot), 'node_modules/@deepseek-ai/dsh/package.json'))
    assert.equal(requireHost('@deepseek-ai/dsh/package.json').version, '0.4.0-rc.2')
    const [{ JsonStorageBackend }, { DomainFacility }] = await Promise.all([
      import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-storage-json')).href),
      import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-storage-domain')).href),
    ])
    const fx = await fixture(t)
    const root = join(fx.temp, 'medium')
    let name
    async function withStorage(use) {
      const backend = new JsonStorageBackend(root)
      const facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {} }, { backend: 'json' })
      const storageDomain = { open(spec) { name = spec.name; return facility.open(spec) } }
      try { await use(options => fx.open({ storageDomain, ...options })) } finally {
        await facility.closeAll()
        await backend.close()
      }
    }
    const mine = owner('a')
    const key = fx.key('scope')
    await withStorage(async open => {
      assert.deepEqual(await open(), unsafe)
      const store = ready(await open({ mode: 'initialize' }))
      const reservations = await Promise.all([store.reserve(request(mine, key)), store.reserve(request(owner('b'), key))])
      assert.equal(reservations.filter(result => result.ok).length, 1)
      assert.deepEqual(reservations.find(result => !result.ok), conflict)
    })
    await withStorage(async open => {
      const store = ready(await open())
      assert.deepEqual(await store.reserve(request(owner('c'), key)), conflict)
    })
    const file = join(root, `${name}.json`)
    const doc = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(Object.keys(doc.tables.fences.active).sort(), ['fences', 'schema'])
    doc.tables.fences.active.receipt = receipt
    await writeFile(file, JSON.stringify(doc))
    await withStorage(async open => { assert.deepEqual(await open(), unsafe) })
    delete doc.tables.fences.active
    await writeFile(file, JSON.stringify(doc))
    await withStorage(async open => { assert.deepEqual(await open(), unsafe) })
  })
