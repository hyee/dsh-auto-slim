import assert from 'node:assert/strict'
import test from 'node:test'
import createSettingsDraft from '../client-src/settings-draft.js'

const roles = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian']
const strategies = ['conservative', 'balanced', 'aggressive']
const seats = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
const { draftOf, updateDraft, operations } = createSettingsDraft({ roles, strategies, seats, defaultAdmissionWaitMs: 30000 })

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}

test('draft field batches preserve wire order, untouched legacy assignments and the opt-out omission', () => {
  const stored = freeze({
    externalToolPolicies: { allowed: 'read-only', ignored: 'not-read-only' },
    auto: { timeoutMs: 2400, extra: { future: true } },
    schemes: [{
      id: 'default', futureKey: ['scheme-extra'],
      specialists: {
        explorer: { enabled: true, externalTools: [' docs ', 'docs', ''], routeNote: { future: true } },
        oracle: { enabled: false, externalTools: [' docs ', 'docs'], future: ['oracle-extra'] },
        futureRole: { key: 'leave alone' },
      },
    }],
  })
  const base = freeze(draftOf(stored))
  assert.deepEqual(operations(base, base, new Set(), stored), [])
  const { value, dirty } = updateDraft(base, base, new Set(), [
    [['schemes', 0, 'auto', 'timeoutMs'], 5000],
    [['externalToolPolicies'], [' new ', 'new', '']],
    [['schemes', 0, 'specialists', 'explorer', 'prompt'], 'edited'],
  ])
  assert.deepEqual(operations(base, value, dirty, stored), [
    { op: 'set', path: ['schemes'], value: [{
      ...base.schemes[0],
      auto: { trigger: 'adaptive', taskCard: false, mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local', extra: { future: true } },
      specialists: {
        ...base.schemes[0].specialists,
        explorer: {
          ...base.schemes[0].specialists.explorer, prompt: 'edited', externalTools: ['docs'],
        },
        oracle: stored.schemes[0].specialists.oracle,
      },
    }] },
    { op: 'set', path: ['externalToolPolicies'], value: { ignored: 'not-read-only', new: 'read-only' } },
  ])
  assert.equal(value.schemes[0].council, base.schemes[0].council)
  assert.deepEqual(value.schemes[0].specialists.explorer.externalTools, [' docs ', 'docs', ''])
  assert.equal(value.schemes[0].auto.taskCard, false)
})

test('fallback edits copy their path and independent reverts collapse to the base branches', () => {
  const stored = { schemes: [{
    id: 'default', specialists: { explorer: { fallbacks: [
      { provider: 'p', model: 'a', effort: 'default' }, { provider: 'q', model: 'b', effort: 'default' },
    ] } },
  }] }
  const base = freeze(draftOf(stored))
  const route = ['schemes', 0, 'specialists', 'explorer', 'fallbacks', 0]
  const initial = base.schemes[0].specialists.explorer.fallbacks
  const first = updateDraft(base, base, new Set(), [
    [route, item => ({ ...item, model: 'changed' })],
    [['schemes', 0, 'council', 'seats', 'alpha', 'prompt'], 'council edit'],
  ])
  const modified = first.value.schemes[0].specialists.explorer.fallbacks
  assert.equal(modified[0].model, 'changed')
  assert.notEqual(modified[0], initial[0])
  assert.equal(modified[1], initial[1])
  assert.equal(initial[0].model, 'a')
  assert.equal(first.value.schemes[0].council.seats.beta, base.schemes[0].council.seats.beta)
  const restored = updateDraft(base, first.value, first.dirty, [[route, item => ({ ...item, model: 'a' })]])
  assert.equal(restored.value.schemes[0].specialists, base.schemes[0].specialists)
  assert.deepEqual([...restored.dirty], ['schemes'])
  const clean = updateDraft(base, restored.value, restored.dirty, [[['schemes', 0, 'council', 'seats', 'alpha', 'prompt'], '']])
  assert.equal(clean.value, base)
  assert.equal(clean.dirty.size, 0)
})

test('legacy presets can set an omitted name without materializing unrelated fields', () => {
  const stored = { schemes: [{ id: 'default' }, { id: 'legacy', extra: true }] }
  const base = freeze(draftOf(stored))
  assert.equal(Object.hasOwn(base.schemes[1], 'name'), false)
  const { value, dirty } = updateDraft(base, base, new Set(), [[['schemes', 1, 'name'], 'Renamed']])
  assert.equal(value.schemes[0], base.schemes[0])
  assert.equal(Object.hasOwn(value.schemes[0], 'name'), false)
  assert.equal(value.schemes[1].name, 'Renamed')
  assert.equal(value.schemes[1].extra, true)
  assert.equal(operations(base, value, dirty, stored)[0].value[1].name, 'Renamed')
})

test('save rejects non-JSON values only in emitted fields', () => {
  const base = draftOf({})
  const cycle = {}
  cycle.self = cycle
  const sparse = Array(1)
  const accessor = {}
  Object.defineProperty(accessor, 'get', { enumerable: true, get() { assert.fail('accessor must not run') } })
  const arrayWithExtras = Object.assign([1], { extra: true })
  for (const bad of [undefined, NaN, Infinity, 2n, new Date(0), cycle, sparse, accessor, arrayWithExtras]) {
    const value = { ...base, schemes: [{ ...base.schemes[0], future: bad }] }
    assert.throws(() => operations(base, value, new Set(['schemes']), base), /plain JSON/)
    assert.deepEqual(operations(base, { ...value, enabled: false }, new Set(['enabled']), base), [
      { op: 'set', path: ['enabled'], value: false },
    ])
  }
})

test('all three decision timings round-trip through drafts and saves', () => {
  for (const trigger of ['turn', 'step', 'adaptive']) {
    const stored = { schemes: [{ id: 'default', auto: { trigger } }] }
    const base = freeze(draftOf(stored))
    assert.equal(base.schemes[0].auto.trigger, trigger)
    assert.deepEqual(operations(base, base, new Set(), stored), [])
    const edit = updateDraft(base, base, new Set(), [[['schemes', 0, 'name'], 'Renamed']])
    const saved = operations(base, edit.value, edit.dirty, stored)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].value[0].auto.trigger, trigger)
  }
})
