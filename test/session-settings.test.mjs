import assert from 'node:assert/strict'
import test from 'node:test'
import { activeSchemeOf, normalizeConfig } from '../lib/normalize-config.js'
import {
  SESSION_API_MAX_BODY_BYTES,
  SESSION_API_PATH,
  SESSION_SETTINGS_DOMAIN,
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

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('layers session defaults over the live global snapshot', () => {
  const base = createBaseStore({
    enabled: false,
    specialistsFirst: false,
    marker: 'global',
  })
  const settings = createSessionSettings(base)
  assert.equal(base.calls.current, 0)

  assert.deepEqual(settings.getSession('A'), { enabled: false, mainEffort: 'follow' })
  assert.equal(base.calls.current, 1)

  const effective = settings.effectiveConfig('A')
  assert.equal(effective.enabled, false)
  assert.equal(effective.mainEffort, 'follow')
  assert.equal(effective.specialistsFirst, false)
  assert.equal(effective.marker, 'global')
  assert.deepEqual(settings.getSession('B'), { enabled: false, mainEffort: 'follow' })

  base.update({ enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'dynamic' })

  assert.equal(settings.current(), base.current())
  assert.equal(settings.revision(), base.revision())
  assert.equal(base.calls.subscribe, 0)
  assert.equal(base.calls.invalidate, 0)
  assert.equal(base.calls.dispose, 0)
})

test('isolates session switches and preserves explicit effort across enable transitions', () => {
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

  assert.deepEqual(settings.setSession('A', { enabled: true }), { enabled: true, mainEffort: 'low' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'low' })

  assert.deepEqual(settings.setSession('A', { mainEffort: 'max' }), { enabled: true, mainEffort: 'max' })
  assert.deepEqual(settings.setSession('A', { enabled: true }), { enabled: true, mainEffort: 'max' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'high' })
  assert.equal(base.current(), globalBefore)
  assert.equal(base.revision(), 0)

  base.update({ mainEffort: 'low' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'max' })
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

  settings.setManual('A')
  const afterManual = seen.length
  base.update({ mainEffort: 'high' })
  assert.equal(settings.getSession('A').mainEffort, 'follow')
  assert.equal(seen.length, afterManual)

  settings.setSession('B', { mainEffort: 'high' })
  assert.equal(seen.length, afterManual)

  settings.setSession('A', { enabled: true })
  assert.deepEqual(seen.at(-1), ['A', { enabled: true, mainEffort: 'follow' }])
  const beforeOff = seen.length
  offBad()
  offGood()
  offRejected()
  settings.setSession('B', { enabled: true })
  assert.equal(seen.length, beforeOff)

  await new Promise(resolve => setImmediate(resolve))
  assert.throws(() => settings.subscribeSession(null), TypeError)
})

test('session notifications distinguish an effort choice from an explicit disable', () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const seen = []
  settings.subscribeSession((id, view, patch) => seen.push([id, view, patch]))

  settings.setManual('A')
  settings.setManual('B')
  base.update({ enabled: false })
  assert.deepEqual(seen, [])

  settings.setSession('A', { mainEffort: 'max' })
  settings.setSession('B', { enabled: false })
  base.update({ enabled: true })
  assert.deepEqual(seen, [
    ['A', { enabled: false, mainEffort: 'max' }, { mainEffort: 'max' }],
    ['B', { enabled: false, mainEffort: 'follow' }, { enabled: false }],
  ])
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'max' })
  assert.deepEqual(settings.getSession('B'), { enabled: false, mainEffort: 'follow' })
})

test('manual takeover survives tuning and global defaults until this session explicitly reselects', () => {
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

  const tuned = [
    { auto: { mode: 'local', judgeModel: 'model', timeoutMs: 7000, failure: 'local' } },
    { auto: { mode: 'local', judgeModel: 'model', timeoutMs: 7000, failure: 'default' } },
    { auto: { mode: 'model', judgeModel: { provider: 'p', model: 'judge' }, timeoutMs: 9000, failure: 'local' } },
    {
      council: { enabled: false, useMain: true },
      specialistsFirst: false,
      schemes: [{ id: 'other' }],
    },
    { mainEffort: 'max' },
    { enabled: false },
  ]
  for (const patch of tuned) {
    base.update(patch)
    assert.equal(settings.getSession('A').mainEffort, 'follow')
  }
  base.update({ enabled: true, mainEffort: 'dynamic' })
  assert.equal(settings.getSession('A').mainEffort, 'follow')

  settings.setSession('B', { mainEffort: 'max' })
  assert.equal(settings.getSession('A').mainEffort, 'follow')
  assert.deepEqual(seen, [['B', { enabled: true, mainEffort: 'max' }]])
  base.update({ mainEffort: 'min' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'max' })

  assert.deepEqual(settings.setSession('A', { mainEffort: 'high' }), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(seen.at(-1), ['A', { enabled: true, mainEffort: 'high' }])
  assert.equal(settings.effectiveConfig('A').mainEffort, 'high')

  settings.setManual('A')
  assert.equal(settings.getSession('A').mainEffort, 'follow')
  assert.deepEqual(settings.setSession('A', { enabled: false }), { enabled: false, mainEffort: 'follow' })
  assert.equal(settings.getSession('A').mainEffort, 'follow')
  assert.deepEqual(settings.setSession('A', { enabled: true }), { enabled: true, mainEffort: 'follow' })
  assert.equal(settings.getSession('A').mainEffort, 'follow')

  settings.setManual('C')
  assert.equal(settings.getSession('C').mainEffort, 'follow')
  base.update({ mainEffort: 'low' })
  assert.equal(settings.getSession('C').mainEffort, 'follow')
  assert.deepEqual(settings.setSession('C', { mainEffort: 'dynamic' }), { enabled: true, mainEffort: 'dynamic' })
  off()
})

test('only explicit effort takes over a manual state', () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)

  settings.setManual('A')
  assert.equal(settings.getSession('A').mainEffort, 'follow')
  assert.deepEqual(settings.setSession('A', { mainEffort: 'high' }), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(settings.getSession('A'), { enabled: true, mainEffort: 'high' })

  settings.setManual('B')
  assert.deepEqual(settings.setSession('B', { enabled: true }), { enabled: true, mainEffort: 'follow' })
  assert.deepEqual(settings.getSession('B'), { enabled: true, mainEffort: 'follow' })

  settings.setManual('C')
  assert.deepEqual(settings.setSession('C', { enabled: false }), { enabled: false, mainEffort: 'follow' })
  assert.deepEqual(settings.getSession('C'), { enabled: false, mainEffort: 'follow' })
  assert.deepEqual(settings.setSession('C', { enabled: true }), { enabled: true, mainEffort: 'follow' })

  settings.setSession('D', { mainEffort: 'max' })
  settings.setManual('D')
  settings.setSession('E', { enabled: false })
  assert.equal(settings.getSession('D').mainEffort, 'follow')
  base.update({ mainEffort: 'min' })
  assert.equal(settings.getSession('D').mainEffort, 'follow')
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
  settings.registerEffortValidator(async () => 'supported')
  const { connection, registrations, disposed } = createConnection()
  const dispose = mountSessionApi(connection, settings)

  assert.equal(registrations.length, 1)
  const [route] = registrations
  assert.equal(route.path, SESSION_API_PATH)
  assert.equal(SESSION_API_PATH, '/api/dsh-auto-slim/session')
  assert.deepEqual(route.methods, ['GET', 'POST'])
  assert.equal(route.requestBody, 'streaming')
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
  assert.deepEqual(await enabled.json(), { enabled: true, mainEffort: 'low' })

  const other = await handle(request(`${SESSION_API_PATH}?sessionId=session-2`))
  assert.deepEqual(await other.json(), { enabled: true, mainEffort: 'high' })
  assert.equal(base.current().mainEffort, 'high')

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

test('the session route rejects unsupported or unverifiable efforts and reports pending/failed status', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  let verdict = 'supported'
  const validated = []
  const off = settings.registerEffortValidator(async (sessionId, value) => {
    validated.push([sessionId, value])
    if (verdict instanceof Error) throw verdict
    return verdict
  })
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const handle = registrations[0].fetch
  const get = () => handle(request(`${SESSION_API_PATH}?sessionId=session-1`))
  const post = value => handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: value }),
  }))

  verdict = 'unsupported'
  const unsupported = await post('not-a-real-effort')
  assert.equal(unsupported.status, 400)
  assert.deepEqual(await unsupported.json(), { error: 'unsupported_effort' })
  assert.deepEqual(await (await get()).json(), { enabled: true, mainEffort: 'dynamic' })

  verdict = 'unavailable'
  const unavailable = await post('auto')
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: 'effort_unavailable' })
  assert.deepEqual(await (await get()).json(), { enabled: true, mainEffort: 'dynamic' })

  verdict = new Error('catalog offline')
  const thrown = await post('auto')
  assert.equal(thrown.status, 503)
  const thrownText = await thrown.text()
  assert.equal(thrownText.includes('catalog offline'), false)
  assert.deepEqual(JSON.parse(thrownText), { error: 'effort_unavailable' })
  assert.deepEqual(await (await get()).json(), { enabled: true, mainEffort: 'dynamic' })

  verdict = 'pending'
  const pending = await post('auto')
  assert.equal(pending.status, 200)
  assert.deepEqual(await pending.json(), { enabled: true, mainEffort: 'auto', effortStatus: 'pending' })
  assert.deepEqual(await (await get()).json(), { enabled: true, mainEffort: 'auto', effortStatus: 'pending' })

  settings.reportEffortStatus('session-1', 'auto', 'failed')
  assert.deepEqual(await (await get()).json(), { enabled: true, mainEffort: 'auto', effortStatus: 'failed' })

  verdict = 'supported'
  const applied = await post('auto')
  assert.equal(applied.status, 200)
  assert.deepEqual(await applied.json(), { enabled: true, mainEffort: 'auto' })
  assert.deepEqual(await (await get()).json(), { enabled: true, mainEffort: 'auto' })

  const native = await post('ultra-native')
  assert.equal(native.status, 200)
  assert.deepEqual(await native.json(), { enabled: true, mainEffort: 'ultra-native' })
  assert.deepEqual(validated, [
    ['session-1', 'not-a-real-effort'],
    ['session-1', 'auto'],
    ['session-1', 'auto'],
    ['session-1', 'auto'],
    ['session-1', 'auto'],
    ['session-1', 'ultra-native'],
  ])
  assert.equal(base.current().mainEffort, 'dynamic')
  off()
})

test('policy efforts need no adapter validation and an unhosted handler never confirms an unknown level', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const seen = []
  settings.registerEffortValidator(async (sessionId, value) => {
    seen.push([sessionId, value])
    return 'unsupported'
  })
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const handle = registrations[0].fetch
  const post = value => handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: value }),
  }))

  for (const [value, expected] of [
    ['dynamic', { enabled: true, mainEffort: 'dynamic' }],
    ['default', { enabled: true, mainEffort: 'default' }],
    ['follow', { enabled: true, mainEffort: 'follow' }],
  ]) {
    const response = await post(value)
    assert.equal(response.status, 200, value)
    assert.deepEqual(await response.json(), expected)
  }
  assert.deepEqual(seen, [], 'plugin policies must not be sent to the adapter validator')

  const unhostedSettings = createSessionSettings(createBaseStore({ enabled: true, mainEffort: 'dynamic' }))
  const unhosted = createConnection()
  mountSessionApi(unhosted.connection, unhostedSettings)
  const rejected = await unhosted.registrations[0].fetch(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: 'not-a-real-effort' }),
  }))
  assert.equal(rejected.status, 503)
  assert.deepEqual(await rejected.json(), { error: 'effort_unavailable' })
  assert.deepEqual(unhostedSettings.getSession('session-1'), { enabled: true, mainEffort: 'dynamic' })
})

test('a newer POST supersedes a request still awaiting effort validation', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const entered = deferred()
  const gate = deferred()
  settings.registerEffortValidator((sessionId, value) => {
    if (value === 'high') {
      entered.resolve()
      return gate.promise
    }
    return 'supported'
  })
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const handle = registrations[0].fetch
  const post = (sessionId, value) => handle(request(`${SESSION_API_PATH}?sessionId=${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: value }),
  }))

  const pendingA = post('session-1', 'high')
  await entered.promise
  const responseB = await post('session-1', 'low')
  assert.equal(responseB.status, 200)
  assert.deepEqual(await responseB.json(), { enabled: true, mainEffort: 'low' })

  gate.resolve('supported')
  const responseA = await pendingA
  assert.equal(responseA.status, 409)
  assert.deepEqual(await responseA.json(), { error: 'stale_selection' })
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'low' })

  const next = await post('session-1', 'max')
  assert.equal(next.status, 200)
  assert.deepEqual(await next.json(), { enabled: true, mainEffort: 'max' })
})

test('a host manual takeover supersedes a request still awaiting effort validation', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const entered = deferred()
  const gate = deferred()
  settings.registerEffortValidator((sessionId, value) => {
    if (value === 'high') {
      entered.resolve()
      return gate.promise
    }
    return 'supported'
  })
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const handle = registrations[0].fetch
  const post = value => handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: value }),
  }))

  const pendingA = post('high')
  await entered.promise
  settings.setManual('session-1')
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'follow' })

  gate.resolve('supported')
  const responseA = await pendingA
  assert.equal(responseA.status, 409)
  assert.deepEqual(await responseA.json(), { error: 'stale_selection' })
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'follow' })
  assert.equal(base.current().mainEffort, 'dynamic')
})

test('an ABA state change still invalidates a stale validated request', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const entered = deferred()
  const gate = deferred()
  let gated = false
  settings.registerEffortValidator((sessionId, value) => {
    if (value === 'high' && !gated) {
      gated = true
      entered.resolve()
      return gate.promise
    }
    return 'supported'
  })
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const handle = registrations[0].fetch
  const post = value => handle(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: value }),
  }))

  const pendingA = post('high')
  await entered.promise
  assert.equal((await post('low')).status, 200)
  assert.equal((await post('high')).status, 200)
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'high' })

  gate.resolve('supported')
  const responseA = await pendingA
  assert.equal(responseA.status, 409)
  assert.deepEqual(await responseA.json(), { error: 'stale_selection' })
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'high' })
})

test('a pending write intent does not leak to other sessions', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const settings = createSessionSettings(base)
  const entered = deferred()
  const gate = deferred()
  settings.registerEffortValidator((sessionId, value) => {
    if (sessionId === 'session-1' && value === 'high') {
      entered.resolve()
      return gate.promise
    }
    return 'supported'
  })
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const handle = registrations[0].fetch
  const post = (sessionId, value) => handle(request(`${SESSION_API_PATH}?sessionId=${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: value }),
  }))

  const pendingA = post('session-1', 'high')
  await entered.promise
  const responseB = await post('session-2', 'low')
  assert.equal(responseB.status, 200)
  assert.deepEqual(await responseB.json(), { enabled: true, mainEffort: 'low' })
  settings.setManual('session-2')

  gate.resolve('supported')
  const responseA = await pendingA
  assert.equal(responseA.status, 200)
  assert.deepEqual(await responseA.json(), { enabled: true, mainEffort: 'high' })
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'high' })
  assert.equal(settings.getSession('session-2').mainEffort, 'follow')
})

test('write-intent tokens are per-session and released on commit, manual takeover and dispose', () => {
  const settings = createSessionSettings(createBaseStore({ enabled: true, mainEffort: 'dynamic' }))
  const first = settings.beginSessionWrite('A')
  const other = settings.beginSessionWrite('B')
  assert.equal(settings.isSessionWriteCurrent('A', first), true)
  assert.equal(settings.isSessionWriteCurrent('B', other), true)

  const second = settings.beginSessionWrite('A')
  assert.equal(settings.isSessionWriteCurrent('A', first), false)
  assert.equal(settings.isSessionWriteCurrent('A', second), true)
  settings.releaseSessionWrite('A', first)
  assert.equal(settings.isSessionWriteCurrent('A', second), true)

  settings.setSession('A', { mainEffort: 'low' })
  assert.equal(settings.isSessionWriteCurrent('A', second), false)
  assert.equal(settings.isSessionWriteCurrent('B', other), true)

  const third = settings.beginSessionWrite('A')
  settings.setManual('A')
  assert.equal(settings.isSessionWriteCurrent('A', third), false)

  const fourth = settings.beginSessionWrite('A')
  settings.releaseSessionWrite('A', fourth)
  assert.equal(settings.isSessionWriteCurrent('A', fourth), false)

  settings.disposeSessions()
  assert.equal(settings.isSessionWriteCurrent('B', other), false)
})

function createStorageFacility(options = {}) {
  const records = new Map()
  const stats = { opens: 0, closes: 0, puts: 0, gets: 0, lastSpec: null }
  const facility = {
    async open(spec) {
      stats.opens += 1
      stats.lastSpec = spec
      if (options.failOpen === true) throw new Error('storage unavailable')
      let closed = false
      return {
        async close() {
          if (!closed) {
            closed = true
            stats.closes += 1
          }
        },
        table(name) {
          if (name !== 'sessions') throw new Error('unknown table')
          return {
            get(key) {
              if (closed) throw new Error('closed')
              if (typeof options.beforeGet === 'function') options.beforeGet({ key })
              stats.gets += 1
              return records.has(key) ? structuredClone(records.get(key)) : undefined
            },
            async put(key, value) {
              if (closed) throw new Error('closed')
              if (options.failPut === true) throw new Error('write failed')
              const parsed = spec.tables.sessions.valueSchema.parse(value)
              if (typeof options.beforePut === 'function') await options.beforePut({ key, value: parsed })
              stats.puts += 1
              records.set(key, structuredClone(parsed))
            },
          }
        },
      }
    },
  }
  return { facility, records, stats }
}

function schemeStore() {
  return createBaseStore(normalizeConfig({
    externalToolPolicies: { docs: 'read-only' },
    schemes: [
      { id: 'default', name: 'Base', mainEffort: 'high' },
      {
        id: 'code', name: 'Coding', mainEffort: 'low', delegationStrategy: 'aggressive',
        specialists: { fixer: { enabled: false } }, memberPermissions: { fixer: [] },
        slimAutoRead: false, council: { enabled: false }, auto: { mode: 'model' },
        enabled: false, externalToolPolicies: {}, schemes: [], private: 'secret',
      },
      { id: 'broken', name: 'Bad', auto: { timeoutMs: 1 } },
    ],
  }))
}

function postSession(handler, id, patch) {
  return handler(request(`${SESSION_API_PATH}?sessionId=${id}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
  }))
}

test('enabling inherits the configured effort without saving a synthetic override', async t => {
  const base = createBaseStore(normalizeConfig({
    enabled: false,
    schemes: [{ id: 'default' }, { id: 'auto', mainEffort: 'dynamic' }],
  }))
  const storage = createStorageFacility()
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  t.after(() => settings.disposeSessions())
  assert.equal((await settings.setSessionPersisted('a', { enabled: true })).mainEffort, 'follow')
  assert.deepEqual(storage.records.get('a'), { schema: 1, sessionId: 'a', enabled: true })
  settings.setSession('a', { enabled: false })
  assert.equal(settings.setSession('a', { enabled: true }).mainEffort, 'follow')
  assert.equal(settings.setSession('b', { schemeId: 'default' }).mainEffort, 'follow')
  assert.equal(settings.setSession('c', { schemeId: 'auto' }).mainEffort, 'dynamic')
})

test('scheme selection isolates work and preserves session effort and manual protection', () => {
  const base = schemeStore()
  const global = base.current()
  const settings = createSessionSettings(base)
  const patches = []
  settings.subscribeSession((id, view, patch) => patches.push(patch))
  const previous = settings.effectiveConfig('a')
  assert.equal(settings.setSession('a', { schemeId: 'code' }).mainEffort, 'high')
  assert.equal(settings.setSession('b', { schemeId: null }).enabled, false)
  const code = settings.effectiveConfig('a')
  assert.equal(code.enabled, true)
  assert.equal(code.activeScheme, 'code')
  assert.equal(code.mainEffort, 'high')
  assert.equal(code.delegationStrategy, 'aggressive')
  assert.equal(code.slimAutoRead, false)
  assert.equal(code.council.enabled, false)
  assert.equal(code.auto.mode, 'model')
  assert.equal(activeSchemeOf(code).specialists.fixer.enabled, false)
  assert.deepEqual(activeSchemeOf(code).memberPermissions, { fixer: [] })
  assert.equal(code.externalToolPolicies, global.externalToolPolicies)
  assert.equal(code.schemes, global.schemes)
  assert.equal(code.private, undefined)
  assert.equal(previous.activeScheme, 'default')
  assert.equal(previous.council.enabled, true)
  assert.equal(settings.effectiveConfig('b').enabled, false)
  assert.deepEqual(settings.effectiveConfig('c'), global)
  assert.equal(base.current(), global)
  assert.equal(base.revision(), 0)

  settings.setSession('a', { mainEffort: 'max' })
  assert.equal(settings.setSession('a', { schemeId: 'default' }).mainEffort, 'max')
  settings.setManual('a')
  assert.equal(settings.setSession('a', { schemeId: 'code' }).mainEffort, 'follow')
  assert.deepEqual(patches.at(-1), { schemeId: 'code' })
  settings.setSession('a', { schemeId: null })
  assert.equal(settings.setSession('a', { schemeId: 'code' }).mainEffort, 'follow')
  assert.deepEqual(patches.at(-1), { schemeId: 'code', enabled: true })
  assert.equal(settings.setSession('b', { schemeId: 'code' }).mainEffort, 'low')
})

test('HTTP exposes only valid scheme labels and restores stable IDs, disabled and legacy rows', async t => {
  const base = schemeStore()
  const storage = createStorageFacility()
  const first = createSessionSettings(base, { storageDomain: storage.facility })
  await first.ready()
  const handler = createSessionHandler(first)
  const schemes = [{ id: 'default', name: 'Base' }, { id: 'code', name: 'Coding' }]
  const initial = await handler(request(`${SESSION_API_PATH}?sessionId=a`))
  assert.deepEqual(await initial.json(), { enabled: true, mainEffort: 'high', schemeId: 'default', schemes })
  for (const patch of [{ schemeId: 2 }, { schemeId: '' }, { schemeId: ' ' }, { schemeId: 'code', enabled: true },
    { schemeId: 'missing' }, { schemeId: 'broken' }]) {
    const invalid = await postSession(handler, 'a', patch)
    assert.equal(invalid.status, 400)
  }
  assert.equal(storage.stats.puts, 0)
  const chosen = await postSession(handler, 'a', { schemeId: 'code' })
  assert.deepEqual(await chosen.json(), { enabled: true, mainEffort: 'high', schemeId: 'code', schemes })
  const off = await postSession(handler, 'b', { schemeId: null })
  assert.deepEqual(await off.json(), { enabled: false, mainEffort: 'high', schemeId: null, schemes })
  assert.equal(storage.stats.puts, 2)
  assert.equal(storage.records.get('a').enabled, true)
  assert.equal(storage.records.get('a').schemeId, 'code')
  assert.equal(storage.records.get('b').enabled, false)
  assert.equal(storage.records.get('b').schemeId, null)
  first.setManual('a')
  await first.disposeSessions()

  storage.records.set('on', { schema: 1, sessionId: 'on', enabled: true })
  storage.records.set('off', { schema: 1, sessionId: 'off', enabled: false })
  const [original, code] = base.current().schemes
  const renamed = { ...code, name: 'Renamed' }
  base.update({ enabled: false, schemes: [original, renamed] })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  t.after(() => settings.disposeSessions())
  const get = async () => (await createSessionHandler(settings)(request(`${SESSION_API_PATH}?sessionId=a`))).json()
  assert.deepEqual(await get(), { enabled: true, mainEffort: 'follow', schemeId: 'code',
    schemes: [schemes[0], { id: 'code', name: 'Renamed' }] })
  assert.equal(settings.getSession('c').schemeId, null)
  assert.equal(settings.getSession('on').schemeId, 'default')
  base.update({ enabled: true, activeScheme: 'code' })
  assert.equal(settings.getSession('on').schemeId, 'code')
  assert.equal(settings.getSession('off').enabled, false)
  assert.equal(settings.getSession('b').enabled, false)
  assert.equal(settings.getSession('c').schemeId, 'code')

  for (const saved of [[original], [original, { ...code, slimAutoReadMaxRequests: 0 }]]) {
    base.update({ activeScheme: 'default', schemes: saved })
    assert.deepEqual(await get(), { enabled: false, mainEffort: 'follow', schemeId: null, schemeInvalid: true, schemes: [schemes[0]] })
    assert.equal(settings.effectiveConfig('a').enabled, false)
    assert.equal(activeSchemeOf(settings.effectiveConfig('a')), null)
    assert.equal(settings.effectiveConfig('c').enabled, true)
  }
  const cleared = await postSession(createSessionHandler(settings), 'a', { schemeId: null })
  assert.deepEqual(await cleared.json(), { enabled: false, mainEffort: 'follow', schemeId: null, schemes: [schemes[0]] })
})

test('an unreadable session cannot inherit a wider global scheme while storage recovers', async t => {
  let unavailable = true
  const storage = createStorageFacility({
    beforeGet({ key }) {
      if (key === 'a' && unavailable) throw new Error('read failed')
    },
  })
  storage.records.set('a', { schema: 1, sessionId: 'a', enabled: true, schemeId: 'code' })
  const settings = createSessionSettings(schemeStore(), { storageDomain: storage.facility })
  await settings.ready()
  t.after(() => settings.disposeSessions())
  const blocked = settings.effectiveConfig('a')
  assert.equal(blocked.enabled, false)
  assert.equal(activeSchemeOf(blocked), null)
  assert.equal(settings.getSession('a').schemeInvalid, true)
  assert.equal(settings.getSession('b').schemeId, 'default')
  unavailable = false
  assert.equal(settings.getSession('a').schemeId, 'code')
  assert.equal(storage.stats.puts, 0)
})

test('failed and invalidated scheme writes leave the last confirmed choice on disk', async () => {
  const base = schemeStore()
  const options = {
    beforePut({ value }) {
      if (value.schemeId === 'code') base.update({ schemes: [base.current().schemes[0]] })
    },
  }
  const storage = createStorageFacility(options)
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const handler = createSessionHandler(settings)
  await settings.setSessionPersisted('a', { schemeId: null })
  const previous = storage.records.get('a')
  const seen = []
  settings.subscribeSession(id => seen.push(id))
  options.failPut = true
  assert.equal((await postSession(handler, 'a', { schemeId: 'code' })).status, 500)
  assert.deepEqual(storage.records.get('a'), previous)
  options.failPut = false
  const invalid = await postSession(handler, 'a', { schemeId: 'code' })
  assert.equal(invalid.status, 400)
  assert.deepEqual(await invalid.json(), { error: 'invalid_scheme' })
  assert.deepEqual(storage.records.get('a'), previous)
  assert.equal(settings.getSession('a').enabled, false)
  assert.deepEqual(seen, [])
  await settings.disposeSessions()
})

test('setManual loads a cold durable row and preserves its overrides when persisting', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const storage = createStorageFacility()
  storage.records.set('session-1', {
    schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'high',
  })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()

  settings.setManual('session-1')
  assert.deepEqual(settings.getSession('session-1'), { enabled: false, mainEffort: 'follow' })
  await settings.disposeSessions()
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'high', manual: true,
  })

  const restarted = createSessionSettings(base, { storageDomain: storage.facility })
  await restarted.ready()
  assert.deepEqual(restarted.getSession('session-1'), { enabled: false, mainEffort: 'follow' })
  await restarted.disposeSessions()
})

test('disposeSessions drains an in-flight durable write before clearing state and closing', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const entered = deferred()
  const gate = deferred()
  let held = false
  const storage = createStorageFacility({
    async beforePut({ key, value }) {
      if (!held && key === 'session-1' && value.mainEffort === 'high') {
        held = true
        entered.resolve()
        await gate.promise
      }
    },
  })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  assert.deepEqual(await settings.setSessionPersisted('session-1', { enabled: false }), {
    enabled: false, mainEffort: 'dynamic',
  })

  const pending = settings.setSessionPersisted('session-1', { mainEffort: 'high' })
  await entered.promise
  const disposal = settings.disposeSessions()
  let drained = false
  void disposal.then(() => { drained = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(drained, false)
  assert.equal(storage.stats.closes, 0)

  gate.resolve()
  assert.deepEqual(await pending, { enabled: false, mainEffort: 'high' })
  await disposal
  assert.equal(storage.stats.closes, 1)
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'high', manual: false,
  })

  const restarted = createSessionSettings(base, { storageDomain: storage.facility })
  await restarted.ready()
  assert.deepEqual(restarted.getSession('session-1'), { enabled: false, mainEffort: 'high' })
  await restarted.disposeSessions()
})

test('persists session overrides across plugin restart and awaits durable HTTP writes', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high' })
  const storage = createStorageFacility()
  const first = createSessionSettings(base, { storageDomain: storage.facility })
  await first.ready()
  assert.equal(storage.stats.lastSpec.name, SESSION_SETTINGS_DOMAIN)
  assert.equal(storage.stats.opens, 1)

  assert.deepEqual(await first.setSessionPersisted('session-1', { enabled: false }), {
    enabled: false, mainEffort: 'high',
  })
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', enabled: false,
  })
  assert.deepEqual(await first.setSessionPersisted('session-1', { mainEffort: 'low' }), {
    enabled: false, mainEffort: 'low',
  })
  assert.deepEqual(first.getSession('session-2'), { enabled: true, mainEffort: 'high' })
  await first.disposeSessions()
  assert.equal(storage.stats.closes, 1)

  const restarted = createSessionSettings(base, { storageDomain: storage.facility })
  await restarted.ready()
  assert.deepEqual(restarted.getSession('session-1'), { enabled: false, mainEffort: 'low' })
  const handler = createSessionHandler(restarted)
  const got = await handler(request(`${SESSION_API_PATH}?sessionId=session-1`))
  assert.equal(got.status, 200)
  assert.deepEqual(await got.json(), { enabled: false, mainEffort: 'low' })

  const enable = await handler(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  }))
  assert.equal(enable.status, 200)
  assert.deepEqual(await enable.json(), { enabled: true, mainEffort: 'low' })
  assert.equal(storage.records.get('session-1').enabled, true)
  assert.equal(storage.records.get('session-1').mainEffort, 'low')
  await restarted.disposeSessions()
})

test('a rejected durable write leaves the switch unchanged and returns an explicit failure', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const storage = createStorageFacility({ failPut: true })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const handler = createSessionHandler(settings)
  const response = await handler(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  }))
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { error: 'session_unavailable' })
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'dynamic' })
  assert.equal(base.current().enabled, true)
  storage.records.set('session-1', {
    schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'high',
  })
  assert.deepEqual(settings.getSession('session-1'), { enabled: false, mainEffort: 'high' })
  await settings.disposeSessions()
})

test('a manual takeover during table.put discards the stale durable write and keeps manual on disk', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const entered = deferred()
  const gate = deferred()
  let held = false
  const storage = createStorageFacility({
    async beforePut({ key, value }) {
      if (!held && key === 'session-1' && value.enabled === false) {
        held = true
        entered.resolve()
        await gate.promise
      }
    },
  })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const pending = registrations[0].fetch(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  }))
  await entered.promise
  settings.setManual('session-1')
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'follow' })
  gate.resolve()
  const response = await pending
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'stale_selection' })
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'follow' })
  await settings.disposeSessions()
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', manual: true,
  })
  const restarted = createSessionSettings(base, { storageDomain: storage.facility })
  await restarted.ready()
  assert.deepEqual(restarted.getSession('session-1'), { enabled: true, mainEffort: 'follow' })
  await restarted.disposeSessions()
})

test('rejected first durable write never becomes the confirmed session view', async () => {
  for (const failRepair of [false, true]) {
    const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
    const first = deferred(), releaseFirst = deferred(), repair = deferred(), releaseRepair = deferred()
    let calls = 0
    const storage = createStorageFacility({ async beforePut() {
      if (++calls === 1) { first.resolve(); await releaseFirst.promise; return }
      if (calls !== 2) return
      repair.resolve(); await releaseRepair.promise
      if (failRepair) throw new Error('repair unavailable')
    } })
    const settings = createSessionSettings(base, { storageDomain: storage.facility })
    await settings.ready()
    const pending = settings.setSessionPersisted('cold', { enabled: false })
    await first.promise
    const newer = settings.beginSessionWrite('cold')
    settings.releaseSessionWrite('cold', newer)
    releaseFirst.resolve()
    await repair.promise
    const during = settings.effectiveConfig('cold').enabled
    releaseRepair.resolve()
    const response = await pending
    const after = settings.effectiveConfig('cold').enabled
    await settings.disposeSessions()
    assert.equal(storage.records.get('cold').enabled, failRepair ? false : undefined)
    assert.deepEqual([during, response.enabled, after], [true, true, true])
  }
})

test('first durable setting notifies subscribers exactly once', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const storage = createStorageFacility()
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const changes = []
  settings.subscribeSession((id, view, patch) => changes.push({ id, view, patch }))
  await settings.setSessionPersisted('cold', { enabled: false })
  await settings.setSessionPersisted('cold', { enabled: false })
  await settings.disposeSessions()
  assert.deepEqual(changes, [{ id: 'cold', view: { enabled: false, mainEffort: 'dynamic' }, patch: { enabled: false } }])
})

test('a newer POST during table.put wins over the stale durable write and reports 409', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high' })
  const entered = deferred()
  const gate = deferred()
  let held = false
  const storage = createStorageFacility({
    async beforePut({ key, value }) {
      if (!held && key === 'session-1' && value.enabled === false) {
        held = true
        entered.resolve()
        await gate.promise
      }
    },
  })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  settings.registerEffortValidator(() => 'supported')
  const { connection, registrations } = createConnection()
  mountSessionApi(connection, settings)
  const post = patch => registrations[0].fetch(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }))
  const first = post({ enabled: false })
  await entered.promise
  const second = post({ mainEffort: 'max' })
  await new Promise(resolve => setImmediate(resolve))
  gate.resolve()
  const [one, two] = await Promise.all([first, second])
  assert.equal(one.status, 409)
  assert.deepEqual(await one.json(), { error: 'stale_selection' })
  assert.equal(two.status, 200)
  assert.deepEqual(await two.json(), { enabled: true, mainEffort: 'max' })
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'max' })
  await settings.disposeSessions()
  const restarted = createSessionSettings(base, { storageDomain: storage.facility })
  await restarted.ready()
  assert.deepEqual(restarted.getSession('session-1'), { enabled: true, mainEffort: 'max' })
  await restarted.disposeSessions()
})

test('a failed best-effort manual persistence is observable and contained', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const noticed = deferred()
  const issues = []
  const storage = createStorageFacility({ failPut: true })
  const settings = createSessionSettings(base, {
    storageDomain: storage.facility,
    onPersistenceIssue(issue) {
      issues.push(issue)
      noticed.resolve()
      throw new Error('observer failure must be contained')
    },
  })
  await settings.ready()
  settings.setManual('session-7')
  assert.deepEqual(settings.getSession('session-7'), { enabled: true, mainEffort: 'follow' })
  await noticed.promise
  assert.deepEqual(issues, [{ type: 'session.manual.persist-failed', sessionId: 'session-7' }])
  assert.equal(settings.manualPersistenceFailureCount('session-7'), 1)
  assert.equal(settings.manualPersistenceFailureCount('session-8'), 0)
  await settings.disposeSessions()
})

test('a transient storage read failure aborts durable merges without overwriting stored fields or poisoning reads', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high' })
  let getFailures = 0
  const storage = createStorageFacility({
    beforeGet() {
      if (getFailures > 0) {
        getFailures -= 1
        throw new Error('SECRET_STORAGE_DETAIL')
      }
    },
  })
  const stored = { schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'max' }
  const otherStored = { schema: 1, sessionId: 'session-2', enabled: false, mainEffort: 'max' }
  storage.records.set('session-1', stored)
  storage.records.set('session-2', otherStored)
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const noticed = []
  settings.subscribeSession((id, view, patch) => noticed.push({ id, view, patch }))

  getFailures = 1
  await assert.rejects(settings.setSessionPersisted('session-1', { mainEffort: 'low' }), /SECRET_STORAGE_DETAIL/)
  assert.equal(storage.stats.puts, 0)
  assert.deepEqual(storage.records.get('session-1'), stored)
  assert.deepEqual(noticed, [])
  assert.deepEqual(settings.getSession('session-1'), { enabled: false, mainEffort: 'max' })
  assert.deepEqual(await settings.setSessionPersisted('session-1', { mainEffort: 'low' }), {
    enabled: false, mainEffort: 'low',
  })
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'low', manual: false,
  })

  noticed.length = 0
  getFailures = 1
  assert.throws(() => settings.setSession('session-2', { enabled: true }), /SECRET_STORAGE_DETAIL/)
  assert.deepEqual(storage.records.get('session-2'), otherStored)
  assert.deepEqual(noticed, [])
  assert.deepEqual(settings.getSession('session-2'), { enabled: false, mainEffort: 'max' })
  assert.deepEqual(settings.setSession('session-2', { mainEffort: 'low' }), { enabled: false, mainEffort: 'low' })
  assert.deepEqual(noticed, [{
    id: 'session-2', view: { enabled: false, mainEffort: 'low' }, patch: { mainEffort: 'low' },
  }])
  await settings.disposeSessions()
})

test('a corrupt stored record fails strict merges until it is readable again', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high' })
  const storage = createStorageFacility()
  const corrupt = { schema: 1, sessionId: 'session-1', enabled: 'yes', mainEffort: 'max' }
  storage.records.set('session-1', corrupt)
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const noticed = []
  settings.subscribeSession((id, view, patch) => noticed.push([id, view, patch]))

  await assert.rejects(settings.setSessionPersisted('session-1', { enabled: false }), TypeError)
  assert.equal(storage.stats.puts, 0)
  assert.deepEqual(storage.records.get('session-1'), corrupt)
  assert.deepEqual(noticed, [])
  assert.deepEqual(settings.getSession('session-1'), { enabled: true, mainEffort: 'high' })
  settings.setManual('session-1')
  assert.equal(settings.manualPersistenceFailureCount('session-1'), 1)
  assert.equal(storage.stats.puts, 0)
  assert.deepEqual(storage.records.get('session-1'), corrupt)
  assert.deepEqual(noticed, [])

  const fixed = { schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'max' }
  storage.records.set('session-1', fixed)
  assert.deepEqual(settings.getSession('session-1'), { enabled: false, mainEffort: 'max' })
  assert.deepEqual(await settings.setSessionPersisted('session-1', { enabled: true }), {
    enabled: true, mainEffort: 'max',
  })
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', enabled: true, mainEffort: 'max',
  })
  await settings.disposeSessions()
})

test('durable read failures map to an opaque retryable route error', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'high' })
  let getFailures = 0
  const storage = createStorageFacility({
    beforeGet() {
      if (getFailures > 0) {
        getFailures -= 1
        throw new Error('SECRET_STORAGE_DETAIL')
      }
    },
  })
  const stored = { schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'max' }
  storage.records.set('session-1', stored)
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const handler = createSessionHandler(settings)
  const post = () => handler(request(`${SESSION_API_PATH}?sessionId=session-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mainEffort: 'dynamic' }),
  }))

  getFailures = 1
  const failed = await post()
  assert.equal(failed.status, 500)
  const text = await failed.text()
  assert.equal(text.includes('SECRET_STORAGE_DETAIL'), false)
  assert.deepEqual(JSON.parse(text), { error: 'session_unavailable' })
  assert.equal(storage.stats.puts, 0)
  assert.deepEqual(storage.records.get('session-1'), stored)
  const retried = await post()
  assert.equal(retried.status, 200)
  assert.deepEqual(await retried.json(), { enabled: false, mainEffort: 'dynamic' })
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'dynamic', manual: false,
  })
  await settings.disposeSessions()
})

test('manual takeover observes a strict read failure without overwriting stored fields or losing intent priority', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  let getFailures = 0
  const issues = []
  const storage = createStorageFacility({
    beforeGet() {
      if (getFailures > 0) {
        getFailures -= 1
        throw new Error('SECRET_STORAGE_DETAIL')
      }
    },
  })
  const stored = { schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'max' }
  storage.records.set('session-1', stored)
  const settings = createSessionSettings(base, {
    storageDomain: storage.facility,
    onPersistenceIssue(issue) { issues.push(issue) },
  })
  await settings.ready()
  const intent = settings.beginSessionWrite('session-1')
  getFailures = 1
  settings.setManual('session-1')
  assert.equal(settings.isSessionWriteCurrent('session-1', intent), false)
  assert.deepEqual(issues, [{ type: 'session.manual.persist-failed', sessionId: 'session-1' }])
  assert.equal(settings.manualPersistenceFailureCount('session-1'), 1)
  assert.equal(storage.stats.puts, 0)
  assert.deepEqual(storage.records.get('session-1'), stored)
  assert.deepEqual(settings.getSession('session-1'), { enabled: false, mainEffort: 'max' })

  settings.setManual('session-1')
  assert.deepEqual(settings.getSession('session-1'), { enabled: false, mainEffort: 'follow' })
  assert.equal(settings.manualPersistenceFailureCount('session-1'), 1)
  await settings.disposeSessions()
  assert.deepEqual(storage.records.get('session-1'), {
    schema: 1, sessionId: 'session-1', enabled: false, mainEffort: 'max', manual: true,
  })
})

test('a failed self-issued durable write releases only its own write intent', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const entered = deferred()
  const release = deferred()
  let held = false
  const storage = createStorageFacility({
    async beforePut() {
      if (!held) {
        held = true
        entered.resolve()
        await release.promise
        throw new Error('write failed')
      }
    },
  })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const pending = settings.setSessionPersisted('session-1', { enabled: false })
  await entered.promise
  const newer = settings.beginSessionWrite('session-1')
  release.resolve()
  await assert.rejects(pending, /write failed/)
  assert.equal(settings.isSessionWriteCurrent('session-1', newer), true)

  const seen = []
  settings.subscribeSession((id, view, patch) => seen.push([id, view, patch]))
  assert.deepEqual(await settings.setSessionPersisted('session-1', { enabled: false }), {
    enabled: false, mainEffort: 'dynamic',
  })
  assert.deepEqual(storage.records.get('session-1'), { schema: 1, sessionId: 'session-1', enabled: false })
  assert.deepEqual(seen, [['session-1', { enabled: false, mainEffort: 'dynamic' }, { enabled: false }]])
  await settings.disposeSessions()
})

test('a failed first durable write keeps a concurrent manual entry', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const entered = deferred()
  const release = deferred()
  let held = false
  const storage = createStorageFacility({
    async beforePut({ key, value }) {
      if (!held && key === 'cold' && value.enabled === false) {
        held = true
        entered.resolve()
        await release.promise
        throw new Error('write failed')
      }
    },
  })
  const settings = createSessionSettings(base, { storageDomain: storage.facility })
  await settings.ready()
  const pending = settings.setSessionPersisted('cold', { enabled: false })
  await entered.promise
  settings.setManual('cold')
  release.resolve()
  await assert.rejects(pending, /write failed/)
  assert.deepEqual(settings.getSession('cold'), { enabled: true, mainEffort: 'follow' })
  await settings.disposeSessions()
  assert.deepEqual(storage.records.get('cold'), { schema: 1, sessionId: 'cold', manual: true })
})

test('missing or failed storage falls back to process-local session settings without blocking mount', async () => {
  const base = createBaseStore({ enabled: true, mainEffort: 'dynamic' })
  const noStorage = createSessionSettings(base)
  assert.equal(await noStorage.ready(), undefined)
  assert.deepEqual(noStorage.setSession('session-1', { enabled: false }), {
    enabled: false, mainEffort: 'dynamic',
  })
  noStorage.disposeSessions()

  const broken = createStorageFacility({ failOpen: true })
  const fallback = createSessionSettings(base, { storageDomain: broken.facility })
  await fallback.ready()
  assert.deepEqual(fallback.getSession('session-1'), { enabled: true, mainEffort: 'dynamic' })
  assert.deepEqual(await fallback.setSessionPersisted('session-1', { enabled: false }), {
    enabled: false, mainEffort: 'dynamic',
  })
  await fallback.disposeSessions()
})

test('session JSON rejects oversized streams without draining remaining chunks', async () => {
  let pulls = 0
  const body = new ReadableStream({ pull(controller) {
    if (++pulls === 3) controller.close()
    else controller.enqueue(new Uint8Array(SESSION_API_MAX_BODY_BYTES + 1))
  } }, { highWaterMark: 0 })
  const settings = createSessionSettings(createBaseStore())
  const response = await createSessionHandler(settings)(request(`${SESSION_API_PATH}?sessionId=streamed`, {
    method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' },
  }))
  assert.equal(response.status, 413)
  assert.equal(pulls, 1)
  await body.cancel()
})

test('client disconnect ends pending validation without committing a late verdict', async () => {
  const started = deferred(), verdict = deferred()
  const settings = createSessionSettings(createBaseStore({ mainEffort: 'dynamic' }))
  let signal
  settings.registerEffortValidator((_id, _value, received) => { signal = received; started.resolve(); return verdict.promise })
  const client = new AbortController()
  const response = createSessionHandler(settings)(request(`${SESSION_API_PATH}?sessionId=cancelled`, {
    method: 'POST', signal: client.signal, body: JSON.stringify({ mainEffort: 'high' }),
    headers: { 'content-type': 'application/json' },
  }))
  await started.promise
  client.abort()
  assert.equal((await response).status, 408)
  assert.equal(signal.aborted, true)
  verdict.resolve('supported')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settings.getSession('cancelled').mainEffort, 'dynamic')
})

test('settings activate in memory after a hung store open and close a late domain', async () => {
  const open = deferred(), closed = deferred()
  const settings = createSessionSettings(createBaseStore({ enabled: true }), {
    storageOpenTimeoutMs: 1, storageDomain: { open: () => open.promise },
  })
  await settings.ready()
  await settings.setSessionPersisted('late-domain', { enabled: false })
  let lookedUp = false
  open.resolve({ table() { lookedUp = true }, close() { closed.resolve() } })
  await closed.promise
  assert.equal(lookedUp, false)
  assert.equal(settings.getSession('late-domain').enabled, false)
  await settings.disposeSessions()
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
