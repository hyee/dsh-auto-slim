// Unit tests for lib/session-settings.js: per-session isolation and defaults,
// manual-takeover lifetime, subscription behavior, validation, lifecycle
// cleanup, and the owner-only session route. No network, host, or disk access.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_API_MAX_BODY_BYTES,
  SESSION_API_PATH,
  createSessionHandler,
  createSessionSettings,
  mountSessionApi,
} from '../lib/session-settings.js'

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

function createBaseStore(initial = {}) {
  let config = deepFreeze(structuredClone(initial))
  let revision = 0
  const calls = { current: 0, invalidate: 0, subscribe: 0, dispose: 0 }
  const store = {
    calls,
    current() {
      calls.current += 1
      return config
    },
    revision() {
      return revision
    },
    invalidate() {
      calls.invalidate += 1
    },
    subscribe() {
      calls.subscribe += 1
      return () => {}
    },
    dispose() {
      calls.dispose += 1
    },
    update(patch) {
      config = deepFreeze(structuredClone({ ...config, ...patch }))
      revision += 1
      return config
    },
  }
  return store
}

function createConnection() {
  const registrations = []
  const disposed = []
  return {
    registrations,
    disposed,
    connection: {
      fetch: {
        register(route) {
          registrations.push(route)
          return async () => {
            disposed.push(route.path)
          }
        },
      },
    },
  }
}

function request(path, init = {}) {
  return new Request(`http://localhost${path}`, init)
}

test('layers session defaults over the live global snapshot', () => {
  const base = createBaseStore({
    enabled: false,
    specialistsFirst: false,
    marker: 'global',
  })
  const settings = createSessionSettings(base)
  assert.equal(base.calls.current, 0)

  assert.deepEqual(settings.getSession('A'), { enabled: false, mainEffort: 'dynamic' })
  assert.equal(base.calls.current, 1)

  const effective = settings.effectiveConfig('A')
  assert.equal(effective.enabled, false)
  assert.equal(effective.mainEffort, 'dynamic')
  assert.equal(effective.specialistsFirst, false)
  assert.equal(effective.marker, 'global')
  assert.deepEqual(settings.getSession('B'), { enabled: false, mainEffort: 'dynamic' })

  base.update({ enabled: true, mainEffort: 'follow' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'follow' })

  assert.equal(settings.current(), base.current())
  assert.equal(settings.revision(), base.revision())
  assert.equal(base.calls.subscribe, 0)
  assert.equal(base.calls.invalidate, 0)
  assert.equal(base.calls.dispose, 0)
})

test('isolates session switches and effort, keeps disabled values, and forces dynamic on enable', () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high', marker: 'global' })
  const settings = createSessionSettings(base)
  const globalBefore = base.current()

  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'high' })

  assert.deepEqual(settings.setSession('A', { enabled: false }), { enabled: false, mainEffort: 'high' })
  assert.deepEqual(settings.getSession('A'), { enabled: false, mainEffort: 'high' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(settings.effectiveConfig('B'), { ...globalBefore, enabled: true, mainEffort: 'high' })
  assert.equal(base.current(), globalBefore)
  assert.equal(base.revision(), 0)
  assert.equal(base.calls.invalidate, 0)
  assert.equal(base.calls.subscribe, 0)
  assert.equal(base.calls.dispose, 0)

  assert.deepEqual(settings.setSession('A', { mainEffort: 'low' }), { enabled: false, mainEffort: 'low' })
  assert.deepEqual(settings.getSession('A'), { enabled: false, mainEffort: 'low' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'high' })

  assert.deepEqual(settings.setSession('A', { enabled: true }), { enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'dynamic' })

  assert.deepEqual(settings.setSession('A', { mainEffort: 'max' }), { enabled: true, mainEffort: 'max' })
  assert.deepEqual(settings.setSession('A', { enabled: true }), { enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'high' })
  assert.equal(base.current(), globalBefore)
  assert.equal(base.revision(), 0)

  // Enabling wrote an explicit dynamic choice; B still follows the global value.
  base.update({ mainEffort: 'low' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'low' })
})

test('subscribeSession reports only session writes, isolates failures, and stops on off', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const seen = []
  const good = []
  let rejected = 0
  const offBad = settings.subscribeSession((id, view) => {
    seen.push([id, { ...view }])
    throw new Error('listener failure')
  })
  const offGood = settings.subscribeSession((id, view) => {
    good.push([id, { ...view }])
  })
  const offRejected = settings.subscribeSession(() => {
    rejected += 1
    return Promise.reject(new Error('async listener failure'))
  })

  assert.deepEqual(seen, [])
  assert.deepEqual(settings.setSession('A', { enabled: false }), { enabled: false, mainEffort: 'dynamic' })
  assert.deepEqual(seen, [['A', { enabled: false, mainEffort: 'dynamic' }]])
  assert.deepEqual(good, [['A', { enabled: false, mainEffort: 'dynamic' }]])
  assert.equal(rejected, 1)

  assert.deepEqual(settings.setSession('B', { mainEffort: 'high' }), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(seen.map(([id]) => id), ['A', 'B'])
  assert.deepEqual(settings.getSession('A'), { enabled: false, mainEffort: 'dynamic' })

  // Manual takeover and global-only changes do not publish to subscribers.
  settings.setManual('A')
  const afterManual = seen.length
  base.update({ mainEffort: 'high' })
  assert.equal(settings.getSession('A').mainEffort, 'high')
  assert.equal(seen.length, afterManual)

  // Rewriting the same stored value is not a session change.
  settings.setSession('B', { mainEffort: 'high' })
  assert.equal(seen.length, afterManual)

  settings.setSession('A', { enabled: true })
  assert.deepEqual(seen.at(-1), ['A', { enabled: true, mainEffort: 'dynamic' }])
  const beforeOff = seen.length
  offBad()
  offGood()
  offRejected()
  settings.setSession('B', { enabled: true })
  assert.equal(seen.length, beforeOff)

  await new Promise(resolve => setImmediate(resolve))
  assert.throws(() => settings.subscribeSession(null), TypeError)
})

test('manual takeover is follow until enabled, mainEffort, or normalized auto changes', () => {
  const base = createBaseStore({
    enabled: true,
    mainEffort: 'dynamic',
    auto: { mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local' },
    council: { enabled: true, useMain: false },
    specialistsFirst: true,
    schemes: [],
  })
  const settings = createSessionSettings(base)
  settings.setSession('A', { mainEffort: 'high' })
  settings.setSession('B', { mainEffort: 'low' })
  const seen = []
  const off = settings.subscribeSession((id, view) => seen.push([id, view]))
  seen.length = 0

  settings.setManual('A')
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'follow' })
  assert.equal(settings.effectiveConfig('A').mainEffort, 'follow')
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'low' })
  assert.deepEqual(seen, [])

  // Other sessions and unrelated settings (council, roles/schemes, specialist
  // order, the same effective main effort) leave the takeover in force.
  settings.setSession('B', { mainEffort: 'max' })
  base.update({
    council: { enabled: false, useMain: true },
    specialistsFirst: false,
    schemes: [{ id: 'other' }],
    mainEffort: 'dynamic',
  })
  assert.equal(settings.getSession('A').mainEffort, 'follow')
  assert.equal(settings.getSession('B').mainEffort, 'max')
  assert.deepEqual(seen, [['B', { enabled: true, mainEffort: 'max' }]])

  // Materializing the same normalized auto values is not a change.
  base.update({ auto: { mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local' } })
  assert.equal(settings.getSession('A').mainEffort, 'follow')

  // A real auto change lifts it and restores A's explicit session effort.
  base.update({ auto: { mode: 'model', judgeModel: 'model', timeoutMs: 5000, failure: 'local' } })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(seen, [['B', { enabled: true, mainEffort: 'max' }]])

  settings.setManual('A')
  base.update({
    council: { enabled: true, useMain: false },
    specialistsFirst: true,
    schemes: [],
  })
  settings.setSession('B', { enabled: false })
  assert.equal(settings.getSession('A').mainEffort, 'follow')

  base.update({ mainEffort: 'max' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'high' })

  // A session without a stored effort falls back to the new global value.
  settings.setManual('C')
  assert.equal(settings.getSession('C').mainEffort, 'follow')
  base.update({ mainEffort: 'low' })
  assert.deepEqual(settings.getSession('C'), { enabled: true, mainEffort: 'low' })

  // enabled belongs to the same relevant set.
  settings.setManual('C')
  base.update({ enabled: false })
  assert.deepEqual(settings.getSession('C'), { enabled: false, mainEffort: 'low' })
  off()
})

test('explicit session writes take over a manual state and survive only their own scope', () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)

  settings.setManual('A')
  assert.equal(settings.getSession('A').mainEffort, 'follow')
  assert.deepEqual(settings.setSession('A', { mainEffort: 'high' }), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'high' })

  settings.setManual('B')
  assert.deepEqual(settings.setSession('B', { enabled: true }), { enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'dynamic' })

  // Disabling retains the manual choice; the next explicit enable resets it.
  settings.setManual('C')
  assert.deepEqual(settings.setSession('C', { enabled: false }), { enabled: false, mainEffort: 'follow' })
  assert.deepEqual(settings.getSession('C'), { enabled: false, mainEffort: 'follow' })
  assert.deepEqual(settings.setSession('C', { enabled: true }), { enabled: true, mainEffort: 'dynamic' })

  // Another session's write must not clear D's manual state.
  settings.setSession('D', { mainEffort: 'max' })
  settings.setManual('D')
  settings.setSession('E', { enabled: false })
  assert.equal(settings.getSession('D').mainEffort, 'follow')
  base.update({ mainEffort: 'min' })
  assert.deepEqual(settings.getSession('D'), { enabled: true, mainEffort: 'max' })
})

test('rejects invalid IDs and patches without changing committed state or notifying', () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  settings.setSession('A', { mainEffort: 'high' })
  const seen = []
  const off = settings.subscribeSession((id, view) => seen.push([id, view]))
  const globalBefore = base.current()

  for (const id of [undefined, null, '', 42]) {
    assert.throws(() => settings.getSession(id), TypeError)
    assert.throws(() => settings.effectiveConfig(id), TypeError)
    assert.throws(() => settings.setSession(id, { enabled: false }), TypeError)
    assert.throws(() => settings.setManual(id), TypeError)
  }

  const invalidPatches = [
    null,
    undefined,
    [],
    {},
    { enabled: 'yes' },
    { enabled: 1 },
    { enabled: true, extra: true },
    { mainEffort: 1 },
    { mainEffort: '' },
    { enabled: true, mainEffort: 'high' },
    { other: true },
  ]
  for (const [index, patch] of invalidPatches.entries()) {
    assert.throws(() => settings.setSession('A', patch), TypeError, `patch ${index}`)
  }
  assert.throws(() => settings.subscribeSession({}), TypeError)

  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(seen, [])
  assert.equal(base.current(), globalBefore)
  assert.equal(base.revision(), 0)
  off()
})

test('a global read failure aborts session writes before they commit', () => {
  let read = () => ({ enabled: true, mainEffort: 'dynamic' })
  const base = {
    current() {
      return read()
    },
    revision() {
      return 0
    },
    invalidate() {},
    subscribe() {
      return () => {}
    },
    dispose() {
      throw new Error('must not dispose the global store')
    },
  }
  const settings = createSessionSettings(base)
  settings.setSession('A', { mainEffort: 'high' })
  const before = settings.getSession('A')

  read = () => {
    throw new Error('SECRET_CONFIG')
  }
  assert.throws(() => settings.getSession('A'), /SECRET_CONFIG/)
  assert.throws(() => settings.effectiveConfig('A'), /SECRET_CONFIG/)
  assert.throws(() => settings.setSession('A', { enabled: false }), /SECRET_CONFIG/)

  // setManual keeps working when the snapshot cannot be read; no subscriber
  // exists here, and the next successful read adopts the current baseline.
  settings.setManual('B')
  read = () => ({ enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(settings.getSession('A'), before)
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'follow' })
})

test('disposeSessions clears only internal state and leaves the global store usable', () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high', marker: 'global' })
  const settings = createSessionSettings(base)
  const seen = []
  settings.subscribeSession((id, view) => seen.push([id, view]))
  settings.setSession('A', { enabled: false })
  settings.setManual('A')
  const before = seen.length
  const globalBefore = base.current()
  const revisionBefore = base.revision()

  settings.disposeSessions()
  assert.equal(base.calls.dispose, 0)
  assert.equal(base.calls.invalidate, 0)
  assert.equal(base.calls.subscribe, 0)
  assert.equal(base.current(), globalBefore)
  assert.equal(settings.current(), globalBefore)
  assert.equal(settings.revision(), revisionBefore)
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'high' })

  settings.setSession('A', { enabled: false })
  assert.equal(seen.length, before)
  assert.deepEqual(settings.getSession('A'), { enabled: false, mainEffort: 'high' })
  settings.disposeSessions()
  assert.equal(base.calls.dispose, 0)
})

test('registers one owner-only GET/POST route and reads and writes one session', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high', marker: 'global' })
  const settings = createSessionSettings(base)
  const { connection, registrations, disposed } = createConnection()
  const dispose = mountSessionApi(connection, settings)

  assert.equal(registrations.length, 1)
  const [route] = registrations
  assert.equal(route.path, SESSION_API_PATH)
  assert.equal(SESSION_API_PATH, '/api/dsh-auto-slim/session')
  assert.deepEqual(route.methods, ['GET', 'POST'])
  assert.equal(route.requestBody, 'buffered')
  assert.equal(typeof route.fetch, 'function')
  assert.equal(base.calls.current, 0)
  const handle = route.fetch

  const got = await handle(request(`${SESSION_API_PATH}?sessionId=session-1`))
  assert.equal(got.status, 200)
  assert.equal(got.headers.get('cache-control'), 'no-store')
  assert.match(got.headers.get('content-type') ?? '', /^application\/json/)
  assert.deepEqual(await got.json(), { enabled: true, mainEffort: 'high' })

  const off = await handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', origin: 'http://localhost' },
    body: JSON.stringify({ enabled: false }),
  }))
  assert.equal(off.status, 200)
  assert.deepEqual(await off.json(), { enabled: false, mainEffort: 'high' })

  const low = await handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: 'low' }),
  }))
  assert.equal(low.status, 200)
  assert.deepEqual(await low.json(), { enabled: false, mainEffort: 'low' })

  const enabled = await handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ enabled: true }),
  }))
  assert.equal(enabled.status, 200)
  assert.deepEqual(await enabled.json(), { enabled: true, mainEffort: 'dynamic' })

  const other = await handle(request(`${SESSION_API_PATH}?sessionId=session-2`))
  assert.deepEqual(await other.json(), { enabled: true, mainEffort: 'high' })
  assert.equal(base.current().mainEffort, 'high')

  // The HTTP bridge builds Request URLs on an internal origin while the
  // browser's Origin and Host headers carry the real authority.
  const bridged = await handle(new Request(`http://dsh.internal${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'localhost:3081',
      origin: 'http://localhost:3081',
    },
    body: JSON.stringify({ mainEffort: 'high' }),
  }))
  assert.equal(bridged.status, 200)
  assert.deepEqual(await bridged.json(), { enabled: true, mainEffort: 'high' })

  await dispose()
  assert.deepEqual(disposed, [SESSION_API_PATH])
})

test('rejects invalid route requests, bodies, and cross-site writes without mutating state', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high' })
  const settings = createSessionSettings(base)
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const handle = registrations[0].fetch

  const malformed = await handle({})
  assert.equal(malformed.status, 400)
  assert.equal(malformed.headers.get('cache-control'), 'no-store')

  const invalidPaths = [
    SESSION_API_PATH,
    `${SESSION_API_PATH}?sessionId=`,
    `${SESSION_API_PATH}?sessionId=bad%2Fid`,
    `${SESSION_API_PATH}?sessionId=bad%20id`,
    `${SESSION_API_PATH}?sessionId=session-1&sessionId=session-2`,
    `${SESSION_API_PATH}?sessionId=${'a'.repeat(129)}`,
    `${SESSION_API_PATH}?sessionId=-session`,
  ]
  for (const path of invalidPaths) {
    const response = await handle(request(path))
    assert.equal(response.status, 400, path)
    assert.equal(response.headers.get('cache-control'), 'no-store', path)
    assert.deepEqual(await response.json(), { error: 'invalid_session_id' }, path)
  }

  const wrongMethod = await handle(request(`${SESSION_API_PATH}?sessionId=session-1`, { method: 'PUT' }))
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET, POST')
  assert.equal(wrongMethod.headers.get('cache-control'), 'no-store')
  const wrongPath = await handle(request('/api/other?sessionId=session-1'))
  assert.equal(wrongPath.status, 404)

  const post = (body, headers = {}) => handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  }))
  const missingType = await handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    body: JSON.stringify({ enabled: false }),
  }))
  assert.equal(missingType.status, 415)
  assert.deepEqual(await missingType.json(), { error: 'unsupported_media_type' })
  const wrongType = await handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ enabled: false }),
  }))
  assert.equal(wrongType.status, 415)
  assert.deepEqual(await wrongType.json(), { error: 'unsupported_media_type' })

  const tooLarge = await post(' '.repeat(SESSION_API_MAX_BODY_BYTES + 1))
  assert.equal(tooLarge.status, 413)
  assert.deepEqual(await tooLarge.json(), { error: 'payload_too_large' })
  const badJson = await post('{')
  assert.equal(badJson.status, 400)
  assert.deepEqual(await badJson.json(), { error: 'invalid_json' })
  const badPatch = await post(JSON.stringify({ enabled: true, mainEffort: 'low' }))
  assert.equal(badPatch.status, 400)
  assert.deepEqual(await badPatch.json(), { error: 'invalid_patch' })
  const emptyPatch = await post('{}')
  assert.equal(emptyPatch.status, 400)
  assert.deepEqual(await emptyPatch.json(), { error: 'invalid_patch' })

  const crossOrigin = await post(JSON.stringify({ enabled: false }), { origin: 'http://evil.example' })
  assert.equal(crossOrigin.status, 403)
  assert.deepEqual(await crossOrigin.json(), { error: 'forbidden' })
  const crossSite = await post(JSON.stringify({ enabled: false }), { 'sec-fetch-site': 'cross-site' })
  assert.equal(crossSite.status, 403)
  assert.deepEqual(await crossSite.json(), { error: 'forbidden' })

  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'high' })
  assert.equal(base.current().mainEffort, 'high')
})

test('sanitizes settings failures and never echoes extra session fields', async () => {
  let leak = 'SECRET_DETAIL'
  const failing = createSessionHandler({
    getSession() {
      throw new Error(leak)
    },
    setSession() {
      throw new Error(leak)
    },
  })
  const got = await failing(request(`${SESSION_API_PATH}?sessionId=session-1`))
  assert.equal(got.status, 500)
  assert.equal(got.headers.get('cache-control'), 'no-store')
  const gotText = await got.text()
  assert.equal(gotText.includes(leak), false)
  assert.deepEqual(JSON.parse(gotText), { error: 'session_unavailable' })

  const posted = await failing(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  }))
  assert.equal(posted.status, 500)
  const postedText = await posted.text()
  assert.equal(postedText.includes(leak), false)
  assert.deepEqual(JSON.parse(postedText), { error: 'session_unavailable' })

  const extra = createSessionHandler({
    getSession() {
      return { enabled: true, mainEffort: 'dynamic', secret: leak }
    },
    setSession() {
      return { enabled: true, mainEffort: 'dynamic', secret: leak }
    },
  })
  const extraGot = await extra(request(`${SESSION_API_PATH}?sessionId=session-1`))
  assert.deepEqual(await extraGot.json(), { enabled: true, mainEffort: 'dynamic' })
  const extraPosted = await extra(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: 'dynamic' }),
  }))
  assert.deepEqual(await extraPosted.json(), { enabled: true, mainEffort: 'dynamic' })
  leak = ''
})

test('requires a fetch registry, session-capable settings, and a current() store', () => {
  const base = createBaseStore({})
  const settings = createSessionSettings(base)
  assert.throws(() => createSessionSettings({}), /current/)
  assert.throws(() => createSessionSettings(null), /current/)
  assert.throws(() => createSessionHandler({}), /getSession/)
  assert.throws(() => mountSessionApi({}, settings), /connection\.fetch\.register/)
  assert.throws(() => mountSessionApi({ fetch: {} }, settings), /connection\.fetch\.register/)
})
