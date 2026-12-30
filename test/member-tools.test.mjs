import assert from 'node:assert/strict'
import test from 'node:test'
import { mountMemberToolsApi } from '../lib/member-tools.js'

const path = '/api/dsh-auto-slim/member-tools'
const all = ['readOnly', 'librarian', 'designer', 'fixer']
const research = all.slice(1)
const writers = all.slice(2)

function root(id, tools, header = {}) {
  return { id, session: { id, header: { id, ...header } }, ctx: { get: key => key === 'tools' ? tools : undefined } }
}

function mount(list) {
  let route
  const unregister = () => {}
  const connection = { fetch: { register(spec) { route = spec; return unregister } } }
  const ctx = { get: key => key === 'agents' ? { list } : undefined }
  assert.equal(mountMemberToolsApi(connection, ctx), unregister)
  assert.equal(route.path, path)
  assert.deepEqual(route.methods, ['GET'])
  return (pathname = path, method = 'GET') => route.fetch(new Request('http://localhost' + pathname, { method }))
}

async function unavailable(response) {
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { error: 'unavailable' })
}
async function noSession(response) {
  assert.equal(response.status, 409)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { error: 'noSession' })
}

test('native catalog separates required, default and custom grants without serializing tools', async () => {
  let touched = false
  const names = ['read', 'web_search', 'web_fetch', 'exa_search', 'exa_fetch', 'platform_search',
    'bash', 'pwsh', 'write', 'edit', 'apply_patch', 'plugin_read_everything', 'mcp__my_docs__lookup',
    'mcp__docs___read', 'mcp__docs__get__page', 'mcp__constructor__get']
  const hidden = ['slim_auto', 'slim_auto_feedback', 'slim_auto_read', 'slim_autox', 'run_code',
    'subagent', 'ask_user_question', 'schedule_future', 'send_message']
  const agent = root('local', { getAll(scope) {
    assert.equal(scope, agent)
    return [...names, ...hidden].map(name => ({
      name, private: 'secret', service: 'forged', readOnly: true,
      get description() { touched = true }, execute() { touched = true }, load() { touched = true },
    }))
  } })
  const response = await mount(() => [agent])()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(touched, false)
  assert.deepEqual(Object.keys(body), ['tools'])
  assert.deepEqual(body.tools.map(t => t.id), names.sort())
  for (const row of body.tools) {
    const { id } = row
    if (id === 'mcp__my_docs__lookup') {
      assert.deepEqual(row, { id, kind: 'mcp', service: 'my_docs', required: [], defaults: all, selectable: all })
    } else if (id === 'plugin_read_everything') {
      assert.deepEqual(row, { id, kind: 'unverified', required: [], defaults: writers,
        grantId: `plugin:user-trusted#${id}`, selectable: ['readOnly', 'librarian'] })
    } else if (id.startsWith('mcp__')) {
      assert.deepEqual(row, { id, kind: 'unverified', required: [], defaults: writers, selectable: [] })
    } else {
      const defaults = id === 'read' ? all : /^(web|exa|platform)_/.test(id) ? research : writers
      const required = id === 'platform_search' ? [] : defaults === research ? ['librarian'] : defaults
      assert.deepEqual(row, { id, kind: 'builtin', required, defaults, selectable: defaults })
    }
  }
})

test('inherited readers require matching definitions and cannot bypass MCP restrictions', async () => {
  const name = 'read_mcp_resource'
  const host = { name }
  const local = { name, readOnly: true }
  const native = root('native', { getAll: () => [host], registrations: { get: () => host } })
  const own = { candidate: () => local }
  const parent = { candidate: () => host }
  let binding = { name, origin: host }
  const ptc = root('ptc', {
    getAll: () => ['run_code'],
    selectBaseRoot: () => ({ getAll: () => [], bindings: () => [binding] }),
    registrations: { get: (id, scope) => scope === ptc ? host : undefined },
    layers: { peek: () => own, chainLayers: () => [parent, own] },
  })
  const row = { id: name, kind: 'unverified', required: [], defaults: all, selectable: [] }
  const nativeGet = mount(() => [native])
  const ptcGet = mount(() => [ptc])
  assert.deepEqual(await (await nativeGet()).json(), { tools: [row] })
  assert.deepEqual(await (await ptcGet()).json(), { tools: [row] })

  binding = local
  assert.deepEqual(await (await nativeGet()).json(), { tools: [row] })
  assert.deepEqual(await (await ptcGet()).json(), { tools: [{ ...row, defaults: writers }] })
})

test('PTC reads live bindings only; missing or ambiguous bindings never use registrations', async () => {
  let fallback = 0
  const registrations = { getAll() { fallback++; return [{ name: 'private' }] } }
  const transport = { getAll: registrations.getAll, bindings(scope) {
    assert.equal(scope, agent)
    return [{ name: 'read' }, { name: 'slim_auto_delegate' }, { name: 'schedule_create' }]
  } }
  const agent = root('ptc', { registrations, getAll: () => [{ name: 'run_code' }],
    selectBaseRoot(scope) { assert.equal(scope, agent); return transport },
  })
  const get = mount(() => [agent])
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['read'])
  for (const value of [null, [], [{ name: 'run_code' }], [{ name: 'read' }, { name: 'read' }], [{}]]) {
    transport.bindings = () => value
    const response = await get()
    if (value?.length === 0) assert.deepEqual(await response.json(), { tools: [] })
    else await unavailable(response)
  }
  delete transport.bindings
  await unavailable(await get())
  assert.equal(fallback, 0)
})

test('GET requires a live, identifiable root; unrelated or unknown sessions are not inspected', async () => {
  let reads = 0
  const privateTools = { getAll() { reads++; return [{ name: 'private' }] } }
  const others = [{ origin: 'subagent' }, { origin: 'side' }, { origin: 'unknown' }, { parentSession: 'p' },
    { delegationDepth: 1 }, { id: 'mismatch' }].map(header => root('child', privateTools, header))
  others.push({ session: { id: 'no-header' }, ctx: { tools: privateTools } })
  const get = mount(() => others)
  assert.equal((await get(path, 'POST')).status, 405)
  assert.equal((await get(path + '/other')).status, 404)
  await noSession(await get())
  others.push(root('root', { getAll: () => [{ name: 'read' }] }))
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['read'])
  assert.equal(reads, 0)
})

test('refresh reads the most recent root without paths or stale entries', async () => {
  let oldReads = 0
  const old = root('old', { getAll() { oldReads++; return ['stale', 'write'] } }, { createdAt: 100 })
  let entries = [{ name: 'write' }, { name: 'read' }]
  const recent = root('recent', { getAll: () => ['run_code'],
    selectBaseRoot: () => ({ getAll: () => [], bindings: () => entries }) }, { createdAt: 200 })
  let agents = [recent, old]
  const get = mount(() => agents)
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['read', 'write'])
  assert.equal(oldReads, 0)
  entries = ['write', 'lookup', 'slim_auto_new', 'SLIM_AUTOcustom'].map(name => ({ name }))
  const merged = await (await get()).json()
  assert.deepEqual(merged.tools.map(t => t.id), ['lookup', 'write'])
  assert.equal(merged.tools[0].grantId, 'plugin:user-trusted#lookup')
  agents.reverse()
  assert.deepEqual(await (await get()).json(), merged)
  entries = undefined
  await unavailable(await get())
  agents = [recent]
  entries = [{ name: 'platform_search' }]
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['platform_search'])
})

test('catalog selects the root with the newest activity, breaking ties toward the later entry', async () => {
  const reads = []
  const tracked = (id, names, { createdAt, seq, eventAt } = {}) => {
    const agent = root(id, { getAll() { reads.push(id); return names } },
      Number.isFinite(createdAt) ? { createdAt } : {})
    if (seq !== undefined) agent.session.seq = seq
    if (eventAt !== undefined) agent.session.eventAt = eventAt
    return agent
  }
  let agents = [
    tracked('newer', ['read'], { createdAt: 300 }),
    tracked('older', ['write'], { createdAt: 100 }),
  ]
  const get = mount(() => agents)
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['read'])
  assert.deepEqual(reads, ['newer'])

  reads.length = 0
  agents = [
    tracked('older-event', ['write'], { createdAt: 900, seq: 2, eventAt: () => ({ time: 50 }) }),
    tracked('newer-event', ['read'], { createdAt: 1, seq: 2, eventAt: index => index === 1 ? { time: 400 } : { time: 1 } }),
  ]
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['read'])
  assert.deepEqual(reads, ['newer-event'])

  reads.length = 0
  agents = [
    tracked('event-fallback', ['read'], { createdAt: 200, seq: 1, eventAt: () => ({ time: NaN }) }),
    tracked('created-fallback', ['write'], { createdAt: 100 }),
  ]
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['read'])
  assert.deepEqual(reads, ['event-fallback'])

  reads.length = 0
  agents = [
    tracked('first', ['read'], { createdAt: 100 }),
    tracked('second', ['write'], { createdAt: 100 }),
  ]
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['write'])
  assert.deepEqual(reads, ['second'])

  reads.length = 0
  agents = [tracked('first-missing', ['read']), tracked('second-missing', ['write'])]
  assert.deepEqual((await (await get()).json()).tools.map(t => t.id), ['write'])
  assert.deepEqual(reads, ['second-missing'])
})

test('missing and malformed catalogs fail closed without leaking host errors', async () => {
  const fail = () => { throw new Error('private details') }
  await noSession(await mount(() => [])())
  await noSession(await mount(() => [{ session: { id: 'child', header: { id: 'child', origin: 'subagent' } } }])())
  for (const list of [undefined, fail, () => null, () => ({}),
    () => [root('a')], () => [root('a', { getAll: fail })]]) {
    await unavailable(await mount(list)())
  }
  for (const entries of [null, {}, [{}], [null], ['read', ''], ['read', 'read'], ['bad name'], ['run_code']]) {
    await unavailable(await mount(() => [root('a', { getAll: () => entries })])())
  }
})
