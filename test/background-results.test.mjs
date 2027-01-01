import assert from 'node:assert/strict'
import test from 'node:test'
import { createBackgroundResults } from '../lib/background-results.js'

function fixture() {
  const parent = { session: { id: 'root' } }
  const claims = new Map()
  const registry = {
    lookup: childId => claims.get(childId),
    identityOf: childId => ({ taskId: childId.slice('child-'.length) }),
  }
  const results = createBackgroundResults(registry)
  const claim = taskId => {
    const childId = `child-${taskId}`
    const record = { parentId: parent.session.id, childId }
    claims.set(childId, record)
    return record
  }
  return { parent, registry, results, claim }
}

test('pages stop at exactly 8192 code points and preserve a one-character remainder', () => {
  const { parent, results, claim } = fixture()
  const owner = claim('t')
  for (const symbol of ['a', '中', '😀']) {
    const page = symbol.repeat(8192)
    assert.equal(results.save(parent, 't', owner, 'a1', page), true)
    const exact = results.read(parent, 't')
    assert.equal(exact.text, page)
    assert.equal(exact.totalLength, page.length)
    assert.equal(Object.hasOwn(exact, 'nextOffset'), false)
    assert.equal(results.save(parent, 't', owner, 'a1', page + symbol), true)
    const first = results.read(parent, 't')
    assert.equal(first.text, page)
    assert.equal(first.nextOffset, page.length)
    const last = results.read(parent, 't', first.nextOffset)
    assert.equal(last.text, symbol)
    assert.equal(last.totalLength, page.length + symbol.length)
    assert.equal(Object.hasOwn(last, 'nextOffset'), false)
  }
})

test('pages preserve text beyond the notice limit; UTF-16 cursors belong to one attempt', () => {
  const { parent, results, claim } = fixture()
  const owner = claim('t')
  const head = 'a'.repeat(8191) + '😀'
  const emojiPage = '😀'.repeat(8192)
  const text = head + emojiPage.repeat(8)
  const read = offset => results.read(parent, 't', offset)
  assert.equal(results.save(parent, 't', owner, undefined, text), true)
  const first = read()
  assert.deepEqual(first, { taskId: 't', childId: 'child-t', offset: 0, totalLength: text.length, nextOffset: 8193, text: head })
  assert.equal(read(8191).text, emojiPage)
  assert.equal(read(8192), undefined)
  assert.equal(results.save(parent, 't', owner, 'a3', text), true)
  const base = 2 * 2 ** 32
  assert.equal(read().nextOffset, base + 8193)
  assert.equal(read(base + 8191).text, emojiPage)
  for (const offset of [first.nextOffset, base, base + 8192, base + text.length, -1, 1.25, '0', 2 ** 53]) {
    assert.equal(read(offset), undefined)
  }
  let joined = ''
  let offset = 0
  do {
    const page = read(offset)
    assert.equal(page.attemptId, 'a3')
    assert.equal(page.offset, offset)
    assert.equal(page.totalLength, text.length)
    assert.equal(page.text, offset === 0 ? head : emojiPage)
    assert.ok(page.text.isWellFormed())
    joined += page.text
    offset = page.nextOffset
    if (offset !== undefined) assert.equal(offset, base + joined.length)
  } while (offset !== undefined)
  assert.equal(joined, text)
  for (const attempt of ['invalid', 'a0', 'a2097153']) {
    results.save(parent, 't', owner, attempt, text)
    assert.equal(read(), undefined)
  }
})

test('reads and saves require the original parent, current claim and logical task', () => {
  const { parent, results, registry, claim } = fixture()
  const owner = claim('t')
  const save = text => results.save(parent, 't', owner, 'a1', text)
  assert.equal(save('answer'), true)
  assert.equal(save(''), false)
  assert.equal(results.read({ session: parent.session }, 't'), undefined)
  parent.session.id = 'different'
  assert.equal(results.read(parent, 't'), undefined)
  assert.equal(save('foreign'), false)
  parent.session.id = 'root'
  const original = registry.identityOf
  for (const identityOf of [undefined, () => ({ taskId: 'other' }), () => { throw new Error('unavailable') }]) {
    registry.identityOf = identityOf
    assert.equal(results.read(parent, 't'), undefined)
    assert.equal(save('unverified'), false)
  }
  registry.identityOf = original
  assert.equal(results.read(parent, 't').text, 'answer')
  const replacement = claim('t')
  assert.equal(results.read(parent, 't'), undefined)
  assert.equal(save('stale'), false)
  assert.equal(results.save(parent, 't', replacement, 'a2', 'next'), true)
  assert.equal(results.read(parent, 't').text, 'next')
})

test('resaving refreshes the 16-entry parent quota; disposal also rejects late completions', () => {
  const { parent, registry, results, claim } = fixture()
  const other = { session: parent.session }
  const saved = Array.from({ length: 17 }, (_, i) => claim(String(i)))
  for (let i = 0; i < 16; i++) results.save(parent, String(i), saved[i], 'a1', `result ${i}`)
  results.save(other, '1', saved[1], 'a1', 'independent')
  assert.equal(results.read(parent, '1').text, 'result 1')
  results.save(parent, '0', saved[0], 'a2', 'refreshed')
  results.save(parent, '16', saved[16], 'a1', 'last')
  assert.equal(results.read(parent, '1'), undefined)
  assert.equal(results.read(other, '1').text, 'independent')
  assert.equal(results.read(parent, '0').text, 'refreshed')
  results.dispose()
  results.dispose()
  assert.equal(results.read(parent, '0'), undefined)
  assert.equal(results.read(other, '1'), undefined)
  assert.equal(results.save(parent, '0', saved[0], 'a3', 'late'), false)
  const fresh = createBackgroundResults(registry)
  assert.equal(fresh.read(parent, '0'), undefined)
  assert.equal(fresh.save(parent, '0', saved[0], 'a3', 'new mount'), true)
  assert.equal(results.read(parent, '0'), undefined)
})
