import assert from 'node:assert/strict'
import test from 'node:test'
import { characterCount, characterEnd, textBoundary } from '../lib/text-boundary.js'

test('textBoundary adjusts only a UTF-16 position inside a surrogate pair', () => {
  const text = '中😀x'
  for (const index of [0, 1, 3, 4]) assert.equal(textBoundary(text, index), index)
  assert.equal(textBoundary(text, 2), 1)
})

test('characterEnd returns UTF-16 positions after the requested number of code points', () => {
  const text = 'a中😀e\u0301'
  assert.equal(characterEnd('', 1), 0)
  assert.equal(characterEnd(text, 0), 0)
  assert.equal(characterEnd(text, 2), 2)
  assert.equal(characterEnd(text, 3), 4)
  assert.equal(characterEnd(text, 4), 5)
  assert.equal(characterEnd(text, 5), text.length)
  assert.equal(characterEnd(text, 10), text.length)
  assert.equal(characterEnd(text, 0, 2), 2)
  assert.equal(characterEnd(text, 1, 2), 4)
  assert.equal(characterEnd(text, 1, 4), 5)
})

test('characterCount counts code points, not graphemes, from a UTF-16 position', () => {
  const text = 'a中😀e\u0301'
  assert.equal(characterCount(''), 0)
  assert.equal(characterCount(text), 5)
  assert.equal(characterCount(text, 2), 3)
  assert.equal(characterCount(text, 4), 2)
  assert.equal(characterCount(text, text.length), 0)
})

test('exact and one-past limits preserve ASCII, Chinese and supplementary characters', () => {
  for (const symbol of ['A', '中', '😀']) {
    const exact = symbol.repeat(65536)
    const over = exact + symbol
    assert.equal(characterEnd(exact, 65536), exact.length)
    const end = characterEnd(over, 65536)
    assert.equal(end, exact.length)
    assert.equal(characterCount(over), 65537)
    assert.equal(characterCount(over, end), 1)
  }
})
